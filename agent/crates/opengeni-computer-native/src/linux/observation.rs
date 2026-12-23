//! Observing a target: its nodes, their details and their proxies.

use crate::{
    NativeAdapterError, NativeAdapterErrorCode, NativeAdapterResult, NativeNodeMetadata,
    NativeNodeValue, NativeObservation, NativeRect, NativeRedactedValue, NativeRedactionReason,
    NativeSemanticPlatform, NativeTargetKind, RawSemanticNode, SemanticSnapshotIndex,
};
use atspi::proxy::accessible::AccessibleProxy;
use atspi::proxy::action::ActionProxy;
use atspi::proxy::component::ComponentProxy;
use atspi::proxy::editable_text::EditableTextProxy;
use atspi::proxy::selection::SelectionProxy;
use atspi::proxy::text::TextProxy;
use atspi::proxy::value::ValueProxy;
use atspi::{CacheItem, CoordType, Interface, InterfaceSet, ObjectRefOwned, Role, State};
use futures::stream::{self, StreamExt as _};
use serde_json::json;
use std::collections::{BTreeMap, BTreeSet};
use std::time::Instant;

use super::tree::{descendant_keys, is_target_role, null_object, object_key};
use super::windows::same_window_placement;
use super::{
    driver_error, first_nonempty, timed, AtspiComputerAdapter, FrameFence, ObjectRecord,
    ObservationAdmission, StoredObservation, TargetRecord, WindowFocusFence,
    MAX_DETAILED_ENRICHMENT_NODES, MAX_ENRICH_CONCURRENCY,
};

impl AtspiComputerAdapter {
    // Keep the admitted observation, immutable window fence and stored
    // semantic snapshot in the same ordered publication sequence.
    #[allow(clippy::too_many_lines)]
    pub(super) async fn observe_target(
        &self,
        target: TargetRecord,
        items: Vec<CacheItem>,
        admission: ObservationAdmission,
    ) -> NativeAdapterResult<NativeObservation> {
        let application_root = items
            .iter()
            .find(|item| object_key(&item.object).is_ok_and(|key| key == target.key))
            .map(|item| item.app.clone());
        let descendants = descendant_keys(&target.key, &items)?;
        let selected: Vec<CacheItem> = items
            .into_iter()
            .filter(|item| object_key(&item.object).is_ok_and(|key| descendants.contains(&key)))
            .collect();
        let detailed = selected.len() <= MAX_DETAILED_ENRICHMENT_NODES;
        let enriched = stream::iter(
            selected
                .into_iter()
                .map(|item| async move { self.enrich_node(item, detailed).await }),
        )
        .buffer_unordered(MAX_ENRICH_CONCURRENCY)
        .collect::<Vec<_>>()
        .await;
        let pairs = enriched
            .into_iter()
            .collect::<NativeAdapterResult<Vec<_>>>()?;
        let mut raw_nodes = Vec::with_capacity(pairs.len());
        let mut objects = BTreeMap::new();
        for (raw, object) in pairs {
            objects.insert(raw.key.clone(), object);
            raw_nodes.push(raw);
        }
        let observation_id = format!("o_{}_{}", self.incarnation.simple(), admission.sequence);
        let snapshot = SemanticSnapshotIndex::build(
            observation_id.clone(),
            std::slice::from_ref(&target.key),
            raw_nodes,
        )?;
        let focused_ref = find_focused_ref(snapshot.roots());
        let frame_id = self
            .captured_frames
            .read()
            .await
            .latest(&target.target.id)
            .and_then(FrameFence::window)
            .filter(|frame| {
                frame.target_generation == target.target.target_generation
                    && target
                        .x11_window
                        .as_ref()
                        .is_some_and(|window| same_window_placement(&frame.window, window))
            })
            .map(|frame| frame.frame_id.clone());
        let observation = NativeObservation {
            observation_id,
            target: target.target.clone(),
            frame_id,
            roots: snapshot.roots().to_vec(),
            node_count: snapshot.node_count(),
            focused_ref,
            changed_regions: Vec::new(),
        };
        let window_focus = if target.target.kind == NativeTargetKind::Window {
            application_root.zip(objects.get(&target.key).cloned()).map(
                |(application_root, root)| WindowFocusFence {
                    target: target.clone(),
                    application_root,
                    root,
                },
            )
        } else {
            None
        };
        let mut latest = self.latest.write().await;
        if latest
            .get(&target.target.id)
            .is_some_and(|stored| stored.admission_sequence > admission.sequence)
        {
            return Err(NativeAdapterError::definite(
                NativeAdapterErrorCode::ObservationStale,
                "a newer observation of this target already completed",
                true,
            ));
        }
        let mut fences = self.window_input_fences.write().await;
        if let Some(fence) = &window_focus {
            fences.remember(
                fence.input_identity(),
                observation.observation_id.clone(),
                fence.clone(),
                admission.started_at,
                Instant::now(),
            );
        } else {
            fences.forget_target(&target.target.id);
        }
        latest.insert(
            target.target.id,
            StoredObservation {
                admission_sequence: admission.sequence,
                target_generation: target.target.target_generation,
                target_key: target.key,
                target_kind: target.target.kind,
                window_focus,
                snapshot,
                objects,
            },
        );
        Ok(observation)
    }

