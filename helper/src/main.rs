//! Does everything for the widgets that a web page can't. Most commands print one JSON
//! result and stop.
//!
//! `bar` and `art` keep running. They report what is playing, the apps that make sound
//! and the audio outputs, and control them. They print one JSON message per line and
//! read one JSON command per line. Every system has its own `Backend`, but the messages
//! are the same. For the bar, it also reports whether the internet can be reached.

use std::io::{self, BufRead, Write};
use std::sync::mpsc::{self, RecvTimeoutError, Sender};
use std::thread;
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};

#[cfg(target_os = "linux")]
#[path = "linux.rs"]
mod backend;
#[cfg(target_os = "macos")]
#[path = "macos.rs"]
mod backend;
#[cfg(windows)]
#[path = "windows.rs"]
mod backend;
mod azure_devops;
mod files;
mod github;
mod health;
mod internet;
mod net;
mod open;
mod secrets;

#[cfg(not(any(windows, target_os = "linux", target_os = "macos")))]
compile_error!("There is no backend for this system.");

use backend::Backend;
use internet::Internet;

pub type Result<T> = std::result::Result<T, Box<dyn std::error::Error>>;

/// Zebar doesn't stop the processes of a widget that closes, so stop when the
/// widget no longer sends anything. It pings every 30 seconds.
const MAX_SILENCE: Duration = Duration::from_secs(150);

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

#[derive(Debug, Deserialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum Command {
    Ping,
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
enum Message<'a> {
    State(&'a State),
    Art { id: &'a str, url: &'a str },
    Error { message: String },
    Internet { status: Internet },
}

pub enum Event {
    Line(String),
    /// The backend noticed a change.
    Changed,
    Internet(Internet),
    Closed,
}

fn print(message: &Message) -> Result<()> {
    let mut stdout = io::stdout().lock();
    serde_json::to_writer(&mut stdout, message)?;
    stdout.write_all(b"\n")?;
    stdout.flush()?;
    Ok(())
}

fn read_commands(events: Sender<Event>) {
    for line in io::stdin().lock().lines() {
        let Ok(line) = line else { break };
        if events.send(Event::Line(line)).is_err() {
            return;
        }
    }
    let _ = events.send(Event::Closed);
}

fn main() -> Result<()> {
    let arguments: Vec<String> = std::env::args().skip(1).collect();
    let arguments: Vec<&str> = arguments.iter().map(String::as_str).collect();
    let result = match arguments.as_slice() {
        ["bar"] => return watch(false),
        ["art"] => return watch(true),
        ["azure-devops", arguments @ ..] => azure_devops::run(arguments)?,
        ["github", action] => github::run(action, None)?,
        ["github", action, page] => github::run(action, Some(page))?,
        ["health", action] => health::run(action)?,
        ["open", kind] => open::run(kind)?,
        _ => return Err("Unknown command.".into()),
    };
    println!("{result}");
    Ok(())
}

fn watch(with_art: bool) -> Result<()> {
    // The systems don't report every audio change, so look for them as well.
    let interval = Duration::from_millis(if with_art { 500 } else { 1000 });

    let (sender, events) = mpsc::channel();
    let mut backend = Backend::new(sender.clone(), with_art)?;
    if !with_art {
        let sender = sender.clone();
        thread::spawn(move || internet::watch(sender));
    }
    thread::spawn(move || read_commands(sender));

    let mut last_state = None;
    let mut last_line = Instant::now();
    let mut last_error = String::new();
    loop {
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
            Err(error) => {
                let message = error.to_string();
                if message != last_error {
                    print(&Message::Error { message: message.clone() })?;
                    last_error = message;
                }
            }
        }

        // Handle everything that is waiting before looking at the state again.
        let mut event = events.recv_timeout(interval);
        loop {
            match event {
                Ok(Event::Line(line)) => {
                    last_line = Instant::now();
                    let result = serde_json::from_str(&line)
                        .map_err(Into::into)
                        .and_then(|command| backend.run(command));
                    if let Err(error) = result {
                        print(&Message::Error { message: error.to_string() })?;
                    }
                }
                Ok(Event::Changed) => {}
                Ok(Event::Internet(status)) => print(&Message::Internet { status })?,
                Ok(Event::Closed) | Err(RecvTimeoutError::Disconnected) => return Ok(()),
                Err(RecvTimeoutError::Timeout) => break,
            }
            event = events.recv_timeout(Duration::ZERO);
        }
        if last_line.elapsed() > MAX_SILENCE {
            return Ok(());
        }
    }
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
