//! The fleet's pointers in memory (see [`crate::store::Store`]). Every
//! write, import and registration happens under the store's one lock, so
//! they take turns.

use std::collections::BTreeMap;
use std::str::FromStr as _;

use compute_fleet::{HostId, HostState, Stamp};
use compute_protocol::host::{Id, ImageId};

use super::{Inner, MemoryStore};
use crate::store::{Found, Import, Imported, PointerRow};

/// The fleet's pointers, by name, and whether they were imported.
#[derive(Debug, Default)]
pub(super) struct Pointers {
    rows: BTreeMap<String, PointerRow>,
    /// The last version given.
    version: i64,
    imported: Option<Imported>,
    /// When each last pointed at a new copy, in milliseconds since the
    /// Unix epoch.
    saved: BTreeMap<String, u64>,
}

impl Pointers {
    fn next(&mut self) -> i64 {
        self.version += 1;
        self.version
    }
}

impl MemoryStore {
    /// Counts a read of pointer `name` ([`MemoryStore::pointer_reads`]).
    pub(super) fn read_pointer(&self, name: &str) {
        *self
            .calls
            .pointer_reads
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .entry(name.to_owned())
            .or_default() += 1;
    }
}

impl Inner {
    /// Sandbox `id`'s owner and its pointer, under the one lock.
    pub(super) fn sandbox_pointer(&self, id: Id) -> Option<(Option<HostId>, Option<PointerRow>)> {
        let owner = self.sandboxes.get(&id)?.ownership.owner;
        Some((owner, self.pointer(&id.to_string())))
    }

    /// As [`Inner::write_pointer`], only while sandbox `name` is `host`'s
    /// under `owner`'s epoch.
    pub(super) fn write_held_pointer(
        &mut self,
        name: &str,
        host: HostId,
        owner: Stamp,
        pointer: &[u8],
        on: Option<i64>,
    ) -> Option<i64> {
        let row = self.sandboxes.get(&name.parse::<Id>().ok()?)?;
        if row.ownership.owner != Some(host) || row.ownership.epoch != owner.epoch {
            return None;
        }
        self.write_pointer(name, owner, pointer, on)
    }

    /// Whether a host that does or does not keep its pointers in the
    /// service (`in_service`) is outdated: one that does not, once the
    /// fleet's pointers are imported.
    pub(super) fn outdated(&self, in_service: bool) -> bool {
        !in_service && self.pointers.imported.is_some()
    }

    pub(super) fn pointer(&self, name: &str) -> Option<PointerRow> {
        self.pointers.rows.get(name).cloned()
    }

    pub(super) fn write_pointer(
        &mut self,
        name: &str,
        owner: Stamp,
        pointer: &[u8],
        on: Option<i64>,
    ) -> Option<i64> {
        let kept = self.pointers.rows.get(name);
        if kept.map(|row| row.version) != on {
            return None;
        }
        if !pointer.is_empty() && kept.is_none_or(|row| row.pointer != pointer) {
            self.pointers
                .saved
                .insert(name.to_owned(), crate::service::now_ms());
        }
        let version = self.pointers.next();
        self.pointers.rows.insert(
            name.to_owned(),
            PointerRow {
                owner,
                pointer: pointer.to_vec(),
                version,
            },
        );
        Some(version)
    }

    /// When pointer `name` last pointed at a new copy, if it did.
    pub(super) fn saved_ms(&self, name: &str) -> Option<u64> {
        self.pointers.saved.get(name).copied()
    }

    /// The images a pointer that is not emptied names (`rootfs-` and the
    /// image's id), of the pointers that last pointed at a new copy before
    /// `before_ms` or at a time not known.
    pub(super) fn stored_images(&self, before_ms: u64) -> Vec<ImageId> {
        self.pointers
            .rows
            .iter()
            .filter(|(name, row)| {
                !row.pointer.is_empty() && self.saved_ms(name).is_none_or(|saved| saved < before_ms)
            })
            .filter_map(|(name, _)| ImageId::from_str(name.strip_prefix("rootfs-")?).ok())
            .collect()
    }

    pub(super) fn pointer_names(&self) -> Vec<String> {
        self.pointers.rows.keys().cloned().collect()
    }

    pub(super) fn pointers_imported(&self) -> Option<Imported> {
        self.pointers.imported.clone()
    }

    pub(super) fn adopt_pointers(&mut self, found: &[Found]) -> usize {
        let mut kept = 0;
        for found in found {
            if self.pointers.rows.contains_key(&found.name) {
                continue;
            }
            let version = self.pointers.next();
            self.pointers.rows.insert(
                found.name.clone(),
                PointerRow {
                    owner: found.owner,
                    pointer: found.pointer.clone(),
                    version,
                },
            );
            kept += 1;
        }
        kept
    }

    pub(super) fn import_pointers(
        &mut self,
        found: &[Found],
        from: &str,
        at_ms: u64,
        seen: u64,
    ) -> Import {
        if let Some(imported) = &self.pointers.imported {
            return Import::Done(imported.clone());
        }
        let waiting: Vec<String> = self
            .hosts
            .values()
            .filter(|host| {
                !host.row.capacity.pointers_in_service
                    && (host.row.state != HostState::Lost || host.row.changed > seen)
            })
            .map(|host| host.row.info.name.clone())
            .collect();
        if !waiting.is_empty() {
            return Import::Waiting(waiting);
        }
        self.adopt_pointers(found);
        let imported = Imported {
            at_ms,
            from: from.to_owned(),
        };
        self.pointers.imported = Some(imported.clone());
        Import::Done(imported)
    }
}
