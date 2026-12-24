import { type DocumentPageGeometry, type DocumentTableStyle, DocumentTextRun } from "../document";
import type {
  ImportedBorder,
  ImportedBoxMeasures,
  ImportedParagraphStyle,
  ImportedTable,
} from "../document-docx-import";
import { UnsupportedArtifactFeatureError } from "../errors";
import { mergeRunStyles } from "./import-fonts";
import {
  type ImportedListKinds,
  type ImportedStyleMap,
  canonicalStyleId,
  mapImportedParagraphStyle,
  mapImportedRunStyle,
  resolveImportedStyle,
} from "./import-styles";
import { normalizeHex } from "./values";

export function importedTable(
  source: ImportedTable,
  styles: ImportedStyleMap,
  listKinds: ImportedListKinds,
  page: DocumentPageGeometry,
): {
  rows: ReadonlyArray<ReadonlyArray<readonly DocumentTextRun[]>>;
  style: DocumentTableStyle;
} {
  if (source.rows.length === 0 || source.rows.some((row) => row.cells.length === 0))
    throw new Error("Imported DOCX table is empty");
  if (source.styleId) {
    throw new UnsupportedArtifactFeatureError(
      "document",
      `table style ${source.styleId}`,
      "DOCX import",
    );
  }
  const defaultStyle = [...styles.values()].find(
    (style) => style.kind === "table" && style.isDefault,
  );
  if (defaultStyle?.unsupported !== undefined) {
    throw new UnsupportedArtifactFeatureError(
      "document",
      `default table style ${defaultStyle.styleId}`,
      "DOCX import",
    );
  }
  const columnCount = source.rows[0]!.cells.length;
  if (source.rows.some((row) => row.cells.length !== columnCount)) {
    throw new UnsupportedArtifactFeatureError("document", "ragged DOCX tables", "DOCX import");
  }
  const headerRows = source.rows.findIndex((row) => !row.header);
  const normalizedHeaderRows = headerRows < 0 ? source.rows.length : headerRows;
  if (source.rows.slice(normalizedHeaderRows).some((row) => row.header)) {
    throw new UnsupportedArtifactFeatureError(
      "document",
      "non-contiguous repeating table headers",
      "DOCX import",
    );
  }
  const cannotSplit = source.rows[0]!.cannotSplit;
  if (source.rows.some((row) => row.cannotSplit !== cannotSplit)) {
    throw new UnsupportedArtifactFeatureError(
      "document",
      "mixed table row-splitting policies",
      "DOCX import",
    );
  }
  if (source.rows.some((row) => row.heightPt !== undefined || row.heightRule !== undefined)) {
    throw new UnsupportedArtifactFeatureError(
      "document",
      "explicit table row heights",
      "DOCX import",
    );
  }
  let headerFill: string | undefined;
  let filledHeaderCells = 0;
  let unfilledHeaderCells = 0;
  const rows = source.rows.map((row, rowIndex) =>
    row.cells.map((cell, columnIndex) => {
      if (cell.columnSpan !== 1 || cell.verticalMerge !== undefined) {
        throw new UnsupportedArtifactFeatureError(
          "document",
          "merged DOCX table cells",
          "DOCX import",
        );
      }
      if (cell.verticalAlignment !== "center") {
        throw new UnsupportedArtifactFeatureError(
          "document",
          `table cell vertical alignment ${cell.verticalAlignment ?? "default"}`,
          "DOCX import",
        );
      }
      if (cell.blocks.length !== 1 || cell.blocks[0]?.kind !== "paragraph") {
        throw new UnsupportedArtifactFeatureError(
          "document",
          "multi-paragraph or nested DOCX table cells",
          "DOCX import",
        );
      }
      const explicitFill =
        cell.fill && cell.fill.toLowerCase() !== "auto" ? normalizeHex(cell.fill) : undefined;
      if (explicitFill) {
        if (rowIndex >= normalizedHeaderRows) {
          throw new UnsupportedArtifactFeatureError("document", "body cell shading", "DOCX import");
        }
        if (headerFill && headerFill !== explicitFill) {
          throw new UnsupportedArtifactFeatureError(
            "document",
            "mixed table-header fills",
            "DOCX import",
          );
        }
        headerFill = explicitFill;
        filledHeaderCells += 1;
      } else if (rowIndex < normalizedHeaderRows) {
        unfilledHeaderCells += 1;
      }
      const paragraph = cell.blocks[0];
      if (
        paragraph.inlines.some((inline) => inline.kind === "pageBreak") ||
        paragraph.commentAnchors.length > 0
      ) {
        throw new UnsupportedArtifactFeatureError(
          "document",
          "page breaks or comments in table cells",
          "DOCX import",
        );
      }
      const inherited = resolveImportedStyle(paragraph.styleId, styles, "paragraph");
      assertRepresentableTableCellParagraph(
        { ...inherited.paragraph, ...paragraph.style },
        canonicalStyleId(paragraph.styleId, styles),
        listKinds,
      );
      if (cell.width) {
        const expected = source.gridColumnWidthsPt[columnIndex];
        if (
          cell.width.unit !== "pt" ||
          expected === undefined ||
          Math.abs(cell.width.value - expected) > 0.05
        ) {
          throw new UnsupportedArtifactFeatureError(
            "document",
            "table cell widths inconsistent with the fixed column grid",
            "DOCX import",
          );
        }
      }
      const runs = paragraph.inlines.map((inline) => {
        if (inline.kind !== "run") throw new Error("Unexpected non-run in imported table cell");
        if (inline.changeId)
          throw new UnsupportedArtifactFeatureError(
            "document",
            "tracked changes in table cells",
            "DOCX import",
          );
        const runStyle = resolveImportedStyle(inline.styleId, styles, "character").run;
        return new DocumentTextRun(
          inline.text,
          mapImportedRunStyle(
            mergeRunStyles(inherited.run, runStyle, inline.style),
            inline.text,
            styles.leftOut,
          ),
        );
      });
      if (runs.length === 0 && styles.hasDefaultFormatting)
        runs.push(new DocumentTextRun("", mapImportedRunStyle(inherited.run, "", styles.leftOut)));
      return runs;
    }),
  );
  if (filledHeaderCells > 0 && unfilledHeaderCells > 0) {
    throw new UnsupportedArtifactFeatureError(
      "document",
      "partially shaded table-header rows",
      "DOCX import",
    );
  }
  const usable = page.widthPt - page.marginLeftPt - page.marginRightPt;
  if (
    source.gridColumnWidthsPt.length > 0 &&
    (source.gridColumnWidthsPt.length !== columnCount ||
      source.gridColumnWidthsPt.some((width) => !Number.isFinite(width) || width <= 0))
  ) {
    throw new UnsupportedArtifactFeatureError(
      "document",
      "invalid or incomplete fixed table column grid",
      "DOCX import",
    );
  }
  const widths =
    source.gridColumnWidthsPt.length === columnCount ? source.gridColumnWidthsPt : undefined;
  const widthPt =
    source.width?.unit === "pt"
      ? source.width.value
      : (widths?.reduce((total, width) => total + width, 0) ?? usable);
  if (source.width && source.width.unit !== "pt" && source.width.unit !== "auto") {
    throw new UnsupportedArtifactFeatureError(
      "document",
      "percentage-width DOCX tables",
      "DOCX import",
    );
  }
  if (
    source.width?.unit === "pt" &&
    widths &&
    Math.abs(source.width.value - widths.reduce((total, width) => total + width, 0)) > 0.05
  ) {
    throw new UnsupportedArtifactFeatureError(
      "document",
      "table width inconsistent with its fixed column grid",
      "DOCX import",
    );
  }
  if (source.alignment && source.alignment !== "left" && source.alignment !== "start") {
    throw new UnsupportedArtifactFeatureError(
      "document",
      `table alignment ${source.alignment}`,
      "DOCX import",
    );
  }
  if (source.layout !== "fixed") {
    throw new UnsupportedArtifactFeatureError("document", "autofit DOCX tables", "DOCX import");
  }
  const cellPaddingPt = importedUniformCellPadding(source);
  const borderColor = importedUniformTableBorder(source.borders);
  if (
    !source.indent ||
    source.indent.unit !== "pt" ||
    Math.abs(source.indent.value - cellPaddingPt) > 0.01
  ) {
    throw new UnsupportedArtifactFeatureError(
      "document",
      "table indent not equal to its leading cell padding",
      "DOCX import",
    );
  }
  return {
    rows,
    style: {
      widthPt,
      ...(widths ? { columnWidthsPt: [...widths] } : {}),
      headerRows: normalizedHeaderRows,
      cellPaddingPt,
      borderColor,
      ...(headerFill ? { headerFill } : {}),
      ...(!cannotSplit ? { allowRowSplit: true } : {}),
    },
  };
}

