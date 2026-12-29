//! Reads pull requests, work items and approvals from Azure DevOps, so that the tokens
//! never have to be stored in the web page.

use std::collections::HashMap;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Mutex;
use std::thread;
use std::time::Duration;

use reqwest::blocking::Client;
use reqwest::header::ACCEPT;
use serde::Deserialize;
use serde_json::{json, Value};

use crate::{config, net, secrets, text, Result};

pub const API: &str = "https://dev.azure.com";
const RELEASE_API: &str = "https://vsrm.dev.azure.com";
pub const VERSION: &str = "api-version=7.1";
const ANONYMOUS_ID: &str = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
const CHUNK_SIZE: usize = 100;
const MAX_WORK_ITEMS: usize = 1000;
/// The API returns at most this many work items at once.
const WORK_ITEM_BATCH: usize = 200;
const MAX_CONNECTIONS: usize = 20;

#[derive(Deserialize)]
#[serde(tag = "action", rename_all = "camelCase")]
pub enum Action {
    /// Counts what waits in each organization.
    Badge,
    /// With an empty organization, all of them are used.
    List { organization: String, tab: Tab, filter: Filter, page: usize },
    Save { organization: String, token: String },
    Remove { organization: String },
}

#[derive(Clone, Copy, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub enum Tab {
    Reviews,
    Mine,
    Work,
    Approvals,
}

#[derive(Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub enum Filter {
    Active,
    All,
}

pub struct Organization {
    pub name: String,
    user_id: String,
    token: String,
    pub projects: Vec<Project>,
    pub error: Option<&'static str>,
}

impl Organization {
    fn new(name: String, token: String, error: Option<&'static str>) -> Self {
        Self { name, user_id: String::new(), token, projects: Vec::new(), error }
    }

    /// Only reads its token, without checking whether that works.
    pub fn read(name: String) -> Self {
        // The settings can have anything, and the name becomes part of an address.
        if !is_name(&name) {
            return Self::new(name, String::new(), Some("no-organization"));
        }
        match secrets::read(&account(&name)) {
            Ok(Some(token)) => Self::new(name, token, None),
            Ok(None) => Self::new(name, String::new(), Some("no-token")),
            Err(_) => Self::new(name, String::new(), Some("no-store")),
        }
    }
}

pub struct Project {
    pub id: String,
    pub name: String,
}

#[derive(Clone, Copy, PartialEq)]
pub enum Kind {
    Pull,
    Work,
    Pipeline,
    Release,
    /// Anything that isn't shown itself.
    Other,
}

pub struct Request {
    /// The index of the organization.
    pub organization: usize,
    url: String,
    kind: Kind,
    pub project: String,
    limit: usize,
    body: Option<Value>,
    /// 0 without a usable response.
    pub status: u16,
    pub json: Value,
}

impl Request {
    pub fn new(organization: usize, url: String, kind: Kind) -> Self {
        Self {
            organization,
            url,
            kind,
            project: String::new(),
            limit: 0,
            body: None,
            status: 0,
            json: Value::Null,
        }
    }

    pub fn values(&self) -> impl Iterator<Item = &Value> {
        self.json["value"].as_array().into_iter().flatten().filter(|value| !value.is_null())
    }
}

pub fn run(action: Action) -> Result<Value> {
    config::reload();
    let settings = config::settings();
    let names = settings["azureDevops"]["organizations"].as_array().into_iter().flatten().map(text);
    // Redirects aren't followed: a rejected token is redirected to a sign-in page.
    let client = net::client(Duration::from_secs(20)).build()?;
    match action {
        Action::Save { organization, token } => save(&client, names, &organization, &token),
        Action::Remove { organization: name } => {
            if secrets::remove(&account(&name)).is_err() {
                return Ok(json!({ "error": "no-store" }));
            }
            let is_other = |other: &Value| !text(other).eq_ignore_ascii_case(&name);
            Ok(change_settings(|devops| {
                names_in(devops)?.retain(is_other);
                if let Some(pipelines) = devops.get_mut("pipelines").and_then(Value::as_array_mut) {
                    pipelines.retain(|pipeline| is_other(&pipeline["organization"]));
                }
                Ok(())
            }))
        }
        Action::Badge => Ok(badge(&client, connect(&client, names, ""))),
        Action::List { organization, tab, filter, page } => {
            if !(1..=1000).contains(&page) {
                return Err("That page does not exist.".into());
            }
            let organizations = connect(&client, names, &organization);
            Ok(list(&client, organizations, tab, filter == Filter::All, page))
        }
    }
}

