//! The settings of the widgets: `~/.config/zebar/zebar-rogiersj-glaze.json`. What can be
//! in there, and the defaults, come from `config.schema.json`.

use std::path::{Path, PathBuf};
use std::sync::{LazyLock, Mutex, MutexGuard, PoisonError};
use std::time::Duration;
use std::thread;

use serde::Deserialize;
use serde_json::{json, Map, Value};

use crate::{files, open, print, Message, Result};

const WATCH_INTERVAL: Duration = Duration::from_secs(1);

static SCHEMA: LazyLock<Value> = LazyLock::new(|| {
    serde_json::from_str(include_str!("../../config.schema.json")).expect("The schema is valid.")
});
static CURRENT: LazyLock<Mutex<Current>> = LazyLock::new(|| {
    Mutex::new(Current {
        text: None,
        is_loaded: false,
        settings: defaults(&SCHEMA),
        error: None,
    })
});
/// Only one change at a time.
static CHANGING: Mutex<()> = Mutex::new(());

struct Current {
    /// None without a file.
    text: Option<String>,
    is_loaded: bool,
    /// The last ones that were valid, with the defaults for what is left out.
    settings: Value,
    error: Option<String>,
}

#[derive(Deserialize)]
#[serde(tag = "action", rename_all = "camelCase")]
pub enum Action {
    /// Opens the file in the editor.
    Edit,
}

pub fn run(action: Action) -> Result<Value> {
    match action {
        Action::Edit => {
            let path = path()?;
            create(&path)?;
            open::open_text(&path.to_string_lossy())?;
            Ok(json!({ "opened": true }))
        }
    }
}

