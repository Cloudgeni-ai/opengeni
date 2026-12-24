import {
  InvalidPresentationInputError,
  type PresentationFill,
  type PresentationLine,
  type PresentationPosition,
  type PresentationShapeConfig,
  type PresentationShapeGeometry,
  type PresentationTextStyle,
} from "./contract";
import type { Slide } from "./slides";
import {
  PRESENTATION_GEOMETRIES,
  assertSafeText,
  normalizePlaceholder,
  normalizePosition,
  validateBorderRadius,
  validateLine,
  validateRotation,
  validateTextStyle,
} from "./validation";
import { colorValue, finiteOr, positionTuple, truncate } from "./values";

export class PresentationText {
  private value = "";
  private styleValue: PresentationTextStyle = {};

  constructor(initialValue = "", style: PresentationTextStyle = {}) {
    this.set(initialValue);
    this.style = style;
  }

  get style(): PresentationTextStyle {
    return this.styleValue;
  }

  set style(value: PresentationTextStyle) {
    validateTextStyle(value, "textStyle");
    this.styleValue = { ...value };
  }

  set(value: string): void {
    assertSafeText(value, "text");
    this.value = value;
  }

  replace(searchValue: string | RegExp, replaceValue: string): number {
    const before = this.value;
    let next: string;
    if (typeof searchValue === "string") {
      if (searchValue.length === 0) throw new Error("Text replacement search cannot be empty");
      next = this.value.split(searchValue).join(replaceValue);
    } else {
      next = this.value.replace(searchValue, replaceValue);
    }
    assertSafeText(next, "text");
    this.value = next;
    return before === next ? 0 : 1;
  }

  toString(): string {
    return this.value;
  }

  toJSON(): string {
    return this.value;
  }
}

export class PresentationShape {
  readonly id: string;
  readonly geometry: PresentationShapeGeometry;
  name: string;
  position: PresentationPosition;
  fill: PresentationFill;
  line: PresentationLine;
  rotation: number;
  borderRadius: number | string | undefined;
  placeholder: { type: string; index?: number } | undefined;
  private readonly textValue: PresentationText;

  constructor(
    readonly slide: Slide,
    config: PresentationShapeConfig,
  ) {
    if (!PRESENTATION_GEOMETRIES.has(config.geometry)) {
      throw new InvalidPresentationInputError("shape geometry", "is not supported");
    }
    this.id = slide.presentation.allocateId("sh", this);
    this.geometry = config.geometry;
    this.name = config.name ?? this.id;
    assertSafeText(this.name, "shape name");
    this.position = normalizePosition(config.position);
    this.fill =
      config.fill ??
      (config.geometry === "textbox" || config.geometry === "line" ? "none" : "white");
    this.line = {
      style: "solid",
      fill: config.geometry === "textbox" ? "none" : "slate-900",
      width: 1,
      ...config.line,
    };
    colorValue(this.fill);
    validateLine(this.line, "shape line");
    this.rotation = finiteOr(config.rotation, 0);
    validateRotation(this.rotation, "shape rotation");
    this.borderRadius = config.borderRadius;
    validateBorderRadius(this.borderRadius, "shape borderRadius");
    this.placeholder = normalizePlaceholder(config.placeholder);
    this.textValue = new PresentationText(config.text, config.textStyle);
  }

  get text(): PresentationText {
    return this.textValue;
  }

  set text(value: string | PresentationText) {
    this.textValue.set(value.toString());
    if (value instanceof PresentationText) this.textValue.style = value.style;
  }

  inspectRecord(slideIndex: number): Record<string, unknown> {
    const text = this.text.toString();
    return {
      kind: this.geometry === "textbox" ? "textbox" : "shape",
      id: this.id,
      slide: slideIndex + 1,
      name: this.name,
      geometry: this.geometry,
      text,
      textPreview: truncate(text, 240),
      textChars: text.length,
      textLines: text.length === 0 ? 0 : text.split("\n").length,
      bbox: positionTuple(this.position),
      bboxUnit: "px",
    };
  }

  layoutSnapshot(): Record<string, unknown> {
    return {
      kind: this.geometry === "textbox" ? "textbox" : "shape",
      id: this.id,
      name: this.name,
      geometry: this.geometry,
      position: { ...this.position },
      fill: this.fill,
      line: { ...this.line },
      rotation: this.rotation,
      text: this.text.toString(),
      textStyle: { ...this.text.style },
      placeholder: this.placeholder ? { ...this.placeholder } : undefined,
    };
  }
}

export class PresentationShapeCollection {
  readonly items: PresentationShape[] = [];

  constructor(private readonly slide: Slide) {}

  add(config: PresentationShapeConfig): PresentationShape {
    const shape = new PresentationShape(this.slide, config);
    this.items.push(shape);
    this.slide.appendElement(shape);
    return shape;
  }
}
