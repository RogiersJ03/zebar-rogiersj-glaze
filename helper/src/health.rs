//! Runs the health checks, and reads and writes their config file.

use std::net::{IpAddr, TcpStream, UdpSocket};
use std::sync::mpsc::RecvTimeoutError;
use std::thread;
use std::time::{Duration, Instant};

use reqwest::blocking::Client;
use reqwest::redirect::Policy;
use reqwest::Url;
use serde::Serialize;
use serde_json::{json, Value};

use crate::internet::{self, Internet};
use crate::{files, net, open, Result};

const CONFIG: &str = "zebar-health-checks.json";
const DEFAULT_CONFIG: &str =
    "{\n  \"intervalSeconds\": 60,\n  \"timeoutSeconds\": 10,\n  \"checks\": []\n}\n";

pub fn run(action: &str) -> Result<Value> {
    match action {
        "check" => Ok(check(&read()?)),
        "read" => Ok(json!({ "text": read()? })),
        "save" => {
            files::write(CONFIG, &std::env::var("ZEBAR_HEALTH_CONFIG")?)?;
            Ok(json!({ "saved": true }))
        }
        "edit" => {
            let path = files::path(CONFIG)?;
            if !path.exists() {
                files::write(CONFIG, DEFAULT_CONFIG)?;
            }
            open::open_text(&path.to_string_lossy())?;
            Ok(json!({ "opened": true }))
        }
        _ => Err("Unknown action.".into()),
    }
}

fn read() -> Result<String> {
    Ok(files::read(CONFIG)?.unwrap_or_else(|| DEFAULT_CONFIG.to_string()))
}

struct Config {
    interval: u64,
    timeout: Duration,
    checks: Vec<Check>,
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

fn check(config: &str) -> Value {
    let Some(config) = parse_config(config) else { return json!({ "error": "bad-config" }) };
    // Start every check at once, then wait for them together.
    let timeout = config.timeout;
    let running: Vec<_> = config
        .checks
        .into_iter()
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
    json!({ "checks": reports, "intervalSeconds": config.interval })
}

/// Returns none when the config is not valid.
fn parse_config(text: &str) -> Option<Config> {
    let config: Value = serde_json::from_str(text).ok()?;
    let seconds = |key: &str, default: u64, minimum: u64| match &config[key] {
        Value::Null => Some(default),
        value => match number(value)?.round() {
            0.0 => Some(default),
            seconds => Some((seconds as u64).max(minimum)),
        },
    };
    Some(Config {
        interval: seconds("intervalSeconds", 60, 10)?,
        timeout: Duration::from_secs(seconds("timeoutSeconds", 10, 1)?),
        checks: list(&config["checks"])
            .into_iter()
            .map(|check| {
                Some(Check {
                    name: text_of(&check["name"]),
                    url: text_of(&check["url"]),
                    expected: list(&check["expectedStatus"])
                        .into_iter()
                        .map(|status| Some(number(status)? as u16))
                        .collect::<Option<_>>()?,
                })
            })
            .collect::<Option<_>>()?,
    })
}

/// A single value counts as a list too, and nothing as an empty one.
fn list(value: &Value) -> Vec<&Value> {
    match value {
        Value::Null => Vec::new(),
        Value::Array(values) => values.iter().filter(|value| !value.is_null()).collect(),
        value => vec![value],
    }
}

fn number(value: &Value) -> Option<f64> {
    value.as_f64().or_else(|| value.as_str()?.trim().parse().ok())
}

fn text_of(value: &Value) -> String {
    match value {
        Value::Null => String::new(),
        Value::String(text) => text.clone(),
        value => value.to_string(),
    }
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
        let config = json!({ "timeoutSeconds": 1, "checks": [{ "url": url, "expectedStatus": expected }] });
        check(&config.to_string())["checks"][0].clone()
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
            (denied, json!(["200", 401]), true, "HTTP 401"),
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
    fn reads_the_config() {
        assert!(parse_config("{ nope").is_none());
        let config = parse_config(DEFAULT_CONFIG).unwrap();
        assert_eq!((config.interval, config.timeout.as_secs(), config.checks.len()), (60, 10, 0));
        let config = parse_config(r#"{"intervalSeconds": 1, "timeoutSeconds": 0, "checks": [null, {"url": "a"}]}"#).unwrap();
        assert_eq!((config.interval, config.timeout.as_secs(), config.checks.len()), (10, 10, 1));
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
