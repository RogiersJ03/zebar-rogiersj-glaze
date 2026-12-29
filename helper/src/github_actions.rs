//! Reads the runs of GitHub Actions. This has its own tokens: the notifications API only
//! accepts classic tokens, and only fine-grained ones can be read-only for Actions.

use std::thread;
use std::time::Duration;

use reqwest::blocking::{Client, Response};
use reqwest::header::{ACCEPT, RETRY_AFTER};
use serde::Deserialize;
use serde_json::{json, Value};

use crate::{config, github, net, secrets, text, Result};

const API: &str = "https://api.github.com";
const RUNS_PER_REPOSITORY: usize = 20;
const MAX_CONNECTIONS: usize = 20;

#[derive(Deserialize)]
#[serde(tag = "action", rename_all = "camelCase")]
pub enum Action {
    /// The latest runs of every repository, and which owners have a token.
    Runs,
    /// The repositories that the tokens have access to, and whether the tokens work.
    Find,
    /// Saves a token for an owner. Without one, it's the owner that the token was made for.
    SaveToken { owner: String, token: String },
    RemoveToken { owner: String },
    Save { repository: String },
    Remove { repository: String },
}

type Answer = std::result::Result<Value, &'static str>;

struct Repository {
    name: String,
    /// Whether its owner has a token for Actions.
    has_token: bool,
    token: std::result::Result<String, &'static str>,
}

struct Request {
    url: String,
    token: String,
    has_token: bool,
}

impl Request {
    fn new(path: &str, token: &str) -> std::result::Result<Self, &'static str> {
        if !github::is_token(token) {
            return Err("bad-token");
        }
        Ok(Self { url: format!("{API}/{path}"), token: token.to_string(), has_token: true })
    }
}

impl Repository {
    fn new(name: String) -> Self {
        let mut repository = Self { name, has_token: false, token: Err("no-repository") };
        // The settings can have anything, and the name becomes part of an address.
        if !is_repository(&repository.name) {
            return repository;
        }
        repository.token = match secrets::read(&account(&repository.name)) {
            Ok(Some(token)) => {
                repository.has_token = true;
                Ok(token)
            }
            // The one for notifications can read public repositories.
            Ok(None) => match secrets::read(github::ACCOUNT) {
                Ok(token) => token.ok_or("no-token"),
                Err(_) => Err("no-store"),
            },
            Err(_) => Err("no-store"),
        };
        repository
    }

    fn request(&self, path: &str) -> std::result::Result<Request, &'static str> {
        let path = format!("repos/{}/actions/{path}", self.name);
        let request = Request::new(&path, self.token.as_deref().map_err(|error| *error)?)?;
        Ok(Request { has_token: self.has_token, ..request })
    }
}

pub fn run(action: Action) -> Result<Value> {
    config::reload();
    let settings = config::settings();
    let list = |key: &str| -> Vec<String> {
        settings["github"][key].as_array().into_iter().flatten().map(text).collect()
    };
    let names = list("repositories");
    let tokens = || list("tokenOwners").into_iter().filter_map(|owner| {
        let token = secrets::read(&account(&owner)).ok()??;
        Some((owner, token))
    });
    let client = net::client(Duration::from_secs(20)).build()?;
    match action {
        Action::Runs => {
            let mut result = runs(&client, names);
            result["owners"] = tokens().map(|(owner, _)| owner).collect();
            Ok(result)
        }
        Action::Find => Ok(find(&client, tokens())),
        Action::SaveToken { owner, token } => {
            let result = save_token(&client, &owner, &token);
            Ok(result.unwrap_or_else(|error| json!({ "error": error })))
        }
        Action::RemoveToken { owner } => {
            if secrets::remove(&account(&owner)).is_err() {
                return Ok(json!({ "error": "no-store" }));
            }
            Ok(change(|github| remove_name(github, "tokenOwners", &owner)))
        }
        Action::Save { repository } => Ok(save(&client, repository)),
        Action::Remove { repository } => {
            Ok(change(|github| remove_name(github, "repositories", &repository)))
        }
    }
}

fn owner(repository: &str) -> &str {
    repository.split('/').next().unwrap_or_default()
}

