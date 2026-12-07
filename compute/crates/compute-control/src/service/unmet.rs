//! Noting what finds no room, for the leader to grow its host group for
//! ([`crate::store::Want`]), and asking whether room is coming, for a
//! create to wait for it.
//!
//! A sandbox waiting for room is noted again while it waits, but no more
//! often than a third of [`Settings::unmet_within`](super::Settings), so
//! it keeps counting while a burst asks one write of the store per
//! sandbox every few seconds at most. Whether room is coming is read from
//! the store at most once a second.

use std::collections::HashMap;
use std::sync::{Mutex, PoisonError};
use std::time::{Duration, Instant};

use compute_fleet::{Demand, OwnerEpoch};
use compute_protocol::host::Id;

use super::{Service, now_ms};
use crate::store::{Store, Want};

/// How many sandboxes [`Noted`] remembers noting before it forgets those
/// noted long enough ago to note again.
const NOTED_KEPT: usize = 4096;
/// How long a replica trusts what it read of whether room is coming.
const ROOM_READ_EVERY: Duration = Duration::from_secs(1);

/// What one replica noted of late, and what it last read of room coming.
#[derive(Debug, Default)]
pub(super) struct Noted {
    /// When each sandbox was last noted, under which owner epoch.
    wants: Mutex<HashMap<Id, (Option<OwnerEpoch>, Instant)>>,
    /// Until when room is coming, as read when.
    room: Mutex<Option<(Instant, Option<u64>)>>,
}

impl<S: Store> Service<S> {
    /// Notes that sandbox `id`, under owner epoch `epoch` (`None` for a
    /// create), found no room for `demand`, unless it was noted so of
    /// late. A store that fails only costs the leader the note.
    pub(super) async fn no_room(&self, id: Id, epoch: Option<OwnerEpoch>, demand: &Demand) {
        let again_after = self.settings.unmet_within / 3;
        if self.settings.unmet_within.is_zero() {
            return;
        }
        let now = Instant::now();
        {
            let mut wants = self
                .unmet
                .wants
                .lock()
                .unwrap_or_else(PoisonError::into_inner);
            let recent = |(noted, at): &(Option<OwnerEpoch>, Instant)| {
                *noted == epoch && now.duration_since(*at) < again_after
            };
            if wants.get(&id).is_some_and(recent) {
                return;
            }
            if wants.len() >= NOTED_KEPT {
                wants.retain(|_, (_, at)| now.duration_since(*at) < again_after);
                if wants.len() >= NOTED_KEPT {
                    wants.clear();
                }
            }
            wants.insert(id, (epoch, now));
        }
        let want = Want {
            id,
            epoch,
            memory_mib: demand.memory_mib,
            cpu_millis: demand.cpu_millis,
            at_ms: now_ms(),
        };
        if let Err(error) = self.store.want(&want).await {
            tracing::warn!(%error, sandbox = %id, "noting a sandbox that found no room");
        }
    }

    /// Whether the leader says room is coming now: its host group is
    /// growing, or may grow. False when it never said, or the store
    /// cannot tell.
    pub(super) async fn room_coming(&self) -> bool {
        let read = *self
            .unmet
            .room
            .lock()
            .unwrap_or_else(PoisonError::into_inner);
        let until = match read {
            Some((at, until)) if at.elapsed() < ROOM_READ_EVERY => until,
            _ => {
                let until = self.store.room_coming().await.unwrap_or_else(|error| {
                    tracing::warn!(%error, "reading whether room is coming");
                    None
                });
                *self
                    .unmet
                    .room
                    .lock()
                    .unwrap_or_else(PoisonError::into_inner) = Some((Instant::now(), until));
                until
            }
        };
        until.is_some_and(|until| now_ms() < until)
    }
}
