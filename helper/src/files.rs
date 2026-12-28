//! Reads and writes the files of the widgets, which are outside of this repository.

use std::fs;
use std::io::ErrorKind;
use std::path::{Path, PathBuf};

use crate::Result;

pub fn home() -> Result<PathBuf> {
    Ok(std::env::home_dir().ok_or("There is no home folder.")?)
}

/// Where the tokens are.
pub fn token_path(name: &str) -> Result<PathBuf> {
    Ok(home()?.join(".glzr").join(name))
}

/// Returns none when the file doesn't exist.
pub fn read(path: &Path) -> Result<Option<String>> {
    match fs::read_to_string(path) {
        // Some editors start a file with a byte order mark.
        Ok(text) => Ok(Some(text.trim_start_matches('\u{feff}').to_string())),
        Err(error) if error.kind() == ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error.into()),
    }
}

/// Replaces the file at once, so that it's never left half written.
pub fn write(path: &Path, text: &str) -> Result<()> {
    if let Some(folder) = path.parent() {
        fs::create_dir_all(folder)?;
    }
    // A link, for example to a folder with dotfiles, has to stay a link.
    let path = fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
    let mut name = path.file_name().ok_or("That is not a file.")?.to_os_string();
    name.push(format!(".{}.new", std::process::id()));
    let new = path.with_file_name(name);
    let result = fs::write(&new, text).and_then(|()| fs::rename(&new, &path));
    if result.is_err() {
        let _ = fs::remove_file(&new);
    }
    Ok(result?)
}
