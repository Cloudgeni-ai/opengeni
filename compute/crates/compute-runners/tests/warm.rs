//! Warm templates, refreshed from a branch, against GitHub and compute
//! faked in one server.

mod fake;

use std::sync::Arc;
use std::time::Duration;

use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use compute_runners::compute::Compute;
use compute_runners::github::{Credentials, Github, Scope};
use compute_runners::metrics::{Metrics, Standing};
use compute_runners::room::Room;
use compute_runners::warm::{self, BUILDER_KEY};
use fake::Fake;
use tokio::sync::watch;
use tokio_util::sync::CancellationToken;

/// The places of a pool that holds no runner.
fn free_room() -> Room {
    let room = Room::new(4);
    room.hold(0, 0, |_| 0);
    room
}

fn settings() -> warm::Settings {
    warm::Settings {
        pool: "ci".into(),
        base: "runner-base".into(),
        repo: "acme/web".into(),
        branch: None,
        prepare: "bun install && bun run build".into(),
        user: "runner".into(),
        work: "/home/runner/_work".into(),
        fetch_depth: 1,
        web: "https://github.example".into(),
        every: Duration::ZERO,
        within: Duration::from_secs(60),
        look: Duration::from_millis(50),
        metrics: Arc::new(Metrics::new("ci", true, watch::channel(true).1)),
    }
}

#[tokio::test]
async fn a_template_follows_the_branch_and_older_ones_go() {
    let fake = Fake::start().await;
    {
        let mut world = fake.world();
        world.head = "b".repeat(40);
        world.templates.push((
            "tpl-old".into(),
            "ci-100-aaaaaaaaaaaa".into(),
            "sbx-gone".into(),
        ));
        world.templates.push((
            "tpl-other".into(),
            "cd-100-aaaaaaaaaaaa".into(),
            "sbx-gone".into(),
        ));
    }
    let github = Arc::new(Github::new(
        reqwest::Client::new(),
        &fake.base,
        &fake.base,
        Scope::parse("acme/web").unwrap(),
        Credentials::Token("the-token".into()),
    ));
    let compute = Compute::new(reqwest::Client::new(), &fake.base, "key");
    let (current_tx, mut current) = watch::channel("runner-base".to_owned());
    let (leading_tx, leading) = watch::channel(true);
    let stop = CancellationToken::new();
    let keeping = tokio::spawn(warm::keep(
        settings(),
        github,
        compute,
        free_room(),
        current_tx,
        leading,
        stop.clone(),
    ));

    // The newest existing template is used at once, then a fresh one is
    // prepared at the branch's head.
    tokio::time::timeout(
        Duration::from_secs(10),
        current.wait_for(|name| name.ends_with("-bbbbbbbbbbbb")),
    )
    .await
    .expect("no fresh template")
    .unwrap();
    fake.until("the older template deleted", |world| {
        world.deleted_templates == ["tpl-old"]
    })
    .await;
    the_refresh_ran_as_it_should(&fake.world());

    // A failed prepare keeps the last good template, and its builder
    // goes too. Standing by, nothing more is built.
    let good = current.borrow().clone();
    {
        let mut world = fake.world();
        world.failing = Some("bun install".into());
        world.head = "c".repeat(40);
    }
    fake.until("a failed refresh", |world| world.processes.len() >= 5)
        .await;
    leading_tx.send_replace(false);
    // Any refresh begun ends.
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert_eq!(*current.borrow(), good);
    {
        let world = fake.world();
        assert!(
            world
                .sandboxes
                .values()
                .all(|sandbox| !sandbox.metadata.contains_key(BUILDER_KEY)),
            "failed builders go"
        );
        assert!(world.templates.iter().any(|(_, name, _)| *name == good));
    }
    let before = fake.world().processes.len();
    fake.world().failing = None;
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert_eq!(fake.world().processes.len(), before);

    stop.cancel();
    keeping.await.unwrap();
}

