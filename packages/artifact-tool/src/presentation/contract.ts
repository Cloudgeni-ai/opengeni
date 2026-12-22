import type { Presentation } from "../presentation";
import type { PresentationChart } from "./charts";
import type { PresentationGroup } from "./groups";
import type { PresentationImage } from "./images";
import type { PresentationShape } from "./shapes";
import type { Slide } from "./slides";
import type { PresentationTable } from "./tables";
import type { PresentationLayout, PresentationMaster } from "./templates";

export type PresentationPosition = {
  left: number;
  top: number;
  width: number;
  height: number;
};

export type PresentationFill = string | { type?: "solid"; color: string };

export type PresentationLine = {
  style?: "solid" | "dash" | "dot" | "none";
  fill?: PresentationFill;
  width?: number;
};

export type PresentationTextStyle = {
  fontFamily?: string;
  fontSize?: number;
  bold?: boolean;
  italic?: boolean;
  underline?: boolean;
  color?: string;
  alignment?: "left" | "center" | "right" | "justify";
  verticalAlignment?: "top" | "middle" | "bottom";
};

export type PresentationShapeGeometry =
  | "textbox"
  | "rect"
  | "roundRect"
  | "ellipse"
  | "triangle"
  | "rightArrow"
  | "line";

export type PresentationShapeConfig = {
  geometry: PresentationShapeGeometry;
  name?: string;
  position?: Partial<PresentationPosition>;
  fill?: PresentationFill;
  line?: PresentationLine;
  text?: string;
  textStyle?: PresentationTextStyle;
  rotation?: number;
  borderRadius?: number | string;
  placeholder?: { type: string; index?: number };
};

export type PresentationChartType =
  | "bar"
  | "line"
  | "area"
  | "pie"
  | "doughnut"
  | "scatter"
  | "bubble"
  | "radar";

export type PresentationChartSeriesConfig = {
  name: string;
  categories?: string[];
  values?: number[];
  xValues?: number[];
  bubbleSizes?: number[];
  fill?: PresentationFill;
  line?: PresentationLine;
};

export type PresentationChartConfig = {
  name?: string;
  position?: Partial<PresentationPosition>;
  title?: string;
  categories?: string[];
  series?: PresentationChartSeriesConfig[];
  hasLegend?: boolean;
  legend?: { position?: "left" | "top" | "topRight" | "right" | "bottom"; overlay?: boolean };
  xAxis?: { visible?: boolean; title?: string; min?: number; max?: number };
  yAxis?: { visible?: boolean; title?: string; min?: number; max?: number };
  dataLabels?: {
    showValue?: boolean;
    showSeriesName?: boolean;
    showCategoryName?: boolean;
    showPercent?: boolean;
    position?: "center" | "inEnd" | "outEnd";
  };
};

export type PresentationTableCellConfig = {
  text: string;
  fill?: PresentationFill;
  textStyle?: PresentationTextStyle;
  rowSpan?: number;
  colSpan?: number;
};

export type PresentationTableCellInput = string | PresentationTableCellConfig | null;

export type PresentationTableConfig = {
  name?: string;
  position?: Partial<PresentationPosition>;
  /** null marks a grid position covered by an earlier rowSpan/colSpan anchor. */
  rows: ReadonlyArray<ReadonlyArray<PresentationTableCellInput>>;
  columnWidths?: readonly number[];
  rowHeights?: readonly number[];
  fill?: PresentationFill;
  line?: PresentationLine;
  textStyle?: PresentationTextStyle;
};

export type PresentationGroupChildConfig =
  | { kind: "shape"; config: PresentationShapeConfig }
  | { kind: "chart"; type: PresentationChartType; config?: PresentationChartConfig }
  | { kind: "image"; config: PresentationImageConfig }
  | { kind: "table"; config: PresentationTableConfig }
  | { kind: "group"; config: PresentationGroupConfig };

export type PresentationGroupConfig = {
  name?: string;
  position?: Partial<PresentationPosition>;
  childOffset?: { left: number; top: number };
  childExtent?: { width: number; height: number };
  rotation?: number;
  flipHorizontal?: boolean;
  flipVertical?: boolean;
  children?: readonly PresentationGroupChildConfig[];
};

