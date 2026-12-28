//! Bringing a window to the front, and proving that it got there.

use crate::error::{PlatformError, PlatformResult};
use std::collections::BTreeSet;
use x11rb::connection::Connection as _;
use x11rb::protocol::xproto::{
    Atom, AtomEnum, ClientMessageEvent, ConnectionExt as _, CreateWindowAux, EventMask, InputFocus,
    MapState, PropMode, Screen, Window, WindowClass,
};
use x11rb::wrapper::ConnectionExt as _;

use super::{
    inspect_window, intern_existing_atom, string_property, window_property, LinuxDesktop,
    LinuxWindow, MAX_CLIENT_WINDOWS,
};

/// A confirmed activation on this exact display and client identity.
#[derive(Debug, Clone)]
pub struct LinuxWindowActivation {
    pub(super) display_name: String,
    pub(super) window: LinuxWindow,
    pub(super) route: WindowActivationRoute,
}

/// Preserves whether a rejected activation crossed the focus side-effect boundary.
#[derive(Debug)]
pub struct LinuxWindowActivationError {
    /// Exact platform failure, before or after dispatch.
    pub error: PlatformError,
    /// True once activation may have been delivered; callers must not blindly retry.
    pub dispatched: bool,
}

impl LinuxWindowActivationError {
    pub(super) fn before(error: PlatformError) -> Self {
        Self {
            error,
            dispatched: false,
        }
    }

