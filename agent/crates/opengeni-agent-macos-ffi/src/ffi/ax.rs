//! macOS Accessibility/AppKit implementation inside the crate's audited FFI boundary.

#![allow(
    clippy::cast_possible_truncation,
    clippy::cast_sign_loss,
    clippy::too_many_lines
)]

mod elements;
mod windows;
mod worker;

use std::collections::{HashMap, HashSet, VecDeque};
use std::sync::{mpsc, Mutex};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

use core_foundation::base::TCFType;

use self::elements::{
    fingerprint, fingerprint_matches, normalized_actions, observed_state, read_node_core,
    verify_fingerprint, AxNodeCore,
};
pub(super) use self::windows::{
    current_target_bounds, focus_target, launch_application, list_targets, restore_window_behind,
    run_background_application, window_presence,
};
use self::worker::{ax_worker_main, AxWorkerCommand, AxWorkerHandle};
use super::ax_element::AxElement;
use crate::{
    MacAxAction, MacAxElementSelector, MacAxNode, MacAxPathStep, MacAxSnapshot,
    MacAxWindowSelector, MacFfiError, MacRect, MacTargetInfo, MacTargetKind,
};

const AX_MESSAGE_TIMEOUT_SECONDS: f32 = 0.5;
/// Restoring a minimized window animates it out of the Dock for about half a
/// second. Its end is awaited no longer than this, so a missed notification
/// never holds the restore.
const DEMINIATURIZE_SETTLE: Duration = Duration::from_secs(2);
const AX_WINDOW_DEMINIATURIZED_NOTIFICATION: &str = "AXWindowDeminiaturized";
const AX_SNAPSHOT_DEADLINE: Duration = Duration::from_secs(6);
const AX_COMMAND_TIMEOUT: Duration = Duration::from_secs(15);
const AX_WORKER_POLL: Duration = Duration::from_millis(20);
const AX_WORKER_LIVENESS_POLL: Duration = Duration::from_secs(1);
const MAX_AX_APPS: usize = 256;
const MAX_AX_WINDOWS_PER_APP: usize = 256;
const MAX_AX_NODES: usize = 5_000;
const MAX_AX_DEPTH: usize = 64;
const MAX_AX_OBSERVED_ELEMENTS: usize = 512;
const MAX_AX_SNAPSHOTS_PER_PROCESS: usize = 32;
const MAX_PENDING_AX_NOTIFICATIONS: usize = 64;
const MAX_AX_ACTIONS_PER_NODE: usize = 64;
const MAX_STRING_CHARS: usize = 32_768;
const AX_CONTAINS_PROTECTED_CONTENT: &str = "AXContainsProtectedContent";
const AX_SCROLL_TO_VISIBLE_ACTION: &str = "AXScrollToVisible";

pub(crate) struct MacAxControllerImpl {
    workers: Mutex<HashMap<u32, AxWorkerHandle>>,
}

struct PendingNode {
    element: AxElement,
    key: String,
    parent_key: Option<String>,
    index_in_parent: i32,
    depth: usize,
    core: AxNodeCore,
    path: Vec<MacAxPathStep>,
}

impl MacAxControllerImpl {
    pub(crate) fn open() -> Result<Self, MacFfiError> {
        require_accessibility()?;
        Ok(Self {
            workers: Mutex::new(HashMap::new()),
        })
    }

    pub(crate) fn snapshot(&self, target: &MacTargetInfo) -> Result<MacAxSnapshot, MacFfiError> {
        require_accessibility()?;
        let sender = self.worker(target)?;
        let (response, receiver) = mpsc::channel();
        sender
            .send(AxWorkerCommand::Snapshot {
                target: target.clone(),
                response,
            })
            .map_err(|_| MacFfiError::Ffi("AX worker exited before snapshot".to_string()))?;
        receiver.recv_timeout(AX_COMMAND_TIMEOUT).map_err(|_| {
            MacFfiError::TimedOut("AX snapshot exceeded its 15 second worker envelope".to_string())
        })?
    }