#[tokio::test]
async fn a_replica_taking_over_starts_runners_from_the_newest_template() {
    let fake = Fake::start().await;
    {
        let mut world = fake.world();
        world.head = "b".repeat(40);
        world.templates.push((
            "tpl-a".into(),
            "ci-100-aaaaaaaaaaaa".into(),
            "sbx-gone".into(),
        ));
    }
    let github = Arc::new(Github::new(
        reqwest::Client::new(),
        &fake.base,
        &fake.base,
        Scope::parse("acme/web").unwrap(),
        Credentials::Token("the-token".into()),
    ));
    let compute = Compute::new(reqwest::Client::new(), &fake.base, "key");
    let (current_tx, mut current) = watch::channel("runner-base".to_owned());
    let (leading_tx, leading) = watch::channel(false);
    let stop = CancellationToken::new();
    let keeping = tokio::spawn(warm::keep(
        settings(),
        github,
        compute,
        free_room(),
        current_tx,
        leading,
        stop.clone(),
    ));
    tokio::time::timeout(
        Duration::from_secs(10),
        current.wait_for(|name| name == "ci-100-aaaaaaaaaaaa"),
    )
    .await
    .expect("the newest template, at start")
    .unwrap();

    // While this replica stands by, the one leading makes B at the head
    // and deletes A.
    {
        let mut world = fake.world();
        world.templates.clear();
        world.templates.push((
            "tpl-b".into(),
            "ci-200-bbbbbbbbbbbb".into(),
            "sbx-gone".into(),
        ));
    }
    leading_tx.send_replace(true);
    tokio::time::timeout(
        Duration::from_secs(10),
        current.wait_for(|name| name == "ci-200-bbbbbbbbbbbb"),
    )
    .await
    .expect("B, on taking over")
    .unwrap();
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert!(
        fake.world().processes.is_empty(),
        "B is at the head: nothing is built"
    );

    // Standing by again, then taking over once every template is gone:
    // runners start from the base.
    leading_tx.send_replace(false);
    tokio::time::sleep(Duration::from_millis(200)).await;
    {
        let mut world = fake.world();
        world.templates.clear();
        world.failing = Some("git".into());
    }
    leading_tx.send_replace(true);
    tokio::time::timeout(
        Duration::from_secs(10),
        current.wait_for(|name| name == "runner-base"),
    )
    .await
    .expect("the base, when no template is left")
    .unwrap();

    stop.cancel();
    keeping.await.unwrap();
}

/// A replica taking over whose look at the templates fails looks again
/// before refreshing anything: the template it had as a standby may be
/// gone, and a refresh failing then would keep it for as long as
/// refreshes wait.
#[tokio::test]
async fn a_takeover_that_cannot_list_templates_lists_them_again() {
    let fake = Fake::start().await;
    {
        let mut world = fake.world();
        world.head = "b".repeat(40);
        world.templates.push((
            "tpl-a".into(),
            "ci-100-aaaaaaaaaaaa".into(),
            "sbx-gone".into(),
        ));
    }
    let github = Arc::new(Github::new(
        reqwest::Client::new(),
        &fake.base,
        &fake.base,
        Scope::parse("acme/web").unwrap(),
        Credentials::Token("the-token".into()),
    ));
    let compute = Compute::new(reqwest::Client::new(), &fake.base, "key");
    let (current_tx, mut current) = watch::channel("runner-base".to_owned());
    let (leading_tx, leading) = watch::channel(false);
    let stop = CancellationToken::new();
    let keeping = tokio::spawn(warm::keep(
        warm::Settings {
            every: Duration::from_secs(3600),
            ..settings()
        },
        github,
        compute,
        free_room(),
        current_tx,
        leading,
        stop.clone(),
    ));
    tokio::time::timeout(
        Duration::from_secs(10),
        current.wait_for(|name| name == "ci-100-aaaaaaaaaaaa"),
    )
    .await
    .expect("A, at start")
    .unwrap();

    // While it stands by, the replica leading makes B and deletes A; as
    // it takes over, one listing and one creation fail.
    {
        let mut world = fake.world();
        world.templates.clear();
        world.templates.push((
            "tpl-b".into(),
            "ci-200-bbbbbbbbbbbb".into(),
            "sbx-gone".into(),
        ));
        world.listing_failures = 1;
        world.create_failures = 1;
    }
    leading_tx.send_replace(true);
    tokio::time::timeout(
        Duration::from_secs(10),
        current.wait_for(|name| name == "ci-200-bbbbbbbbbbbb"),
    )
    .await
    .expect("B, once the templates can be listed")
    .unwrap();
    assert_eq!(
        fake.world().create_failures,
        1,
        "B is at the head: no builder was asked for"
    );

    stop.cancel();
    keeping.await.unwrap();
}

