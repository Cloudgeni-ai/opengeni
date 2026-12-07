//! What found no room of late, which the leader sizing a host group grows
//! it for ([`compute_fleet::Unmet`]), and until when the leader says room
//! is coming, which creates that find none wait for.
//!
//! Each replica notes what found no room on it, so the leader, whichever
//! replica it is, sees what every replica refused or makes wait: a create
//! refused for want of room, and a wake, connect or adopt waiting for it.
//! A sandbox is noted under its id, so one noted again, on any replica,
//! counts once. It counts while it is not placed: a create while it has
//! no row (one under way, or placed, has one), a wake while its row has
//! no owner or keeps the owner epoch it had (placing it anywhere raises
//! it). So a sandbox placed stops counting at once, on every replica,
//! without a write; what is noted is forgotten once it was not noted
//! again for the leader's window.

use compute_fleet::OwnerEpoch;
use compute_protocol::host::Id;

/// A sandbox that found no room ([`super::Store::want`]).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Want {
    pub id: Id,
    /// Its row's owner epoch when it found no room: `None` for a create,
    /// whose row is not written yet or was deleted again.
    pub epoch: Option<OwnerEpoch>,
    /// What it asks of a host: guaranteed memory in MiB and processor time
    /// in millicores.
    pub memory_mib: u64,
    pub cpu_millis: u64,
    /// When, in milliseconds since 1970, by the noting replica's clock.
    pub at_ms: u64,
}