export type PresentationTemplateElement = Exclude<PresentationGroupChildConfig, { kind: "group" }>;

export type PresentationMasterConfig = {
  name?: string;
  background?: PresentationFill;
  elements?: readonly PresentationTemplateElement[];
};

export type PresentationLayoutConfig = PresentationMasterConfig & {
  masterId?: string;
  /** Skill-compatible alias for masterId. */
  parentLayoutId?: string;
};

type ConcreteImageSource =
  | { blob: ArrayBuffer | Uint8Array; dataUrl?: never; uri?: never }
  | { dataUrl: string; blob?: never; uri?: never }
  | { uri: string; blob?: never; dataUrl?: never };

export type PresentationRasterImageContentType =
  | "image/png"
  | "image/jpeg"
  | "image/gif"
  | "image/webp";

export type PresentationImageResolution = {
  blob: ArrayBuffer | Uint8Array;
  contentType?: PresentationRasterImageContentType;
};

export type PresentationImageResolver = (reference: {
  uri: string;
  imageId: string;
  name: string;
}) => Promise<PresentationImageResolution> | PresentationImageResolution;

export type PresentationCreateOptions = {
  slideSize?: { width: number; height: number };
  /** Host-owned resolver; it is invoked only by an explicit image.resolveUri() call. */
  imageResolver?: PresentationImageResolver;
  /** URI schemes the host resolver owns, for example `["asset"]`. Empty by default. */
  allowedImageUriSchemes?: readonly string[];
};

export type PresentationImageConfig =
  | (ConcreteImageSource & PresentationImageMetadata)
  | ({ prompt: string; blob?: never; dataUrl?: never; uri?: never } & PresentationImageMetadata);

type PresentationImageMetadata = {
  name?: string;
  prompt?: string;
  contentType?: string;
  alt?: string;
  fit?: "contain" | "cover";
  position?: Partial<PresentationPosition>;
  frame?: Partial<PresentationPosition>;
  crop?: { left: number; top: number; right: number; bottom: number };
  geometry?: "rect" | "roundRect" | "ellipse";
  borderRadius?: number | string;
  rotation?: number;
  flipHorizontal?: boolean;
  flipVertical?: boolean;
  lockAspectRatio?: boolean;
};

export type PresentationInspectOptions = {
  target?: { id: string; beforeLines?: number; afterLines?: number };
  kind?: string;
  include?: string;
  exclude?: string;
  search?: string;
  maxChars?: number;
};

export type PresentationInspectResult = {
  ndjson: string;
  records: Array<Record<string, unknown>>;
  truncated: boolean;
};

export type PresentationResolvedObject =
  | Presentation
  | Slide
  | PresentationShape
  | PresentationChart
  | PresentationImage
  | PresentationTable
  | PresentationGroup
  | PresentationMaster
  | PresentationLayout;

export type PresentationElement =
  | PresentationShape
  | PresentationChart
  | PresentationImage
  | PresentationTable
  | PresentationGroup;

export type PresentationExportOptions = {
  slide?: Slide;
  format: "svg" | "png" | "layout" | "webp";
  scale?: number;
  montage?: boolean;
  columns?: number;
  gap?: number;
};

export class UnsupportedPresentationFeatureError extends Error {
  readonly code = "UNSUPPORTED_PRESENTATION_FEATURE";

  constructor(feature: string, detail?: string) {
    super(`Unsupported presentation feature: ${feature}${detail ? `. ${detail}` : ""}`);
    this.name = "UnsupportedPresentationFeatureError";
  }
}

/** Untrusted presentation input was rejected before reaching a renderer or file codec. */
export class InvalidPresentationInputError extends Error {
  readonly code = "INVALID_PRESENTATION_INPUT";

  constructor(
    readonly field: string,
    detail: string,
  ) {
    super(`Invalid presentation ${field}: ${detail}`);
    this.name = "InvalidPresentationInputError";
  }
}
