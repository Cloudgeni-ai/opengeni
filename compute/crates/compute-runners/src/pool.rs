//! A pool: the scale set's runners, each in its own sandbox, scaled to the
//! jobs GitHub assigns it and reconciled with what compute and GitHub
//! hold, which is all the state there is.

use std::collections::{BTreeMap, BTreeSet};
use std::fmt::Write as _;
use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use anyhow::{Context as _, Result};
use tokio::sync::watch;
use tokio::time::Instant;
use tokio_util::sync::CancellationToken;

use crate::compute::{Compute, NewSandbox};
use crate::github::wire::{Message, Session};
use crate::github::{Github, Polled, Removed, SessionError};
use crate::room::Room;

/// The metadata keys a runner's sandbox carries: its pool's [`key`], and
/// its runner's name, id and start.
pub const POOL_KEY: &str = "runner-pool";
pub const NAME_KEY: &str = "runner-name";
pub const ID_KEY: &str = "runner-id";
pub const BORN_KEY: &str = "runner-born";
/// The variable the runner reads its just-in-time configuration from.
pub const JIT_ENV: &str = "ACTIONS_RUNNER_INPUT_JITCONFIG";

/// How often the pool is reconciled with compute and GitHub.
const RECONCILE_EVERY: Duration = Duration::from_secs(30);
/// How long a runner is left alone after its start before a check that
/// finds it missing somewhere ends it.
const SETTLE: Duration = Duration::from_secs(60);
/// How long a standby waits before asking for the session again.
pub const STANDBY_EVERY: Duration = Duration::from_secs(30);
/// How long a listener waits after a failed poll or a message it could
/// not take before it polls again.
pub const RETRY_EVERY: Duration = Duration::from_secs(5);
/// Hex digits after a runner name's `<pool>-`.
const NAME_DIGITS: usize = 12;
/// Failures in a row (polls, or messages whose jobs were not acquired)
/// after which the session is given up and opened again.
const FAILURES_ALLOWED: u32 = 5;

/// How a pool runs.
#[derive(Clone, Debug)]
pub struct Settings {
    /// The scale set's name, and the pool's.
    pub name: String,
    /// Idle runners kept beyond the jobs assigned.
    pub min_idle: u32,
    /// The most sandboxes at once: runners, and a warm template's builder
    /// while it refreshes ([`Room`]).
    pub max: u32,
    /// The longest a runner's sandbox lives idle, and then the longest it
    /// lives once its job has started, in seconds: a job always gets all
    /// of it, however long its runner waited for it.
    pub timeout_s: u64,
    /// More environment for every runner (a cache's address, say).
    pub env: BTreeMap<String, String>,
    /// How long a standby waits before asking for the session again
    /// ([`STANDBY_EVERY`]).
    pub standby: Duration,
    /// How long a listener waits after a failure before polling again
    /// ([`RETRY_EVERY`]).
    pub retry: Duration,
}

/// One runner, as the pool knows it.
#[derive(Clone, Debug, PartialEq, Eq)]
struct Runner {
    sandbox: String,
    id: u64,
    /// Seconds since the epoch it was started at.
    born: u64,
    busy: bool,
}

/// The pool.
#[derive(Debug)]
pub struct Pool {
    github: Arc<Github>,
    compute: Compute,
    set: u64,
    /// The pool's [`key`].
    key: String,
    settings: Settings,
    /// The template new runners start from.
    template: watch::Receiver<String>,
    /// The pool's places, which its warm template's builder shares.
    room: Room,
    /// Whether a builder held a place when the pool last scaled.
    scaled_for_builder: bool,
    runners: BTreeMap<String, Runner>,
    /// The jobs GitHub has assigned the scale set, as it last said.
    assigned: u32,
    /// Fresh runners owed to jobs GitHub took back. A job it assigned the
    /// scale set that no runner took in time (a start that failed for want
    /// of room, say) is reported completed, `canceled` with no runner, and
    /// drops out of `assigned`; but it stays queued, and GitHub offers it
    /// again only once something changes, such as a runner registering.
    /// An idle runner that was there already changes nothing. So each job
    /// taken back wants a runner started after it: owed, at most
    /// [`Settings::max`]. Each successful start pays for one; this is a
    /// count of starts, not runners to keep idle. Reoffered jobs
    /// are assigned, and scaled for as any. In memory only: a restart
    /// forgets it.
    owed: u32,
}

