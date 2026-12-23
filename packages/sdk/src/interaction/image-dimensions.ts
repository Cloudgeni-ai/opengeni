import { BROWSER_FRAME_MAX_DIMENSION, BROWSER_FRAME_MAX_PIXELS } from "./constants";
import type { BrowserFrameMetadata } from "./frames";

export function imageDimensions(
  data: Uint8Array,
  mediaType: BrowserFrameMetadata["mediaType"],
): { width: number; height: number } {
  const dimensions = mediaType === "image/png" ? pngDimensions(data) : jpegDimensions(data);
  assertImageDimensions(dimensions.width, dimensions.height);
  return dimensions;
}

export function assertImageDimensions(width: number, height: number): void {
  if (
    !Number.isSafeInteger(width) ||
    !Number.isSafeInteger(height) ||
    width < 1 ||
    height < 1 ||
    width > BROWSER_FRAME_MAX_DIMENSION ||
    height > BROWSER_FRAME_MAX_DIMENSION ||
    width * height > BROWSER_FRAME_MAX_PIXELS
  ) {
    throw new Error("browser image dimensions exceed their bounded envelope");
  }
}

function pngDimensions(data: Uint8Array): { width: number; height: number } {
  const signature = [137, 80, 78, 71, 13, 10, 26, 10];
  if (
    data.byteLength < 24 ||
    !signature.every((byte, index) => data[index] === byte) ||
    String.fromCharCode(...data.slice(12, 16)) !== "IHDR"
  ) {
    throw new Error("browser returned an invalid PNG image");
  }
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  return { width: view.getUint32(16), height: view.getUint32(20) };
}

function jpegDimensions(data: Uint8Array): { width: number; height: number } {
  if (data.byteLength < 4 || data[0] !== 0xff || data[1] !== 0xd8) {
    throw new Error("browser returned an invalid JPEG image");
  }
  let offset = 2;
  while (offset + 3 < data.byteLength) {
    if (data[offset] !== 0xff) {
      offset += 1;
      continue;
    }
    let marker = data[offset + 1]!;
    while (marker === 0xff) {
      offset += 1;
      marker = data[offset + 1]!;
    }
    if (
      marker === 0xd8 ||
      marker === 0xd9 ||
      marker === 0x01 ||
      (marker >= 0xd0 && marker <= 0xd7)
    ) {
      offset += 2;
      continue;
    }
    if (offset + 3 >= data.byteLength) break;
    const length = (data[offset + 2]! << 8) | data[offset + 3]!;
    if (length < 2 || offset + 2 + length > data.byteLength) break;
    if (isJpegStartOfFrame(marker)) {
      if (length < 7 || offset + 8 >= data.byteLength) break;
      return {
        height: (data[offset + 5]! << 8) | data[offset + 6]!,
        width: (data[offset + 7]! << 8) | data[offset + 8]!,
      };
    }
    offset += 2 + length;
  }
  throw new Error("browser returned a JPEG without dimensions");
}

function isJpegStartOfFrame(marker: number): boolean {
  return (
    (marker >= 0xc0 && marker <= 0xc3) ||
    (marker >= 0xc5 && marker <= 0xc7) ||
    (marker >= 0xc9 && marker <= 0xcb) ||
    (marker >= 0xcd && marker <= 0xcf)
  );
}

export function utf8Bytes(value: string): number {
  return new TextEncoder().encode(value).byteLength;
}
