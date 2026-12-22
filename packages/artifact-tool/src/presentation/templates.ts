import type { Presentation } from "../presentation";
import {
  InvalidPresentationInputError,
  type PresentationFill,
  type PresentationImageConfig,
  type PresentationLayoutConfig,
  type PresentationMasterConfig,
  type PresentationTemplateElement,
} from "./contract";
import { assertSafeText } from "./validation";
import { colorValue } from "./values";

class PresentationPlaceholderCollection {
  constructor(private readonly elements: readonly PresentationTemplateElement[]) {}

  summary(): { count: number; names: string[] } {
    const names = this.elements
      .filter(
        (element): element is Extract<PresentationTemplateElement, { kind: "shape" }> =>
          element.kind === "shape" && element.config.placeholder !== undefined,
      )
      .map((element) => element.config.name ?? element.config.placeholder?.type ?? "Placeholder");
    return { count: names.length, names };
  }
}

export class PresentationMaster {
  readonly id: string;
  name: string;
  background: PresentationFill;
  readonly elements: PresentationTemplateElement[];
  readonly placeholders: PresentationPlaceholderCollection;

  constructor(
    readonly presentation: Presentation,
    config: PresentationMasterConfig = {},
  ) {
    this.id = presentation.allocateId("mt", this);
    this.name = config.name ?? this.id;
    assertSafeText(this.name, "master name", 512);
    this.background = config.background ?? "white";
    colorValue(this.background);
    this.elements = (config.elements ?? []).map(cloneTemplateElement);
    this.placeholders = new PresentationPlaceholderCollection(this.elements);
  }

  inspectRecord(): Record<string, unknown> {
    return {
      kind: "master",
      id: this.id,
      name: this.name,
      elements: this.elements.length,
      placeholders: this.placeholders.summary(),
    };
  }

  toProto(): Record<string, unknown> {
    return {
      id: this.id,
      type: "master",
      name: this.name,
      background: this.background,
      elements: this.elements.map(cloneTemplateElement),
    };
  }
}

export class PresentationLayout {
  readonly id: string;
  name: string;
  masterId: string | undefined;
  background: PresentationFill;
  readonly elements: PresentationTemplateElement[];
  readonly placeholders: PresentationPlaceholderCollection;

  get parentLayoutId(): string | undefined {
    return this.masterId;
  }

  constructor(
    readonly presentation: Presentation,
    config: PresentationLayoutConfig = {},
  ) {
    this.id = presentation.allocateId("ly", this);
    this.name = config.name ?? this.id;
    assertSafeText(this.name, "layout name", 512);
    if (
      config.masterId !== undefined &&
      config.parentLayoutId !== undefined &&
      config.masterId !== config.parentLayoutId
    ) {
      throw new InvalidPresentationInputError(
        "layout masterId",
        "conflicts with the parentLayoutId compatibility alias",
      );
    }
    this.masterId = config.masterId ?? config.parentLayoutId;
    if (this.masterId !== undefined) assertSafeText(this.masterId, "layout master id", 512);
    this.background = config.background ?? "white";
    colorValue(this.background);
    this.elements = (config.elements ?? []).map(cloneTemplateElement);
    this.placeholders = new PresentationPlaceholderCollection(this.elements);
  }

  inspectRecord(): Record<string, unknown> {
    return {
      kind: "layout",
      id: this.id,
      name: this.name,
      masterId: this.masterId,
      parentLayoutId: this.masterId,
      elements: this.elements.length,
      placeholders: this.placeholders.summary(),
    };
  }

  toProto(): Record<string, unknown> {
    return {
      id: this.id,
      type: "layout",
      name: this.name,
      masterId: this.masterId,
      parentLayoutId: this.masterId,
      background: this.background,
      elements: this.elements.map(cloneTemplateElement),
    };
  }
}

export class PresentationMasterCollection {
  readonly items: PresentationMaster[] = [];

  constructor(private readonly presentation: Presentation) {}

  add(config: PresentationMasterConfig = {}): PresentationMaster {
    const master = new PresentationMaster(this.presentation, config);
    this.items.push(master);
    return master;
  }

