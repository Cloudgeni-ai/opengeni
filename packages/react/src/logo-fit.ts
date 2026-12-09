/*
 * How a logo image should sit in its tile, decided from the image itself.
 *
 * Connector logos arrive in two shapes: square app icons that carry their own
 * background (most registry logos, many MCP server icons) and transparent
 * marks (glyphs, favicons, wordmarks). An app icon should fill the tile; a
 * mark needs padding on a plate. Rendering every logo one way is what makes a
 * catalog look inconsistent, and no source records which shape it sent, so
 * each image is measured once after it loads: a roughly square image whose
 * four edge midpoints are opaque is an icon ("cover"); anything else is a mark
 * ("contain"). An image the browser will not let us read (a cross-origin
 * asset without CORS) is treated as a mark, which is always legible.
 * Framework-neutral, so every surface (app, embedded connect, native web)
 * shares one decision and one cache.
 *
 * The same reading also tells a one-colour mark (a black or a white glyph on
 * a transparent background, like most favicons) from a coloured one. A
 * one-colour mark has no colour of its own to keep, so it takes the theme's
 * ink (see `img[data-og-logo-ink]` in styles/session-capability.css) instead
 * of vanishing into a tile of its own colour. Coloured marks are never
 * touched.
 */

export type LogoFit = "cover" | "contain";

/** A one-colour mark's ink; coloured logos and app icons have none. */
export type LogoInk = "dark" | "light";

/** What one image measured to: its fit, and a mark's ink (null for none). */
export type MeasuredLogo = { fit: LogoFit; ink: LogoInk | null };

const SAMPLE = 32;
const OPAQUE_ALPHA = 250;
const SQUARE_TOLERANCE = 0.1;
const CACHE_LIMIT = 2_000;

const fits = new Map<string, MeasuredLogo>();

/** What this exact `src` measured to earlier, if it was. */
export function cachedLogo(src: string): MeasuredLogo | undefined {
  return fits.get(src);
}

/** The pixels the decision reads: RGBA of a `SAMPLE`×`SAMPLE` scaled copy. */
export type LogoPixels = { width: number; height: number; data: ArrayLike<number> };

/**
 * "cover" for a near-square image whose four edge midpoints are opaque,
 * otherwise "contain". `naturalWidth`/`naturalHeight` are the image's own
 * size; `pixels` is the image drawn into a square sample.
 */
export function logoFitFromPixels(
  naturalWidth: number,
  naturalHeight: number,
  pixels: LogoPixels,
): LogoFit {
  if (!(naturalWidth > 0 && naturalHeight > 0)) return "contain";
  const ratio = naturalWidth / naturalHeight;
  if (Math.abs(ratio - 1) > SQUARE_TOLERANCE) return "contain";
  const { width, height, data } = pixels;
  const alpha = (x: number, y: number) => data[(y * width + x) * 4 + 3] ?? 0;
  const midX = Math.floor(width / 2);
  const midY = Math.floor(height / 2);
  const edges: Array<[number, number]> = [
    [midX, 0],
    [midX, height - 1],
    [0, midY],
    [width - 1, midY],
  ];
  return edges.every(([x, y]) => alpha(x, y) >= OPAQUE_ALPHA) ? "cover" : "contain";
}

/**
 * "dark" when every drawn pixel is a dark grey, "light" when every one is a
 * light grey, otherwise null (a coloured or two-tone logo, a solid image with
 * little or no transparency, or too little to judge).
 */
export function logoInkFromPixels({ width, height, data }: LogoPixels): LogoInk | null {
  // The thresholds are inline (0-255 channels) to keep this startup code small.
  let drawn = 0;
  let dark = true;
  let light = true;
  for (let at = 0; at < width * height * 4; at += 4) {
    // At least half opaque: the mark itself, not its soft edge.
    if ((data[at + 3] ?? 0) < 128) continue;
    const rgb = [data[at] ?? 0, data[at + 1] ?? 0, data[at + 2] ?? 0];
    const high = Math.max(...rgb);
    const low = Math.min(...rgb);
    // A spread over 16 between channels is a colour, not a grey.
    if (high - low > 16) return null;
    dark &&= high <= 96;
    light &&= low >= 200;
    drawn++;
  }
  // Too little to judge, or a solid image (a mark leaves 15% or more transparent).
  return drawn < 8 || drawn > width * height * 0.85 ? null : dark ? "dark" : light ? "light" : null;
}

/**
 * Measures a loaded image's fit and, for a transparent mark, its ink, cached
 * under `src`. Never throws: an unreadable image (tainted canvas, no 2D
 * context) is a mark with no ink.
 */
export function measureLogo(src: string, image: HTMLImageElement): MeasuredLogo {
  let measured = fits.get(src);
  if (measured) return measured;
  measured = { fit: "contain", ink: null };
  try {
    const canvas = image.ownerDocument.createElement("canvas");
    canvas.width = SAMPLE;
    canvas.height = SAMPLE;
    const context = canvas.getContext("2d", { willReadFrequently: true });
    if (context) {
      context.drawImage(image, 0, 0, SAMPLE, SAMPLE);
      const pixels = context.getImageData(0, 0, SAMPLE, SAMPLE);
      const fit = logoFitFromPixels(image.naturalWidth, image.naturalHeight, pixels);
      measured = { fit, ink: fit === "contain" ? logoInkFromPixels(pixels) : null };
    }
  } catch {
    // Unreadable: a mark with no ink.
  }
  if (fits.size >= CACHE_LIMIT) fits.delete(fits.keys().next().value!);
  fits.set(src, measured);
  return measured;
}
