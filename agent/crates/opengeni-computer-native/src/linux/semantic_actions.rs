//! Acting on an element through the accessibility interfaces.

use crate::tree::semantic_roots_equivalent;
use crate::{
    ComputerAdapter, NativeActionValue, NativeAdapterError, NativeAdapterErrorCode,
    NativeAdapterResult, NativeObservation, NativeSemanticAction,
};
use atspi::proxy::action::ActionProxy;
use atspi::{Interface, ScrollType};

use super::{
    ambiguous, driver_error, timed, AtspiComputerAdapter, ObjectRecord, FOCUS_SETTLE_DELAYS,
    MUTATION_SETTLE_DELAYS,
};

impl AtspiComputerAdapter {
    pub(super) async fn perform_semantic(
        &self,
        record: &ObjectRecord,
        action: NativeSemanticAction,
        value: Option<&NativeActionValue>,
    ) -> NativeAdapterResult<()> {
        match action {
            NativeSemanticAction::Invoke => self.perform_named_action(record, None).await,
            NativeSemanticAction::Focus => {
                require_interface(record, Interface::Component, "focus")?;
                let proxy = self.component_proxy(&record.object).await?;
                confirm_mutation(timed(proxy.grab_focus()).await, "focus accessible element")
            }
            NativeSemanticAction::SetValue => self.set_value(record, value).await,
            NativeSemanticAction::Increment | NativeSemanticAction::Decrement => {
                self.adjust_value(record, action).await
            }
            NativeSemanticAction::Select | NativeSemanticAction::Deselect => {
                self.set_selected(record, action == NativeSemanticAction::Select)
                    .await
            }
            NativeSemanticAction::Expand => {
                self.perform_named_action(record, Some(&["expand", "open"]))
                    .await
            }
            NativeSemanticAction::Collapse => {
                self.perform_named_action(record, Some(&["collapse", "close"]))
                    .await
            }
            NativeSemanticAction::ShowMenu => {
                self.perform_named_action(record, Some(&["show menu", "menu", "popup"]))
                    .await
            }
            NativeSemanticAction::ScrollIntoView => {
                require_interface(record, Interface::Component, "scroll_into_view")?;
                let proxy = self.component_proxy(&record.object).await?;
                confirm_mutation(
                    timed(proxy.scroll_to(ScrollType::Anywhere)).await,
                    "scroll accessible element into view",
                )
            }
        }
    }

    pub(super) async fn perform_named_action(
        &self,
        record: &ObjectRecord,
        names: Option<&[&str]>,
    ) -> NativeAdapterResult<()> {
        require_interface(record, Interface::Action, "invoke")?;
        let proxy = self.action_proxy(&record.object).await?;
        Self::perform_named_action_with_proxy(&proxy, names).await
    }

    pub(super) async fn perform_named_action_with_proxy(
        proxy: &ActionProxy<'_>,
        names: Option<&[&str]>,
    ) -> NativeAdapterResult<()> {
        let actions = timed(proxy.get_actions())
            .await
            .map_err(|error| driver_error("read AT-SPI actions", error))?;
        let index = names.map_or(actions.first().map(|_| 0), |names| {
            actions.iter().position(|candidate| {
                names
                    .iter()
                    .any(|name| candidate.name.eq_ignore_ascii_case(name))
            })
        });
        let Some(index) = index else {
            return Err(NativeAdapterError::unsupported(
                "accessible element does not expose the requested semantic action",
            ));
        };
        let index = i32::try_from(index).map_err(|_| {
            NativeAdapterError::definite(
                NativeAdapterErrorCode::DriverFailed,
                "AT-SPI action index exceeds its native range",
                false,
            )
        })?;
        confirm_mutation(
            timed(proxy.do_action(index)).await,
            "invoke accessible element",
        )
    }

    pub(super) async fn set_value(
        &self,
        record: &ObjectRecord,
        value: Option<&NativeActionValue>,
    ) -> NativeAdapterResult<()> {
        let value = value.ok_or_else(|| {
            NativeAdapterError::definite(
                NativeAdapterErrorCode::InvalidAction,
                "set_value requires a value",
                false,
            )
        })?;
        if record.interfaces.contains(Interface::EditableText) {
            let NativeActionValue::String(text) = value else {
                return Err(NativeAdapterError::definite(
                    NativeAdapterErrorCode::InvalidAction,
                    "editable text requires a string value",
                    false,
                ));
            };
            let proxy = self.editable_text_proxy(&record.object).await?;
            return confirm_mutation(
                timed(proxy.set_text_contents(text)).await,
                "set accessible text value",
            );
        }
        if record.interfaces.contains(Interface::Value) {
            let NativeActionValue::Number(number) = value else {
                return Err(NativeAdapterError::definite(
                    NativeAdapterErrorCode::InvalidAction,
                    "numeric accessible value requires a number",
                    false,
                ));
            };
            if !number.is_finite() {
                return Err(NativeAdapterError::definite(
                    NativeAdapterErrorCode::InvalidAction,
                    "numeric accessible value must be finite",
                    false,
                ));
            }
            let proxy = self.value_proxy(&record.object).await?;
            return timed(proxy.set_current_value(*number))
                .await
                .map_err(|error| ambiguous("set accessible numeric value", error));
        }
        Err(NativeAdapterError::unsupported(
            "accessible element does not expose a settable value",
        ))
    }