/// A fine-grained token only works for the repositories of one user or organization.
fn account(repository: &str) -> String {
    format!("github-actions-{}", owner(repository).to_lowercase())
}

fn is_part(part: &str, others: &str) -> bool {
    !part.is_empty()
        && part.chars().all(|letter| letter.is_ascii_alphanumeric() || others.contains(letter))
}

fn is_owner(name: &str) -> bool {
    is_part(name, "-_")
}

fn is_repository(name: &str) -> bool {
    name.split_once('/').is_some_and(|(owner, repository)| {
        is_owner(owner) && is_part(repository, "-_.") && !matches!(repository, "." | "..")
    })
}

type Settings = serde_json::Map<String, Value>;

/// Changes the lists in the settings. The tokens themselves aren't in there.
fn change(change: impl FnOnce(&mut Settings) -> Result<()>) -> Value {
    let result = config::change(|file| {
        let github = file.entry("github").or_insert_with(|| json!({}));
        change(github.as_object_mut().ok_or("The GitHub settings are not valid.")?)
    });
    match result {
        Ok(()) => json!({ "saved": true }),
        Err(_) => json!({ "error": "bad-settings" }),
    }
}

fn names<'a>(github: &'a mut Settings, key: &str) -> Result<&'a mut Vec<Value>> {
    let names = github.entry(key).or_insert_with(|| json!([])).as_array_mut();
    Ok(names.ok_or("The names are not a list.")?)
}

fn add_name(github: &mut Settings, key: &str, name: &str) -> Result<()> {
    let names = names(github, key)?;
    if !names.iter().any(|other| text(other).eq_ignore_ascii_case(name)) {
        names.push(name.into());
    }
    Ok(())
}

fn remove_name(github: &mut Settings, key: &str, name: &str) -> Result<()> {
    names(github, key)?.retain(|other| !text(other).eq_ignore_ascii_case(name));
    Ok(())
}

fn save(client: &Client, name: String) -> Value {
    let repository = Repository::new(name);
    let answer = repository.request("runs?per_page=1").and_then(|request| get(client, &request));
    if let Err(error) = answer {
        return json!({ "error": error });
    }
    change(|github| add_name(github, "repositories", &repository.name))
}

fn save_token(client: &Client, name: &str, token: &str) -> std::result::Result<Value, &'static str> {
    if !name.is_empty() && !is_owner(name) {
        return Err("no-owner");
    }
    let repositories = accessible(client, token)?;
    let owner = match private_repository(&repositories) {
        // Only the owner that the token was made for has private repositories in the list.
        Some(repository) => {
            let found = owner(&repository);
            if !name.is_empty() && !found.eq_ignore_ascii_case(name) {
                return Err("other-owner");
            }
            let path = format!("repos/{repository}/actions/runs?per_page=1");
            // Anything else that goes wrong is about this repository, not about the token.
            if get(client, &Request::new(&path, token)?) == Err("forbidden") {
                return Err("forbidden");
            }
            found.to_string()
        }
        None if name.is_empty() => text(&get(client, &Request::new("user", token)?)?["login"]),
        None => name.to_string(),
    };
    if owner.is_empty() {
        return Err("unavailable");
    }
    // First the settings: a token without its owner in there could not be removed again.
    let result = change(|github| add_name(github, "tokenOwners", &owner));
    if result["error"].is_null() && secrets::save(&account(&owner), token).is_err() {
        return Err("no-store");
    }
    Ok(result)
}

fn private_repository(repositories: &[Value]) -> Option<String> {
    repositories
        .iter()
        .find(|repository| repository["private"] == true)
        .map(|repository| text(&repository["name"]))
        .filter(|name| is_repository(name))
}

/// The repositories of a token, last pushed first.
fn accessible(client: &Client, token: &str) -> std::result::Result<Vec<Value>, &'static str> {
    let list = get(client, &Request::new("user/repos?per_page=100&sort=pushed", token)?)?;
    let list = list.as_array().into_iter().flatten();
    Ok(list
        .filter(|repository| repository["archived"] != true)
        .map(|repository| json!({ "name": repository["full_name"], "private": repository["private"] }))
        .collect())
}

