import type { PresentationTableCellInput, PresentationTableConfig } from "../presentation";
import {
  type PptxXmlElement,
  pptxXmlAttribute,
  pptxXmlChild,
  pptxXmlChildren,
  pptxXmlDescendants,
  pptxXmlText,
  pptxXmlSecurity,
} from "../presentation-pptx-xml";
import {
  MAX_PRESENTATION_TABLE_COLUMNS,
  MAX_PRESENTATION_TABLE_ROWS,
} from "../presentation-table-limits";
import { type ImportContext, type Transform, addUnsupported } from "./context";
import { nonVisualName, parseFramePosition } from "./geometry";
import { parseTextBody } from "./text";
import { parseFill } from "./theme";
import {
  booleanAttribute,
  optionalPositiveInteger,
  positiveEmu,
  requiredAttribute,
  requiredChild,
} from "./xml-values";

export function parseTable(
  context: ImportContext,
  frame: PptxXmlElement,
  partName: string,
  transform: Transform,
): PresentationTableConfig {
  const table = pptxXmlDescendants(frame, "tbl")[0];
  if (!table) throw pptxXmlSecurity("Table frame lacks table data", "invalid-package", partName);
  const grid = requiredChild(table, "tblGrid", partName);
  const gridColumns = pptxXmlChildren(grid);
  const rowElements = pptxXmlChildren(table).filter((child) => child.localName === "tr");
  // The occupancy matrix below is rows x columns. Check the declared dimensions against the
  // model's table caps before allocating it. Every grid slot also needs its own <a:tc>
  // element, so a grid larger than the XML node budget can never be complete.
  if (
    rowElements.length > MAX_PRESENTATION_TABLE_ROWS ||
    gridColumns.length > MAX_PRESENTATION_TABLE_COLUMNS ||
    rowElements.length * gridColumns.length > context.limits.xmlNodes
  ) {
    throw pptxXmlSecurity("Presentation table exceeds its size limit", "limit-exceeded", partName);
  }
  const columnWidths = gridColumns.map((column) =>
    positiveEmu(requiredAttribute(column, "w", partName), partName),
  );
  if (columnWidths.length === 0) {
    throw pptxXmlSecurity("Presentation table has no columns", "invalid-package", partName);
  }
  const rows: PresentationTableCellInput[][] = [];
  const rowHeights: number[] = [];
  const occupied = Array.from(
    { length: rowElements.length },
    () => new Uint8Array(columnWidths.length),
  );
  for (const [rowIndex, rowElement] of rowElements.entries()) {
    rowHeights.push(positiveEmu(requiredAttribute(rowElement, "h", partName), partName));
    const row: PresentationTableCellInput[] = Array.from(
      { length: columnWidths.length },
      () => null,
    );
    let column = 0;
    for (const cellElement of pptxXmlChildren(rowElement).filter(
      (child) => child.localName === "tc",
    )) {
      if (column >= columnWidths.length) {
        throw pptxXmlSecurity(
          "Presentation table row exceeds its grid",
          "invalid-package",
          partName,
        );
      }
      const properties = pptxXmlChild(cellElement, "tcPr");
      const horizontalMerge =
        booleanAttribute(cellElement, "hMerge") || booleanAttribute(properties, "hMerge");
      const verticalMerge =
        booleanAttribute(cellElement, "vMerge") || booleanAttribute(properties, "vMerge");
      if (horizontalMerge || verticalMerge) {
        // Covered continuation slots are represented as null. The anchor's span
        // attributes carry semantic occupancy.
        if (occupied[rowIndex]![column] === 0) {
          throw pptxXmlSecurity(
            "Presentation table merge continuation has no spanning anchor",
            "invalid-package",
            partName,
          );
        }
        column += 1;
        continue;
      }
      if (occupied[rowIndex]![column] !== 0) {
        throw pptxXmlSecurity("Presentation table spans overlap", "invalid-package", partName);
      }
      const colSpan =
        optionalPositiveInteger(
          pptxXmlAttribute(cellElement, "gridSpan") ?? pptxXmlAttribute(properties, "gridSpan"),
          partName,
        ) ?? 1;
      const rowSpan =
        optionalPositiveInteger(
          pptxXmlAttribute(cellElement, "rowSpan") ?? pptxXmlAttribute(properties, "rowSpan"),
          partName,
        ) ?? 1;
      if (column + colSpan > columnWidths.length || rowIndex + rowSpan > rowElements.length) {
        throw pptxXmlSecurity(
          "Presentation table cell span exceeds its grid",
          "invalid-package",
          partName,
        );
      }
      const text = parseTextBody(context, pptxXmlChild(cellElement, "txBody"), partName);
      row[column] = {
        text: text.value,
        textStyle: text.style,
        fill: parseFill(context, properties, "white") ?? "white",
        colSpan,
        rowSpan,
      };
      for (let occupiedRow = rowIndex; occupiedRow < rowIndex + rowSpan; occupiedRow += 1) {
        for (let occupiedColumn = column; occupiedColumn < column + colSpan; occupiedColumn += 1) {
          if (occupiedRow === rowIndex && occupiedColumn === column) continue;
          if (occupied[occupiedRow]![occupiedColumn] !== 0) {
            throw pptxXmlSecurity("Presentation table spans overlap", "invalid-package", partName);
          }
          occupied[occupiedRow]![occupiedColumn] = 1;
        }
      }
      // DrawingML retains one physical <a:tc> per grid slot. A spanning anchor
      // is followed by hMerge/vMerge continuation cells, so advance by one
      // physical slot rather than by the semantic span.
      column += 1;
    }
    if (column !== columnWidths.length) {
      throw pptxXmlSecurity(
        "Presentation table row does not cover its grid",
        "invalid-package",
        partName,
      );
    }
    rows.push(row);
  }
  for (let row = 0; row < rows.length; row += 1) {
    for (let column = 0; column < columnWidths.length; column += 1) {
      if (rows[row]![column] === null && occupied[row]![column] === 0) {
        throw pptxXmlSecurity(
          "Presentation table has an uncovered grid slot",
          "invalid-package",
          partName,
        );
      }
    }
  }
  if (pptxXmlChild(table, "tblPr")) {
    const styleId = pptxXmlText(pptxXmlChild(pptxXmlChild(table, "tblPr"), "tableStyleId"));
    if (styleId) addUnsupported(context, "table-style", partName);
  }
  return {
    name: nonVisualName(frame) ?? `Table ${context.elements}`,
    position: parseFramePosition(frame, partName, transform),
    rows,
    columnWidths,
    rowHeights,
  };
}
