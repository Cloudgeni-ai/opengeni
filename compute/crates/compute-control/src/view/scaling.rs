//! Host shape evidence for scaling, distinct from transient free capacity.
use super::{Demand, Described, FULL_FOR, HostState, Known, Refused, View};
use crate::store::CapacityNeed;
use compute_fleet::Resources;

impl Known {
    pub(super) fn fits(&self, demand: &Demand) -> bool {
        let total = Resources {
            memory_mib: self.info.memory_mib,
            // Processor share can fall and recover without re-registration.
            // Placement checks free CPU separately against this live budget.
            cpu_millis: self.capacity.cpu_millis,
            disk_mib: self.info.disk_mib,
        };
        total.fits(demand.resources_on(self.info.profile == "nested"))
    }
}

// Learn only a budget every matching member can supply. A single larger
// outlier during a rollout is still usable but cannot justify repeated boots.
fn observed(config: Resources, info: &Described) -> Resources {
    let bound = |configured: u64, reported| {
        if configured == 0 {
            reported
        } else {
            configured.min(reported)
        }
    };
    Resources {
        memory_mib: config.memory_mib.min(info.memory_mib),
        cpu_millis: bound(config.cpu_millis, info.cpu_millis),
        disk_mib: bound(config.disk_mib, info.disk_mib),
    }
}

impl View {
    pub(crate) fn capacity_need(
        &self,
        prefix: &str,
        mut need: CapacityNeed,
        reach: &[String],
        nested: bool,
        demand: &Demand,
    ) -> Option<CapacityNeed> {
        let view = self.read();
        let discover = need.host.cpu_millis == 0 || need.host.disk_mib == 0 || !reach.is_empty();
        let mut shape = None;
        let mut live = 0u32;
        let members = view.hosts.iter().filter(|(_, host)| {
            host.state == HostState::Live && host.target.name.starts_with(prefix)
        });
        for (_, host) in members.clone() {
            live = live.saturating_add(1);
            if discover && (host.info.profile == "nested") == nested {
                if !reach.iter().all(|name| host.info.offers.contains(name)) {
                    return None;
                }
                let candidate = observed(shape.unwrap_or(need.host), &host.info);
                if !candidate.fits(need.guest) {
                    return None;
                }
                shape = Some(candidate);
            }
        }
        if discover {
            if live == 0 {
                // One absolute discovery floor across all replicas, even
                // when a whole burst arrives before the first registration.
                return Some(CapacityNeed {
                    base: 1,
                    ..CapacityNeed::default()
                });
            }
            need.host = shape?;
        }
        // Keep the observation independent of a particular refusal. A smaller
        // old VM cannot replace a packed bin, even if it fits one guest in it.
        need.base = live;
        need.pending = 0;
        for (id, host) in members {
            if host.capacity.sandboxes == 0
                && (host.info.profile == "nested") == nested
                && observed(need.host, &host.info) == need.host
                && (view.refuses(*id, &Refused::Place(*demand))
                    || view
                        .full
                        .get(id)
                        .and_then(|f| f.building_base)
                        .is_some_and(|at| at.elapsed() < FULL_FOR))
            {
                need.pending += 1;
            }
        }
        Some(need)
    }
}
