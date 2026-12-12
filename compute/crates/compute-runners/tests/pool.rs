//! A pool end to end, against GitHub and compute faked in one server.

mod fake;

use std::collections::BTreeMap;
use std::sync::Arc;
use std::time::Duration;

use compute_runners::compute::Compute;
use compute_runners::github::wire::{Message, RawMessage};
use compute_runners::github::{Credentials, Github, Removed, Scope};
use compute_runners::pool::{self, BORN_KEY, ID_KEY, JIT_ENV, NAME_KEY, POOL_KEY, Pool};
use fake::{Fake, Sandbox};
use serde_json::json;
use tokio::sync::watch;
use tokio_util::sync::CancellationToken;

struct Running {
    fake: Fake,
    leading: watch::Receiver<bool>,
    stop: CancellationToken,
    done: tokio::task::JoinHandle<()>,
}

fn github(fake: &Fake) -> Arc<Github> {
    Arc::new(Github::new(
        reqwest::Client::new(),
        &fake.base,
        &fake.base,
        Scope::parse("acme/web").unwrap(),
        Credentials::Token("admin".into()),
    ))
}

async fn pool(fake: &Fake, min_idle: u32) -> Pool {
    pool_in(fake, fake, 1, min_idle).await
}

/// A pool named `ci` in runner group `group` of the GitHub `at` fakes, on
/// the compute `on` fakes.
async fn pool_in(at: &Fake, on: &Fake, group: u64, min_idle: u32) -> Pool {
    let github = github(at);
    let set = github
        .ensure_scale_set(group, "ci", &["ci".into()])
        .await
        .unwrap();
    let settings = pool::Settings {
        name: "ci".into(),
        min_idle,
        max: 4,
        timeout_s: 600,
        env: BTreeMap::from([("TURBO_API".into(), "http://cache".into())]),
        standby: Duration::from_millis(100),
        retry: Duration::from_millis(100),
    };
    let (_, template) = watch::channel("runner-base".to_owned());
    let compute = Compute::new(reqwest::Client::new(), &on.base, "key");
    Pool::new(github, compute, set.id, settings, template)
}

/// The key of the first pool made: `ci` and a digest of its scale set.
fn key(fake: &Fake) -> String {
    let set = fake.world().sets[0]["id"].as_u64().unwrap();
    pool::key("ci", github(fake).page(), set)
}

#[test]
fn a_pools_key_tells_scale_sets_apart() {
    let key = pool::key("ci", "https://github.com/acme", 7);
    assert_eq!(key.len(), "ci".len() + 11);
    assert!(key.starts_with("ci-"), "{key}");
    assert_eq!(key, pool::key("ci", "https://github.com/acme", 7));
    for other in [
        pool::key("ci", "https://github.com/acme", 8),
        pool::key("ci", "https://github.com/acme/web", 7),
        pool::key("ci", "https://git.example.com/acme", 7),
    ] {
        assert_ne!(key, other);
    }
}

async fn listening(fake: Fake, min_idle: u32) -> Running {
    let pool = pool(&fake, min_idle).await;
    let (leading_tx, leading) = watch::channel(false);
    let stop = CancellationToken::new();
    let stopping = stop.clone();
    let done = tokio::spawn(async move {
        pool::listen(pool, "replica-a", &leading_tx, &stopping)
            .await
            .unwrap();
    });
    Running {
        fake,
        leading,
        stop,
        done,
    }
}

async fn until_leading(leading: &mut watch::Receiver<bool>, want: bool) {
    tokio::time::timeout(
        Duration::from_secs(10),
        leading.wait_for(|now| *now == want),
    )
    .await
    .expect("leadership never changed")
    .unwrap();
}