  getItem(index: number): PresentationMaster {
    const master = this.items[index];
    if (!master) throw new Error(`Presentation master index out of range: ${index}`);
    return master;
  }
}

export class PresentationLayoutCollection {
  readonly items: PresentationLayout[] = [];

  constructor(private readonly presentation: Presentation) {}

  add(config: PresentationLayoutConfig = {}): PresentationLayout {
    if (
      (config.masterId ?? config.parentLayoutId) !== undefined &&
      !this.presentation.masters.items.some(
        (master) => master.id === (config.masterId ?? config.parentLayoutId),
      )
    ) {
      throw new InvalidPresentationInputError(
        "layout parentLayoutId",
        "must reference a master in the same presentation",
      );
    }
    const layout = new PresentationLayout(this.presentation, config);
    this.items.push(layout);
    return layout;
  }

  getItem(index: number): PresentationLayout {
    const layout = this.items[index];
    if (!layout) throw new Error(`Presentation layout index out of range: ${index}`);
    return layout;
  }
}

function cloneTemplateElement(element: PresentationTemplateElement): PresentationTemplateElement {
  if (!element || typeof element !== "object") {
    throw new InvalidPresentationInputError("template element", "must be an object");
  }
  switch (element.kind) {
    case "shape":
      return {
        kind: "shape",
        config: {
          ...element.config,
          ...(element.config.position ? { position: { ...element.config.position } } : {}),
          ...(element.config.line ? { line: { ...element.config.line } } : {}),
          ...(element.config.textStyle ? { textStyle: { ...element.config.textStyle } } : {}),
        },
      };
    case "chart":
      return {
        kind: "chart",
        type: element.type,
        ...(element.config
          ? {
              config: {
                ...element.config,
                ...(element.config.position ? { position: { ...element.config.position } } : {}),
                ...(element.config.categories
                  ? { categories: [...element.config.categories] }
                  : {}),
                ...(element.config.series
                  ? {
                      series: element.config.series.map((series) => ({
                        ...series,
                        ...(series.categories ? { categories: [...series.categories] } : {}),
                        ...(series.values ? { values: [...series.values] } : {}),
                        ...(series.xValues ? { xValues: [...series.xValues] } : {}),
                        ...(series.bubbleSizes ? { bubbleSizes: [...series.bubbleSizes] } : {}),
                        ...(series.line ? { line: { ...series.line } } : {}),
                      })),
                    }
                  : {}),
                ...(element.config.legend ? { legend: { ...element.config.legend } } : {}),
                ...(element.config.xAxis ? { xAxis: { ...element.config.xAxis } } : {}),
                ...(element.config.yAxis ? { yAxis: { ...element.config.yAxis } } : {}),
                ...(element.config.dataLabels
                  ? { dataLabels: { ...element.config.dataLabels } }
                  : {}),
              },
            }
          : {}),
      };
    case "image": {
      const config = element.config;
      return {
        kind: "image",
        config: {
          ...config,
          ...(config.blob !== undefined
            ? {
                blob:
                  config.blob instanceof Uint8Array ? config.blob.slice() : config.blob.slice(0),
              }
            : {}),
          ...(config.position ? { position: { ...config.position } } : {}),
          ...(config.frame ? { frame: { ...config.frame } } : {}),
          ...(config.crop ? { crop: { ...config.crop } } : {}),
        } as PresentationImageConfig,
      };
    }
    case "table":
      return {
        kind: "table",
        config: {
          ...element.config,
          ...(element.config.position ? { position: { ...element.config.position } } : {}),
          rows: element.config.rows.map((row) =>
            row.map((cell) =>
              cell === null || typeof cell === "string"
                ? cell
                : {
                    ...cell,
                    ...(cell.textStyle ? { textStyle: { ...cell.textStyle } } : {}),
                  },
            ),
          ),
          ...(element.config.columnWidths
            ? { columnWidths: [...element.config.columnWidths] }
            : {}),
          ...(element.config.rowHeights ? { rowHeights: [...element.config.rowHeights] } : {}),
          ...(element.config.line ? { line: { ...element.config.line } } : {}),
          ...(element.config.textStyle ? { textStyle: { ...element.config.textStyle } } : {}),
        },
      };
  }
}