    pub(crate) fn perform_action(
        &self,
        target: &MacTargetInfo,
        selector: &MacAxElementSelector,
        action: &MacAxAction,
    ) -> Result<(), MacFfiError> {
        require_accessibility()?;
        let sender = self.worker(target)?;
        let (response, receiver) = mpsc::channel();
        sender
            .send(AxWorkerCommand::Perform {
                target: target.clone(),
                selector: Box::new(selector.clone()),
                action: action.clone(),
                response,
            })
            .map_err(|_| MacFfiError::Ffi("AX worker exited before action".to_string()))?;
        receiver.recv_timeout(AX_COMMAND_TIMEOUT).map_err(|_| {
            // The worker timeout is deliberately outcome-unknown for a mutation:
            // the AX call may still have crossed its side-effect boundary.
            MacFfiError::OutcomeUnknown(
                "AX action did not settle within its 15 second worker envelope".to_string(),
            )
        })?
    }

    fn worker(&self, target: &MacTargetInfo) -> Result<mpsc::Sender<AxWorkerCommand>, MacFfiError> {
        let process_id = target.process_id;
        let mut workers = self
            .workers
            .lock()
            .map_err(|_| MacFfiError::Ffi("AX worker registry is poisoned".to_string()))?;
        let finished: Vec<u32> = workers
            .iter()
            .filter_map(|(pid, worker)| {
                worker
                    .join
                    .as_ref()
                    .is_some_and(JoinHandle::is_finished)
                    .then_some(*pid)
            })
            .collect();
        for pid in finished {
            if let Some(mut worker) = workers.remove(&pid) {
                if let Some(join) = worker.join.take() {
                    let _ = join.join();
                }
            }
        }
        let can_reuse = workers.get(&process_id).is_some_and(|worker| {
            worker.process_generation == target.process_generation
                && worker.join.as_ref().is_some_and(|join| !join.is_finished())
        });
        if can_reuse {
            return Ok(workers
                .get(&process_id)
                .expect("checked reusable worker")
                .sender
                .clone());
        }
        if let Some(mut stale) = workers.remove(&process_id) {
            let _ = stale.sender.send(AxWorkerCommand::Shutdown);
            if let Some(join) = stale.join.take() {
                let _ = join.join();
            }
        }
        if workers.len() >= MAX_AX_APPS {
            return Err(MacFfiError::Ffi(format!(
                "AX worker registry exceeds its {MAX_AX_APPS}-process envelope"
            )));
        }
        let (sender, receiver) = mpsc::channel();
        let (ready, ready_receiver) = mpsc::channel();
        let worker_target = target.clone();
        let join = thread::Builder::new()
            .name(format!("opengeni-ax-{process_id}"))
            .spawn(move || {
                crate::with_autorelease_pool(|| ax_worker_main(&worker_target, &receiver, &ready));
            })
            .map_err(|error| MacFfiError::Ffi(format!("spawn AX worker: {error}")))?;
        match ready_receiver.recv_timeout(Duration::from_secs(3)) {
            Ok(Ok(())) => {
                workers.insert(
                    process_id,
                    AxWorkerHandle {
                        sender: sender.clone(),
                        join: Some(join),
                        process_generation: target.process_generation.clone(),
                    },
                );
                Ok(sender)
            }
            Ok(Err(error)) => {
                let _ = join.join();
                Err(error)
            }
            Err(_) => {
                let _ = sender.send(AxWorkerCommand::Shutdown);
                let _ = join.join();
                Err(MacFfiError::TimedOut(
                    "AX worker initialization timed out".to_string(),
                ))
            }
        }
    }
}

impl Drop for MacAxControllerImpl {
    fn drop(&mut self) {
        let Ok(mut workers) = self.workers.lock() else {
            return;
        };
        for worker in workers.values() {
            let _ = worker.sender.send(AxWorkerCommand::Shutdown);
        }
        for worker in workers.values_mut() {
            if let Some(join) = worker.join.take() {
                let _ = join.join();
            }
        }
        workers.clear();
    }
}