/// A refresh waits for a place among the pool's: none is free while the
/// pool's one place runs a job, nor taken while this replica stands by.
#[tokio::test]
async fn a_refresh_waits_for_a_place_in_the_pool() {
    let fake = Fake::start().await;
    fake.world().head = "b".repeat(40);
    let github = Arc::new(Github::new(
        reqwest::Client::new(),
        &fake.base,
        &fake.base,
        Scope::parse("acme/web").unwrap(),
        Credentials::Token("the-token".into()),
    ));
    let compute = Compute::new(reqwest::Client::new(), &fake.base, "key");
    let room = Room::new(1);
    room.hold(1, 1, |places| usize::try_from(places.min(1)).unwrap());
    let (current_tx, mut current) = watch::channel("runner-base".to_owned());
    let (leading_tx, leading) = watch::channel(true);
    let stop = CancellationToken::new();
    let keeping = tokio::spawn(warm::keep(
        settings(),
        github,
        compute,
        room.clone(),
        current_tx,
        leading,
        stop.clone(),
    ));
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert!(
        fake.world().sandboxes.is_empty(),
        "no builder while the pool's place runs a job"
    );

    // Standing by when the job ends, it builds nothing; leading again, it
    // builds.
    leading_tx.send_replace(false);
    tokio::time::sleep(Duration::from_millis(100)).await;
    room.forget();
    room.hold(0, 0, |_| 0);
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert!(
        fake.world().sandboxes.is_empty(),
        "a standby builds nothing"
    );
    assert!(!room.building(), "nor holds a place");
    leading_tx.send_replace(true);
    tokio::time::timeout(
        Duration::from_secs(10),
        current.wait_for(|name| name.ends_with("-bbbbbbbbbbbb")),
    )
    .await
    .expect("no fresh template")
    .unwrap();
    tokio::time::timeout(Duration::from_secs(10), room.moved(true))
        .await
        .expect("the place is given back after the refresh");
    assert_eq!(fake.world().killed.len(), 1, "one builder, gone");

    stop.cancel();
    keeping.await.unwrap();
}

/// A replica that stops leading while it builds ends the refresh and its
/// builder, saves nothing, and gives its place back: the replica leading
/// next counts no builder of ours.
#[tokio::test]
async fn a_refresh_ends_with_its_builder_when_leading_ends() {
    let fake = Fake::start().await;
    {
        let mut world = fake.world();
        world.head = "b".repeat(40);
        world.process_delay = Duration::from_secs(30);
    }
    let github = Arc::new(Github::new(
        reqwest::Client::new(),
        &fake.base,
        &fake.base,
        Scope::parse("acme/web").unwrap(),
        Credentials::Token("the-token".into()),
    ));
    let compute = Compute::new(reqwest::Client::new(), &fake.base, "key");
    let room = free_room();
    let (current_tx, current) = watch::channel("runner-base".to_owned());
    let (leading_tx, leading) = watch::channel(true);
    let stop = CancellationToken::new();
    let keeping = tokio::spawn(warm::keep(
        settings(),
        github,
        compute,
        room.clone(),
        current_tx,
        leading,
        stop.clone(),
    ));
    fake.until("the clone running in a builder", |world| {
        world.processes.len() == 1
    })
    .await;
    assert!(room.building());
    let builder = fake.world().processes[0].sandbox.clone();

    leading_tx.send_replace(false);
    fake.until("the builder gone", |world| world.killed.contains(&builder))
        .await;
    tokio::time::timeout(Duration::from_secs(10), room.moved(true))
        .await
        .expect("the place given back");
    {
        let world = fake.world();
        assert!(world.templates.is_empty(), "nothing saved");
        assert_eq!(world.processes.len(), 1, "nothing more run");
    }
    assert_eq!(*current.borrow(), "runner-base");

    stop.cancel();
    keeping.await.unwrap();
}

