//! How many hosts a host group should have.
//!
//! A group is hosts of one kind (one machine type and memory profile),
//! which a cloud scale set or instance group grows and shrinks. The
//! service keeps spare memory in each group: enough that the next burst of
//! creates and wakes lands at once, because a new host takes minutes to
//! boot. It grows as soon as spare memory, counting hosts already booting,
//! falls below the target, and shrinks one host at a time, by draining the
//! emptiest, only when it has more than two hosts' worth beyond it.
//!
//! That margin keeps a shrink from ever being undone at once, but two
//! hosts no larger than a new one never have two hosts' worth spare beyond
//! a target above nothing, so by default such a group never shrinks to
//! one. With
//! [`ScalePolicy::shrink_to_target`], a group shrinks instead as soon as
//! the hosts left once one has drained keep the target, measured as
//! growing measures it, with as many more sandboxes of up to the largest
//! awake as there are hosts left, wherever they land: the state a shrink
//! leaves never grows the group, so it cannot flap. What
//! idle sandboxes hold counts as spare either way, as it does for growing:
//! a host frees it at once by ending their VM processes, their state saved,
//! and the drain puts them to sleep in the store.
//!
//! Hosts that guarantee processor time keep spare processor time the same
//! way, to the same share: the group grows for whichever runs short first
//! and shrinks only with plenty of both. What a host guarantees falls
//! while something beside its sandboxes takes more of its processors than
//! it keeps back, down to none, so the group counts what hosts guarantee
//! now, and a host guaranteeing none still counts as reporting: it has no
//! processor time to spare, which is no reason to shrink. What a new host
//! brings is what the live hosts guaranteed when they registered, since
//! they are all of one kind and a new one starts as they did.
//!
//! A sandbox lands whole on one host, its memory and processor time both,
//! so spare scattered in slivers across hosts holds none of the largest.
//! Beside the shares, the group keeps rooms for the largest sandboxes:
//! how many of it each live host can still take, counted host by host
//! and summed. Rooms run short, and the group grows, even while the sums
//! of spare look plenty.

/// What a group should keep spare and how far it may grow.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct ScalePolicy {
    /// Spare memory and processor time to keep, in thousandths of the
    /// group's.
    pub spare_per_mille: u32,
    /// And rooms for this many of the largest sandboxes, each on one host
    /// (see [`ScalePolicy::rooms`]).
    pub spare_largest: u32,
    /// The largest sandbox's guaranteed memory in MiB.
    pub largest_mib: u64,
    /// The largest sandbox's guaranteed processor time in millicores.
    pub largest_cpu_millis: u64,
    /// Memory in MiB a new host brings for sandboxes.
    pub host_memory_mib: u64,
    /// Fewest hosts the group keeps.
    pub min_hosts: u32,
    /// Most hosts that take sandboxes the group may have. Draining hosts
    /// take none and come on top (see compute-control's leader).
    pub max_hosts: u32,
    /// Whether the group shrinks as soon as the live hosts left once one
    /// has drained keep its target, measured as growing measures it, with
    /// as many more sandboxes of up to the largest awake as there are hosts
    /// left, wherever they land, a margin for the group and not room kept
    /// on each host
    /// ([`ScalePolicy::without_a_host`]); otherwise only with a whole new
    /// host's worth beyond the target besides, which two hosts no larger
    /// than a new one never have while the target is above nothing.
    pub shrink_to_target: bool,
}

/// A group as the service sees it.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Default)]
pub struct GroupView {
    /// Live hosts.
    pub hosts: u32,
    /// Hosts asked for that have not registered yet.
    pub booting: u32,
    /// Hosts draining ahead of removal.
    pub draining: u32,
    /// Places in the group held by hosts that have not registered in
    /// time: they bring nothing, and the group is not settled while one
    /// stands.
    pub stalled: u32,
    /// Memory in MiB the live hosts have for sandboxes.
    pub memory_mib: u64,
    /// The most memory in MiB one live host has for sandboxes: the most
    /// removing one takes away.
    pub most_memory_mib: u64,
    /// Memory in MiB the live hosts can still promise.
    pub free_memory_mib: u64,
    /// Processor time in millicores the live hosts guarantee sandboxes
    /// now.
    pub cpu_millis: u64,
    /// Processor time in millicores the live hosts can still promise.
    pub free_cpu_millis: u64,
    /// The most processor time in millicores one live host guaranteed
    /// when it registered: what a new host of the group brings.
    pub host_cpu_millis: u64,
    /// The most processor time in millicores one live host guarantees
    /// now: the most removing one takes away.
    pub most_cpu_millis: u64,
    /// The most rooms for the largest sandbox one live host has when it
    /// holds nothing, by its memory and the processor time it guarantees
    /// now together: none when no live host can take the largest.
    pub most_rooms: u64,
    /// Rooms on the live hosts for the largest sandbox by memory alone:
    /// [`ScalePolicy::rooms`] of each host's free memory, summed.
    pub memory_rooms: u64,
    /// Rooms on the live hosts for the largest sandbox by memory and
    /// processor time both, on the same host: [`ScalePolicy::rooms`] of
    /// each host's free memory and processor time, summed.
    pub rooms: u64,
}

/// What to do with a group.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ScaleDecision {
    /// Leave it as it is.
    Hold,
    /// Have this many usable hosts in all, counting live and booting ones.
    /// The group's size is larger by the places draining and stalled
    /// hosts hold.
    Grow {
        /// How many usable hosts.
        to: u32,
    },
    /// Drain the emptiest live host, then remove it.
    Shrink,
}

impl ScalePolicy {
    /// Concurrent placement misses are packed into an absolute target.
    /// Booting capacity satisfies this floor. A zero floor
    /// with nothing awake has no spare target; the normal timed drain
    /// still checks ownership, holds and archives before removal.
    #[must_use]
    pub fn with_demand(&self, view: &GroupView, requested: u32, awake: bool) -> ScaleDecision {
        let floor = self.min_hosts.max(requested).min(self.max_hosts);
        // A paused guest can keep RAM even when none of it is currently
        // reclaimable. Only drain can archive it and release that memory.
        if floor == 0 && !awake {
            return if view.hosts > 0 && view.booting == 0 && view.stalled == 0 {
                ScaleDecision::Shrink
            } else {
                ScaleDecision::Hold
            };
        }
        let mut policy = Self {
            min_hosts: floor,
            ..*self
        };
        if self.min_hosts == 0 {
            policy.spare_largest = 0;
            policy.spare_per_mille = 0;
        }
        policy.decide(view)
    }

    /// The spare memory in MiB `view` should keep: its share of the
    /// group's, and at least what the rooms for the largest sandboxes
    /// take.
    #[must_use]
    pub fn target_mib(&self, view: &GroupView) -> u64 {
        let share = view.memory_mib * u64::from(self.spare_per_mille) / 1_000;
        share.max(u64::from(self.spare_largest) * self.largest_mib)
    }