fn now_s() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |since| since.as_secs())
}

/// How many bytes of its scale set's digest a pool's key keeps.
const KEY_BYTES: usize = 5;

/// What the pool named `name` finds its sandboxes, templates and cache by:
/// its name and a digest of its scale set `set` on the scope whose page is
/// `page` ([`Github::page`]), the server and scope that number scale sets.
/// Pools of one name in different runner groups, scopes or servers are
/// different scale sets, and may share a compute team and a bucket. As
/// long as its name plus 11.
#[must_use]
pub fn key(name: &str, page: &str, set: u64) -> String {
    let digest = ring::digest::digest(&ring::digest::SHA256, format!("{page}\n{set}").as_bytes());
    digest.as_ref()[..KEY_BYTES]
        .iter()
        .fold(format!("{name}-"), |mut key, byte| {
            let _ = write!(key, "{byte:02x}");
            key
        })
}

/// Whether `name` is one this pool gives its runners: `<pool>-` and
/// [`NAME_DIGITS`] hex digits.
fn named_by(pool: &str, name: &str) -> bool {
    name.strip_prefix(pool)
        .and_then(|rest| rest.strip_prefix('-'))
        .is_some_and(|digits| {
            digits.len() == NAME_DIGITS
                && digits
                    .bytes()
                    .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
        })
}

impl Pool {
    #[must_use]
    pub fn new(
        github: Arc<Github>,
        compute: Compute,
        set: u64,
        settings: Settings,
        template: watch::Receiver<String>,
    ) -> Self {
        Self {
            key: key(&settings.name, github.page(), set),
            github,
            compute,
            set,
            room: Room::new(settings.max),
            settings,
            template,
            scaled_for_builder: false,
            runners: BTreeMap::new(),
            assigned: 0,
            owed: 0,
        }
    }

    /// The pool's places, for its warm template's builder to take one.
    #[must_use]
    pub fn room(&self) -> Room {
        self.room.clone()
    }

    /// Returns how many runners to start up to, and whether a builder
    /// holds a place. Each missing registration needs a new runner, even
    /// if a previous batch already filled the normal idle pool. Starts for
    /// ordinary demand also count. Reserve their places before starting.
    fn want(&self) -> (usize, bool) {
        let demand = self.assigned.saturating_add(self.owed);
        let fresh = self.runners.len().saturating_add(self.owed as usize);
        self.room.hold(self.runners.len(), demand, |places| {
            self.keep().max(fresh).min(places as usize)
        })
    }

    /// Recovery starts never increase the number of runners to retain.
    fn keep(&self) -> usize {
        self.assigned.saturating_add(self.settings.min_idle) as usize
    }

    /// Handles a message: jobs started and completed, then the scale.
    pub async fn handle(&mut self, message: &Message) {
        for started in message.of("JobStarted") {
            let Some((name, runner)) = started
                .runner_name
                .as_ref()
                .and_then(|name| self.runners.get_mut(name).map(|runner| (name, runner)))
            else {
                continue;
            };
            runner.busy = true;
            // The sandbox's end was set when it started, idle; a job it took
            // hours later must not be cut short by that.
            if let Err(error) = self
                .compute
                .set_timeout(&runner.sandbox, self.settings.timeout_s)
                .await
            {
                tracing::warn!(runner = %name, sandbox = %runner.sandbox, error = format!("{error:#}"), "a job started, but its sandbox's end could not be moved; it ends when it was due to");
            }
        }
        for completed in message.of("JobCompleted") {
            let result = completed.result.as_deref().unwrap_or("?");
            let job = completed.job_display_name.as_deref().unwrap_or("?");
            let runner = completed.runner_name.as_deref();
            if let Some(name) = runner.filter(|name| !name.is_empty()) {
                tracing::info!(runner = %name, result, job, "a job ended; its sandbox goes");
                self.end(name).await;
            } else {
                self.owed = self.owed.saturating_add(1).min(self.settings.max);
                tracing::info!(
                    result,
                    job,
                    owed = self.owed,
                    "GitHub took back a job no runner took in time; a fresh runner starts for it"
                );
            }
        }
        if let Some(statistics) = message.statistics {
            self.assigned = statistics.total_assigned_jobs;
        }
        self.scale().await;
    }