#[tokio::test]
async fn a_job_runs_in_a_fresh_sandbox_that_ends_with_it() {
    let Running {
        fake,
        mut leading,
        stop,
        done,
    } = listening(Fake::start().await, 0).await;
    until_leading(&mut leading, true).await;
    assert!(fake.world().sandboxes.is_empty(), "no job, no runner");

    fake.send(
        &json!([{"messageType": "JobAvailable", "runnerRequestId": 11}]),
        1,
    );
    fake.until("a runner for the job", |world| world.sandboxes.len() == 1)
        .await;
    let (sandbox, started) = fake
        .world()
        .sandboxes
        .iter()
        .next()
        .map(|(id, s)| (id.clone(), s.clone()))
        .unwrap();
    let Sandbox {
        template,
        metadata,
        env,
    } = started;
    assert_eq!(template, "runner-base");
    assert_eq!(metadata[POOL_KEY], key(&fake));
    let name = metadata[NAME_KEY].clone();
    let id: u64 = metadata[ID_KEY].parse().unwrap();
    assert!(name.starts_with("ci-"), "{name}");
    assert_eq!(env[JIT_ENV], format!("jit-{id}"));
    assert_eq!(env["TURBO_API"], "http://cache");
    assert_eq!(fake.world().acquired, [11]);

    // GitHub gives the runner the job, which runs, then ends; an
    // ephemeral runner is removed with its job.
    fake.world().runners.insert(id, (name.clone(), true));
    fake.send(
        &json!([{"messageType": "JobStarted", "runnerRequestId": 11, "runnerName": name}]),
        1,
    );
    fake.world().runners.remove(&id);
    fake.send(
        &json!([{"messageType": "JobCompleted", "runnerRequestId": 11, "runnerName": name, "result": "succeeded"}]),
        0,
    );
    fake.until("the runner's sandbox to go", |world| {
        world.killed.contains(&sandbox)
    })
    .await;
    fake.until("every message handled", |world| {
        world.messages.is_empty() && world.deleted_messages.len() == 3
    })
    .await;
    assert!(fake.world().sandboxes.is_empty());

    stop.cancel();
    done.await.unwrap();
    assert_eq!(fake.world().session, None, "the session is closed on stop");
    assert_eq!(fake.world().sessions_closed, 1);
}

/// An idle runner's sandbox ends a lifetime after it started; a job it
/// takes, however late, gets a whole lifetime from its start, so a runner
/// that waited hours for its job does not cut the job short.
#[tokio::test]
async fn a_job_gets_a_whole_lifetime_however_long_its_runner_waited() {
    let Running {
        fake,
        mut leading,
        stop,
        done,
    } = listening(Fake::start().await, 1).await;
    until_leading(&mut leading, true).await;
    fake.until("an idle runner", |world| {
        world.sandboxes.len() == 1 && world.runners.len() == 1
    })
    .await;
    assert!(fake.world().timeouts.is_empty(), "idle, its end stays");

    let (sandbox, name, id) = {
        let world = fake.world();
        let (sandbox, started) = world.sandboxes.iter().next().unwrap();
        let id: u64 = started.metadata[ID_KEY].parse().unwrap();
        (sandbox.clone(), started.metadata[NAME_KEY].clone(), id)
    };
    fake.world().runners.insert(id, (name.clone(), true));
    fake.send(
        &json!([{"messageType": "JobStarted", "runnerRequestId": 7, "runnerName": name}]),
        1,
    );
    fake.until("the sandbox's end moved", |world| {
        world.timeouts == [(sandbox.clone(), 600)]
    })
    .await;

    stop.cancel();
    done.await.unwrap();
}

#[tokio::test]
async fn idle_runners_are_kept_and_replaced() {
    let Running {
        fake,
        mut leading,
        stop,
        done,
    } = listening(Fake::start().await, 2).await;
    until_leading(&mut leading, true).await;
    fake.until("two idle runners", |world| {
        world.sandboxes.len() == 2 && world.runners.len() == 2
    })
    .await;

    // A job takes one; the pool starts another so two stay idle.
    let (name, id) = {
        let world = fake.world();
        let (id, (name, _)) = world.runners.iter().next().unwrap();
        (name.clone(), *id)
    };
    fake.world().runners.insert(id, (name.clone(), true));
    fake.send(
        &json!([{"messageType": "JobStarted", "runnerRequestId": 5, "runnerName": name}]),
        1,
    );
    fake.until("a third runner", |world| world.sandboxes.len() == 3)
        .await;

    stop.cancel();
    done.await.unwrap();
}