    /// The spare processor time in millicores `view` should keep, when
    /// processor time decides the group's size, which it does once there
    /// are live hosts: likewise.
    #[must_use]
    pub fn target_cpu_millis(&self, view: &GroupView) -> Option<u64> {
        if view.hosts == 0 {
            return None;
        }
        let share = view.cpu_millis * u64::from(self.spare_per_mille) / 1_000;
        Some(share.max(u64::from(self.spare_largest) * self.largest_cpu_millis))
    }

    /// How many of the largest sandbox a host with `free_mib` of memory,
    /// and `free_cpu_millis` of processor time when it guarantees any, can
    /// still take at once.
    #[must_use]
    pub fn rooms(&self, free_mib: u64, free_cpu_millis: Option<u64>) -> u64 {
        let memory = free_mib.checked_div(self.largest_mib).unwrap_or(u64::MAX);
        let cpu = free_cpu_millis
            .and_then(|free| free.checked_div(self.largest_cpu_millis))
            .unwrap_or(u64::MAX);
        memory.min(cpu)
    }

    /// What to do with the group `view` describes.
    #[must_use]
    pub fn decide(&self, view: &GroupView) -> ScaleDecision {
        let size = view.hosts + view.booting;
        let wanted = self.wanted(view).min(self.max_hosts);
        if wanted > size {
            return ScaleDecision::Grow { to: wanted };
        }
        let settled = view.booting == 0 && view.draining == 0 && view.stalled == 0;
        let plenty = if self.shrink_to_target {
            self.spare_without_a_host(view)
        } else {
            self.plenty(view)
        };
        if settled && plenty && view.hosts > self.min_hosts {
            return ScaleDecision::Shrink;
        }
        ScaleDecision::Hold
    }

    /// How many usable hosts `view` should have, not bounded by the most it
    /// may have: its minimum, and as many more as its spare runs short by.
    fn wanted(&self, view: &GroupView) -> u32 {
        let target = self.target_mib(view);
        let cpu_target = self.target_cpu_millis(view);
        let size = view.hosts + view.booting;
        let mut wanted = size.max(self.min_hosts);
        let mut short_of = |free: u64, target: u64, per_host: u64| {
            let spare = free.saturating_add(u64::from(view.booting).saturating_mul(per_host));
            if spare < target && per_host > 0 {
                let short = (target - spare).div_ceil(per_host);
                wanted = wanted.max(size.saturating_add(u32::try_from(short).unwrap_or(u32::MAX)));
            }
        };
        short_of(view.free_memory_mib, target, self.host_memory_mib);
        if let Some(cpu_target) = cpu_target {
            short_of(view.free_cpu_millis, cpu_target, view.host_cpu_millis);
        }
        let (rooms, host_rooms, _) = self.rooms_of(view);
        short_of(rooms, u64::from(self.spare_largest), host_rooms);
        wanted
    }

    /// The rooms for the largest sandbox the live hosts of `view` have,
    /// those a new host brings, and those removing one may take away.
    fn rooms_of(&self, view: &GroupView) -> (u64, u64, u64) {
        // What a new host brings of rooms, those removing one may take
        // away, and those the live hosts have, by processor time too while
        // it decides. A group whose hosts guaranteed no processor time
        // when they registered cannot tell what a new one would bring,
        // and does not grow for it.
        if self.target_cpu_millis(view).is_some() {
            (
                view.rooms,
                self.rooms(self.host_memory_mib, Some(view.host_cpu_millis)),
                self.rooms(self.host_memory_mib, Some(view.most_cpu_millis)),
            )
        } else {
            let rooms = self.rooms(self.host_memory_mib, None);
            (view.memory_rooms, rooms, rooms)
        }
    }

    /// Whether `view` has, with one host gone, still a new host's worth
    /// beyond its target: when it shrinks by default.
    fn plenty(&self, view: &GroupView) -> bool {
        let target = self.target_mib(view);
        let cpu_target = self.target_cpu_millis(view);
        let (rooms, host_rooms, removed_rooms) = self.rooms_of(view);
        let rooms_target = u64::from(self.spare_largest);
        // With one host gone, still a new host's worth beyond the target.
        view.free_memory_mib >= target + 2 * self.host_memory_mib
            && cpu_target.is_none_or(|cpu_target| {
                view.free_cpu_millis >= cpu_target + view.most_cpu_millis + view.host_cpu_millis
            })
            // A host too small for the largest sandbox has no rooms to lose.
            && (host_rooms.max(removed_rooms) == 0
                || rooms >= rooms_target.saturating_add(host_rooms).saturating_add(removed_rooms))
    }

    /// Whether the live hosts `view` has left once one has drained and gone
    /// would keep the group from growing even with as many more sandboxes
    /// awake as there are of them, each of any size up to the largest and
    /// wherever they land: when it shrinks with
    /// [`ScalePolicy::shrink_to_target`]. Growing never asks more of a
    /// group with more spare, so the group a shrink leaves does not grow,
    /// and takes as many wakes as it has hosts before it would, or one on
    /// the last. The margin is the group's, taken from its sums and rooms:
    /// a host left may already be full.
    ///
    /// A wake for each host, not one of the largest in all: a sandbox lands
    /// whole on one host, so even the smallest can take its host's last
    /// room for the largest, and small ones waking across the hosts left,
    /// as those the drained host put to sleep may, take a room from each
    /// though they take little memory. Each wake takes at most one room,
    /// and at most the largest's memory and processor time.
    ///
    /// Growing cannot price what a new host would not bring: processor
    /// time when the hosts guaranteed none as they registered, or rooms a
    /// new host would not have. So beside growing's check, the hosts left
    /// must keep each target themselves, as the default rule asks of them.
    fn spare_without_a_host(&self, view: &GroupView) -> bool {
        let left = self.without_a_host(view);
        let wakes = u64::from(left.hosts.max(1));
        let (_, host_rooms, _) = self.rooms_of(&left);
        // Rooms decide nothing only while neither a new host nor any live
        // one could take the largest sandbox, as while a smaller template
        // rolls out they may.
        let rooms_count = host_rooms.max(view.most_rooms) > 0;
        let cpu_counts = self.target_cpu_millis(&left).is_some();
        // The wakes take what they take whatever the targets: with none to
        // keep, the hosts left must still have it.
        let take = |have: u64, each: u64, counts: bool| {
            let taken = wakes.saturating_mul(each);
            if counts {
                have.checked_sub(taken)
            } else {
                Some(have.saturating_sub(taken))
            }
        };
        let (Some(free_memory_mib), Some(free_cpu_millis), Some(memory_rooms), Some(rooms)) = (
            take(left.free_memory_mib, self.largest_mib, true),
            take(left.free_cpu_millis, self.largest_cpu_millis, cpu_counts),
            take(left.memory_rooms, 1, rooms_count),
            take(left.rooms, 1, rooms_count),
        ) else {
            return false;
        };
        let busier = GroupView {
            free_memory_mib,
            free_cpu_millis,
            memory_rooms,
            rooms,
            ..left
        };
        let (rooms, _, _) = self.rooms_of(&busier);
        self.wanted(&busier) <= left.hosts + left.booting
            && busier.free_memory_mib >= self.target_mib(&busier)
            && self
                .target_cpu_millis(&busier)
                .is_none_or(|cpu_target| busier.free_cpu_millis >= cpu_target)
            && (!rooms_count || rooms >= u64::from(self.spare_largest))
    }

