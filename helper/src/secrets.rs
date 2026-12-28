//! Keeps tokens safe. `seal` returns text that can be saved in a file, and `open` turns
//! that into the token again. On Windows the text is the encrypted token, for the
//! current user on this PC. Elsewhere the token is in the keychain of the system.

pub use system::{forget, open, seal};

#[cfg(windows)]
mod system {
    use windows::core::PCWSTR;
    use windows::Win32::Foundation::{LocalFree, HLOCAL};
    use windows::Win32::Security::Cryptography::{
        CryptProtectData, CryptUnprotectData, CRYPTPROTECT_UI_FORBIDDEN, CRYPT_INTEGER_BLOB,
    };

    use crate::Result;

    // The same format as `ConvertFrom-SecureString` in PowerShell, which saved the
    // tokens before: UTF-16, encrypted, in hexadecimal.
    pub fn seal(_account: &str, token: &str) -> Result<String> {
        let mut bytes: Vec<u8> = token.encode_utf16().flat_map(u16::to_le_bytes).collect();
        let input = blob(&mut bytes);
        let mut output = CRYPT_INTEGER_BLOB::default();
        let sealed = unsafe {
            let flags = CRYPTPROTECT_UI_FORBIDDEN;
            CryptProtectData(&input, PCWSTR::null(), None, None, None, flags, &mut output)?;
            take(output)
        };
        Ok(sealed.iter().map(|byte| format!("{byte:02x}")).collect())
    }

    pub fn open(_account: &str, sealed: &str) -> Result<String> {
        let sealed = sealed.trim();
        if sealed.is_empty() || sealed.len() % 2 != 0 || !sealed.is_ascii() {
            return Err("This is not a saved token.".into());
        }
        let mut bytes = (0..sealed.len())
            .step_by(2)
            .map(|index| u8::from_str_radix(&sealed[index..index + 2], 16))
            .collect::<std::result::Result<Vec<_>, _>>()?;
        let input = blob(&mut bytes);
        let mut output = CRYPT_INTEGER_BLOB::default();
        let opened = unsafe {
            CryptUnprotectData(&input, None, None, None, None, CRYPTPROTECT_UI_FORBIDDEN, &mut output)?;
            take(output)
        };
        let text: Vec<u16> =
            opened.chunks_exact(2).map(|pair| u16::from_le_bytes([pair[0], pair[1]])).collect();
        Ok(String::from_utf16(&text)?)
    }

    pub fn forget(_account: &str) {}

    fn blob(bytes: &mut [u8]) -> CRYPT_INTEGER_BLOB {
        CRYPT_INTEGER_BLOB { cbData: bytes.len() as u32, pbData: bytes.as_mut_ptr() }
    }

    /// Copies what Windows allocated, and frees it.
    unsafe fn take(blob: CRYPT_INTEGER_BLOB) -> Vec<u8> {
        let bytes = std::slice::from_raw_parts(blob.pbData, blob.cbData as usize).to_vec();
        let _ = LocalFree(Some(HLOCAL(blob.pbData.cast())));
        bytes
    }
}

// Not tested on a Mac yet. See "Platform support" in the README.
#[cfg(target_os = "macos")]
mod system {
    use security_framework::passwords::{
        delete_generic_password, get_generic_password, set_generic_password,
    };

    use crate::Result;

    const SERVICE: &str = "zebar-widget";

    pub fn seal(account: &str, token: &str) -> Result<String> {
        set_generic_password(SERVICE, account, token.as_bytes())?;
        Ok("keychain".to_string())
    }

    pub fn open(account: &str, _sealed: &str) -> Result<String> {
        Ok(String::from_utf8(get_generic_password(SERVICE, account)?)?)
    }

    pub fn forget(account: &str) {
        let _ = delete_generic_password(SERVICE, account);
    }
}

// Not tested on Linux yet. Uses `secret-tool` of libsecret, which works with the
// keyrings of GNOME and KDE.
#[cfg(target_os = "linux")]
mod system {
    use std::io::Write;
    use std::process::{Command, Stdio};

    use crate::Result;

    fn secret_tool(action: &str, account: &str) -> Command {
        let mut command = Command::new("secret-tool");
        command.arg(action);
        if action == "store" {
            command.arg("--label=Zebar widget");
        }
        command.args(["service", "zebar-widget", "account", account]);
        command
    }

    pub fn seal(account: &str, token: &str) -> Result<String> {
        // The token is passed as input, because arguments are visible to other programs.
        let mut process =
            secret_tool("store", account).stdin(Stdio::piped()).stdout(Stdio::null()).spawn()?;
        process.stdin.take().ok_or("secret-tool has no input.")?.write_all(token.as_bytes())?;
        if !process.wait()?.success() {
            return Err("The keyring did not save the token.".into());
        }
        Ok("keyring".to_string())
    }

    pub fn open(account: &str, _sealed: &str) -> Result<String> {
        let output = secret_tool("lookup", account).output()?;
        if !output.status.success() || output.stdout.is_empty() {
            return Err("The keyring does not have the token.".into());
        }
        Ok(String::from_utf8(output.stdout)?)
    }

    pub fn forget(account: &str) {
        let _ = secret_tool("clear", account).stdout(Stdio::null()).status();
    }
}

#[cfg(all(test, windows))]
mod tests {
    use super::*;

    #[test]
    fn opens_what_it_sealed() {
        let sealed = seal("test", "tok3n-é").unwrap();
        assert!(!sealed.contains("tok3n"));
        assert_eq!(open("test", &format!("{sealed}\r\n")).unwrap(), "tok3n-é");
    }

    #[test]
    fn refuses_anything_else() {
        for text in ["", "abc", "zz", "é1", "00ff"] {
            assert!(open("test", text).is_err());
        }
    }
}