    /// Starts or removes runners until the pool has as many as it wants;
    /// the runners missing start at once, side by side. A builder taking a
    /// place or giving it back meanwhile is seen in [`Pool::hold`], which
    /// scales again.
    pub async fn scale(&mut self) {
        let (target, building) = self.want();
        self.scaled_for_builder = building;
        let mut keep = self.keep().min(target);
        let missing = target.saturating_sub(self.runners.len());
        if missing > 0 {
            let started = futures::future::join_all((0..missing).map(|_| self.start())).await;
            for result in started {
                match result {
                    Ok((name, runner)) => {
                        self.runners.insert(name, runner);
                        self.owed = self.owed.saturating_sub(1);
                        // A just-started runner has not connected yet. Only
                        // retire idle surplus that predated this scale.
                        keep += 1;
                    }
                    Err(error) => {
                        tracing::warn!(
                            error = format!("{error:#}"),
                            "starting a runner failed; the next scale tries again"
                        );
                    }
                }
            }
        }
        let settled = now_s().saturating_sub(SETTLE.as_secs());
        let idle: Vec<(String, u64)> = self
            .runners
            .iter()
            .filter(|(_, runner)| !runner.busy && runner.born <= settled)
            .map(|(name, runner)| (name.clone(), runner.id))
            .collect();
        for (name, id) in idle {
            if self.runners.len() <= keep {
                break;
            }
            match self.github.remove_runner(id).await {
                Ok(Removed::Removed | Removed::Gone) => {
                    tracing::info!(runner = %name, "an unneeded runner goes");
                    self.end(&name).await;
                }
                Ok(Removed::Busy) => {
                    if let Some(runner) = self.runners.get_mut(&name) {
                        runner.busy = true;
                    }
                }
                Err(error) => {
                    tracing::warn!(runner = %name, error = format!("{error:#}"), "removing a runner failed");
                }
            }
        }
        self.want();
    }

    /// Registers a runner and starts its sandbox.
    async fn start(&self) -> Result<(String, Runner)> {
        let mut suffix = [0u8; NAME_DIGITS / 2];
        getrandom::fill(&mut suffix)?;
        let name = suffix
            .iter()
            .fold(self.settings.name.clone() + "-", |mut name, byte| {
                let _ = write!(name, "{byte:02x}");
                name
            });
        let jit = self.github.jit_config(self.set, &name).await?;
        let born = now_s();
        let mut env = self.settings.env.clone();
        env.insert(JIT_ENV.into(), jit.encoded_jit_config);
        let new = NewSandbox {
            template: self.template.borrow().clone(),
            timeout_s: self.settings.timeout_s,
            metadata: BTreeMap::from([
                (POOL_KEY.into(), self.key.clone()),
                (NAME_KEY.into(), name.clone()),
                (ID_KEY.into(), jit.runner.id.to_string()),
                (BORN_KEY.into(), born.to_string()),
            ]),
            env,
        };
        let sandbox = match self.compute.create(&new).await {
            Ok(created) => created.id,
            Err(error) => {
                if let Err(removing) = self.github.remove_runner(jit.runner.id).await {
                    tracing::warn!(runner = %name, error = format!("{removing:#}"), "removing a runner whose sandbox failed");
                }
                return Err(error);
            }
        };
        tracing::info!(runner = %name, %sandbox, template = %new.template, "a runner starts");
        Ok((
            name,
            Runner {
                sandbox,
                id: jit.runner.id,
                born,
                busy: false,
            },
        ))
    }

