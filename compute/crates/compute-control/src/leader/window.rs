//! Only the spare timer changes. The current policy and Shrinker still
//! decide whether a drain is possible. One checkpoint per leadership lock.
use super::{GroupLook, ScaleDecision, ScalePolicy, Scaling, Sizing, Store};
use serde::{Deserialize, Serialize};
use std::time::Duration;
use tokio::sync::Mutex;

const MAX_RUNS: usize = 32;

impl<S: Store> Sizing<S> {
    pub(super) async fn window_ready(
        &mut self,
        lease: &Mutex<S::Lead>,
        look: &GroupLook<'_>,
        scaling: &Scaling,
        policy: &ScalePolicy,
        target: u32,
        requested: u32,
    ) -> bool {
        let Some(rules) = scaling.shrinking.filter(|r| r.windowed) else {
            return false;
        };
        if matches!(look.decision, ScaleDecision::Grow { .. }) {
            return false;
        }
        let key = key(
            look,
            policy,
            scaling.every,
            rules.after,
            target,
            requested,
            self.shrinker.outgoing().is_some(),
        );
        let sample = key.map(|key| Sample {
            key,
            now: look.now_ms,
            after: rules.after,
            every: scaling.every,
            spare: look.decision == ScaleDecision::Shrink,
        });
        checkpoint(
            self.service.store().as_ref(),
            lease,
            &mut self.window,
            sample,
        )
        .await
    }

    pub(super) async fn reset_window(&mut self, lease: &Mutex<S::Lead>) {
        checkpoint(self.service.store().as_ref(), lease, &mut self.window, None).await;
    }
}

#[derive(Default, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Window {
    key: String,
    start: u64,
    last: u64,
    // Closed time spans with positive observations at both ends.
    runs: Vec<(u64, u64)>,
}

pub(super) struct Sample {
    pub key: String,
    pub now: u64,
    pub after: Duration,
    pub every: Duration,
    pub spare: bool,
}

// Cloud lists can change order. Keep only a digest, never host history.
pub(super) fn key(
    look: &GroupLook<'_>,
    policy: &ScalePolicy,
    every: Duration,
    after: Duration,
    target: u32,
    requested: u32,
    outgoing: bool,
) -> Option<String> {
    if outgoing
        || requested != 0
        || look.coming != 0
        || target <= look.min_hosts
        || look.members.len() != target as usize
    {
        return None;
    }
    let mut ids = Vec::with_capacity(look.members.len());
    for member in look.members {
        let host = look.hosts.get(&member.name)?;
        if member.leaving || member.stopped || !member.idle || host.draining || !host.keeps_memory {
            return None;
        }
        ids.push((&member.name, &member.id));
    }
    ids.sort_unstable();
    if ids.windows(2).any(|pair| pair[0].0 == pair[1].0) {
        return None;
    }
    Some(
        blake3::hash(format!("v1:{policy:?}:{every:?}:{after:?}:{ids:?}").as_bytes())
            .to_hex()
            .to_string(),
    )
}

#[cfg(test)]
mod tests;

impl Window {
    fn observe(&mut self, sample: Sample) -> bool {
        let Sample {
            key,
            now,
            after,
            every,
            spare,
        } = sample;
        let width = u64::try_from(after.as_millis()).unwrap_or(u64::MAX);
        let cadence = u64::try_from(every.as_millis()).unwrap_or(u64::MAX);
        let gap = now.saturating_sub(self.last);
        let valid = self.key == key
            && self.start <= self.last
            && self.last < now
            && gap <= cadence.saturating_mul(2)
            && self.runs.len() <= MAX_RUNS
            && self
                .runs
                .iter()
                .all(|&(a, b)| self.start <= a && a <= b && b <= self.last)
            && self.runs.windows(2).all(|pair| pair[0].1 < pair[1].0);
        if !valid {
            *self = Self {
                key,
                start: now,
                last: now,
                runs: Vec::new(),
            };
        }
        let cutoff = now.saturating_sub(width);
        if spare {
            if let Some((_, end)) = self
                .runs
                .last_mut()
                .filter(|(_, end)| *end == self.last && gap <= cadence.saturating_add(cadence / 2))
            {
                *end = now;
            } else {
                if self.runs.len() == MAX_RUNS {
                    self.runs.remove(0);
                }
                self.runs.push((now, now));
            }
        }
        // Extend before pruning: one polling interval can exceed the window.
        self.runs.retain(|&(_, end)| end >= cutoff);
        self.last = now;
        let covered: u64 = self.runs.iter().map(|&(a, b)| b - a.max(cutoff)).sum();
        spare
            && width > 0
            && now - self.start >= width
            && covered >= width - width / 10
            && self
                .runs
                .last()
                .is_some_and(|&(a, _)| now - a >= width.div_ceil(10))
    }
}

pub(super) async fn checkpoint<S: Store>(
    store: &S,
    lease: &Mutex<S::Lead>,
    state: &mut Option<Window>,
    sample: Option<Sample>,
) -> bool {
    let update = async {
        let mut lead = lease.lock().await;
        if state.is_none()
            && let Some(first) = &sample
        {
            *state = store
                .take_window(&mut lead)
                .await?
                .and_then(|saved| serde_json::from_str::<Window>(&saved).ok())
                // A failed look may never have reached storage. Only take
                // over before the previous leader's next observation was due.
                .filter(|old| {
                    Duration::from_millis(first.now.saturating_sub(old.last)) < first.every
                });
        }
        let window = state.get_or_insert_with(Window::default);
        let ready = if let Some(sample) = sample {
            window.observe(sample)
        } else {
            *window = Window::default();
            false
        };
        // Consume before starting a drain, including across a crash.
        if ready {
            *window = Window::default();
        }
        let saved = serde_json::to_string(window)?;
        store.save_window(&mut lead, &saved).await?;
        anyhow::Ok(ready)
    };
    match tokio::time::timeout(Duration::from_millis(500), update).await {
        Ok(Ok(ready)) => ready,
        error => {
            tracing::warn!(
                ?error,
                "shrink history unavailable; restarting spare window"
            );
            *state = Some(Window::default());
            false
        }
    }
}
