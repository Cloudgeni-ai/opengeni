//! The capacity view and placement.
//!
//! Hosts push their capacity with their lease renewals; each service
//! replica keeps this view of it in memory and places new and adopted
//! sandboxes from it alone, so placement costs no round trip. The view is
//! a little stale by design: a host that cannot fit what it is sent
//! refuses it, and the sandbox goes to the next candidate.
//!
//! What a replica sent a host since its last report is counted against it
//! until the next one, so a burst spreads over the hosts. That count only
//! steers, and so does the report under it: removes are not taken off the
//! count, and a report is up to a second or so old, so it can still book
//! a sandbox that is gone. Placement never refuses on either. When no
//! host fits by them, a live host whose memory could hold the sandbox at
//! all is asked anyway, and the host's answer decides: a host takes a
//! create or adopt only while it has room to run the sandbox now, and
//! books that room until the sandbox first runs, so a host that cannot
//! run it refuses it before making anything, and it goes to the next
//! host. Only when every such host has refused is there no capacity.
//!
//! A host's memory fits a sandbox when what is free and what it would free
//! at once by ending idle VM processes whose state is saved cover it: the
//! host's own admission counts both (ADR 4), so an idle sandbox takes no
//! room from placement once it is saved, and stays in memory, waking
//! fastest, until a wake needs that room.
//!
//! Placement draws two random hosts that fit, from different zones when it
//! can, and takes the better: one with a ready clone of the shape first,
//! then the one with the larger share of its room still free, then the one
//! with more free memory, then the one with more it could free. A host's
//! share free is the smallest of three: the shares of its memory and of
//! its processor time it can still promise, which is what an awake sandbox
//! is guaranteed, and the share of its processors that the VMs of its
//! awake sandboxes do not have. That last one is less than nothing on a
//! host whose processors its awake VMs share, and it only steers: a VM
//! guaranteed a little processor time may still keep all its processors
//! busy, as a build does, so two such VMs on a host with fewer processors
//! than they have between them slow each other down while a host with
//! processors to spare sits idle, though both hosts can promise them what
//! they are guaranteed. Comparing shares rather than amounts fills hosts of
//! different sizes evenly; by amount, every sandbox would go to the
//! largest host until it had no more free than the next, however busy
//! its processors, while a smaller host sat idle. Drawing two keeps load
//! even without herding every request onto the single emptiest host, and
//! costs the same at five thousand hosts as at five. A sandbox that asks
//! to reach private destinations hosts offer goes only to a host that
//! offers all of them; where few hosts do, the draws miss and placement
//! walks the pool for one.

use std::collections::{BTreeMap, HashSet};

use crate::ids::{ClassId, HostId, Offers, ShapeKey, ZoneId};
use crate::rng::Rng;

/// What placement needs to know about a host that does not change while it
/// is registered.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub struct HostInfo {
    /// Its failure domain.
    pub zone: ZoneId,
    /// Which hosts its saved memory images restore on.
    pub class: ClassId,
    /// Whether it backs guest memory with huge pages, and so reserves a
    /// sandbox's whole memory rather than what it requests.
    pub huge_pages: bool,
    /// The private destinations it opens to sandboxes that ask for them.
    pub offers: Offers,
}

/// Whether placement may use a host.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum HostState {
    /// Takes new and adopted sandboxes.
    Live,
    /// Keeps what it has but takes nothing new, ahead of removal.
    Draining,
    /// Gave up on: its lease ran out.
    Lost,
}

