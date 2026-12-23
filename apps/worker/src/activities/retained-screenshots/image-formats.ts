export const PNG_SIGNATURE = Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a);

export const PNG_ALLOWED_CRITICAL_CHUNKS = new Set(["IHDR", "PLTE", "IDAT", "IEND"]);

export const PNG_MAX_CHUNKS = 16_384;

export class ScreenshotValidationError extends Error {
  constructor(
    readonly reason: "invalid_content" | "oversized" | "unsupported",
    message: string,
  ) {
    super(message);
    this.name = "ScreenshotValidationError";
  }
}

export function canonicalMediaType(value: string): string {
  return value.split(";", 1)[0]!.trim().toLowerCase();
}

export function isPng(bytes: Uint8Array): boolean {
  return (
    bytes.byteLength >= PNG_SIGNATURE.byteLength &&
    PNG_SIGNATURE.every((byte, index) => bytes[index] === byte)
  );
}

export function isJpeg(bytes: Uint8Array): boolean {
  return bytes.byteLength >= 4 && bytes[0] === 0xff && bytes[1] === 0xd8;
}

export function jpegDimensions(bytes: Uint8Array): { width: number; height: number } {
  if (bytes[bytes.length - 2] !== 0xff || bytes[bytes.length - 1] !== 0xd9) {
    throw new ScreenshotValidationError(
      "invalid_content",
      "session JPEG is truncated or has trailing bytes",
    );
  }
  let offset = 2;
  while (offset + 4 <= bytes.length) {
    if (bytes[offset] !== 0xff) {
      throw new ScreenshotValidationError(
        "invalid_content",
        "session JPEG marker table is invalid",
      );
    }
    while (bytes[offset] === 0xff) offset += 1;
    const marker = bytes[offset++];
    if (marker === undefined || marker === 0xd9 || marker === 0xda) break;
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
    if (offset + 2 > bytes.length) break;
    const length = readUint16Be(bytes, offset);
    if (length < 2 || offset + length > bytes.length) {
      throw new ScreenshotValidationError("invalid_content", "session JPEG segment is invalid");
    }
    if (JPEG_SOF_MARKERS.has(marker)) {
      if (length < 7) {
        throw new ScreenshotValidationError("invalid_content", "session JPEG frame is invalid");
      }
      return {
        height: readUint16Be(bytes, offset + 3),
        width: readUint16Be(bytes, offset + 5),
      };
    }
    offset += length;
  }
  throw new ScreenshotValidationError(
    "invalid_content",
    "session JPEG has no supported frame header",
  );
}

const JPEG_SOF_MARKERS = new Set([
  0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf,
]);

export function isWebp(bytes: Uint8Array): boolean {
  return bytes.byteLength >= 20 && ascii(bytes, 0, 4) === "RIFF" && ascii(bytes, 8, 4) === "WEBP";
}

export function webpDimensions(bytes: Uint8Array): { width: number; height: number } {
  if (readUint32Le(bytes, 4) + 8 !== bytes.byteLength) {
    throw new ScreenshotValidationError("invalid_content", "session WebP RIFF length is invalid");
  }
  let offset = 12;
  while (offset + 8 <= bytes.length) {
    const type = ascii(bytes, offset, 4);
    const length = readUint32Le(bytes, offset + 4);
    const data = offset + 8;
    const next = data + length + (length & 1);
    if (next > bytes.length) {
      throw new ScreenshotValidationError("invalid_content", "session WebP chunk is truncated");
    }
    if (type === "VP8X") {
      if (length < 10) {
        throw new ScreenshotValidationError("invalid_content", "session WebP VP8X is invalid");
      }
      return {
        width: 1 + readUint24Le(bytes, data + 4),
        height: 1 + readUint24Le(bytes, data + 7),
      };
    }
    if (type === "VP8 ") {
      if (
        length < 10 ||
        bytes[data + 3] !== 0x9d ||
        bytes[data + 4] !== 0x01 ||
        bytes[data + 5] !== 0x2a
      ) {
        throw new ScreenshotValidationError("invalid_content", "session WebP VP8 frame is invalid");
      }
      return {
        width: readUint16Le(bytes, data + 6) & 0x3fff,
        height: readUint16Le(bytes, data + 8) & 0x3fff,
      };
    }
    if (type === "VP8L") {
      if (length < 5 || bytes[data] !== 0x2f) {
        throw new ScreenshotValidationError(
          "invalid_content",
          "session WebP VP8L frame is invalid",
        );
      }
      const bits = readUint32Le(bytes, data + 1);
      return {
        width: 1 + (bits & 0x3fff),
        height: 1 + ((bits >>> 14) & 0x3fff),
      };
    }
    offset = next;
  }
  throw new ScreenshotValidationError("invalid_content", "session WebP has no image frame");
}