    pub(super) async fn enrich_node(
        &self,
        item: CacheItem,
        detailed: bool,
    ) -> NativeAdapterResult<(RawSemanticNode, ObjectRecord)> {
        let key = object_key(&item.object)?;
        let parent_key = if item.parent.is_null() {
            None
        } else {
            Some(object_key(&item.parent)?)
        };
        // The AT-SPI cache is the coherent observation snapshot. Re-querying
        // every cached Chromium node for descriptions, bounds and text creates
        // hundreds of synchronous calls into the browser and can terminate the
        // native accessibility bridge. Keep observation cache-only; actions
        // resolve the retained native object and use its typed interface.
        let interactive = item.ifaces.contains(Interface::Action)
            || item.ifaces.contains(Interface::EditableText)
            || item.ifaces.contains(Interface::Selection)
            || item.ifaces.contains(Interface::Value)
            || item.states.contains(State::Focusable)
            || is_target_role(item.role);
        let identifier = if detailed && interactive {
            self.accessible_identifier(&item.object).await
        } else {
            None
        };
        let description = if detailed && interactive {
            self.accessible_description(&item.object).await
        } else {
            None
        };
        let bounds = if detailed && interactive {
            self.component_bounds(&item.object, item.ifaces).await
        } else {
            None
        };
        let value = if detailed {
            self.node_value(&item).await
        } else {
            None
        };
        let states = item.states.iter().map(|state| state.to_string()).collect();
        let actions = normalized_actions(&item);
        let interfaces: Vec<String> = item
            .ifaces
            .iter()
            .map(|interface| format!("{interface:?}"))
            .collect();
        let raw = RawSemanticNode {
            key,
            parent_key,
            index_in_parent: item.index,
            role: item.role.to_string(),
            identifier,
            name: first_nonempty(&[&item.name, &item.short_name]),
            description,
            value,
            states,
            bounds,
            actions,
            native: Some(NativeNodeMetadata {
                platform: NativeSemanticPlatform::AtSpi,
                data: json!({
                    "role": item.role.to_string(),
                    "interfaces": interfaces,
                }),
            }),
        };
        let object = ObjectRecord {
            object: item.object,
            parent: item.parent,
            index_in_parent: item.index,
            interfaces: item.ifaces,
            focused: item.states.contains(State::Focused),
        };
        Ok((raw, object))
    }

    pub(super) async fn accessible_identifier(&self, object: &ObjectRefOwned) -> Option<String> {
        let proxy = self.accessible_proxy(object).await.ok()?;
        timed(proxy.accessible_id())
            .await
            .ok()
            .filter(|value| !value.is_empty())
    }