    /// The group `view` describes once one of its live hosts, whichever it
    /// is, has drained: the host's place draining, and what it brings gone,
    /// counted so that what is left never looks roomier than it is. Gone
    /// from what the others have free is all the memory of the largest
    /// live host (or what a new host brings, if more), as if every sandbox
    /// it holds awake moved to them, though one in use stays on it until it
    /// is idle, and an idle one goes to sleep in the store, as every
    /// sandbox asleep there, whose waking the spare is kept for; and of
    /// processor time, what the host guaranteeing the most guarantees. The
    /// share to keep is of what the hosts have but their average: with as
    /// much more gone from what is free, at most all of it, what is free
    /// beyond the share is never more than it is, whatever the hosts'
    /// sizes, as long as the share is at most all of it.
    #[must_use]
    pub fn without_a_host(&self, view: &GroupView) -> GroupView {
        let hosts = u64::from(view.hosts.max(1));
        let gone_mib = self
            .host_memory_mib
            .max(view.most_memory_mib)
            .max(view.memory_mib.div_ceil(hosts));
        let gone_cpu = view.most_cpu_millis;
        GroupView {
            hosts: view.hosts.saturating_sub(1),
            draining: view.draining.saturating_add(1),
            memory_mib: view.memory_mib - view.memory_mib / hosts,
            free_memory_mib: view.free_memory_mib.saturating_sub(gone_mib),
            cpu_millis: view.cpu_millis - view.cpu_millis / hosts,
            free_cpu_millis: view.free_cpu_millis.saturating_sub(gone_cpu),
            memory_rooms: view.memory_rooms.saturating_sub(self.rooms(gone_mib, None)),
            rooms: view
                .rooms
                .saturating_sub(self.rooms(gone_mib, Some(gone_cpu))),
            ..*view
        }
    }
}

#[cfg(test)]
mod tests {
    use super::{GroupView, ScaleDecision, ScalePolicy};

    const POLICY: ScalePolicy = ScalePolicy {
        spare_per_mille: 200,
        spare_largest: 4,
        largest_mib: 8 * 1024,
        largest_cpu_millis: 4000,
        host_memory_mib: 100 * 1024,
        min_hosts: 2,
        max_hosts: 50,
        shrink_to_target: false,
    };

    #[test]
    fn zero_suppresses_spare_until_demand_and_counts_boots_once() {
        use ScaleDecision::{Grow, Hold, Shrink};
        let policy = ScalePolicy {
            min_hosts: 0,
            max_hosts: 2,
            ..POLICY
        };
        let idle = |group, need| policy.with_demand(&group, need, false);
        assert_eq!(idle(view(0, 0), 0), Hold);
        assert_eq!(idle(view(1, 100), 0), Shrink);
        assert_eq!(policy.with_demand(&view(1, 99), 0, true), Hold);
        assert_eq!(idle(view(1, 99), 0), Shrink);
        assert_eq!(idle(view(0, 0), 1), Grow { to: 1 });
        let booting = GroupView {
            booting: 1,
            ..view(0, 0)
        };
        assert_eq!(idle(booting, 1), Hold);
        assert_eq!(idle(view(1, 100), u32::MAX), Grow { to: 2 });
    }

    #[test]
    fn zero_floor_can_fill_a_burst_in_one_boot_wave_when_the_cap_allows_it() {
        let mut policy = ScalePolicy {
            min_hosts: 0,
            max_hosts: 12,
            host_memory_mib: 6 * 4096,
            ..POLICY
        };
        let requested = 256_u32.div_ceil(6);
        let mut group = view(0, 0);
        assert_eq!(
            policy.with_demand(&group, requested, false),
            ScaleDecision::Grow { to: 12 }
        );
        group.booting = 12;
        assert_eq!(
            policy.with_demand(&group, requested, false),
            ScaleDecision::Hold
        );
        policy.max_hosts = 64;
        assert_eq!(
            policy.with_demand(&group, requested, false),
            ScaleDecision::Grow { to: 43 }
        );
        group.booting = 43;
        for _ in (10..158).step_by(10) {
            assert_eq!(
                policy.with_demand(&group, requested, false),
                ScaleDecision::Hold
            );
        }
    }

    /// Hosts of 30 guaranteed processors each, all of them free, so memory
    /// decides.
    fn view(hosts: u32, free_gib: u64) -> GroupView {
        let free_memory_mib = free_gib * 1024;
        let cpu_millis = u64::from(hosts) * 30_000;
        GroupView {
            hosts,
            booting: 0,
            draining: 0,
            stalled: 0,
            memory_mib: u64::from(hosts) * 100 * 1024,
            most_memory_mib: if hosts > 0 { 100 * 1024 } else { 0 },
            free_memory_mib,
            cpu_millis,
            free_cpu_millis: cpu_millis,
            host_cpu_millis: 30_000,
            most_cpu_millis: 30_000,
            most_rooms: if hosts > 0 {
                POLICY.rooms(100 * 1024, Some(30_000))
            } else {
                0
            },
            memory_rooms: POLICY.rooms(free_memory_mib, None),
            rooms: POLICY.rooms(free_memory_mib, Some(cpu_millis)),
        }
    }

    /// `view` with hosts of 30 guaranteed processors each, `free` of them
    /// left in all.
    fn with_cpu(mut view: GroupView, free: u64) -> GroupView {
        view.cpu_millis = u64::from(view.hosts) * 30_000;
        view.free_cpu_millis = free * 1000;
        view.host_cpu_millis = 30_000;
        view.most_cpu_millis = 30_000;
        view.rooms = POLICY.rooms(view.free_memory_mib, Some(view.free_cpu_millis));
        view
    }

    /// Hosts that guarantee no processor time now, though they did when
    /// they registered, still decide by it: nothing is spare, so the
    /// group grows by what a new host brings and never shrinks.
    #[test]
    fn hosts_guaranteeing_none_now_grow_the_group_and_never_shrink_it() {
        let mut none = with_cpu(view(4, 400), 0);
        none.cpu_millis = 0;
        none.most_cpu_millis = 0;
        none.rooms = 0;
        // Four of the largest, 16 processors, at 30 a new host: one more.
        assert_eq!(POLICY.decide(&none), ScaleDecision::Grow { to: 5 });
        // At the most hosts it may have, it holds.
        let most = ScalePolicy {
            max_hosts: 4,
            min_hosts: 1,
            ..POLICY
        };
        assert_eq!(most.decide(&none), ScaleDecision::Hold);
        // Hosts that guaranteed none when they registered either: no new
        // host's worth is known, so it neither grows nor shrinks.
        none.host_cpu_millis = 0;
        assert_eq!(most.decide(&none), ScaleDecision::Hold);
        assert_eq!(POLICY.decide(&none), ScaleDecision::Hold);
    }