fn build_snapshot(
    app: &AxElement,
    target: &MacTargetInfo,
    snapshot_id: String,
) -> Result<(MacAxSnapshot, HashMap<String, AxElement>), MacFfiError> {
    let (root, root_window) = target_root_from_app(app, target)?;
    let root_core = read_node_core(&root, true).ok_or_else(|| {
        MacFfiError::TargetStale("target Accessibility root no longer exists".to_string())
    })?;
    let root_fingerprint = root_core.fingerprint.clone();
    let deadline = Instant::now() + AX_SNAPSHOT_DEADLINE;
    let mut pending = VecDeque::from([PendingNode {
        element: root,
        key: "root".to_string(),
        parent_key: None,
        index_in_parent: 0,
        depth: 0,
        core: root_core,
        path: Vec::new(),
    }]);
    let mut visited = HashSet::new();
    let mut nodes = Vec::new();
    let mut elements = HashMap::new();
    let mut focused_key = None;

    while let Some(current) = pending.pop_front() {
        if nodes.len() >= MAX_AX_NODES || Instant::now() >= deadline {
            if let Some(parent) = current.parent_key.as_deref() {
                mark_truncated(&mut nodes, parent);
            }
            for remaining in pending {
                if let Some(parent) = remaining.parent_key.as_deref() {
                    mark_truncated(&mut nodes, parent);
                }
            }
            break;
        }
        let identity = current.element.as_concrete_TypeRef() as usize;
        if !visited.insert(identity) {
            continue;
        }
        elements.insert(current.key.clone(), current.element.clone());
        let mut node = inspect_node(
            &current.element,
            current.key.clone(),
            current.parent_key.clone(),
            current.index_in_parent,
            MacAxElementSelector {
                snapshot_id: snapshot_id.clone(),
                element_key: current.key.clone(),
                window: root_window.clone(),
                root: root_fingerprint.clone(),
                observed_state: observed_state(&current.core),
                path: current.path.clone(),
            },
            current.core,
        );
        if node.states.iter().any(|state| state == "focused") && focused_key.is_none() {
            focused_key = Some(node.key.clone());
        }

        if current.depth >= MAX_AX_DEPTH || Instant::now() >= deadline {
            node.children_truncated = true;
        } else if let Ok((children, children_truncated)) = current
            .element
            .children_bounded(MAX_AX_NODES.saturating_sub(nodes.len() + pending.len()))
        {
            node.children_truncated |= children_truncated;
            for (index, child) in children.into_iter().enumerate() {
                if nodes.len() + pending.len() >= MAX_AX_NODES {
                    node.children_truncated = true;
                    break;
                }
                let Ok(child_index) = u32::try_from(index) else {
                    node.children_truncated = true;
                    break;
                };
                let Some(child_core) = read_node_core(&child, true) else {
                    continue;
                };
                let child_fingerprint = child_core.fingerprint.clone();
                let mut path = current.path.clone();
                path.push(MacAxPathStep {
                    child_index,
                    fingerprint: child_fingerprint.clone(),
                });
                pending.push_back(PendingNode {
                    element: child,
                    key: format!("{}/{}", current.key, child_index),
                    parent_key: Some(current.key.clone()),
                    index_in_parent: i32::try_from(index).unwrap_or(i32::MAX),
                    depth: current.depth + 1,
                    core: child_core,
                    path,
                });
            }
        }
        nodes.push(node);
    }

    Ok((
        MacAxSnapshot {
            snapshot_id,
            target: target.clone(),
            root_keys: vec!["root".to_string()],
            nodes,
            focused_key,
        },
        elements,
    ))
}

fn target_root(
    target: &MacTargetInfo,
) -> Result<(AxElement, Option<MacAxWindowSelector>), MacFfiError> {
    let pid = i32::try_from(target.process_id).map_err(|_| {
        MacFfiError::Invalid("target process id exceeds the macOS pid range".to_string())
    })?;
    let app = AxElement::application(pid);
    app.set_messaging_timeout(AX_MESSAGE_TIMEOUT_SECONDS)
        .map_err(|error| MacFfiError::Ffi(format!("set AX timeout: {error}")))?;
    target_root_from_app(&app, target)
}

