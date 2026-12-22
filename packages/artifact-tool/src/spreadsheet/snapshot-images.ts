import { EXCEL_MAX_COLUMNS, EXCEL_MAX_ROWS } from "../spreadsheet-address";
import { normalizeSpreadsheetImageConfig } from "../spreadsheet-image";
import type { SpreadsheetImageConfig } from "../spreadsheet-types";
import { SPREADSHEET_SNAPSHOT_LIMITS, type SnapshotValidationState } from "./serialized";
import {
  boundedUtf8Bytes,
  snapshotAggregate,
  snapshotArray,
  snapshotFiniteNumber,
  snapshotInteger,
  snapshotLimit,
  snapshotRecord,
  snapshotString,
} from "./snapshot-values";

export function validateSnapshotImages(
  value: unknown,
  path: string,
  state: SnapshotValidationState,
): void {
  const images = snapshotArray(value, path, SPREADSHEET_SNAPSHOT_LIMITS.imagesPerSheet);
  state.images = snapshotAggregate(
    "spreadsheet snapshot images",
    state.images,
    images.length,
    SPREADSHEET_SNAPSHOT_LIMITS.imagesTotal,
  );
  for (let index = 0; index < images.length; index += 1) {
    const imagePath = `${path}[${index}]`;
    const image = snapshotRecord(
      images[index],
      imagePath,
      ["anchor"],
      ["dataUrl", "blob", "contentType", "alt"],
    );
    let imageBytes = 0;
    const hasDataUrl = image.dataUrl !== undefined;
    const hasBlob = image.blob !== undefined;
    if (hasDataUrl === hasBlob) {
      throw new TypeError(`${imagePath} must contain exactly one of dataUrl or blob`);
    }
    let detectedContentType: string | null = null;
    if (hasDataUrl) {
      if (typeof image.dataUrl !== "string") {
        throw new TypeError(`${imagePath}.dataUrl must be a string`);
      }
      boundedUtf8Bytes(
        image.dataUrl,
        SPREADSHEET_SNAPSHOT_LIMITS.imageDataUrlBytesEach,
        `${imagePath}.dataUrl`,
      );
      const dataUrl = image.dataUrl;
      const parsed = validateRasterDataUrl(dataUrl, `${imagePath}.dataUrl`);
      imageBytes += parsed.bytes;
      detectedContentType = parsed.contentType;
    }
    if (hasBlob) {
      if (
        !(image.blob instanceof ArrayBuffer) ||
        Object.getPrototypeOf(image.blob) !== ArrayBuffer.prototype ||
        Reflect.ownKeys(image.blob).length !== 0
      ) {
        throw new TypeError(`${imagePath}.blob must be an ArrayBuffer`);
      }
      imageBytes += image.blob.byteLength;
    }
    snapshotLimit(
      "spreadsheet snapshot image bytes",
      imageBytes,
      SPREADSHEET_SNAPSHOT_LIMITS.imageBytesEach,
    );
    state.imageBytes = snapshotAggregate(
      "spreadsheet snapshot image bytes",
      state.imageBytes,
      imageBytes,
      SPREADSHEET_SNAPSHOT_LIMITS.imageBytesTotal,
    );
    if (image.contentType === undefined) {
      if (hasBlob) throw new TypeError(`${imagePath}.contentType is required for blob images`);
    } else {
      const contentType = snapshotString(image.contentType, `${imagePath}.contentType`, state);
      if (!SNAPSHOT_RASTER_CONTENT_TYPES.has(contentType)) {
        throw new TypeError(`${imagePath}.contentType must identify a supported raster image`);
      }
      if (detectedContentType && contentType !== detectedContentType) {
        throw new TypeError(`${imagePath}.contentType does not match its dataUrl`);
      }
    }
    if (image.alt !== undefined) snapshotString(image.alt, `${imagePath}.alt`, state);

    const anchor = snapshotRecord(image.anchor, `${imagePath}.anchor`, ["from", "extent"]);
    const from = snapshotRecord(
      anchor.from,
      `${imagePath}.anchor.from`,
      ["row", "col"],
      ["rowOffsetPx", "colOffsetPx"],
    );
    snapshotInteger(from.row, `${imagePath}.anchor.from.row`, 0, EXCEL_MAX_ROWS - 1);
    snapshotInteger(from.col, `${imagePath}.anchor.from.col`, 0, EXCEL_MAX_COLUMNS - 1);
    for (const key of ["rowOffsetPx", "colOffsetPx"] as const) {
      if (from[key] !== undefined) {
        snapshotFiniteNumber(from[key], `${imagePath}.anchor.from.${key}`, {
          nonNegative: true,
          maximum: SPREADSHEET_SNAPSHOT_LIMITS.imageOffsetPx,
        });
      }
    }
    const extent = snapshotRecord(anchor.extent, `${imagePath}.anchor.extent`, [
      "widthPx",
      "heightPx",
    ]);
    snapshotFiniteNumber(extent.widthPx, `${imagePath}.anchor.extent.widthPx`, {
      positive: true,
      maximum: SPREADSHEET_SNAPSHOT_LIMITS.imageExtentPx,
    });
    snapshotFiniteNumber(extent.heightPx, `${imagePath}.anchor.extent.heightPx`, {
      positive: true,
      maximum: SPREADSHEET_SNAPSHOT_LIMITS.imageExtentPx,
    });

    // Decode and verify the actual raster signature during preflight. This guarantees malformed
    // media fails before Workbook construction, while the canonical copy can be reused by restore.
    const normalized = normalizeSpreadsheetImageConfig(image as unknown as SpreadsheetImageConfig);
    const canonicalDataUrlBytes = boundedUtf8Bytes(
      normalized.dataUrl!,
      SPREADSHEET_SNAPSHOT_LIMITS.imageDataUrlBytesEach,
      `${imagePath}.dataUrl`,
    );
    state.imageDataUrlBytes = snapshotAggregate(
      "spreadsheet snapshot canonical image data URL bytes",
      state.imageDataUrlBytes,
      canonicalDataUrlBytes,
      SPREADSHEET_SNAPSHOT_LIMITS.imageDataUrlBytesTotal,
    );
    state.normalizedImages.push(normalized);
  }
}

