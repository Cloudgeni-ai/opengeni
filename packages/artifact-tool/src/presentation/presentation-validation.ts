import type { Presentation } from "../presentation";
import { PresentationChart } from "./charts";
import { InvalidPresentationInputError, type PresentationElement } from "./contract";
import { PresentationGroup } from "./groups";
import { PresentationImage, normalizeCrop } from "./images";
import { PresentationShape } from "./shapes";
import { PresentationTable, normalizeTableDimensions, validateTableOccupancy } from "./tables";
import {
  CHART_TYPES,
  PRESENTATION_GEOMETRIES,
  assertSafeText,
  normalizePlaceholder,
  validateBorderRadius,
  validateFiniteArray,
  validateLine,
  validateOptionalFinite,
  validatePosition,
  validateRotation,
  validateTextStyle,
} from "./validation";
import { colorValue } from "./values";

export function validatePresentation(
  presentation: Presentation,
  requireResolvedImages: boolean,
): void {
  validatePosition(
    {
      left: 0,
      top: 0,
      width: presentation.slideSize.width,
      height: presentation.slideSize.height,
    },
    "slideSize",
  );
  for (const master of presentation.masters.items) {
    assertSafeText(master.name, `master ${master.id} name`, 512);
    colorValue(master.background);
  }
  for (const layout of presentation.layouts.items) {
    assertSafeText(layout.name, `layout ${layout.id} name`, 512);
    colorValue(layout.background);
    if (
      layout.masterId !== undefined &&
      !presentation.masters.items.some((master) => master.id === layout.masterId)
    ) {
      throw new InvalidPresentationInputError(
        `layout ${layout.id} masterId`,
        "must reference a master in this presentation",
      );
    }
  }
  for (const [slideIndex, slide] of presentation.slides.items.entries()) {
    assertSafeText(slide.title, `slides[${slideIndex}].title`);
    assertSafeText(slide.notes.toString(), `slides[${slideIndex}].notes`);
    colorValue(slide.background.fill);
    for (const shape of slide.shapes.items) {
      if (!PRESENTATION_GEOMETRIES.has(shape.geometry)) {
        throw new InvalidPresentationInputError("shape geometry", "is not supported");
      }
      assertSafeText(shape.name, `shape ${shape.id} name`);
      validatePosition(shape.position, `shape ${shape.id} position`);
      colorValue(shape.fill);
      validateLine(shape.line, `shape ${shape.id} line`);
      validateRotation(shape.rotation, `shape ${shape.id} rotation`);
      validateBorderRadius(shape.borderRadius, `shape ${shape.id} borderRadius`);
      normalizePlaceholder(shape.placeholder);
      assertSafeText(shape.text.toString(), `shape ${shape.id} text`);
      validateTextStyle(shape.text.style, `shape ${shape.id} textStyle`);
    }
    for (const chart of slide.charts.items) {
      if (!CHART_TYPES.has(chart.type)) {
        throw new InvalidPresentationInputError("chart type", "is not supported");
      }
      assertSafeText(chart.name, `chart ${chart.id} name`);
      assertSafeText(chart.title, `chart ${chart.id} title`);
      validatePosition(chart.position, `chart ${chart.id} position`);
      for (const [index, category] of chart.categories.entries()) {
        assertSafeText(category, `chart ${chart.id} categories[${index}]`);
      }
      validateOptionalFinite(chart.xAxis?.min, `chart ${chart.id} xAxis.min`);
      validateOptionalFinite(chart.xAxis?.max, `chart ${chart.id} xAxis.max`);
      validateOptionalFinite(chart.yAxis?.min, `chart ${chart.id} yAxis.min`);
      validateOptionalFinite(chart.yAxis?.max, `chart ${chart.id} yAxis.max`);
      for (const [seriesIndex, series] of chart.series.items.entries()) {
        assertSafeText(series.name, `chart ${chart.id} series[${seriesIndex}].name`);
        for (const [index, category] of series.categories.entries()) {
          assertSafeText(category, `chart ${chart.id} series[${seriesIndex}].categories[${index}]`);
        }
        validateFiniteArray(series.values, `chart ${chart.id} series[${seriesIndex}].values`);
        validateFiniteArray(series.xValues, `chart ${chart.id} series[${seriesIndex}].xValues`);
        validateFiniteArray(
          series.bubbleSizes,
          `chart ${chart.id} series[${seriesIndex}].bubbleSizes`,
        );
        if (series.fill !== undefined) colorValue(series.fill);
        if (series.line !== undefined) {
          validateLine(series.line, `chart ${chart.id} series[${seriesIndex}].line`);
        }
      }
    }
    for (const image of slide.images.items) {
      assertSafeText(image.name, `image ${image.id} name`);
      assertSafeText(image.alt, `image ${image.id} alt`);
      if (image.prompt !== undefined) assertSafeText(image.prompt, `image ${image.id} prompt`);
      validatePosition(image.position, `image ${image.id} position`);
      if (image.fit !== "contain" && image.fit !== "cover") {
        throw new InvalidPresentationInputError(
          `image ${image.id} fit`,
          "must be contain or cover",
        );
      }
      if (!(["rect", "roundRect", "ellipse"] as const).includes(image.geometry)) {
        throw new InvalidPresentationInputError(`image ${image.id} geometry`, "is not supported");
      }
      validateRotation(image.rotation, `image ${image.id} rotation`);
      validateBorderRadius(image.borderRadius, `image ${image.id} borderRadius`);
      if (image.crop !== undefined) normalizeCrop(image.crop);
      for (const [key, value] of [
        ["flipHorizontal", image.flipHorizontal],
        ["flipVertical", image.flipVertical],
        ["lockAspectRatio", image.lockAspectRatio],
      ] as const) {
        if (typeof value !== "boolean") {
          throw new InvalidPresentationInputError(`image ${image.id} ${key}`, "must be boolean");
        }
      }
      if (requireResolvedImages) image.sourceForSvg();
    }
    for (const table of slide.tables.items) validatePresentationTable(table);
    for (const group of slide.groups.items) {
      validatePresentationGroup(group, requireResolvedImages, new Set());
    }
    const indexedElements: PresentationElement[] = [
      ...slide.shapes.items,
      ...slide.charts.items,
      ...slide.images.items,
      ...slide.tables.items,
      ...slide.groups.items,
    ];
    if (
      slide.elements.length !== indexedElements.length ||
      new Set(slide.elements).size !== slide.elements.length ||
      indexedElements.some((element) => !slide.elements.includes(element))
    ) {
      throw new InvalidPresentationInputError(
        `slides[${slideIndex}].elements`,
        "must contain each typed top-level element exactly once",
      );
    }
  }
}

