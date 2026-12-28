//! GitHub (REST, the actions service and a scale set's message queue) and
//! compute's E2B API, faked in one HTTP server, as far as a pool uses them.

// Each test binary uses part of the fake.
#![allow(dead_code)]

use std::collections::{BTreeMap, VecDeque};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use axum::Router;
use axum::extract::{Path, Query, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{delete, get, patch, post};
use base64::Engine as _;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use serde_json::{Value, json};
use tokio::sync::Notify;

/// A sandbox the fake holds.
#[derive(Clone, Debug)]
pub struct Sandbox {
    pub template: String,
    pub metadata: BTreeMap<String, String>,
    pub env: BTreeMap<String, String>,
}

/// A command run in a sandbox through its envd. It runs on whatever
/// happens to the streams following it, until `ends`, and records in the
/// guest that it started and then its exit code.
#[derive(Clone, Debug)]
pub struct Process {
    pub sandbox: String,
    pub user: String,
    pub script: String,
    pub env: BTreeMap<String, String>,
    pub tag: String,
    /// Where its wrapper records it.
    pub record: String,
    pub exit: i32,
    pub ends: tokio::time::Instant,
}

/// What the fake holds.
#[derive(Debug, Default)]
pub struct World {
    pub base: String,
    pub next: u64,
    pub sets: Vec<Value>,
    /// GitHub's runners: id to name and whether one has a job.
    pub runners: BTreeMap<u64, (String, bool)>,
    /// The scale set each runner was registered in, by id.
    pub runner_sets: BTreeMap<u64, u64>,
    /// Statuses the next removals of runners answer, before any is
    /// removed.
    pub removal_refusals: VecDeque<u16>,
    /// Admin connections made to the actions service.
    pub connections: u32,
    /// The open session's id and owner.
    pub session: Option<(String, String)>,
    pub sessions_closed: u32,
    pub queue_token: String,
    pub refreshes: u32,
    /// The queue: a message stays until deleted.
    pub messages: VecDeque<Value>,
    /// The jobs the last poll said the pool takes at most.
    pub capacity: Option<u32>,
    pub deleted_messages: Vec<u64>,
    /// Acquisitions failing before one succeeds.
    pub acquire_failures: u32,
    /// Acquisitions answered as if the queue's token had expired.
    pub acquire_expired: u32,
    pub acquired: Vec<i64>,
    pub sandboxes: BTreeMap<String, Sandbox>,
    /// Sandbox creations failing (503) before one succeeds.
    pub create_failures: u32,
    /// Sandbox creations whose answer is cut off after the sandbox was
    /// made, as by the control service restarting.
    pub create_cuts: u32,
    /// How long a sandbox creation takes.
    pub create_delay: Duration,
    pub killed: Vec<String>,
    /// Sandboxes' ends moved, and to how many seconds from then.
    pub timeouts: Vec<(String, u64)>,
    /// The repository's default branch's head.
    pub head: String,
    /// When the default branch's own commits were made, in seconds.
    pub commits: Vec<i64>,
    /// When those the newest of them merged were made.
    pub merged: Vec<i64>,
    /// GitHub no longer knows the default branch.
    pub branch_gone: bool,
    /// GitHub refuses to list commits.
    pub commits_refused: bool,
    pub processes: Vec<Process>,
    /// How long a command takes to run.
    pub process_delay: Duration,
    /// Commands containing this exit 1.
    pub failing: Option<String>,
    /// Streams following a command cut after its start, as by the control
    /// service restarting; the command runs on.
    pub stream_cuts: u32,
    /// Requests to envd the front door answers 503, as while the control
    /// service restarts.
    pub envd_away: u32,
    /// Commands followed again by their tag.
    pub follows: u32,
    /// Commands' records read.
    pub record_reads: u32,
    /// Templates saved from sandboxes: id, name, the sandbox.
    pub templates: Vec<(String, String, String)>,
    /// Saves cut off before the template was made.
    pub snapshot_cuts: u32,
    /// Saves whose answer is cut off after the template was made.
    pub snapshot_answers_lost: u32,
    /// Listings of templates failing (503) before one succeeds.
    pub listing_failures: u32,
    pub deleted_templates: Vec<String>,
}

/// The fake, serving.
#[derive(Clone, Debug)]
pub struct Fake {
    world: Arc<Mutex<World>>,
    arrived: Arc<Notify>,
    pub base: String,
}

impl Fake {
    pub async fn start() -> Self {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let fake = Self {
            world: Arc::new(Mutex::new(World {
                base: base.clone(),
                next: 100,
                queue_token: "queue-1".into(),
                ..World::default()
            })),
            arrived: Arc::new(Notify::new()),
            base,
        };
        let app = Router::new()
            .route(
                "/repos/acme/web/actions/runners/registration-token",
                post(registration),
            )
            .route("/repos/acme/web/actions/runners", get(registered))
            .route("/actions/runner-registration", post(connection))
            .route(
                "/svc/_apis/runtime/runnerscalesets",
                get(sets).post(new_set),
            )
            .route("/svc/_apis/runtime/runnerscalesets/{set}", get(scale_set))
            .route(
                "/svc/_apis/runtime/runnerscalesets/{set}/generatejitconfig",
                post(jit),
            )
            .route(
                "/svc/_apis/runtime/runnerscalesets/{set}/sessions",
                post(open),
            )
            .route(
                "/svc/_apis/runtime/runnerscalesets/{set}/sessions/{id}",
                patch(refresh).delete(close),
            )
            .route(
                "/svc/_apis/runtime/runnerscalesets/{set}/acquirejobs",
                post(acquire),
            )
            .route("/svc/_apis/distributedtask/pools/0/agents", get(agents))
            .route(
                "/svc/_apis/distributedtask/pools/0/agents/{id}",
                delete(remove),
            )
            .route("/queue", get(poll))
            .route("/queue/{id}", delete(delete_message))
            .route("/v2/sandboxes", post(create).get(list))
            .route("/sandboxes/{id}", delete(kill))
            .route("/sandboxes/{id}/timeout", post(set_timeout))
            .route("/repos/acme/web", get(repository))
            .route("/repos/acme/web/commits", get(commits))
            .route("/repos/acme/web/commits/{branch}", get(commit))
            .route("/process.Process/Start", post(start_process))
            .route("/process.Process/Connect", post(connect_process))
            .route("/sandboxes/{id}/snapshots", post(snapshot))
            .route("/snapshots", get(snapshots))
            .route("/templates/{id}", delete(delete_template))
            .with_state(fake.clone());
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        fake
    }

    pub fn world(&self) -> MutexGuard<'_, World> {
        self.world.lock().unwrap()
    }

    /// Puts a message on the queue: `jobs` and the statistics GitHub
    /// would send with them.
    pub fn send(&self, jobs: &Value, assigned: u32) {
        {
            let mut world = self.world();
            world.next += 1;
            let id = world.next;
            world.messages.push_back(json!({
                "messageId": id,
                "messageType": "RunnerScaleSetJobMessages",
                "body": jobs.to_string(),
                "statistics": {"totalAssignedJobs": assigned},
            }));
        }
        self.arrived.notify_waiters();
    }

    /// Waits up to ten seconds for `check` to hold.
    pub async fn until(&self, what: &str, check: impl Fn(&World) -> bool) {
        let until = tokio::time::Instant::now() + Duration::from_secs(10);
        while !check(&self.world()) {
            assert!(
                tokio::time::Instant::now() < until,
                "waited in vain for {what}: {:#?}",
                self.world()
            );
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    }
}

/// A JSON Web Token good for an hour, as the actions service's tokens are
/// read (unsigned here).
fn jwt() -> String {
    let exp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_secs()
        + 3600;
    format!(
        "{}.{}.sig",
        URL_SAFE_NO_PAD.encode(br#"{"alg":"none"}"#),
        URL_SAFE_NO_PAD.encode(json!({"exp": exp}).to_string())
    )
}

fn listing(values: &[Value]) -> Value {
    json!({"count": values.len(), "value": values})
}

async fn registration() -> Response {
    (
        StatusCode::CREATED,
        axum::Json(json!({"token": "registration"})),
    )
        .into_response()
}

async fn connection(State(fake): State<Fake>, headers: HeaderMap) -> Response {
    assert_eq!(headers["authorization"], "RemoteAuth registration");
    fake.world().connections += 1;
    axum::Json(json!({"url": format!("{}/svc/", fake.base), "token": jwt()})).into_response()
}

/// The REST API's runners, a page at a time.
async fn registered(
    State(fake): State<Fake>,
    Query(query): Query<BTreeMap<String, usize>>,
) -> Response {
    let (per_page, page) = (query["per_page"], query["page"]);
    let world = fake.world();
    let runners: Vec<Value> = world
        .runners
        .iter()
        .skip((page - 1) * per_page)
        .take(per_page)
        .map(
            |(id, (name, busy))| json!({"id": id, "name": name, "status": "offline", "busy": busy}),
        )
        .collect();
    axum::Json(json!({"total_count": world.runners.len(), "runners": runners})).into_response()
}

async fn sets(State(fake): State<Fake>, Query(query): Query<BTreeMap<String, String>>) -> Response {
    let world = fake.world();
    let found = world
        .sets
        .iter()
        .filter(|set| {
            set["name"] == query["name"]
                && set["runnerGroupId"].as_u64() == query["runnerGroupId"].parse().ok()
        })
        .cloned()
        .collect::<Vec<_>>();
    axum::Json(listing(&found)).into_response()
}

async fn scale_set(State(fake): State<Fake>, Path(id): Path<u64>) -> Response {
    match fake.world().sets.iter().find(|set| set["id"] == id) {
        Some(set) => axum::Json(set.clone()).into_response(),
        None => StatusCode::NOT_FOUND.into_response(),
    }
}

async fn new_set(State(fake): State<Fake>, axum::Json(mut set): axum::Json<Value>) -> Response {
    let mut world = fake.world();
    world.next += 1;
    set["id"] = json!(world.next);
    world.sets.push(set.clone());
    axum::Json(set).into_response()
}

async fn jit(
    State(fake): State<Fake>,
    Path(set): Path<u64>,
    axum::Json(setting): axum::Json<Value>,
) -> Response {
    let mut world = fake.world();
    world.next += 1;
    let id = world.next;
    let name = setting["name"].as_str().unwrap().to_owned();
    world.runners.insert(id, (name.clone(), false));
    world.runner_sets.insert(id, set);
    axum::Json(json!({
        "runner": {"id": id, "name": name, "runnerScaleSetId": set},
        "encodedJITConfig": format!("jit-{id}"),
    }))
    .into_response()
}

fn session(world: &World, id: &str) -> Value {
    json!({
        "sessionId": id,
        "messageQueueUrl": format!("{}/queue?sessionId={id}", world.base),
        "messageQueueAccessToken": world.queue_token,
        "statistics": {"totalAssignedJobs": 0},
    })
}

async fn open(State(fake): State<Fake>, axum::Json(body): axum::Json<Value>) -> Response {
    let mut world = fake.world();
    if world.session.is_some() {
        return StatusCode::CONFLICT.into_response();
    }
    world.next += 1;
    let id = format!("session-{}", world.next);
    world.session = Some((
        id.clone(),
        body["ownerName"].as_str().unwrap_or_default().into(),
    ));
    axum::Json(session(&world, &id)).into_response()
}

async fn refresh(State(fake): State<Fake>, Path((_, id)): Path<(u64, String)>) -> Response {
    let mut world = fake.world();
    world.refreshes += 1;
    world.queue_token = format!("queue-{}", world.refreshes + 1);
    axum::Json(session(&world, &id)).into_response()
}

async fn close(State(fake): State<Fake>, Path((_, id)): Path<(u64, String)>) -> StatusCode {
    let mut world = fake.world();
    if world.session.as_ref().is_some_and(|(open, _)| *open == id) {
        world.session = None;
        world.sessions_closed += 1;
    }
    StatusCode::NO_CONTENT
}

async fn acquire(
    State(fake): State<Fake>,
    headers: HeaderMap,
    axum::Json(ids): axum::Json<Vec<i64>>,
) -> Response {
    let mut world = fake.world();
    if world.acquire_expired > 0 {
        world.acquire_expired -= 1;
        return StatusCode::UNAUTHORIZED.into_response();
    }
    if headers["authorization"] != format!("Bearer {}", world.queue_token).as_str() {
        return StatusCode::UNAUTHORIZED.into_response();
    }
    if world.acquire_failures > 0 {
        world.acquire_failures -= 1;
        return StatusCode::INTERNAL_SERVER_ERROR.into_response();
    }
    world.acquired.extend(&ids);
    axum::Json(listing(
        &ids.into_iter().map(Value::from).collect::<Vec<_>>(),
    ))
    .into_response()
}

async fn agents(
    State(fake): State<Fake>,
    Query(query): Query<BTreeMap<String, String>>,
) -> Response {
    let world = fake.world();
    let found = world
        .runners
        .iter()
        .filter(|(_, (name, _))| *name == query["agentName"])
        .map(|(id, (name, _))| {
            json!({
                "id": id,
                "name": name,
                "runnerScaleSetId": world.runner_sets.get(id).copied().unwrap_or(0),
            })
        })
        .collect::<Vec<_>>();
    axum::Json(listing(&found)).into_response()
}

async fn remove(State(fake): State<Fake>, Path(id): Path<u64>) -> Response {
    let mut world = fake.world();
    if let Some(status) = world.removal_refusals.pop_front() {
        return StatusCode::from_u16(status).unwrap().into_response();
    }
    match world.runners.get(&id) {
        None => StatusCode::NOT_FOUND.into_response(),
        Some((_, true)) => (
            StatusCode::BAD_REQUEST,
            axum::Json(json!({
                "message": format!("Job still running on runner {id}."),
                "typeName": "GitHub.DistributedTask.WebApi.JobStillRunningException, Sdk",
                "typeKey": "JobStillRunningException",
            })),
        )
            .into_response(),
        Some(_) => {
            world.runners.remove(&id);
            StatusCode::NO_CONTENT.into_response()
        }
    }
}

/// The first message after `last` still on the queue.
fn after(world: &World, last: u64) -> Option<Value> {
    world
        .messages
        .iter()
        .find(|message| message["messageId"].as_u64().unwrap() > last)
        .cloned()
}

async fn poll(
    State(fake): State<Fake>,
    headers: HeaderMap,
    Query(query): Query<BTreeMap<String, String>>,
) -> Response {
    let token = format!("Bearer {}", fake.world().queue_token);
    if headers["authorization"] != token.as_str() {
        return StatusCode::UNAUTHORIZED.into_response();
    }
    fake.world().capacity = headers
        .get("x-scalesetmaxcapacity")
        .and_then(|capacity| capacity.to_str().ok()?.parse().ok());
    let last = query
        .get("lastMessageId")
        .map_or(0, |last| last.parse().unwrap());
    let arrived = fake.arrived.notified();
    if let Some(message) = after(&fake.world(), last) {
        return axum::Json(message).into_response();
    }
    let _ = tokio::time::timeout(Duration::from_millis(100), arrived).await;
    match after(&fake.world(), last) {
        Some(message) => axum::Json(message).into_response(),
        None => StatusCode::ACCEPTED.into_response(),
    }
}

async fn delete_message(State(fake): State<Fake>, Path(id): Path<u64>) -> StatusCode {
    let mut world = fake.world();
    world
        .messages
        .retain(|message| message["messageId"].as_u64() != Some(id));
    world.deleted_messages.push(id);
    StatusCode::NO_CONTENT
}

fn strings(value: &Value) -> BTreeMap<String, String> {
    serde_json::from_value(value.clone()).unwrap_or_default()
}

async fn create(State(fake): State<Fake>, axum::Json(body): axum::Json<Value>) -> Response {
    let delay = fake.world().create_delay;
    tokio::time::sleep(delay).await;
    let mut world = fake.world();
    if world.create_failures > 0 {
        world.create_failures -= 1;
        return StatusCode::SERVICE_UNAVAILABLE.into_response();
    }
    world.next += 1;
    let id = format!("sbx{}", world.next);
    world.sandboxes.insert(
        id.clone(),
        Sandbox {
            template: body["templateID"].as_str().unwrap().into(),
            metadata: strings(&body["metadata"]),
            env: strings(&body["envVars"]),
        },
    );
    if world.create_cuts > 0 {
        world.create_cuts -= 1;
        return cut(StatusCode::CREATED);
    }
    (
        StatusCode::CREATED,
        axum::Json(json!({"sandboxID": id, "envdAccessToken": "envd"})),
    )
        .into_response()
}

fn list_sandboxes(world: &World, metadata: &str) -> Vec<Value> {
    let wanted: Vec<(String, String)> = form_urlencoded::parse(metadata.as_bytes())
        .into_owned()
        .collect();
    world
        .sandboxes
        .iter()
        .filter(|(_, sandbox)| wanted.iter().all(|(key, value)| sandbox.metadata.get(key) == Some(value)))
        .map(|(id, sandbox)| json!({"sandboxID": id, "metadata": sandbox.metadata, "state": "running"}))
        .collect()
}

async fn list(State(fake): State<Fake>, Query(query): Query<Vec<(String, String)>>) -> Response {
    let metadata = query
        .iter()
        .find(|(name, _)| name == "metadata")
        .map(|(_, value)| value.clone())
        .unwrap_or_default();
    let world = fake.world.lock().unwrap();
    let found = list_sandboxes(&world, &metadata);
    axum::Json(Value::from(found)).into_response()
}

async fn kill(State(fake): State<Fake>, Path(id): Path<String>) -> StatusCode {
    let mut world = fake.world();
    if world.sandboxes.remove(&id).is_some() {
        world.killed.push(id);
        StatusCode::NO_CONTENT
    } else {
        StatusCode::NOT_FOUND
    }
}

async fn set_timeout(
    State(fake): State<Fake>,
    Path(id): Path<String>,
    axum::Json(body): axum::Json<Value>,
) -> StatusCode {
    let mut world = fake.world();
    if !world.sandboxes.contains_key(&id) {
        return StatusCode::NOT_FOUND;
    }
    let timeout = body["timeout"].as_u64().unwrap();
    world.timeouts.push((id, timeout));
    StatusCode::NO_CONTENT
}

async fn repository() -> Response {
    axum::Json(json!({"default_branch": "main"})).into_response()
}

async fn commit(
    State(fake): State<Fake>,
    Path(branch): Path<String>,
    headers: HeaderMap,
) -> Response {
    assert_eq!(branch, "main");
    let accepted: Vec<_> = headers.get_all("accept").iter().collect();
    assert_eq!(
        accepted,
        ["application/vnd.github.sha"],
        "one media type, the commit alone"
    );
    let world = fake.world();
    if world.branch_gone {
        return StatusCode::NOT_FOUND.into_response();
    }
    world.head.clone().into_response()
}

/// The default branch's commits since a time, newest first, a page of them.
async fn commits(
    State(fake): State<Fake>,
    Query(query): Query<BTreeMap<String, String>>,
) -> Response {
    assert_eq!(query["sha"], "main");
    let since: chrono::DateTime<chrono::Utc> = query["since"].parse().unwrap();
    let world = fake.world();
    if world.commits_refused {
        return StatusCode::FORBIDDEN.into_response();
    }
    // Each commit's parent is the one before it of its own line, and the
    // newest of the branch's has the newest merged one as its second.
    let line = |of: &str, made: &[i64]| {
        let mut made = made.to_vec();
        made.sort_unstable();
        let named: Vec<(i64, String)> = made.iter().map(|at| (*at, format!("{of}{at}"))).collect();
        named
    };
    let (own, merged) = (line("own", &world.commits), line("merged", &world.merged));
    let mut listed: Vec<(i64, String, Vec<String>)> = Vec::new();
    for commits in [&own, &merged] {
        for (n, (at, sha)) in commits.iter().enumerate() {
            let parent = n.checked_sub(1).map(|before| commits[before].1.clone());
            listed.push((*at, sha.clone(), parent.into_iter().collect()));
        }
    }
    if let (Some(newest), Some((_, side))) = (own.last(), merged.last()) {
        let newest = listed.iter_mut().find(|(_, sha, _)| *sha == newest.1);
        newest.unwrap().2.push(side.clone());
    }
    listed.retain(|(at, ..)| *at >= since.timestamp());
    listed.sort_unstable_by(|a, b| b.cmp(a));
    listed.truncate(query["per_page"].parse().unwrap());
    let listed: Vec<Value> = listed
        .into_iter()
        .map(|(at, sha, parents)| {
            let date = chrono::DateTime::from_timestamp_secs(at).unwrap();
            let parents: Vec<Value> = parents.iter().map(|sha| json!({"sha": sha})).collect();
            json!({"sha": sha, "commit": {"committer": {"date": date}}, "parents": parents})
        })
        .collect();
    axum::Json(listed).into_response()
}

/// One Connect envelope.
fn envelope(flags: u8, message: &Value) -> Vec<u8> {
    let text = message.to_string();
    let mut frame = vec![flags];
    frame.extend_from_slice(&u32::try_from(text.len()).unwrap().to_be_bytes());
    frame.extend_from_slice(text.as_bytes());
    frame
}

/// An answer whose body is cut off, as when the server answering goes.
fn cut(status: StatusCode) -> Response {
    let body = futures::stream::once(async {
        Err::<Vec<u8>, _>(std::io::Error::other("the server went away"))
    });
    (status, axum::body::Body::from_stream(body)).into_response()
}

/// A command's events from its start: cut off after the start when `cut`,
/// otherwise to its end.
fn events(process: &Process, cut: bool) -> Response {
    use base64::engine::general_purpose::STANDARD;
    use futures::StreamExt as _;
    let mut first = envelope(0, &json!({"event": {"start": {"pid": 7}}}));
    first.extend(envelope(
        0,
        &json!({"event": {"data": {"stdout": STANDARD.encode("working\n")}}}),
    ));
    let (ends, exit) = (process.ends, process.exit);
    let rest = async move {
        if cut {
            return Err(std::io::Error::other("the front door went away"));
        }
        tokio::time::sleep_until(ends).await;
        let mut last = envelope(
            0,
            &json!({"event": {"end": {"exitCode": exit, "exited": true}}}),
        );
        last.extend(envelope(2, &json!({})));
        Ok(last)
    };
    let body = futures::stream::once(async move { Ok(first) }).chain(futures::stream::once(rest));
    axum::body::Body::from_stream(body).into_response()
}

/// A call of envd's: its request and user, or `None` while the front door
/// is away.
fn envd_call(fake: &Fake, headers: &HeaderMap, body: &[u8]) -> Option<(Value, String)> {
    use base64::engine::general_purpose::STANDARD;
    assert_eq!(headers["e2b-sandbox-port"], "49983");
    let mut world = fake.world();
    if world.envd_away > 0 {
        world.envd_away -= 1;
        return None;
    }
    let request: Value = serde_json::from_slice(&body[5..]).unwrap();
    let basic = headers["authorization"]
        .to_str()
        .unwrap()
        .strip_prefix("Basic ")
        .unwrap();
    let user = String::from_utf8(STANDARD.decode(basic).unwrap()).unwrap();
    Some((request, user.trim_end_matches(':').to_owned()))
}

async fn start_process(
    State(fake): State<Fake>,
    headers: HeaderMap,
    body: axum::body::Bytes,
) -> Response {
    use base64::engine::general_purpose::STANDARD;
    let Some((request, user)) = envd_call(&fake, &headers, &body) else {
        return StatusCode::SERVICE_UNAVAILABLE.into_response();
    };
    let sandbox: String = headers["e2b-sandbox-id"].to_str().unwrap().into();
    let args = &request["process"]["args"];
    let mut world = fake.world();
    if request["process"]["cmd"] == "/bin/cat" {
        // A command's record: what its wrapper wrote by now.
        world.record_reads += 1;
        let found = world
            .processes
            .iter()
            .find(|process| process.sandbox == sandbox && process.record == args[0])
            .map(|process| {
                if tokio::time::Instant::now() >= process.ends {
                    process.exit.to_string()
                } else {
                    "started".into()
                }
            });
        let mut stream = envelope(0, &json!({"event": {"start": {"pid": 8}}}));
        if let Some(found) = &found {
            stream.extend(envelope(
                0,
                &json!({"event": {"data": {"stdout": STANDARD.encode(found)}}}),
            ));
        }
        stream.extend(envelope(
            0,
            &json!({"event": {"end": {"exitCode": i32::from(found.is_none()), "exited": true}}}),
        ));
        stream.extend(envelope(2, &json!({})));
        return stream.into_response();
    }
    assert_eq!(request["process"]["cmd"], "/bin/bash");
    assert_eq!(request["stdin"], false, "nothing writes to it");
    assert_eq!(args[0], "-c");
    let script: String = args[4].as_str().unwrap().into();
    let process = Process {
        sandbox,
        user,
        exit: i32::from(
            world
                .failing
                .as_ref()
                .is_some_and(|failing| script.contains(failing.as_str())),
        ),
        script,
        env: strings(&request["process"]["envs"]),
        tag: request["tag"].as_str().unwrap().into(),
        record: args[3].as_str().unwrap().into(),
        ends: tokio::time::Instant::now() + world.process_delay,
    };
    let cut = world.stream_cuts > 0;
    world.stream_cuts = world.stream_cuts.saturating_sub(1);
    let answer = events(&process, cut);
    world.processes.push(process);
    answer
}

/// Follows a command by its tag while it runs; envd keeps no exit of one
/// that ended.
async fn connect_process(
    State(fake): State<Fake>,
    headers: HeaderMap,
    body: axum::body::Bytes,
) -> Response {
    let Some((request, _)) = envd_call(&fake, &headers, &body) else {
        return StatusCode::SERVICE_UNAVAILABLE.into_response();
    };
    let sandbox = headers["e2b-sandbox-id"].to_str().unwrap();
    let tag = request["process"]["tag"].as_str().unwrap();
    let mut world = fake.world();
    world.follows += 1;
    let running = world
        .processes
        .iter()
        .find(|process| {
            process.sandbox == sandbox
                && process.tag == tag
                && tokio::time::Instant::now() < process.ends
        })
        .cloned();
    let Some(process) = running else {
        return envelope(
            2,
            &json!({"error": {"code": "not_found", "message": format!("process with tag {tag} not found")}}),
        )
        .into_response();
    };
    let cut = world.stream_cuts > 0;
    world.stream_cuts = world.stream_cuts.saturating_sub(1);
    events(&process, cut)
}

async fn snapshot(
    State(fake): State<Fake>,
    Path(sandbox): Path<String>,
    axum::Json(body): axum::Json<Value>,
) -> Response {
    assert_eq!(body["memory"], false);
    let mut world = fake.world();
    if world.snapshot_cuts > 0 {
        world.snapshot_cuts -= 1;
        return cut(StatusCode::CREATED);
    }
    let name = body["name"].as_str().unwrap().to_owned();
    if world.templates.iter().any(|(_, named, _)| *named == name) {
        return (
            StatusCode::CONFLICT,
            format!("a template named {name} exists"),
        )
            .into_response();
    }
    world.next += 1;
    let id = format!("tpl{}", world.next);
    world.templates.push((id.clone(), name.clone(), sandbox));
    if world.snapshot_answers_lost > 0 {
        world.snapshot_answers_lost -= 1;
        return cut(StatusCode::CREATED);
    }
    (
        StatusCode::CREATED,
        axum::Json(json!({"snapshotID": id, "names": [name]})),
    )
        .into_response()
}

async fn snapshots(State(fake): State<Fake>) -> Response {
    let mut world = fake.world();
    if world.listing_failures > 0 {
        world.listing_failures -= 1;
        return StatusCode::SERVICE_UNAVAILABLE.into_response();
    }
    let all: Vec<Value> = world
        .templates
        .iter()
        .map(|(id, name, _)| json!({"snapshotID": id, "names": [name]}))
        .collect();
    axum::Json(Value::from(all)).into_response()
}

async fn delete_template(State(fake): State<Fake>, Path(id): Path<String>) -> StatusCode {
    let mut world = fake.world();
    world.templates.retain(|(kept, _, _)| *kept != id);
    world.deleted_templates.push(id);
    StatusCode::NO_CONTENT
}