#[tokio::test]
async fn what_runs_is_read_back_and_set_right() {
    let fake = Fake::start().await;
    let mut pool = pool(&fake, 1).await;
    let ours = key(&fake);
    let old = |name: &str, id: u64| Sandbox {
        template: "runner-base".into(),
        metadata: BTreeMap::from([
            (POOL_KEY.into(), ours.clone()),
            (NAME_KEY.into(), name.into()),
            (ID_KEY.into(), id.to_string()),
            (BORN_KEY.into(), "1000".into()),
        ]),
        env: BTreeMap::new(),
    };
    {
        let mut world = fake.world();
        // A runner GitHub knows, in its sandbox: taken on.
        world.runners.insert(7, ("ci-kept".into(), false));
        world.sandboxes.insert("sbx-kept".into(), old("ci-kept", 7));
        // A runner GitHub no longer knows: its sandbox goes.
        world.sandboxes.insert("sbx-gone".into(), old("ci-gone", 8));
        // A sandbox of the pool naming no runner: it goes.
        let mut nameless = old("x", 9);
        nameless.metadata.remove(NAME_KEY);
        world.sandboxes.insert("sbx-nameless".into(), nameless);
        // Another pool's sandbox: left alone.
        let mut other = old("cd-1", 10);
        other.metadata.insert(POOL_KEY.into(), "cd".into());
        world.sandboxes.insert("sbx-other".into(), other);
    }
    pool.reconcile().await.unwrap();
    {
        let world = fake.world();
        let mut killed = world.killed.clone();
        killed.sort();
        assert_eq!(killed, ["sbx-gone", "sbx-nameless"]);
        assert!(world.sandboxes.contains_key("sbx-kept"));
        assert!(world.sandboxes.contains_key("sbx-other"));
        assert_eq!(
            world.sandboxes.len(),
            2,
            "the kept runner is the idle one wanted"
        );
    }

    // The kept runner's sandbox vanishes: its registration goes, and a
    // new runner takes its place.
    fake.world().sandboxes.remove("sbx-kept");
    pool.reconcile().await.unwrap();
    let world = fake.world();
    assert!(
        !world.runners.contains_key(&7),
        "the registration of a sandbox gone is removed"
    );
    assert_eq!(world.runners.len(), 1);
    let fresh: Vec<&Sandbox> = world
        .sandboxes
        .values()
        .filter(|sandbox| sandbox.metadata[POOL_KEY] == ours)
        .collect();
    assert_eq!(fresh.len(), 1);
    assert_ne!(fresh[0].metadata[NAME_KEY], "ci-kept");
}

#[tokio::test]
async fn a_second_listener_stands_by_until_the_session_is_free() {
    let fake = Fake::start().await;
    fake.world().session = Some(("session-held".into(), "replica-b".into()));
    let Running {
        fake,
        mut leading,
        stop,
        done,
    } = listening(fake, 0).await;
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert!(!*leading.borrow(), "a standby does not lead");
    assert_eq!(fake.world().session.as_ref().unwrap().1, "replica-b");

    fake.world().session = None;
    until_leading(&mut leading, true).await;
    assert_eq!(fake.world().session.as_ref().unwrap().1, "replica-a");
    stop.cancel();
    done.await.unwrap();
    assert!(!*leading.borrow(), "a stopped listener no longer leads");
}

