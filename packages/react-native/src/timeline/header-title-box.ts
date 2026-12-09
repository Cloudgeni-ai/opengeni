/**
 * The size of a centred header title. iOS sizes a custom title view once, so
 * the view keeps one width (`frameInset` clear on each side) and a wider
 * `sideInset` (a call button joining the bar) narrows the title inside it with
 * padding, never by resizing the view.
 */
export function headerTitleBox(
  viewportWidth: number,
  sideInset: number,
  frameInset: number = sideInset,
): { width: number; paddingHorizontal: number } {
  const fit = (inset: number) => Math.max(120, Math.min(260, viewportWidth - 2 * inset));
  const width = fit(Math.min(frameInset, sideInset));
  return { width, paddingHorizontal: Math.max(0, (width - fit(sideInset)) / 2) };
}
