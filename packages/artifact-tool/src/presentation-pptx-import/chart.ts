import type {
  PresentationChartConfig,
  PresentationChartSeriesConfig,
  PresentationChartType,
} from "../presentation";
import {
  type PptxXmlElement,
  pptxXmlAttribute,
  pptxXmlChild,
  pptxXmlChildren,
  pptxXmlDescendants,
  pptxXmlText,
} from "../presentation-pptx-xml";
import {
  type ImportContext,
  MAX_CHART_SERIES,
  addUnsupported,
  consumeText,
  pptxSecurity,
} from "./context";
import { readSharedXml } from "./package";
import { parseFill } from "./theme";
import {
  CHART_NAMESPACE,
  booleanAttribute,
  optionalInteger,
  optionalNumber,
  requireRoot,
  requiredChild,
} from "./xml-values";

export function parseChart(
  context: ImportContext,
  partName: string,
): { type: PresentationChartType; config: PresentationChartConfig } | undefined {
  const root = readSharedXml(context, partName);
  requireRoot(root, "chartSpace", CHART_NAMESPACE, partName);
  const chart = requiredChild(root, "chart", partName);
  const plot = requiredChild(chart, "plotArea", partName);
  const chartElement = pptxXmlChildren(plot).find((candidate) =>
    CHART_ELEMENT_TYPES.has(candidate.localName),
  );
  if (!chartElement) {
    addUnsupported(context, "unsupported-chart", partName);
    return undefined;
  }
  const type = CHART_ELEMENT_TYPES.get(chartElement.localName)!;
  if (chartElement.localName.includes("3D")) {
    addUnsupported(context, "unsupported-chart", partName, "style-approximated");
  }
  const series: PresentationChartSeriesConfig[] = [];
  const seriesElements = pptxXmlChildren(chartElement).filter(
    (candidate) => candidate.localName === "ser",
  );
  context.chartSeries += seriesElements.length;
  if (context.chartSeries > MAX_CHART_SERIES) {
    throw pptxSecurity("PPTX exceeds its chart series limit", "limit-exceeded", partName);
  }
  for (const seriesElement of seriesElements) {
    const name =
      parseChartString(pptxXmlChild(seriesElement, "tx"), context, partName) ||
      `Series ${series.length + 1}`;
    const categories = parseChartCategories(pptxXmlChild(seriesElement, "cat"), context, partName);
    const values = parseChartNumbers(
      pptxXmlChild(seriesElement, type === "scatter" || type === "bubble" ? "yVal" : "val"),
      context,
      partName,
    );
    const xValues = parseChartNumbers(pptxXmlChild(seriesElement, "xVal"), context, partName);
    const bubbleSizes = parseChartNumbers(
      pptxXmlChild(seriesElement, "bubbleSize"),
      context,
      partName,
    );
    const fill = parseFill(context, pptxXmlChild(seriesElement, "spPr"), undefined);
    series.push({
      name,
      categories,
      values,
      ...(xValues.length > 0 ? { xValues } : {}),
      ...(bubbleSizes.length > 0 ? { bubbleSizes } : {}),
      ...(fill ? { fill } : {}),
    });
  }
  const categories =
    series.find((candidate) => (candidate.categories?.length ?? 0) > 0)?.categories ?? [];
  const legend = pptxXmlChild(chart, "legend");
  const labels = pptxXmlChild(chartElement, "dLbls");
  const axes = pptxXmlChildren(plot).filter((candidate) => candidate.localName.endsWith("Ax"));
  const categoryAxis = axes.find(
    (axis) => axis.localName === "catAx" || axis.localName === "dateAx",
  );
  const valueAxis = axes.find((axis) => axis.localName === "valAx");
  const xAxis = parseChartAxis(categoryAxis, context, partName);
  const yAxis = parseChartAxis(valueAxis, context, partName);
  return {
    type,
    config: {
      name: `Chart ${context.elements}`,
      title: parseChartString(pptxXmlChild(chart, "title"), context, partName),
      categories,
      series,
      hasLegend: Boolean(legend) && !booleanAttribute(pptxXmlChild(legend, "delete"), "val"),
      ...(legend
        ? {
            legend: {
              position: chartLegendPosition(
                pptxXmlAttribute(pptxXmlChild(legend, "legendPos"), "val"),
              ),
            },
          }
        : {}),
      ...(xAxis ? { xAxis } : {}),
      ...(yAxis ? { yAxis } : {}),
      dataLabels: {
        showValue: booleanAttribute(pptxXmlChild(labels, "showVal"), "val"),
        showSeriesName: booleanAttribute(pptxXmlChild(labels, "showSerName"), "val"),
        showCategoryName: booleanAttribute(pptxXmlChild(labels, "showCatName"), "val"),
        showPercent: booleanAttribute(pptxXmlChild(labels, "showPercent"), "val"),
      },
    },
  };
}