fn target_root_from_app(
    app: &AxElement,
    target: &MacTargetInfo,
) -> Result<(AxElement, Option<MacAxWindowSelector>), MacFfiError> {
    match target.kind {
        MacTargetKind::Application => Ok((app.clone(), None)),
        MacTargetKind::Window => {
            let selector = target.ax_window.as_ref().ok_or_else(|| {
                MacFfiError::PermissionDenied(
                    "window was discovered through capture but has no AX selector".to_string(),
                )
            })?;
            let window = resolve_window(app, selector)?;
            Ok((window, Some(selector.clone())))
        }
    }
}

fn resolve_selector_from_app(
    app: &AxElement,
    target: &MacTargetInfo,
    selector: &MacAxElementSelector,
) -> Result<AxElement, MacFfiError> {
    let (mut element, current_window) = target_root_from_app(app, target)?;
    if current_window != selector.window {
        return Err(MacFfiError::SelectorStale(
            "selector belongs to a different AX window target".to_string(),
        ));
    }
    verify_fingerprint(&element, &selector.root)?;
    for step in &selector.path {
        let child = element.child_at(step.child_index as usize).map_err(|_| {
            MacFfiError::SelectorStale("AX child path is no longer available".to_string())
        })?;
        verify_fingerprint(&child, &step.fingerprint)?;
        element = child;
    }
    Ok(element)
}

fn resolve_window(
    app: &AxElement,
    selector: &MacAxWindowSelector,
) -> Result<AxElement, MacFfiError> {
    let (windows, windows_truncated) =
        app.windows_bounded(MAX_AX_WINDOWS_PER_APP)
            .map_err(|error| {
                MacFfiError::TargetStale(format!(
                    "application no longer exposes AX windows: {error}"
                ))
            })?;
    if let Some(candidate) = windows.get(selector.window_index as usize) {
        if fingerprint(candidate)
            .as_ref()
            .is_some_and(|value| fingerprint_matches(value, &selector.fingerprint))
        {
            return Ok(candidate.clone());
        }
    }
    let matches: Vec<AxElement> = windows
        .into_iter()
        .filter(|window| {
            fingerprint(window)
                .as_ref()
                .is_some_and(|value| fingerprint_matches(value, &selector.fingerprint))
        })
        .collect();
    match matches.as_slice() {
        [window] => Ok(window.clone()),
        [] if windows_truncated => Err(MacFfiError::TargetStale(
            "AX window is outside the bounded application window envelope".to_string(),
        )),
        [] => Err(MacFfiError::TargetStale(
            "AX window fingerprint no longer matches".to_string(),
        )),
        _ => Err(MacFfiError::TargetStale(
            "AX window fingerprint became ambiguous".to_string(),
        )),
    }
}

fn inspect_node(
    element: &AxElement,
    key: String,
    parent_key: Option<String>,
    index_in_parent: i32,
    selector: MacAxElementSelector,
    core: AxNodeCore,
) -> MacAxNode {
    let mut states = Vec::new();
    push_bool_state(&mut states, "enabled", "disabled", core.enabled);
    push_true_state(&mut states, "focused", core.focused);
    push_true_state(&mut states, "busy", core.busy);
    push_true_state(&mut states, "minimized", core.minimized);
    push_bool_state(&mut states, "selected", "not_selected", core.selected);
    push_bool_state(&mut states, "expanded", "collapsed", core.expanded);

    let mut raw_actions = element.action_names().map_or_else(
        |_| Vec::new(),
        |names| {
            names
                .into_iter()
                .take(MAX_AX_ACTIONS_PER_NODE)
                .map(|name| bounded(&name.to_string(), 256))
                .collect()
        },
    );
    raw_actions.sort();
    raw_actions.dedup();
    let actions = normalized_actions(element, &raw_actions);
    let fingerprint = core.fingerprint;
    MacAxNode {
        key,
        parent_key,
        index_in_parent,
        role: normalize_ax_name(&fingerprint.role),
        subrole: fingerprint.subrole.clone(),
        identifier: fingerprint.identifier.clone(),
        name: fingerprint.title.clone(),
        description: core.description,
        value: core.value,
        states,
        bounds: fingerprint.bounds,
        actions,
        raw_actions,
        selector,
        children_truncated: false,
    }
}