/// A service stopped while it builds kills its builder before it ends.
#[tokio::test]
async fn a_refresh_stopped_ends_its_builder() {
    let fake = Fake::start().await;
    {
        let mut world = fake.world();
        world.head = "b".repeat(40);
        world.process_delay = Duration::from_secs(30);
    }
    let github = Arc::new(Github::new(
        reqwest::Client::new(),
        &fake.base,
        &fake.base,
        Scope::parse("acme/web").unwrap(),
        Credentials::Token("the-token".into()),
    ));
    let compute = Compute::new(reqwest::Client::new(), &fake.base, "key");
    let (current_tx, _current) = watch::channel("runner-base".to_owned());
    let (_leading_tx, leading) = watch::channel(true);
    let stop = CancellationToken::new();
    let keeping = tokio::spawn(warm::keep(
        settings(),
        github,
        compute,
        free_room(),
        current_tx,
        leading,
        stop.clone(),
    ));
    fake.until("the clone running in a builder", |world| {
        world.processes.len() == 1
    })
    .await;
    let builder = fake.world().processes[0].sandbox.clone();
    stop.cancel();
    tokio::time::timeout(Duration::from_secs(10), keeping)
        .await
        .expect("the service ends")
        .unwrap();
    let world = fake.world();
    assert!(world.killed.contains(&builder), "the builder goes");
    assert!(world.templates.is_empty(), "nothing saved");
}

/// One refresh: cloned with the token in its environment alone, prepared,
/// written out, saved, and its builder gone.
fn the_refresh_ran_as_it_should(world: &fake::World) {
    let names: Vec<&str> = world
        .templates
        .iter()
        .map(|(_, name, _)| name.as_str())
        .collect();
    assert_eq!(names.len(), 2, "{names:?}");
    assert!(
        names.contains(&"cd-100-aaaaaaaaaaaa"),
        "another pool's template stays"
    );
    let builder = &world
        .templates
        .iter()
        .find(|(_, name, _)| name.starts_with("ci-"))
        .unwrap()
        .2;
    assert!(world.killed.contains(builder), "the builder goes");
    let [clone, prepare, sync] = world.processes.as_slice() else {
        panic!("{:#?}", world.processes);
    };
    assert!(clone.sandbox == *builder && prepare.sandbox == *builder && sync.sandbox == *builder);
    assert_eq!(clone.user, "runner");
    assert!(clone.script.contains("'https://github.example/acme/web'"));
    assert!(clone.script.contains("'/home/runner/_work/web/web'"));
    assert!(
        !clone.script.contains("the-token"),
        "the token is never in the script"
    );
    let credential = STANDARD.encode("x-access-token:the-token");
    assert_eq!(
        clone.env["GIT_CONFIG_KEY_0"],
        "http.https://github.example/.extraheader"
    );
    assert_eq!(
        clone.env["GIT_CONFIG_VALUE_0"],
        format!("AUTHORIZATION: basic {credential}")
    );
    assert_eq!(
        prepare.script,
        "cd '/home/runner/_work/web/web' && bun install && bun run build"
    );
    assert!(prepare.env.is_empty(), "the prepare command gets no token");
    assert_eq!((sync.user.as_str(), sync.script.as_str()), ("root", "sync"));
    let builders: Vec<_> = world
        .sandboxes
        .values()
        .filter(|sandbox| sandbox.metadata.contains_key(BUILDER_KEY))
        .collect();
    assert!(builders.is_empty());
}