fn path() -> Result<PathBuf> {
    Ok(files::home()?.join(".config").join("zebar").join("zebar-rogiersj-glaze.json"))
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    // A thread that failed never leaves these half changed.
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

pub fn settings() -> Value {
    lock(&CURRENT).settings.clone()
}

pub fn seconds(section: &str, key: &str) -> Duration {
    Duration::from_secs(settings()[section][key].as_u64().unwrap_or(60))
}

/// Creates the file with the defaults when there is none, and reports the settings.
pub fn prepare() {
    // The defaults also work without a file.
    let _ = path().and_then(|path| create(&path));
    reload();
}

fn create(path: &Path) -> Result<()> {
    if !path.exists() {
        files::write(path, &default_text()?)?;
    }
    Ok(())
}

/// Reports the settings again when the file changes.
pub fn watch() {
    loop {
        thread::sleep(WATCH_INTERVAL);
        reload();
    }
}

/// Reads the file again, and reports it when something changed.
pub fn reload() {
    // Saving takes some editors a moment, so look twice before believing a mistake.
    let mut result = read_file();
    if has_changed(&result) && !matches!(result, Ok((Some(_), Ok(_)))) {
        thread::sleep(Duration::from_millis(300));
        result = read_file();
    }
    if !has_changed(&result) {
        return;
    }
    let mut current = lock(&CURRENT);
    current.is_loaded = true;
    match result {
        Ok((text, Ok(settings))) => {
            current.text = text;
            current.settings = settings;
            current.error = None;
        }
        Ok((text, Err(error))) => {
            current.text = text;
            current.error = Some(error);
        }
        Err(error) => current.error = Some(format!("The file can't be read: {error}")),
    }
    let message = Message::Config { settings: &current.settings, error: current.error.as_deref() };
    let _ = print(&message);
}

/// The text of the file, and the settings in it or what is wrong with them.
type Contents = (Option<String>, std::result::Result<Value, String>);

fn read_file() -> Result<Contents> {
    let text = files::read(&path()?)?;
    let settings = match &text {
        Some(text) => parse(text),
        None => Ok(defaults(&SCHEMA)),
    };
    Ok((text, settings))
}

fn has_changed(contents: &Result<Contents>) -> bool {
    let current = lock(&CURRENT);
    match contents {
        _ if !current.is_loaded => true,
        Ok((text, settings)) => {
            *text != current.text || settings.as_ref().err() != current.error.as_ref()
        }
        Err(_) => current.error.is_none(),
    }
}

/// Changes the file, and leaves everything else in it as it was.
pub fn change(change: impl FnOnce(&mut Map<String, Value>) -> Result<()>) -> Result<()> {
    let _guard = lock(&CHANGING);
    let path = path()?;
    let text = match files::read(&path)? {
        Some(text) => text,
        None => default_text()?,
    };
    files::write(&path, &change_text(&text, change)?)?;
    reload();
    Ok(())
}

fn change_text(
    text: &str,
    change: impl FnOnce(&mut Map<String, Value>) -> Result<()>,
) -> Result<String> {
    parse(text)?;
    let mut file: Value = serde_json::from_str(text)?;
    change(file.as_object_mut().ok_or("The settings are not an object.")?)?;
    let text = to_text(&file)?;
    parse(&text)?;
    Ok(text)
}

fn to_text(value: &Value) -> Result<String> {
    Ok(format!("{}\n", serde_json::to_string_pretty(value)?))
}

fn default_text() -> Result<String> {
    let mut file = Map::new();
    if let Some(schema) = schema_link() {
        file.insert("$schema".to_string(), schema.into());
    }
    if let Value::Object(defaults) = defaults(&SCHEMA) {
        file.extend(defaults);
    }
    to_text(&Value::Object(file))
}

/// The helper runs in the folder of this pack, which has the schema.
fn schema_link() -> Option<String> {
    let schema = std::env::current_dir().ok()?.join("config.schema.json");
    let schema = schema.is_file().then_some(schema)?;
    let from_home = schema.strip_prefix(files::home().ok()?).ok()?;
    // From `~/.config/zebar`.
    Some(format!("../../{}", from_home.to_string_lossy().replace('\\', "/")))
}

/// The settings in the text, with the defaults for what is left out, or what is wrong.
fn parse(text: &str) -> std::result::Result<Value, String> {
    let file: Value =
        serde_json::from_str(text).map_err(|error| format!("Not valid JSON: {error}."))?;
    let mut problems = Vec::new();
    validate(&file, &SCHEMA, "", &mut problems);
    if !problems.is_empty() {
        return Err(problems.join("\n"));
    }
    let mut settings = defaults(&SCHEMA);
    merge(&mut settings, file);
    Ok(settings)
}

fn defaults(schema: &Value) -> Value {
    let Some(properties) = schema["properties"].as_object() else {
        return schema["default"].clone();
    };
    let values = properties.iter().map(|(key, schema)| (key.clone(), defaults(schema)));
    Value::Object(values.filter(|(_, value)| !value.is_null()).collect())
}

fn merge(settings: &mut Value, changes: Value) {
    match (settings, changes) {
        (Value::Object(settings), Value::Object(changes)) => {
            for (key, value) in changes {
                merge(settings.entry(key).or_insert(Value::Null), value);
            }
        }
        (settings, changes) => *settings = changes,
    }
}

fn validate(value: &Value, schema: &Value, path: &str, problems: &mut Vec<String>) {
    let name = if path.is_empty() { "The file" } else { path };
    let types: Vec<&str> = match &schema["type"] {
        Value::Array(types) => types.iter().filter_map(Value::as_str).collect(),
        kind => kind.as_str().into_iter().collect(),
    };
    let is_type = |kind: &&str| match *kind {
        "object" => value.is_object(),
        "array" => value.is_array(),
        "string" => value.is_string(),
        "boolean" => value.is_boolean(),
        "integer" => value.is_i64() || value.is_u64(),
        _ => false,
    };
    if !types.iter().any(is_type) {
        let names: Vec<_> = types
            .iter()
            .map(|kind| match *kind {
                "object" => "an object like {…}",
                "array" => "a list like […]",
                "string" => "a text like \"…\"",
                "boolean" => "true or false",
                _ => "a whole number",
            })
            .collect();
        problems.push(format!("{name} must be {}.", names.join(" or ")));
        return;
    }
    if let Some(number) = value.as_f64() {
        if let Some(minimum) = schema["minimum"].as_f64().filter(|minimum| number < *minimum) {
            problems.push(format!("{name} must be at least {minimum}."));
        }
        if let Some(maximum) = schema["maximum"].as_f64().filter(|maximum| number > *maximum) {
            problems.push(format!("{name} must be at most {maximum}."));
        }
    }
    for (index, item) in value.as_array().into_iter().flatten().enumerate() {
        validate(item, &schema["items"], &format!("{path}[{index}]"), problems);
    }
    let Some(object) = value.as_object() else { return };
    let join = |key: &str| if path.is_empty() { key.to_string() } else { format!("{path}.{key}") };
    for (key, value) in object {
        match schema["properties"].get(key) {
            Some(schema) => validate(value, schema, &join(key), problems),
            None if schema["additionalProperties"] == false => {
                problems.push(format!("{} is not a setting.", join(key)))
            }
            None => {}
        }
    }
    for key in schema["required"].as_array().into_iter().flatten().filter_map(Value::as_str) {
        if !object.contains_key(key) {
            problems.push(format!("{} is missing.", join(key)));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    fn folder(name: &str) -> PathBuf {
        let folder = std::env::temp_dir().join(format!("bar-helper-{}-{name}", std::process::id()));
        fs::create_dir_all(&folder).unwrap();
        folder
    }

    #[test]
    fn uses_defaults_for_what_is_left_out() {
        let settings = parse(r#"{ "github": { "intervalSeconds": 30 } }"#).unwrap();
        assert_eq!(settings["github"]["intervalSeconds"], 30);
        assert_eq!(settings["azureDevops"]["intervalSeconds"], 120);
        assert_eq!(settings["bar"]["show"]["cpu"], true);
        assert_eq!(settings["health"]["checks"], json!([]));
        assert_eq!(parse("{}").unwrap(), defaults(&SCHEMA));
    }

    #[test]
    fn a_new_file_has_every_setting() {
        let mut file: Value = serde_json::from_str(&default_text().unwrap()).unwrap();
        file.as_object_mut().unwrap().remove("$schema");
        assert_eq!(file, defaults(&SCHEMA));
        assert!(parse(&file.to_string()).is_ok());
    }

    #[test]
    fn explains_mistakes() {
        for (text, problem) in [
            ("{ nope", "Not valid JSON: key must be a string at line 1 column 3."),
            ("[]", "The file must be an object like {…}."),
            (r#"{ "githb": {} }"#, "githb is not a setting."),
            (r#"{ "github": 5 }"#, "github must be an object like {…}."),
            (r#"{ "github": { "intervalSeconds": 1 } }"#, "github.intervalSeconds must be at least 10."),
            (r#"{ "github": { "intervalSeconds": "60" } }"#, "github.intervalSeconds must be a whole number."),
            (r#"{ "github": { "intervalSeconds": 60.5 } }"#, "github.intervalSeconds must be a whole number."),
            (r#"{ "azureDevops": { "organizations": [5] } }"#, "azureDevops.organizations[0] must be a text like \"…\"."),
            (r#"{ "popups": { "itemsPerPage": 51 } }"#, "popups.itemsPerPage must be at most 50."),
            (r#"{ "bar": { "show": { "cpu": "no" } } }"#, "bar.show.cpu must be true or false."),
            (r#"{ "health": { "checks": [{ "name": "a" }] } }"#, "health.checks[0].url is missing."),
            (
                r#"{ "health": { "checks": [{ "url": "a", "expectedStatus": "x" }] } }"#,
                "health.checks[0].expectedStatus must be a whole number or a list like […].",
            ),
            (
                r#"{ "health": { "checks": [{ "url": "a", "expectedStatus": [200, 9] }] } }"#,
                "health.checks[0].expectedStatus[1] must be at least 100.",
            ),
            (r#"{ "a": 1, "github": null }"#, "a is not a setting.\ngithub must be an object like {…}."),
        ] {
            assert_eq!(parse(text).unwrap_err(), problem, "{text}");
        }
    }

    #[test]
    fn only_changes_what_was_asked() {
        let text = "{\n  \"network\": {\n    \"intervalSeconds\": 2\n  },\n  \"bar\": {}\n}\n";
        let add = |file: &mut Map<String, Value>| {
            file.insert("health".to_string(), json!({ "checks": [{ "url": "a", "extra": true }] }));
            Ok(())
        };
        let changed = change_text(text, add).unwrap();
        assert!(changed.starts_with(&format!("{},\n  \"health\"", text.trim_end_matches("\n}\n"))));
        assert!(change_text("{ nope", add).is_err());
        let break_it = |file: &mut Map<String, Value>| {
            file.insert("bar".to_string(), json!(1));
            Ok(())
        };
        assert!(change_text(text, break_it).is_err());
    }

    #[test]
    fn only_creates_a_missing_file() {
        let folder = folder("create");
        let path = folder.join("deep").join("new.json");
        create(&path).unwrap();
        assert!(parse(&fs::read_to_string(&path).unwrap()).is_ok());
        fs::write(&path, "{ broken").unwrap();
        create(&path).unwrap();
        assert_eq!(fs::read_to_string(&path).unwrap(), "{ broken");
        fs::remove_dir_all(folder).unwrap();
    }

    #[test]
    fn keeps_links_when_writing() {
        let folder = folder("link");
        let (target, link) = (folder.join("target.json"), folder.join("link.json"));
        fs::write(&target, "old").unwrap();
        #[cfg(windows)]
        let linked = std::os::windows::fs::symlink_file(&target, &link);
        #[cfg(unix)]
        let linked = std::os::unix::fs::symlink(&target, &link);
        // Windows only allows this for administrators and in developer mode.
        if linked.is_ok() {
            files::write(&link, "new").unwrap();
            assert!(fs::symlink_metadata(&link).unwrap().is_symlink());
            assert_eq!(fs::read_to_string(&target).unwrap(), "new");
        }
        fs::remove_dir_all(folder).unwrap();
    }
}
