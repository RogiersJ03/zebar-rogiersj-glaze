//! Reads the runs of pipelines from Azure DevOps, with the tokens of `azure_devops.rs`. The
//! runs look like those of `github_actions.rs`, so that the widgets can show both.

use std::time::Duration;

use reqwest::blocking::Client;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::azure_devops::{
    change_settings, connect, connected, failure, is_name, send, Kind, Organization, Request, API,
    VERSION,
};
use crate::{config, net, text, Result};

const RUNS_PER_PIPELINE: usize = 20;
const MAX_PIPELINES: usize = 1000;

#[derive(Deserialize)]
#[serde(tag = "action", rename_all = "camelCase")]
pub enum Action {
    /// The latest runs of every chosen pipeline.
    Runs,
    /// The pipelines that the tokens have access to.
    Find,
    Save { pipeline: Pipeline },
    Remove { organization: String, id: u64 },
}

#[derive(Clone, Deserialize, Serialize)]
pub struct Pipeline {
    organization: String,
    project: String,
    id: u64,
    name: String,
}

impl Pipeline {
    /// The ids are only unique within an organization.
    fn is(&self, organization: &str, id: u64) -> bool {
        self.id == id && self.organization.eq_ignore_ascii_case(organization)
    }

    fn is_valid(&self) -> bool {
        // These would change the rest of the address, even when they are encoded.
        is_name(&self.organization) && !matches!(self.project.as_str(), "" | "." | "..")
    }
}

/// The pipelines of one project, which only need one request.
struct Group {
    /// The index of the organization.
    organization: usize,
    project: String,
    pipelines: Vec<Pipeline>,
    runs: Vec<Value>,
    error: Option<&'static str>,
}

pub fn run(action: Action) -> Result<Value> {
    config::reload();
    let settings = config::settings();
    let devops = &settings["azureDevops"];
    let client = net::client(Duration::from_secs(20)).build()?;
    match action {
        Action::Runs => {
            let list = devops["pipelines"].as_array().into_iter().flatten();
            Ok(runs(&client, list.filter_map(|item| Pipeline::deserialize(item).ok()).collect()))
        }
        Action::Find => {
            let names = devops["organizations"].as_array().into_iter().flatten().map(text);
            Ok(find(&client, connect(&client, names, "")))
        }
        Action::Save { pipeline } => {
            if !pipeline.is_valid() {
                return Ok(json!({ "error": "not-found" }));
            }
            Ok(change(|list| add(list, &pipeline)))
        }
        Action::Remove { organization, id } => Ok(change(|list| {
            list.retain(|item| !is_pipeline(item, &organization, id));
            Ok(())
        })),
    }
}

fn is_pipeline(item: &Value, organization: &str, id: u64) -> bool {
    Pipeline::deserialize(item).is_ok_and(|pipeline| pipeline.is(organization, id))
}

fn add(list: &mut Vec<Value>, pipeline: &Pipeline) -> Result<()> {
    if !list.iter().any(|item| is_pipeline(item, &pipeline.organization, pipeline.id)) {
        list.push(serde_json::to_value(pipeline)?);
    }
    Ok(())
}

fn change(change: impl FnOnce(&mut Vec<Value>) -> Result<()>) -> Value {
    change_settings(|devops| {
        let list = devops.entry("pipelines").or_insert_with(|| json!([]));
        change(list.as_array_mut().ok_or("The pipelines are not a list.")?)
    })
}

fn find(client: &Client, organizations: Vec<Organization>) -> Value {
    let mut requests = Vec::new();
    for (index, Organization { name, projects, .. }) in connected(&organizations) {
        for project in projects {
            let url = format!(
                "{API}/{name}/{}/_apis/build/definitions?$top={MAX_PIPELINES}&{VERSION}",
                project.id
            );
            let mut request = Request::new(index, url, Kind::Other);
            request.project = project.name.clone();
            requests.push(request);
        }
    }
    send(client, &organizations, &mut requests);

    let pipelines: Vec<_> = requests
        .iter()
        .flat_map(|request| {
            request.values().map(|definition| {
                json!({
                    "organization": organizations[request.organization].name,
                    "project": request.project,
                    "id": definition["id"],
                    "name": definition["name"],
                })
            })
        })
        .collect();
    let errors: Vec<_> = organizations
        .iter()
        .enumerate()
        .filter_map(|(index, organization)| {
            let error = organization.error.or_else(|| {
                failure(requests.iter().filter(|request| request.organization == index))
            })?;
            Some(json!({ "organization": organization.name, "error": error }))
        })
        .collect();
    json!({ "pipelines": pipelines, "errors": errors })
}

