import type { Worksheet } from "@opengeni/artifact-tool/reference";
import { PlusIcon } from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { cn } from "../../lib/cn";
import { useOpenGeniText } from "../../messages/runtime";
import { ArtifactSurface } from "./artifact-surface";
import { SparseSpreadsheetCellIndex } from "./spreadsheet-canvas";
import { spreadsheetCellEditSource } from "./spreadsheet-general-display";
import { boundedInteger } from "./spreadsheet-grid/axis";
import {
  MAX_COLUMNS,
  MAX_ROWS,
  normalizeSelection,
  parseCellInput,
} from "./spreadsheet-grid/cells";
import { SpreadsheetProjectionGrid } from "./spreadsheet-grid/projection-grid";
import type {
  SpreadsheetArtifactSurfaceProps,
  SpreadsheetCommit,
  SpreadsheetGridProjection,
  SpreadsheetGridProps,
  SpreadsheetRangeCommit,
  SpreadsheetSelection,
} from "./spreadsheet-grid/types";
import { nextAvailableSheetName, useWorkbookViewState } from "./spreadsheet-grid/view-state";
import type { SpreadsheetDimensionCommit } from "./spreadsheet-resize";

export type { SpreadsheetDimensionCommit } from "./spreadsheet-resize";
export * from "./spreadsheet-grid/projection-grid";
export type {
  SpreadsheetSelection,
  SpreadsheetCommit,
  SpreadsheetRangeCommit,
  SpreadsheetViewport,
  SpreadsheetGridProps,
  SpreadsheetProjectionCell,
  SpreadsheetGridProjection,
  SpreadsheetProjectionGridProps,
  SpreadsheetArtifactSurfaceProps,
} from "./spreadsheet-grid/types";

/** A reusable workbook shell with first-class sheet switching. */
export function SpreadsheetArtifactSurface({
  workbook,
  title: titleProp,
  subtitle,
  actions,
  initialSheetId,
  allowAddSheet = true,
  readOnly = false,
  ...gridProps
}: SpreadsheetArtifactSurfaceProps) {
  const t = useOpenGeniText();
  const title = titleProp === undefined ? t("artifacts.spreadsheetGrid.workbook") : titleProp;
  const { revision } = useWorkbookViewState(workbook);
  const availableSheets = workbook.worksheets.items;
  const initial =
    (initialSheetId ? availableSheets.find((sheet) => sheet.id === initialSheetId) : undefined) ??
    (() => {
      try {
        return workbook.worksheets.getActiveWorksheet();
      } catch {
        return availableSheets[0];
      }
    })();
  const [activeSheetId, setActiveSheetId] = useState<string | null>(initial?.id ?? null);
  const activeSheet =
    availableSheets.find((sheet) => sheet.id === activeSheetId) ?? availableSheets[0] ?? null;

  useEffect(() => {
    if (!activeSheet && activeSheetId !== null) setActiveSheetId(null);
    else if (activeSheet && activeSheet.id !== activeSheetId) setActiveSheetId(activeSheet.id);
  }, [activeSheet, activeSheetId, revision]);

  const selectSheet = useCallback(
    (sheet: Worksheet) => {
      workbook.worksheets.setActiveWorksheet(sheet);
      setActiveSheetId(sheet.id);
    },
    [workbook],
  );

  const addSheet = useCallback(() => {
    const sheet = workbook.worksheets.add(nextAvailableSheetName(t, workbook));
    selectSheet(sheet);
  }, [selectSheet, workbook, t]);

  const footer = (
    <div
      className="flex min-h-9 items-center gap-1 overflow-x-auto px-2"
      role="tablist"
      aria-label={t("artifacts.spreadsheetGrid.worksheets")}
    >
      {availableSheets.map((sheet) => (
        <button
          key={sheet.id}
          type="button"
          role="tab"
          aria-selected={sheet.id === activeSheet?.id}
          onClick={() => selectSheet(sheet)}
          className={cn(
            "h-7 shrink-0 rounded-og-sm px-2.5 text-og-sm transition-colors",
            sheet.id === activeSheet?.id
              ? "bg-og-surface-3 font-medium text-og-fg"
              : "text-og-fg-muted hover:bg-og-surface-3 hover:text-og-fg",
          )}
        >
          {sheet.name}
        </button>
      ))}
      {!readOnly && allowAddSheet ? (
        <button
          type="button"
          onClick={addSheet}
          aria-label={t("artifacts.spreadsheetGrid.addWorksheet")}
          className="grid size-7 shrink-0 place-items-center rounded-og-sm text-og-fg-muted hover:bg-og-surface-3 hover:text-og-fg [&>svg]:size-3.5"
        >
          <PlusIcon />
        </button>
      ) : null}
    </div>
  );

  return (
    <ArtifactSurface
      modality="spreadsheet"
      title={title}
      subtitle={
        subtitle ??
        (activeSheet
          ? t("counts.sheets", { count: availableSheets.length })
          : t("artifacts.spreadsheetGrid.emptyWorkbook"))
      }
      actions={actions}
      footer={footer}
    >
      {activeSheet ? (
        <SpreadsheetGrid
          key={activeSheet.id}
          {...gridProps}
          workbook={workbook}
          worksheet={activeSheet}
          readOnly={readOnly}
        />
      ) : (
        <div
          className="grid h-full place-items-center bg-og-bg p-6 text-center"
          style={{ minHeight: 224 }}
        >
          <div>
            <p className="text-og-base font-medium text-og-fg">
              {t("artifacts.spreadsheetGrid.thisWorkbookHasNoWorksheets")}
            </p>
            {!readOnly && allowAddSheet ? (
              <button
                type="button"
                onClick={addSheet}
                className="mt-3 rounded-og-sm border border-og-primary-border bg-og-primary text-og-primary-fg px-3 py-1.5 text-og-sm font-medium hover:bg-og-primary-hover"
              >
                {t("artifacts.spreadsheetGrid.addWorksheet")}
              </button>
            ) : null}
          </div>
        </div>
      )}
    </ArtifactSurface>
  );
}