#[tokio::test]
async fn an_expired_queue_token_is_refreshed() {
    let Running {
        fake,
        mut leading,
        stop,
        done,
    } = listening(Fake::start().await, 0).await;
    until_leading(&mut leading, true).await;
    fake.world().queue_token = "expired-elsewhere".into();
    fake.until("a refresh", |world| world.refreshes == 1).await;
    fake.send(
        &json!([{"messageType": "JobAvailable", "runnerRequestId": 3}]),
        1,
    );
    fake.until("the job acquired with the fresh token", |world| {
        world.acquired == [3] && world.sandboxes.len() == 1
    })
    .await;
    stop.cancel();
    done.await.unwrap();
}

#[tokio::test]
async fn a_message_whose_jobs_were_not_acquired_is_offered_again() {
    let fake = Fake::start().await;
    fake.world().acquire_failures = 2;
    let Running {
        fake,
        mut leading,
        stop,
        done,
    } = listening(fake, 0).await;
    until_leading(&mut leading, true).await;
    fake.send(
        &json!([{"messageType": "JobAvailable", "runnerRequestId": 21}]),
        1,
    );
    fake.until("the job acquired at the third offer", |world| {
        world.acquired == [21] && world.sandboxes.len() == 1 && world.messages.is_empty()
    })
    .await;
    assert_eq!(fake.world().acquire_failures, 0);
    assert_eq!(
        fake.world().deleted_messages.len(),
        1,
        "the message is deleted once, when taken"
    );
    assert_eq!(fake.world().sessions_closed, 0, "the session is kept");

    // A token that expired between the poll and the acquisition is
    // refreshed, and the jobs acquired with the fresh one.
    fake.world().acquire_expired = 1;
    fake.send(
        &json!([{"messageType": "JobAvailable", "runnerRequestId": 22}]),
        2,
    );
    fake.until("the job acquired after a refresh", |world| {
        world.acquired == [21, 22] && world.refreshes == 1 && world.sandboxes.len() == 2
    })
    .await;
    stop.cancel();
    done.await.unwrap();
}

/// A message as the queue would send it: `jobs` and the jobs assigned.
fn message(id: u64, jobs: &serde_json::Value, assigned: u32) -> Message {
    let raw: RawMessage = serde_json::from_value(json!({
        "messageId": id,
        "messageType": "RunnerScaleSetJobMessages",
        "body": jobs.to_string(),
        "statistics": {"totalAssignedJobs": assigned},
    }))
    .unwrap();
    Message::decode(&raw).unwrap()
}

async fn pool_with_idle_runner(fake: &Fake) -> Pool {
    let mut pool = pool(fake, 1).await;
    let ours = key(fake);
    {
        // The idle runner asked for, settled long ago.
        let mut world = fake.world();
        world.runners.insert(7, ("ci-000000000007".into(), false));
        world.sandboxes.insert(
            "sbx-idle".into(),
            Sandbox {
                template: "runner-base".into(),
                metadata: BTreeMap::from([
                    (POOL_KEY.into(), ours.clone()),
                    (NAME_KEY.into(), "ci-000000000007".into()),
                    (ID_KEY.into(), "7".into()),
                    (BORN_KEY.into(), "1000".into()),
                ]),
                env: BTreeMap::new(),
            },
        );
    }
    pool.reconcile().await.unwrap();
    assert_eq!(fake.world().sandboxes.len(), 1, "the idle runner is kept");
    pool
}

/// A completion at handoff can be the last message for hours. Reconcile
/// against the set before retrying a start for an assignment long gone.
#[tokio::test]
async fn no_replacement_for_a_finished_job_when_the_queue_falls_quiet() {
    let fake = Fake::start().await;
    let mut pool = pool(&fake, 0).await;
    fake.world().create_failures = 1;
    pool.handle(&message(
        1,
        &json!([{"messageType":"JobCompleted", "runnerName":"previous", "result":"succeeded"}]),
        1,
    ))
    .await;
    assert_eq!(fake.world().create_failures, 0);
    fake.world().sets[0]["statistics"] = json!({"totalAssignedJobs":0});
    pool.reconcile().await.unwrap();
    assert!(fake.world().sandboxes.is_empty());
    assert!(fake.world().runners.is_empty());
}