    pub(super) async fn adjust_value(
        &self,
        record: &ObjectRecord,
        action: NativeSemanticAction,
    ) -> NativeAdapterResult<()> {
        require_interface(record, Interface::Value, "increment/decrement")?;
        let proxy = self.value_proxy(&record.object).await?;
        let current = timed(proxy.current_value())
            .await
            .map_err(|error| driver_error("read accessible value", error))?;
        let increment = timed(proxy.minimum_increment())
            .await
            .map_err(|error| driver_error("read accessible value increment", error))?;
        let next = if action == NativeSemanticAction::Increment {
            current + increment
        } else {
            current - increment
        };
        timed(proxy.set_current_value(next))
            .await
            .map_err(|error| ambiguous("adjust accessible value", error))
    }

    pub(super) async fn set_selected(
        &self,
        record: &ObjectRecord,
        selected: bool,
    ) -> NativeAdapterResult<()> {
        if record.parent.is_null() || record.index_in_parent < 0 {
            return Err(NativeAdapterError::unsupported(
                "accessible element has no selectable parent",
            ));
        }
        let proxy = self.selection_proxy(&record.parent).await?;
        let result = if selected {
            timed(proxy.select_child(record.index_in_parent)).await
        } else {
            timed(proxy.deselect_child(record.index_in_parent)).await
        };
        confirm_mutation(result, "change accessible selection")
    }

    pub(super) async fn observe_after_mutation(
        &self,
        target_id: &str,
        before_roots: &[crate::NativeSemanticNode],
    ) -> NativeAdapterResult<NativeObservation> {
        let mut latest = None;
        let mut prior_roots = before_roots.to_vec();
        let mut changed = false;
        for delay in MUTATION_SETTLE_DELAYS {
            if !delay.is_zero() {
                tokio::time::sleep(delay).await;
            }
            let observation = self.observe(target_id).await?;
            if changed && semantic_roots_equivalent(&observation.roots, &prior_roots) {
                return Ok(observation);
            }
            changed |= !semantic_roots_equivalent(&observation.roots, &prior_roots);
            prior_roots.clone_from(&observation.roots);
            latest = Some(observation);
        }
        latest.ok_or_else(|| {
            NativeAdapterError::definite(
                NativeAdapterErrorCode::DriverFailed,
                "native mutation settlement produced no observation",
                true,
            )
        })
    }

    pub(super) async fn observe_after_focus(
        &self,
        target_id: &str,
        expected_object_key: &str,
    ) -> NativeAdapterResult<NativeObservation> {
        let mut consecutive_matches = 0_u8;
        for delay in FOCUS_SETTLE_DELAYS {
            if !delay.is_zero() {
                tokio::time::sleep(delay).await;
            }
            let observation = self.observe(target_id).await?;
            let focused_matches = {
                let latest = self.latest.read().await;
                latest
                    .get(target_id)
                    .and_then(|stored| stored.objects.get(expected_object_key))
                    .is_some_and(|record| record.focused)
            };
            if focused_matches {
                consecutive_matches += 1;
                if consecutive_matches == 2 {
                    return Ok(observation);
                }
            } else {
                consecutive_matches = 0;
            }
        }
        Err(NativeAdapterError::definite(
            NativeAdapterErrorCode::DriverFailed,
            "AT-SPI accepted focus but the requested element did not retain keyboard focus",
            true,
        ))
    }
}

pub(super) fn require_interface(
    record: &ObjectRecord,
    interface: Interface,
    action: &str,
) -> NativeAdapterResult<()> {
    if record.interfaces.contains(interface) {
        Ok(())
    } else {
        Err(NativeAdapterError::unsupported(format!(
            "accessible element does not support {action}"
        )))
    }
}

pub(super) fn confirm_mutation<E: std::fmt::Display>(
    result: Result<bool, E>,
    action: &str,
) -> NativeAdapterResult<()> {
    match result {
        Ok(true) => Ok(()),
        Ok(false) => Err(NativeAdapterError::definite(
            NativeAdapterErrorCode::DriverFailed,
            format!("AT-SPI refused to {action}"),
            true,
        )),
        Err(error) => Err(ambiguous(action, error)),
    }
}