fn account(organization: &str) -> String {
    format!("azure-devops-{}", organization.to_lowercase())
}

type Settings = serde_json::Map<String, Value>;

/// Changes the settings of Azure DevOps. The tokens aren't in there.
pub fn change_settings(change: impl FnOnce(&mut Settings) -> Result<()>) -> Value {
    let result = config::change(|file| {
        let devops = file.entry("azureDevops").or_insert_with(|| json!({}));
        change(devops.as_object_mut().ok_or("The Azure DevOps settings are not valid.")?)
    });
    match result {
        Ok(()) => json!({ "saved": true }),
        Err(_) => json!({ "error": "bad-settings" }),
    }
}

fn names_in(devops: &mut Settings) -> Result<&mut Vec<Value>> {
    let names = devops.entry("organizations").or_insert_with(|| json!([])).as_array_mut();
    Ok(names.ok_or("The organizations are not a list.")?)
}

pub fn is_name(name: &str) -> bool {
    !name.starts_with('-')
        && !name.is_empty()
        && name.chars().all(|character| character.is_ascii_alphanumeric() || character == '-')
}

fn save(
    client: &Client,
    mut names: impl Iterator<Item = String>,
    name: &str,
    token: &str,
) -> Result<Value> {
    if !is_name(name) {
        return Ok(json!({ "error": "no-organization" }));
    }
    let mut organizations = [Organization::new(name.to_string(), token.to_string(), None)];
    find_projects(client, &mut organizations);
    if let Some(error) = organizations[0].error {
        return Ok(json!({ "error": error }));
    }
    // First the settings: a token without its organization could not be removed again.
    if !names.any(|other| other.eq_ignore_ascii_case(name)) {
        let result = change_settings(|devops| {
            names_in(devops)?.push(name.into());
            Ok(())
        });
        if !result["error"].is_null() {
            return Ok(result);
        }
    }
    Ok(match secrets::save(&account(name), token) {
        Ok(()) => json!({ "saved": true }),
        Err(_) => json!({ "error": "no-store" }),
    })
}

/// Reads the tokens and the projects of the organizations, or only of the one with `name`.
pub fn connect(
    client: &Client,
    names: impl Iterator<Item = String>,
    name: &str,
) -> Vec<Organization> {
    let mut organizations: Vec<_> = names
        .filter(|other| name.is_empty() || other.eq_ignore_ascii_case(name))
        .map(Organization::read)
        .collect();
    find_projects(client, &mut organizations);
    organizations
}

/// Finds the user and the projects of each organization, or what went wrong.
fn find_projects(client: &Client, organizations: &mut [Organization]) {
    let mut requests: Vec<_> = connected(organizations)
        .flat_map(|(index, Organization { name, .. })| {
            let user = format!("{API}/{name}/_apis/connectionData");
            let projects =
                format!("{API}/{name}/_apis/projects?stateFilter=wellFormed&$top=1000&{VERSION}");
            [user, projects].map(|url| Request::new(index, url, Kind::Other))
        })
        .collect();
    send(client, organizations, &mut requests);
    for pair in requests.chunks_exact(2) {
        let (user, projects) = (&pair[0], &pair[1]);
        let organization = &mut organizations[user.organization];
        match find_user(user, projects.status) {
            Ok(id) => organization.user_id = id,
            Err(error) => organization.error = Some(error),
        }
        organization.projects = projects
            .values()
            .map(|project| Project { id: text(&project["id"]), name: text(&project["name"]) })
            .collect();
    }
}

fn find_user(user: &Request, projects: u16) -> std::result::Result<String, &'static str> {
    // Organizations with public projects accept a wrong token, as an anonymous user.
    let id = user.json["authenticatedUser"]["id"].as_str().filter(|id| *id != ANONYMOUS_ID);
    match (user.status, id, projects) {
        (404, ..) => Err("no-organization"),
        (0 | 429.., ..) => Err("unavailable"),
        (_, None, _) => Err("bad-token"),
        (_, Some(id), 200) => Ok(id.to_string()),
        (_, _, 203 | 302 | 401 | 403) => Err("forbidden"),
        _ => Err("unavailable"),
    }
}