/// Starts keeping `settings`' template warm against `fake`, leading.
fn keep_warm(
    fake: &Fake,
    settings: warm::Settings,
) -> (
    watch::Receiver<String>,
    CancellationToken,
    tokio::task::JoinHandle<()>,
) {
    let github = Arc::new(Github::new(
        reqwest::Client::new(),
        &fake.base,
        &fake.base,
        Scope::parse("acme/web").unwrap(),
        Credentials::Token("the-token".into()),
    ));
    let compute = Compute::new(reqwest::Client::new(), &fake.base, "key");
    let (current_tx, current) = watch::channel("runner-base".to_owned());
    let (leading_tx, leading) = watch::channel(true);
    let stop = CancellationToken::new();
    let stopping = stop.clone();
    let keeping = tokio::spawn(async move {
        let _leading = leading_tx;
        warm::keep(
            settings,
            github,
            compute,
            free_room(),
            current_tx,
            leading,
            stopping,
        )
        .await;
    });
    (current, stop, keeping)
}

/// Settings whose next refresh, after a failed one, is hours away.
fn rarely() -> warm::Settings {
    warm::Settings {
        every: Duration::from_secs(6 * 3600),
        ..settings()
    }
}

/// The control service restarting while a command runs cuts its stream
/// and is away for a moment: the command runs on in the builder, is
/// followed again by its tag and the refresh goes on, nothing run twice.
#[tokio::test]
async fn a_refresh_follows_its_commands_through_a_restart_of_compute() {
    let fake = Fake::start().await;
    {
        let mut world = fake.world();
        world.head = "b".repeat(40);
        world.process_delay = Duration::from_millis(1500);
        // The clone's stream is cut, and the first follow finds the
        // front door away.
        world.stream_cuts = 1;
    }
    let (mut current, stop, keeping) = keep_warm(&fake, rarely());
    fake.until("the clone's stream cut", |world| world.processes.len() == 1)
        .await;
    fake.world().envd_away = 1;
    tokio::time::timeout(
        Duration::from_secs(30),
        current.wait_for(|name| name.ends_with("-bbbbbbbbbbbb")),
    )
    .await
    .expect("the refresh survives compute restarting")
    .unwrap();
    {
        let world = fake.world();
        assert_eq!(world.processes.len(), 3, "each command ran once");
        assert!(world.follows >= 1, "the clone was followed again");
        assert_eq!(world.envd_away, 0);
        let builder = &world.processes[0].sandbox;
        assert!(
            world
                .processes
                .iter()
                .all(|process| process.sandbox == *builder)
        );
        assert_eq!(world.templates.len(), 1);
        assert_eq!(world.templates[0].2, *builder);
        assert!(world.killed.contains(builder), "the builder goes");
    }
    stop.cancel();
    keeping.await.unwrap();
}

/// A command that never started because compute was away is started; one
/// that ended while its stream was cut, after envd forgot it, ends as its
/// record in the guest says.
#[tokio::test]
async fn a_command_that_ended_while_compute_was_away_ends_as_recorded() {
    let fake = Fake::start().await;
    {
        let mut world = fake.world();
        world.head = "b".repeat(40);
        world.process_delay = Duration::from_millis(200);
        world.envd_away = 1;
        world.stream_cuts = 1;
    }
    let (mut current, stop, keeping) = keep_warm(&fake, rarely());
    tokio::time::timeout(
        Duration::from_secs(30),
        current.wait_for(|name| name.ends_with("-bbbbbbbbbbbb")),
    )
    .await
    .expect("the refresh survives compute restarting")
    .unwrap();
    {
        let world = fake.world();
        assert_eq!(world.processes.len(), 3, "each command started once");
        assert!(world.record_reads >= 2, "never started, then ended");
        assert_eq!(world.templates.len(), 1);
    }
    stop.cancel();
    keeping.await.unwrap();
}

/// A command that failed while its stream was cut fails the refresh with
/// the exit code it recorded: nothing more runs and nothing is saved.
#[tokio::test]
async fn a_command_that_failed_while_compute_was_away_fails_the_refresh() {
    let fake = Fake::start().await;
    {
        let mut world = fake.world();
        world.head = "b".repeat(40);
        world.process_delay = Duration::from_millis(200);
        world.stream_cuts = 1;
        world.failing = Some("git fetch".into());
    }
    let (current, stop, keeping) = keep_warm(&fake, rarely());
    fake.until("the failed clone's builder gone", |world| {
        world.record_reads >= 1 && !world.killed.is_empty()
    })
    .await;
    tokio::time::sleep(Duration::from_millis(300)).await;
    {
        let world = fake.world();
        assert_eq!(world.processes.len(), 1, "nothing ran after the clone");
        assert!(world.templates.is_empty(), "nothing saved");
        assert!(world.sandboxes.is_empty(), "the builder goes");
    }
    assert_eq!(*current.borrow(), "runner-base");
    stop.cancel();
    keeping.await.unwrap();
}