    pub(super) async fn accessible_description(&self, object: &ObjectRefOwned) -> Option<String> {
        let proxy = self.accessible_proxy(object).await.ok()?;
        timed(proxy.description())
            .await
            .ok()
            .filter(|value| !value.is_empty())
    }

    pub(super) async fn component_bounds(
        &self,
        object: &ObjectRefOwned,
        interfaces: InterfaceSet,
    ) -> Option<NativeRect> {
        if !interfaces.contains(Interface::Component) {
            return None;
        }
        let proxy = self.component_proxy(object).await.ok()?;
        let (x, y, width, height) = timed(proxy.get_extents(CoordType::Screen)).await.ok()?;
        (width >= 0 && height >= 0).then_some(NativeRect {
            x: f64::from(x),
            y: f64::from(y),
            width: f64::from(width),
            height: f64::from(height),
        })
    }

    pub(super) async fn node_value(&self, item: &CacheItem) -> Option<NativeNodeValue> {
        if item.role == Role::PasswordText {
            return Some(NativeNodeValue::Redacted(NativeRedactedValue {
                redacted: true,
                reason: NativeRedactionReason::Password,
            }));
        }
        if item.ifaces.contains(Interface::Value) {
            let proxy = self.value_proxy(&item.object).await.ok()?;
            if let Ok(text) = timed(proxy.text()).await {
                if !text.is_empty() {
                    return Some(NativeNodeValue::Text(text));
                }
            }
            if let Ok(value) = timed(proxy.current_value()).await {
                return Some(NativeNodeValue::Text(value.to_string()));
            }
        }
        // Read-only labels expose AT-SPI Text without EditableText. Their
        // content is still part of the semantic observation (and often the
        // only observable result of invoking a control).
        if item.ifaces.contains(Interface::Text) {
            let proxy = self.text_proxy(&item.object).await.ok()?;
            let count = timed(proxy.character_count()).await.ok()?.clamp(0, 32_768);
            return timed(proxy.get_text(0, count))
                .await
                .ok()
                .filter(|value| !value.is_empty())
                .map(NativeNodeValue::Text);
        }
        None
    }

    pub(super) async fn process_id(&self, object: &ObjectRefOwned) -> Option<u32> {
        let name = object.name()?.clone();
        let proxy = atspi::zbus::fdo::DBusProxy::new(self.accessibility().ok()?.connection())
            .await
            .ok()?;
        timed(proxy.get_connection_unix_process_id(name.into()))
            .await
            .ok()
    }

