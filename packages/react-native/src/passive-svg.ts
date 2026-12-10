/*
 * Remote logos on native. A browser draws an SVG in an <img> as a passive
 * picture, but react-native-svg turns its markup into native views that load
 * any image or style it references themselves, outside the image proxy. So
 * the app fetches each remote logo, picks the renderer from the type the
 * server found in the bytes (never from the address), and draws an SVG only
 * when it references nothing outside itself.
 */

const MAX_SVG_CHARS = 256 * 1024;
const LOGO_TIMEOUT_MS = 10_000;
const MAX_CACHED_LOGOS = 64;

/** A reference inside the document, or an inline raster image. */
const LOCAL_REFERENCE =
  /^(?:#[\w.:-]*|data:image\/(?:png|jpe?g|gif|webp);base64,[a-z0-9+/]*={0,2})$/iu;

/**
 * The SVG to draw, when it is passive: no script or embedded document, and
 * every link and `url()` inside the document. Escapes, character references
 * and entity declarations could spell a reference these checks don't see, so
 * a document using them is refused too (a plain DOCTYPE line is dropped).
 * Null when it isn't passive, or isn't an SVG.
 */
export function passiveSvg(text: string): string | null {
  if (text.length > MAX_SVG_CHARS) return null;
  // Comments and a plain DOCTYPE are dropped before checking, so what is
  // drawn is exactly what was checked.
  const xml = text.replace(/<!--[\s\S]*?-->/gu, "").replace(/<!DOCTYPE[^>[]*>/iu, "");
  if (!/<svg[\s>]/iu.test(xml)) return null;
  const body = xml.replace(/^\s*<\?xml\s[^>]*\?>/u, "");
  if (/<!(?!\[CDATA\[)|<\?|\\|&(?!(?:amp|lt|gt|quot|apos);)/iu.test(body)) return null;
  if (/<\s*(?:script|foreignObject|iframe|object|embed)\b/iu.test(xml)) return null;
  for (const css of [xml, xml.replace(/\/\*[\s\S]*?\*\//gu, "")]) {
    if (/@import|image-set\s*\(|url\s*\(\s*(?=\S)(?!['"]?\s*#)/iu.test(css)) return null;
  }
  for (const match of xml.matchAll(/href\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/giu)) {
    if (!LOCAL_REFERENCE.test((match[1] ?? match[2] ?? match[3] ?? "").trim())) return null;
  }
  return xml;
}

/** A remote logo as fetched: a passive SVG's markup, a raster image, or neither. */
export type RemoteLogo = { svg: string } | { raster: true } | null;

const loaded = new Map<string, Promise<RemoteLogo>>();

async function fetchLogo(uri: string): Promise<RemoteLogo> {
  const abort = new AbortController();
  const deadline = setTimeout(() => abort.abort(), LOGO_TIMEOUT_MS);
  try {
    const response = await fetch(uri, { signal: abort.signal });
    if (!response.ok) return null;
    const type = (response.headers.get("content-type") ?? "").split(";")[0]!.trim().toLowerCase();
    if (type === "image/svg+xml") {
      const xml = passiveSvg(await response.text());
      return xml === null ? null : { svg: xml };
    }
    return type.startsWith("image/") ? { raster: true } : null;
  } catch {
    return null;
  } finally {
    clearTimeout(deadline);
  }
}

/**
 * The remote logo at `uri`, fetched once per address while the app runs; a
 * failed fetch is tried again next time.
 */
export function loadRemoteLogo(uri: string): Promise<RemoteLogo> {
  let logo = loaded.get(uri);
  if (!logo) {
    if (loaded.size >= MAX_CACHED_LOGOS) loaded.delete(loaded.keys().next().value!);
    const fetched: Promise<RemoteLogo> = fetchLogo(uri).then((result) => {
      if (result === null && loaded.get(uri) === fetched) loaded.delete(uri);
      return result;
    });
    logo = fetched;
    loaded.set(uri, logo);
  }
  return logo;
}

/** Test seam: forget fetched logos. */
export function forgetRemoteLogos(): void {
  loaded.clear();
}