/// Sorts the pipelines by organization and project.
fn group(pipelines: Vec<Pipeline>) -> (Vec<String>, Vec<Group>) {
    let mut names: Vec<String> = Vec::new();
    let mut groups: Vec<Group> = Vec::new();
    for pipeline in pipelines {
        let name = &pipeline.organization;
        let found = names.iter().position(|other| other.eq_ignore_ascii_case(name));
        let organization = found.unwrap_or_else(|| {
            names.push(name.clone());
            names.len() - 1
        });
        let project = pipeline.project.clone();
        let error = (!pipeline.is_valid()).then_some("not-found");
        match groups
            .iter_mut()
            .find(|group| group.organization == organization && group.project == project)
        {
            Some(group) => group.pipelines.push(pipeline),
            None => groups.push(Group {
                organization,
                project,
                pipelines: vec![pipeline],
                runs: Vec::new(),
                error,
            }),
        }
    }
    (names, groups)
}

fn encode(text: &str) -> String {
    text.bytes()
        .map(|byte| match byte {
            b'a'..=b'z' | b'A'..=b'Z' | b'0'..=b'9' | b'-' | b'_' => char::from(byte).to_string(),
            _ => format!("%{byte:02X}"),
        })
        .collect()
}

fn builds_url(organization: &str, project: &str, path: &str) -> String {
    let project = encode(project);
    format!("{API}/{organization}/{project}/_apis/build/builds{path}{VERSION}")
}

fn runs(client: &Client, pipelines: Vec<Pipeline>) -> Value {
    let (names, mut groups) = group(pipelines);
    let organizations: Vec<_> = names.into_iter().map(Organization::read).collect();
    let mut asked = Vec::new();
    let mut requests = Vec::new();
    for (index, group) in groups.iter_mut().enumerate() {
        let organization = &organizations[group.organization];
        group.error = group.error.or(organization.error);
        if group.error.is_some() {
            continue;
        }
        let ids: Vec<_> = group.pipelines.iter().map(|pipeline| pipeline.id.to_string()).collect();
        let path = format!(
            "?definitions={}&maxBuildsPerDefinition={RUNS_PER_PIPELINE}\
             &queryOrder=queueTimeDescending&",
            ids.join(",")
        );
        let url = builds_url(&organization.name, &group.project, &path);
        asked.push(index);
        requests.push(Request::new(group.organization, url, Kind::Other));
    }
    send(client, &organizations, &mut requests);
    for (index, request) in asked.into_iter().zip(&requests) {
        groups[index].error = explain(request.status);
        groups[index].runs = request.values().map(describe).collect();
    }

    // Only what isn't finished has progress to show, or can wait for an approval.
    let mut unfinished = Vec::new();
    let mut requests = Vec::new();
    for (index, group) in groups.iter().enumerate() {
        for (position, run) in group.runs.iter().enumerate() {
            if run["status"] != "completed" {
                let name = &organizations[group.organization].name;
                let url = builds_url(name, &group.project, &format!("/{}/timeline?", run["id"]));
                unfinished.push((index, position));
                requests.push(Request::new(group.organization, url, Kind::Other));
            }
        }
    }
    send(client, &organizations, &mut requests);
    for ((index, position), request) in unfinished.into_iter().zip(&requests) {
        // Without the timeline, the run itself is still worth showing.
        add_progress(&mut groups[index].runs[position], &request.json);
    }

    let pipelines: Vec<_> = groups
        .iter()
        .flat_map(|group| {
            group.pipelines.iter().map(|pipeline| {
                let runs = group.runs.iter().filter(|run| run["workflowId"] == pipeline.id);
                json!({
                    "organization": pipeline.organization,
                    "project": pipeline.project,
                    "id": pipeline.id,
                    "name": pipeline.name,
                    "error": group.error,
                    "runs": runs.collect::<Vec<_>>(),
                })
            })
        })
        .collect();
    json!({ "pipelines": pipelines })
}

