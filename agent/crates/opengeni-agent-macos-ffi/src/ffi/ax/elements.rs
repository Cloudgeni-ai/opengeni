//! Reading one accessibility element, and acting on it.

use super::super::ax_element::AxElement;
use crate::{
    MacAxAction, MacAxActionValue, MacAxFingerprint, MacAxObservedState, MacAxValue, MacFfiError,
    MacRect,
};
use accessibility_sys::{
    kAXDescriptionAttribute, kAXElementBusyAttribute, kAXEnabledAttribute, kAXErrorSuccess,
    kAXExpandedAttribute, kAXFocusedAttribute, kAXHelpAttribute, kAXIdentifierAttribute,
    kAXLabelValueAttribute, kAXMinimizedAttribute, kAXPositionAttribute, kAXRoleAttribute,
    kAXSecureTextFieldSubrole, kAXSelectedAttribute, kAXSizeAttribute, kAXSubroleAttribute,
    kAXTitleAttribute, kAXValueAttribute, kAXValueTypeCGPoint, kAXValueTypeCGSize,
    AXUIElementCopyAttributeValue, AXUIElementCopyMultipleAttributeValues, AXValueGetType,
    AXValueGetTypeID, AXValueGetValue,
};
use core_foundation::array::CFArray;
use core_foundation::base::{CFGetTypeID, CFType, CFTypeRef, TCFType};
use core_foundation::boolean::CFBoolean;
use core_foundation::number::CFNumber;
use core_foundation::string::CFString;

use super::{
    bounded, rects_match, valid_rect, AX_CONTAINS_PROTECTED_CONTENT, AX_SCROLL_TO_VISIBLE_ACTION,
    MAX_STRING_CHARS,
};

pub(super) const AX_CORE_ATTRIBUTES: [&str; 16] = [
    "AXRole",
    "AXSubrole",
    "AXIdentifier",
    "AXTitle",
    "AXLabelValue",
    "AXDescription",
    "AXHelp",
    "AXEnabled",
    "AXFocused",
    "AXElementBusy",
    "AXMinimized",
    "AXSelected",
    "AXExpanded",
    AX_CONTAINS_PROTECTED_CONTENT,
    kAXPositionAttribute,
    kAXSizeAttribute,
];

#[repr(C)]
#[derive(Clone, Copy, Default)]
pub(super) struct AxPoint {
    pub(super) x: f64,
    pub(super) y: f64,
}

#[repr(C)]
#[derive(Clone, Copy, Default)]
pub(super) struct AxSize {
    pub(super) width: f64,
    pub(super) height: f64,
}

#[derive(Clone)]
pub(super) struct AxNodeCore {
    pub(super) fingerprint: MacAxFingerprint,
    pub(super) description: Option<String>,
    pub(super) value: Option<MacAxValue>,
    pub(super) enabled: Option<bool>,
    pub(super) focused: Option<bool>,
    pub(super) busy: Option<bool>,
    pub(super) minimized: Option<bool>,
    pub(super) selected: Option<bool>,
    pub(super) expanded: Option<bool>,
}

