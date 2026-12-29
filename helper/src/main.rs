//! Does everything for the widgets that a web page can't. One helper runs as long as the
//! bar is open, and works for the bar and all popups.
//!
//! It reads one JSON request per line, like `{"id":"1","call":{"github":{"action":"unread"}}}`,
//! and prints one JSON message per line: a reply with the same id, or something that
//! changed. Every part has its own file, and every request its own thread, so a slow one
//! never holds up the rest. A new part only needs a line in `Call` and in `run`.
//!
//! Media and audio stay on the main thread. Every system has its own `Backend` for those.

use std::io::{self, BufRead, Write};
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::sync::mpsc::{self, RecvTimeoutError, Sender};
use std::thread;
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use serde_json::Value;

mod azure_devops;
#[cfg(target_os = "linux")]
#[path = "linux.rs"]
mod backend;
#[cfg(target_os = "macos")]
#[path = "macos.rs"]
mod backend;
#[cfg(windows)]
#[path = "windows.rs"]
mod backend;
mod config;
mod files;
mod github;
mod github_actions;
mod health;
mod internet;
mod net;
mod open;
mod pipelines;
mod secrets;

#[cfg(not(any(windows, target_os = "linux", target_os = "macos")))]
compile_error!("There is no backend for this system.");

use backend::Backend;
use internet::Internet;

pub type Result<T> = std::result::Result<T, Box<dyn std::error::Error>>;

/// Zebar doesn't stop the processes of a widget that closes, so stop when the widget no
/// longer sends anything. It pings every 30 seconds.
const MAX_SILENCE: Duration = Duration::from_secs(150);
/// The systems don't report every audio change, so look for them as well: more often
/// while the media popup is open, which says so every few seconds.
const INTERVAL: Duration = Duration::from_millis(1000);
const POPUP_INTERVAL: Duration = Duration::from_millis(500);
const POPUP_SILENCE: Duration = Duration::from_secs(10);
/// How long to wait before trying media and audio again after they failed to start.
const RETRY: Duration = Duration::from_secs(10);

/// What the widgets can ask for.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
enum Call {
    Ping,
    /// The media popup is open.
    WatchMedia,
    Media(Command),
    Config(config::Action),
    Github(github::Action),
    GithubActions(github_actions::Action),
    AzureDevops(azure_devops::Action),
    Pipelines(pipelines::Action),
    Health(health::Action),
    Open(open::Link),
}

fn run(call: Call) -> Result<Value> {
    match call {
        Call::Config(action) => config::run(action),
        Call::Github(action) => github::run(action),
        Call::GithubActions(action) => github_actions::run(action),
        Call::AzureDevops(action) => azure_devops::run(action),
        Call::Pipelines(action) => pipelines::run(action),
        Call::Health(action) => health::run(action),
        Call::Open(link) => open::run(link),
        // The main thread handles these.
        Call::Ping | Call::WatchMedia | Call::Media(_) => Ok(Value::Null),
    }
}

#[derive(Clone, Default, PartialEq, Serialize)]
pub struct State {
    pub media: Vec<Media>,
    /// Missing when this system can't control the audio of each app.
    pub apps: Option<Vec<App>>,
    pub outputs: Vec<Output>,
}

#[derive(Clone, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Media {
    pub id: String,
    pub app: String,
    pub title: String,
    pub artist: String,
    /// The id of an `art` message.
    pub art: Option<String>,
    pub playing: bool,
    /// Seconds at `updated_at`, which is in milliseconds since the Unix epoch.
    pub position: f64,
    pub updated_at: u64,
    pub duration: f64,
    pub rate: f64,
    pub can_toggle: bool,
    pub can_next: bool,
    pub can_previous: bool,
    pub can_seek: bool,
}

#[derive(Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct App {
    pub id: String,
    pub name: String,
    pub volume: u8,
    pub muted: bool,
    pub active: bool,
    pub can_route: bool,
    /// The chosen output, or none to follow the default one.
    pub output: Option<String>,
}