    /// What hosts guarantee now sets the share to keep, and what removing
    /// the largest of them takes away, beside a new host's worth.
    #[test]
    fn it_shrinks_by_what_hosts_guarantee_now() {
        // Four hosts that registered with 7.5 processors and guarantee 4
        // now, all of them free: 16 is the 4 to keep, 4 that removing one
        // takes away and 7.5 a new host brings.
        let policy = ScalePolicy {
            largest_cpu_millis: 1000,
            spare_largest: 4,
            min_hosts: 1,
            ..POLICY
        };
        let mut lowered = view(4, 400);
        lowered.cpu_millis = 16_000;
        lowered.free_cpu_millis = 16_000;
        lowered.host_cpu_millis = 7500;
        lowered.most_cpu_millis = 4000;
        lowered.rooms = 16;
        assert_eq!(policy.decide(&lowered), ScaleDecision::Shrink);
        // Counted at what they registered with, it would not.
        lowered.cpu_millis = 30_000;
        lowered.most_cpu_millis = 7500;
        assert_eq!(policy.decide(&lowered), ScaleDecision::Hold);
    }

    #[test]
    fn it_grows_when_no_host_has_room_for_the_largest_sandbox_though_the_sums_do() {
        // Sandboxes of up to 8 processors; four hosts of 30 with 7 free
        // each: 28 in all, above the 24 to keep and two of the largest,
        // but no host has room for one.
        let policy = ScalePolicy {
            largest_cpu_millis: 8000,
            spare_largest: 2,
            ..POLICY
        };
        let mut view = with_cpu(view(4, 250), 28);
        view.rooms = 4 * policy.rooms(62 * 1024, Some(7000));
        assert_eq!(view.rooms, 0);
        // Two rooms short, at three a new host: one more.
        assert_eq!(policy.decide(&view), ScaleDecision::Grow { to: 5 });
        // With 8 free on one of them, it has room for one of the two.
        view.free_cpu_millis = 29_000;
        view.rooms = 1;
        assert_eq!(policy.decide(&view), ScaleDecision::Grow { to: 5 });
        view.rooms = 2;
        assert_eq!(policy.decide(&view), ScaleDecision::Hold);
    }

    #[test]
    fn a_host_too_small_for_the_largest_sandbox_lets_rooms_decide_nothing() {
        let policy = ScalePolicy {
            largest_mib: 200 * 1024,
            ..POLICY
        };
        let mut view = view(10, 1000);
        view.memory_rooms = 0;
        view.rooms = 0;
        // Its share and the largest's memory decide: 1000 GiB is the
        // 800 to keep and two hosts' more.
        assert_eq!(policy.decide(&view), ScaleDecision::Shrink);
    }

    #[test]
    fn it_grows_when_processor_time_runs_short_first() {
        // Plenty of memory, but of 300 processors only 20 are left, below
        // the 60 to keep: two more hosts.
        assert_eq!(
            POLICY.decide(&with_cpu(view(10, 250), 20)),
            ScaleDecision::Grow { to: 12 }
        );
        assert_eq!(
            POLICY.decide(&with_cpu(view(10, 250), 70)),
            ScaleDecision::Hold
        );
        // A booting host brings what a live one guarantees.
        let mut booting = with_cpu(view(10, 250), 40);
        booting.booting = 1;
        assert_eq!(POLICY.decide(&booting), ScaleDecision::Hold);
        // Memory short by more: memory decides.
        assert_eq!(
            POLICY.decide(&with_cpu(view(10, 10), 50)),
            ScaleDecision::Grow { to: 12 }
        );
    }

    #[test]
    fn it_shrinks_only_with_plenty_of_memory_and_processor_time() {
        // Plenty of memory; 120 processors left is not 60 + two hosts' 60.
        assert_eq!(
            POLICY.decide(&with_cpu(view(10, 500), 110)),
            ScaleDecision::Hold
        );
        assert_eq!(
            POLICY.decide(&with_cpu(view(10, 500), 130)),
            ScaleDecision::Shrink
        );
    }

    #[test]
    fn it_grows_before_spare_memory_runs_out() {
        // Ten hosts, 1000 GiB, target 200 GiB spare; 150 GiB left.
        assert_eq!(
            POLICY.decide(&view(10, 150)),
            ScaleDecision::Grow { to: 11 }
        );
        // 10 GiB left: three more hosts.
        assert_eq!(POLICY.decide(&view(10, 10)), ScaleDecision::Grow { to: 12 });
        assert_eq!(POLICY.decide(&view(10, 250)), ScaleDecision::Hold);
    }

    #[test]
    fn hosts_already_booting_count_towards_the_spare() {
        let mut booting = view(10, 150);
        booting.booting = 1;
        assert_eq!(POLICY.decide(&booting), ScaleDecision::Hold);
    }

    #[test]
    fn a_small_group_keeps_room_for_the_largest_sandboxes_and_its_minimum() {
        // One host: 20 GiB is 20 % but below four 8 GiB sandboxes.
        assert_eq!(POLICY.decide(&view(1, 30)), ScaleDecision::Grow { to: 2 });
        assert_eq!(POLICY.decide(&view(0, 0)), ScaleDecision::Grow { to: 2 });
    }

    #[test]
    fn it_shrinks_one_host_at_a_time_and_only_with_plenty_to_spare() {
        assert_eq!(POLICY.decide(&view(10, 500)), ScaleDecision::Shrink);
        assert_eq!(POLICY.decide(&view(10, 380)), ScaleDecision::Hold);
        let mut draining = view(10, 500);
        draining.draining = 1;
        assert_eq!(POLICY.decide(&draining), ScaleDecision::Hold);
        let mut stalled = view(10, 500);
        stalled.stalled = 1;
        assert_eq!(POLICY.decide(&stalled), ScaleDecision::Hold);
        assert_eq!(POLICY.decide(&view(2, 200)), ScaleDecision::Hold);
    }

    #[test]
    fn it_never_passes_the_maximum() {
        assert_eq!(POLICY.decide(&view(49, 0)), ScaleDecision::Grow { to: 50 });
        assert_eq!(POLICY.decide(&view(50, 0)), ScaleDecision::Hold);
    }

    /// Staging's group: hosts that give sandboxes 30082 MiB and guarantee
    /// 7.5 processors, counted as bringing 29184 MiB when new; sandboxes of
    /// up to 4 GiB and 2 processors; one host at least, five at most.
    const STAGING: ScalePolicy = ScalePolicy {
        spare_per_mille: 200,
        spare_largest: 2,
        largest_mib: 4096,
        largest_cpu_millis: 2000,
        host_memory_mib: 29_184,
        min_hosts: 1,
        max_hosts: 5,
        shrink_to_target: false,
    };

