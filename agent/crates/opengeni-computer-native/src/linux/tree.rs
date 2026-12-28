//! Reading an application's accessibility tree, and finding the element a target names.

use crate::{
    NativeAdapterError, NativeAdapterErrorCode, NativeAdapterResult, NativeTarget, NativeTargetKind,
};
use atspi::events::{
    CacheEvents, DocumentEvents, FocusEvents, KeyboardEvents, MouseEvents, ObjectEvents,
    TerminalEvents, WindowEvents,
};
use atspi::proxy::cache::CacheProxy;
use atspi::{AccessibilityConnection, CacheItem, LegacyCacheItem, ObjectRefOwned, Role, State};
use futures::stream::{self, StreamExt as _};
use opengeni_agent_platform::LinuxDesktop;
use std::collections::{BTreeMap, BTreeSet, VecDeque};
use std::future::Future;
use std::sync::atomic::Ordering;

use super::windows::correlate_x11_window;
use super::{
    driver_error, first_nonempty, stable_digest, target_kind_prefix, target_kind_rank, timed,
    AtspiComputerAdapter, CachedApplicationSnapshot, TargetLocator, TargetRecord, CACHE_TIMEOUT,
    MAX_APPLICATION_SNAPSHOTS, MAX_CACHE_ITEMS, MAX_ENRICH_CONCURRENCY,
    TREE_ACTIVATION_SETTLE_DELAYS,
};

pub(super) async fn register_semantic_events(connection: &AccessibilityConnection) -> bool {
    // A reused application snapshot is safe only while every event family that
    // can change its semantic tree, focus, text, or window topology is active.
    // Registration is all-or-nothing: a partial listener falls back to fresh
    // AT-SPI snapshots rather than risking stale controls.
    let cache = connection.register_event::<CacheEvents>().await;
    let document = connection.register_event::<DocumentEvents>().await;
    let focus = connection.register_event::<FocusEvents>().await;
    let keyboard = connection.register_event::<KeyboardEvents>().await;
    let mouse = connection.register_event::<MouseEvents>().await;
    let object = connection.register_event::<ObjectEvents>().await;
    let terminal = connection.register_event::<TerminalEvents>().await;
    let window = connection.register_event::<WindowEvents>().await;
    cache.is_ok()
        && document.is_ok()
        && focus.is_ok()
        && keyboard.is_ok()
        && mouse.is_ok()
        && object.is_ok()
        && terminal.is_ok()
        && window.is_ok()
}

impl AtspiComputerAdapter {
    pub(super) async fn cache_items(&self) -> NativeAdapterResult<Vec<CacheItem>> {
        let registry_root = self
            .accessibility()?
            .root_accessible_on_registry()
            .await
            .map_err(|error| driver_error("construct AT-SPI registry root", error))?;
        let application_roots = cache_call(registry_root.get_children())
            .await
            .map_err(|error| driver_error("enumerate AT-SPI applications", error))?;
        let snapshots = stream::iter(
            application_roots
                .into_iter()
                .map(|root| async move { self.application_cache(&root).await }),
        )
        .buffer_unordered(MAX_ENRICH_CONCURRENCY)
        .collect::<Vec<_>>()
        .await;
        let mut items = Vec::new();
        for snapshot in snapshots {
            // Application accessibility roots are independently ephemeral.
            // Chromium renderers and short-lived dialogs routinely disappear
            // between registry enumeration and cache traversal. One stale app
            // must not make the desktop screen or every other app unavailable.
            let Ok(snapshot) = snapshot else {
                continue;
            };
            items.extend(snapshot);
            if items.len() > MAX_CACHE_ITEMS {
                return Err(NativeAdapterError::definite(
                    NativeAdapterErrorCode::DriverFailed,
                    "AT-SPI cache exceeds the native snapshot envelope",
                    true,
                ));
            }
        }
        Ok(items)
    }

