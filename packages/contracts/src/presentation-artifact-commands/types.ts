import type { PRESENTATION_ARTIFACT_COMMAND_VERSION } from "./constants";

export type PresentationArtifactStableId = string;

export type PresentationArtifactFill =
  | Readonly<{ kind: "none" }>
  | Readonly<{ kind: "solid"; color: number }>;

export type PresentationArtifactLine = Readonly<{
  fill: PresentationArtifactFill;
  width: number;
  dash: "solid" | "dash" | "dot";
}>;

export type PresentationArtifactRect = Readonly<{
  x: number;
  y: number;
  width: number;
  height: number;
}>;

export type PresentationArtifactTransform = Readonly<{
  rotation: number;
  flipHorizontal: boolean;
  flipVertical: boolean;
}>;

export type PresentationArtifactOwner = Readonly<{
  kind: "master" | "layout" | "slide";
  id: PresentationArtifactStableId;
}>;

export type PresentationArtifactTextStyle = Readonly<{
  fontFamily: string;
  fontSizeCentipoints: number;
  color: number;
  bold: boolean;
  italic: boolean;
  underline: boolean;
  language: string | null;
}>;

export type PresentationArtifactTextRun = Readonly<{
  text: string;
  style: PresentationArtifactTextStyle;
}>;

export type PresentationArtifactTextParagraph = Readonly<{
  runs: readonly PresentationArtifactTextRun[];
  alignment: "left" | "center" | "right" | "justify";
}>;

export type PresentationArtifactRichText = Readonly<{
  paragraphs: readonly PresentationArtifactTextParagraph[];
  verticalAlignment: "top" | "middle" | "bottom";
}>;

export type PresentationArtifactConnectorEndpoint = Readonly<{
  nodeId: PresentationArtifactStableId | null;
  x: number;
  y: number;
}>;

export type PresentationArtifactChartSeries = Readonly<{
  name: string;
  categories: readonly string[];
  values: readonly number[];
  xValues: readonly number[];
  bubbleSizes: readonly number[];
}>;

export type PresentationArtifactTableCell = Readonly<{
  text: PresentationArtifactRichText;
  fill: PresentationArtifactFill;
  rowSpan: number;
  columnSpan: number;
}>;

export type PresentationArtifactNodeKind =
  | Readonly<{
      kind: "shape";
      geometry:
        | "text-box"
        | "rectangle"
        | "rounded-rectangle"
        | "ellipse"
        | "triangle"
        | "right-arrow"
        | "line";
      fill: PresentationArtifactFill;
      line: PresentationArtifactLine;
      text: PresentationArtifactRichText | null;
      placeholder: Readonly<{ kind: string; index: number | null }> | null;
    }>
  | Readonly<{
      kind: "group";
      childOffsetX: number;
      childOffsetY: number;
      childExtentWidth: number;
      childExtentHeight: number;
      children: readonly PresentationArtifactStableId[];
    }>
  | Readonly<{
      kind: "connector";
      connectorKind: "straight" | "elbow" | "curved";
      start: PresentationArtifactConnectorEndpoint;
      end: PresentationArtifactConnectorEndpoint;
      line: PresentationArtifactLine;
    }>
  | Readonly<{
      kind: "chart";
      chartType: "bar" | "line" | "area" | "pie" | "doughnut" | "scatter" | "bubble" | "radar";
      title: PresentationArtifactRichText;
      series: readonly PresentationArtifactChartSeries[];
      hasLegend: boolean;
    }>
  | Readonly<{
      kind: "table";
      rows: readonly (readonly (PresentationArtifactTableCell | null)[])[];
      columnWidths: readonly number[];
      rowHeights: readonly number[];
      line: PresentationArtifactLine;
    }>
  | Readonly<{
      kind: "media";
      digest: Uint8Array;
      contentType: string;
      altText: string;
      fit: "contain" | "cover";
      intrinsicWidth: number;
      intrinsicHeight: number;
    }>;

export type PresentationArtifactNewNode = Readonly<{
  id: PresentationArtifactStableId;
  name: string;
  bounds: PresentationArtifactRect;
  transform: PresentationArtifactTransform;
  content: PresentationArtifactNodeKind;
}>;

export type PresentationArtifactCommand =
  | Readonly<{
      kind: "master.create";
      id: PresentationArtifactStableId;
      name: string;
      background: PresentationArtifactFill;
    }>
  | Readonly<{
      kind: "layout.create";
      id: PresentationArtifactStableId;
      name: string;
      masterId: PresentationArtifactStableId | null;
      background: PresentationArtifactFill;
    }>
  | Readonly<{
      kind: "slide.create";
      id: PresentationArtifactStableId;
      index: number;
      title: string;
      layoutId: PresentationArtifactStableId | null;
      background: PresentationArtifactFill;
    }>
  | Readonly<{ kind: "master.delete"; id: PresentationArtifactStableId }>
  | Readonly<{ kind: "layout.delete"; id: PresentationArtifactStableId }>
  | Readonly<{ kind: "slide.delete"; id: PresentationArtifactStableId }>
  | Readonly<{ kind: "slide.title.set"; id: PresentationArtifactStableId; title: string }>
  | Readonly<{
      kind: "slide.layout.set";
      id: PresentationArtifactStableId;
      layoutId: PresentationArtifactStableId | null;
    }>
  | Readonly<{
      kind: "slide.notes.set";
      id: PresentationArtifactStableId;
      notes: PresentationArtifactRichText;
    }>
  | Readonly<{
      kind: "node.insert";
      owner: PresentationArtifactOwner;
      parentId: PresentationArtifactStableId | null;
      index: number;
      node: PresentationArtifactNewNode;
    }>
  | Readonly<{ kind: "node.delete"; id: PresentationArtifactStableId }>
  | Readonly<{
      kind: "node.move";
      id: PresentationArtifactStableId;
      newParentId: PresentationArtifactStableId | null;
      index: number;
    }>
  | Readonly<{
      kind: "node.bounds.set";
      id: PresentationArtifactStableId;
      bounds: PresentationArtifactRect;
    }>
  | Readonly<{
      kind: "node.transform.set";
      id: PresentationArtifactStableId;
      transform: PresentationArtifactTransform;
    }>
  | Readonly<{
      kind: "node.content.set";
      id: PresentationArtifactStableId;
      content: PresentationArtifactNodeKind;
    }>
  | Readonly<{
      kind: "presentation.size.set";
      size: Readonly<{ width: number; height: number }>;
    }>;

export type PresentationArtifactCommandBatch = Readonly<{
  version: typeof PRESENTATION_ARTIFACT_COMMAND_VERSION;
  commands: readonly PresentationArtifactCommand[];
}>;