    /// Ends runner `name`'s sandbox and forgets it.
    async fn end(&mut self, name: &str) {
        let Some(runner) = self.runners.get(name) else {
            return;
        };
        match self.compute.kill(&runner.sandbox).await {
            Ok(()) => {
                self.runners.remove(name);
            }
            Err(error) => {
                tracing::warn!(runner = %name, error = format!("{error:#}"), "killing a runner's sandbox failed; the next check tries again");
            }
        }
    }

    /// Reads back what runs, ends what is no longer needed, and scales.
    /// A runner whose removal fails is kept, and asked about again next
    /// time.
    pub async fn reconcile(&mut self) -> Result<()> {
        let listed = self.compute.list(&[(POOL_KEY, &self.key)]).await?;
        let mut seen = BTreeSet::new();
        for sandbox in &listed {
            let name = sandbox.metadata.get(NAME_KEY);
            let id = sandbox.metadata.get(ID_KEY).and_then(|id| id.parse().ok());
            let (Some(name), Some(id)) = (name, id) else {
                tracing::warn!(sandbox = %sandbox.id, "a pool sandbox names no runner; it goes");
                self.compute.kill(&sandbox.id).await?;
                continue;
            };
            seen.insert(sandbox.id.clone());
            match self.runners.get(name) {
                Some(known) if known.sandbox == sandbox.id => {}
                Some(_) => {
                    tracing::warn!(sandbox = %sandbox.id, runner = %name, "a second sandbox for one runner; it goes");
                    self.compute.kill(&sandbox.id).await?;
                }
                None => {
                    let born = sandbox
                        .metadata
                        .get(BORN_KEY)
                        .and_then(|born| born.parse().ok())
                        .unwrap_or(0);
                    tracing::info!(runner = %name, sandbox = %sandbox.id, "a running runner is taken on");
                    self.runners.insert(
                        name.clone(),
                        Runner {
                            sandbox: sandbox.id.clone(),
                            id,
                            born,
                            busy: false,
                        },
                    );
                }
            }
        }
        self.forget_orphans().await;
        let settled = now_s().saturating_sub(SETTLE.as_secs());
        let known: Vec<(String, Runner)> = self
            .runners
            .iter()
            .map(|(name, runner)| (name.clone(), runner.clone()))
            .collect();
        for (name, runner) in known {
            if runner.born > settled {
                continue;
            }
            if !seen.contains(&runner.sandbox) {
                tracing::info!(runner = %name, sandbox = %runner.sandbox, "a runner's sandbox is gone; so goes its registration");
                match self.github.remove_runner(runner.id).await {
                    Ok(Removed::Removed | Removed::Gone) => {
                        self.runners.remove(&name);
                    }
                    Ok(Removed::Busy) => {}
                    Err(error) => {
                        tracing::warn!(runner = %name, error = format!("{error:#}"), "removing a runner failed; the next check tries again");
                    }
                }
                continue;
            }
            if self.github.runner(&name).await?.is_none() {
                tracing::info!(runner = %name, "GitHub no longer has a runner; its sandbox goes");
                self.end(&name).await;
            }
        }
        // The last message can outlive its assignments, especially when a
        // new listener takes over. Don't keep retrying a stale count until
        // another job arrives. Starts owed for unclaimed jobs are separate.
        if self.assigned > 0 {
            match self.github.assigned_jobs(self.set).await {
                Ok(Some(assigned)) if assigned != self.assigned => {
                    tracing::info!(
                        previous = self.assigned,
                        assigned,
                        "refreshed the scale set's assignment count"
                    );
                    self.assigned = assigned;
                }
                Ok(_) => {}
                Err(error) => {
                    tracing::warn!(
                        error = format!("{error:#}"),
                        "keeping the last assignment count"
                    );
                }
            }
        }
        self.scale().await;
        Ok(())
    }

