//! Checks whether the internet can be reached, by requesting a tiny page. What
//! Windows reports isn't enough: it can miss an outage behind the router, and says
//! that there is no internet for a while after connecting. Works on every system.

use std::io::{self, Read, Write};
use std::net::{SocketAddr, TcpStream, ToSocketAddrs};
use std::sync::mpsc::{self, Sender};
use std::thread;
use std::time::{Duration, Instant};

use serde::Serialize;

use crate::Event;

const INTERVAL: Duration = Duration::from_secs(15);
const OFFLINE_INTERVAL: Duration = Duration::from_secs(5);
const TIMEOUT: Duration = Duration::from_secs(5);

/// A page with a known answer.
struct Page {
    host: &'static str,
    port: u16,
    path: &'static str,
    status: u16,
    body: &'static str,
}

/// These use HTTP, because a network that asks to sign in can only answer that with a
/// page of its own. The first is what Windows itself uses. The second is only
/// requested when the first fails, as it may be blocked.
const PAGES: [Page; 2] = [
    Page {
        host: "www.msftconnecttest.com",
        port: 80,
        path: "/connecttest.txt",
        status: 200,
        body: "Microsoft Connect Test",
    },
    Page { host: "cp.cloudflare.com", port: 80, path: "/generate_204", status: 204, body: "" },
];

#[derive(Clone, Copy, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Internet {
    Online,
    /// Something else answered, like the sign-in page of a public network.
    Intercepted,
    Offline,
}

/// Reports the first result and every change, until the receiver is gone.
pub fn watch(events: Sender<Event>) {
    let mut last = None;
    loop {
        let hint = connectivity_hint();
        let internet = check(&PAGES, TIMEOUT);
        if last != Some(internet) {
            if events.send(Event::Internet(internet)).is_err() {
                return;
            }
            last = Some(internet);
        }
        let interval = if internet == Internet::Online { INTERVAL } else { OFFLINE_INTERVAL };
        let checked = Instant::now();
        while checked.elapsed() < interval && connectivity_hint() == hint {
            thread::sleep(Duration::from_secs(1));
        }
    }
}

fn check(pages: &'static [Page], timeout: Duration) -> Internet {
    let mut result = Internet::Offline;
    for page in pages {
        match request(page, timeout) {
            Internet::Online => return Internet::Online,
            Internet::Intercepted => result = Internet::Intercepted,
            Internet::Offline => {}
        }
    }
    result
}

/// Tries every address of the page at once, because IPv6 or IPv4 may be broken. Looking
/// up a name has no timeout of its own, so that happens on another thread too.
fn request(page: &'static Page, timeout: Duration) -> Internet {
    let deadline = Instant::now() + timeout;
    let (sender, results) = mpsc::channel();
    thread::spawn(move || {
        let Ok(addresses) = (page.host, page.port).to_socket_addrs() else { return };
        for address in addresses {
            let sender = sender.clone();
            thread::spawn(move || {
                let _ = sender.send(request_from(address, page, timeout));
            });
        }
    });

    let mut result = Internet::Offline;
    // Ends when every address was tried, or at the deadline.
    while let Ok(answer) = results.recv_timeout(deadline.saturating_duration_since(Instant::now())) {
        match answer {
            Ok(true) => return Internet::Online,
            Ok(false) => result = Internet::Intercepted,
            Err(_) => {}
        }
    }
    result
}

/// Returns whether the answer is the expected one.
fn request_from(address: SocketAddr, page: &Page, timeout: Duration) -> io::Result<bool> {
    let mut stream = TcpStream::connect_timeout(&address, timeout)?;
    stream.set_read_timeout(Some(timeout))?;
    stream.set_write_timeout(Some(timeout))?;
    let Page { host, path, .. } = page;
    // With HTTP/1.0, the answer is never sent in chunks.
    let request = format!("GET {path} HTTP/1.0\r\nHost: {host}\r\nConnection: close\r\n\r\n");
    stream.write_all(request.as_bytes())?;
    let mut answer = Vec::new();
    // The expected answers are small, unlike some sign-in pages.
    let read = stream.take(8192).read_to_end(&mut answer);
    // A connection that breaks halfway still means that something answered.
    if answer.is_empty() {
        read?;
        return Err(io::ErrorKind::UnexpectedEof.into());
    }
    let answer = String::from_utf8_lossy(&answer);
    let (head, body) = answer.split_once("\r\n\r\n").unwrap_or((&answer, ""));
    let status = head.split_whitespace().nth(1).and_then(|status| status.parse().ok());
    Ok(status == Some(page.status) && body.trim() == page.body)
}

/// What Windows thinks of the connection. Only used to check again when it changes.
#[cfg(windows)]
fn connectivity_hint() -> i32 {
    use windows::Win32::NetworkManagement::IpHelper::GetNetworkConnectivityHint;
    let mut hint = Default::default();
    let _ = unsafe { GetNetworkConnectivityHint(&mut hint) };
    hint.ConnectivityLevel.0
}

#[cfg(not(windows))]
fn connectivity_hint() -> i32 {
    0
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::TcpListener;

    const SHORT: Duration = Duration::from_millis(500);

    /// Serves `answer` to every request on a free port. Without one, it never answers.
    fn page(answer: Option<&'static str>) -> Page {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        thread::spawn(move || {
            let mut silent = Vec::new();
            for stream in listener.incoming() {
                let mut stream = stream.unwrap();
                let Some(answer) = answer else {
                    silent.push(stream);
                    continue;
                };
                let _ = stream.read(&mut [0; 1024]);
                let _ = stream.write_all(answer.as_bytes());
            }
        });
        Page { host: "localhost", port, path: "/", status: 200, body: "Expected" }
    }

    fn check_all<const N: usize>(pages: [Page; N]) -> Internet {
        check(Box::leak(Box::new(pages)), SHORT)
    }

    fn expected() -> Page {
        page(Some("HTTP/1.1 200 OK\r\nContent-Length: 8\r\n\r\nExpected"))
    }

    fn sign_in() -> Page {
        page(Some("HTTP/1.1 200 OK\r\n\r\n<html>Sign in</html>"))
    }

    fn redirect() -> Page {
        page(Some("HTTP/1.1 302 Found\r\nLocation: http://192.0.2.1/\r\n\r\n"))
    }

    fn refused() -> Page {
        let port = TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap().port();
        Page { host: "localhost", port, path: "/", status: 200, body: "Expected" }
    }

    fn unknown_host() -> Page {
        Page { host: "missing.invalid", port: 80, path: "/", status: 200, body: "Expected" }
    }

    #[test]
    fn online_when_one_page_answers() {
        assert_eq!(check_all([expected()]), Internet::Online);
        assert_eq!(check_all([refused(), expected()]), Internet::Online);
        assert_eq!(check_all([sign_in(), expected()]), Internet::Online);
    }

    #[test]
    fn intercepted_when_something_else_answers() {
        assert_eq!(check_all([sign_in(), sign_in()]), Internet::Intercepted);
        assert_eq!(check_all([redirect(), refused()]), Internet::Intercepted);
    }

    #[test]
    fn offline_without_an_answer() {
        assert_eq!(check_all([refused(), unknown_host()]), Internet::Offline);
    }

    #[test]
    fn stops_waiting_for_a_silent_server() {
        let start = Instant::now();
        assert_eq!(check_all([page(None), page(None)]), Internet::Offline);
        assert!(start.elapsed() < SHORT * 4);
    }
}
