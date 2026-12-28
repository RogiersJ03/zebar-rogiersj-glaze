//! Reads GitHub notifications, so that the token never has to be stored in the web page.

use std::time::Duration;

use reqwest::blocking::Client;
use reqwest::header::{HeaderMap, ACCEPT, LINK};
use reqwest::Url;
use serde::Deserialize;
use serde_json::{json, Value};

use crate::{config, files, net, secrets, Result};

const API: &str = "https://api.github.com/notifications";
const TOKEN: &str = "zebar-github-notifications-token.txt";
const ACCOUNT: &str = "github";

#[derive(Deserialize)]
#[serde(tag = "action", rename_all = "camelCase")]
pub enum Action {
    Unread,
    All { page: u32 },
    Save { token: String },
}

struct Page {
    items: Vec<Value>,
    next: Option<String>,
    last: Option<u32>,
}

pub fn run(action: Action) -> Result<Value> {
    let path = files::token_path(TOKEN)?;
    if let Action::Save { token } = &action {
        files::write(&path, &secrets::seal(ACCOUNT, token)?)?;
        return Ok(json!({ "saved": true }));
    }

    let Some(sealed) = files::read(&path)? else { return Ok(json!({ "error": "no-token" })) };
    // Anything else can't be sent in a header.
    let token = secrets::open(ACCOUNT, &sealed).ok().filter(|token| {
        !token.is_empty() && token.chars().all(|letter| letter.is_ascii_graphic())
    });
    let Some(token) = token else { return Ok(json!({ "error": "bad-token" })) };
    let client = net::client(Duration::from_secs(20)).build()?;
    let result = match action {
        Action::All { page } => all(&client, &token, page),
        _ => unread(&client, &token),
    };
    Ok(result.unwrap_or_else(|status| {
        let code = match status {
            401 => "bad-token",
            403 | 429 => "forbidden",
            _ => "unavailable",
        };
        json!({ "error": code })
    }))
}

fn unread(client: &Client, token: &str) -> std::result::Result<Value, u16> {
    let mut items = Vec::new();
    let mut next = Some(format!("{API}?per_page=50"));
    while let Some(url) = next {
        let mut page = get(client, token, &url)?;
        items.append(&mut page.items);
        next = page.next;
    }
    Ok(json!({ "items": items }))
}

fn all(client: &Client, token: &str, number: u32) -> std::result::Result<Value, u16> {
    let size = &config::settings()["popups"]["itemsPerPage"];
    let page = get(client, token, &format!("{API}?all=true&per_page={size}&page={number}"))?;
    let has_more = page.next.is_some();
    // GitHub leaves out the last page number when everything fits on one page.
    let count = page.last.or((!has_more).then_some(number));
    Ok(json!({ "items": page.items, "hasMore": has_more, "pageCount": count }))
}

/// Returns the status when it isn't 200, or 0 without a usable answer.
fn get(client: &Client, token: &str, url: &str) -> std::result::Result<Page, u16> {
    let response = client
        .get(url)
        .bearer_auth(token)
        .header(ACCEPT, "application/vnd.github+json")
        .send()
        .map_err(|_| 0u16)?;
    if response.status() != 200 {
        return Err(response.status().as_u16());
    }
    let next = find_link(response.headers(), "next").filter(|url| url.starts_with(API));
    let last = find_link(response.headers(), "last").and_then(|url| {
        let url = Url::parse(&url).ok()?;
        let page = url.query_pairs().find(|(key, _)| key == "page")?.1.parse().ok();
        page
    });
    let threads: Vec<Value> =
        response.text().ok().and_then(|text| serde_json::from_str(&text).ok()).ok_or(0u16)?;
    Ok(Page { items: threads.iter().map(describe).collect(), next, last })
}

/// Finds an address in a header like `<https://…>; rel="next", <https://…>; rel="last"`.
fn find_link(headers: &HeaderMap, relation: &str) -> Option<String> {
    headers.get(LINK)?.to_str().ok()?.split(',').find_map(|link| {
        let (url, relations) = link.trim().strip_prefix('<')?.split_once('>')?;
        relations.contains(&format!("rel=\"{relation}\"")).then(|| url.to_string())
    })
}

fn describe(thread: &Value) -> Value {
    let subject = &thread["subject"];
    let repository = &thread["repository"];
    json!({
        "id": thread["id"],
        "unread": thread["unread"],
        "reason": thread["reason"],
        "updatedAt": thread["updated_at"],
        "title": subject["title"],
        "type": subject["type"],
        "url": subject["url"],
        "commentUrl": subject["latest_comment_url"],
        "repo": repository["full_name"],
        "repoUrl": repository["html_url"],
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn finds_the_next_and_last_page() {
        let mut headers = HeaderMap::new();
        assert_eq!(find_link(&headers, "next"), None);
        let link = "<https://api.github.com/notifications?page=2>; rel=\"next\", \
                    <https://api.github.com/notifications?page=9>; rel=\"last\"";
        headers.insert(LINK, link.parse().unwrap());
        assert_eq!(find_link(&headers, "next").unwrap(), "https://api.github.com/notifications?page=2");
        assert_eq!(find_link(&headers, "last").unwrap(), "https://api.github.com/notifications?page=9");
        assert_eq!(find_link(&headers, "prev"), None);
    }
}