pub(super) fn perform_element_action(
    element: &AxElement,
    action: &MacAxAction,
) -> Result<(), MacFfiError> {
    match action {
        MacAxAction::Invoke => perform_first_action(element, &["AXPress", "AXConfirm", "AXPick"]),
        MacAxAction::Focus => {
            if element.is_settable(kAXFocusedAttribute).unwrap_or(false) {
                let value = CFBoolean::true_value().into_CFType();
                set_cf_attribute(element, kAXFocusedAttribute, &value)
            } else {
                Err(MacFfiError::ActionUnsupported(
                    "element focus is not settable; use target focus for its app/window"
                        .to_string(),
                ))
            }
        }
        MacAxAction::SetValue(value) => {
            if !element.is_settable(kAXValueAttribute).unwrap_or(false) {
                return Err(MacFfiError::ActionUnsupported(
                    "element value is not settable".to_string(),
                ));
            }
            let value = match value {
                MacAxActionValue::String(value) => CFString::new(value).into_CFType(),
                MacAxActionValue::Number(value) => {
                    if !value.is_finite() {
                        return Err(MacFfiError::Invalid(
                            "AX numeric value must be finite".to_string(),
                        ));
                    }
                    CFNumber::from(*value).into_CFType()
                }
                MacAxActionValue::Boolean(value) => CFBoolean::from(*value).into_CFType(),
            };
            set_cf_attribute(element, kAXValueAttribute, &value)
        }
        MacAxAction::Increment => perform_exact_action(element, "AXIncrement"),
        MacAxAction::Decrement => perform_exact_action(element, "AXDecrement"),
        MacAxAction::Select => set_bool_attribute(element, kAXSelectedAttribute, true),
        MacAxAction::Deselect => set_bool_attribute(element, kAXSelectedAttribute, false),
        MacAxAction::Expand => set_bool_attribute(element, kAXExpandedAttribute, true),
        MacAxAction::Collapse => set_bool_attribute(element, kAXExpandedAttribute, false),
        MacAxAction::ShowMenu => perform_exact_action(element, "AXShowMenu"),
        MacAxAction::ScrollIntoView => perform_exact_action(element, AX_SCROLL_TO_VISIBLE_ACTION),
    }
}

pub(super) fn read_node_core(element: &AxElement, include_value: bool) -> Option<AxNodeCore> {
    let values = copy_core_attributes(element);
    let (
        role,
        subrole,
        identifier,
        title,
        description,
        enabled,
        focused,
        busy,
        minimized,
        selected,
        expanded,
        protected,
        bounds,
    ) = if let Some(values) = values {
        let role = string_value(values.first()?)?;
        let subrole = values.get(1).and_then(string_value);
        let identifier = values.get(2).and_then(string_value);
        let title = values
            .get(3)
            .and_then(string_value)
            .or_else(|| values.get(4).and_then(string_value));
        let description = values
            .get(5)
            .and_then(string_value)
            .or_else(|| values.get(6).and_then(string_value));
        let enabled = values.get(7).and_then(bool_value);
        let focused = values.get(8).and_then(bool_value);
        let busy = values.get(9).and_then(bool_value);
        let minimized = values.get(10).and_then(bool_value);
        let selected = values.get(11).and_then(bool_value);
        let expanded = values.get(12).and_then(bool_value);
        let protected = values.get(13).and_then(bool_value).unwrap_or(false)
            || subrole.as_deref() == Some(kAXSecureTextFieldSubrole);
        let bounds = values
            .get(14)
            .and_then(ax_point_value)
            .zip(values.get(15).and_then(ax_size_value))
            .map(|(point, size)| MacRect {
                x: point.x,
                y: point.y,
                width: size.width,
                height: size.height,
            })
            .filter(|rect| valid_rect(*rect));
        (
            role,
            subrole,
            identifier,
            title,
            description,
            enabled,
            focused,
            busy,
            minimized,
            selected,
            expanded,
            protected,
            bounds,
        )
    } else {
        let role = element.string_attribute(kAXRoleAttribute).ok()?.to_string();
        let subrole = element
            .string_attribute(kAXSubroleAttribute)
            .ok()
            .map(|value| value.to_string())
            .filter(|value| !value.is_empty());
        let protected = subrole.as_deref() == Some(kAXSecureTextFieldSubrole)
            || optional_bool(element, AX_CONTAINS_PROTECTED_CONTENT).unwrap_or(false);
        (
            role,
            subrole,
            element
                .string_attribute(kAXIdentifierAttribute)
                .ok()
                .map(|value| value.to_string()),
            element
                .string_attribute(kAXTitleAttribute)
                .ok()
                .map(|value| value.to_string())
                .or_else(|| {
                    element
                        .string_attribute(kAXLabelValueAttribute)
                        .ok()
                        .map(|value| value.to_string())
                }),
            element
                .string_attribute(kAXDescriptionAttribute)
                .ok()
                .map(|value| value.to_string())
                .or_else(|| {
                    element
                        .string_attribute(kAXHelpAttribute)
                        .ok()
                        .map(|value| value.to_string())
                }),
            element
                .bool_attribute(kAXEnabledAttribute)
                .ok()
                .map(bool::from),
            element
                .bool_attribute(kAXFocusedAttribute)
                .ok()
                .map(bool::from),
            element
                .bool_attribute(kAXElementBusyAttribute)
                .ok()
                .map(bool::from),
            element
                .bool_attribute(kAXMinimizedAttribute)
                .ok()
                .map(bool::from),
            optional_bool(element, kAXSelectedAttribute),
            optional_bool(element, kAXExpandedAttribute),
            protected,
            ax_bounds(element),
        )
    };
    let value = if include_value {
        if protected {
            Some(MacAxValue::Password)
        } else {
            element
                .attribute(kAXValueAttribute)
                .ok()
                .and_then(|value| cf_value(&value))
        }
    } else {
        None
    };
    Some(AxNodeCore {
        fingerprint: MacAxFingerprint {
            role: bounded(&role, 256),
            subrole: subrole
                .map(|value| bounded(&value, 256))
                .filter(|value| !value.is_empty()),
            identifier: identifier
                .map(|value| bounded(&value, 2_048))
                .filter(|value| !value.is_empty()),
            title: title
                .map(|value| bounded(&value, 8_192))
                .filter(|value| !value.is_empty()),
            bounds,
        },
        description: description
            .map(|value| bounded(&value, 8_192))
            .filter(|value| !value.is_empty()),
        value,
        enabled,
        focused,
        busy,
        minimized,
        selected,
        expanded,
    })
}