/// What a host can still take, as it last reported.
#[derive(Clone, Debug, PartialEq, Eq, Default)]
pub struct Capacity {
    /// Memory in MiB it has for sandboxes in all.
    pub memory_mib: u64,
    /// Memory in MiB it can still promise to sandboxes that wake, beyond
    /// what it keeps spare.
    pub free_memory_mib: u64,
    /// Memory in MiB it frees at once for a wake that needs it, by ending
    /// idle VM processes whose state is saved.
    pub reclaimable_memory_mib: u64,
    /// Processor time in millicores it guarantees sandboxes at once now.
    pub cpu_millis: u64,
    /// Processor time in millicores it can still promise to sandboxes
    /// that wake.
    pub free_cpu_millis: u64,
    /// Processors the VMs of its sandboxes awake or waking have in all,
    /// which may be more than it has: placement steers by it but never
    /// refuses on it.
    pub vcpus_awake: u64,
    /// Disk in MiB it can still promise, what it frees by disk relief
    /// among it.
    pub free_disk_mib: u64,
    /// Disk in MiB it could promise besides by ending running checkpoints,
    /// which then start over: used only when no host fits without.
    pub checkpoint_disk_mib: u64,
    /// Ready clones it holds, by shape.
    pub ready: Vec<(ShapeKey, u32)>,
    /// Sandboxes it holds at any level.
    pub sandboxes: u32,
}

/// What a sandbox to place needs.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub struct Demand {
    /// Memory in MiB it is guaranteed while awake.
    pub memory_mib: u64,
    /// All its guest memory in MiB, which a host on huge pages reserves.
    pub memory_max_mib: u64,
    /// Processor time in millicores it is guaranteed while awake.
    pub cpu_millis: u64,
    /// Processors its VM has, which it may keep busy while awake.
    pub vcpus: u64,
    /// Disk in MiB it needs.
    pub disk_mib: u64,
    /// The offers its host must make: the private destinations it reaches.
    pub reach: Offers,
    /// The hosts it would rather go to.
    pub prefer: Prefer,
}

/// The hosts a sandbox to place would rather go to: one kind of preference
/// at a time, so a ready clone never outweighs the class a memory image
/// needs.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum Prefer {
    /// Any host that fits.
    Any,
    /// For a create: one with a ready clone of this shape.
    ReadyClone(ShapeKey),
    /// For an adopt of a saved memory image: one of the class it restores
    /// on. Anywhere else the sandbox boots afresh from its files and loses
    /// its programs.
    Class(ClassId),
}

/// A guest reservation or the usable budget on one physical host. The
/// scheduler books the CPU guarantee, not the optional burst up to vCPUs.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct Resources {
    pub memory_mib: u64,
    pub cpu_millis: u64,
    pub disk_mib: u64,
}

impl Resources {
    #[must_use]
    pub fn fits(self, need: Self) -> bool {
        self.memory_mib >= need.memory_mib
            && self.cpu_millis >= need.cpu_millis
            && self.disk_mib >= need.disk_mib
    }
}

impl Demand {
    fn shape(&self) -> Option<ShapeKey> {
        match self.prefer {
            Prefer::ReadyClone(shape) => Some(shape),
            Prefer::Any | Prefer::Class(_) => None,
        }
    }

    fn class(&self) -> Option<ClassId> {
        match self.prefer {
            Prefer::Class(class) => Some(class),
            Prefer::Any | Prefer::ReadyClone(_) => None,
        }
    }

    #[must_use]
    pub fn resources_on(&self, huge_pages: bool) -> Resources {
        Resources {
            memory_mib: self.memory_on(huge_pages),
            cpu_millis: self.cpu_millis,
            disk_mib: self.disk_mib,
        }
    }

    /// What this guest reserves on a host of this memory profile. Use
    /// the same rule for a future machine as for actual placement.
    #[must_use]
    pub fn memory_on(&self, huge_pages: bool) -> u64 {
        if huge_pages {
            self.memory_max_mib
        } else {
            self.memory_mib
        }
    }
}

/// Where a sandbox goes.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub struct Placement {
    /// The host.
    pub host: HostId,
    /// Whether the host had a ready clone of the shape.
    pub ready: bool,
    /// Whether the host is of the class the demand asked for, if any.
    pub same_class: bool,
}

#[derive(Clone, Debug)]
struct Slot {
    id: HostId,
    info: HostInfo,
    state: HostState,
    /// As the host last reported it, less what was sent to it since.
    capacity: Capacity,
}