/// A builder's create and the template's save cut short by a restart are
/// asked again: the builder a lost answer made goes, a save cut before it
/// was made is made, and one made whose answer was lost is found by its
/// name. One template is made.
#[tokio::test]
async fn a_create_and_a_save_cut_short_are_made_once() {
    let fake = Fake::start().await;
    {
        let mut world = fake.world();
        world.head = "b".repeat(40);
        world.create_cuts = 1;
        world.snapshot_cuts = 1;
        world.snapshot_answers_lost = 1;
    }
    let (mut current, stop, keeping) = keep_warm(&fake, rarely());
    tokio::time::timeout(
        Duration::from_secs(30),
        current.wait_for(|name| name.ends_with("-bbbbbbbbbbbb")),
    )
    .await
    .expect("the refresh survives compute restarting")
    .unwrap();
    {
        let world = fake.world();
        assert_eq!(
            (
                world.create_cuts,
                world.snapshot_cuts,
                world.snapshot_answers_lost
            ),
            (0, 0, 0)
        );
        let builder = &world.processes[0].sandbox;
        assert!(
            world
                .processes
                .iter()
                .all(|process| process.sandbox == *builder)
        );
        assert_eq!(
            world.killed.len(),
            2,
            "both builders go: {:?}",
            world.killed
        );
        assert!(world.killed.contains(builder));
        assert_eq!(world.templates.len(), 1, "{:?}", world.templates);
        assert_eq!(world.templates[0].1, *current.borrow());
        assert!(world.sandboxes.is_empty());
    }
    stop.cancel();
    keeping.await.unwrap();
}

/// A builder no host has room for is asked for again at the next look,
/// and the refresh it then does is the only one until the next is due.
#[tokio::test]
async fn a_builder_refused_for_want_of_room_is_asked_for_again() {
    let fake = Fake::start().await;
    {
        let mut world = fake.world();
        world.head = "b".repeat(40);
        world.create_failures = 3;
    }
    let (mut current, stop, keeping) = keep_warm(&fake, rarely());
    tokio::time::timeout(
        Duration::from_secs(30),
        current.wait_for(|name| name.ends_with("-bbbbbbbbbbbb")),
    )
    .await
    .expect("the refresh starts once there is room")
    .unwrap();
    fake.world().head = "c".repeat(40);
    tokio::time::sleep(Duration::from_millis(500)).await;
    {
        let world = fake.world();
        assert_eq!(world.create_failures, 0);
        assert_eq!(world.templates.len(), 1, "{:?}", world.templates);
        assert!(world.sandboxes.is_empty());
    }
    stop.cancel();
    keeping.await.unwrap();
}

