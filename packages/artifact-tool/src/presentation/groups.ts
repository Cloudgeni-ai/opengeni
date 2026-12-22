import { PresentationChart } from "./charts";
import {
  InvalidPresentationInputError,
  type PresentationGroupConfig,
  type PresentationPosition,
} from "./contract";
import { PresentationImage } from "./images";
import { PresentationShape } from "./shapes";
import type { Slide } from "./slides";
import { PresentationTable } from "./tables";
import {
  MAX_GROUP_CHILDREN,
  MAX_GROUP_DEPTH,
  assertSafeText,
  normalizePosition,
  validatePosition,
  validateRotation,
} from "./validation";
import { finiteOr, positionTuple } from "./values";

export type PresentationGroupChild =
  | PresentationShape
  | PresentationChart
  | PresentationImage
  | PresentationTable
  | PresentationGroup;

export class PresentationGroup {
  readonly id: string;
  name: string;
  position: PresentationPosition;
  childOffset: { left: number; top: number };
  childExtent: { width: number; height: number };
  rotation: number;
  flipHorizontal: boolean;
  flipVertical: boolean;
  readonly children: PresentationGroupChild[] = [];

  constructor(
    readonly slide: Slide,
    config: PresentationGroupConfig = {},
    depth = 1,
  ) {
    if (depth > MAX_GROUP_DEPTH) {
      throw new InvalidPresentationInputError("group nesting", `exceeds ${MAX_GROUP_DEPTH} levels`);
    }
    this.id = slide.presentation.allocateId("gp", this);
    this.name = config.name ?? this.id;
    assertSafeText(this.name, "group name", 512);
    this.position = normalizePosition(config.position);
    this.childOffset = config.childOffset
      ? { ...config.childOffset }
      : { left: this.position.left, top: this.position.top };
    this.childExtent = config.childExtent
      ? { ...config.childExtent }
      : { width: this.position.width, height: this.position.height };
    validatePosition(
      {
        left: this.childOffset.left,
        top: this.childOffset.top,
        width: this.childExtent.width,
        height: this.childExtent.height,
      },
      "group child coordinate system",
    );
    this.rotation = finiteOr(config.rotation, 0);
    validateRotation(this.rotation, "group rotation");
    this.flipHorizontal = config.flipHorizontal ?? false;
    this.flipVertical = config.flipVertical ?? false;
    for (const child of config.children ?? []) {
      if (this.children.length >= MAX_GROUP_CHILDREN) {
        throw new InvalidPresentationInputError(
          "group children",
          `exceeds ${MAX_GROUP_CHILDREN} children`,
        );
      }
      switch (child.kind) {
        case "shape":
          this.children.push(new PresentationShape(slide, child.config));
          break;
        case "chart":
          this.children.push(new PresentationChart(slide, child.type, child.config ?? {}));
          break;
        case "image":
          this.children.push(new PresentationImage(slide, child.config));
          break;
        case "table":
          this.children.push(new PresentationTable(slide, child.config));
          break;
        case "group":
          this.children.push(new PresentationGroup(slide, child.config, depth + 1));
          break;
      }
    }
  }

  inspectRecord(slideIndex: number): Record<string, unknown> {
    return {
      kind: "group",
      id: this.id,
      slide: slideIndex + 1,
      name: this.name,
      children: this.children.length,
      bbox: positionTuple(this.position),
      bboxUnit: "px",
    };
  }

  layoutSnapshot(): Record<string, unknown> {
    return {
      kind: "group",
      id: this.id,
      name: this.name,
      position: { ...this.position },
      childOffset: { ...this.childOffset },
      childExtent: { ...this.childExtent },
      rotation: this.rotation,
      flipHorizontal: this.flipHorizontal,
      flipVertical: this.flipVertical,
      children: this.children.map((child) => child.layoutSnapshot()),
    };
  }
}

export class PresentationGroupCollection {
  readonly items: PresentationGroup[] = [];

  constructor(private readonly slide: Slide) {}

  add(config: PresentationGroupConfig = {}): PresentationGroup {
    const group = new PresentationGroup(this.slide, config);
    this.items.push(group);
    this.slide.appendElement(group);
    return group;
  }
}
