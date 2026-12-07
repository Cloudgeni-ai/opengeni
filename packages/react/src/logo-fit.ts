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

const SAMPLE = 32;
const OPAQUE_ALPHA = 250;
const SQUARE_TOLERANCE = 0.1;
const CACHE_LIMIT = 2_000;
/** Pixels at least this opaque are the mark itself, not its soft edge. */
const INK_ALPHA = 128;
/** Fewer drawn pixels than this is too little to judge. */
const INK_MIN_PIXELS = 8;
/** A mark leaves at least this share of its sample transparent; a solid image is not a mark. */
const INK_MAX_COVER = 0.85;
/** Brightest channel of a dark ink, darkest channel of a light one (0-255). */
const DARK_INK_MAX = 96;
const LIGHT_INK_MIN = 200;
/** Channel spread a grey may have before it counts as a colour. */
const GREY_SPREAD = 16;

const fits = new Map<string, { fit: LogoFit; ink: LogoInk | null }>();

/** The fit measured earlier for this exact `src`, if any. */
export function cachedLogoFit(src: string): LogoFit | undefined {
  return fits.get(src)?.fit;
}

/** The ink measured earlier for this exact `src`: undefined until measured, null for none. */
export function cachedLogoInk(src: string): LogoInk | null | undefined {
  return fits.get(src)?.ink;
}

function remember(src: string, fit: LogoFit, ink: LogoInk | null = null) {
  if (fits.size >= CACHE_LIMIT) {
    const oldest = fits.keys().next().value;
    if (oldest !== undefined) fits.delete(oldest);
  }
  fits.set(src, { fit, ink });
  return { fit, ink };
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
export function logoInkFromPixels(pixels: LogoPixels): LogoInk | null {
  const { data } = pixels;
  let drawn = 0;
  let dark = true;
  let light = true;
  for (let index = 0; index < pixels.width * pixels.height * 4; index += 4) {
    if ((data[index + 3] ?? 0) < INK_ALPHA) continue;
    const rgb = [data[index] ?? 0, data[index + 1] ?? 0, data[index + 2] ?? 0];
    const high = Math.max(...rgb);
    const low = Math.min(...rgb);
    if (high - low > GREY_SPREAD) return null;
    dark &&= high <= DARK_INK_MAX;
    light &&= low >= LIGHT_INK_MIN;
    drawn += 1;
  }
  if (drawn < INK_MIN_PIXELS || drawn > pixels.width * pixels.height * INK_MAX_COVER) return null;
  return dark ? "dark" : light ? "light" : null;
}

/**
 * Measures a loaded image's fit and, for a transparent mark, its ink, cached
 * under `src`. Never throws: an unreadable image (tainted canvas, no 2D
 * context) is a mark with no ink.
 */
export function measureLogo(
  src: string,
  image: HTMLImageElement,
): { fit: LogoFit; ink: LogoInk | null } {
  const known = fits.get(src);
  if (known) return known;
  try {
    const canvas = image.ownerDocument.createElement("canvas");
    canvas.width = SAMPLE;
    canvas.height = SAMPLE;
    const context = canvas.getContext("2d", { willReadFrequently: true });
    if (!context) return remember(src, "contain");
    context.drawImage(image, 0, 0, SAMPLE, SAMPLE);
    const pixels = context.getImageData(0, 0, SAMPLE, SAMPLE);
    const fit = logoFitFromPixels(image.naturalWidth, image.naturalHeight, pixels);
    return remember(src, fit, fit === "contain" ? logoInkFromPixels(pixels) : null);
  } catch {
    return remember(src, "contain");
  }
}
