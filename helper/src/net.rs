//! What the parts that use the network share.

use std::error::Error;
use std::io;
use std::net::{SocketAddr, ToSocketAddrs};
use std::sync::mpsc::{self, Receiver};
use std::thread;
use std::time::Duration;

use reqwest::blocking::{Client, ClientBuilder};
use reqwest::redirect::Policy;

/// A client that quickly falls back to IPv4 when IPv6 doesn't work. It uses the proxy
/// of the system, or of the `HTTPS_PROXY` environment variable.
pub fn client(timeout: Duration) -> ClientBuilder {
    Client::builder().timeout(timeout).user_agent("zebar-widget").redirect(Policy::none())
}

/// Runs `attempt` for every address of a host at once, because IPv6 or IPv4 may be
/// broken. Looking up a name has no timeout, so that happens on another thread too.
/// The receiver gets every result, and is disconnected after the last one.
pub fn try_addresses<T: Send + 'static>(
    host: &str,
    port: u16,
    attempt: impl Fn(SocketAddr) -> io::Result<T> + Clone + Send + 'static,
) -> Receiver<io::Result<T>> {
    let host = host.to_string();
    let (sender, results) = mpsc::channel();
    thread::spawn(move || match (host.as_str(), port).to_socket_addrs() {
        Ok(addresses) => {
            for address in addresses {
                let sender = sender.clone();
                let attempt = attempt.clone();
                thread::spawn(move || sender.send(attempt(address)));
            }
        }
        Err(error) => {
            let _ = sender.send(Err(error));
        }
    });
    results
}

/// The message of the error that caused all others, without its number.
pub fn reason(error: &dyn Error) -> String {
    let mut cause = error;
    while let Some(source) = cause.source() {
        cause = source;
    }
    let message = cause.to_string();
    message.split(" (os error").next().unwrap_or(&message).to_string()
}
