import { decoder } from "./constants";

/** Detect an image media type from magic bytes (with a path-extension fallback),
 *  mirroring @openai/agents-core's `sniffImageMediaType` so `viewImage` returns the
 *  SAME media types the SDK would. Returns undefined for an unrecognized format. */
export function sniffImageMediaType(bytes: Uint8Array, path: string): string | undefined {
  if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47)
    return "image/png";
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
  if (bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38)
    return "image/gif";
  if (
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  )
    return "image/webp";
  if (bytes[0] === 0x42 && bytes[1] === 0x4d) return "image/bmp";
  if (
    (bytes[0] === 0x49 && bytes[1] === 0x49 && bytes[2] === 0x2a && bytes[3] === 0x00) ||
    (bytes[0] === 0x4d && bytes[1] === 0x4d && bytes[2] === 0x00 && bytes[3] === 0x2a)
  )
    return "image/tiff";
  if (looksLikeSvg(bytes)) return "image/svg+xml";
  return mediaTypeFromPath(path);
}

function looksLikeSvg(bytes: Uint8Array): boolean {
  const prefix = decoder
    .decode(bytes.subarray(0, Math.min(bytes.byteLength, 512)))
    .trimStart()
    .toLowerCase();
  return prefix.startsWith("<svg") || /^<\?xml[\s\S]*<svg/u.test(prefix);
}

function mediaTypeFromPath(path: string): string | undefined {
  const p = path?.trim().toLowerCase() ?? "";
  if (p.endsWith(".png")) return "image/png";
  if (p.endsWith(".jpg") || p.endsWith(".jpeg")) return "image/jpeg";
  if (p.endsWith(".gif")) return "image/gif";
  if (p.endsWith(".webp")) return "image/webp";
  if (p.endsWith(".bmp")) return "image/bmp";
  if (p.endsWith(".tif") || p.endsWith(".tiff")) return "image/tiff";
  if (p.endsWith(".svg") || p.endsWith(".svgz")) return "image/svg+xml";
  return undefined;
}