/// A set of slot numbers with constant-time insert, remove and random
/// choice.
#[derive(Clone, Debug, Default)]
struct Pool {
    items: Vec<u32>,
    positions: BTreeMap<u32, usize>,
}

impl Pool {
    fn insert(&mut self, slot: u32) {
        if let std::collections::btree_map::Entry::Vacant(entry) = self.positions.entry(slot) {
            entry.insert(self.items.len());
            self.items.push(slot);
        }
    }

    fn remove(&mut self, slot: u32) {
        if let Some(position) = self.positions.remove(&slot) {
            self.items.swap_remove(position);
            if let Some(&moved) = self.items.get(position) {
                self.positions.insert(moved, position);
            }
        }
    }

    fn len(&self) -> usize {
        self.items.len()
    }
}

/// How many random draws placement makes from a pool before it walks the
/// whole pool for hosts that fit.
const DRAWS: usize = 12;

/// What of a host's room counts for a sandbox to place.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Room {
    /// What it can promise now, losing nothing.
    Free,
    /// That, and the disk running checkpoints would give up for it.
    WithCheckpoints,
    /// All its memory, whatever is on it now.
    Ever,
}

/// The fleet as one replica sees it.
#[derive(Clone, Debug, Default)]
pub struct Fleet {
    slots: Vec<Option<Slot>>,
    by_id: BTreeMap<HostId, u32>,
    vacant: Vec<u32>,
    live: Pool,
    by_class: BTreeMap<ClassId, Pool>,
    ready: BTreeMap<ShapeKey, Pool>,
}

impl Fleet {
    /// An empty view.
    #[must_use]
    pub fn new() -> Self {
        Self::default()
    }

    /// Hosts in the view, in any state.
    #[must_use]
    pub fn len(&self) -> usize {
        self.by_id.len()
    }

    /// Whether the view has no hosts.
    #[must_use]
    pub fn is_empty(&self) -> bool {
        self.by_id.is_empty()
    }

    /// Adds a host or replaces what the view holds about it.
    ///
    /// # Panics
    ///
    /// If the view would hold four billion hosts.
    pub fn upsert(&mut self, id: HostId, info: HostInfo, state: HostState, capacity: Capacity) {
        if let Some(&slot) = self.by_id.get(&id) {
            self.unindex(slot);
            self.slots[slot as usize] = Some(Slot {
                id,
                info,
                state,
                capacity,
            });
            self.index(slot);
            return;
        }
        let slot = self.vacant.pop().unwrap_or_else(|| {
            self.slots.push(None);
            u32::try_from(self.slots.len() - 1).expect("fewer than four billion hosts")
        });
        self.slots[slot as usize] = Some(Slot {
            id,
            info,
            state,
            capacity,
        });
        self.by_id.insert(id, slot);
        self.index(slot);
    }

    /// Replaces a host's capacity; does nothing for a host not in the view.
    pub fn update(&mut self, id: HostId, capacity: Capacity) {
        if let Some(&slot) = self.by_id.get(&id) {
            self.unindex(slot);
            if let Some(entry) = self.slots[slot as usize].as_mut() {
                entry.capacity = capacity;
            }
            self.index(slot);
        }
    }

    /// Changes a host's state; does nothing for a host not in the view.
    pub fn set_state(&mut self, id: HostId, state: HostState) {
        if let Some(&slot) = self.by_id.get(&id) {
            self.unindex(slot);
            if let Some(entry) = self.slots[slot as usize].as_mut() {
                entry.state = state;
            }
            self.index(slot);
        }
    }

    /// Forgets a host.
    pub fn remove(&mut self, id: HostId) {
        if let Some(slot) = self.by_id.remove(&id) {
            self.unindex(slot);
            self.slots[slot as usize] = None;
            self.vacant.push(slot);
        }
    }

    /// A host's state and capacity less what was sent to it since it last
    /// reported, if it is in the view.
    #[must_use]
    pub fn get(&self, id: HostId) -> Option<(HostInfo, HostState, &Capacity)> {
        let slot = self.by_id.get(&id)?;
        self.slots[*slot as usize]
            .as_ref()
            .map(|entry| (entry.info, entry.state, &entry.capacity))
    }