export function assertImageDimensions(
  width: number,
  height: number,
  limits: { maxDimension: number; maxPixels: number },
): void {
  if (
    !Number.isSafeInteger(width) ||
    !Number.isSafeInteger(height) ||
    width <= 0 ||
    height <= 0 ||
    width > limits.maxDimension ||
    height > limits.maxDimension ||
    width * height > limits.maxPixels
  ) {
    throw new ScreenshotValidationError("oversized", "session image dimensions exceed policy");
  }
}

function readUint16Be(bytes: Uint8Array, offset: number): number {
  return (bytes[offset]! << 8) | bytes[offset + 1]!;
}

function readUint16Le(bytes: Uint8Array, offset: number): number {
  return bytes[offset]! | (bytes[offset + 1]! << 8);
}

function readUint24Le(bytes: Uint8Array, offset: number): number {
  return bytes[offset]! | (bytes[offset + 1]! << 8) | (bytes[offset + 2]! << 16);
}

function readUint32Le(bytes: Uint8Array, offset: number): number {
  return (
    (bytes[offset]! |
      (bytes[offset + 1]! << 8) |
      (bytes[offset + 2]! << 16) |
      (bytes[offset + 3]! << 24)) >>>
    0
  );
}

export function ascii(bytes: Uint8Array, offset: number, length: number): string {
  return String.fromCharCode(...bytes.subarray(offset, offset + length));
}

export function base64Sextet(code: number): number {
  if (code >= 0x41 && code <= 0x5a) return code - 0x41;
  if (code >= 0x61 && code <= 0x7a) return code - 0x61 + 26;
  if (code >= 0x30 && code <= 0x39) return code - 0x30 + 52;
  return code === 0x2b ? 62 : 63;
}

export function readUint32(bytes: Uint8Array, offset: number): number {
  return (
    ((bytes[offset]! << 24) |
      (bytes[offset + 1]! << 16) |
      (bytes[offset + 2]! << 8) |
      bytes[offset + 3]!) >>>
    0
  );
}

export function asciiChunkType(bytes: Uint8Array, offset: number): string {
  const chars = [bytes[offset], bytes[offset + 1], bytes[offset + 2], bytes[offset + 3]];
  if (
    chars.some(
      (value) => value === undefined || value < 65 || (value > 90 && value < 97) || value > 122,
    )
  ) {
    throw new ScreenshotValidationError(
      "invalid_content",
      "computer screenshot PNG chunk type is invalid",
    );
  }
  return String.fromCharCode(...(chars as number[]));
}

export function isCriticalChunk(type: string): boolean {
  return type.charCodeAt(0) >= 65 && type.charCodeAt(0) <= 90;
}

export function validPngColorMode(
  bitDepth: number | undefined,
  colorType: number | undefined,
): boolean {
  if (bitDepth === undefined || colorType === undefined) return false;
  switch (colorType) {
    case 0:
      return [1, 2, 4, 8, 16].includes(bitDepth);
    case 2:
    case 4:
    case 6:
      return bitDepth === 8 || bitDepth === 16;
    case 3:
      return [1, 2, 4, 8].includes(bitDepth);
    default:
      return false;
  }
}

const CRC32_TABLE = Uint32Array.from({ length: 256 }, (_, value) => {
  let current = value;
  for (let bit = 0; bit < 8; bit += 1) {
    current = (current & 1) !== 0 ? 0xedb88320 ^ (current >>> 1) : current >>> 1;
  }
  return current >>> 0;
});

export function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of bytes) crc = CRC32_TABLE[(crc ^ byte) & 0xff]! ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}
