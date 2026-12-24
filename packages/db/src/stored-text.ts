/**
 * Text from outside (a tool's error, app code's logs) as stored: without NUL
 * characters, which PostgreSQL text can't hold and which would fail the
 * whole write, then clipped.
 */
export function storedText(text: string, max: number): string {
  const stored = text.includes("\u0000") ? text.replaceAll("\u0000", "") : text;
  return stored.length <= max ? stored : stored.slice(0, max);
}
