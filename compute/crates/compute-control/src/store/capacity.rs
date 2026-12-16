use super::CapacityNeed;
use std::collections::BTreeMap;

/// Older observations set an absolute floor, never an increment on a
/// newer one. Pack like-sized hosts together, largest guests first.
pub(super) fn combined_floor(counts: impl IntoIterator<Item = (CapacityNeed, u64)>) -> u32 {
    let mut groups = BTreeMap::<_, Vec<_>>::new();
    for (need, count) in counts {
        groups
            .entry((need.base, need.host_mib))
            .or_default()
            .push((need.memory_mib, count));
    }
    groups
        .into_iter()
        .map(|((base, host), mut requests)| {
            requests.sort_unstable_by(|a, b| b.cmp(a));
            base.saturating_add(packed(host, requests))
        })
        .max()
        .unwrap_or(0)
}

/// Best-fit decreasing. Track counts by remaining space, not one record
/// per VM. Identical guests and bins are consumed in batches.
fn packed(host: u64, requests: Vec<(u64, u64)>) -> u32 {
    let mut free = BTreeMap::<u64, u64>::new();
    let mut total = 0u64;
    for (size, mut count) in requests {
        if size == 0 || size > host {
            continue;
        }
        while count > 0 {
            let (room, bins) = if let Some((&room, &bins)) = free.range(size..).next() {
                free.remove(&room);
                (room, bins)
            } else {
                let new = count.div_ceil(host / size);
                total = total.saturating_add(new);
                (host, new)
            };
            let slots = room / size;
            let full = bins.min(count / slots);
            if full > 0 && room % size > 0 {
                *free.entry(room % size).or_default() += full;
            }
            count -= full * slots;
            let mut unused = bins - full;
            if unused > 0 && count > 0 {
                *free.entry(room - count * size).or_default() += 1;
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
    assert_eq!(packed(8, vec![(4, 1), (2, 1)]), 1);
    assert_eq!(packed(8, vec![(5, 3), (3, 2), (1, 3)]), 3);
    assert_eq!(packed(8, vec![(5, 3), (3, 2), (1, 4)]), 4);
    assert_eq!(packed(8, vec![(5, 3)]), 3);
    assert_eq!(packed(24, vec![(4, 256)]), 43);
}
