//! Pasting text through the clipboard and restoring what it held.

use crate::clipboard::NativeClipboardController;
use crate::{
    ComputerAdapter, NativeAction, NativeActionCommand, NativeAdapterError, NativeAdapterResult,
    NativeClipboard, NativeClipboardAction, NativeObservation,
};
use opengeni_agent_platform::{LinuxPasteOutcome, LinuxPreviousClipboard};
use std::time::Duration;

use super::{invalid_action, AtspiComputerAdapter};

impl AtspiComputerAdapter {
    pub(super) async fn validate_restoring_paste(
        &self,
        command: &NativeActionCommand,
        text: &str,
    ) -> NativeAdapterResult<()> {
        if self.desktop.is_none() {
            return Err(NativeAdapterError::unsupported(
                "pasting with a clipboard restore needs an X11 desktop",
            ));
        }
        if text.len() > 1024 * 1024 {
            return Err(invalid_action(
                "native clipboard text exceeds its UTF-8 byte envelope",
            ));
        }
        Box::pin(self.validate(&plain_paste(command))).await
    }

    /// Pastes `text` and then puts the previous clipboard text back, once the
    /// focused client has read the pasted text. The previous clipboard stays
    /// replaced when it held no text (an image or files), was too large to
    /// read whole, the target did not read the paste in time, or the person
    /// copied something new meanwhile (their copy is kept).
    pub(super) async fn dispatch_restoring_paste(
        &self,
        command: &NativeActionCommand,
        text: &str,
    ) -> NativeAdapterResult<Option<NativeObservation>> {
        let plain = plain_paste(command);
        self.validate(command).await?;
        let (desktop, clipboard) = match (self.desktop.as_ref(), self.clipboard.as_ref()) {
            (Some(desktop), Some(clipboard)) => (desktop.clone(), clipboard.clone()),
            _ => {
                return Err(NativeAdapterError::unsupported(
                    "pasting with a clipboard restore needs an X11 desktop",
                ))
            }
        };
        let previous = clipboard.read().await.ok();
        let offer = {
            let text = text.to_owned();
            tokio::task::spawn_blocking(move || desktop.offer_paste_text(text)).await
        };
        let Ok(Ok(offer)) = offer else {
            // Without an offer of our own (text too large for one transfer,
            // or the display refused it) the text is pasted from the shared
            // clipboard and stays there.
            clipboard
                .mutate(NativeClipboardAction::Write, Some(text.to_owned()))
                .await?;
            return Box::pin(self.dispatch_on_seat(&plain)).await;
        };
        let pasted = Box::pin(self.dispatch_on_seat(&plain)).await;
        let (offer, outcome) = if matches!(&pasted, Err(error) if !error.dispatched) {
            (offer, None)
        } else {
            let (offer, outcome) = tokio::task::spawn_blocking(move || {
                let outcome = offer.wait(PASTE_READ_WAIT);
                (offer, outcome)
            })
            .await
            .map_err(|error| {
                NativeAdapterError::outcome_unknown(format!(
                    "X11 paste offer task failed after dispatch: {error}"
                ))
            })?;
            (offer, Some(outcome))
        };
        finish_restoring_paste(&clipboard, offer, outcome, previous, text).await;
        pasted
    }

    pub(super) async fn dispatch_clipboard_storage(
        &self,
        command: &NativeActionCommand,
    ) -> Option<NativeAdapterResult<Option<NativeObservation>>> {
        let NativeAction::Clipboard { operation, text } = &command.action else {
            return None;
        };
        if !matches!(
            operation,
            NativeClipboardAction::Write | NativeClipboardAction::Clear
        ) {
            return None;
        }
        Some(
            async {
                self.validate(command).await?;
                self.clipboard
                    .as_ref()
                    .ok_or_else(|| {
                        NativeAdapterError::unsupported(
                            "native text clipboard is unavailable on this Linux graphical seat",
                        )
                    })?
                    .mutate(*operation, text.clone())
                    .await?;
                Ok(self.observe(&command.target_id).await.ok())
            }
            .await,
        )
    }
}

/// Puts the clipboard in its final state after a restoring paste. `outcome`
/// is `None` when nothing was pasted.
pub(super) async fn finish_restoring_paste(
    clipboard: &NativeClipboardController,
    offer: opengeni_agent_platform::LinuxPasteOffer,
    outcome: Option<LinuxPasteOutcome>,
    previous: Option<NativeClipboard>,
    text: &str,
) {
    let keep = match outcome {
        // The person copied something new: theirs stays.
        Some(LinuxPasteOutcome::Superseded) => None,
        // A late reader still gets the pasted text.
        Some(LinuxPasteOutcome::Pending) => Some(Some(text.to_owned())),
        None | Some(LinuxPasteOutcome::Consumed) => match previous {
            Some(NativeClipboard {
                text: Some(previous),
                truncated: false,
            }) => Some(Some(previous)),
            Some(NativeClipboard { text: None, .. })
                if offer.previous() == LinuxPreviousClipboard::Empty =>
            {
                Some(None)
            }
            // Contents that are not text, or too large to read whole, cannot
            // be put back; the pasted text stays instead.
            _ => Some(Some(text.to_owned())),
        },
    };
    if let Some(Some(contents)) = keep {
        // Written while the offer still owns the clipboard, so it is never
        // briefly empty. The paste itself already happened; if this write
        // fails, the pasted text simply stays.
        let _ = clipboard
            .mutate(NativeClipboardAction::Write, Some(contents))
            .await;
    }
    // Dropping the offer gives up its ownership; with nothing written above
    // an empty previous clipboard is empty again.
    drop(offer);
}

/// How long a paste waits for the focused client to read its text before the
/// text is left on the clipboard instead of restoring the previous one.
pub(super) const PASTE_READ_WAIT: Duration = Duration::from_secs(3);

/// The text of a paste that restores the clipboard afterwards. Only the
/// computer driver sends one; the public paste action carries no text.
pub(super) fn restoring_paste_text(action: &NativeAction) -> Option<&str> {
    match action {
        NativeAction::Clipboard {
            operation: NativeClipboardAction::Paste,
            text: Some(text),
        } => Some(text),
        _ => None,
    }
}

pub(super) fn plain_paste(command: &NativeActionCommand) -> NativeActionCommand {
    NativeActionCommand {
        action: NativeAction::Clipboard {
            operation: NativeClipboardAction::Paste,
            text: None,
        },
        ..command.clone()
    }
}

pub(super) fn validate_clipboard_payload(
    operation: NativeClipboardAction,
    text: Option<&str>,
) -> NativeAdapterResult<()> {
    if (operation == NativeClipboardAction::Write) != text.is_some() {
        return Err(invalid_action(
            "native clipboard text is required exactly for write",
        ));
    }
    if text.is_some_and(|value| value.len() > 1024 * 1024) {
        return Err(invalid_action(
            "native clipboard text exceeds its UTF-8 byte envelope",
        ));
    }
    Ok(())
}