    pub(super) async fn application_cache(
        &self,
        root: &ObjectRefOwned,
    ) -> NativeAdapterResult<Vec<CacheItem>> {
        let cache_key = object_key(root)?;
        let start_generation = self.semantic_generation.load(Ordering::Acquire);
        if self.semantic_event_cache.load(Ordering::Acquire) {
            let snapshots = self.application_snapshots.read().await;
            if let Some(snapshot) = snapshots
                .get(&cache_key)
                .filter(|snapshot| snapshot.generation == start_generation)
            {
                return Ok(snapshot.items.clone());
            }
        }
        let mut items = self.read_application_items(root).await?;
        if dormant_application_tree(&items) && self.claim_tree_activation(&cache_key).await {
            self.wake_application_tree(&items).await;
            for delay in TREE_ACTIVATION_SETTLE_DELAYS {
                tokio::time::sleep(delay).await;
                if let Ok(woken) = self.read_application_items(root).await {
                    items = woken;
                    if !dormant_application_tree(&items) {
                        break;
                    }
                }
            }
        }
        if self.semantic_event_cache.load(Ordering::Acquire)
            && self.semantic_generation.load(Ordering::Acquire) == start_generation
        {
            let mut snapshots = self.application_snapshots.write().await;
            snapshots.retain(|_, snapshot| snapshot.generation == start_generation);
            if snapshots.len() >= MAX_APPLICATION_SNAPSHOTS && !snapshots.contains_key(&cache_key) {
                snapshots.clear();
            }
            snapshots.insert(
                cache_key,
                CachedApplicationSnapshot {
                    generation: start_generation,
                    items: items.clone(),
                },
            );
        }
        Ok(items)
    }

    pub(super) async fn read_application_items(
        &self,
        root: &ObjectRefOwned,
    ) -> NativeAdapterResult<Vec<CacheItem>> {
        let proxy = CacheProxy::builder(self.accessibility()?.connection())
            .destination(root.name().ok_or_else(null_object)?.clone())
            .map_err(|error| driver_error("construct application cache destination", error))?
            .build()
            .await
            .map_err(|error| driver_error("construct application cache proxy", error));
        let cached = match proxy {
            Ok(proxy) => match cache_call(proxy.get_items()).await {
                Ok(items) => Ok(items),
                Err(error) if is_signature_mismatch(&error) => cache_call(proxy.get_legacy_items())
                    .await
                    .map_err(|error| driver_error("read legacy application AT-SPI cache", error))
                    .and_then(convert_legacy_cache),
                Err(error) => Err(driver_error("read application AT-SPI cache", error)),
            },
            Err(error) => Err(error),
        };
        match cached {
            Ok(items) if !items.is_empty() && cache_snapshot_complete(&items) => Ok(items),
            Ok(_) | Err(_) => self.crawl_application(root).await,
        }
    }

    /// Records one wake attempt per application root, so a genuinely empty
    /// window costs the settle delay once rather than on every observation.
    pub(super) async fn claim_tree_activation(&self, cache_key: &str) -> bool {
        let mut activated = self.activated_applications.lock().await;
        if activated.len() >= MAX_APPLICATION_SNAPSHOTS {
            activated.clear();
        }
        activated.insert(cache_key.to_owned())
    }

    /// Querying a top-level frame's attributes is the assistive-client
    /// signal that makes Chromium and Electron build their accessibility tree.
    pub(super) async fn wake_application_tree(&self, items: &[CacheItem]) {
        let mut frames = Vec::new();
        for item in items {
            if is_top_level_window_role(item.role) {
                frames.push(item.object.clone());
            }
        }
        for frame in frames {
            if let Ok(proxy) = self.accessible_proxy(&frame).await {
                let _ = timed(proxy.get_attributes()).await;
            }
        }
    }

    pub(super) fn invalidate_semantic_cache(&self) {
        self.semantic_generation.fetch_add(1, Ordering::AcqRel);
    }

    pub(super) async fn crawl_application(
        &self,
        root: &ObjectRefOwned,
    ) -> NativeAdapterResult<Vec<CacheItem>> {
        let mut pending = VecDeque::from([root.clone()]);
        let mut visited = BTreeSet::new();
        let mut items = Vec::new();
        while !pending.is_empty() {
            let mut batch = Vec::with_capacity(MAX_ENRICH_CONCURRENCY);
            while batch.len() < MAX_ENRICH_CONCURRENCY {
                let Some(object) = pending.pop_front() else {
                    break;
                };
                let key = object_key(&object)?;
                if visited.insert(key) {
                    batch.push(object);
                }
            }
            let crawled = stream::iter(
                batch
                    .into_iter()
                    .map(|object| async move { self.crawl_accessible(root, &object).await }),
            )
            .buffer_unordered(MAX_ENRICH_CONCURRENCY)
            .collect::<Vec<_>>()
            .await;
            for result in crawled {
                let (item, children) = result?;
                items.push(item);
                pending.extend(children);
                if items.len() + pending.len() > 10_000 {
                    return Err(NativeAdapterError::definite(
                        NativeAdapterErrorCode::DriverFailed,
                        "AT-SPI application traversal exceeds the semantic node envelope",
                        true,
                    ));
                }
            }
        }
        Ok(items)
    }