const SNAPSHOT_RASTER_CONTENT_TYPES = new Set([
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
]);

function validateRasterDataUrl(
  dataUrl: string,
  path: string,
): { contentType: string; bytes: number } {
  const comma = dataUrl.indexOf(",");
  if (comma < 0) throw new TypeError(`${path} must be a base64 raster data URL`);
  const prefix = dataUrl.slice(0, comma);
  const contentType = prefix.slice("data:".length, -";base64".length).toLowerCase();
  if (
    !prefix.toLowerCase().endsWith(";base64") ||
    !prefix.toLowerCase().startsWith("data:image/") ||
    !SNAPSHOT_RASTER_CONTENT_TYPES.has(contentType)
  ) {
    throw new TypeError(`${path} must be a supported base64 raster data URL`);
  }
  const payload = dataUrl.slice(comma + 1);
  if (payload.length === 0 || payload.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(payload)) {
    throw new TypeError(`${path} contains invalid base64 image data`);
  }
  const padding = payload.endsWith("==") ? 2 : payload.endsWith("=") ? 1 : 0;
  return { contentType, bytes: (payload.length / 4) * 3 - padding };
}

export function canonicalImageUsage(config: SpreadsheetImageConfig): {
  imageBytes: number;
  dataUrlBytes: number;
} {
  const dataUrl = config.dataUrl!;
  const comma = dataUrl.indexOf(",");
  const payloadLength = dataUrl.length - comma - 1;
  const padding = dataUrl.endsWith("==") ? 2 : dataUrl.endsWith("=") ? 1 : 0;
  return {
    imageBytes: (payloadLength / 4) * 3 - padding,
    // Canonical raster URLs contain ASCII only, so code units equal UTF-8 bytes.
    dataUrlBytes: dataUrl.length,
  };
}
