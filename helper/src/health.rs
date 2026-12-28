//! Runs the health checks, and changes the list of them in the settings.

use std::net::{IpAddr, TcpStream, UdpSocket};
use std::sync::mpsc::RecvTimeoutError;
use std::thread;
use std::time::{Duration, Instant};

use reqwest::blocking::Client;
use reqwest::redirect::Policy;
use reqwest::Url;
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};

use crate::internet::{self, Internet};
use crate::{config, net, Result};

#[derive(Deserialize)]
#[serde(tag = "action", rename_all = "camelCase")]
pub enum Action {
    Check,
    Add { check: Map<String, Value> },
    Edit { original: Original, changes: Map<String, Value> },
    Remove { original: Original },
}

/// The check to change, as it was in the popup.
#[derive(Deserialize)]
pub struct Original {
    name: String,
    url: String,
}

pub fn run(action: Action) -> Result<Value> {
    if let Action::Check = action {
        config::reload();
        return Ok(check(&config::settings()["health"]));
    }
    config::change(|file| {
        let health = file.entry("health").or_insert_with(|| json!({}));
        let health = health.as_object_mut().ok_or("The health checks are not valid.")?;
        let checks = health.entry("checks").or_insert_with(|| json!([]));
        change(checks.as_array_mut().ok_or("The health checks are not a list.")?, action)
    })?;
    Ok(json!({ "saved": true }))
}

/// Keeps the order of the checks, and any other settings that they have.
fn change(checks: &mut Vec<Value>, action: Action) -> Result<()> {
    let find = |checks: &[Value], original: Original| {
        checks
            .iter()
            .position(|check| {
                text_of(&check["name"]) == original.name && text_of(&check["url"]) == original.url
            })
            .ok_or("That check is no longer in the settings.")
    };
    match action {
        Action::Check => {}
        Action::Add { check } => {
            let mut new = Map::new();
            set(&mut new, check);
            checks.push(Value::Object(new));
        }
        Action::Edit { original, changes } => {
            let index = find(checks, original)?;
            if let Some(check) = checks[index].as_object_mut() {
                set(check, changes);
            }
        }
        Action::Remove { original } => {
            let index = find(checks, original)?;
            checks.remove(index);
        }
    }
    Ok(())
}

/// Null removes a setting.
fn set(check: &mut Map<String, Value>, changes: Map<String, Value>) {
    for (key, value) in changes {
        if value.is_null() {
            check.shift_remove(&key);
        } else {
            check.insert(key, value);
        }
    }
}