/// Waits up to ten seconds for `metrics` to say `line` at `now`.
async fn says(metrics: &Metrics, now: u64, line: &str) {
    let until = tokio::time::Instant::now() + Duration::from_secs(10);
    while !metrics.render(now).lines().any(|said| said == line) {
        assert!(
            tokio::time::Instant::now() < until,
            "waited in vain for {line}: {}",
            metrics.render(now)
        );
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
}

/// How long the template has lacked a commit counts from the first it
/// lacks, whatever became of its refreshes, and the same after a restart;
/// a template that has the head is not behind, however old it is.
#[tokio::test]
async fn a_template_is_behind_from_the_first_commit_it_lacks() {
    let fake = Fake::start().await;
    {
        let mut world = fake.world();
        world.head = "b".repeat(40);
        world.commits = vec![900, 5000, 7000];
        world.failing = Some("git fetch".into());
        world.templates.push((
            "tpl-a".into(),
            "ci-1000-aaaaaaaaaaaa".into(),
            "sbx-gone".into(),
        ));
    }
    let behind = r#"compute_runners_warm_template_behind_seconds{pool="ci"} 3000"#;
    let current = r#"compute_runners_warm_template_behind_seconds{pool="ci"} 0"#;
    let once = |how: &str| {
        format!(r#"compute_runners_warm_refreshes_total{{pool="ci",result="{how}"}} 1"#)
    };
    for _restart in 0..2 {
        let settings = rarely();
        let metrics = Arc::clone(&settings.metrics);
        let (_current, stop, keeping) = keep_warm(&fake, settings);
        says(&metrics, 8000, behind).await;
        says(&metrics, 8000, &once("failed")).await;
        says(&metrics, 8000, behind).await;
        stop.cancel();
        keeping.await.unwrap();
    }

    fake.world().failing = None;
    let settings = rarely();
    let metrics = Arc::clone(&settings.metrics);
    let (_current, stop, keeping) = keep_warm(&fake, settings);
    says(&metrics, 8000, &once("made")).await;
    says(&metrics, u64::MAX, current).await;
    stop.cancel();
    keeping.await.unwrap();

    // Long after, the branch has not moved.
    {
        let mut world = fake.world();
        world.templates.clear();
        world.templates.push((
            "tpl-b".into(),
            "ci-6000-bbbbbbbbbbbb".into(),
            "sbx-gone".into(),
        ));
    }
    let settings = rarely();
    let metrics = Arc::clone(&settings.metrics);
    let (_current, stop, keeping) = keep_warm(&fake, settings);
    says(&metrics, u64::MAX, current).await;
    stop.cancel();
    keeping.await.unwrap();
}

/// Where GitHub names no commit the template lacks, or more than it lists
/// at once, it is behind from its own time.
#[tokio::test]
async fn a_template_is_behind_from_its_own_time_when_no_first_commit_is_known() {
    for commits in [vec![900], (0..150).map(|n| 5000 + n).collect()] {
        let fake = Fake::start().await;
        {
            let mut world = fake.world();
            world.head = "b".repeat(40);
            world.commits = commits;
            world.create_failures = u32::MAX;
            world.templates.push((
                "tpl-a".into(),
                "ci-1000-aaaaaaaaaaaa".into(),
                "sbx-gone".into(),
            ));
        }
        let settings = rarely();
        let metrics = Arc::clone(&settings.metrics);
        let (_current, stop, keeping) = keep_warm(&fake, settings);
        says(
            &metrics,
            8000,
            r#"compute_runners_warm_template_behind_seconds{pool="ci"} 7000"#,
        )
        .await;
        // Asked for again at each look, a builder that never comes counts
        // each time.
        says(
            &metrics,
            8000,
            r#"compute_runners_warm_refreshes_total{pool="ci",result="not_started"} 2"#,
        )
        .await;
        stop.cancel();
        keeping.await.unwrap();
    }
}

/// A pool whose first refresh never succeeds says that it has no template
/// of its own.
#[tokio::test]
async fn a_pool_still_on_its_base_template_says_so() {
    let fake = Fake::start().await;
    {
        let mut world = fake.world();
        world.head = "b".repeat(40);
        world.failing = Some("git fetch".into());
    }
    let missing = |is: u8| format!(r#"compute_runners_warm_template_missing{{pool="ci"}} {is}"#);
    let settings = settings();
    let metrics = Arc::clone(&settings.metrics);
    let (_current, stop, keeping) = keep_warm(&fake, settings);
    fake.until("a failed refresh", |world| !world.killed.is_empty())
        .await;
    says(&metrics, 8000, &missing(1)).await;
    fake.world().failing = None;
    says(&metrics, 8000, &missing(0)).await;
    stop.cancel();
    keeping.await.unwrap();
}

/// What a merge brought in was made before the branch had it: only the
/// branch's own commits count.
#[tokio::test]
async fn commits_a_merge_brought_in_count_from_the_merge() {
    let fake = Fake::start().await;
    {
        let mut world = fake.world();
        world.head = "b".repeat(40);
        world.commits = vec![900, 7000, 7400];
        world.merged = vec![2000, 3000];
        world.create_failures = u32::MAX;
        world.templates.push((
            "tpl-a".into(),
            "ci-1000-aaaaaaaaaaaa".into(),
            "sbx-gone".into(),
        ));
    }
    let settings = rarely();
    let metrics = Arc::clone(&settings.metrics);
    let (_current, stop, keeping) = keep_warm(&fake, settings);
    says(
        &metrics,
        8000,
        r#"compute_runners_warm_template_behind_seconds{pool="ci"} 1000"#,
    )
    .await;
    stop.cancel();
    keeping.await.unwrap();
}

/// A commit made long ago and pushed now is lacked only since the template
/// was last seen to have the branch's head.
#[tokio::test]
async fn an_old_commit_pushed_now_counts_from_when_the_branch_last_had_none() {
    let fake = Fake::start().await;
    {
        let mut world = fake.world();
        world.head = "a".repeat(40);
        world.commits = vec![900, 2000];
        world.create_failures = u32::MAX;
        world.templates.push((
            "tpl-a".into(),
            "ci-1000-aaaaaaaaaaaa".into(),
            "sbx-gone".into(),
        ));
    }
    let settings = rarely();
    let metrics = Arc::clone(&settings.metrics);
    let before = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_secs();
    let (_current, stop, keeping) = keep_warm(&fake, settings);
    let zero = r#"compute_runners_warm_template_behind_seconds{pool="ci"} 0"#;
    says(&metrics, u64::MAX, zero).await;
    fake.world().head = "b".repeat(40);
    fake.until("a builder asked for", |world| {
        world.create_failures < u32::MAX
    })
    .await;
    let Standing::Behind { since, known } = metrics.standing() else {
        panic!("it lacks a commit: {:?}", metrics.standing());
    };
    assert!(known && since >= before, "{since} against {before}");
    stop.cancel();
    keeping.await.unwrap();
}

/// A branch that cannot be read is told, also by a replica that never read
/// it, and what is known of the template stays.
#[tokio::test]
async fn a_branch_that_cannot_be_read_is_told() {
    let fake = Fake::start().await;
    {
        let mut world = fake.world();
        world.head = "a".repeat(40);
        world.templates.push((
            "tpl-a".into(),
            "ci-1000-aaaaaaaaaaaa".into(),
            "sbx-gone".into(),
        ));
    }
    let unread = |is: u8| format!(r#"compute_runners_warm_branch_unread{{pool="ci"}} {is}"#);
    let settings = rarely();
    let metrics = Arc::clone(&settings.metrics);
    let (_current, stop, keeping) = keep_warm(&fake, settings);
    says(&metrics, 8000, &unread(0)).await;
    fake.world().branch_gone = true;
    says(&metrics, 8000, &unread(1)).await;
    stop.cancel();
    keeping.await.unwrap();

    let settings = rarely();
    let metrics = Arc::clone(&settings.metrics);
    let (_current, stop, keeping) = keep_warm(&fake, settings);
    says(&metrics, 8000, &unread(1)).await;
    fake.world().branch_gone = false;
    says(&metrics, 8000, &unread(0)).await;
    stop.cancel();
    keeping.await.unwrap();
}

/// While GitHub lists no commits, the template is behind from its own
/// time, and from the first it lacks once GitHub lists them again.
#[tokio::test]
async fn a_template_is_behind_while_the_commits_it_lacks_cannot_be_listed() {
    let fake = Fake::start().await;
    {
        let mut world = fake.world();
        world.head = "b".repeat(40);
        world.commits = vec![5000];
        world.commits_refused = true;
        world.create_failures = u32::MAX;
        world.templates.push((
            "tpl-a".into(),
            "ci-1000-aaaaaaaaaaaa".into(),
            "sbx-gone".into(),
        ));
    }
    let behind =
        |by: u64| format!(r#"compute_runners_warm_template_behind_seconds{{pool="ci"}} {by}"#);
    let settings = rarely();
    let metrics = Arc::clone(&settings.metrics);
    let (_current, stop, keeping) = keep_warm(&fake, settings);
    says(&metrics, 8000, &behind(7000)).await;
    fake.world().commits_refused = false;
    says(&metrics, 8000, &behind(3000)).await;
    stop.cancel();
    keeping.await.unwrap();
}