pub fn connected(organizations: &[Organization]) -> impl Iterator<Item = (usize, &Organization)> {
    organizations.iter().enumerate().filter(|(_, organization)| organization.error.is_none())
}

/// Sends the requests, several at once, and sets the status and the JSON of each.
pub fn send(client: &Client, organizations: &[Organization], requests: &mut [Request]) {
    let count = requests.len().min(MAX_CONNECTIONS);
    let next = AtomicUsize::new(0);
    let slots: Vec<_> = requests.iter_mut().map(Mutex::new).collect();
    thread::scope(|scope| {
        for _ in 0..count {
            scope.spawn(|| {
                while let Some(slot) = slots.get(next.fetch_add(1, Ordering::Relaxed)) {
                    let Ok(mut request) = slot.lock() else { continue };
                    let token = &organizations[request.organization].token;
                    (request.status, request.json) = send_one(client, token, &request);
                }
            });
        }
    });
}

fn send_one(client: &Client, token: &str, request: &Request) -> (u16, Value) {
    let builder = match &request.body {
        Some(body) => client.post(&request.url).json(body),
        None => client.get(&request.url),
    };
    let response = builder.basic_auth("", Some(token)).header(ACCEPT, "application/json").send();
    let Ok(response) = response else { return (0, Value::Null) };
    match response.status().as_u16() {
        // A response that was cut off is as good as no response.
        200 => response.json().map_or((0, Value::Null), |json| (200, json)),
        status => (status, Value::Null),
    }
}

/// What went wrong for an organization whose token was accepted, if anything. Projects
/// can have Repos or Pipelines turned off, so some may refuse as long as others answer.
pub fn failure<'a>(requests: impl Iterator<Item = &'a Request>) -> Option<&'static str> {
    let statuses: Vec<_> = requests.map(|request| request.status).collect();
    if statuses.iter().any(|status| matches!(status, 203 | 302 | 401)) {
        Some("forbidden")
    } else if statuses.iter().any(|status| !matches!(status, 200 | 403 | 404)) {
        Some("unavailable")
    } else if statuses.contains(&403) && !statuses.contains(&200) {
        Some("forbidden")
    } else {
        None
    }
}

fn pull_requests(
    organizations: &[Organization],
    is_mine: bool,
    with_all: bool,
    needed: usize,
) -> Vec<Request> {
    let person = if is_mine { "creatorId" } else { "reviewerId" };
    let status = if with_all { "all" } else { "active" };
    let mut requests = Vec::new();
    for (index, Organization { name, user_id, projects, .. }) in connected(organizations) {
        for project in projects {
            for skip in (0..needed).step_by(CHUNK_SIZE) {
                let url = format!(
                    "{API}/{name}/{}/_apis/git/pullrequests?searchCriteria.status={status}\
                     &searchCriteria.{person}={user_id}&$top={CHUNK_SIZE}&$skip={skip}&{VERSION}",
                    project.id
                );
                requests.push(Request {
                    project: project.name.clone(),
                    limit: CHUNK_SIZE,
                    ..Request::new(index, url, Kind::Pull)
                });
            }
        }
    }
    requests
}

fn approvals(organizations: &[Organization], with_all: bool, needed: usize) -> Vec<Request> {
    let limit = needed.max(CHUNK_SIZE);
    let state = if with_all { "" } else { "&state=pending" };
    // Classic releases have no filter for every status.
    let statuses: &[_] = if with_all { &["pending", "approved", "rejected"] } else { &["pending"] };
    let mut requests = Vec::new();
    for (index, Organization { name, user_id, projects, .. }) in connected(organizations) {
        for project in projects {
            let path = format!("{name}/{}/_apis", project.id);
            let pipelines = format!(
                "{API}/{path}/pipelines/approvals?userIds={user_id}{state}&top={limit}&{VERSION}"
            );
            let releases = statuses.iter().map(|status| {
                let url = format!(
                    "{RELEASE_API}/{path}/release/approvals?assignedToFilter={user_id}\
                     &includeMyGroupApprovals=true&statusFilter={status}&top={limit}&{VERSION}"
                );
                (url, Kind::Release)
            });
            for (url, kind) in std::iter::once((pipelines, Kind::Pipeline)).chain(releases) {
                requests.push(Request {
                    project: project.name.clone(),
                    limit,
                    ..Request::new(index, url, kind)
                });
            }
        }
    }
    requests
}