    /// Every host in the view, in no particular order.
    pub fn hosts(&self) -> impl Iterator<Item = (HostId, HostInfo, HostState, &Capacity)> {
        self.slots
            .iter()
            .flatten()
            .map(|entry| (entry.id, entry.info, entry.state, &entry.capacity))
    }

    /// Counts what was just sent to `id` against its capacity until it next
    /// reports, so requests placed before then spread to other hosts.
    pub fn reserve(&mut self, placement: Placement, demand: &Demand) {
        let Some(&slot) = self.by_id.get(&placement.host) else {
            return;
        };
        self.unindex(slot);
        if let Some(entry) = self.slots[slot as usize].as_mut() {
            let capacity = &mut entry.capacity;
            let memory = demand.memory_on(entry.info.huge_pages);
            let from_free = memory.min(capacity.free_memory_mib);
            capacity.free_memory_mib -= from_free;
            capacity.reclaimable_memory_mib = capacity
                .reclaimable_memory_mib
                .saturating_sub(memory - from_free);
            capacity.free_cpu_millis = capacity.free_cpu_millis.saturating_sub(demand.cpu_millis);
            capacity.vcpus_awake = capacity.vcpus_awake.saturating_add(demand.vcpus);
            let from_free = demand.disk_mib.min(capacity.free_disk_mib);
            capacity.free_disk_mib -= from_free;
            capacity.checkpoint_disk_mib = capacity
                .checkpoint_disk_mib
                .saturating_sub(demand.disk_mib - from_free);
            capacity.sandboxes = capacity.sandboxes.saturating_add(1);
            if placement.ready
                && let Some(shape) = demand.shape()
                && let Some((_, count)) = capacity.ready.iter_mut().find(|(key, _)| *key == shape)
            {
                *count = count.saturating_sub(1);
            }
        }
        self.index(slot);
    }

    /// Chooses a live host for `demand`, other than those in `exclude`
    /// (hosts that already refused it): one that fits by the view if any
    /// does, or else the one that ends the least of its checkpoints for it,
    /// or else one whose memory could hold it at all. `None` when no such
    /// host is left.
    pub fn place(
        &self,
        demand: &Demand,
        exclude: &HashSet<HostId>,
        rng: &mut Rng,
    ) -> Option<Placement> {
        self.place_now(demand, exclude, rng).or_else(|| {
            let class = demand.class().and_then(|class| self.by_class.get(&class));
            let pools = || [class, Some(&self.live)].into_iter().flatten();
            let fits = |slot, room| self.fits(slot, demand, exclude, room);
            let chosen = pools()
                .find_map(|pool| {
                    let fits = |slot| fits(slot, Room::WithCheckpoints);
                    self.ends_least(pool, &fits, demand, rng)
                })
                .or_else(|| {
                    pools().find_map(|pool| {
                        let fits = |slot| fits(slot, Room::Ever);
                        self.best_of_two(pool, &fits, demand, rng)
                    })
                })?;
            self.placement(chosen, demand)
        })
    }

    /// As [`Self::place`], but only a host that fits by the view and ends
    /// no checkpoint for it.
    pub fn place_now(
        &self,
        demand: &Demand,
        exclude: &HashSet<HostId>,
        rng: &mut Rng,
    ) -> Option<Placement> {
        let fits = |slot| self.fits(slot, demand, exclude, Room::Free);
        let class = demand.class().and_then(|class| self.by_class.get(&class));
        let chosen = [
            demand.shape().and_then(|shape| self.ready.get(&shape)),
            class,
            Some(&self.live),
        ]
        .into_iter()
        .flatten()
        .find_map(|pool| self.best_of_two(pool, &fits, demand, rng))?;
        self.placement(chosen, demand)
    }