fn find(client: &Client, tokens: impl Iterator<Item = (String, String)>) -> Value {
    let mut repositories: Vec<Value> = Vec::new();
    let mut owners = Vec::new();
    for (owner, token) in tokens {
        let result = accessible(client, &token);
        owners.push(json!({ "name": owner, "error": result.as_ref().err() }));
        for repository in result.unwrap_or_default() {
            if !repositories.iter().any(|other| other["name"] == repository["name"]) {
                repositories.push(repository);
            }
        }
    }
    json!({ "repositories": repositories, "owners": owners })
}

fn runs(client: &Client, names: Vec<String>) -> Value {
    let repositories: Vec<_> = names.into_iter().map(Repository::new).collect();
    let path = format!("runs?per_page={RUNS_PER_REPOSITORY}");
    let answers = get_all(client, repositories.iter().map(|it| it.request(&path)).collect());

    let mut results: Vec<_> = answers
        .iter()
        .map(|answer| {
            answer.as_ref().map(|json| {
                json["workflow_runs"].as_array().into_iter().flatten().map(describe).collect()
            })
        })
        .collect::<Vec<std::result::Result<Vec<Value>, _>>>();

    // Only what runs now has progress to show.
    let mut running = Vec::new();
    for (index, runs) in results.iter().enumerate() {
        for (position, run) in runs.iter().flatten().enumerate() {
            if run["status"] == "in_progress" {
                running.push((index, position, format!("runs/{}/jobs?per_page=100", run["id"])));
            }
        }
    }
    let requests = running.iter().map(|(index, _, path)| repositories[*index].request(path));
    let jobs = get_all(client, requests.collect());
    for ((index, position, _), jobs) in running.iter().zip(jobs) {
        // Without the jobs, the run itself is still worth showing.
        if let (Ok(runs), Ok(jobs)) = (&mut results[*index], jobs) {
            runs[*position]["progress"] = progress(&jobs);
        }
    }

    let repositories: Vec<_> = repositories
        .iter()
        .zip(results)
        .map(|(repository, runs)| {
            let error = runs.as_ref().err().copied();
            json!({
                "name": repository.name,
                "hasToken": repository.has_token,
                "runs": runs.unwrap_or_default(),
                "error": error,
            })
        })
        .collect();
    json!({ "repositories": repositories })
}

/// Sends the requests, several at once, and returns the answers in the same order.
fn get_all(
    client: &Client,
    requests: Vec<std::result::Result<Request, &'static str>>,
) -> Vec<Answer> {
    let mut answers = Vec::new();
    for chunk in requests.chunks(MAX_CONNECTIONS) {
        thread::scope(|scope| {
            let threads: Vec<_> = chunk
                .iter()
                .map(|request| {
                    scope.spawn(move || get(client, request.as_ref().map_err(|error| *error)?))
                })
                .collect();
            answers.extend(
                threads.into_iter().map(|thread| thread.join().unwrap_or(Err("unavailable"))),
            );
        });
    }
    answers
}

fn get(client: &Client, request: &Request) -> Answer {
    let response = client
        .get(&request.url)
        .bearer_auth(&request.token)
        .header(ACCEPT, "application/vnd.github+json")
        .send()
        .map_err(|_| "unavailable")?;
    let status = response.status().as_u16();
    if status == 200 {
        return response.json().map_err(|_| "unavailable");
    }
    Err(explain(status, is_limited(&response), request.has_token))
}

fn is_limited(response: &Response) -> bool {
    let headers = response.headers();
    headers.contains_key(RETRY_AFTER)
        || headers.get("x-ratelimit-remaining").is_some_and(|remaining| remaining == "0")
}

fn explain(status: u16, is_limited: bool, has_token: bool) -> &'static str {
    match status {
        429 => "limited",
        403 if is_limited => "limited",
        401 => "bad-token",
        301 | 307 | 308 => "moved",
        // GitHub also says that a repository doesn't exist when the token can't see it.
        403 | 404 if !has_token => "needs-token",
        403 => "forbidden",
        404 => "not-found",
        _ => "unavailable",
    }
}