pub(super) fn copy_core_attributes(element: &AxElement) -> Option<Vec<CFType>> {
    let names: Vec<CFString> = AX_CORE_ATTRIBUTES
        .iter()
        .map(|name| CFString::new(name))
        .collect();
    let attributes = CFArray::from_CFTypes(&names);
    let mut values = core::ptr::null();
    let result = unsafe {
        AXUIElementCopyMultipleAttributeValues(
            element.as_concrete_TypeRef(),
            attributes.as_concrete_TypeRef(),
            0,
            &raw mut values,
        )
    };
    if result != kAXErrorSuccess || values.is_null() {
        return None;
    }
    let values = unsafe { CFArray::<CFType>::wrap_under_create_rule(values) };
    if values.len() != AX_CORE_ATTRIBUTES.len() as isize {
        return None;
    }
    Some(values.into_iter().map(|value| (*value).clone()).collect())
}

pub(super) fn string_value(value: &CFType) -> Option<String> {
    value.downcast::<CFString>().map(|value| value.to_string())
}

pub(super) fn bool_value(value: &CFType) -> Option<bool> {
    value.downcast::<CFBoolean>().map(bool::from)
}

pub(super) fn ax_point_value(value: &CFType) -> Option<AxPoint> {
    let mut point = AxPoint::default();
    ax_value_into(value, kAXValueTypeCGPoint, (&raw mut point).cast()).then_some(point)
}

pub(super) fn ax_size_value(value: &CFType) -> Option<AxSize> {
    let mut size = AxSize::default();
    ax_value_into(value, kAXValueTypeCGSize, (&raw mut size).cast()).then_some(size)
}

pub(super) fn ax_value_into(
    value: &CFType,
    value_type: u32,
    output: *mut core::ffi::c_void,
) -> bool {
    if unsafe { CFGetTypeID(value.as_CFTypeRef()) } != unsafe { AXValueGetTypeID() } {
        return false;
    }
    let value = value
        .as_CFTypeRef()
        .cast_mut()
        .cast::<accessibility_sys::__AXValue>();
    unsafe { AXValueGetType(value) == value_type && AXValueGetValue(value, value_type, output) }
}