#[derive(Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Output {
    pub id: String,
    pub name: String,
    /// Missing when the output has no volume control.
    pub volume: Option<u8>,
    pub muted: Option<bool>,
    pub is_default: bool,
}

#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum Command {
    Toggle { id: String },
    Next { id: String },
    Previous { id: String },
    Seek { id: String, position: f64 },
    AppVolume { id: String, volume: u8 },
    AppMute { id: String, muted: bool },
    AppOutput { id: String, output: Option<String> },
    OutputVolume { id: String, volume: u8 },
    OutputMute { id: String, muted: bool },
    DefaultOutput { id: String },
}

#[derive(Serialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum Message<'a> {
    Reply { id: &'a str, result: Option<Value>, error: Option<String> },
    Config { settings: &'a Value, error: Option<&'a str> },
    Internet { status: Internet },
    State(&'a State),
    Art { id: &'a str, url: &'a str },
    /// Something went wrong with media or audio.
    Error { message: String },
}

pub enum Event {
    /// The widgets are still there.
    Ping,
    WatchMedia,
    Media(Command),
    /// The backend noticed a change.
    Changed,
    Closed,
}

pub fn print(message: &Message) -> Result<()> {
    let mut line = serde_json::to_vec(message)?;
    line.push(b'\n');
    let mut stdout = io::stdout().lock();
    stdout.write_all(&line)?;
    stdout.flush()?;
    Ok(())
}

fn read_requests(events: Sender<Event>) {
    for line in io::stdin().lock().lines() {
        let Ok(line) = line else { break };
        // Never print what is wrong with a request: it can have a token in it.
        let mut request = serde_json::from_str::<Value>(&line).unwrap_or_default();
        let id = request["id"].as_str().map(str::to_string);
        let call = request.get_mut("call").map(Value::take).unwrap_or_default();
        let event = match serde_json::from_value(call) {
            Ok(Call::Ping) => Event::Ping,
            Ok(Call::WatchMedia) => Event::WatchMedia,
            Ok(Call::Media(command)) => Event::Media(command),
            Ok(call) => {
                thread::spawn(move || reply(id, || run(call)));
                Event::Ping
            }
            Err(_) => {
                reply(id, || Err("The helper doesn't know this request.".into()));
                Event::Ping
            }
        };
        if events.send(event).is_err() {
            return;
        }
    }
    let _ = events.send(Event::Closed);
}

/// Always replies, even when the work fails in a way that nobody expected.
fn reply(id: Option<String>, work: impl FnOnce() -> Result<Value>) {
    let result = catch_unwind(AssertUnwindSafe(work))
        .unwrap_or_else(|_| Err("The request failed.".into()));
    let Some(id) = id else { return };
    let (result, error) = match result {
        Ok(result) => (Some(result), None),
        Err(error) => (None, Some(error.to_string())),
    };
    let _ = print(&Message::Reply { id: &id, result, error });
}

fn main() -> Result<()> {
    let (sender, events) = mpsc::channel();
    config::prepare();
    thread::spawn(config::watch);
    thread::spawn(internet::watch);
    let requests = sender.clone();
    thread::spawn(move || read_requests(requests));

    let mut backend = None;
    let mut last_start: Option<Instant> = None;
    let mut last_state = None;
    let mut last_error = String::new();
    let mut last_request = Instant::now();
    let mut last_popup: Option<Instant> = None;
    loop {
        // Everything else still works without media and audio.
        if backend.is_none() && last_start.is_none_or(|start| start.elapsed() > RETRY) {
            last_start = Some(Instant::now());
            match Backend::new(sender.clone()) {
                Ok(started) => backend = Some(started),
                Err(error) => print_new_error(&mut last_error, error.to_string())?,
            }
        }
        if let Some(backend) = &mut backend {
            match backend.state() {
                Ok(state) => {
                    last_error.clear();
                    for (id, url) in backend.take_art() {
                        print(&Message::Art { id: &id, url: &url })?;
                    }
                    if last_state.as_ref() != Some(&state) {
                        print(&Message::State(&state))?;
                        last_state = Some(state);
                    }
                }
                Err(error) => print_new_error(&mut last_error, error.to_string())?,
            }
        }

        // Handle everything that is waiting before looking at the state again.
        let has_popup = last_popup.is_some_and(|popup| popup.elapsed() < POPUP_SILENCE);
        let mut event = events.recv_timeout(if has_popup { POPUP_INTERVAL } else { INTERVAL });
        loop {
            if matches!(event, Ok(Event::Ping | Event::WatchMedia | Event::Media(_))) {
                last_request = Instant::now();
            }
            match event {
                Ok(Event::Ping | Event::Changed) => {}
                Ok(Event::WatchMedia) => last_popup = Some(Instant::now()),
                Ok(Event::Media(command)) => {
                    let result = match &mut backend {
                        Some(backend) => backend.run(command),
                        None => Err("Media and audio are not available.".into()),
                    };
                    if let Err(error) = result {
                        print(&Message::Error { message: error.to_string() })?;
                    }
                }
                Ok(Event::Closed) | Err(RecvTimeoutError::Disconnected) => return Ok(()),
                Err(RecvTimeoutError::Timeout) => break,
            }
            event = events.recv_timeout(Duration::ZERO);
        }
        if last_request.elapsed() > MAX_SILENCE {
            return Ok(());
        }
    }
}

fn print_new_error(last_error: &mut String, message: String) -> Result<()> {
    if message != *last_error {
        print(&Message::Error { message: message.clone() })?;
        *last_error = message;
    }
    Ok(())
}

/// The text in a JSON value, or an empty one for anything else.
pub fn text(value: &Value) -> String {
    value.as_str().unwrap_or_default().to_string()
}

pub fn art_id(bytes: &[u8]) -> String {
    use std::hash::{DefaultHasher, Hash, Hasher};
    let mut hasher = DefaultHasher::new();
    bytes.hash(&mut hasher);
    format!("{:x}", hasher.finish())
}

pub fn to_percent(volume: f32) -> u8 {
    (volume.clamp(0.0, 1.0) * 100.0).round() as u8
}

pub fn from_percent(volume: u8) -> f32 {
    f32::from(volume.min(100)) / 100.0
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn knows_the_requests_of_the_widgets() {
        for call in [
            json!("ping"),
            json!("watchMedia"),
            json!({ "media": { "type": "seek", "id": "a", "position": 1.5 } }),
            json!({ "config": { "action": "edit" } }),
            json!({ "github": { "action": "unread" } }),
            json!({ "github": { "action": "all", "page": 2 } }),
            json!({ "githubActions": { "action": "runs" } }),
            json!({ "githubActions": { "action": "save", "repository": "a/b" } }),
            json!({ "githubActions": { "action": "saveToken", "owner": "", "token": "x" } }),
            json!({ "azureDevops": { "action": "badge" } }),
            json!({ "azureDevops": {
                "action": "list", "organization": "", "tab": "reviews", "filter": "active", "page": 1,
            } }),
            json!({ "pipelines": { "action": "runs" } }),
            json!({ "pipelines": { "action": "save", "pipeline": {
                "organization": "a", "project": "b", "id": 1, "name": "c",
            } } }),
            json!({ "pipelines": { "action": "remove", "organization": "a", "id": 1 } }),
            json!({ "health": { "action": "check" } }),
            json!({ "health": { "action": "add", "check": { "url": "https://a" } } }),
            json!({ "open": { "kind": "github", "url": "https://github.com/" } }),
        ] {
            assert!(serde_json::from_value::<Call>(call.clone()).is_ok(), "{call}");
        }
        for call in [json!(null), json!("other"), json!({ "github": { "action": "delete" } })] {
            assert!(serde_json::from_value::<Call>(call.clone()).is_err(), "{call}");
        }
    }
}