#[derive(Clone)]
struct Check {
    name: String,
    url: String,
    expected: Vec<u16>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Report {
    name: String,
    url: String,
    expected_status: Vec<u16>,
    healthy: bool,
    /// Without a connection, no answer says nothing about the service itself.
    unknown: bool,
    detail: String,
    milliseconds: u64,
}

/// Where an address is.
#[derive(Clone, Copy, Debug, PartialEq)]
enum Scope {
    Pc,
    Network,
    Internet,
}

enum Outcome {
    Answered { healthy: bool, detail: String },
    Unanswered { scope: Scope, detail: String },
    Invalid(String),
}

fn check(settings: &Value) -> Value {
    // Start every check at once, then wait for them together.
    let timeout = Duration::from_secs(settings["timeoutSeconds"].as_u64().unwrap_or(10));
    let running: Vec<_> = list(&settings["checks"])
        .into_iter()
        .map(read_check)
        .map(|check| {
            let job = check.clone();
            let thread = thread::spawn(move || {
                let start = Instant::now();
                let outcome = run_check(&job, timeout);
                (outcome, start.elapsed().as_millis() as u64)
            });
            (check, thread)
        })
        .collect();
    let results: Vec<_> = running
        .into_iter()
        .map(|(check, thread)| {
            let failed = |_| (Outcome::Invalid("The check failed.".to_string()), 0);
            (check, thread.join().unwrap_or_else(failed))
        })
        .collect();

    let is_unanswered = |wanted: Scope| {
        results.iter().any(|(_, (outcome, _))| {
            matches!(outcome, Outcome::Unanswered { scope, .. } if *scope == wanted)
        })
    };
    let has_network = !is_unanswered(Scope::Network) || has_network();
    let has_internet = !is_unanswered(Scope::Internet) || internet::now() == Internet::Online;

    let reports: Vec<_> = results
        .into_iter()
        .map(|(check, (outcome, milliseconds))| {
            let (healthy, unknown, detail) = match outcome {
                Outcome::Answered { healthy, detail } => (healthy, false, detail),
                Outcome::Unanswered { scope: Scope::Network, .. } if !has_network => {
                    (false, true, "no network connection".to_string())
                }
                Outcome::Unanswered { scope: Scope::Internet, .. } if !has_internet => {
                    (false, true, "no internet connection".to_string())
                }
                Outcome::Unanswered { detail, .. } | Outcome::Invalid(detail) => {
                    (false, false, detail)
                }
            };
            Report {
                name: check.name,
                url: check.url,
                expected_status: check.expected,
                healthy,
                unknown,
                detail,
                milliseconds,
            }
        })
        .collect();
    json!({ "checks": reports })
}

fn read_check(check: &Value) -> Check {
    let expected = list(&check["expectedStatus"]).into_iter();
    Check {
        name: text_of(&check["name"]),
        url: text_of(&check["url"]),
        expected: expected.filter_map(|status| status.as_u64()?.try_into().ok()).collect(),
    }
}

/// A single value counts as a list too, and nothing as an empty one.
fn list(value: &Value) -> Vec<&Value> {
    match value {
        Value::Null => Vec::new(),
        Value::Array(values) => values.iter().collect(),
        value => vec![value],
    }
}

fn text_of(value: &Value) -> String {
    value.as_str().unwrap_or_default().to_string()
}

fn run_check(check: &Check, timeout: Duration) -> Outcome {
    let invalid = || Outcome::Invalid("Use an http://, https:// or tcp://host:port address".into());
    let Ok(url) = Url::parse(check.url.trim()) else { return invalid() };
    let Some(host) = url.host_str() else { return invalid() };
    let host = host.trim_start_matches('[').trim_end_matches(']');
    let scope = scope(host);
    let result = match (url.scheme(), url.port()) {
        ("tcp", Some(port)) => check_port(host, port, timeout),
        ("http" | "https", _) => check_page(url.clone(), &check.expected, timeout),
        _ => return invalid(),
    };
    match result {
        Ok((healthy, detail)) => Outcome::Answered { healthy, detail },
        Err(detail) => Outcome::Unanswered { scope, detail },
    }
}

/// Returns whether the page is healthy and why, or why there was no answer.
fn check_page(
    url: Url,
    expected: &[u16],
    timeout: Duration,
) -> std::result::Result<(bool, String), String> {
    // Follow redirects, unless the redirect itself is what is expected.
    let expects_redirect = expected.iter().any(|status| (300..400).contains(status));
    let redirects = if expects_redirect { Policy::none() } else { Policy::limited(20) };
    let response = net::client(timeout)
        .user_agent("zebar-health-check")
        .redirect(redirects)
        .build()
        .and_then(|client: Client| client.get(url).send())
        .map_err(|error| if error.is_timeout() { no_response(timeout) } else { net::reason(&error) })?;
    let status = response.status().as_u16();
    if expected.is_empty() {
        return Ok(((200..300).contains(&status), format!("HTTP {status}")));
    }
    if expected.contains(&status) {
        return Ok((true, format!("HTTP {status}")));
    }
    let expected: Vec<_> = expected.iter().map(u16::to_string).collect();
    Ok((false, format!("HTTP {status}, expected {}", expected.join(" or "))))
}

fn check_port(
    host: &str,
    port: u16,
    timeout: Duration,
) -> std::result::Result<(bool, String), String> {
    let deadline = Instant::now() + timeout;
    let attempt = move |address| TcpStream::connect_timeout(&address, timeout);
    let results = net::try_addresses(host, port, attempt);
    let mut failure = "The address was not found".to_string();
    loop {
        match results.recv_timeout(deadline.saturating_duration_since(Instant::now())) {
            Ok(Ok(_)) => return Ok((true, "Connected".to_string())),
            Ok(Err(error)) if error.kind() == std::io::ErrorKind::TimedOut => {
                failure = no_response(timeout)
            }
            Ok(Err(error)) => failure = net::reason(&error),
            Err(RecvTimeoutError::Timeout) => return Err(no_response(timeout)),
            Err(RecvTimeoutError::Disconnected) => return Err(failure),
        }
    }
}

fn no_response(timeout: Duration) -> String {
    format!("No response within {} s", timeout.as_secs())
}

fn scope(host: &str) -> Scope {
    let host = host.trim_end_matches('.').to_lowercase();
    let (is_pc, is_network) = match host.parse() {
        Ok(IpAddr::V4(ip)) => (ip.is_loopback(), ip.is_private() || ip.is_link_local()),
        Ok(IpAddr::V6(ip)) => (ip.is_loopback(), ip.is_unicast_link_local() || ip.is_unique_local()),
        Err(_) => {
            let endings = [".local", ".lan", ".home", ".internal", ".home.arpa"];
            let is_local = !host.contains('.') || endings.iter().any(|end| host.ends_with(end));
            (host == "localhost", is_local)
        }
    };
    match (is_pc, is_network) {
        (true, _) => Scope::Pc,
        (false, true) => Scope::Network,
        (false, false) => Scope::Internet,
    }
}

/// Whether there is a route to other networks. This sends nothing: connecting a UDP
/// socket only chooses the route. These addresses are reserved for documentation.
fn has_network() -> bool {
    [("0.0.0.0:0", "192.0.2.1:9"), ("[::]:0", "[2001:db8::1]:9")].iter().any(|(local, remote)| {
        UdpSocket::bind(local).and_then(|socket| socket.connect(remote)).is_ok()
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{Read, Write};
    use std::net::TcpListener;

    /// Serves `answer` to every request, and returns the port.
    fn serve(answer: &'static str) -> u16 {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        thread::spawn(move || {
            for stream in listener.incoming() {
                let mut stream = stream.unwrap();
                let _ = stream.read(&mut [0; 4096]);
                let _ = stream.write_all(answer.as_bytes());
            }
        });
        port
    }

    fn check_one(url: String, expected: Value) -> Value {
        let settings =
            json!({ "timeoutSeconds": 1, "checks": [{ "url": url, "expectedStatus": expected }] });
        check(&settings)["checks"][0].clone()
    }

    #[test]
    fn checks_the_status() {
        let ok = serve("HTTP/1.1 200 OK\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
        let denied = serve("HTTP/1.1 401 No\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
        let url = |port| format!("http://127.0.0.1:{port}/");
        for (port, expected, healthy, detail) in [
            (ok, json!(null), true, "HTTP 200"),
            (denied, json!(null), false, "HTTP 401"),
            (denied, json!(401), true, "HTTP 401"),
            (denied, json!([200, 401]), true, "HTTP 401"),
            (ok, json!([401, 403]), false, "HTTP 200, expected 401 or 403"),
        ] {
            let report = check_one(url(port), expected);
            assert_eq!((&report["healthy"], &report["detail"]), (&json!(healthy), &json!(detail)));
        }
    }

    #[test]
    fn only_follows_redirects_that_are_not_expected() {
        let redirect =
            serve("HTTP/1.1 302 Found\r\nLocation: http://127.0.0.1:1/\r\nConnection: close\r\n\r\n");
        let url = format!("http://127.0.0.1:{redirect}/");
        assert_eq!(check_one(url.clone(), json!(302))["healthy"], true);
        let followed = check_one(url, json!(null));
        assert_eq!((&followed["healthy"], &followed["unknown"]), (&json!(false), &json!(false)));
    }

    #[test]
    fn checks_ports() {
        let port = serve("");
        assert_eq!(check_one(format!("tcp://localhost:{port}"), json!(null))["detail"], "Connected");
        assert_eq!(check_one("tcp://127.0.0.1:1".to_string(), json!(null))["healthy"], false);
    }

    #[test]
    fn explains_wrong_addresses() {
        for url in ["", "example", "tcp://localhost", "ftp://example.com"] {
            let report = check_one(url.to_string(), json!(null));
            assert!(report["detail"].as_str().unwrap().starts_with("Use an http://"), "{url}");
        }
    }

    #[test]
    fn changes_the_list() {
        let mut checks = vec![
            json!({ "name": "a", "url": "https://a", "note": "keep", "expectedStatus": 401 }),
            json!({ "url": "https://b" }),
        ];
        let mut run = |action: Value| {
            let action = serde_json::from_value(action).unwrap();
            change(&mut checks, action).map(|()| json!(checks))
        };
        let check = json!({ "name": "c", "url": "https://c", "expectedStatus": null });
        let added = run(json!({ "action": "add", "check": check })).unwrap();
        assert_eq!(added[2], json!({ "name": "c", "url": "https://c" }));

        let edit = json!({
            "action": "edit",
            "original": { "name": "a", "url": "https://a" },
            "changes": { "name": "new", "url": "https://a", "expectedStatus": null },
        });
        let edited = run(edit.clone()).unwrap();
        assert_eq!(edited[0], json!({ "name": "new", "url": "https://a", "note": "keep" }));
        assert!(run(edit).is_err());

        let original = json!({ "name": "", "url": "https://b" });
        let left = run(json!({ "action": "remove", "original": original })).unwrap();
        assert_eq!((&left[0]["name"], &left[1]["name"]), (&json!("new"), &json!("c")));
    }

    #[test]
    fn knows_where_an_address_is() {
        for (host, expected) in [
            ("localhost", Scope::Pc),
            ("127.0.0.2", Scope::Pc),
            ("::1", Scope::Pc),
            ("nas", Scope::Network),
            ("printer.local", Scope::Network),
            ("172.16.0.1", Scope::Network),
            ("fd00::1", Scope::Network),
            ("172.32.0.1", Scope::Internet),
            ("example.com", Scope::Internet),
        ] {
            assert_eq!(scope(host), expected, "{host}");
        }
    }
}
