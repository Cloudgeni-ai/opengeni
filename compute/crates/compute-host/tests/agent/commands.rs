//! Sandboxes whose guests run quiet commands on a host short of memory (ADR
//! 3, ADR 4): the agent learns of the commands ahead of time, so pressure
//! leaves those sandboxes alone and the rule for sandboxes in use (ADR 24)
//! frees the memory instead. A guest that does not say what it runs cannot
//! hold memory for good.

use std::sync::Arc;
use std::sync::atomic::Ordering;
use std::time::Duration;

use compute_core::{Admission, HostPolicy, MemoryPolicy, Outgrowth};
use compute_host::CommandAsks;
use compute_host::observe::{CommandsRun, EndedBy, Metrics, ObserveConfig, Observer};
use compute_host::protocol::{Id, LevelName, Reply, Request, SandboxConfig, SleepConfig};
use tokio::time::{Instant, sleep};

use super::{Delays, Lab, NEVER, id};

const MIB: u64 = 1 << 20;

/// A sandbox active this recently is busy.
pub(super) const BUSY_GRACE: Duration = Duration::from_millis(500);

/// Sleeps on its own only long after a test, but may be put to sleep, its
/// memory not kept, when the host needs the room.
pub(super) const SLEEPS_LATE: SleepConfig = SleepConfig {
    pause_after_ms: Some(600_000),
    save_after_ms: Some(1_200_000),
    ..NEVER
};

/// A host that puts idle sandboxes to sleep while it is short.
pub(super) fn policy() -> HostPolicy {
    HostPolicy {
        memory: Some(MemoryPolicy {
            low_watermark: 512 * MIB,
            high_watermark: 1024 * MIB,
            compressed_percent: 30,
            balloon_grace: Duration::from_millis(200),
            outgrowth: None,
        }),
        admission: Some(Admission {
            budget: 1 << 40,
            buffer: 0,
            busy_grace: BUSY_GRACE,
        }),
        ..HostPolicy::default()
    }
}

async fn lab(policy: &HostPolicy, asks: impl FnOnce(&mut CommandAsks)) -> (Lab, Observer) {
    let observer = Observer::start(ObserveConfig {
        journal: false,
        ..ObserveConfig::default()
    });
    let lab = Lab::start_configured(
        Lab::root(),
        Arc::default(),
        Delays::default(),
        *policy,
        |config| {
            config.observer = observer.clone();
            config.restore_notice_port = Some(53);
            asks(&mut config.command_asks);
        },
    )
    .await;
    *lab.world.resident.lock().unwrap() = Some(200 * MIB);
    (lab, observer)
}

/// A running sandbox above its request, last used by `line`.
async fn running(lab: &Lab, sandbox: Id, line: &str) {
    let config = SandboxConfig {
        memory_request_mib: Some(64),
        ..SandboxConfig::new(1, 256, SLEEPS_LATE)
    };
    let created = Request::Create {
        id: sandbox,
        config,
    };
    assert_eq!(lab.client.call(&created).await.unwrap(), Reply::Done);
    assert_eq!(lab.run(sandbox, &[line]).await, ["ok"]);
}

fn short(lab: &Lab) {
    *lab.world.memory_room.lock().unwrap() = Some(0);
}

/// VMs ended for host memory, whatever ran in them.
fn ended(metrics: &Metrics, by: EndedBy) -> u64 {
    CommandsRun::ALL
        .iter()
        .map(|commands| metrics.vms_ended(by, *commands))
        .sum()
}

async fn eventually(what: &str, done: impl Fn() -> bool) {
    let until = Instant::now() + Duration::from_secs(20);
    while !done() {
        assert!(Instant::now() < until, "timed out waiting for {what}");
        sleep(Duration::from_millis(10)).await;
    }
}

/// Checks that `sandboxes` run all through `time`.
async fn run_on(lab: &Lab, sandboxes: &[Id], time: Duration) {
    let until = Instant::now() + time;
    while Instant::now() < until {
        let status = lab.status().await;
        for sandbox in sandboxes {
            let view = Lab::sandbox(&status, *sandbox);
            assert_eq!(
                (view.level, view.step.as_deref()),
                (LevelName::Running, None),
                "{sandbox} runs a command"
            );
        }
        sleep(Duration::from_millis(20)).await;
    }
}