#[tokio::test]
async fn missing_statistics_are_not_zero_and_only_settled_surplus_goes() {
    let fake = Fake::start().await;
    let mut pool = pool_with_idle_runner(&fake).await;
    pool.handle(&message(1, &json!([]), 1)).await;
    fake.world().sets[0]["statistics"] = json!({"totalIdleRunners":2});
    pool.reconcile().await.unwrap();
    assert_eq!(fake.world().sandboxes.len(), 2);
    fake.world().sets[0]["statistics"] = json!({"totalAssignedJobs":0});
    pool.reconcile().await.unwrap();
    assert_eq!(fake.world().killed, ["sbx-idle"]);
    assert_eq!(fake.world().sandboxes.len(), 1);
}

/// Runner starts fail for want of room; GitHub takes back the jobs it
/// assigned, which no runner took in time, so they no longer count as
/// assigned, though they stay queued until a runner registers. The idle
/// runner the pool had all along does not count: once there is room,
/// fresh runners start for the jobs taken back, and only those.
#[tokio::test]
async fn jobs_github_took_back_get_fresh_runners_once_there_is_room() {
    let fake = Fake::start().await;
    let mut pool = pool_with_idle_runner(&fake).await;

    // No host has room: the runners for two jobs assigned fail to start.
    fake.world().create_failures = 1000;
    pool.handle(&message(
        1,
        &json!([
            {"messageType": "JobAssigned", "runnerRequestId": 31},
            {"messageType": "JobAssigned", "runnerRequestId": 32},
        ]),
        2,
    ))
    .await;
    // GitHub takes both back: completed, canceled, with no runner.
    pool.handle(&message(
        2,
        &json!([
            {"messageType": "JobCompleted", "runnerRequestId": 31, "runnerName": "", "result": "canceled"},
            {"messageType": "JobCompleted", "runnerRequestId": 32, "result": "canceled"},
        ]),
        0,
    ))
    .await;
    pool.reconcile().await.unwrap();
    {
        let world = fake.world();
        assert_eq!(world.sandboxes.len(), 1, "{:#?}", world.sandboxes);
        assert!(
            world.sandboxes.contains_key("sbx-idle"),
            "nothing goes meanwhile"
        );
        assert_eq!(world.runners.len(), 1, "a failed start's registration goes");
    }

    // Room returns: the next check starts a fresh runner for each job
    // taken back.
    let tried = 1000 - fake.world().create_failures;
    assert!(tried >= 6, "each scale tried again: {tried}");
    fake.world().create_failures = 0;
    pool.reconcile().await.unwrap();
    let fresh = |fake: &Fake| {
        fake.world()
            .sandboxes
            .keys()
            .filter(|id| *id != "sbx-idle")
            .cloned()
            .collect::<Vec<_>>()
    };
    let started = fresh(&fake);
    assert_eq!(started.len(), 2, "{:#?}", fake.world().sandboxes);
    assert_eq!(fake.world().runners.len(), 3);

    // Owed no more: later checks start nothing, and the old idle runner
    // makes way for the fresh ones.
    pool.reconcile().await.unwrap();
    pool.reconcile().await.unwrap();
    assert_eq!(fresh(&fake), started);
    assert!(fake.world().killed.contains(&"sbx-idle".to_owned()));
}