    /// The placement of `demand` on the host in slot `chosen`.
    fn placement(&self, chosen: u32, demand: &Demand) -> Option<Placement> {
        let entry = self.slots[chosen as usize].as_ref()?;
        Some(Placement {
            host: entry.id,
            ready: has_ready(entry, demand),
            same_class: demand
                .class()
                .is_some_and(|class| class == entry.info.class),
        })
    }

    /// Whether a live host other than those in `exclude` fits `demand` by
    /// the view now, as [`Self::place`] prefers: one it could take at once,
    /// if need be by ending checkpoints, not one that might make room for
    /// it later.
    #[must_use]
    pub fn fits_now(&self, demand: &Demand, exclude: &HashSet<HostId>) -> bool {
        self.live
            .items
            .iter()
            .any(|&slot| self.fits(slot, demand, exclude, Room::WithCheckpoints))
    }

    /// Whether host `id` is live and fits `demand` by the view now, as
    /// [`Self::fits_now`] counts it.
    #[must_use]
    pub fn host_fits_now(&self, id: HostId, demand: &Demand) -> bool {
        self.by_id
            .get(&id)
            .is_some_and(|&slot| self.fits(slot, demand, &HashSet::new(), Room::WithCheckpoints))
    }

    /// Whether the host in `slot` is live, outside `exclude`, offers all
    /// `demand` reaches and has `room` for it by the view.
    fn fits(&self, slot: u32, demand: &Demand, exclude: &HashSet<HostId>, room: Room) -> bool {
        self.slots[slot as usize].as_ref().is_some_and(|entry| {
            let capacity = &entry.capacity;
            let need = demand.resources_on(entry.info.huge_pages);
            let free = Resources {
                memory_mib: capacity
                    .free_memory_mib
                    .saturating_add(capacity.reclaimable_memory_mib),
                cpu_millis: capacity.free_cpu_millis,
                disk_mib: match room {
                    Room::Free => capacity.free_disk_mib,
                    _ => capacity
                        .free_disk_mib
                        .saturating_add(capacity.checkpoint_disk_mib),
                },
            };
            entry.state == HostState::Live
                && !exclude.contains(&entry.id)
                && entry.info.offers.cover(demand.reach)
                && capacity.memory_mib >= need.memory_mib
                && (room == Room::Ever || free.fits(need))
        })
    }

    /// The better of two hosts from `pool` that fit, from different zones
    /// when it finds such; `None` when none fits.
    fn best_of_two(
        &self,
        pool: &Pool,
        fits: &impl Fn(u32) -> bool,
        demand: &Demand,
        rng: &mut Rng,
    ) -> Option<u32> {
        if pool.len() == 0 {
            return None;
        }
        let zone = |slot: u32| {
            self.slots[slot as usize]
                .as_ref()
                .map(|entry| entry.info.zone)
        };
        let mut first = None;
        let mut second = None;
        for _ in 0..DRAWS {
            let slot = pool.items[rng.index(pool.len())];
            if !fits(slot) {
                continue;
            }
            match first {
                None => first = Some(slot),
                Some(chosen) if chosen == slot => {}
                Some(chosen) => {
                    if zone(chosen) != zone(slot) {
                        second = Some(slot);
                        break;
                    }
                    // Same zone: keep it unless one from another turns up.
                    second.get_or_insert(slot);
                }
            }
        }
        if first.is_none() {
            // Few hosts fit: walk the pool from a random place for any.
            let start = rng.index(pool.len());
            let mut found = (0..pool.len())
                .map(|step| pool.items[(start + step) % pool.len()])
                .filter(|&slot| fits(slot));
            first = found.next();
            second = found.next();
        }
        let first = first?;
        Some(match second {
            Some(second) if self.better(second, first, demand) => second,
            _ => first,
        })
    }