pub(super) fn fingerprint(element: &AxElement) -> Option<MacAxFingerprint> {
    read_node_core(element, false).map(|core| core.fingerprint)
}

pub(super) fn verify_fingerprint(
    element: &AxElement,
    expected: &MacAxFingerprint,
) -> Result<(), MacFfiError> {
    let current = fingerprint(element).ok_or_else(|| {
        MacFfiError::SelectorStale("AX element no longer exposes its identity".to_string())
    })?;
    if fingerprint_matches(&current, expected) {
        Ok(())
    } else {
        Err(MacFfiError::SelectorStale(
            "AX element fingerprint changed after observation".to_string(),
        ))
    }
}

pub(super) fn fingerprint_matches(left: &MacAxFingerprint, right: &MacAxFingerprint) -> bool {
    left.role == right.role
        && left.subrole == right.subrole
        && left.identifier == right.identifier
        && left.title == right.title
        && rects_match(left.bounds, right.bounds, 0.75)
}

pub(super) fn observed_state(core: &AxNodeCore) -> MacAxObservedState {
    MacAxObservedState {
        description: core.description.clone(),
        value: core.value.clone(),
        enabled: core.enabled,
        focused: core.focused,
        busy: core.busy,
        minimized: core.minimized,
        selected: core.selected,
        expanded: core.expanded,
    }
}

pub(super) fn verify_observed_state(
    element: &AxElement,
    expected: &MacAxObservedState,
) -> Result<(), MacFfiError> {
    let current = read_node_core(element, true).ok_or_else(|| {
        MacFfiError::SelectorStale(
            "AX element no longer exposes its observed semantic state".to_string(),
        )
    })?;
    if observed_state(&current) == *expected {
        Ok(())
    } else {
        Err(MacFfiError::SelectorStale(
            "AX element state changed after observation".to_string(),
        ))
    }
}

pub(super) fn perform_first_action(
    element: &AxElement,
    choices: &[&str],
) -> Result<(), MacFfiError> {
    let names: Vec<String> = element
        .action_names()
        .map_err(|error| {
            MacFfiError::ActionUnsupported(format!("element exposes no AX actions: {error}"))
        })?
        .into_iter()
        .map(|value| value.to_string())
        .collect();
    let choice = choices
        .iter()
        .find(|choice| names.iter().any(|name| name == **choice))
        .ok_or_else(|| {
            MacFfiError::ActionUnsupported(
                "element exposes no press, confirm, or pick action".to_string(),
            )
        })?;
    perform_exact_action(element, choice)
}

pub(super) fn perform_exact_action(element: &AxElement, action: &str) -> Result<(), MacFfiError> {
    let action_name = CFString::new(action);
    let supported = element
        .action_names()
        .is_ok_and(|names| names.into_iter().any(|value| value == action_name));
    if !supported {
        return Err(MacFfiError::ActionUnsupported(format!(
            "element does not expose {action}"
        )));
    }
    element.perform_action(action).map_err(|error| {
        MacFfiError::OutcomeUnknown(format!("{action} could not be confirmed: {error}"))
    })
}

pub(super) fn set_bool_attribute(
    element: &AxElement,
    name: &str,
    value: bool,
) -> Result<(), MacFfiError> {
    if !element.is_settable(name).unwrap_or(false) {
        return Err(MacFfiError::ActionUnsupported(format!(
            "element attribute {name} is not settable"
        )));
    }
    let value = CFBoolean::from(value).into_CFType();
    set_cf_attribute(element, name, &value)
}

pub(super) fn set_cf_attribute(
    element: &AxElement,
    attribute: &str,
    value: &CFType,
) -> Result<(), MacFfiError> {
    element.set_attribute(attribute, value).map_err(|error| {
        MacFfiError::OutcomeUnknown(format!(
            "AX attribute mutation could not be confirmed: {error}"
        ))
    })
}