/// Fresh registrations can happen one at a time. The first success is
/// not a standing idle slot that can stand in for the next registration.
#[tokio::test]
async fn partial_starts_retry_only_the_fresh_registrations_still_missing() {
    let fake = Fake::start().await;
    let mut pool = pool_with_idle_runner(&fake).await;
    fake.world().create_failures = 1;
    pool.handle(&message(
        1,
        &json!([
            {"messageType": "JobCompleted", "runnerRequestId": 31, "runnerName": "", "result": "canceled"},
            {"messageType": "JobCompleted", "runnerRequestId": 32, "runnerName": "", "result": "canceled"},
        ]),
        0,
    ))
    .await;
    assert_eq!(fake.world().sandboxes.len(), 2, "one idle, one fresh");
    // The host still has no room. The original idle runner should make
    // way rather than permanently satisfy the second fresh registration.
    fake.world().create_failures = 1;
    pool.reconcile().await.unwrap();
    assert_eq!(
        fake.world().create_failures,
        0,
        "the other start is retried"
    );
    assert!(fake.world().killed.contains(&"sbx-idle".to_owned()));
    assert_eq!(
        fake.world().sandboxes.len(),
        1,
        "only the fresh runner stays"
    );
    pool.reconcile().await.unwrap();
    assert_eq!(fake.world().sandboxes.len(), 2, "both starts succeeded");
    pool.reconcile().await.unwrap();
    assert_eq!(fake.world().runners.len(), 2, "no more registrations owed");
}

#[tokio::test]
async fn registrations_without_a_sandbox_go() {
    let fake = Fake::start().await;
    let mut pool = pool(&fake, 1).await;
    let ours = key(&fake);
    {
        let mut world = fake.world();
        let set = world.sets[0]["id"].as_u64().unwrap();
        // Registered, its sandbox never started: it goes.
        world.runners.insert(50, ("ci-0123456789ab".into(), false));
        world.runner_sets.insert(50, set);
        // Without a sandbox but with a job (as GitHub has it): it stays.
        world.runners.insert(51, ("ci-aaaaaaaaaaaa".into(), true));
        world.runner_sets.insert(51, set);
        // Not named as the pool names its runners: it stays.
        world
            .runners
            .insert(52, ("ci-gpu-0123456789ab".into(), false));
        world.runners.insert(53, ("someone-elses".into(), false));
        // Named so, but of a pool of the same name in another runner
        // group, or of no scale set: it stays.
        world.runners.insert(55, ("ci-cccccccccccc".into(), false));
        world.runner_sets.insert(55, set + 1000);
        world.runners.insert(56, ("ci-dddddddddddd".into(), false));
        // In its sandbox: it stays.
        world.runners.insert(54, ("ci-bbbbbbbbbbbb".into(), false));
        world.sandboxes.insert(
            "sbx-kept".into(),
            Sandbox {
                template: "runner-base".into(),
                metadata: BTreeMap::from([
                    (POOL_KEY.into(), ours),
                    (NAME_KEY.into(), "ci-bbbbbbbbbbbb".into()),
                    (ID_KEY.into(), "54".into()),
                    (BORN_KEY.into(), "1000".into()),
                ]),
                env: BTreeMap::new(),
            },
        );
    }
    pool.reconcile().await.unwrap();
    let world = fake.world();
    assert_eq!(
        world.runners.keys().copied().collect::<Vec<_>>(),
        [51, 52, 53, 54, 55, 56]
    );
    assert_eq!(world.sandboxes.len(), 1, "the kept runner is the idle one");
}

/// Pools of one name in different runner groups, or on different GitHub
/// servers (which may number their scale sets alike), are different
/// scale sets: sharing one compute team, each keeps to its own runners.
#[tokio::test]
async fn a_pool_leaves_the_runners_of_its_namesake_in_another_group() {
    let fake = Fake::start().await;
    let other_server = Fake::start().await;
    for (at, group) in [(&fake, 2), (&other_server, 1)] {
        let mut first = pool_in(&fake, &fake, 1, 0).await;
        let mut second = pool_in(at, &fake, group, 1).await;
        second.reconcile().await.unwrap();
        {
            let mut world = fake.world();
            assert_eq!(world.sandboxes.len(), 1);
            // Settled long ago, so a pool that took it on could remove it.
            for sandbox in world.sandboxes.values_mut() {
                sandbox.metadata.insert(BORN_KEY.into(), "1000".into());
            }
        }
        first.reconcile().await.unwrap();
        let mut world = fake.world();
        assert_eq!(world.sandboxes.len(), 1, "group {group} at {}", at.base);
        assert_eq!(world.killed, Vec::<String>::new());
        world.sandboxes.clear();
    }
    assert_eq!(other_server.world().runners.len(), 1);
}

