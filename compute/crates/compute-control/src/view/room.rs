//! Where there is room for a sandbox: placing it, and asking first.

use std::collections::HashSet;
use std::time::Duration;

use compute_fleet::{Demand, HostId, HostState, Placement};
use compute_protocol::host::Id;

use super::{Inner, Refused, Unplaced, View};
use crate::service::now_ms;

impl View {
    /// Places `demand`, reaching the offers named `reach` (its own
    /// `reach` is not read), on a live host not in `exclude`, and heard
    /// renewing within the view's `silent_after`, that has not just
    /// refused it as full ([`Self::refused`]), and books it there until
    /// the host next reports. Places nothing while this replica has read
    /// no host rows within `silent_after` ([`Unplaced::Blind`]). The names
    /// are numbered under the lock placement holds, as hosts' offers are.
    ///
    /// # Errors
    ///
    /// Why it placed nothing, which for a name no host it holds offers is
    /// [`Unplaced::Unoffered`].
    pub fn place(
        &self,
        demand: &Demand,
        reach: &[String],
        exclude: &HashSet<HostId>,
    ) -> Result<Placement, Unplaced> {
        let mut inner = self.write();
        let (placement, demand) =
            Self::choose(&mut inner, self.silent_after, demand, reach, exclude)?;
        inner.fleet.reserve(placement, &demand);
        Ok(placement)
    }

    /// Whether [`Self::place`] would place `demand` now, booking nothing:
    /// what a caller waiting for room checks.
    #[must_use]
    pub fn has_room(&self, demand: &Demand, reach: &[String], exclude: &HashSet<HostId>) -> bool {
        let mut inner = self.write();
        Self::choose(&mut inner, self.silent_after, demand, reach, exclude).is_ok()
    }

    /// The host that keeps a place for sandbox `id`, if it takes sandboxes.
    #[must_use]
    pub fn kept(&self, id: Id) -> Option<HostId> {
        let inner = self.read();
        let now = now_ms();
        inner
            .arriving
            .iter()
            .find(|(host, places)| {
                places
                    .iter()
                    .any(|place| place.sandbox == id && place.until_ms > now)
                    && (inner.hosts.get(host)).is_some_and(|known| known.state == HostState::Live)
            })
            .map(|(host, _)| *host)
    }

    /// Whether `host` was heard renewing within the view's `silent_after`,
    /// by host rows no older than that.
    #[must_use]
    pub fn heard(&self, host: HostId) -> bool {
        let inner = self.read();
        let lately = |at: std::time::Instant| at.elapsed() <= self.silent_after;
        inner.read_at.is_some_and(lately)
            && (inner.heard.get(&host)).is_some_and(|(_, at)| lately(*at))
    }

    /// A host outside `exclude` that could take `demand`, reaching `reach`,
    /// at once by what it last reported and the places it keeps, booking
    /// nothing: where to ask for a place to be kept.
    #[must_use]
    pub fn fitting(
        &self,
        demand: &Demand,
        reach: &[String],
        exclude: &HashSet<HostId>,
    ) -> Option<HostId> {
        let mut inner = self.write();
        let inner = &mut *inner;
        if (inner.read_at).is_none_or(|at| at.elapsed() > self.silent_after) {
            return None;
        }
        let demand = Demand {
            reach: inner.reach(reach).ok()?,
            ..*demand
        };
        let mut exclude = exclude.clone();
        exclude.extend(Self::passed(inner, self.silent_after, &demand));
        (inner.fleet.place_now(&demand, &exclude, &mut inner.rng)).map(|placement| placement.host)
    }

    /// Where [`Self::place`] would place `demand`, and the demand with its
    /// reach numbered.
    fn choose(
        inner: &mut Inner,
        silent_after: Duration,
        demand: &Demand,
        reach: &[String],
        exclude: &HashSet<HostId>,
    ) -> Result<(Placement, Demand), Unplaced> {
        match inner.read_at.map(|at| at.elapsed()) {
            Some(since) if since <= silent_after => {}
            since => return Err(Unplaced::Blind(since)),
        }
        let demand = Demand {
            reach: inner.reach(reach)?,
            ..*demand
        };
        let passed = Self::passed(inner, silent_after, &demand);
        let placement = if passed.is_empty() {
            inner.fleet.place(&demand, exclude, &mut inner.rng)
        } else {
            let mut exclude = exclude.clone();
            exclude.extend(passed);
            inner.fleet.place(&demand, &exclude, &mut inner.rng)
        }
        .ok_or(Unplaced::NoRoom)?;
        Ok((placement, demand))
    }

    /// Whether a host outside `exclude` that [`Self::place`] may choose
    /// could take `demand`, reaching `reach`, at once by what it last
    /// reported, booking nothing. Unlike [`Self::has_room`], a host whose
    /// memory could hold it only once it makes room does not count.
    #[must_use]
    pub fn has_room_now(
        &self,
        demand: &Demand,
        reach: &[String],
        exclude: &HashSet<HostId>,
    ) -> bool {
        let mut inner = self.write();
        let inner = &mut *inner;
        if inner
            .read_at
            .is_none_or(|at| at.elapsed() > self.silent_after)
        {
            return false;
        }
        let Ok(reach) = inner.reach(reach) else {
            return false;
        };
        let demand = Demand { reach, ..*demand };
        let mut exclude = exclude.clone();
        exclude.extend(Self::passed(inner, self.silent_after, &demand));
        inner.fleet.fits_now(&demand, &exclude)
    }

    /// The hosts placement passes over for `demand`: those not heard
    /// renewing within `silent_after`, those whose total resources cannot
    /// fit it even after relief, those that just refused it as full, and
    /// those that keep places for others and have no room beside them.
    fn passed(inner: &Inner, silent_after: Duration, demand: &Demand) -> Vec<HostId> {
        let refused = Refused::Place(*demand);
        inner
            .heard
            .iter()
            .filter(|(id, (_, at))| {
                at.elapsed() > silent_after
                    || inner.hosts.get(id).is_some_and(|host| !host.fits(demand))
            })
            .map(|(host, _)| *host)
            .chain(
                inner
                    .full
                    .keys()
                    .copied()
                    .filter(|host| inner.refuses(*host, &refused)),
            )
            .chain(
                (inner.arriving.keys().copied())
                    .filter(|host| !inner.fleet.host_fits_now(*host, demand)),
            )
            .collect()
    }
}