function assertRepresentableTableCellParagraph(
  style: ImportedParagraphStyle,
  styleId: string | undefined,
  listKinds: ImportedListKinds,
): void {
  const projected = mapImportedParagraphStyle(style, styleId, listKinds);
  const remaining = Object.entries(projected).filter(
    ([key, value]) =>
      !(
        (key === "alignment" && value === "left") ||
        (key === "spaceBeforePt" && value === 0) ||
        (key === "spaceAfterPt" && value === 0)
      ),
  );
  if (remaining.length > 0) {
    throw new UnsupportedArtifactFeatureError(
      "document",
      "paragraph formatting inside table cells",
      "DOCX import",
    );
  }
}

function importedUniformCellPadding(source: ImportedTable): number {
  const hasExplicitMargins =
    source.cellMargins !== undefined ||
    source.rows.some((row) => row.cells.some((cell) => cell.margins !== undefined));
  if (!hasExplicitMargins) {
    throw new UnsupportedArtifactFeatureError(
      "document",
      "table cell padding inherited from an unrepresented style",
      "DOCX import",
    );
  }
  const values: number[] = [];
  for (const row of source.rows) {
    for (const cell of row.cells) {
      for (const side of ["top", "right", "bottom", "left"] as const) {
        const measure = boxMeasure(cell.margins, side) ?? boxMeasure(source.cellMargins, side);
        if (!measure || measure.unit !== "pt" || !Number.isFinite(measure.value)) {
          throw new UnsupportedArtifactFeatureError(
            "document",
            "asymmetric or non-point table cell margins",
            "DOCX import",
          );
        }
        values.push(measure.value);
      }
    }
  }
  const first = values[0];
  if (first === undefined || values.some((value) => Math.abs(value - first) > 0.01)) {
    throw new UnsupportedArtifactFeatureError(
      "document",
      "non-uniform table cell padding",
      "DOCX import",
    );
  }
  return first;
}

