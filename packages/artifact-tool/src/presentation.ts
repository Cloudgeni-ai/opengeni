import type { FileBlob } from "./file-blob";
import { defineHelpEntries, filterHelpEntries } from "./inspection";
import type {
  PresentationFidelityIssue,
  PresentationLossPreservationEnvelope,
  PresentationPptxExportOptions,
  PresentationPptxImportOptions,
} from "./presentation-pptx-api";
import { presentationLossState } from "./presentation-pptx-state";
import { chartSeriesShareXValues } from "./presentation/charts";
import {
  InvalidPresentationInputError,
  type PresentationCreateOptions,
  type PresentationExportOptions,
  type PresentationImageResolution,
  type PresentationImageResolver,
  type PresentationInspectOptions,
  type PresentationInspectResult,
  type PresentationResolvedObject,
} from "./presentation/contract";
import { imageUriScheme, validateImageUriPolicy } from "./presentation/images";
import {
  assertRenderPixelBudget,
  montageDimensions,
  validateRenderScale,
} from "./presentation/montage";
import { validatePresentation } from "./presentation/presentation-validation";
import { type Slide, SlideCollection } from "./presentation/slides";
import {
  PresentationLayoutCollection,
  PresentationMasterCollection,
} from "./presentation/templates";
import { MAX_IMAGE_URI_LENGTH, assertSafeText, validatePosition } from "./presentation/validation";
import { boundPresentationRecords, jsonBlob, projectRecord } from "./presentation/values";
import type { HelpOptions } from "./spreadsheet-types";

export {
  PPTX_MEDIA_TYPE,
  PresentationFidelityError,
  PresentationSecurityError,
  type PresentationFidelityIssue,
  type PresentationLossPreservationEnvelope,
  type PresentationPptxExportOptions,
  type PresentationPptxFeature,
  type PresentationPptxImportLimits,
  type PresentationPptxImportOptions,
} from "./presentation-pptx-api";
export { assertRenderPixelBudget as assertPresentationRenderPixelBudget } from "./presentation/montage";
export {
  colorValue as presentationColorValue,
  truncate as truncatePresentationText,
} from "./presentation/values";
export {
  PresentationChartSeries,
  PresentationChartSeriesCollection,
  PresentationChart,
  PresentationChartCollection,
} from "./presentation/charts";
export * from "./presentation/contract";
export * from "./presentation/groups";
export { PresentationImage, PresentationImageCollection } from "./presentation/images";
export * from "./presentation/shapes";
export * from "./presentation/slides";
export {
  PresentationTableCell,
  PresentationTable,
  PresentationTableCollection,
} from "./presentation/tables";
export * from "./presentation/templates";

const PRESENTATION_HELP_ENTRIES = defineHelpEntries([
  ["Presentation.create", "Create editable deck", "Presentation.create()"],
  ["deck.slides.add", "Add slide", "deck.slides.add()"],
  [
    "slide.shapes.add",
    "Add positioned text or shape",
    'slide.shapes.add({ geometry: "textbox", text, position })',
  ],
  [
    "slide.charts.add",
    "Add chart data",
    'slide.charts.add("bar", { categories, series: [{ name, values }] })',
  ],
  ["slide.tables.add", "Add table", "slide.tables.add({ rows, position })"],
  ["slide.images.add", "Add image", "slide.images.add({ dataUrl, name, position })"],
  [
    "deck.inspect",
    "Inspect deck records",
    'await deck.inspect({ kind: "slide,textbox,chart,table" })',
  ],
  [
    "deck.export",
    "Export SVG, PNG, WebP, or layout",
    'await deck.export({ format: "png", montage: true })',
  ],
  [
    "PresentationFile.importPptx",
    "Import editable PPTX",
    "await PresentationFile.importPptx(blob)",
  ],
  ["PresentationFile.exportPptx", "Export PPTX", "await PresentationFile.exportPptx(deck)"],
]);

/**
 * Skill-compatible TypeScript reference presentation. Native production
 * presentation editing remains unsupported and must fail closed until the
 * Rust modality is feature-complete.
 */
export class Presentation {
  readonly slides: SlideCollection;
  readonly masters: PresentationMasterCollection;
  readonly layouts: PresentationLayoutCollection;
  readonly slideSize: { width: number; height: number };
  private readonly objects = new Map<string, unknown>();
  private readonly imageResolver: PresentationImageResolver | undefined;
  private readonly allowedImageUriSchemes: ReadonlySet<string>;
  private nextId = 1;

  private constructor(options: PresentationCreateOptions = {}) {
    this.slideSize = options.slideSize ?? { width: 1280, height: 720 };
    validatePosition(
      { left: 0, top: 0, width: this.slideSize.width, height: this.slideSize.height },
      "slideSize",
    );
    this.imageResolver = options.imageResolver;
    this.allowedImageUriSchemes = validateImageUriPolicy(
      options.imageResolver,
      options.allowedImageUriSchemes,
    );
    this.slides = new SlideCollection(this);
    this.masters = new PresentationMasterCollection(this);
    this.layouts = new PresentationLayoutCollection(this);
    this.register("pr", this);
  }

