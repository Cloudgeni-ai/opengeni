import type { FileBlob } from "../file-blob";
import type { Presentation } from "../presentation";
import { PresentationChartCollection } from "./charts";
import {
  InvalidPresentationInputError,
  type PresentationElement,
  type PresentationExportOptions,
  type PresentationFill,
} from "./contract";
import { PresentationGroupCollection } from "./groups";
import { PresentationImageCollection } from "./images";
import { type PresentationShape, PresentationShapeCollection, PresentationText } from "./shapes";
import { PresentationTableCollection } from "./tables";
import type { PresentationLayout } from "./templates";

export class SlideCollection {
  readonly items: Slide[] = [];

  constructor(private readonly presentation: Presentation) {}

  add(): Slide {
    const slide = new Slide(this.presentation);
    this.items.push(slide);
    return slide;
  }

  getItem(index: number): Slide {
    const slide = this.items[index];
    if (!slide) throw new Error(`Slide index out of range: ${index}`);
    return slide;
  }
}

export class Slide {
  readonly id: string;
  readonly shapes: PresentationShapeCollection;
  readonly charts: PresentationChartCollection;
  readonly images: PresentationImageCollection;
  readonly tables: PresentationTableCollection;
  readonly groups: PresentationGroupCollection;
  readonly notes = new PresentationText();
  readonly placeholders: SlidePlaceholderCollection;
  /** Canonical cross-type z-order. Typed collections are filtered indexes over this list. */
  readonly elements: PresentationElement[] = [];
  readonly background: { fill: PresentationFill } = { fill: "white" };
  title = "";
  layout: PresentationLayout | undefined;

  constructor(readonly presentation: Presentation) {
    this.id = presentation.allocateId("sl", this);
    this.shapes = new PresentationShapeCollection(this);
    this.charts = new PresentationChartCollection(this);
    this.images = new PresentationImageCollection(this);
    this.tables = new PresentationTableCollection(this);
    this.groups = new PresentationGroupCollection(this);
    this.placeholders = new SlidePlaceholderCollection(this);
  }

  get speakerNotes(): PresentationText {
    return this.notes;
  }

  setLayout(layout: PresentationLayout | undefined): void {
    if (layout && layout.presentation !== this.presentation) {
      throw new InvalidPresentationInputError("slide layout", "belongs to another presentation");
    }
    this.layout = layout;
  }

  appendElement(element: PresentationElement): void {
    if (element.slide !== this) {
      throw new InvalidPresentationInputError("slide element", "belongs to another slide");
    }
    this.elements.push(element);
  }

  async export(options: Omit<PresentationExportOptions, "slide" | "montage">): Promise<FileBlob> {
    return await this.presentation.export({ ...options, slide: this });
  }

  inspectRecord(index: number): Record<string, unknown> {
    const textShapes = this.shapes.items.filter((shape) => shape.text.toString().length > 0);
    return {
      kind: "slide",
      id: this.id,
      slide: index + 1,
      title: this.title,
      textShapes: textShapes.length,
      charts: this.charts.items.length,
      images: this.images.items.length,
      tables: this.tables.items.length,
      groups: this.groups.items.length,
      layoutId: this.layout?.id,
      notesChars: this.notes.toString().length,
    };
  }

  layoutSnapshot(index: number): Record<string, unknown> {
    return {
      id: this.id,
      slide: index + 1,
      background: { ...this.background },
      layoutId: this.layout?.id,
      notes: this.notes.toString(),
      elements: [...this.elements.map((element) => element.layoutSnapshot())],
    };
  }
}

export class SlidePlaceholderCollection {
  constructor(private readonly slide: Slide) {}

  get items(): PresentationShape[] {
    return this.slide.shapes.items.filter((shape) => shape.placeholder !== undefined);
  }

  summary(): { count: number; types: Record<string, number> } {
    const types: Record<string, number> = {};
    for (const shape of this.items) {
      const type = shape.placeholder?.type ?? "unknown";
      types[type] = (types[type] ?? 0) + 1;
    }
    return { count: this.items.length, types };
  }
}
