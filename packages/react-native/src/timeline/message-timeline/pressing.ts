import { useEffect, useState } from "react";
import { AccessibilityInfo, Keyboard } from "react-native";
import { TEXT_CONTROL_SLOP } from "../touch-target";

/** True while VoiceOver or TalkBack is on. */
export function useScreenReaderEnabled(): boolean {
  const [enabled, setEnabled] = useState(false);
  useEffect(() => {
    let live = true;
    // Optional: some hosts' and tests' stand-ins for AccessibilityInfo lack it.
    void AccessibilityInfo.isScreenReaderEnabled?.()?.then((value) => {
      if (live) setEnabled(value);
    });
    const subscription = AccessibilityInfo.addEventListener("screenReaderChanged", setEnabled);
    return () => {
      live = false;
      subscription.remove();
    };
  }, []);
  return enabled;
}

/**
 * A message body that shows its actions row on a tap. It is not one
 * accessibility element, so a screen reader still reaches the links and
 * buttons inside it, and a long press (selecting text) doesn't toggle the row.
 *
 * With the keyboard up, a tap on a message is a tap on the conversation, as
 * on any other spot that isn't a control: it puts the keyboard away (blurring
 * the composer) and does nothing else. The body takes the touch itself, so
 * the scroll view's own tap-to-dismiss (`keyboardShouldPersistTaps="handled"`)
 * never sees it. Links and buttons inside still take their own taps first.
 */
export function messageTapProps(onTap: (() => void) | undefined) {
  return {
    accessible: false,
    onPress: () => {
      if (Keyboard.isVisible()) Keyboard.dismiss();
      else onTap?.();
    },
    // A long press is never a tap: it neither toggles the row nor dismisses the
    // keyboard here, and text selection stays the native one.
    onLongPress: () => {},
  } as const;
}

/** A failed or waiting send's Edit, Retry or Remove, as on web: underlined words. */
// Beside each other 12 pt apart, so each word's target reaches 6 pt to the
// side (never into its neighbour's) and 14 pt up and down.
export const SEND_ACTION_SLOP = {
  top: TEXT_CONTROL_SLOP,
  bottom: TEXT_CONTROL_SLOP,
  left: 6,
  right: 6,
};