    const TO_TARGET: ScalePolicy = ScalePolicy {
        shrink_to_target: true,
        ..STAGING
    };

    const HOST_MIB: u64 = 30_082;
    const HOST_CPU: u64 = 7500;
    /// What a sandbox awake takes of its host, as on staging.
    const AWAKE_MIB: u64 = 4096;
    const AWAKE_CPU: u64 = 70;
    /// The most sandboxes awake one host holds.
    const FULL: u64 = HOST_MIB / AWAKE_MIB;

    /// A group of live staging hosts, each with `free` MiB of memory and
    /// `free_cpu` millicores free, as the leader counts them: what idle
    /// sandboxes hold in memory is free, since their host frees it at once
    /// by ending their VM processes, their state saved.
    fn hosts(free: &[(u64, u64)]) -> GroupView {
        let mut view = GroupView::default();
        for &(free, free_cpu) in free {
            view.hosts += 1;
            view.memory_mib += HOST_MIB;
            view.most_memory_mib = HOST_MIB;
            view.free_memory_mib += free;
            view.memory_rooms += STAGING.rooms(free, None);
            view.cpu_millis += HOST_CPU;
            view.free_cpu_millis += free_cpu;
            view.most_cpu_millis = HOST_CPU;
            view.most_rooms = STAGING.rooms(HOST_MIB, Some(HOST_CPU));
            view.host_cpu_millis = HOST_CPU;
            view.rooms += STAGING.rooms(free, Some(free_cpu));
        }
        view
    }

    /// A group of live staging hosts with this many sandboxes awake on
    /// each, the rest of their memory free or held by idle sandboxes.
    fn awake(on: &[u64]) -> GroupView {
        let free: Vec<(u64, u64)> = on
            .iter()
            .map(|&awake| {
                assert!(awake <= FULL, "{on:?}");
                (HOST_MIB - awake * AWAKE_MIB, HOST_CPU - awake * AWAKE_CPU)
            })
            .collect();
        hosts(&free)
    }

    /// `total` sandboxes awake on `hosts` hosts, spread as evenly as they
    /// go.
    fn spread(hosts: u32, total: u64) -> Vec<u64> {
        let hosts = u64::from(hosts);
        (0..hosts)
            .map(|host| total / hosts + u64::from(host < total % hosts))
            .collect()
    }

    /// Every way of having `total` sandboxes awake on `hosts` hosts, at
    /// most a full host's on each, fewest first.
    fn ways(hosts: u32, total: u64) -> Vec<Vec<u64>> {
        fn go(hosts: u32, total: u64, most: u64, out: &mut Vec<Vec<u64>>, way: &mut Vec<u64>) {
            if hosts == 0 {
                if total == 0 {
                    out.push(way.clone());
                }
                return;
            }
            for here in 0..=total.min(most) {
                way.push(here);
                go(hosts - 1, total - here, here, out, way);
                way.pop();
            }
        }
        let mut out = Vec::new();
        go(hosts, total, FULL, &mut out, &mut Vec::new());
        for way in &mut out {
            way.reverse();
        }
        out
    }

    /// 10 December, 02:00: three hosts, one sandbox awake, and most of the
    /// rest of their memory held by idle sandboxes (MiB free and
    /// reclaimable, millicores free).
    fn overnight() -> GroupView {
        hosts(&[
            (12_354 + 17_727, 7500),
            (9970 + 15_893, 7430),
            (29_146 + 936, 7500),
        ])
    }

    /// Off, the default, a group shrinks as it always has: with one host
    /// gone still a new host's worth beyond its target, which two hosts
    /// never have, however idle.
    #[test]
    fn by_default_two_hosts_never_shrink_to_one() {
        for total in 0..=2 * FULL {
            for way in ways(2, total) {
                assert_ne!(
                    STAGING.decide(&awake(&way)),
                    ScaleDecision::Shrink,
                    "{way:?}"
                );
            }
        }
        assert_eq!(STAGING.decide(&awake(&[0, 0])), ScaleDecision::Hold);
        // Three hosts with four sandboxes awake keep less than two hosts'
        // worth beyond their target: they hold.
        assert_eq!(STAGING.decide(&awake(&[2, 1, 1])), ScaleDecision::Hold);
        // Three with all but one sandbox idle have it, idle sandboxes'
        // memory counting as spare: they shrink.
        assert_eq!(STAGING.decide(&overnight()), ScaleDecision::Shrink);
    }

    /// With [`ScalePolicy::shrink_to_target`], the group shrinks while the
    /// hosts left would keep its target, the memory idle sandboxes hold
    /// counting as spare: two idle hosts go to one, three to two.
    #[test]
    fn to_target_shrinks_while_what_is_left_keeps_the_target() {
        assert_eq!(TO_TARGET.decide(&awake(&[0, 0])), ScaleDecision::Shrink);
        assert_eq!(TO_TARGET.decide(&awake(&[1, 0])), ScaleDecision::Shrink);
        assert_eq!(TO_TARGET.decide(&awake(&[2, 1, 1])), ScaleDecision::Shrink);
        assert_eq!(TO_TARGET.decide(&overnight()), ScaleDecision::Shrink);
        // Never below the group's minimum.
        assert_eq!(TO_TARGET.decide(&awake(&[0])), ScaleDecision::Hold);
        let two = ScalePolicy {
            min_hosts: 2,
            ..TO_TARGET
        };
        assert_eq!(two.decide(&awake(&[0, 0])), ScaleDecision::Hold);
        // Nor while a host boots, drains or stalls.
        for unsettled in [
            GroupView {
                booting: 1,
                ..awake(&[0, 0])
            },
            GroupView {
                draining: 1,
                ..awake(&[0, 0])
            },
            GroupView {
                stalled: 1,
                ..awake(&[0, 0])
            },
        ] {
            assert_eq!(TO_TARGET.decide(&unsettled), ScaleDecision::Hold);
        }
    }

