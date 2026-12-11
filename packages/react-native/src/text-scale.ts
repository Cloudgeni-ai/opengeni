/** The system text-size multiplier, capped at `max` when given (never below 1×). */
export function textScale(fontScale: number, max?: number): number {
  const scale = Number.isFinite(fontScale) && fontScale > 0 ? fontScale : 1;
  return max === undefined ? scale : Math.min(scale, Math.max(1, max));
}

/**
 * The size an icon is drawn at: exact unless `scaleWithText` is set, then
 * grown with the system text size (`true`) or up to a multiplier (a number),
 * the way a label beside it grows.
 */
export function textScaledSize(
  size: number,
  fontScale: number,
  scaleWithText: boolean | number | undefined,
): number {
  if (scaleWithText === undefined || scaleWithText === false) return size;
  return Math.round(
    size * textScale(fontScale, scaleWithText === true ? undefined : scaleWithText),
  );
}
