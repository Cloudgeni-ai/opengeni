import { UnsupportedArtifactFeatureError } from "../errors";
import { normalizeSpreadsheetImageConfig } from "../spreadsheet-image";
import type { SpreadsheetImageConfig } from "../spreadsheet-types";
import { RELEASE_WORKBOOK_RESOURCE, RESERVE_WORKBOOK_RESOURCE } from "./internal";
import { SPREADSHEET_SNAPSHOT_LIMITS } from "./serialized";
import { canonicalImageUsage } from "./snapshot-images";
import { snapshotLimit } from "./snapshot-values";
import type { Worksheet } from "./worksheet";

export class ShapeCollection {
  readonly items: SpreadsheetShape[] = [];
  constructor(private readonly worksheet: Worksheet) {}
  add(_config: Record<string, unknown>): SpreadsheetShape {
    throw new UnsupportedArtifactFeatureError(
      "spreadsheet",
      "Spreadsheet shapes",
      "current spreadsheet engine",
    );
  }
  deleteAll(): void {
    if (this.items.length > 0) {
      this.items.length = 0;
      this.worksheet.workbook.markChanged(this.worksheet.id, "drawing");
    }
  }
}

export class SpreadsheetShape {
  readonly id: string;
  constructor(
    readonly worksheet: Worksheet,
    readonly config: Record<string, unknown>,
  ) {
    this.id = worksheet.workbook.allocateId("sh", this);
  }
}

export class ImageCollection {
  readonly items: SpreadsheetImage[] = [];
  constructor(private readonly worksheet: Worksheet) {}
  add(config: SpreadsheetImageConfig): SpreadsheetImage {
    snapshotLimit(
      "worksheet image count",
      this.items.length + 1,
      SPREADSHEET_SNAPSHOT_LIMITS.imagesPerSheet,
    );
    const normalized = normalizeSpreadsheetImageConfig(config);
    const usage = canonicalImageUsage(normalized);
    const workbook = this.worksheet.workbook;
    workbook[RESERVE_WORKBOOK_RESOURCE]("images");
    try {
      workbook[RESERVE_WORKBOOK_RESOURCE]("imageBytes", usage.imageBytes);
      try {
        workbook[RESERVE_WORKBOOK_RESOURCE]("imageDataUrlBytes", usage.dataUrlBytes);
      } catch (cause) {
        workbook[RELEASE_WORKBOOK_RESOURCE]("imageBytes", usage.imageBytes);
        throw cause;
      }
    } catch (cause) {
      workbook[RELEASE_WORKBOOK_RESOURCE]("images");
      throw cause;
    }
    const image = new SpreadsheetImage(this.worksheet, normalized);
    this.items.push(image);
    this.worksheet.workbook.markChanged(this.worksheet.id, "drawing");
    return image;
  }
  deleteAll(): void {
    if (this.items.length > 0) {
      let imageBytes = 0;
      let dataUrlBytes = 0;
      for (const image of this.items) {
        const usage = canonicalImageUsage(image.config);
        imageBytes += usage.imageBytes;
        dataUrlBytes += usage.dataUrlBytes;
      }
      const workbook = this.worksheet.workbook;
      workbook[RELEASE_WORKBOOK_RESOURCE]("images", this.items.length);
      workbook[RELEASE_WORKBOOK_RESOURCE]("imageBytes", imageBytes);
      workbook[RELEASE_WORKBOOK_RESOURCE]("imageDataUrlBytes", dataUrlBytes);
      this.items.length = 0;
      this.worksheet.workbook.markChanged(this.worksheet.id, "drawing");
    }
  }
}

export class SpreadsheetImage {
  readonly id: string;
  constructor(
    private readonly worksheet: Worksheet,
    readonly config: SpreadsheetImageConfig,
  ) {
    this.id = worksheet.workbook.allocateId("im", this);
  }
  inspectRecord(): Record<string, unknown> {
    return {
      kind: "drawing",
      objectKind: "image",
      id: this.id,
      sheetId: this.worksheet.id,
      alt: this.config.alt ?? null,
      anchor: this.config.anchor,
    };
  }
}