    pub(super) async fn crawl_accessible(
        &self,
        app: &ObjectRefOwned,
        object: &ObjectRefOwned,
    ) -> NativeAdapterResult<(CacheItem, Vec<ObjectRefOwned>)> {
        let proxy = self.accessible_proxy(object).await?;
        let (parent, index, children, ifaces, role, name, states) = futures::join!(
            timed(proxy.parent()),
            timed(proxy.get_index_in_parent()),
            timed(proxy.get_children()),
            timed(proxy.get_interfaces()),
            timed(proxy.get_role()),
            timed(proxy.name()),
            timed(proxy.get_state()),
        );
        let parent = parent.map_err(|error| driver_error("read AT-SPI parent", error))?;
        let index = index.map_err(|error| driver_error("read AT-SPI child index", error))?;
        let children = children.map_err(|error| driver_error("read AT-SPI children", error))?;
        let ifaces = ifaces.map_err(|error| driver_error("read AT-SPI interfaces", error))?;
        let role = role.map_err(|error| driver_error("read AT-SPI role", error))?;
        let name = name.map_err(|error| driver_error("read AT-SPI name", error))?;
        let states = states.map_err(|error| driver_error("read AT-SPI states", error))?;
        let child_count = i32::try_from(children.len()).map_err(|_| {
            NativeAdapterError::definite(
                NativeAdapterErrorCode::DriverFailed,
                "AT-SPI child count exceeds its native range",
                true,
            )
        })?;
        Ok((
            CacheItem {
                object: object.clone(),
                app: app.clone(),
                parent,
                index,
                children: child_count,
                ifaces,
                short_name: role.to_string(),
                role,
                name,
                states,
            },
            children,
        ))
    }

    pub(super) async fn target_records(
        &self,
        items: &[CacheItem],
    ) -> NativeAdapterResult<Vec<TargetRecord>> {
        let candidates: Vec<CacheItem> = items
            .iter()
            .filter(|item| is_target_role(item.role))
            .cloned()
            .collect();
        let enriched = stream::iter(candidates.into_iter().map(|item| async move {
            let key = object_key(&item.object)?;
            let identifier = self.accessible_identifier(&item.object).await;
            let bounds = self.component_bounds(&item.object, item.ifaces).await;
            let process_id = self.process_id(&item.object).await;
            let kind = if item.role == Role::Application {
                NativeTargetKind::App
            } else {
                NativeTargetKind::Window
            };
            let title = first_nonempty(&[&item.name, &item.short_name])
                .unwrap_or_else(|| item.role.to_string());
            let target_id = format!("{}:{}", target_kind_prefix(kind), stable_digest(&key));
            let generation_source = format!(
                "{}\0{}\0{}",
                key,
                process_id.map_or_else(String::new, |pid| pid.to_string()),
                identifier.as_deref().unwrap_or("")
            );
            Ok::<_, NativeAdapterError>(TargetRecord {
                key,
                x11_window: None,
                target: NativeTarget {
                    id: target_id,
                    target_generation: format!("g_{}", stable_digest(&generation_source)),
                    kind,
                    application_id: identifier,
                    process_id,
                    title,
                    bounds,
                    focused: item.states.contains(State::Focused)
                        || item.states.contains(State::Active),
                },
            })
        }))
        .buffer_unordered(MAX_ENRICH_CONCURRENCY)
        .collect::<Vec<_>>()
        .await;
        // A single malformed/stale AT-SPI object is not authority to hide the
        // rest of the desktop. A direct observation of that target will still
        // return its precise stale/not-found error.
        let mut records: Vec<TargetRecord> = enriched.into_iter().filter_map(Result::ok).collect();
        let windows = if let Some(desktop) = &self.desktop {
            desktop.windows().await.unwrap_or_default()
        } else {
            Vec::new()
        };
        for record in &mut records {
            record.x11_window = correlate_x11_window(&record.target, &windows);
        }
        // AT-SPI exposes many nested Role::Frame objects inside Chromium and
        // other complex applications. They are semantic children, not desktop
        // windows. Surface only frames/windows that correlate to a real X11
        // window; applications remain available as semantic roots.
        records.retain(|record| {
            record.target.kind == NativeTargetKind::App || record.x11_window.is_some()
        });
        records.sort_by(|left, right| {
            target_kind_rank(left.target.kind)
                .cmp(&target_kind_rank(right.target.kind))
                .then_with(|| left.target.title.cmp(&right.target.title))
                .then_with(|| left.target.id.cmp(&right.target.id))
        });
        Ok(records)
    }