fn require_accessibility() -> Result<(), MacFfiError> {
    if super::accessibility_trusted() {
        Ok(())
    } else {
        Err(MacFfiError::PermissionDenied(
            "Accessibility permission is required for semantic computer control".to_string(),
        ))
    }
}

fn union_bounds(bounds: impl Iterator<Item = MacRect>) -> Option<MacRect> {
    bounds
        .filter(|rect| valid_rect(*rect))
        .reduce(|left, right| {
            let x = left.x.min(right.x);
            let y = left.y.min(right.y);
            let max_x = (left.x + left.width).max(right.x + right.width);
            let max_y = (left.y + left.height).max(right.y + right.height);
            MacRect {
                x,
                y,
                width: max_x - x,
                height: max_y - y,
            }
        })
}

fn rects_match(left: Option<MacRect>, right: Option<MacRect>, tolerance: f64) -> bool {
    match (left, right) {
        (None, None) => true,
        (Some(left), Some(right)) => {
            (left.x - right.x).abs() <= tolerance
                && (left.y - right.y).abs() <= tolerance
                && (left.width - right.width).abs() <= tolerance
                && (left.height - right.height).abs() <= tolerance
        }
        _ => false,
    }
}

fn valid_rect(rect: MacRect) -> bool {
    rect.x.is_finite()
        && rect.y.is_finite()
        && rect.width.is_finite()
        && rect.height.is_finite()
        && rect.width >= 0.0
        && rect.height >= 0.0
}

fn push_bool_state(states: &mut Vec<String>, yes: &str, no: &str, value: Option<bool>) {
    if let Some(value) = value {
        states.push(if value { yes } else { no }.to_string());
    }
}

fn push_true_state(states: &mut Vec<String>, name: &str, value: Option<bool>) {
    if value == Some(true) {
        states.push(name.to_string());
    }
}

fn mark_truncated(nodes: &mut [MacAxNode], key: &str) {
    if let Some(node) = nodes.iter_mut().find(|node| node.key == key) {
        node.children_truncated = true;
    }
}

fn normalize_ax_name(value: &str) -> String {
    let value = value.strip_prefix("AX").unwrap_or(value);
    let mut output = String::new();
    for (index, character) in value.chars().enumerate() {
        if character.is_uppercase() && index > 0 {
            output.push('_');
        }
        output.extend(character.to_lowercase());
    }
    if output.is_empty() {
        "unknown".to_string()
    } else {
        output
    }
}

fn bounded(value: &str, max_chars: usize) -> String {
    value.chars().take(max_chars).collect()
}

fn target_rank(kind: MacTargetKind) -> u8 {
    match kind {
        MacTargetKind::Application => 0,
        MacTargetKind::Window => 1,
    }
}

fn target_key(target: &MacTargetInfo) -> String {
    match target.kind {
        MacTargetKind::Application => format!("app:{}", target.process_id),
        MacTargetKind::Window => target.window_id.map_or_else(
            || {
                let index = target
                    .ax_window
                    .as_ref()
                    .map_or(u32::MAX, |selector| selector.window_index);
                format!("window:{}:ax:{index}", target.process_id)
            },
            |window_id| format!("window:{}:sck:{window_id}", target.process_id),
        ),
    }
}

fn same_target(left: &MacTargetInfo, right: &MacTargetInfo) -> bool {
    left.kind == right.kind
        && left.process_id == right.process_id
        && match (left.kind, left.window_id, right.window_id) {
            (MacTargetKind::Application, _, _) => true,
            (MacTargetKind::Window, Some(left), Some(right)) => left == right,
            (MacTargetKind::Window, _, _) => left.ax_window == right.ax_window,
        }
}

#[cfg(test)]
mod notification_tests;