    /// Removes the pool's registrations that have no sandbox: left when
    /// the service stopped between registering a runner and starting its
    /// sandbox, or when removing one whose sandbox failed to start failed.
    /// Runs after the pool took on every sandbox it has, and before it
    /// starts any, so every registration of a runner it knows is its own.
    /// A registration named as the pool names its runners is its own only
    /// when the actions service says it is in the pool's scale set: a pool
    /// of the same name in another runner group of the scope has one of
    /// its own.
    async fn forget_orphans(&self) {
        let registered = match self.github.registered().await {
            Ok(registered) => registered,
            Err(error) => {
                tracing::warn!(
                    error = format!("{error:#}"),
                    "listing the scope's runners failed"
                );
                return;
            }
        };
        for orphan in registered.into_iter().filter(|runner| {
            !runner.busy
                && named_by(&self.settings.name, &runner.name)
                && !self.runners.contains_key(&runner.name)
        }) {
            match self.github.runner(&orphan.name).await {
                Ok(Some(found))
                    if found.id == orphan.id && found.runner_scale_set_id == Some(self.set) => {}
                Ok(_) => continue,
                Err(error) => {
                    tracing::warn!(runner = %orphan.name, error = format!("{error:#}"), "reading a registration's scale set failed; the next check tries again");
                    continue;
                }
            }
            tracing::info!(runner = %orphan.name, "a registration without a sandbox goes");
            if let Err(error) = self.github.remove_runner(orphan.id).await {
                tracing::warn!(runner = %orphan.name, error = format!("{error:#}"), "removing a registration failed; the next check tries again");
            }
        }
    }
}

/// Listens to the scale set and keeps the pool, until `stop` is cancelled.
/// A standby while another listener holds the session; `leading` says
/// whether this one holds it, for the work only one replica does.
pub async fn listen(
    mut pool: Pool,
    owner: &str,
    leading: &watch::Sender<bool>,
    stop: &CancellationToken,
) -> Result<()> {
    let set = pool.set;
    let github = Arc::clone(&pool.github);
    loop {
        let mut session = match github.open_session(set, owner).await {
            Ok(session) => session,
            Err(SessionError::Taken) => {
                tracing::info!("another listener holds the scale set; standing by");
                if wait_or_stop(stop, pool.settings.standby).await {
                    return Ok(());
                }
                continue;
            }
            Err(SessionError::Other(error)) => {
                tracing::warn!(
                    error = format!("{error:#}"),
                    "opening the message session failed"
                );
                if wait_or_stop(stop, Duration::from_secs(10)).await {
                    return Ok(());
                }
                continue;
            }
        };
        tracing::info!(session = %session.session_id, "listening");
        leading.send_replace(true);
        pool.assigned = session.statistics.unwrap_or_default().total_assigned_jobs;
        let stopped = pool.hold(&mut session, stop).await;
        pool.room.forget();
        leading.send_replace(false);
        if let Err(error) = github.close_session(set, &session).await {
            tracing::warn!(
                error = format!("{error:#}"),
                "closing the message session failed"
            );
        }
        if stopped {
            return Ok(());
        }
        if wait_or_stop(stop, Duration::from_secs(5)).await {
            return Ok(());
        }
    }
}