fn explain(status: u16) -> Option<&'static str> {
    match status {
        200 => None,
        // A rejected token gets the same answers as one without access.
        203 | 302 | 401 | 403 => Some("no-access"),
        404 => Some("not-found"),
        _ => Some("unavailable"),
    }
}

fn describe(build: &Value) -> Value {
    let status = match build["status"].as_str() {
        Some("completed") => "completed",
        Some("inProgress" | "cancelling") => "in_progress",
        _ => "queued",
    };
    let conclusion = match build["result"].as_str() {
        _ if status != "completed" => None,
        Some("succeeded") => Some("success"),
        Some("partiallySucceeded") => Some("partially_succeeded"),
        Some("failed") => Some("failure"),
        Some("canceled") => Some("cancelled"),
        _ => None,
    };
    let or = |value: &Value, other: &Value| if value.is_null() { other.clone() } else { value.clone() };
    // A run that was cancelled in the queue never started.
    let started = or(&build["startTime"], &build["queueTime"]);
    let trigger = &build["triggerInfo"];
    let title = [&trigger["pr.title"], &trigger["ci.message"], &build["buildNumber"]]
        .into_iter()
        .filter_map(|title| title.as_str()?.lines().next())
        .find(|title| !title.trim().is_empty());
    let branch = text(&build["sourceBranch"]);
    json!({
        "id": build["id"],
        // Running the failed jobs again keeps the id.
        "attempt": build["finishTime"],
        "title": title.unwrap_or("Run"),
        "workflow": build["definition"]["name"],
        "workflowId": build["definition"]["id"],
        "branch": branch.strip_prefix("refs/heads/").unwrap_or(&branch),
        "status": status,
        "conclusion": conclusion,
        "startedAt": started,
        "updatedAt": or(&build["finishTime"], &started),
    })
}

/// How many jobs are done, and the step of the first one that runs. Later stages can be
/// skipped, so this can't be a percentage.
fn add_progress(run: &mut Value, timeline: &Value) {
    let records: Vec<_> = timeline["records"].as_array().into_iter().flatten().collect();
    let of_type = |kind: &str| -> Vec<&Value> {
        records.iter().copied().filter(|record| record["type"] == kind).collect()
    };
    let is_done = |record: &&&Value| record["state"] == "completed";
    let is_running = |record: &&&Value| record["state"] == "inProgress";
    let jobs = of_type("Job");
    let job = jobs.iter().find(is_running);
    // This type isn't in the documentation. Without it, the run is just shown as running.
    if job.is_none() && of_type("Checkpoint.Approval").iter().any(|check| is_running(&check)) {
        run["status"] = json!("waiting");
        return;
    }
    if run["status"] != "in_progress" {
        return;
    }
    let step = job.and_then(|job| {
        let mut steps = of_type("Task");
        steps.retain(|step| step["parentId"] == job["id"]);
        let number = (steps.iter().filter(is_done).count() + 1).min(steps.len());
        (number > 0).then(|| {
            json!({
                "number": number,
                "count": steps.len(),
                "name": steps.iter().find(is_running).map(|step| text(&step["name"])),
                "job": job["name"],
            })
        })
    });
    run["progress"] =
        json!({ "jobsDone": jobs.iter().filter(is_done).count(), "jobCount": jobs.len(), "step": step });
}

#[cfg(test)]
mod tests {
    use super::*;

    fn pipeline(organization: &str, project: &str, id: u64) -> Pipeline {
        let [organization, project] = [organization, project].map(str::to_string);
        Pipeline { organization, project, id, name: "ci".to_string() }
    }

    #[test]
    fn needs_one_request_per_project() {
        let (names, groups) = group(vec![
            pipeline("contoso", "Shop", 1),
            pipeline("Contoso", "Shop", 2),
            pipeline("contoso", "Other", 3),
            pipeline("fabrikam", "Shop", 1),
            pipeline("fabrikam", "..", 1),
        ]);
        assert_eq!(names, ["contoso", "fabrikam"]);
        let sizes: Vec<_> = groups.iter().map(|it| (it.organization, it.pipelines.len())).collect();
        assert_eq!(sizes, [(0, 2), (0, 1), (1, 1), (1, 1)]);
        assert_eq!(groups[2].error, None);
        assert_eq!(groups[3].error, Some("not-found"));
    }