pub(super) fn normalized_actions(element: &AxElement, raw: &[String]) -> Vec<String> {
    let mut actions = Vec::new();
    if raw
        .iter()
        .any(|value| matches!(value.as_str(), "AXPress" | "AXConfirm" | "AXPick"))
    {
        actions.push("invoke".to_string());
    }
    if raw.iter().any(|value| value == "AXIncrement") {
        actions.push("increment".to_string());
    }
    if raw.iter().any(|value| value == "AXDecrement") {
        actions.push("decrement".to_string());
    }
    if raw.iter().any(|value| value == "AXShowMenu") {
        actions.push("show_menu".to_string());
    }
    if raw.iter().any(|value| value == AX_SCROLL_TO_VISIBLE_ACTION) {
        actions.push("scroll_into_view".to_string());
    }
    if element.is_settable(kAXFocusedAttribute).unwrap_or(false) {
        actions.push("focus".to_string());
    }
    if element.is_settable(kAXValueAttribute).unwrap_or(false) {
        actions.push("set_value".to_string());
    }
    if element.is_settable(kAXSelectedAttribute).unwrap_or(false) {
        actions.extend(["select".to_string(), "deselect".to_string()]);
    }
    if element.is_settable(kAXExpandedAttribute).unwrap_or(false) {
        actions.extend(["expand".to_string(), "collapse".to_string()]);
    }
    actions.sort();
    actions.dedup();
    actions
}

pub(super) fn cf_value(value: &CFType) -> Option<MacAxValue> {
    if let Some(value) = value.downcast::<CFString>() {
        let value = bounded(&value.to_string(), MAX_STRING_CHARS);
        return (!value.is_empty()).then_some(MacAxValue::Text(value));
    }
    if let Some(value) = value.downcast::<CFBoolean>() {
        return Some(MacAxValue::Boolean(bool::from(value)));
    }
    value
        .downcast::<CFNumber>()
        .and_then(|value| value.to_f64())
        .filter(|value| value.is_finite())
        .map(MacAxValue::Number)
}

pub(super) fn optional_bool(element: &AxElement, name: &str) -> Option<bool> {
    element.bool_attribute(name).ok().map(bool::from)
}

pub(super) fn ax_bounds(element: &AxElement) -> Option<MacRect> {
    let point = copy_ax_point(element)?;
    let size = copy_ax_size(element)?;
    let rect = MacRect {
        x: point.x,
        y: point.y,
        width: size.width,
        height: size.height,
    };
    valid_rect(rect).then_some(rect)
}

pub(super) fn copy_ax_point(element: &AxElement) -> Option<AxPoint> {
    let mut point = AxPoint::default();
    copy_ax_value(
        element,
        kAXPositionAttribute,
        kAXValueTypeCGPoint,
        (&raw mut point).cast(),
    )
    .then_some(point)
}

pub(super) fn copy_ax_size(element: &AxElement) -> Option<AxSize> {
    let mut size = AxSize::default();
    copy_ax_value(
        element,
        kAXSizeAttribute,
        kAXValueTypeCGSize,
        (&raw mut size).cast(),
    )
    .then_some(size)
}

pub(super) fn copy_ax_value(
    element: &AxElement,
    attribute: &str,
    value_type: u32,
    output: *mut core::ffi::c_void,
) -> bool {
    let attribute = CFString::new(attribute);
    let mut value: CFTypeRef = core::ptr::null();
    let error = unsafe {
        AXUIElementCopyAttributeValue(
            element.as_concrete_TypeRef(),
            attribute.as_concrete_TypeRef(),
            &raw mut value,
        )
    };
    if error != kAXErrorSuccess || value.is_null() {
        return false;
    }
    let value = unsafe { CFType::wrap_under_create_rule(value) };
    if unsafe { CFGetTypeID(value.as_CFTypeRef()) } != unsafe { AXValueGetTypeID() } {
        return false;
    }
    let value = value
        .as_CFTypeRef()
        .cast_mut()
        .cast::<accessibility_sys::__AXValue>();
    unsafe { AXValueGetType(value) == value_type && AXValueGetValue(value, value_type, output) }
}