fn describe(run: &Value) -> Value {
    json!({
        "id": run["id"],
        "attempt": run["run_attempt"],
        "title": run["display_title"],
        "workflow": run["name"],
        "workflowId": run["workflow_id"],
        "branch": run["head_branch"],
        "status": run["status"],
        "conclusion": run["conclusion"],
        "startedAt": run["run_started_at"],
        "updatedAt": run["updated_at"],
    })
}

/// How many jobs are done, and the step of the first one that runs. GitHub may leave out
/// jobs that wait for others, so this can't be a percentage.
fn progress(jobs: &Value) -> Value {
    let list = |value: &Value| value.as_array().cloned().unwrap_or_default();
    let is_done = |value: &&Value| value["status"] == "completed";
    let jobs = list(&jobs["jobs"]);
    let step = jobs.iter().find(|job| job["status"] == "in_progress").and_then(|job| {
        let steps = list(&job["steps"]);
        let number = (steps.iter().filter(is_done).count() + 1).min(steps.len());
        let current = steps.iter().find(|step| step["status"] == "in_progress");
        (number > 0).then(|| {
            json!({
                "number": number,
                "count": steps.len(),
                "name": current.map(|step| text(&step["name"])),
                "job": job["name"],
            })
        })
    });
    json!({ "jobsDone": jobs.iter().filter(is_done).count(), "jobCount": jobs.len(), "step": step })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_accepts_names_of_repositories() {
        for name in ["a/b", "my-org/my.repo_1", "name_company/.github"] {
            assert!(is_repository(name), "{name}");
        }
        for name in ["", "a", "a/", "/b", "a/b/c", "a/..", "a/.", "a/b?c", "a b/c", "a/é", "../a"] {
            assert!(!is_repository(name), "{name}");
        }
        assert!(is_owner("my-org"));
        assert!(!is_owner("") && !is_owner("a/b") && !is_owner("a?b"));
        assert_eq!(account("My-Org/Repo"), "github-actions-my-org");
    }

    #[test]
    fn changes_the_names() {
        let mut github = Settings::new();
        add_name(&mut github, "repositories", "a/b").unwrap();
        add_name(&mut github, "repositories", "A/B").unwrap();
        add_name(&mut github, "repositories", "a/c").unwrap();
        assert_eq!(github["repositories"], json!(["a/b", "a/c"]));
        remove_name(&mut github, "repositories", "A/b").unwrap();
        assert_eq!(github["repositories"], json!(["a/c"]));
        github.insert("tokenOwners".to_string(), json!(5));
        assert!(add_name(&mut github, "tokenOwners", "a").is_err());
    }

    #[test]
    fn knows_the_owner_from_a_private_repository() {
        let public = json!({ "name": "other/public", "private": false });
        let private = json!({ "name": "mine/secret", "private": true });
        assert_eq!(private_repository(&[public.clone(), private]).unwrap(), "mine/secret");
        assert_eq!(private_repository(&[public]), None);
    }

    #[test]
    fn explains_what_went_wrong() {
        for (status, is_limited, has_token, error) in [
            (401, false, true, "bad-token"),
            (403, false, true, "forbidden"),
            (403, false, false, "needs-token"),
            (403, true, true, "limited"),
            (429, false, false, "limited"),
            (404, false, true, "not-found"),
            (404, false, false, "needs-token"),
            (301, false, true, "moved"),
            (500, false, true, "unavailable"),
        ] {
            assert_eq!(explain(status, is_limited, has_token), error, "{status}");
        }
    }

    #[test]
    fn finds_the_current_step() {
        let jobs = json!({ "jobs": [
            { "name": "lint", "status": "completed", "steps": [] },
            { "name": "test", "status": "in_progress", "steps": [
                { "name": "Set up job", "status": "completed" },
                { "name": "Build", "status": "in_progress" },
                { "name": "Test", "status": "queued" },
            ] },
        ] });
        let step = json!({ "number": 2, "count": 3, "name": "Build", "job": "test" });
        assert_eq!(progress(&jobs), json!({ "jobsDone": 1, "jobCount": 2, "step": step }));

        let starting = json!({ "jobs": [{ "status": "in_progress", "steps": [] }] });
        assert_eq!(progress(&starting)["step"], Value::Null);
        assert_eq!(progress(&json!({}))["jobCount"], 0);
    }
}