/// Asks each organization for the ids of the work items.
fn find_work_items(client: &Client, organizations: &[Organization], with_all: bool) -> Vec<Request> {
    // Names of finished states differ between processes. These are the built-in ones.
    let active = if with_all {
        ""
    } else {
        " AND [System.State] NOT IN ('Closed', 'Done', 'Completed', 'Inactive', 'Removed')"
    };
    let query = format!(
        "SELECT [System.Id] FROM WorkItems WHERE [System.AssignedTo] = @Me{active} \
         ORDER BY [System.ChangedDate] DESC"
    );
    let mut requests: Vec<_> = connected(organizations)
        .map(|(index, Organization { name, .. })| {
            let url = format!("{API}/{name}/_apis/wit/wiql?$top={MAX_WORK_ITEMS}&{VERSION}");
            Request { body: Some(json!({ "query": query })), ..Request::new(index, url, Kind::Other) }
        })
        .collect();
    send(client, organizations, &mut requests);
    requests
}

fn badge(client: &Client, organizations: Vec<Organization>) -> Value {
    let mut requests = pull_requests(&organizations, false, false, CHUNK_SIZE);
    requests.extend(approvals(&organizations, false, CHUNK_SIZE));
    send(client, &organizations, &mut requests);
    let organizations: Vec<_> = organizations
        .iter()
        .enumerate()
        .map(|(index, organization)| {
            let (pulls, approvals): (Vec<_>, Vec<_>) = requests
                .iter()
                .filter(|request| request.organization == index)
                .partition(|request| request.kind == Kind::Pull);
            let reviews = pulls
                .iter()
                .flat_map(|request| request.values())
                .filter(|pull| is_waiting(pull, &organization.user_id))
                .count();
            // Tokens without access to pipelines are fine: only the tab itself says so.
            let error = organization.error.or_else(|| failure(pulls.into_iter())).or_else(|| {
                failure(approvals.iter().copied()).filter(|error| *error != "forbidden")
            });
            json!({
                "name": organization.name,
                "reviews": reviews,
                "approvals": approvals.iter().flat_map(|request| request.values()).count(),
                "error": error.unwrap_or_default(),
            })
        })
        .collect();
    json!({ "organizations": organizations })
}

fn list(
    client: &Client,
    organizations: Vec<Organization>,
    tab: Tab,
    with_all: bool,
    page: usize,
) -> Value {
    let page_size = config::settings()["popups"]["itemsPerPage"].as_u64().unwrap_or(8) as usize;
    // The organizations and projects are sorted together, so the first pages of each are
    // needed to know what is on this page. One more item tells if there is a next page.
    let needed = page * page_size + 1;
    let queries = match tab {
        Tab::Work => find_work_items(client, &organizations, with_all),
        _ => Vec::new(),
    };
    let mut requests = match tab {
        Tab::Reviews | Tab::Mine => {
            pull_requests(&organizations, tab == Tab::Mine, with_all, needed)
        }
        Tab::Approvals => approvals(&organizations, with_all, needed),
        Tab::Work => queries
            .iter()
            .flat_map(|query| read_work_items(query, &organizations[query.organization].name, needed))
            .collect(),
    };
    send(client, &organizations, &mut requests);

    let (total, is_complete) = if tab == Tab::Work {
        (queries.iter().map(|query| work_item_ids(query).count()).sum(), true)
    } else {
        // A full response can have more behind it, unless a next one was requested too.
        let mut last = HashMap::new();
        for request in &requests {
            let url = request.url.split_once("&$skip=").map_or(request.url.as_str(), |(url, _)| url);
            last.insert(url, request.values().count() >= request.limit);
        }
        let total = requests.iter().map(|request| request.values().count()).sum::<usize>();
        (total, last.values().all(|is_full| !is_full))
    };

    let mut items: Vec<_> = requests
        .iter()
        .flat_map(|request| {
            let organization = &organizations[request.organization];
            request.values().map(move |value| describe(request, organization, value))
        })
        .collect();
    items.sort_by_cached_key(|item| {
        // These all are in UTC, but the length of the fraction differs.
        std::cmp::Reverse(text(&item["date"]).trim_end_matches('Z').to_string())
    });
    let items: Vec<_> = items.into_iter().skip((page - 1) * page_size).take(page_size).collect();
    let errors: Vec<_> = organizations
        .iter()
        .enumerate()
        .filter_map(|(index, organization)| {
            let checked = queries.iter().chain(&requests);
            let error = organization.error.or_else(|| {
                failure(checked.filter(|request| request.organization == index))
            })?;
            Some(json!({ "organization": organization.name, "error": error }))
        })
        .collect();
    json!({
        "items": items,
        "hasMore": total > page * page_size,
        "pageCount": is_complete.then(|| total.div_ceil(page_size).max(1)),
        "errors": errors,
    })
}