    /// The host from `pool` that fits and lacks the least disk without its
    /// checkpoints, the better one of two that lack as much. Walks the pool,
    /// from a random place so that equal hosts take turns.
    fn ends_least(
        &self,
        pool: &Pool,
        fits: &impl Fn(u32) -> bool,
        demand: &Demand,
        rng: &mut Rng,
    ) -> Option<u32> {
        if pool.len() == 0 {
            return None;
        }
        let lacks = |slot: u32| {
            self.slots[slot as usize]
                .as_ref()
                .map_or(u64::MAX, |entry| {
                    demand.disk_mib.saturating_sub(entry.capacity.free_disk_mib)
                })
        };
        let start = rng.index(pool.len());
        (0..pool.len())
            .map(|step| pool.items[(start + step) % pool.len()])
            .filter(|&slot| fits(slot))
            .reduce(|best, slot| {
                let less = lacks(slot).cmp(&lacks(best));
                if less.is_lt() || (less.is_eq() && self.better(slot, best, demand)) {
                    slot
                } else {
                    best
                }
            })
    }

    /// Whether host `a` suits `demand` better than host `b`.
    fn better(&self, a: u32, b: u32, demand: &Demand) -> bool {
        let key = |slot: u32| {
            self.slots[slot as usize].as_ref().map(|entry| {
                (
                    has_ready(entry, demand),
                    share_free(&entry.capacity),
                    entry.capacity.free_memory_mib,
                    entry.capacity.reclaimable_memory_mib,
                )
            })
        };
        key(a) > key(b)
    }

    /// The live host matching `filter` with the fewest sandboxes, to drain
    /// first when a group shrinks.
    pub fn emptiest(&self, filter: impl Fn(&HostInfo) -> bool) -> Option<HostId> {
        self.slots
            .iter()
            .flatten()
            .filter(|entry| entry.state == HostState::Live && filter(&entry.info))
            .min_by_key(|entry| (entry.capacity.sandboxes, entry.id))
            .map(|entry| entry.id)
    }

    fn index(&mut self, slot: u32) {
        let Some(entry) = self.slots[slot as usize].as_ref() else {
            return;
        };
        if entry.state != HostState::Live {
            return;
        }
        self.live.insert(slot);
        self.by_class
            .entry(entry.info.class)
            .or_default()
            .insert(slot);
        for (shape, count) in &entry.capacity.ready {
            if *count > 0 {
                self.ready.entry(*shape).or_default().insert(slot);
            }
        }
    }

    fn unindex(&mut self, slot: u32) {
        let Some(entry) = self.slots[slot as usize].as_ref() else {
            return;
        };
        self.live.remove(slot);
        if let Some(pool) = self.by_class.get_mut(&entry.info.class) {
            pool.remove(slot);
            if pool.len() == 0 {
                self.by_class.remove(&entry.info.class);
            }
        }
        for (shape, _) in &entry.capacity.ready {
            if let Some(pool) = self.ready.get_mut(shape) {
                pool.remove(slot);
                if pool.len() == 0 {
                    self.ready.remove(shape);
                }
            }
        }
    }
}

fn has_ready(entry: &Slot, demand: &Demand) -> bool {
    demand.shape().is_some_and(|shape| {
        entry
            .capacity
            .ready
            .iter()
            .any(|(key, count)| *key == shape && *count > 0)
    })
}

/// The share of its room a host can still promise, in millionths: the
/// smallest of the shares of its memory and of its processor time free,
/// and of its processors the VMs of its awake sandboxes do not have, which
/// is below zero when they have more than it does. A host that reports
/// no memory or processor time has no share free.
fn share_free(capacity: &Capacity) -> i64 {
    let share = |free: i128, all: u64| {
        if all == 0 {
            return 0;
        }
        let millionths = free.min(i128::from(all)) * 1_000_000 / i128::from(all);
        i64::try_from(millionths).unwrap_or(if millionths < 0 { i64::MIN } else { 1_000_000 })
    };
    // The processor time it guarantees stands for the processors it has
    // for sandboxes, a thousand millicores each.
    let unshared = i128::from(capacity.cpu_millis) - i128::from(capacity.vcpus_awake) * 1_000;
    share(capacity.free_memory_mib.into(), capacity.memory_mib)
        .min(share(capacity.free_cpu_millis.into(), capacity.cpu_millis))
        .min(share(unshared, capacity.cpu_millis))
}

#[cfg(test)]
mod tests;
