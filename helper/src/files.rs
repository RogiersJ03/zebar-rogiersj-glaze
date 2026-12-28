//! The settings of the widgets, which are outside of this repository.

use std::fs;
use std::io::ErrorKind;
use std::path::PathBuf;

use crate::Result;

pub fn path(name: &str) -> Result<PathBuf> {
    let home = std::env::home_dir().ok_or("There is no home folder.")?;
    Ok(home.join(".glzr").join(name))
}

/// Returns none when the file doesn't exist.
pub fn read(name: &str) -> Result<Option<String>> {
    match fs::read_to_string(path(name)?) {
        // Some editors start a file with a byte order mark.
        Ok(text) => Ok(Some(text.trim_start_matches('\u{feff}').to_string())),
        Err(error) if error.kind() == ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error.into()),
    }
}

/// Replaces the file at once, so that it's never left half written.
pub fn write(name: &str, text: &str) -> Result<()> {
    let path = path(name)?;
    if let Some(folder) = path.parent() {
        fs::create_dir_all(folder)?;
    }
    let new = path.with_file_name(format!("{name}.{}.new", std::process::id()));
    let result = fs::write(&new, text).and_then(|()| fs::rename(&new, &path));
    if result.is_err() {
        let _ = fs::remove_file(&new);
    }
    Ok(result?)
}