function validatePresentationTable(table: PresentationTable): void {
  assertSafeText(table.name, `table ${table.id} name`, 512);
  validatePosition(table.position, `table ${table.id} position`);
  colorValue(table.fill);
  validateLine(table.line, `table ${table.id} line`);
  validateTextStyle(table.textStyle, `table ${table.id} textStyle`);
  validateTableOccupancy(table.rows);
  for (const row of table.rows) {
    for (const cell of row) {
      if (!cell) continue;
      assertSafeText(cell.text.toString(), `table ${table.id} cell text`);
      validateTextStyle(cell.text.style, `table ${table.id} cell textStyle`);
      colorValue(cell.fill);
    }
  }
  normalizeTableDimensions(
    table.columnWidths.length === 0 ? undefined : table.columnWidths,
    table.rows[0]?.length ?? 0,
    "columnWidths",
  );
  normalizeTableDimensions(
    table.rowHeights.length === 0 ? undefined : table.rowHeights,
    table.rows.length,
    "rowHeights",
  );
}

function validatePresentationGroup(
  group: PresentationGroup,
  requireResolvedImages: boolean,
  ancestors: Set<PresentationGroup>,
): void {
  if (ancestors.has(group)) {
    throw new InvalidPresentationInputError(`group ${group.id}`, "contains a cycle");
  }
  ancestors.add(group);
  assertSafeText(group.name, `group ${group.id} name`, 512);
  validatePosition(group.position, `group ${group.id} position`);
  validatePosition(
    {
      left: group.childOffset.left,
      top: group.childOffset.top,
      width: group.childExtent.width,
      height: group.childExtent.height,
    },
    `group ${group.id} child coordinate system`,
  );
  validateRotation(group.rotation, `group ${group.id} rotation`);
  for (const child of group.children) {
    if (child.slide !== group.slide) {
      throw new InvalidPresentationInputError(
        `group ${group.id}`,
        "contains an element from another slide",
      );
    }
    if (child instanceof PresentationGroup) {
      validatePresentationGroup(child, requireResolvedImages, ancestors);
    } else if (child instanceof PresentationTable) {
      validatePresentationTable(child);
    } else if (child instanceof PresentationShape) {
      validatePosition(child.position, `shape ${child.id} position`);
      assertSafeText(child.text.toString(), `shape ${child.id} text`);
      validateTextStyle(child.text.style, `shape ${child.id} textStyle`);
      colorValue(child.fill);
      validateLine(child.line, `shape ${child.id} line`);
    } else if (child instanceof PresentationChart) {
      validatePosition(child.position, `chart ${child.id} position`);
      for (const series of child.series.items)
        validateFiniteArray(series.values, `chart ${child.id} values`);
    } else if (child instanceof PresentationImage) {
      validatePosition(child.position, `image ${child.id} position`);
      if (requireResolvedImages) child.sourceForSvg();
    }
  }
  ancestors.delete(group);
}
