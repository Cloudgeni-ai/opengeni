use super::CapacityNeed;
use compute_fleet::Resources;
use std::collections::BTreeMap;

/// Older observations set an absolute floor, never an increment on a
/// newer one. Pack like-sized hosts together, largest guests first.
pub(super) fn combined_floor(counts: impl IntoIterator<Item = (CapacityNeed, u64)>) -> u32 {
    let mut groups = BTreeMap::new();
    for (need, count) in counts {
        let (credit, requests) = groups
            .entry((need.base, need.host))
            .or_insert_with(|| (need.pending, Vec::new()));
        // Discount only full bins supported by every shape's observation.
        // Per-request discounts must never partition a concurrent burst.
        *credit = (*credit).min(need.pending);
        requests.push((need.guest, count));
    }
    groups
        .into_iter()
        .map(|((base, host), (credit, mut requests))| {
            // Most restrictive shape first, with deterministic tie breaks.
            requests
                .sort_unstable_by_key(|&(guest, _)| (slots(host, guest), std::cmp::Reverse(guest)));
            base.saturating_add(packed(host, requests).saturating_sub(credit))
        })
        .max()
        .unwrap_or(0)
}

fn slots(room: Resources, guest: Resources) -> u64 {
    let fit = |budget: u64, need| budget.checked_div(need).unwrap_or(u64::MAX);
    fit(room.memory_mib, guest.memory_mib)
        .min(fit(room.cpu_millis, guest.cpu_millis))
        .min(fit(room.disk_mib, guest.disk_mib))
}

fn left(room: Resources, guest: Resources, n: u64) -> Resources {
    Resources {
        memory_mib: room.memory_mib - guest.memory_mib * n,
        cpu_millis: room.cpu_millis - guest.cpu_millis * n,
        disk_mib: room.disk_mib - guest.disk_mib * n,
    }
}

/// Decreasing fit. Track counts by remaining space, not one record
/// per VM. Identical guests and bins are consumed in batches.
fn packed(host: Resources, requests: Vec<(Resources, u64)>) -> u32 {
    let mut free = BTreeMap::<Resources, u64>::new();
    let mut total = 0u64;
    for (size, mut count) in requests {
        if size.memory_mib == 0 || !host.fits(size) {
            continue;
        }
        while count > 0 {
            let (room, bins) = if let Some((&room, &bins)) =
                free.range(size..).find(|(room, _)| room.fits(size))
            {
                free.remove(&room);
                (room, bins)
            } else {
                let new = count.div_ceil(slots(host, size));
                total = total.saturating_add(new);
                (host, new)
            };
            let slots = slots(room, size);
            let full = bins.min(count / slots);
            if full > 0 {
                let rest = left(room, size, slots);
                if rest.memory_mib > 0 {
                    *free.entry(rest).or_default() += full;
                }
            }
            count -= full * slots;
            let mut unused = bins - full;
            if unused > 0 && count > 0 {
                *free.entry(left(room, size, count)).or_default() += 1;
                unused -= 1;
                count = 0;
            }
            if unused > 0 {
                free.insert(room, unused);
            }
        }
    }
    u32::try_from(total).unwrap_or(u32::MAX)
}

#[test]
fn mixed_sizes_share_partial_hosts_without_splitting_a_guest() {
    let ram = |memory_mib| Resources {
        memory_mib,
        ..Resources::default()
    };
    let packed = |host, requests: Vec<(u64, u64)>| {
        packed(
            ram(host),
            requests
                .into_iter()
                .map(|(size, n)| (ram(size), n))
                .collect(),
        )
    };
    assert_eq!(packed(8, vec![(4, 1), (2, 1)]), 1);
    assert_eq!(packed(8, vec![(5, 3), (3, 2), (1, 3)]), 3);
    assert_eq!(packed(8, vec![(5, 3), (3, 2), (1, 4)]), 4);
    assert_eq!(packed(8, vec![(5, 3)]), 3);
    assert_eq!(packed(24, vec![(4, 256)]), 43);
}

#[test]
fn cpu_and_disk_must_fit_the_same_bin_as_memory() {
    let host = Resources {
        memory_mib: 24,
        cpu_millis: 4000,
        disk_mib: 60,
    };
    let guest = Resources {
        memory_mib: 4,
        cpu_millis: 2000,
        disk_mib: 10,
    };
    assert_eq!(packed(host, vec![(guest, 256)]), 128);
    assert_eq!(
        packed(
            host,
            vec![(
                Resources {
                    disk_mib: 31,
                    ..guest
                },
                256
            )]
        ),
        256
    );
    assert_eq!(
        packed(
            host,
            vec![
                (
                    Resources {
                        memory_mib: 20,
                        cpu_millis: 1000,
                        ..guest
                    },
                    1
                ),
                (
                    Resources {
                        cpu_millis: 3500,
                        ..guest
                    },
                    1
                ),
                (guest, 1)
            ]
        ),
        2
    );
}