    #[test]
    fn encodes_the_project() {
        let url = builds_url("contoso", "My shop/é?", "/5/timeline?");
        let project = "My%20shop%2F%C3%A9%3F";
        let path = "_apis/build/builds/5/timeline?api-version=7.1";
        assert_eq!(url, format!("https://dev.azure.com/contoso/{project}/{path}"));
    }

    #[test]
    fn adds_a_pipeline_once() {
        let mut list = Vec::new();
        for (organization, id) in [("contoso", 1), ("Contoso", 1), ("fabrikam", 1), ("contoso", 2)] {
            add(&mut list, &pipeline(organization, "Shop", id)).unwrap();
        }
        assert_eq!(list.len(), 3);
        let first = json!({ "organization": "contoso", "project": "Shop", "id": 1, "name": "ci" });
        assert_eq!(list[0], first);
        assert!(is_pipeline(&first, "CONTOSO", 1));
        assert!(!is_pipeline(&first, "contoso", 2));
    }

    #[test]
    fn describes_runs() {
        let run = describe(&json!({
            "id": 7,
            "status": "completed",
            "result": "failed",
            "buildNumber": "20261229.1",
            "definition": { "id": 3, "name": "web-ci" },
            "sourceBranch": "refs/heads/main",
            "triggerInfo": { "ci.message": "Fix the login\n\nMore about it." },
            "queueTime": "1",
            "startTime": "2",
            "finishTime": "3",
        }));
        assert_eq!(run["title"], "Fix the login");
        assert_eq!(run["branch"], "main");
        assert_eq!(run["conclusion"], "failure");
        assert_eq!((&run["startedAt"], &run["updatedAt"]), (&json!("2"), &json!("3")));

        let queued = json!({ "status": "notStarted", "buildNumber": "5", "queueTime": "1" });
        let queued = describe(&queued);
        assert_eq!((&queued["status"], &queued["title"]), (&json!("queued"), &json!("5")));
        assert_eq!((&queued["startedAt"], &queued["conclusion"]), (&json!("1"), &Value::Null));
    }

    #[test]
    fn finds_the_current_step_or_a_waiting_approval() {
        let job = |id: &str, state: &str| {
            json!({ "type": "Job", "id": id, "name": id, "state": state })
        };
        let task = |job: &str, name: &str, state: &str| {
            json!({ "type": "Task", "parentId": job, "name": name, "state": state })
        };
        let approval = json!({ "type": "Checkpoint.Approval", "state": "inProgress" });
        let mut run = json!({ "status": "in_progress" });
        add_progress(&mut run, &json!({ "records": [
            job("lint", "completed"),
            job("test", "inProgress"),
            task("lint", "Lint", "completed"),
            task("test", "Checkout", "completed"),
            task("test", "Build", "inProgress"),
            task("test", "Test", "pending"),
            approval.clone(),
        ] }));
        let step = json!({ "number": 2, "count": 3, "name": "Build", "job": "test" });
        assert_eq!(run["progress"], json!({ "jobsDone": 1, "jobCount": 2, "step": step }));
        assert_eq!(run["status"], "in_progress");

        for status in ["in_progress", "queued"] {
            let mut run = json!({ "status": status });
            add_progress(&mut run, &json!({ "records": [job("lint", "completed"), approval.clone()] }));
            assert_eq!(run["status"], "waiting");
        }
        let mut run = json!({ "status": "queued" });
        add_progress(&mut run, &Value::Null);
        assert_eq!(run, json!({ "status": "queued" }));
    }

    #[test]
    fn explains_what_went_wrong() {
        for (status, error) in [
            (200, None),
            (302, Some("no-access")),
            (401, Some("no-access")),
            (404, Some("not-found")),
            (0, Some("unavailable")),
            (429, Some("unavailable")),
        ] {
            assert_eq!(explain(status), error, "{status}");
        }
    }
}
