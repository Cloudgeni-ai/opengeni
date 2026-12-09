type WorkFrame = { top: number; height: number; headerHeight: number };

export function pinnedWorkHeading(
  frames: ReadonlyMap<string, WorkFrame>,
  scrollTop: number,
  inset: number,
): { key: string; offset: number; height: number } | null {
  const pin = scrollTop + inset;
  let next = null;
  for (const [key, { top, height, headerHeight }] of frames) {
    const end = top + height;
    // Without an overlay, preserve the existing point where the heading unpins.
    if (headerHeight > 0 && top < pin && pin < end - (inset === 0 ? headerHeight : 0)) {
      next = { key, offset: Math.min(0, end - pin - headerHeight), height: headerHeight };
    }
  }
  return next;
}