  static create(options: PresentationCreateOptions = {}): Presentation {
    return new Presentation(options);
  }

  assertImageUriAccepted(uri: string): void {
    assertSafeText(uri, "image uri", MAX_IMAGE_URI_LENGTH);
    const scheme = imageUriScheme(uri);
    if (!this.imageResolver || !this.allowedImageUriSchemes.has(scheme)) {
      throw new InvalidPresentationInputError(
        "image uri",
        "requires an injected resolver and an explicitly allowed URI scheme",
      );
    }
  }

  async resolveImageUri(reference: {
    uri: string;
    imageId: string;
    name: string;
  }): Promise<PresentationImageResolution> {
    this.assertImageUriAccepted(reference.uri);
    if (!this.imageResolver) {
      throw new InvalidPresentationInputError("image resolver", "is not configured");
    }
    return await this.imageResolver(reference);
  }

  allocateId(
    prefix: "sl" | "sh" | "ch" | "im" | "tb" | "gp" | "mt" | "ly",
    value: unknown,
  ): string {
    return this.register(prefix, value);
  }

  resolve<T extends PresentationResolvedObject = PresentationResolvedObject>(id: string): T {
    const value = this.objects.get(id);
    if (value === undefined) throw new Error(`Unknown presentation object id: ${id}`);
    return value as T;
  }

  async inspect(options: PresentationInspectOptions = {}): Promise<PresentationInspectResult> {
    const requested = new Set(
      (options.kind ?? "deck,master,layout,slide,textbox,shape,image,chart,table,group,notes")
        .split(",")
        .map((value) => value.trim())
        .filter(Boolean)
        .map((value) => (value === "comments" ? "thread" : value)),
    );
    const records: Array<Record<string, unknown>> = [];
    if (requested.has("deck")) {
      records.push({
        kind: "deck",
        id: "pr/1",
        slides: this.slides.items.length,
        width: this.slideSize.width,
        height: this.slideSize.height,
      });
    }
    if (requested.has("master")) {
      for (const master of this.masters.items) records.push(master.inspectRecord());
    }
    if (requested.has("layout")) {
      for (const layout of this.layouts.items) records.push(layout.inspectRecord());
    }
    for (const [index, slide] of this.slides.items.entries()) {
      if (requested.has("slide")) records.push(slide.inspectRecord(index));
      for (const shape of slide.shapes.items) {
        const kind = shape.geometry === "textbox" ? "textbox" : "shape";
        if (requested.has(kind) || (kind === "textbox" && requested.has("shape"))) {
          records.push(shape.inspectRecord(index));
        }
      }
      if (requested.has("chart")) {
        for (const chart of slide.charts.items) records.push(chart.inspectRecord(index));
      }
      if (requested.has("image")) {
        for (const image of slide.images.items) records.push(image.inspectRecord(index));
      }
      if (requested.has("table")) {
        for (const table of slide.tables.items) records.push(table.inspectRecord(index));
      }
      if (requested.has("group")) {
        for (const group of slide.groups.items) records.push(group.inspectRecord(index));
      }
      if (requested.has("notes") && slide.notes.toString().length > 0) {
        records.push({
          kind: "notes",
          id: `${slide.id}/notes`,
          slide: index + 1,
          text: slide.notes.toString(),
        });
      }
    }

    const search = options.search?.toLocaleLowerCase();
    let filtered = search
      ? records.filter((record) => JSON.stringify(record).toLocaleLowerCase().includes(search))
      : records;
    if (options.target) filtered = filtered.filter((record) => record.id === options.target!.id);
    filtered = filtered.map((record) => projectRecord(record, options.include, options.exclude));
    return boundPresentationRecords(filtered, options.maxChars ?? 20_000);
  }

  help(query: string, options: HelpOptions = {}): PresentationInspectResult {
    if (typeof query !== "string") {
      throw new InvalidPresentationInputError("help query", "must be a string");
    }
    const records = filterHelpEntries(PRESENTATION_HELP_ENTRIES, query, options.search);
    return boundPresentationRecords(records, options.maxChars ?? 6_000);
  }