/// With a quiet command in every sandbox the host still frees memory: its
/// guests are asked to shrink, and one that cannot has its VM ended, as for
/// any sandbox in use. None is ever paused for it.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn quiet_commands_everywhere_are_shrunk_and_ended_never_put_to_sleep() {
    let mut policy = policy();
    policy.memory.as_mut().unwrap().outgrowth = Some(Outgrowth {
        // Longer than a sandbox may be quiet: any that counted as idle, if
        // only for a moment, would end the shortage first.
        hold: BUSY_GRACE * 2,
        descent: Duration::from_millis(500),
        answer: Duration::from_secs(2),
        settle: Duration::from_millis(100),
        least: MIB,
        step: MIB,
        ..Outgrowth::default()
    });
    let (lab, observer) = lab(&policy, |_| {}).await;
    let metrics = observer.metrics();
    *lab.world.shrink_answer.lock().unwrap() =
        Some("shrunk freed=104857600 spent=0 ended=1 names=hog".into());
    let sandboxes = [id(1), id(2), id(3)];
    for sandbox in sandboxes {
        running(&lab, sandbox, "start-command").await;
    }
    short(&lab);
    run_on(&lab, &sandboxes, BUSY_GRACE * 6).await;
    let shrinks = lab.world.shrinks.lock().unwrap().len();
    assert!(shrinks > 0, "none was asked to shrink");
    assert_eq!(ended(metrics, EndedBy::BusyRule), 0, "all could shrink");

    // Guests that cannot shrink any more.
    *lab.world.shrink_answer.lock().unwrap() = None;
    eventually("every VM ended", || ended(metrics, EndedBy::BusyRule) == 3).await;
    assert_eq!(
        metrics.vms_ended(EndedBy::BusyRule, CommandsRun::Running),
        3
    );
    assert_eq!(ended(metrics, EndedBy::Pressure), 0);
    lab.assert_clean();
}

/// Pressure picks an idle sandbox over one used longer ago that runs a
/// command, and leaves that one alone even while the host stays short. Once
/// the command ends, the sandbox is put away as any idle one.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_idle_sandbox_goes_before_an_older_one_with_a_command_until_it_ends() {
    let (lab, observer) = lab(&policy(), |_| {}).await;
    let metrics = observer.metrics();
    let (working, idle) = (id(4), id(5));
    running(&lab, working, "start-command").await;
    running(&lab, idle, "set idle").await;
    short(&lab);
    eventually("the idle VM ended", || {
        metrics.vms_ended(EndedBy::Pressure, CommandsRun::None) == 1
    })
    .await;
    run_on(&lab, &[working], BUSY_GRACE * 4).await;
    assert_eq!(ended(metrics, EndedBy::Pressure), 1);

    assert_eq!(lab.run(working, &["end-command"]).await, ["ok"]);
    eventually("the other VM ended", || {
        metrics.vms_ended(EndedBy::Pressure, CommandsRun::None) == 2
    })
    .await;
    assert_eq!(ended(metrics, EndedBy::Pressure), 2);
    lab.assert_clean();
}

/// A guest whose helper hangs keeps what it last said for a few asks, then
/// counts by its activity: it does not hold host memory for good. Nor does
/// one that never answered at all.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_guest_that_never_answers_holds_memory_for_a_few_asks_only() {
    let answer = Duration::from_millis(400);
    for answers_first in [true, false] {
        let (lab, observer) = lab(&policy(), |asks| asks.answer = answer).await;
        let metrics = observer.metrics();
        lab.world
            .activity_unanswered
            .store(!answers_first, Ordering::SeqCst);
        let sandbox = id(6);
        running(&lab, sandbox, "start-command").await;
        if answers_first {
            short(&lab);
            run_on(&lab, &[sandbox], BUSY_GRACE * 3).await;
            lab.world.activity_unanswered.store(true, Ordering::SeqCst);
        }
        short(&lab);
        // Well past the grace, but fewer than the five asks it may miss.
        run_on(&lab, &[sandbox], answer * 3).await;
        eventually("its VM ended", || ended(metrics, EndedBy::Pressure) == 1).await;
        assert_eq!(
            metrics.vms_ended(EndedBy::Pressure, CommandsRun::Unknown),
            1
        );
        lab.assert_clean();
    }
}

/// A guest of an earlier release says at once that it does not know the
/// question: only its activity counts, as before there was one.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_guest_that_does_not_know_the_question_counts_by_its_activity() {
    // One that were merely slow would hold its memory all through the test.
    let (lab, observer) = lab(&policy(), |asks| asks.misses = 10_000).await;
    lab.world.activity_unknown.store(true, Ordering::SeqCst);
    running(&lab, id(7), "set idle").await;
    short(&lab);
    let metrics = observer.metrics();
    eventually("its VM ended", || {
        metrics.vms_ended(EndedBy::Pressure, CommandsRun::Unknown) == 1
    })
    .await;
    lab.assert_clean();
}

/// A sandbox somebody holds is in use without its guest being asked.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_held_sandbox_is_not_asked_what_it_runs() {
    let (lab, _observer) = lab(&policy(), |_| {}).await;
    let sandbox = id(8);
    let created = Request::Create {
        id: sandbox,
        config: SandboxConfig::new(1, 256, SLEEPS_LATE),
    };
    assert_eq!(lab.client.call(&created).await.unwrap(), Reply::Done);
    let hold = Request::Hold {
        id: sandbox,
        generation: None,
        hold: "work".into(),
        ttl_ms: None,
        priority: compute_host::protocol::PriorityName::Interactive,
    };
    assert_eq!(lab.client.call(&hold).await.unwrap(), Reply::Done);
    lab.wait_level(sandbox, LevelName::Running).await;
    sleep(BUSY_GRACE).await;
    assert_eq!(lab.world.activity_asks.load(Ordering::SeqCst), 0);
    lab.assert_clean();
}