    /// Sandboxes awake hold memory that does not leave with a drain: the
    /// group keeps its hosts while the ones left could not take them and
    /// the largest sandbox besides.
    #[test]
    fn to_target_keeps_the_hosts_awake_sandboxes_need() {
        // One host takes five, and grows the group at six.
        assert_eq!(TO_TARGET.decide(&awake(&[5])), ScaleDecision::Hold);
        assert_eq!(
            TO_TARGET.decide(&awake(&[6])),
            ScaleDecision::Grow { to: 2 }
        );
        // So two hosts with five or more awake hold.
        assert_eq!(TO_TARGET.decide(&awake(&[4, 0])), ScaleDecision::Shrink);
        assert_eq!(TO_TARGET.decide(&awake(&[3, 2])), ScaleDecision::Hold);
        assert_eq!(TO_TARGET.decide(&awake(&[5, 0])), ScaleDecision::Hold);
        assert_eq!(TO_TARGET.decide(&awake(&[4, 3])), ScaleDecision::Hold);
        // Three hosts hold with twelve awake, more than two take with one
        // more on each.
        assert_eq!(TO_TARGET.decide(&awake(&[4, 4, 4])), ScaleDecision::Hold);
        // They shrink at nine, and hold at ten; two grow at twelve.
        assert_eq!(TO_TARGET.decide(&awake(&[3, 3, 3])), ScaleDecision::Shrink);
        assert_eq!(TO_TARGET.decide(&awake(&[4, 3, 3])), ScaleDecision::Hold);
        assert_eq!(
            TO_TARGET.decide(&awake(&[6, 6])),
            ScaleDecision::Grow { to: 3 }
        );
        assert_eq!(TO_TARGET.decide(&awake(&[6, 5])), ScaleDecision::Hold);
        // Processor time too: hosts of 30 processors with plenty of
        // memory, which keep 54 of the 270 left with one gone, and the
        // largest's 4 for each of the nine left.
        let policy = ScalePolicy {
            shrink_to_target: true,
            ..POLICY
        };
        assert_eq!(
            policy.decide(&with_cpu(view(10, 500), 119)),
            ScaleDecision::Hold
        );
        assert_eq!(
            policy.decide(&with_cpu(view(10, 500), 120)),
            ScaleDecision::Shrink
        );
        // And hosts that guarantee no processor time now never shrink.
        let mut none = with_cpu(view(4, 400), 0);
        none.cpu_millis = 0;
        none.most_cpu_millis = 0;
        none.rooms = 0;
        let most = ScalePolicy {
            max_hosts: 4,
            min_hosts: 1,
            ..policy
        };
        assert_eq!(most.decide(&none), ScaleDecision::Hold);
    }

    /// The setting changes when a group shrinks, never when or how far it
    /// grows.
    #[test]
    fn to_target_grows_the_group_exactly_as_by_default() {
        for policy in [POLICY, STAGING] {
            let to_target = ScalePolicy {
                shrink_to_target: true,
                ..policy
            };
            for hosts in 0..=12 {
                for free_gib in (0..=1200).step_by(10) {
                    for free_cpu in (0..=360).step_by(15) {
                        for booting in 0..=2 {
                            let mut seen = with_cpu(view(hosts, free_gib), free_cpu);
                            seen.booting = booting;
                            let grows = |decision| matches!(decision, ScaleDecision::Grow { .. });
                            let (by_default, by_target) =
                                (policy.decide(&seen), to_target.decide(&seen));
                            if grows(by_default) || grows(by_target) {
                                assert_eq!(by_default, by_target, "{seen:?}");
                            }
                        }
                    }
                }
            }
        }
    }

    /// Hosts that guaranteed no processor time as they registered bring
    /// none when new, so growing cannot price it: the group still keeps
    /// the processor time and rooms its target asks for, and never drains
    /// the one host guaranteeing any now.
    #[test]
    fn to_target_keeps_the_processor_time_growing_cannot_bring() {
        // Two idle staging hosts that registered guaranteeing nothing; one
        // guarantees 5000 millicores now, all free.
        let recovered = |cpu: u64| GroupView {
            hosts: 2,
            memory_mib: 2 * HOST_MIB,
            most_memory_mib: HOST_MIB,
            free_memory_mib: 2 * HOST_MIB,
            memory_rooms: 2 * STAGING.rooms(HOST_MIB, None),
            cpu_millis: cpu,
            free_cpu_millis: cpu,
            host_cpu_millis: 0,
            most_cpu_millis: cpu,
            most_rooms: STAGING.rooms(HOST_MIB, Some(cpu)),
            rooms: STAGING.rooms(HOST_MIB, Some(cpu)) + STAGING.rooms(HOST_MIB, Some(0)),
            ..GroupView::default()
        };
        for cpu in [2000, 5000, 7500] {
            let view = recovered(cpu);
            assert_eq!(STAGING.decide(&view), ScaleDecision::Hold, "{cpu}");
            assert_eq!(TO_TARGET.decide(&view), ScaleDecision::Hold, "{cpu}");
        }
        // Once both guarantee their processors as they registered, it
        // shrinks.
        let both = GroupView {
            cpu_millis: 2 * HOST_CPU,
            free_cpu_millis: 2 * HOST_CPU,
            host_cpu_millis: HOST_CPU,
            most_rooms: STAGING.rooms(HOST_MIB, Some(HOST_CPU)),
            rooms: 2 * STAGING.rooms(HOST_MIB, Some(HOST_CPU)),
            ..recovered(HOST_CPU)
        };
        assert_eq!(TO_TARGET.decide(&both), ScaleDecision::Shrink);
    }

    /// While a template too small for the largest sandbox rolls out, the
    /// live hosts may still take it: their rooms are kept, though growing
    /// could bring none back.
    #[test]
    fn to_target_keeps_the_rooms_of_hosts_larger_than_the_new_template() {
        const GIB: u64 = 1024;
        let policy = ScalePolicy {
            host_memory_mib: 3584,
            max_hosts: 10,
            ..TO_TARGET
        };
        // Three 16 GiB hosts of 30 processors: one idle, one with 15 GiB
        // and 1 processor free, one with 2 GiB and 29. Only the idle one
        // has rooms, four; the two left would have none against two.
        let rolling = [(16 * GIB, 30_000), (15 * GIB, 1000), (2 * GIB, 29_000)];
        assert_eq!(
            policy.decide(&sixteens(&policy, 30_000, &rolling)),
            ScaleDecision::Hold
        );
        assert_eq!(sixteens(&policy, 30_000, &rolling[1..]).rooms, 0);
        // Three idle ones shrink.
        let idle = [(16 * GIB, 30_000); 3];
        assert_eq!(
            policy.decide(&sixteens(&policy, 30_000, &idle)),
            ScaleDecision::Shrink
        );
    }

