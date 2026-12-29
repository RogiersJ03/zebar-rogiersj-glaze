//! Opens links and files in the app that the user chose for them.

use reqwest::Url;
use serde::Deserialize;
use serde_json::{json, Value};

use crate::Result;

/// The kind says which links are expected, so that a wrong one from an API isn't opened:
/// `github`, `azure-devops` or `web`.
#[derive(Deserialize)]
pub struct Link {
    kind: String,
    url: String,
}

pub fn run(link: Link) -> Result<Value> {
    let link = allowed(&link.kind, &link.url).ok_or("This link is not allowed.")?;
    system::open(link.as_str())?;
    Ok(json!({ "opened": true }))
}

fn allowed(kind: &str, link: &str) -> Option<Url> {
    let link = Url::parse(link).ok()?;
    let is_on = |host| {
        link.scheme() == "https"
            && link.host_str() == Some(host)
            && link.port().is_none()
            && link.username().is_empty()
            && link.password().is_none()
    };
    let is_allowed = match kind {
        "github" => is_on("github.com"),
        "azure-devops" => is_on("dev.azure.com"),
        "web" => matches!(link.scheme(), "http" | "https"),
        _ => false,
    };
    is_allowed.then_some(link)
}

pub use system::open_text;

#[cfg(windows)]
mod system {
    use windows::core::{w, HSTRING, PCWSTR};
    use windows::Win32::System::Com::{CoInitializeEx, CoUninitialize, COINIT_APARTMENTTHREADED};
    use windows::Win32::UI::Input::KeyboardAndMouse::{SendInput, INPUT, INPUT_MOUSE};
    use windows::Win32::UI::Shell::{
        ShellExecuteExW, SEE_MASK_FLAG_NO_UI, SEE_MASK_NOASYNC, SHELLEXECUTEINFOW,
    };
    use windows::Win32::UI::WindowsAndMessaging::SW_SHOWNORMAL;

    use crate::Result;

    pub fn open(target: &str) -> Result<()> {
        shell_execute(target, None)
    }

    /// Opens a text file, in Notepad when no app is chosen for it.
    pub fn open_text(path: &str) -> Result<()> {
        open(path).or_else(|_| shell_execute("notepad.exe", Some(&format!("\"{path}\""))))
    }

    // Programs that are started in another way inherit the output of this one, and keep
    // it open when this one stops.
    fn shell_execute(target: &str, parameters: Option<&str>) -> Result<()> {
        let target = HSTRING::from(target);
        let parameters = parameters.map(HSTRING::from);
        let mut info = SHELLEXECUTEINFOW {
            cbSize: size_of::<SHELLEXECUTEINFOW>() as u32,
            // This thread ends right after, so don't continue in the background.
            fMask: SEE_MASK_NOASYNC | SEE_MASK_FLAG_NO_UI,
            lpVerb: w!("open"),
            lpFile: PCWSTR(target.as_ptr()),
            lpParameters: parameters.as_ref().map_or(PCWSTR::null(), |text| PCWSTR(text.as_ptr())),
            nShow: SW_SHOWNORMAL.0,
            ..Default::default()
        };
        // Windows only lets the program with the last input bring a window to the front.
        // This input does nothing else. GlazeWM does the same.
        let input = INPUT { r#type: INPUT_MOUSE, ..Default::default() };
        unsafe {
            SendInput(&[input], size_of::<INPUT>() as i32);
            let com = CoInitializeEx(None, COINIT_APARTMENTTHREADED);
            let result = ShellExecuteExW(&mut info);
            if com.is_ok() {
                CoUninitialize();
            }
            Ok(result?)
        }
    }
}

#[cfg(not(windows))]
mod system {
    use std::process::{Command, Stdio};

    use crate::Result;

    const PROGRAM: &str = if cfg!(target_os = "macos") { "open" } else { "xdg-open" };

    pub fn open(target: &str) -> Result<()> {
        start(&[target])
    }

    pub fn open_text(path: &str) -> Result<()> {
        if cfg!(target_os = "macos") { start(&["-t", path]) } else { start(&[path]) }
    }

    fn start(arguments: &[&str]) -> Result<()> {
        let mut process = Command::new(PROGRAM)
            .args(arguments)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()?;
        // The system remembers a program that ended until someone asks how it went.
        std::thread::spawn(move || process.wait());
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::allowed;

    #[test]
    fn only_allows_the_links_of_the_widget() {
        assert!(allowed("github", "https://github.com/a/b/pull/1#issuecomment-2").is_some());
        assert!(allowed("azure-devops", "https://dev.azure.com/a/b%20c/_git/d").is_some());
        assert!(allowed("web", "http://localhost:3000/?a=1&b=2").is_some());
        for (kind, link) in [
            ("github", "https://github.com.example.com/"),
            ("github", "https://github.com@example.com/"),
            ("github", "https://user:password@github.com/"),
            ("github", "https://github.com:8443/"),
            ("github", "http://github.com/"),
            ("azure-devops", "https://github.com/"),
            ("web", "file:///C:/Windows/System32/calc.exe"),
            ("web", "calc.exe"),
            ("other", "https://github.com/"),
        ] {
            assert!(allowed(kind, link).is_none(), "{kind} {link}");
        }
    }
}
