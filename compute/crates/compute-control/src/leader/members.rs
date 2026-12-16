//! Reconcile only unregistered members that the group is doing nothing to.
use super::{GroupHost, HashMap, Member, Scaling, Started};
use futures::{StreamExt, stream::FuturesUnordered};
use std::{
    collections::{HashSet, VecDeque},
    time::Duration,
};
use tokio::{sync::watch, time::Instant};

/// A stopped member still live in the view is started only once it is
/// given up on. Failure on one VM does not prevent the others from starting.
pub(super) async fn reconcile(
    scaling: &Scaling,
    hosts: &HashMap<String, GroupHost>,
    members: &[Member],
    pool: Option<&Pool>,
) {
    let mut enrolling = Vec::new();
    for member in members {
        if !member.idle || member.leaving || hosts.contains_key(&member.name) {
            continue;
        }
        if !member.stopped {
            if pool.is_some() {
                enrolling.push(member.clone());
            }
            continue;
        }
        let name = &member.name;
        tracing::info!(%name, "starting a stopped host");
        match scaling.group.start(name).await {
            Ok(Started::Asked) => {}
            Ok(Started::Gone) => tracing::info!(%name, "a stopped host is gone"),
            Err(error) => tracing::warn!(%error, %name, "starting a stopped host failed"),
        }
    }
    if let Some(pool) = pool {
        pool.send_replace(enrolling);
    }
}

pub(super) type Pool = watch::Sender<Vec<Member>>;

#[derive(Default)]
struct Queue {
    pending: VecDeque<Member>,
    busy: HashSet<String>,
    retry: HashMap<String, (Instant, u32)>,
}

impl Queue {
    // Keep FIFO positions across refreshes. Only a fresh membership
    // observation may retry a completed attempt. No sleeping worker.
    fn refresh(&mut self, members: &[Member]) {
        let mut waiting = members
            .iter()
            .map(|m| m.name.as_str())
            .collect::<HashSet<_>>();
        self.retry.retain(|name, _| waiting.contains(name.as_str()));
        self.pending.retain(|m| waiting.remove(m.name.as_str()));
        let now = Instant::now();
        for member in members {
            let name = &member.name;
            if waiting.remove(name.as_str())
                && !self.busy.contains(name)
                && self.retry.get(name).is_none_or(|(due, _)| now >= *due)
            {
                self.pending.push_back(member.clone());
            }
        }
    }

    fn finish(&mut self, name: String, result: anyhow::Result<()>) {
        self.busy.remove(&name);
        let failures = if let Err(error) = result {
            tracing::warn!(host=%name,%error,"host enrollment will retry");
            self.retry.get(&name).map_or(1, |(_, n)| (n + 1).min(4))
        } else {
            0
        };
        let delay = Duration::from_secs(30 << failures.saturating_sub(1));
        self.retry.insert(name, (Instant::now() + delay, failures));
    }
}

/// Keep only the latest snapshot and at most `limit` provider futures.
/// Completing an attempt immediately frees its place for another member.
pub(super) async fn drive<F: Future<Output = anyhow::Result<()>>, L: Future<Output = bool>>(
    mut latest: watch::Receiver<Vec<Member>>,
    limit: usize,
    leads: impl Fn() -> L,
    issue: impl Fn(Member) -> F,
) {
    let mut queue = Queue::default();
    let mut running = FuturesUnordered::new();
    let mut heartbeat = tokio::time::interval(super::EVERY);
    heartbeat.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    // Bound launch pressure even when a provider rejects every call immediately.
    let mut starts = VecDeque::<Instant>::new();
    loop {
        let next = starts.front().copied().unwrap_or_else(Instant::now);
        tokio::select! {
            biased;
            _ = heartbeat.tick(), if !running.is_empty() => {
                if !leads().await { return; }
                heartbeat.reset();
            },
            changed = latest.changed() => {
                if changed.is_err() { return; }
                queue.refresh(&latest.borrow_and_update());
            },
            Some((name, result)) = running.next(), if !running.is_empty() => queue.finish(name, result),
            () = tokio::time::sleep_until(next), if starts.len() == limit && running.len() < limit && !queue.pending.is_empty() => {},
        }
        let now = Instant::now();
        while starts.front().is_some_and(|at| *at <= now) {
            starts.pop_front();
        }
        // Never start a new wave on the strength of the last scan or
        // heartbeat. A blocked cloud scan must not hide a lost DB lock.
        if running.len() < limit
            && starts.len() < limit
            && !queue.pending.is_empty()
            && !leads().await
        {
            return;
        }
        let now = Instant::now();
        while running.len() < limit && starts.len() < limit {
            let Some(vm) = queue.pending.pop_front() else {
                break;
            };
            let name = vm.name.clone();
            starts.push_back(now + Duration::from_secs(1));
            queue.busy.insert(name.clone());
            let attempt = issue(vm);
            running.push(async move { (name, attempt.await) });
        }
    }
}

#[cfg(test)]
mod tests;