    /// With no spare to keep, the hosts left must still take a wake each:
    /// the margin is not the targets'.
    #[test]
    fn to_target_keeps_the_wakes_with_no_spare_to_keep() {
        const GIB: u64 = 1024;
        let none = ScalePolicy {
            spare_per_mille: 0,
            spare_largest: 0,
            host_memory_mib: 16 * GIB,
            max_hosts: 10,
            ..TO_TARGET
        };
        // 12 GiB and 2 GiB free: whichever goes, the other could not take
        // one of the largest.
        let tight = [(12 * GIB, 30_000), (2 * GIB, 30_000)];
        assert_eq!(
            none.decide(&sixteens(&none, 30_000, &tight)),
            ScaleDecision::Hold
        );
        // Nor without processor time for one, or rooms for one.
        let no_cpu = [(16 * GIB, 1000), (16 * GIB, 1000)];
        assert_eq!(
            none.decide(&sixteens(&none, 30_000, &no_cpu)),
            ScaleDecision::Hold
        );
        let no_rooms = [
            (16 * GIB, 30_000),
            (8 * GIB, 30_000),
            (7 * GIB / 2, 30_000),
            (7 * GIB / 2, 30_000),
        ];
        assert_eq!(
            none.decide(&sixteens(&none, 30_000, &no_rooms)),
            ScaleDecision::Hold
        );
        // With room for it, they shrink.
        let idle = [(16 * GIB, 30_000), (16 * GIB, 30_000)];
        assert_eq!(
            none.decide(&sixteens(&none, 30_000, &idle)),
            ScaleDecision::Shrink
        );
        // Where no host could take the largest, so rooms decide nothing,
        // its memory and processor time still count: three idle 16 GiB
        // hosts don't shrink for sandboxes of 32 GiB, nor hosts
        // guaranteeing 1.5 processors for sandboxes of 2.
        let huge = ScalePolicy {
            largest_mib: 32 * GIB,
            ..none
        };
        let three = [(16 * GIB, 30_000); 3];
        let view = sixteens(&huge, 30_000, &three);
        assert_eq!(view.most_rooms, 0);
        assert_eq!(huge.decide(&view), ScaleDecision::Hold);
        let view = sixteens(&none, 1500, &[(16 * GIB, 1500); 3]);
        assert_eq!(view.most_rooms, 0);
        assert_eq!(none.decide(&view), ScaleDecision::Hold);
        // By default, with no spare to keep and a new host counted smaller
        // than the live ones, two hosts can shrink to one too: only
        // --scale-min keeps two whatever their sizes.
        let legacy = ScalePolicy {
            host_memory_mib: 8 * GIB,
            shrink_to_target: false,
            ..none
        };
        assert_eq!(
            legacy.decide(&sixteens(&legacy, 30_000, &idle)),
            ScaleDecision::Shrink
        );
        let two = ScalePolicy {
            min_hosts: 2,
            ..legacy
        };
        assert_eq!(
            two.decide(&sixteens(&two, 30_000, &idle)),
            ScaleDecision::Hold
        );
    }

    /// A shrink never leaves a group that grows: not while its host drains
    /// (its sandboxes in use stay on it until idle), nor once it is gone,
    /// wherever the sandboxes awake land on the hosts left, with one more
    /// awake besides.
    #[test]
    fn to_target_never_shrinks_into_growing() {
        let grows = |view: &GroupView| matches!(TO_TARGET.decide(view), ScaleDecision::Grow { .. });
        let mut shrinks = 0;
        for hosts in 1..=5 {
            for total in 0..=u64::from(hosts) * FULL {
                for way in ways(hosts, total) {
                    if TO_TARGET.decide(&awake(&way)) != ScaleDecision::Shrink {
                        continue;
                    }
                    shrinks += 1;
                    // The leader drains the host with the most memory free.
                    let draining = GroupView {
                        draining: 1,
                        ..awake(&way[1..])
                    };
                    assert!(!grows(&draining), "{way:?} draining {draining:?}");
                    for total in [total, total + 1] {
                        for left in ways(hosts - 1, total) {
                            assert!(!grows(&awake(&left)), "{way:?} left {left:?}");
                        }
                    }
                }
            }
        }
        assert!(shrinks > 100, "{shrinks}");
    }

    /// Live hosts of 30 processors, each with `memory` MiB and this many
    /// sandboxes awake, as the leader counts them, for groups whose hosts
    /// differ in size, as while a new template rolls out.
    fn sized(policy: &ScalePolicy, sized: &[(u64, u64)]) -> GroupView {
        let mut view = GroupView::default();
        for &(memory, awake) in sized {
            let free = memory - awake * AWAKE_MIB;
            let free_cpu = 30_000 - awake * AWAKE_CPU;
            view.hosts += 1;
            view.memory_mib += memory;
            view.most_memory_mib = view.most_memory_mib.max(memory);
            view.free_memory_mib += free;
            view.memory_rooms += policy.rooms(free, None);
            view.cpu_millis += 30_000;
            view.free_cpu_millis += free_cpu;
            view.most_cpu_millis = 30_000;
            view.host_cpu_millis = 30_000;
            view.most_rooms = view.most_rooms.max(policy.rooms(memory, Some(30_000)));
            view.rooms += policy.rooms(free, Some(free_cpu));
        }
        view
    }

    /// Hosts of different sizes, as while a new template rolls out: the
    /// host drained may be the largest, so what is left is counted without
    /// it, whichever host the leader drains.
    #[test]
    fn to_target_never_shrinks_into_growing_with_hosts_of_different_sizes() {
        const GIB: u64 = 1024;
        // An idle 48 GiB host beside a 16 GiB one with 4 GiB free: the
        // leader would drain the idle one, leaving 4 GiB against 8 to keep.
        let small_new = ScalePolicy {
            host_memory_mib: 16 * GIB,
            ..TO_TARGET
        };
        let rollout = sized(&small_new, &[(48 * GIB, 0), (16 * GIB, 3)]);
        assert_eq!(small_new.decide(&rollout), ScaleDecision::Hold);
        let after = sized(&small_new, &[(16 * GIB, 3)]);
        assert!(matches!(
            small_new.decide(&after),
            ScaleDecision::Grow { .. }
        ));

        let mut shrinks = 0;
        for host_memory_mib in [16 * GIB, 48 * GIB] {
            let policy = ScalePolicy {
                host_memory_mib,
                ..TO_TARGET
            };
            let grows = |hosts: &[(u64, u64)], draining: u32| {
                let view = GroupView {
                    draining,
                    ..sized(&policy, hosts)
                };
                matches!(policy.decide(&view), ScaleDecision::Grow { .. })
            };
            let sizes = [16 * GIB, 32 * GIB, 48 * GIB];
            let mut groups: Vec<Vec<(u64, u64)>> = vec![vec![]];
            for _ in 0..3 {
                groups = groups
                    .iter()
                    .flat_map(|group| {
                        sizes.iter().flat_map(move |&memory| {
                            (0..=memory / AWAKE_MIB).map(move |awake| {
                                let mut more = group.clone();
                                more.push((memory, awake));
                                more
                            })
                        })
                    })
                    .collect();
                for group in groups.iter().filter(|group| group.len() >= 2) {
                    if policy.decide(&sized(&policy, group)) != ScaleDecision::Shrink {
                        continue;
                    }
                    shrinks += 1;
                    for gone in 0..group.len() {
                        let mut left = group.clone();
                        let (_, moved) = left.remove(gone);
                        assert!(!grows(&left, 1), "{group:?} draining host {gone}");
                        // Its sandboxes awake, and one more, on any host
                        // left that takes them.
                        for to in 0..left.len() {
                            for more in [moved, moved + 1] {
                                let mut landed = left.clone();
                                landed[to].1 += more;
                                if landed[to].1 * AWAKE_MIB <= landed[to].0 {
                                    assert!(
                                        !grows(&landed, 0),
                                        "{group:?} without host {gone}: {landed:?}"
                                    );
                                }
                            }
                        }
                    }
                }
            }
        }
        assert!(shrinks > 100, "{shrinks}");
    }

