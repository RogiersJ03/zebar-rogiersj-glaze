//! Keeps tokens in the password store of the system: Credential Manager on Windows, the
//! keychain on macOS, and the keyring on Linux (GNOME Keyring or KWallet).

use keyring::{Entry, Error, Result};

const SERVICE: &str = "zebar-rogiersj-glaze";

pub fn save(account: &str, token: &str) -> Result<()> {
    Entry::new(SERVICE, account)?.set_password(token)
}

/// Returns none when there is no token.
pub fn read(account: &str) -> Result<Option<String>> {
    match Entry::new(SERVICE, account)?.get_password() {
        Ok(token) => Ok(Some(token)),
        Err(Error::NoEntry) => Ok(None),
        Err(error) => Err(error),
    }
}

pub fn remove(account: &str) -> Result<()> {
    match Entry::new(SERVICE, account)?.delete_credential() {
        Err(Error::NoEntry) => Ok(()),
        result => result,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    // Uses the real password store.
    #[test]
    fn saves_replaces_and_removes_a_token() {
        let account = format!("test-{}", std::process::id());
        assert_eq!(read(&account).unwrap(), None);
        for token in ["tok3n-é", "another"] {
            save(&account, token).unwrap();
            assert_eq!(read(&account).unwrap().as_deref(), Some(token));
        }
        remove(&account).unwrap();
        assert_eq!(read(&account).unwrap(), None);
        remove(&account).unwrap();
    }
}