impl Pool {
    /// Polls the session and handles its messages until `stop` (then
    /// true) or until the session is lost (false). A builder taking a
    /// place or giving it back ends the poll: the pool scales at once,
    /// and polls again saying how many jobs it now takes.
    async fn hold(&mut self, session: &mut Session, stop: &CancellationToken) -> bool {
        let github = Arc::clone(&self.github);
        let room = self.room.clone();
        let mut reconciled: Option<Instant> = None;
        let mut last: Option<u64> = None;
        let mut failures = 0u32;
        loop {
            if reconciled.is_none_or(|at| at.elapsed() >= RECONCILE_EVERY) {
                if let Err(error) = self.reconcile().await {
                    tracing::warn!(error = format!("{error:#}"), "reconciling the pool failed");
                }
                reconciled = Some(Instant::now());
            }
            let building = self.scaled_for_builder;
            let capacity = self.settings.max.saturating_sub(u32::from(building));
            let polled = tokio::select! {
                polled = github.poll(session, last, capacity) => polled,
                () = room.moved(building) => {
                    self.scale().await;
                    continue;
                }
                () = stop.cancelled() => return true,
            };
            let message = match polled {
                Ok(Some(Polled::Nothing)) => {
                    failures = 0;
                    continue;
                }
                Ok(Some(Polled::Message(message))) => message,
                Ok(None) => match github.refresh_session(self.set, session).await {
                    Ok(fresh) => {
                        *session = fresh;
                        continue;
                    }
                    Err(error) => {
                        tracing::warn!(
                            error = format!("{error:#}"),
                            "refreshing the session failed"
                        );
                        return false;
                    }
                },
                Err(error) => {
                    failures += 1;
                    tracing::warn!(
                        error = format!("{error:#}"),
                        failures,
                        "polling for messages failed"
                    );
                    if failures >= FAILURES_ALLOWED {
                        return false;
                    }
                    if wait_or_stop(stop, self.settings.retry).await {
                        return true;
                    }
                    continue;
                }
            };
            if self.take(session, &message).await {
                failures = 0;
                last = Some(message.id);
                continue;
            }
            // The message stays: polled again from the same place, it is
            // offered again, as are its jobs.
            failures += 1;
            if failures >= FAILURES_ALLOWED {
                return false;
            }
            if wait_or_stop(stop, self.settings.retry).await {
                return true;
            }
        }
    }

    /// Acquires the jobs `message` offers, handles it, and deletes it: then
    /// true. False, and nothing done, when its jobs could not be acquired;
    /// the message is offered again.
    async fn take(&mut self, session: &mut Session, message: &Message) -> bool {
        let github = Arc::clone(&self.github);
        let offered = message.available();
        if !offered.is_empty() {
            match self.acquire(session, &offered).await {
                Ok(acquired) => {
                    tracing::info!(
                        offered = offered.len(),
                        acquired = acquired.len(),
                        "jobs acquired"
                    );
                }
                Err(error) => {
                    tracing::warn!(
                        error = format!("{error:#}"),
                        "acquiring jobs failed; the message is kept to be offered again"
                    );
                    return false;
                }
            }
        }
        self.handle(message).await;
        match github.delete_message(session, message.id).await {
            Ok(true) => {}
            Ok(false) => {
                if let Ok(fresh) = github.refresh_session(self.set, session).await {
                    *session = fresh;
                    let _ = github.delete_message(session, message.id).await;
                }
            }
            Err(error) => {
                tracing::warn!(error = format!("{error:#}"), "deleting a message failed");
            }
        }
        true
    }

    /// Acquires `offered`, refreshing the session once if its token
    /// expired.
    async fn acquire(&self, session: &mut Session, offered: &[i64]) -> Result<Vec<i64>> {
        if let Some(acquired) = self.github.acquire(self.set, session, offered).await? {
            return Ok(acquired);
        }
        *session = self
            .github
            .refresh_session(self.set, session)
            .await
            .context("refreshing the session to acquire jobs")?;
        self.github
            .acquire(self.set, session, offered)
            .await?
            .context("the session's fresh token was refused too")
    }
}

/// Waits `period`, or less if `stop` is notified: then true.
async fn wait_or_stop(stop: &CancellationToken, period: Duration) -> bool {
    tokio::select! {
        () = tokio::time::sleep(period) => false,
        () = stop.cancelled() => true,
    }
}