fn work_item_ids(query: &Request) -> impl Iterator<Item = u64> + '_ {
    query.json["workItems"].as_array().into_iter().flatten().filter_map(|item| item["id"].as_u64())
}

fn read_work_items(query: &Request, name: &str, needed: usize) -> Vec<Request> {
    let ids: Vec<_> = work_item_ids(query).take(needed).collect();
    ids.chunks(WORK_ITEM_BATCH)
        .map(|ids| {
            let url = format!("{API}/{name}/_apis/wit/workitemsbatch?{VERSION}");
            let body = json!({
                "ids": ids,
                "fields": [
                    "System.Title",
                    "System.State",
                    "System.WorkItemType",
                    "System.TeamProject",
                    "System.ChangedDate",
                ],
                "errorPolicy": "omit",
            });
            Request { body: Some(body), ..Request::new(query.organization, url, Kind::Work) }
        })
        .collect()
}

fn is_person(reviewer: &Value, user_id: &str) -> bool {
    reviewer["id"].as_str().is_some_and(|id| id.eq_ignore_ascii_case(user_id))
}

fn reviewers(pull: &Value) -> impl Iterator<Item = &Value> {
    pull["reviewers"].as_array().into_iter().flatten()
}

/// Whether a pull request waits for the vote of this user.
fn is_waiting(pull: &Value, user_id: &str) -> bool {
    pull["status"] == "active"
        && pull["isDraft"] != true
        && reviewers(pull)
            .find(|reviewer| is_person(reviewer, user_id))
            .is_some_and(|mine| mine["vote"] == 0 && mine["hasDeclined"] != true)
}