  async export(options: PresentationExportOptions): Promise<FileBlob> {
    if (!options || typeof options !== "object") {
      throw new InvalidPresentationInputError("export options", "must be an object");
    }
    if (!(["svg", "png", "layout", "webp"] as const).includes(options.format)) {
      throw new InvalidPresentationInputError("export format", "is not supported");
    }
    validatePresentation(this, options.format !== "layout");
    if (options.format === "layout") {
      if (options.slide) {
        this.assertOwns(options.slide);
        return jsonBlob(
          options.slide.layoutSnapshot(this.slides.items.indexOf(options.slide)),
          `slide-${this.slides.items.indexOf(options.slide) + 1}.layout.json`,
        );
      }
      return jsonBlob(this.layoutSnapshot(), "presentation.layout.json");
    }
    const scale = options.scale ?? 1;
    validateRenderScale(scale);
    if (options.montage) {
      const dimensions = montageDimensions(this, options.columns, options.gap);
      if (options.format !== "svg") {
        assertRenderPixelBudget(dimensions.width, dimensions.height, scale);
      }
      const { executePresentationRender } =
        await import("@opengeni/artifact-tool/presentation/render");
      return await executePresentationRender({
        kind: "montage",
        presentation: this,
        format: options.format,
        scale,
        name: `presentation-montage.${options.format}`,
        dimensions,
      });
    }
    const slide =
      options.slide ?? (this.slides.items.length === 1 ? this.slides.items[0] : undefined);
    if (!slide) {
      throw new Error(
        "A slide is required when exporting a multi-slide presentation without montage: true",
      );
    }
    this.assertOwns(slide);
    if (options.format !== "svg") {
      assertRenderPixelBudget(this.slideSize.width, this.slideSize.height, scale);
    }
    const { executePresentationRender } =
      await import("@opengeni/artifact-tool/presentation/render");
    return await executePresentationRender({
      kind: "slide",
      slide,
      format: options.format,
      scale,
      name: `slide-${this.slides.items.indexOf(slide) + 1}.${options.format}`,
      dimensions: this.slideSize,
    });
  }

  layoutSnapshot(): Record<string, unknown> {
    return {
      kind: "presentation-layout",
      slideSize: { ...this.slideSize },
      masters: this.masters.items.map((master) => master.toProto()),
      layouts: this.layouts.items.map((layout) => layout.toProto()),
      slides: this.slides.items.map((slide, index) => slide.layoutSnapshot(index)),
    };
  }

  private register(prefix: string, value: unknown): string {
    const id = `${prefix}/${this.nextId++}`;
    this.objects.set(id, value);
    return id;
  }

  private assertOwns(slide: Slide): void {
    if (slide.presentation !== this) throw new Error("Slide belongs to another presentation");
  }
}

// oxlint-disable-next-line typescript/no-extraneous-class -- skill-compatible codec facade
export class PresentationFile {
  static async exportPptx(
    presentation: Presentation,
    options: PresentationPptxExportOptions = {},
  ): Promise<FileBlob> {
    validatePresentation(presentation, true);
    const { exportPresentationPptx } = await import("@opengeni/artifact-tool/presentation/pptx");
    return await exportPresentationPptx(presentation, options);
  }

  static async importPptx(
    input: FileBlob | Blob | ArrayBuffer | Uint8Array,
    options: PresentationPptxImportOptions = {},
  ): Promise<Presentation> {
    const { importPresentationPptx } = await import("@opengeni/artifact-tool/presentation/pptx");
    return await importPresentationPptx(input, options);
  }

  static fidelityReport(presentation: Presentation): readonly PresentationFidelityIssue[] {
    const issues: PresentationFidelityIssue[] = [];
    if (
      presentation.masters.items.length > 1 ||
      presentation.masters.items.some((master) => master.elements.length > 0)
    ) {
      issues.push({
        code: "content-preserved-in-source",
        severity: "warning",
        feature: "master",
        message:
          "Master hierarchy is editable but requires the package-native PPTX writer for regeneration",
      });
    }
    if (
      presentation.layouts.items.length > 1 ||
      presentation.layouts.items.some((layout) => layout.elements.length > 0)
    ) {
      issues.push({
        code: "content-preserved-in-source",
        severity: "warning",
        feature: "layout",
        message:
          "Layout inheritance is editable but requires the package-native PPTX writer for regeneration",
      });
    }
    if (presentation.slides.items.some((slide) => slide.groups.items.length > 0)) {
      issues.push({
        code: "group-will-be-flattened",
        severity: "warning",
        feature: "group",
        message:
          "PptxGenJS cannot emit group scene nodes; explicit lossy export flattens their children",
      });
    }
    for (const slide of presentation.slides.items) {
      for (const chart of slide.charts.items) {
        if (
          (chart.type === "scatter" || chart.type === "bubble") &&
          !chartSeriesShareXValues(chart)
        ) {
          issues.push({
            code: "style-approximated",
            severity: "warning",
            feature: "unsupported-chart",
            message: `Chart ${chart.id} has different X values per series; the fallback PPTX writer only supports one shared X vector`,
          });
        }
      }
    }
    const provenance = presentationLossState(presentation);
    if (provenance?.unsupportedParts.length) {
      issues.push({
        code: "content-preserved-in-source",
        severity: "warning",
        feature: "theme",
        message: "Validated source-only OOXML parts cannot be regenerated after model edits",
        parts: [...provenance.unsupportedParts],
      });
    }
    return issues;
  }

  static lossPreservationEnvelope(
    presentation: Presentation,
  ): PresentationLossPreservationEnvelope | null {
    const envelope = presentationLossState(presentation);
    return envelope
      ? {
          ...envelope,
          sourceBytes: envelope.sourceBytes.slice(),
          unsupportedParts: [...envelope.unsupportedParts],
        }
      : null;
  }
}