    /// A host's memory and processor time free.
    type Free = (u64, u64);

    /// Every way of `hosts` hosts having free memory in steps of `step`
    /// MiB up to `most`, the freest first.
    fn falling(hosts: usize, most: u64, step: u64) -> Vec<Vec<u64>> {
        if hosts == 0 {
            return vec![vec![]];
        }
        (0..=most / step)
            .flat_map(|at| {
                falling(hosts - 1, at * step, step)
                    .into_iter()
                    .map(move |mut rest| {
                        rest.insert(0, at * step);
                        rest
                    })
            })
            .collect()
    }

    /// Lands `wakes` more sandboxes of 512 MiB or the largest, each on any
    /// host of `left` that takes it, checking each state on the way.
    fn land(left: &mut [Free], wakes: usize, cpu_of: &dyn Fn(u64) -> u64, check: &dyn Fn(&[Free])) {
        check(left);
        if wakes == 0 {
            return;
        }
        for to in 0..left.len() {
            for mib in [512, 4096] {
                let (free, free_cpu) = left[to];
                if free < mib || free_cpu < cpu_of(mib) {
                    continue;
                }
                left[to] = (free - mib, free_cpu - cpu_of(mib));
                land(left, wakes - 1, cpu_of, check);
                left[to] = (free, free_cpu);
            }
        }
    }

    /// Live 16 GiB hosts guaranteeing `cpu` millicores each, with this
    /// much memory and processor time free on each.
    fn sixteens(policy: &ScalePolicy, cpu: u64, free: &[Free]) -> GroupView {
        let mut view = GroupView::default();
        for &(free, free_cpu) in free {
            view.hosts += 1;
            view.memory_mib += 16 * 1024;
            view.most_memory_mib = 16 * 1024;
            view.free_memory_mib += free;
            view.memory_rooms += policy.rooms(free, None);
            view.cpu_millis += cpu;
            view.free_cpu_millis += free_cpu;
            view.most_cpu_millis = cpu;
            view.host_cpu_millis = cpu;
            view.most_rooms = policy.rooms(16 * 1024, Some(cpu));
            view.rooms += policy.rooms(free, Some(free_cpu));
        }
        view
    }

    /// Small sandboxes put to sleep by the drain may wake one on each host
    /// left, and each can take its host's last room for the largest though
    /// it takes little memory: the group shrinks only while the hosts left
    /// take a wake each, of any size up to the largest, wherever they land.
    #[test]
    fn to_target_never_shrinks_into_growing_with_small_wakes_across_the_hosts_left() {
        const GIB: u64 = 1024;
        let policy = ScalePolicy {
            host_memory_mib: 16 * GIB,
            max_hosts: 10,
            ..TO_TARGET
        };
        // A sandbox's processor time, by its memory, as the largest's.
        let cpu_of = |mib: u64| mib * policy.largest_cpu_millis / policy.largest_mib;
        let host = |cpu: u64, free: u64| (free, cpu.saturating_sub(cpu_of(16 * GIB - free)));
        let grows = |cpu: u64, hosts: &[(u64, u64)]| {
            matches!(
                policy.decide(&sixteens(&policy, cpu, hosts)),
                ScaleDecision::Grow { .. }
            )
        };

        // Four hosts with 14.5, 8, 4 and 4 GiB free have seven rooms; the
        // three left once the first drains have four, two beyond the
        // target. Three sandboxes of 512 MiB waking one on each would leave
        // one, and grow the group: it holds.
        let four: Vec<_> = [29 * GIB / 2, 8 * GIB, 4 * GIB, 4 * GIB]
            .map(|free| host(30_000, free))
            .to_vec();
        assert_eq!(
            policy.decide(&sixteens(&policy, 30_000, &four)),
            ScaleDecision::Hold
        );
        let woken: Vec<_> = [15 * GIB / 2, 7 * GIB / 2, 7 * GIB / 2]
            .map(|free| host(30_000, free))
            .to_vec();
        assert!(grows(30_000, &woken));

        let mut shrinks = 0;
        // Hosts whose processors never run short, and hosts whose
        // processor time gives out before their memory, as on staging.
        for cpu in [30_000, 7500] {
            for (hosts, step) in [(2, 512), (3, 512), (4, 1024)] {
                for free in falling(hosts, 16 * GIB, step) {
                    let group: Vec<_> = free.iter().map(|&free| host(cpu, free)).collect();
                    if policy.decide(&sixteens(&policy, cpu, &group)) != ScaleDecision::Shrink {
                        continue;
                    }
                    shrinks += 1;
                    for gone in 0..group.len() {
                        let mut left = group.clone();
                        left.remove(gone);
                        let wakes = left.len();
                        land(&mut left, wakes, &cpu_of, &|landed| {
                            assert!(
                                !grows(cpu, landed),
                                "{group:?} without host {gone}: {landed:?}"
                            );
                        });
                    }
                }
            }
        }
        assert!(shrinks > 1000, "{shrinks}");
    }

    /// Sandboxes waking and sleeping one at a time around where one host
    /// gives way to two, and two to three, never grow and shrink the group
    /// in turn, even acting on every look at once.
    #[test]
    fn to_target_does_not_flap_on_small_bursts() {
        let act =
            |hosts: &mut u32, total: u64| match TO_TARGET.decide(&awake(&spread(*hosts, total))) {
                ScaleDecision::Grow { to } => *hosts = to,
                ScaleDecision::Shrink => *hosts -= 1,
                ScaleDecision::Hold => {}
            };
        for base in 0..=12_u64 {
            let mut hosts = u32::try_from(base.div_ceil(FULL)).unwrap().max(1);
            for _ in 0..5 {
                act(&mut hosts, base);
            }
            let settled = hosts;
            let mut seen = vec![hosts];
            for step in 0..20 {
                act(&mut hosts, base + step % 2);
                seen.push(hosts);
            }
            let changes = seen.windows(2).filter(|pair| pair[0] != pair[1]).count();
            assert!(changes <= 1, "around {base}: {settled} then {seen:?}");
        }
        // From idle to busy and back, the group grows and then shrinks,
        // never both in turn.
        let mut hosts = 1;
        let mut seen = vec![];
        for total in (0..=20).chain((0..=20).rev()).chain([0; 5]) {
            act(&mut hosts, total);
            seen.push(hosts);
        }
        let top = seen
            .iter()
            .position(|&hosts| hosts == *seen.iter().max().unwrap())
            .unwrap();
        assert!(
            seen[..=top].windows(2).all(|pair| pair[0] <= pair[1]),
            "{seen:?}"
        );
        assert!(
            seen[top..].windows(2).all(|pair| pair[0] >= pair[1]),
            "{seen:?}"
        );
        assert_eq!(seen.last(), Some(&1), "{seen:?}");
    }
}
