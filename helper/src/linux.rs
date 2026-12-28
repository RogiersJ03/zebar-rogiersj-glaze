// Media and audio don't work on Linux yet, only the internet check does. See "Linux"
// in the README for how to add them.

use std::sync::mpsc::Sender;

use crate::{Command, Event, Result, State};

const UNSUPPORTED: &str = "Media and audio don't work on Linux yet.";

pub struct Backend;

impl Backend {
    pub fn new(_events: Sender<Event>, _with_art: bool) -> Result<Self> {
        Ok(Self)
    }

    pub fn state(&mut self) -> Result<State> {
        Err(UNSUPPORTED.into())
    }

    pub fn take_art(&mut self) -> Vec<(String, String)> {
        Vec::new()
    }

    pub fn run(&mut self, command: Command) -> Result<()> {
        match command {
            Command::Ping => Ok(()),
            _ => Err(UNSUPPORTED.into()),
        }
    }
}