    pub(super) async fn accessible_proxy<'a>(
        &'a self,
        object: &ObjectRefOwned,
    ) -> NativeAdapterResult<AccessibleProxy<'a>> {
        AccessibleProxy::builder(self.accessibility()?.connection())
            .destination(object.name().ok_or_else(null_object)?.clone())
            .map_err(|error| driver_error("construct accessible destination", error))?
            .path(object.path().clone())
            .map_err(|error| driver_error("construct accessible path", error))?
            .build()
            .await
            .map_err(|error| driver_error("construct accessible proxy", error))
    }

    pub(super) async fn component_proxy<'a>(
        &'a self,
        object: &ObjectRefOwned,
    ) -> NativeAdapterResult<ComponentProxy<'a>> {
        ComponentProxy::builder(self.accessibility()?.connection())
            .destination(object.name().ok_or_else(null_object)?.clone())
            .map_err(|error| driver_error("construct component destination", error))?
            .path(object.path().clone())
            .map_err(|error| driver_error("construct component path", error))?
            .build()
            .await
            .map_err(|error| driver_error("construct component proxy", error))
    }

    pub(super) async fn action_proxy<'a>(
        &'a self,
        object: &ObjectRefOwned,
    ) -> NativeAdapterResult<ActionProxy<'a>> {
        ActionProxy::builder(self.accessibility()?.connection())
            .destination(object.name().ok_or_else(null_object)?.clone())
            .map_err(|error| driver_error("construct action destination", error))?
            .path(object.path().clone())
            .map_err(|error| driver_error("construct action path", error))?
            .build()
            .await
            .map_err(|error| driver_error("construct action proxy", error))
    }

    pub(super) async fn editable_text_proxy<'a>(
        &'a self,
        object: &ObjectRefOwned,
    ) -> NativeAdapterResult<EditableTextProxy<'a>> {
        EditableTextProxy::builder(self.accessibility()?.connection())
            .destination(object.name().ok_or_else(null_object)?.clone())
            .map_err(|error| driver_error("construct editable-text destination", error))?
            .path(object.path().clone())
            .map_err(|error| driver_error("construct editable-text path", error))?
            .build()
            .await
            .map_err(|error| driver_error("construct editable-text proxy", error))
    }

    pub(super) async fn selection_proxy<'a>(
        &'a self,
        object: &ObjectRefOwned,
    ) -> NativeAdapterResult<SelectionProxy<'a>> {
        SelectionProxy::builder(self.accessibility()?.connection())
            .destination(object.name().ok_or_else(null_object)?.clone())
            .map_err(|error| driver_error("construct selection destination", error))?
            .path(object.path().clone())
            .map_err(|error| driver_error("construct selection path", error))?
            .build()
            .await
            .map_err(|error| driver_error("construct selection proxy", error))
    }

    pub(super) async fn text_proxy<'a>(
        &'a self,
        object: &ObjectRefOwned,
    ) -> NativeAdapterResult<TextProxy<'a>> {
        TextProxy::builder(self.accessibility()?.connection())
            .destination(object.name().ok_or_else(null_object)?.clone())
            .map_err(|error| driver_error("construct text destination", error))?
            .path(object.path().clone())
            .map_err(|error| driver_error("construct text path", error))?
            .build()
            .await
            .map_err(|error| driver_error("construct text proxy", error))
    }

    pub(super) async fn value_proxy<'a>(
        &'a self,
        object: &ObjectRefOwned,
    ) -> NativeAdapterResult<ValueProxy<'a>> {
        ValueProxy::builder(self.accessibility()?.connection())
            .destination(object.name().ok_or_else(null_object)?.clone())
            .map_err(|error| driver_error("construct value destination", error))?
            .path(object.path().clone())
            .map_err(|error| driver_error("construct value path", error))?
            .build()
            .await
            .map_err(|error| driver_error("construct value proxy", error))
    }
}

pub(super) fn normalized_actions(item: &CacheItem) -> Vec<String> {
    let mut actions = BTreeSet::new();
    if item.ifaces.contains(Interface::Action) {
        actions.insert("invoke".to_string());
    }
    if item.ifaces.contains(Interface::Component)
        && (item.states.contains(State::Focusable)
            || item.ifaces.contains(Interface::Action)
            || item.ifaces.contains(Interface::EditableText)
            || item.ifaces.contains(Interface::Selection)
            || item.ifaces.contains(Interface::Value)
            || is_target_role(item.role))
    {
        actions.insert("focus".to_string());
        actions.insert("scroll_into_view".to_string());
    }
    if item.ifaces.contains(Interface::EditableText) || item.ifaces.contains(Interface::Value) {
        actions.insert("set_value".to_string());
    }
    if item.ifaces.contains(Interface::Value) {
        actions.insert("decrement".to_string());
        actions.insert("increment".to_string());
    }
    if item.states.contains(State::Selectable) {
        actions.insert("deselect".to_string());
        actions.insert("select".to_string());
    }
    if item.states.contains(State::Expandable) {
        actions.insert("collapse".to_string());
        actions.insert("expand".to_string());
    }
    actions.into_iter().collect()
}

pub(super) fn find_focused_ref(nodes: &[crate::NativeSemanticNode]) -> Option<String> {
    for node in nodes {
        if node.states.iter().any(|state| state == "focused") {
            return Some(node.r#ref.clone());
        }
        if let Some(found) = find_focused_ref(&node.children) {
            return Some(found);
        }
    }
    None
}