fn describe(request: &Request, organization: &Organization, value: &Value) -> Value {
    let user_id = &organization.user_id;
    let mut item = match request.kind {
        Kind::Pull => json!({
            "kind": "pull",
            "id": value["pullRequestId"],
            "title": value["title"],
            "date": value["creationDate"],
            "status": value["status"],
            "repo": value["repository"]["name"],
            "author": value["createdBy"]["displayName"],
            "draft": value["isDraft"] == true,
            "conflicts": value["mergeStatus"] == "conflicts",
            "vote": reviewers(value)
                .find(|reviewer| is_person(reviewer, user_id))
                .map(|mine| mine["vote"].as_i64().unwrap_or(0)),
            // Teams get the votes of their members, which would count those twice.
            "votes": reviewers(value)
                .filter(|reviewer| reviewer["isContainer"] != true)
                .map(|reviewer| reviewer["vote"].as_i64().unwrap_or(0))
                .collect::<Vec<_>>(),
            "waiting": is_waiting(value, user_id),
        }),
        Kind::Work => {
            let fields = &value["fields"];
            json!({
                "kind": "work",
                "id": value["id"],
                "project": fields["System.TeamProject"],
                "title": fields["System.Title"],
                "date": fields["System.ChangedDate"],
                "status": fields["System.State"],
                "type": fields["System.WorkItemType"],
            })
        }
        Kind::Pipeline => {
            // The run isn't in the documentation of the API, so do without when it's missing.
            let run = &value["pipeline"]["owner"];
            let name = value["pipeline"]["name"].as_str().filter(|name| !name.is_empty());
            json!({
                "kind": "pipeline",
                "id": value["id"],
                "title": name.unwrap_or("Pipeline approval"),
                "date": value["createdOn"],
                "status": value["status"],
                "run": run["name"],
                "runId": run["id"],
            })
        }
        Kind::Release | Kind::Other => {
            let names = [&value["release"]["name"], &value["releaseEnvironment"]["name"]];
            let names: Vec<_> = names.iter().filter_map(|name| name.as_str()).collect();
            json!({
                "kind": "release",
                "id": value["id"],
                "title": value["releaseDefinition"]["name"],
                "date": value["createdOn"],
                "status": value["status"],
                "run": names.join(" to "),
                "runId": value["release"]["id"],
            })
        }
    };
    item["organization"] = json!(organization.name);
    if request.kind != Kind::Work {
        item["project"] = json!(request.project);
    }
    item
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn finds_the_user_or_what_went_wrong() {
        for (status, id, projects, expected) in [
            (200, "me", 200, Ok("me".to_string())),
            (200, "me", 401, Err("forbidden")),
            (200, "me", 0, Err("unavailable")),
            (200, ANONYMOUS_ID, 200, Err("bad-token")),
            (302, "", 302, Err("bad-token")),
            (404, "", 404, Err("no-organization")),
            (0, "", 0, Err("unavailable")),
        ] {
            let mut user = Request::new(0, String::new(), Kind::Other);
            user.status = status;
            if !id.is_empty() {
                user.json = json!({ "authenticatedUser": { "id": id } });
            }
            assert_eq!(find_user(&user, projects), expected);
        }
    }

    fn with_status(status: u16) -> Request {
        Request { status, ..Request::new(0, String::new(), Kind::Pull) }
    }

    fn failure_of(statuses: &[u16]) -> Option<&'static str> {
        let requests: Vec<_> = statuses.iter().copied().map(with_status).collect();
        failure(requests.iter())
    }

    #[test]
    fn finds_what_went_wrong() {
        assert_eq!(failure_of(&[]), None);
        assert_eq!(failure_of(&[200, 403, 404]), None);
        assert_eq!(failure_of(&[403, 404]), Some("forbidden"));
        assert_eq!(failure_of(&[200, 302]), Some("forbidden"));
        assert_eq!(failure_of(&[200, 0]), Some("unavailable"));
        assert_eq!(failure_of(&[200, 500]), Some("unavailable"));
    }

    #[test]
    fn knows_which_pull_requests_wait() {
        let pull = |vote: i64, status: &str, draft: bool| {
            json!({ "status": status, "isDraft": draft, "reviewers": [{ "id": "ME", "vote": vote }] })
        };
        assert!(is_waiting(&pull(0, "active", false), "me"));
        assert!(!is_waiting(&pull(10, "active", false), "me"));
        assert!(!is_waiting(&pull(0, "completed", false), "me"));
        assert!(!is_waiting(&pull(0, "active", true), "me"));
        assert!(!is_waiting(&pull(0, "active", false), "someone"));
        let declined = json!({ "status": "active", "reviewers": [{ "id": "me", "vote": 0, "hasDeclined": true }] });
        assert!(!is_waiting(&declined, "me"));
    }

    #[test]
    fn requests_enough_pull_requests() {
        let organizations = [Organization {
            name: "contoso".to_string(),
            user_id: "me".to_string(),
            token: String::new(),
            projects: vec![Project { id: "p".to_string(), name: "Project".to_string() }],
            error: None,
        }];
        assert_eq!(pull_requests(&organizations, true, true, 9).len(), 1);
        assert_eq!(pull_requests(&organizations, true, true, 100).len(), 1);
        assert_eq!(pull_requests(&organizations, true, true, 101).len(), 2);
        assert_eq!(approvals(&organizations, false, 9).len(), 2);
        assert_eq!(approvals(&organizations, true, 9).len(), 4);
    }

    #[test]
    fn only_accepts_names_of_organizations() {
        assert!(is_name("contoso-2"));
        for name in ["", "-a", "a/b", "a.b", "a?b", "é"] {
            assert!(!is_name(name), "{name}");
        }
    }
}