    pub(super) async fn load_target(
        &self,
        target_id: &str,
    ) -> NativeAdapterResult<(TargetRecord, Vec<CacheItem>)> {
        if let Some(locator) = self.target_locators.read().await.get(target_id).cloned() {
            if let Ok(items) = self.application_cache(&locator.application_root).await {
                if let Some(target) = self.refresh_target(locator.record, &items).await {
                    return Ok((target, items));
                }
            }
        }
        let items = self.cache_items().await?;
        let records = self.target_records(&items).await?;
        self.replace_target_locators(&records, &items).await?;
        let target = records
            .into_iter()
            .find(|record| record.target.id == target_id)
            .ok_or_else(|| self.missing_target())?;
        Ok((target, items))
    }

    /// A target that is gone. When the desktop's login session is no longer
    /// the one on the screen, its screen and windows are gone for that
    /// reason, which is the one worth saying.
    pub(super) fn missing_target(&self) -> NativeAdapterError {
        if let Some(reason) = self
            .desktop
            .as_ref()
            .and_then(LinuxDesktop::session_unavailable_reason)
        {
            return NativeAdapterError::unavailable(
                format!("this Linux desktop cannot be seen or controlled: {reason}"),
                true,
            );
        }
        NativeAdapterError::definite(
            NativeAdapterErrorCode::TargetNotFound,
            "AT-SPI target no longer exists",
            true,
        )
    }

    /// Refresh one previously resolved target from its coherent application
    /// cache. This avoids re-enriching every nested Chromium frame on each
    /// observation while still re-reading the exact target bounds and X11
    /// correlation. A missing or uncorrelated target falls back to the full
    /// discovery path in `load_target`.
    pub(super) async fn refresh_target(
        &self,
        mut record: TargetRecord,
        items: &[CacheItem],
    ) -> Option<TargetRecord> {
        let item = items
            .iter()
            .find(|item| object_key(&item.object).ok().as_ref() == Some(&record.key))?;
        record.target.title = first_nonempty(&[&item.name, &item.short_name])
            .unwrap_or_else(|| item.role.to_string());
        record.target.focused =
            item.states.contains(State::Focused) || item.states.contains(State::Active);
        record.target.bounds = self.component_bounds(&item.object, item.ifaces).await;
        record.target.process_id = self.process_id(&item.object).await;
        record.target.application_id = self.accessible_identifier(&item.object).await;
        let generation_source = format!(
            "{}\0{}\0{}",
            record.key,
            record
                .target
                .process_id
                .map_or_else(String::new, |pid| pid.to_string()),
            record.target.application_id.as_deref().unwrap_or("")
        );
        record.target.target_generation = format!("g_{}", stable_digest(&generation_source));
        if record.target.kind == NativeTargetKind::Window {
            let windows = self.desktop.as_ref()?.windows().await.ok()?;
            record.x11_window = correlate_x11_window(&record.target, &windows);
            record.x11_window.as_ref()?;
        }
        Some(record)
    }

    pub(super) async fn replace_target_locators(
        &self,
        records: &[TargetRecord],
        items: &[CacheItem],
    ) -> NativeAdapterResult<()> {
        let mut by_key = BTreeMap::new();
        for item in items {
            if let Ok(key) = object_key(&item.object) {
                by_key.insert(key, item);
            }
        }
        let mut locators = BTreeMap::new();
        for record in records {
            let mut key = record.key.clone();
            let mut visited = BTreeSet::new();
            while visited.insert(key.clone()) {
                let Some(item) = by_key.get(&key) else {
                    break;
                };
                if item.role == Role::Application {
                    locators.insert(
                        record.target.id.clone(),
                        TargetLocator {
                            application_root: item.object.clone(),
                            record: record.clone(),
                        },
                    );
                    break;
                }
                if item.parent.is_null() {
                    break;
                }
                let Ok(parent_key) = object_key(&item.parent) else {
                    break;
                };
                key = parent_key;
            }
        }
        *self.target_locators.write().await = locators;
        Ok(())
    }
}