    pub(super) fn after(error: PlatformError) -> Self {
        Self {
            error,
            dispatched: true,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum WindowActivationRoute {
    Managed {
        check_window: Window,
        active_atom: Atom,
        selection_owner: Window,
    },
    Unmanaged,
}

// These are independent server facts, including contradictory states that
// must remain representable so activation can reject them.
#[allow(clippy::struct_excessive_bools)]
pub(super) struct WindowManagerFacts {
    pub(super) check_window: Option<Window>,
    pub(super) check_confirmed: bool,
    pub(super) check_named: bool,
    pub(super) selection_owner: Window,
    pub(super) redirected: bool,
    pub(super) manager_hints: bool,
    pub(super) activation_advertised: bool,
}

pub(super) fn activation_route(
    facts: &WindowManagerFacts,
    active_atom: Option<Atom>,
) -> PlatformResult<WindowActivationRoute> {
    if let Some(check_window) = facts.check_window {
        if facts.check_confirmed
            && facts.check_named
            && facts.activation_advertised
            && facts.selection_owner != x11rb::NONE
            && facts.redirected
        {
            if let Some(active_atom) = active_atom {
                return Ok(WindowActivationRoute::Managed {
                    check_window,
                    active_atom,
                    selection_owner: facts.selection_owner,
                });
            }
        }
        return Err(PlatformError::Unsupported(
            "window manager does not prove EWMH activation support".into(),
        ));
    }
    if facts.selection_owner == x11rb::NONE && !facts.redirected && !facts.manager_hints {
        return Ok(WindowActivationRoute::Unmanaged);
    }
    Err(PlatformError::Unsupported(
        "window manager activation authority is unavailable".into(),
    ))
}

pub(super) fn same_activation_window(expected: &LinuxWindow, current: &LinuxWindow) -> bool {
    expected.process_id.is_some()
        && expected.id == current.id
        && expected.process_id == current.process_id
        && expected.bounds == current.bounds
}

pub(super) fn active_window_from_property(
    property_type: Atom,
    format: u8,
    bytes_after: u32,
    values: &[Window],
) -> Option<Window> {
    // Some managers append an update timestamp to the scalar client ID. It
    // carries no window authority; input focus must still belong to the exact
    // first client. Bound the known scalar/one-timestamp representation.
    if property_type != u32::from(AtomEnum::WINDOW)
        || format != 32
        || bytes_after != 0
        || !(1..=2).contains(&values.len())
    {
        return None;
    }
    Some(values[0])
}

pub(super) fn focus_descends_from(
    mut focus: Window,
    client: Window,
    mut parent: impl FnMut(Window) -> Option<Window>,
) -> bool {
    let mut visited = BTreeSet::new();
    for _ in 0..32 {
        if focus == x11rb::NONE || focus == 1 || !visited.insert(focus) {
            return false;
        }
        if focus == client {
            return true;
        }
        let Some(next) = parent(focus) else {
            return false;
        };
        focus = next;
    }
    false
}

impl LinuxDesktop {
    /// Activates an exact observed client through its proven window manager,
    /// or through input focus only on a positively unmanaged display.
    ///
    /// # Errors
    ///
    /// Identity/geometry or unsupported manager failures refuse before input.
    /// Failed settlement after the one activation request preserves uncertainty.
    pub async fn activate_window(
        &self,
        expected: LinuxWindow,
    ) -> Result<LinuxWindowActivation, LinuxWindowActivationError> {
        let this = self.clone();
        crate::spawn_blocking_reserved(move || this.activate_window_blocking(expected))
            .await
            .map_err(|error| {
                LinuxWindowActivationError::after(PlatformError::os(format!(
                    "X11 window activation task join: {error}"
                )))
            })?
    }

    /// Rechecks one prior activation on the same display without posting input.
    ///
    /// # Errors
    ///
    /// Rejects changed identity, manager or active/input-focus ownership.
    pub async fn verify_window_activation(
        &self,
        activation: LinuxWindowActivation,
    ) -> PlatformResult<()> {
        let this = self.clone();
        crate::spawn_blocking_reserved(move || {
            if this.display.name != activation.display_name {
                return Err(PlatformError::NotFound(
                    "window activation belongs to another display".into(),
                ));
            }
            let (conn, screen) = this.connect()?;
            verify_activation_state(&conn, &screen, &activation.window, activation.route)
        })
        .await
        .map_err(|error| {
            PlatformError::os(format!("X11 window activation verification join: {error}"))
        })?
    }

    /// Reads exact client identity and current keyboard ownership without
    /// requesting activation or replacing the caller's window authority.
    ///
    /// # Errors
    /// Refuses a changed client, manager, geometry, or focus owner before input.
    pub async fn current_window_activation(
        &self,
        expected: LinuxWindow,
    ) -> PlatformResult<LinuxWindowActivation> {
        let this = self.clone();
        crate::spawn_blocking_reserved(move || {
            let (conn, screen) = this.connect()?;
            let route = read_activation_route(&conn, &screen)?;
            verify_activation_state(&conn, &screen, &expected, route)?;
            Ok(LinuxWindowActivation {
                display_name: this.display.name.clone(),
                window: expected,
                route,
            })
        })
        .await
        .map_err(|error| {
            PlatformError::os(format!("X11 exact window ownership task join: {error}"))
        })?
    }
}

impl LinuxDesktop {
    pub(super) fn activate_window_blocking(
        &self,
        expected: LinuxWindow,
    ) -> Result<LinuxWindowActivation, LinuxWindowActivationError> {
        let (conn, screen) = self.connect().map_err(LinuxWindowActivationError::before)?;
        validate_activation_window(&conn, &screen, &expected)
            .map_err(LinuxWindowActivationError::before)?;
        let route =
            read_activation_route(&conn, &screen).map_err(LinuxWindowActivationError::before)?;
        let timestamp =
            server_timestamp(&conn, &screen).map_err(LinuxWindowActivationError::before)?;
        validate_activation_window(&conn, &screen, &expected)
            .map_err(LinuxWindowActivationError::before)?;
        if read_activation_route(&conn, &screen).map_err(LinuxWindowActivationError::before)?
            != route
        {
            return Err(LinuxWindowActivationError::before(PlatformError::NotFound(
                "window manager changed before activation".into(),
            )));
        }
        match route {
            WindowActivationRoute::Managed { active_atom, .. } => {
                // This external desktop controller acts as a pager. It never
                // impersonates the target application's own active window.
                let event =
                    ClientMessageEvent::new(32, expected.id, active_atom, [2, timestamp, 0, 0, 0]);
                conn.send_event(
                    false,
                    screen.root,
                    EventMask::SUBSTRUCTURE_REDIRECT | EventMask::SUBSTRUCTURE_NOTIFY,
                    event,
                )
                .map_err(|error| {
                    LinuxWindowActivationError::after(PlatformError::os(format!(
                        "request exact X11 activation: {error}"
                    )))
                })?
                .check()
                .map_err(|error| {
                    LinuxWindowActivationError::after(PlatformError::os(format!(
                        "send exact X11 activation: {error}"
                    )))
                })?;
            }
            WindowActivationRoute::Unmanaged => {
                conn.set_input_focus(InputFocus::PARENT, expected.id, timestamp)
                    .map_err(|error| {
                        LinuxWindowActivationError::after(PlatformError::os(format!(
                            "request unmanaged X11 focus: {error}"
                        )))
                    })?
                    .check()
                    .map_err(|error| {
                        LinuxWindowActivationError::after(PlatformError::os(format!(
                            "set unmanaged X11 focus: {error}"
                        )))
                    })?;
            }
        }
        conn.flush().map_err(|error| {
            LinuxWindowActivationError::after(PlatformError::os(format!(
                "flush X11 activation: {error}"
            )))
        })?;
        let mut consecutive = 0;
        for attempt in 0..12 {
            if attempt > 0 {
                std::thread::sleep(std::time::Duration::from_millis(40));
            }
            validate_activation_window(&conn, &screen, &expected)
                .map_err(LinuxWindowActivationError::after)?;
            if read_activation_route(&conn, &screen).map_err(LinuxWindowActivationError::after)?
                != route
            {
                return Err(LinuxWindowActivationError::after(PlatformError::NotFound(
                    "window manager changed during activation".into(),
                )));
            }
            if activation_owns_focus(&conn, &screen, &expected, route)
                .map_err(LinuxWindowActivationError::after)?
            {
                consecutive += 1;
                if consecutive == 2 {
                    return Ok(LinuxWindowActivation {
                        display_name: self.display.name.clone(),
                        window: expected,
                        route,
                    });
                }
            } else {
                consecutive = 0;
            }
        }
        // A manager may deliberately ignore/refuse its one request. Never force
        // SetInputFocus or repeat activation after that refusal.
        Err(LinuxWindowActivationError::after(PlatformError::Timeout(
            "exact X11 window activation did not settle".into(),
        )))
    }
}

pub(super) fn validate_activation_window(
    conn: &x11rb::rust_connection::RustConnection,
    screen: &Screen,
    expected: &LinuxWindow,
) -> PlatformResult<()> {
    if expected.process_id.is_none() {
        return Err(PlatformError::Unsupported(
            "window activation requires an observed client process identity".into(),
        ));
    }
    let attrs = conn
        .get_window_attributes(expected.id)
        .map_err(|error| {
            PlatformError::os(format!("request exact X11 window attributes: {error}"))
        })?
        .reply()
        .map_err(|error| {
            PlatformError::NotFound(format!("exact X11 window disappeared: {error}"))
        })?;
    if attrs.map_state != MapState::VIEWABLE {
        return Err(PlatformError::NotFound(
            "exact X11 client is not viewable".into(),
        ));
    }
    let current = inspect_window(
        conn,
        screen,
        expected.id,
        intern_existing_atom(conn, b"_NET_WM_PID")?,
        intern_existing_atom(conn, b"_NET_WM_NAME")?,
        intern_existing_atom(conn, b"UTF8_STRING")?,
    )
    .ok_or_else(|| {
        PlatformError::NotFound("exact X11 client disappeared before activation".into())
    })?;
    if !same_activation_window(expected, &current) {
        return Err(PlatformError::NotFound(
            "exact X11 client identity or geometry changed".into(),
        ));
    }
    Ok(())
}

pub(super) fn read_activation_route(
    conn: &x11rb::rust_connection::RustConnection,
    screen: &Screen,
) -> PlatformResult<WindowActivationRoute> {
    let check_atom = intern_existing_atom(conn, b"_NET_SUPPORTING_WM_CHECK")?;
    let check_present = check_atom
        .map(|property| property_present(conn, screen.root, property))
        .transpose()?
        .unwrap_or(false);
    let check_window = check_atom
        .map(|property| window_property(conn, screen.root, property))
        .transpose()?
        .and_then(|values| (values.len() == 1).then(|| values[0]));
    let check_confirmed = check_window
        .zip(check_atom)
        .is_some_and(|(window, property)| {
            window_property(conn, window, property).is_ok_and(|values| values == [window])
        });
    let check_named = check_window
        .zip(intern_existing_atom(conn, b"_NET_WM_NAME")?)
        .zip(intern_existing_atom(conn, b"UTF8_STRING")?)
        .is_some_and(|((window, property), kind)| {
            string_property(conn, window, property, kind).is_some_and(|name| !name.is_empty())
        });
    let supported_atom = intern_existing_atom(conn, b"_NET_SUPPORTED")?;
    let supported_present = supported_atom
        .map(|property| property_present(conn, screen.root, property))
        .transpose()?
        .unwrap_or(false);
    let supported = supported_atom
        .map(|property| {
            let reply = conn
                .get_property(
                    false,
                    screen.root,
                    property,
                    AtomEnum::ATOM,
                    0,
                    MAX_CLIENT_WINDOWS,
                )
                .map_err(|error| {
                    PlatformError::os(format!("request X11 manager support: {error}"))
                })?
                .reply()
                .map_err(|error| PlatformError::os(format!("read X11 manager support: {error}")))?;
            Ok::<_, PlatformError>(reply.value32().map_or_else(Vec::new, Iterator::collect))
        })
        .transpose()?
        .unwrap_or_default();
    let active_atom = intern_existing_atom(conn, b"_NET_ACTIVE_WINDOW")?;
    let index = conn
        .setup()
        .roots
        .iter()
        .position(|candidate| candidate.root == screen.root)
        .ok_or_else(|| PlatformError::NotFound("X11 screen root changed".into()))?;
    let selection = intern_existing_atom(conn, format!("WM_S{index}").as_bytes())?;
    let selection_owner = if let Some(selection) = selection {
        conn.get_selection_owner(selection)
            .map_err(|error| PlatformError::os(format!("request X11 manager selection: {error}")))?
            .reply()
            .map_err(|error| PlatformError::os(format!("read X11 manager selection: {error}")))?
            .owner
    } else {
        x11rb::NONE
    };
    let attrs = conn
        .get_window_attributes(screen.root)
        .map_err(|error| PlatformError::os(format!("request X11 root attributes: {error}")))?
        .reply()
        .map_err(|error| PlatformError::os(format!("read X11 root attributes: {error}")))?;
    let active_hint = active_atom
        .map(|property| property_present(conn, screen.root, property))
        .transpose()?
        .unwrap_or(false);
    activation_route(
        &WindowManagerFacts {
            check_window,
            check_confirmed,
            check_named,
            selection_owner,
            redirected: attrs
                .all_event_masks
                .contains(EventMask::SUBSTRUCTURE_REDIRECT),
            manager_hints: check_present || supported_present || active_hint,
            activation_advertised: active_atom.is_some_and(|atom| supported.contains(&atom)),
        },
        active_atom,
    )
}

pub(super) fn property_present(
    conn: &x11rb::rust_connection::RustConnection,
    window: Window,
    property: Atom,
) -> PlatformResult<bool> {
    let reply = conn
        .get_property(false, window, property, AtomEnum::ANY, 0, 1)
        .map_err(|error| PlatformError::os(format!("request X11 property presence: {error}")))?
        .reply()
        .map_err(|error| PlatformError::os(format!("read X11 property presence: {error}")))?;
    Ok(reply.type_ != x11rb::NONE)
}

pub(super) fn server_timestamp(
    conn: &x11rb::rust_connection::RustConnection,
    screen: &Screen,
) -> PlatformResult<u32> {
    let window = conn
        .generate_id()
        .map_err(|error| PlatformError::os(format!("allocate timestamp resource: {error}")))?;
    let property = conn
        .intern_atom(false, b"_OPENGENI_ACTIVATION_TIME")
        .map_err(|error| PlatformError::os(format!("request timestamp atom: {error}")))?
        .reply()
        .map_err(|error| PlatformError::os(format!("read timestamp atom: {error}")))?
        .atom;
    conn.create_window(
        0,
        window,
        screen.root,
        0,
        0,
        1,
        1,
        0,
        WindowClass::INPUT_ONLY,
        0,
        &CreateWindowAux::new().event_mask(EventMask::PROPERTY_CHANGE),
    )
    .map_err(|error| PlatformError::os(format!("create timestamp resource: {error}")))?
    .check()
    .map_err(|error| PlatformError::os(format!("confirm timestamp resource: {error}")))?;
    let result = (|| {
        conn.change_property8(PropMode::REPLACE, window, property, AtomEnum::INTEGER, &[1])
            .map_err(|error| PlatformError::os(format!("request server timestamp: {error}")))?
            .check()
            .map_err(|error| {
                PlatformError::os(format!("confirm server timestamp request: {error}"))
            })?;
        conn.flush()
            .map_err(|error| PlatformError::os(format!("flush timestamp request: {error}")))?;
        let deadline = std::time::Instant::now() + std::time::Duration::from_millis(500);
        while std::time::Instant::now() < deadline {
            if let Some(x11rb::protocol::Event::PropertyNotify(event)) =
                conn.poll_for_event().map_err(|error| {
                    PlatformError::os(format!("read server timestamp event: {error}"))
                })?
            {
                if event.window == window && event.atom == property && event.time != 0 {
                    return Ok(event.time);
                }
            }
            std::thread::sleep(std::time::Duration::from_millis(2));
        }
        Err(PlatformError::Timeout(
            "X11 server timestamp did not arrive".into(),
        ))
    })();
    if let Ok(cookie) = conn.destroy_window(window) {
        let _ = cookie.check();
    }
    result
}

pub(super) fn activation_owns_focus(
    conn: &x11rb::rust_connection::RustConnection,
    screen: &Screen,
    window: &LinuxWindow,
    route: WindowActivationRoute,
) -> PlatformResult<bool> {
    if let WindowActivationRoute::Managed { active_atom, .. } = route {
        let reply = conn
            .get_property(false, screen.root, active_atom, AtomEnum::WINDOW, 0, 2)
            .map_err(|error| PlatformError::os(format!("request active X11 client: {error}")))?
            .reply()
            .map_err(|error| PlatformError::os(format!("read active X11 client: {error}")))?;
        let values = reply.value32().map_or_else(Vec::new, Iterator::collect);
        if active_window_from_property(reply.type_, reply.format, reply.bytes_after, &values)
            != Some(window.id)
        {
            return Ok(false);
        }
    }
    let focus = conn
        .get_input_focus()
        .map_err(|error| PlatformError::os(format!("request X11 input focus: {error}")))?
        .reply()
        .map_err(|error| PlatformError::os(format!("read X11 input focus: {error}")))?
        .focus;
    Ok(focus_descends_from(focus, window.id, |current| {
        conn.query_tree(current)
            .ok()?
            .reply()
            .ok()
            .map(|reply| reply.parent)
    }))
}

pub(super) fn verify_activation_state(
    conn: &x11rb::rust_connection::RustConnection,
    screen: &Screen,
    window: &LinuxWindow,
    route: WindowActivationRoute,
) -> PlatformResult<()> {
    validate_activation_window(conn, screen, window)?;
    if read_activation_route(conn, screen)? != route
        || !activation_owns_focus(conn, screen, window, route)?
    {
        return Err(PlatformError::NotFound(
            "exact window no longer owns active/input focus".into(),
        ));
    }
    Ok(())
}
