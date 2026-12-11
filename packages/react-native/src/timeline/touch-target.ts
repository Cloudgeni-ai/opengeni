import { Platform } from "react-native";

/** Apple's (and Material's 48 dp rounded down) smallest touch target, in points. */
export const MIN_TOUCH_TARGET = 44;

/**
 * The smallest touch target on this platform: Apple's 44 pt on iOS, and
 * Material's 48 dp on Android, where people measure controls against it.
 */
export function platformTouchTarget(): number {
  return Platform.OS === "android" ? 48 : MIN_TOUCH_TARGET;
}

/**
 * The room Material keeps between neighbouring touch targets on Android
 * (8 dp). iOS packs whole 44 pt targets edge to edge, so none there.
 */
export function platformTouchGap(): number {
  return Platform.OS === "android" ? 8 : 0;
}

/**
 * The `hitSlop` for a control that is only its text (a link, Show more,
 * Retry): a line of small text is about 16–20 pt tall, so this makes a whole
 * target at the default size; the text grows past it at larger sizes.
 */
export const TEXT_CONTROL_SLOP = 14;

/**
 * The `hitSlop` that grows a control drawn `width` × `height` to a whole
 * `target` (default {@link MIN_TOUCH_TARGET}) without changing what people
 * see. Undefined when the control is already large enough.
 */
export function touchTargetSlop(
  width: number,
  height: number = width,
  target: number = MIN_TOUCH_TARGET,
): { top: number; bottom: number; left: number; right: number } | undefined {
  const horizontal = Math.max(0, Math.ceil((target - width) / 2));
  const vertical = Math.max(0, Math.ceil((target - height) / 2));
  if (horizontal === 0 && vertical === 0) return undefined;
  return { top: vertical, bottom: vertical, left: horizontal, right: horizontal };
}