export function SpreadsheetGrid({
  workbook,
  worksheet,
  readOnly = false,
  rowCount: requestedRowCount,
  columnCount: requestedColumnCount,
  overscanRows = 3,
  overscanColumns = 2,
  onSelectionChange,
  onCommit,
  onResize,
  onViewportChange,
  className,
}: SpreadsheetGridProps) {
  const { revision, dimensionRevision } = useWorkbookViewState(workbook);
  const boundedProjection = requestedRowCount !== undefined || requestedColumnCount !== undefined;
  const usedRange = useMemo(() => {
    void revision;
    return boundedProjection ? worksheet.usedRangeAddress() : null;
  }, [boundedProjection, revision, worksheet]);
  const rowCount = boundedInteger(
    Math.max(
      requestedRowCount ?? MAX_ROWS,
      (usedRange?.row ?? 0) + (usedRange?.rowCount ?? 0) + 32,
    ),
    MAX_ROWS,
    MAX_ROWS,
  );
  const columnCount = boundedInteger(
    Math.max(
      requestedColumnCount ?? MAX_COLUMNS,
      (usedRange?.col ?? 0) + (usedRange?.colCount ?? 0) + 8,
    ),
    MAX_COLUMNS,
    MAX_COLUMNS,
  );
  const rowHeights = useMemo(() => {
    void dimensionRevision;
    return [...worksheet.rowHeightEntries()] as const;
  }, [dimensionRevision, worksheet]);
  const columnWidths = useMemo(() => {
    void dimensionRevision;
    return [...worksheet.columnWidthEntries()] as const;
  }, [dimensionRevision, worksheet]);
  const projection = useMemo<SpreadsheetGridProjection>(() => {
    void dimensionRevision;
    const cells = new SparseSpreadsheetCellIndex(
      (function* projectedCells() {
        for (const { row, col, data } of worksheet.cellEntries()) {
          yield {
            row,
            col,
            value: data.value,
            formula: data.formula,
            format: data.format,
          };
        }
      })(),
    );
    return {
      sheetId: worksheet.id,
      sheetName: worksheet.name,
      generationId: worksheet.id,
      revision,
      dimensionRevision,
      rowCount,
      columnCount,
      defaultRowHeight: worksheet.defaultRowHeight,
      defaultColumnWidth: worksheet.defaultColumnWidth,
      rowHeights,
      columnWidths,
      usedRange,
      cells,
      valueAt: (cell) =>
        cell.formula ? workbook.valueAt(worksheet, { row: cell.row, col: cell.col }) : cell.value,
      readCell: (row, col) => {
        const data = worksheet.cellData(row, col);
        return {
          value: data.formula ? workbook.valueAt(worksheet, { row, col }) : data.value,
          input: data.formula ?? spreadsheetCellEditSource(data.value),
          format: data.format,
        };
      },
    };
  }, [
    columnCount,
    columnWidths,
    dimensionRevision,
    revision,
    rowCount,
    rowHeights,
    usedRange,
    workbook,
    worksheet,
  ]);
  const commit = useCallback(
    (next: SpreadsheetCommit) => {
      const target = worksheet.getCell(next.cell.row, next.cell.col);
      if (next.kind === "formula") target.formulas = [[next.input]];
      else target.values = [[parseCellInput(next.input)]];
      onCommit?.(next);
    },
    [onCommit, worksheet],
  );
  const commitRange = useCallback(
    (next: SpreadsheetRangeCommit) => {
      if (next.rows * next.columns !== next.inputs.length) {
        throw new Error("Spreadsheet paste shape is invalid");
      }
      workbook.transact(() => {
        for (let index = 0; index < next.inputs.length; index += 1) {
          const input = next.inputs[index]!;
          const row = next.anchor.row + Math.floor(index / next.columns);
          const col = next.anchor.col + (index % next.columns);
          worksheet.setCell(
            row,
            col,
            input.startsWith("=")
              ? { formula: input, value: null }
              : { formula: null, value: parseCellInput(input) },
            "content",
          );
        }
      });
    },
    [workbook, worksheet],
  );
  const clear = useCallback(
    (next: SpreadsheetSelection) => {
      const normalized = normalizeSelection(next);
      worksheet
        .getRangeByIndexes(
          normalized.top,
          normalized.left,
          normalized.bottom - normalized.top + 1,
          normalized.right - normalized.left + 1,
        )
        .clear({ applyTo: "contents" });
    },
    [worksheet],
  );
  const resize = useCallback(
    (change: SpreadsheetDimensionCommit) => {
      if (change.axis === "column") worksheet.setColumnWidth(change.index, change.size);
      else worksheet.setRowHeight(change.index, change.size);
      onResize?.(change);
    },
    [onResize, worksheet],
  );

  return (
    <SpreadsheetProjectionGrid
      projection={projection}
      readOnly={readOnly}
      overscanRows={overscanRows}
      overscanColumns={overscanColumns}
      onSelectionChange={onSelectionChange}
      commit={commit}
      commitRange={commitRange}
      clear={clear}
      resize={resize}
      onViewportChange={onViewportChange}
      className={className}
    />
  );
}
