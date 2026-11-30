/** Apple's (and Material's 48 dp rounded down) smallest touch target, in points. */
export const MIN_TOUCH_TARGET = 44;

/**
 * The `hitSlop` for a control that is only its text (a link, Show more,
 * Retry): a line of small text is about 16–20 pt tall, so this makes a whole
 * target at the default size; the text grows past it at larger sizes.
 */
export const TEXT_CONTROL_SLOP = 14;

/**
 * The `hitSlop` that grows a control drawn `width` × `height` to a whole
 * {@link MIN_TOUCH_TARGET} target without changing what people see. Undefined
 * when the control is already large enough.
 */
export function touchTargetSlop(
  width: number,
  height: number = width,
): { top: number; bottom: number; left: number; right: number } | undefined {
  const horizontal = Math.max(0, Math.ceil((MIN_TOUCH_TARGET - width) / 2));
  const vertical = Math.max(0, Math.ceil((MIN_TOUCH_TARGET - height) / 2));
  if (horizontal === 0 && vertical === 0) return undefined;
  return { top: vertical, bottom: vertical, left: horizontal, right: horizontal };
}
