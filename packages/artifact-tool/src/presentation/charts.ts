import {
  InvalidPresentationInputError,
  type PresentationChartConfig,
  type PresentationChartSeriesConfig,
  type PresentationChartType,
  type PresentationFill,
  type PresentationLine,
  type PresentationPosition,
} from "./contract";
import type { Slide } from "./slides";
import {
  CHART_TYPES,
  assertSafeText,
  normalizePosition,
  validateFiniteArray,
  validateLine,
  validateOptionalFinite,
} from "./validation";
import { colorValue, positionTuple } from "./values";

export class PresentationChartSeries {
  name: string;
  categories: string[];
  values: number[];
  xValues: number[];
  bubbleSizes: number[];
  fill: PresentationFill | undefined;
  line: PresentationLine | undefined;

  constructor(config: PresentationChartSeriesConfig) {
    this.name = config.name;
    assertSafeText(this.name, "chart series name");
    this.categories = [...(config.categories ?? [])];
    for (const category of this.categories) assertSafeText(category, "chart series category");
    this.values = [...(config.values ?? [])];
    this.xValues = [...(config.xValues ?? [])];
    this.bubbleSizes = [...(config.bubbleSizes ?? [])];
    this.fill = config.fill;
    this.line = config.line ? { ...config.line } : undefined;
    validateFiniteArray(this.values, "chart series values");
    validateFiniteArray(this.xValues, "chart series xValues");
    validateFiniteArray(this.bubbleSizes, "chart series bubbleSizes");
    if (this.fill !== undefined) colorValue(this.fill);
    if (this.line !== undefined) validateLine(this.line, "chart series line");
  }
}

export class PresentationChartSeriesCollection {
  readonly items: PresentationChartSeries[];

  constructor(series: PresentationChartSeriesConfig[]) {
    this.items = series.map((config) => new PresentationChartSeries(config));
  }

  getItemAt(index: number): PresentationChartSeries {
    const series = this.items[index];
    if (!series) throw new Error(`Chart series index out of range: ${index}`);
    return series;
  }
}

export class PresentationChart {
  readonly id: string;
  readonly type: PresentationChartType;
  name: string;
  position: PresentationPosition;
  title: string;
  categories: string[];
  readonly series: PresentationChartSeriesCollection;
  hasLegend: boolean;
  legend: PresentationChartConfig["legend"];
  xAxis: PresentationChartConfig["xAxis"];
  yAxis: PresentationChartConfig["yAxis"];
  dataLabels: PresentationChartConfig["dataLabels"];

  constructor(
    readonly slide: Slide,
    type: PresentationChartType,
    config: PresentationChartConfig,
  ) {
    if (!CHART_TYPES.has(type)) {
      throw new InvalidPresentationInputError("chart type", "is not supported");
    }
    this.id = slide.presentation.allocateId("ch", this);
    this.type = type;
    this.name = config.name ?? this.id;
    assertSafeText(this.name, "chart name");
    this.position = normalizePosition(config.position, {
      left: 72,
      top: 120,
      width: 640,
      height: 360,
    });
    this.title = config.title ?? "";
    assertSafeText(this.title, "chart title");
    this.categories = [...(config.categories ?? [])];
    for (const category of this.categories) assertSafeText(category, "chart category");
    this.series = new PresentationChartSeriesCollection(config.series ?? []);
    this.hasLegend = config.hasLegend ?? this.series.items.length > 1;
    this.legend = config.legend ? { ...config.legend } : undefined;
    this.xAxis = config.xAxis ? { ...config.xAxis } : undefined;
    this.yAxis = config.yAxis ? { ...config.yAxis } : undefined;
    validateOptionalFinite(this.xAxis?.min, "chart xAxis.min");
    validateOptionalFinite(this.xAxis?.max, "chart xAxis.max");
    validateOptionalFinite(this.yAxis?.min, "chart yAxis.min");
    validateOptionalFinite(this.yAxis?.max, "chart yAxis.max");
    this.dataLabels = config.dataLabels ? { ...config.dataLabels } : undefined;
  }

  inspectRecord(slideIndex: number): Record<string, unknown> {
    return {
      kind: "chart",
      id: this.id,
      slide: slideIndex + 1,
      name: this.name,
      chartType: this.type,
      title: this.title,
      series: this.series.items.map((series) => ({ name: series.name, values: series.values })),
      bbox: positionTuple(this.position),
      bboxUnit: "px",
    };
  }

  layoutSnapshot(): Record<string, unknown> {
    return {
      kind: "chart",
      id: this.id,
      name: this.name,
      chartType: this.type,
      title: this.title,
      position: { ...this.position },
      categories: [...this.categories],
      series: this.series.items.map((series) => ({
        name: series.name,
        categories: [...series.categories],
        values: [...series.values],
        xValues: [...series.xValues],
        bubbleSizes: [...series.bubbleSizes],
        fill: series.fill,
        line: series.line,
      })),
    };
  }
}

export class PresentationChartCollection {
  readonly items: PresentationChart[] = [];

  constructor(private readonly slide: Slide) {}

  add(type: PresentationChartType, config: PresentationChartConfig = {}): PresentationChart {
    const chart = new PresentationChart(this.slide, type, config);
    this.items.push(chart);
    this.slide.appendElement(chart);
    return chart;
  }
}

export function chartSeriesShareXValues(chart: PresentationChart): boolean {
  const reference = chart.series.items[0]?.xValues ?? [];
  if (reference.length === 0) return false;
  return chart.series.items.every(
    (series) =>
      series.xValues.length === reference.length &&
      series.xValues.every((value, index) => Object.is(value, reference[index])),
  );
}