function boxMeasure(
  box: ImportedBoxMeasures | undefined,
  side: "top" | "right" | "bottom" | "left",
): { value: number; unit: "pt" | "percent" | "auto" } | undefined {
  if (!box) return undefined;
  if (side === "left") return box.left ?? box.start;
  if (side === "right") return box.right ?? box.end;
  return box[side];
}

function importedUniformTableBorder(borders: ImportedTable["borders"]): string {
  if (!borders) {
    throw new UnsupportedArtifactFeatureError(
      "document",
      "table borders inherited from an unrepresented style",
      "DOCX import",
    );
  }
  const edges: Array<ImportedBorder | undefined> = [
    borders.top,
    borders.right,
    borders.bottom,
    borders.left,
    borders.insideHorizontal,
    borders.insideVertical,
  ];
  if (edges.some((edge) => edge === undefined)) {
    throw new UnsupportedArtifactFeatureError("document", "partial table borders", "DOCX import");
  }
  const colors = edges.map((edge) => {
    if (
      edge?.style !== "single" ||
      edge.sizePt === undefined ||
      Math.abs(edge.sizePt - 0.5) > 0.01 ||
      (edge.spacePt ?? 0) !== 0 ||
      edge.shadow === true ||
      edge.frame === true ||
      !edge.color ||
      edge.color.toLowerCase() === "auto"
    ) {
      throw new UnsupportedArtifactFeatureError(
        "document",
        "non-uniform or decorated table borders",
        "DOCX import",
      );
    }
    return normalizeHex(edge.color);
  });
  const first = colors[0]!;
  if (colors.some((color) => color !== first)) {
    throw new UnsupportedArtifactFeatureError(
      "document",
      "mixed table border colors",
      "DOCX import",
    );
  }
  return first;
}