#[tokio::test]
async fn a_runner_github_refuses_to_remove_is_asked_about_again() {
    let fake = Fake::start().await;
    let mut pool = pool(&fake, 1).await;
    let ours = key(&fake);
    {
        let mut world = fake.world();
        world.runners.insert(7, ("ci-cccccccccccc".into(), false));
        world.sandboxes.insert(
            "sbx-7".into(),
            Sandbox {
                template: "runner-base".into(),
                metadata: BTreeMap::from([
                    (POOL_KEY.into(), ours),
                    (NAME_KEY.into(), "ci-cccccccccccc".into()),
                    (ID_KEY.into(), "7".into()),
                    (BORN_KEY.into(), "1000".into()),
                ]),
                env: BTreeMap::new(),
            },
        );
    }
    pool.reconcile().await.unwrap();

    // Its sandbox goes; GitHub is rate limiting, then answers.
    {
        let mut world = fake.world();
        world.sandboxes.remove("sbx-7");
        world.removal_refusals.push_back(429);
    }
    pool.reconcile().await.unwrap();
    assert!(
        fake.world().runners.contains_key(&7),
        "a refused removal is not taken for one done"
    );
    pool.reconcile().await.unwrap();
    let world = fake.world();
    assert!(!world.runners.contains_key(&7), "asked again, it goes");
    assert_eq!(world.runners.len(), 1, "one idle runner replaces it");
}

#[tokio::test]
async fn a_runner_is_busy_only_when_github_says_its_job_runs() {
    let fake = Fake::start().await;
    let github = github(&fake);
    {
        let mut world = fake.world();
        world.runners.insert(60, ("ci-busy".into(), true));
        world.runners.insert(61, ("ci-idle".into(), false));
    }
    assert_eq!(github.remove_runner(60).await.unwrap(), Removed::Busy);
    assert_eq!(github.remove_runner(61).await.unwrap(), Removed::Removed);
    assert_eq!(github.remove_runner(61).await.unwrap(), Removed::Gone);
    for refused in [400, 403, 422, 429] {
        fake.world().removal_refusals.push_back(refused);
        let error = github.remove_runner(60).await.unwrap_err();
        assert!(
            format!("{error:#}").contains(&refused.to_string()),
            "{error:#}"
        );
    }

    // An admin token refused before its time is replaced at the next call.
    let connections = fake.world().connections;
    fake.world().removal_refusals.push_back(401);
    assert!(github.remove_runner(60).await.is_err());
    assert_eq!(fake.world().connections, connections);
    assert_eq!(github.remove_runner(60).await.unwrap(), Removed::Busy);
    assert_eq!(fake.world().connections, connections + 1);
}