function parseChartString(
  element: PptxXmlElement | undefined,
  context: ImportContext,
  partName: string,
): string {
  if (!element) return "";
  const points = parseChartCategories(element, context, partName);
  if (points.length > 0) return points.join("");
  return pptxXmlDescendants(element, "t")
    .map((text) => chargedText(text, context, partName))
    .join("");
}

function parseChartCategories(
  element: PptxXmlElement | undefined,
  context: ImportContext,
  partName: string,
): string[] {
  if (!element) return [];
  return pptxXmlDescendants(element, "pt")
    .map((point) => ({
      index: optionalInteger(pptxXmlAttribute(point, "idx"), "chart") ?? 0,
      value: chargedText(pptxXmlChild(point, "v"), context, partName),
    }))
    .sort((left, right) => left.index - right.index)
    .map((point) => point.value);
}

/** Counts the entry itself too: many frames can show one chart, and an entry can be empty. */
function chargedText(
  element: PptxXmlElement | undefined,
  context: ImportContext,
  partName: string,
): string {
  const text = pptxXmlText(element);
  consumeText(context, text.length + 1, partName);
  return text;
}

function parseChartNumbers(
  element: PptxXmlElement | undefined,
  context: ImportContext,
  partName: string,
): number[] {
  if (!element) return [];
  const points = pptxXmlDescendants(element, "pt")
    .map((point) => {
      const index = optionalInteger(pptxXmlAttribute(point, "idx"), partName) ?? 0;
      const raw = pptxXmlText(pptxXmlChild(point, "v"));
      const value = Number(raw);
      if (!Number.isFinite(value)) {
        throw pptxSecurity("Chart cache contains a non-finite number", "invalid-package", partName);
      }
      return { index, value };
    })
    .sort((left, right) => left.index - right.index);
  context.chartPoints += points.length;
  if (context.chartPoints > context.limits.chartPoints) {
    throw pptxSecurity("PPTX exceeds its chart point limit", "limit-exceeded", partName);
  }
  return points.map((point) => point.value);
}

function parseChartAxis(
  axis: PptxXmlElement | undefined,
  context: ImportContext,
  partName: string,
): PresentationChartConfig["xAxis"] {
  if (!axis) return undefined;
  const scaling = pptxXmlChild(axis, "scaling");
  const minimum = optionalNumber(pptxXmlAttribute(pptxXmlChild(scaling, "min"), "val"));
  const maximum = optionalNumber(pptxXmlAttribute(pptxXmlChild(scaling, "max"), "val"));
  return {
    visible: !booleanAttribute(pptxXmlChild(axis, "delete"), "val"),
    title: parseChartString(pptxXmlChild(axis, "title"), context, partName),
    ...(minimum === undefined ? {} : { min: minimum }),
    ...(maximum === undefined ? {} : { max: maximum }),
  };
}

function chartLegendPosition(
  value: string | undefined,
): "left" | "top" | "topRight" | "right" | "bottom" {
  switch (value) {
    case "l":
      return "left";
    case "t":
      return "top";
    case "tr":
      return "topRight";
    case "r":
      return "right";
    default:
      return "bottom";
  }
}

const CHART_ELEMENT_TYPES = new Map<string, PresentationChartType>([
  ["barChart", "bar"],
  ["bar3DChart", "bar"],
  ["lineChart", "line"],
  ["line3DChart", "line"],
  ["areaChart", "area"],
  ["area3DChart", "area"],
  ["pieChart", "pie"],
  ["pie3DChart", "pie"],
  ["doughnutChart", "doughnut"],
  ["scatterChart", "scatter"],
  ["bubbleChart", "bubble"],
  ["radarChart", "radar"],
]);