pub(super) fn descendant_keys(
    root: &str,
    items: &[CacheItem],
) -> NativeAdapterResult<BTreeSet<String>> {
    let mut children = BTreeMap::<String, Vec<String>>::new();
    for item in items {
        if item.parent.is_null() {
            continue;
        }
        children
            .entry(object_key(&item.parent)?)
            .or_default()
            .push(object_key(&item.object)?);
    }
    let mut selected = BTreeSet::new();
    let mut pending = VecDeque::from([root.to_string()]);
    while let Some(key) = pending.pop_front() {
        if !selected.insert(key.clone()) {
            continue;
        }
        if selected.len() > 10_000 {
            return Err(NativeAdapterError::definite(
                NativeAdapterErrorCode::DriverFailed,
                "AT-SPI target tree exceeds the semantic node envelope",
                true,
            ));
        }
        pending.extend(children.get(&key).into_iter().flatten().cloned());
    }
    Ok(selected)
}

pub(super) fn cache_snapshot_complete(items: &[CacheItem]) -> bool {
    let mut observed_children = BTreeMap::<String, usize>::new();
    for item in items {
        if item.parent.is_null() {
            continue;
        }
        let Ok(parent) = object_key(&item.parent) else {
            return false;
        };
        *observed_children.entry(parent).or_default() += 1;
    }
    items.iter().all(|item| {
        item.children >= 0
            && usize::try_from(item.children).is_ok_and(|expected| {
                object_key(&item.object)
                    .is_ok_and(|key| observed_children.get(&key).copied().unwrap_or(0) == expected)
            })
    })
}

pub(super) fn convert_legacy_cache(
    items: Vec<LegacyCacheItem>,
) -> NativeAdapterResult<Vec<CacheItem>> {
    let mut child_indices = BTreeMap::<String, i32>::new();
    for item in &items {
        for (index, child) in item.children.iter().enumerate() {
            let index = i32::try_from(index).map_err(|_| {
                NativeAdapterError::definite(
                    NativeAdapterErrorCode::DriverFailed,
                    "legacy AT-SPI child index exceeds its native range",
                    true,
                )
            })?;
            child_indices.insert(object_key(child)?, index);
        }
    }
    items
        .into_iter()
        .map(|item| {
            let key = object_key(&item.object)?;
            let children = i32::try_from(item.children.len()).map_err(|_| {
                NativeAdapterError::definite(
                    NativeAdapterErrorCode::DriverFailed,
                    "legacy AT-SPI child count exceeds its native range",
                    true,
                )
            })?;
            Ok(CacheItem {
                object: item.object,
                app: item.app,
                parent: item.parent,
                index: child_indices.get(&key).copied().unwrap_or(-1),
                children,
                ifaces: item.ifaces,
                short_name: item.short_name,
                role: item.role,
                name: item.name,
                states: item.states,
            })
        })
        .collect()
}

pub(super) fn is_target_role(role: Role) -> bool {
    matches!(
        role,
        Role::Application | Role::Frame | Role::Window | Role::Dialog
    )
}

pub(super) fn is_top_level_window_role(role: Role) -> bool {
    matches!(role, Role::Frame | Role::Window | Role::Dialog)
}

pub(super) fn dormant_application_tree(items: &[CacheItem]) -> bool {
    dormant_tree_shape(items.iter().map(|item| (item.role, item.children)))
}

/// An application whose snapshot is only its root plus top-level windows
/// without any children has registered with AT-SPI but not built its tree.
pub(super) fn dormant_tree_shape(nodes: impl IntoIterator<Item = (Role, i32)>) -> bool {
    let mut windows = 0_usize;
    for (role, children) in nodes {
        if is_top_level_window_role(role) && children == 0 {
            windows += 1;
        } else if role != Role::Application {
            return false;
        }
    }
    windows > 0
}

pub(super) fn object_key(object: &ObjectRefOwned) -> NativeAdapterResult<String> {
    let name = object.name_as_str().ok_or_else(null_object)?;
    Ok(format!("{name}\0{}", object.path_as_str()))
}

pub(super) fn null_object() -> NativeAdapterError {
    NativeAdapterError::definite(
        NativeAdapterErrorCode::DriverFailed,
        "AT-SPI returned a null accessible object",
        true,
    )
}

pub(super) async fn cache_call<T>(
    future: impl Future<Output = atspi::zbus::Result<T>>,
) -> atspi::zbus::Result<T> {
    match tokio::time::timeout(CACHE_TIMEOUT, future).await {
        Ok(result) => result,
        Err(_) => Err(atspi::zbus::Error::Failure(
            "AT-SPI cache snapshot timed out".to_string(),
        )),
    }
}

pub(super) fn is_signature_mismatch(error: &atspi::zbus::Error) -> bool {
    matches!(
        error,
        atspi::zbus::Error::Variant(zvariant::Error::SignatureMismatch(_, _))
    )
}