/// A warm template's builder takes one of the pool's places: an idle
/// runner makes way for it, the pool keeps one runner fewer and tells
/// GitHub it takes one job fewer while it builds, and gets the place back
/// after.
#[tokio::test]
async fn a_builder_takes_one_of_the_pools_places() {
    let fake = Fake::start().await;
    let pool = pool(&fake, 4).await;
    let room = pool.room();
    let ours = key(&fake);
    {
        // Four idle runners, settled long ago: the pool's every place.
        let mut world = fake.world();
        for id in 1..=4u64 {
            let name = format!("ci-00000000000{id}");
            world.runners.insert(id, (name.clone(), false));
            world.sandboxes.insert(
                format!("sbx-{id}"),
                Sandbox {
                    template: "runner-base".into(),
                    metadata: BTreeMap::from([
                        (POOL_KEY.into(), ours.clone()),
                        (NAME_KEY.into(), name),
                        (ID_KEY.into(), id.to_string()),
                        (BORN_KEY.into(), "1000".into()),
                    ]),
                    env: BTreeMap::new(),
                },
            );
        }
    }
    let (leading_tx, mut leading) = watch::channel(false);
    let stop = CancellationToken::new();
    let stopping = stop.clone();
    let done = tokio::spawn(async move {
        pool::listen(pool, "replica-a", &leading_tx, &stopping)
            .await
            .unwrap();
    });
    until_leading(&mut leading, true).await;
    fake.until("four places offered", |world| world.capacity == Some(4))
        .await;

    let place = tokio::time::timeout(Duration::from_secs(10), room.take())
        .await
        .expect("an idle runner makes way");
    assert_eq!(fake.world().sandboxes.len(), 3);
    fake.until("three places offered", |world| world.capacity == Some(3))
        .await;

    // Four jobs: three run, the fourth waits for the builder.
    fake.send(
        &json!([
            {"messageType": "JobAvailable", "runnerRequestId": 21},
            {"messageType": "JobAvailable", "runnerRequestId": 22},
            {"messageType": "JobAvailable", "runnerRequestId": 23},
            {"messageType": "JobAvailable", "runnerRequestId": 24},
        ]),
        4,
    );
    fake.until("the message handled", |world| world.messages.is_empty())
        .await;
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert_eq!(fake.world().sandboxes.len(), 3, "the builder's place stays");

    drop(place);
    fake.until("the place back with the pool", |world| {
        world.sandboxes.len() == 4 && world.capacity == Some(4)
    })
    .await;

    stop.cancel();
    done.await.unwrap();
}

/// A builder taking its place while the pool is still starting a runner
/// is seen as soon as that start ends, not at the next check.
#[tokio::test]
async fn a_builder_taking_its_place_during_a_scale_is_seen() {
    let fake = Fake::start().await;
    let pool = pool(&fake, 4).await;
    let room = pool.room();
    let ours = key(&fake);
    {
        // Three idle runners settled long ago; the fourth starts slowly.
        let mut world = fake.world();
        for id in 1..=3u64 {
            let name = format!("ci-00000000000{id}");
            world.runners.insert(id, (name.clone(), false));
            world.sandboxes.insert(
                format!("sbx-{id}"),
                Sandbox {
                    template: "runner-base".into(),
                    metadata: BTreeMap::from([
                        (POOL_KEY.into(), ours.clone()),
                        (NAME_KEY.into(), name),
                        (ID_KEY.into(), id.to_string()),
                        (BORN_KEY.into(), "1000".into()),
                    ]),
                    env: BTreeMap::new(),
                },
            );
        }
        world.create_delay = Duration::from_millis(500);
    }
    let (leading_tx, mut leading) = watch::channel(false);
    let stop = CancellationToken::new();
    let stopping = stop.clone();
    let done = tokio::spawn(async move {
        pool::listen(pool, "replica-a", &leading_tx, &stopping)
            .await
            .unwrap();
    });
    until_leading(&mut leading, true).await;

    // The pool has counted the fourth runner before it starts.
    let place = tokio::time::timeout(Duration::from_secs(10), room.take())
        .await
        .expect("an idle runner makes way within a scale, not at the next check");
    {
        let world = fake.world();
        assert_eq!(world.sandboxes.len(), 3, "{:#?}", world.sandboxes);
        assert!(
            world
                .sandboxes
                .values()
                .any(|sandbox| sandbox.metadata[BORN_KEY] != "1000"),
            "the runner started stays; a settled idle one went"
        );
    }
    fake.until("three places offered", |world| world.capacity == Some(3))
        .await;
    drop(place);
    stop.cancel();
    done.await.unwrap();
}
