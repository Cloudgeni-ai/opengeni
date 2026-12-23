import {
  type ClipboardEvent as ReactClipboardEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";
import { cn } from "../../../lib/cn";
import { useOpenGeniText } from "../../../messages/runtime";
import {
  SpreadsheetCanvasRenderer,
  spreadsheetCanvasDevicePixelRatio,
} from "../spreadsheet-canvas";
import {
  type SpreadsheetCommandTarget,
  useSpreadsheetCommandQueue,
} from "../spreadsheet-command-queue";
import { formatSpreadsheetGeneralDisplay } from "../spreadsheet-general-display";
import { SpreadsheetResizeHandle, useSpreadsheetResizing } from "../spreadsheet-resize";
import {
  type SelectingState,
  type ViewportState,
  axisOffsetAt,
  axisSizeAt,
  boundVisibleWindows,
  buildAxis,
  buildScrollProjection,
  clampPhysicalScroll,
  indexAtOffset,
  indexesBetween,
  logicalToPhysicalScroll,
  physicalToLogicalScroll,
  useClientLayoutEffect,
  visibleInterval,
} from "./axis";
import { canvasAxis, spreadsheetCanvasTheme } from "./canvas-theme";
import {
  EMPTY_DIMENSIONS,
  MAX_CLIPBOARD_CELLS,
  cellName,
  cellStyle,
  escapeSpreadsheetClipboardField,
  isCellSelected,
  normalizeSelection,
  parseSpreadsheetClipboard,
  selectionName,
} from "./cells";
import type {
  CellCoordinate,
  SpreadsheetCommit,
  SpreadsheetProjectionGridProps,
  SpreadsheetSelection,
  SpreadsheetViewport,
} from "./types";
import { columnName } from "./column-name";

const ROW_HEADER_WIDTH = 48;

const COLUMN_HEADER_HEIGHT = 28;

const FALLBACK_VIEWPORT_WIDTH = 880;

const FALLBACK_VIEWPORT_HEIGHT = 480;

/**
 * Two-axis virtualized, accessible spreadsheet projection. The caller owns
 * durable model state; React owns only viewport, selection, and edit state.
 */
export function SpreadsheetProjectionGrid({
  projection,
  readOnly = false,
  overscanRows = 3,
  overscanColumns = 2,
  onSelectionChange,
  commit,
  commitRange,
  clear,
  resize,
  pendingTransactions = 0,
  syncStatus,
  syncError,
  onCommandError,
  onViewportChange,
  className,
}: SpreadsheetProjectionGridProps) {
  const t = useOpenGeniText();
  const { revision, rowCount, columnCount } = projection;
  const editable = !readOnly && commit !== undefined;
  const commandQueue = useSpreadsheetCommandQueue({
    scopeKey: `${projection.sheetId}:${projection.generationId ?? "none"}`,
    enabled: editable,
    onCommandError,
  });
  const [commandFailure, setCommandFailure] = useState<{
    message: string;
    retry?: (() => void) | undefined;
  } | null>(null);
  const clearPreflightFailure = commandQueue.clearPreflightFailure;
  const clearCommandFailure = useCallback(() => {
    setCommandFailure(null);
    clearPreflightFailure();
  }, [clearPreflightFailure]);
  const resizing = useSpreadsheetResizing({
    sheetId: projection.sheetId,
    generationId: projection.generationId,
    revision: projection.dimensionRevision ?? revision,
    rowHeights: projection.rowHeights ?? EMPTY_DIMENSIONS,
    columnWidths: projection.columnWidths ?? EMPTY_DIMENSIONS,
    defaultRowHeight: projection.defaultRowHeight ?? 24,
    defaultColumnWidth: projection.defaultColumnWidth ?? 96,
    enabled: !readOnly && resize !== undefined,
    commit: resize,
    onCommandError,
    onStart: clearCommandFailure,
  });
  const dimensionRevision = `${projection.dimensionRevision ?? 0}:${resizing.previewKey}`;
  const rows = useMemo(() => {
    return buildAxis(rowCount, projection.defaultRowHeight ?? 24, resizing.rowHeights);
  }, [projection.defaultRowHeight, resizing.rowHeights, rowCount]);
  const columns = useMemo(() => {
    return buildAxis(columnCount, projection.defaultColumnWidth ?? 96, resizing.columnWidths);
  }, [columnCount, resizing.columnWidths, projection.defaultColumnWidth]);
  const canvasRows = useMemo(() => canvasAxis(rows), [rows]);
  const canvasColumns = useMemo(() => canvasAxis(columns), [columns]);
  const [selection, setSelection] = useState<SpreadsheetSelection>(() => ({
    sheetId: projection.sheetId,
    anchor: { row: 0, col: 0 },
    focus: { row: 0, col: 0 },
  }));
  const [editMode, setEditMode] = useState<"cell" | "formula" | null>(null);
  const [draft, setDraft] = useState(
    () => projection.readCell(selection.focus.row, selection.focus.col)?.input ?? "",
  );
  const visibleCommandFailure =
    resizing.error ??
    commandQueue.error ??
    commandFailure ??
    (syncError ? { message: syncError, retry: undefined } : null);
  const pendingCommandCount =
    commandQueue.pendingCount + resizing.pendingCount + pendingTransactions;
  const visibleSyncStatus =
    pendingCommandCount > 0 &&
    (!syncStatus ||
      syncStatus === t("artifacts.editableSpreadsheet.saved") ||
      syncStatus === t("artifacts.editableSpreadsheet.readOnly"))
      ? t("artifacts.spreadsheetGrid.saving")
      : syncStatus;
  const runQueuedCommand = commandQueue.run;
  const [viewport, setViewport] = useState<ViewportState>({
    width: FALLBACK_VIEWPORT_WIDTH,
    height: FALLBACK_VIEWPORT_HEIGHT,
    scrollLeft: 0,
    scrollTop: 0,
    devicePixelRatio: 1,
  });
  const [canvasReady, setCanvasReady] = useState(false);
  const [canvasEpoch, setCanvasEpoch] = useState(0);
  const viewportRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const editorRef = useRef<HTMLInputElement>(null);
  const selectionRef = useRef(selection);
  const selectingRef = useRef<SelectingState | null>(null);
  const committingRef = useRef(false);
  const composingRef = useRef(false);
  const commitAfterCompositionRef = useRef(false);
  const selectDraftOnFocusRef = useRef(true);
  const initialDraftRef = useRef(draft);
  const optimisticInputsRef = useRef(
    new Map<
      string,
      {
        row: number;
        col: number;
        input: string;
        baseRevision: string | number;
        commandId: number;
        pending: boolean;
      }
    >(),
  );
  const [optimisticEpoch, setOptimisticEpoch] = useState(0);
  const refreshOptimisticInputs = useCallback(() => setOptimisticEpoch((value) => value + 1), []);
  const optimisticScope = `${projection.sheetId}:${projection.generationId ?? "none"}`;
  const optimisticScopeRef = useRef(optimisticScope);
  if (optimisticScopeRef.current !== optimisticScope) {
    optimisticScopeRef.current = optimisticScope;
    optimisticInputsRef.current.clear();
  }
  const projectionRef = useRef(projection);
  projectionRef.current = projection;
  const editModeRef = useRef(editMode);
  editModeRef.current = editMode;
  const canvasRendererRef = useRef<SpreadsheetCanvasRenderer | null>(null);
  if (!canvasRendererRef.current) canvasRendererRef.current = new SpreadsheetCanvasRenderer();
  const reactId = useId().replaceAll(":", "");
  const readEditInput = useCallback(
    (cell: CellCoordinate) =>
      optimisticInputsRef.current.get(`${cell.row}:${cell.col}`)?.input ??
      projectionRef.current.readCell(cell.row, cell.col)?.input ??
      "",
    [],
  );
  const forgetOptimisticInputs = useCallback(
    (target: SpreadsheetCommandTarget) => {
      let changed = false;
      for (const [key, entry] of optimisticInputsRef.current) {
        if (
          entry.row >= target.top &&
          entry.row <= target.bottom &&
          entry.col >= target.left &&
          entry.col <= target.right
        ) {
          optimisticInputsRef.current.delete(key);
          changed = true;
        }
      }
      if (changed) refreshOptimisticInputs();
    },
    [refreshOptimisticInputs],
  );

  const updateSelection = useCallback(
    (next: SpreadsheetSelection) => {
      selectionRef.current = next;
      setSelection(next);
      onSelectionChange?.(next);
    },
    [onSelectionChange],
  );

  useEffect(() => {
    if (selection.sheetId === projection.sheetId) return;
    const next = {
      sheetId: projection.sheetId,
      anchor: { row: 0, col: 0 },
      focus: { row: 0, col: 0 },
    };
    optimisticInputsRef.current.clear();
    setCommandFailure(null);
    setEditMode(null);
    updateSelection(next);
  }, [projection.sheetId, selection.sheetId, updateSelection]);

  useEffect(() => {
    optimisticInputsRef.current.clear();
    refreshOptimisticInputs();
  }, [projection.generationId, projection.sheetId, refreshOptimisticInputs]);

  useClientLayoutEffect(() => {
    let changed = false;
    for (const [key, optimistic] of optimisticInputsRef.current) {
      const coverage = projection.coverage;
      const covered =
        !coverage ||
        (optimistic.row >= coverage.rowStart &&
          optimistic.row < coverage.rowEnd &&
          optimistic.col >= coverage.columnStart &&
          optimistic.col < coverage.columnEnd);
      if (
        !optimistic.pending &&
        covered &&
        (projection.readCell(optimistic.row, optimistic.col)?.input === optimistic.input ||
          revision !== optimistic.baseRevision)
      ) {
        optimisticInputsRef.current.delete(key);
        changed = true;
      }
    }
    if (changed) refreshOptimisticInputs();
    if (editMode === null) setDraft(readEditInput(selection.focus));
  }, [
    commandQueue.pendingCount,
    editMode,
    projection,
    readEditInput,
    revision,
    selection.focus,
    refreshOptimisticInputs,
    optimisticEpoch,
  ]);

  useClientLayoutEffect(() => {
    const element = viewportRef.current;
    if (!element) return;
    const measure = () => {
      setViewport((current) => ({
        ...current,
        width: element.clientWidth || FALLBACK_VIEWPORT_WIDTH,
        height: element.clientHeight || FALLBACK_VIEWPORT_HEIGHT,
        devicePixelRatio: spreadsheetCanvasDevicePixelRatio(globalThis.devicePixelRatio || 1),
      }));
    };
    measure();
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(measure);
    observer?.observe(element);
    globalThis.addEventListener?.("resize", measure);
    return () => {
      observer?.disconnect();
      globalThis.removeEventListener?.("resize", measure);
    };
  }, []);

  useEffect(() => {
    return () => canvasRendererRef.current?.dispose();
  }, []);

  useEffect(() => {
    if (typeof document === "undefined") return;
    let active = true;
    void document.fonts?.ready.then(() => {
      if (active) {
        // Loaded glyphs change without changing the computed font-family.
        // Repaint cached fallback-font tiles, not only the headers/selection.
        canvasRendererRef.current?.dispose();
        setCanvasEpoch((value) => value + 1);
      }
    });
    if (typeof MutationObserver === "undefined") {
      return () => {
        active = false;
      };
    }
    const observer = new MutationObserver(() => setCanvasEpoch((value) => value + 1));
    let ancestor: HTMLElement | null = viewportRef.current;
    while (ancestor) {
      observer.observe(ancestor, {
        attributes: true,
        attributeFilter: ["class", "style", "data-og-theme", "data-og-density"],
      });
      ancestor = ancestor.parentElement;
    }
    return () => {
      active = false;
      observer.disconnect();
    };
  }, []);

  useEffect(() => {
    if (editMode !== "cell") return;
    const editor = editorRef.current;
    editor?.focus();
    if (!editor) return;
    if (selectDraftOnFocusRef.current) editor.select();
    else editor.setSelectionRange(editor.value.length, editor.value.length);
  }, [editMode]);

  const ensureVisible = useCallback(
    (cell: CellCoordinate) => {
      const element = viewportRef.current;
      if (!element) return;
      const viewportWidth = element.clientWidth || FALLBACK_VIEWPORT_WIDTH;
      const viewportHeight = element.clientHeight || FALLBACK_VIEWPORT_HEIGHT;
      const horizontalProjection = buildScrollProjection(columns, ROW_HEADER_WIDTH, viewportWidth);
      const verticalProjection = buildScrollProjection(rows, COLUMN_HEADER_HEIGHT, viewportHeight);
      const left = ROW_HEADER_WIDTH + axisOffsetAt(columns, cell.col);
      const right = left + axisSizeAt(columns, cell.col);
      const top = COLUMN_HEADER_HEIGHT + axisOffsetAt(rows, cell.row);
      const bottom = top + axisSizeAt(rows, cell.row);
      const logicalScrollLeft = physicalToLogicalScroll(element.scrollLeft, horizontalProjection);
      const logicalScrollTop = physicalToLogicalScroll(element.scrollTop, verticalProjection);
      const viewportLeft = logicalScrollLeft + ROW_HEADER_WIDTH;
      const viewportRight = logicalScrollLeft + viewportWidth;
      const viewportTop = logicalScrollTop + COLUMN_HEADER_HEIGHT;
      const viewportBottom = logicalScrollTop + viewportHeight;
      if (left < viewportLeft) {
        element.scrollLeft = logicalToPhysicalScroll(
          Math.max(0, left - ROW_HEADER_WIDTH),
          horizontalProjection,
        );
      } else if (right > viewportRight) {
        element.scrollLeft = logicalToPhysicalScroll(right - viewportWidth, horizontalProjection);
      }
      if (top < viewportTop) {
        element.scrollTop = logicalToPhysicalScroll(
          Math.max(0, top - COLUMN_HEADER_HEIGHT),
          verticalProjection,
        );
      } else if (bottom > viewportBottom) {
        element.scrollTop = logicalToPhysicalScroll(bottom - viewportHeight, verticalProjection);
      }
    },
    [columns, rows],
  );

  const moveSelection = useCallback(
    (rowDelta: number, colDelta: number, extend: boolean) => {
      const focus = {
        row: Math.max(0, Math.min(rowCount - 1, selection.focus.row + rowDelta)),
        col: Math.max(0, Math.min(columnCount - 1, selection.focus.col + colDelta)),
      };
      const next = {
        sheetId: projection.sheetId,
        anchor: extend ? selection.anchor : focus,
        focus,
      };
      updateSelection(next);
      ensureVisible(focus);
    },
    [columnCount, ensureVisible, projection.sheetId, rowCount, selection, updateSelection],
  );

  const runCommand = useCallback(
    (
      invoke: (id: number) => void | Promise<void>,
      retry: () => void,
      rollback: (id: number) => void,
      target?: SpreadsheetCommandTarget | (() => SpreadsheetCommandTarget),
      accepted?: (id: number) => void,
    ) => {
      setCommandFailure(null);
      runQueuedCommand(invoke, retry, rollback, target, accepted);
    },
    [runQueuedCommand],
  );

  const reportCommandFailure = useCallback(
    (cause: unknown) => {
      const error = cause instanceof Error ? cause : new Error(String(cause));
      setCommandFailure({
        message: error.message || t("artifacts.spreadsheetGrid.spreadsheetActionFailed"),
      });
      onCommandError?.(error);
    },
    [onCommandError, t],
  );

  const commitDraft = useCallback(
    (input = draft) => {
      if (committingRef.current) return;
      committingRef.current = true;
      if (!editable || !commit) {
        setEditMode(null);
        queueMicrotask(() => {
          committingRef.current = false;
        });
        return;
      }
      if (input === initialDraftRef.current) {
        setEditMode(null);
        viewportRef.current?.focus();
        queueMicrotask(() => {
          committingRef.current = false;
        });
        return;
      }
      const next = {
        sheetId: projection.sheetId,
        cell: { ...selection.focus },
        input,
        kind: input.startsWith("=") ? "formula" : "value",
      } satisfies SpreadsheetCommit;
      const execute = () => {
        const retryFocus = selectionRef.current.focus;
        if (
          editModeRef.current === null &&
          retryFocus.row === next.cell.row &&
          retryFocus.col === next.cell.col
        ) {
          setDraft(input);
        }
        const key = `${next.cell.row}:${next.cell.col}`;
        runCommand(
          (commandId) => {
            optimisticInputsRef.current.set(key, {
              ...next.cell,
              input,
              baseRevision: revision,
              commandId,
              pending: true,
            });
            refreshOptimisticInputs();
            return commit(next);
          },
          execute,
          (commandId) => {
            if (optimisticInputsRef.current.get(key)?.commandId !== commandId) return;
            optimisticInputsRef.current.delete(key);
            refreshOptimisticInputs();
            const current = selectionRef.current.focus;
            if (
              editModeRef.current === null &&
              current.row === next.cell.row &&
              current.col === next.cell.col
            ) {
              setDraft(readEditInput(current));
            }
          },
          { top: next.cell.row, bottom: next.cell.row, left: next.cell.col, right: next.cell.col },
          (commandId) => {
            const optimistic = optimisticInputsRef.current.get(key);
            if (optimistic?.commandId === commandId) {
              optimistic.pending = false;
              optimistic.baseRevision = projectionRef.current.revision;
              refreshOptimisticInputs();
            }
          },
        );
      };
      execute();
      initialDraftRef.current = input;
      setEditMode(null);
      viewportRef.current?.focus();
      queueMicrotask(() => {
        committingRef.current = false;
      });
    },
    [
      commit,
      draft,
      editable,
      projection,
      readEditInput,
      revision,
      runCommand,
      selection.focus,
      refreshOptimisticInputs,
    ],
  );

  const clearSelection = useCallback(() => {
    if (!editable || !clear) return;
    const current = selection;
    const target = normalizeSelection(current);
    const execute = () =>
      runCommand(
        () => {
          forgetOptimisticInputs(target);
          return clear(current);
        },
        execute,
        () => {},
        target,
      );
    execute();
  }, [clear, editable, forgetOptimisticInputs, runCommand, selection]);

  const pasteClipboard = useCallback(
    (event: ReactClipboardEvent<HTMLDivElement>) => {
      if (!editable || editMode !== null) return;
      const clipboardText = event.clipboardData.getData("text/plain");
      if (!clipboardText && !event.clipboardData.types.includes("text/plain")) return;
      event.preventDefault();
      const previousSelection = selectionRef.current;
      const anchor = previousSelection.focus;
      const execute = () => {
        let prepared: ReturnType<typeof parseSpreadsheetClipboard>;
        let target: SpreadsheetCommandTarget;
        const prepare = () => {
          prepared = parseSpreadsheetClipboard(t, clipboardText);
          if (
            anchor.row + prepared.rows > rowCount ||
            anchor.col + prepared.columns > columnCount
          ) {
            throw new Error(t("artifacts.spreadsheetGrid.clipboardRangeDoesNotFit"));
          }
          if (!commitRange && prepared.inputs.length !== 1) {
            throw new Error(t("artifacts.spreadsheetGrid.thisSpreadsheetAdapterDoesNot"));
          }
          target = {
            top: anchor.row,
            left: anchor.col,
            bottom: anchor.row + prepared.rows - 1,
            right: anchor.col + prepared.columns - 1,
          };
          return target;
        };
        const invoke = () => {
          const parsed = prepared;
          forgetOptimisticInputs(target);
          const bottomRight = {
            row: anchor.row + parsed.rows - 1,
            col: anchor.col + parsed.columns - 1,
          };
          updateSelection({
            sheetId: projection.sheetId,
            anchor: { ...anchor },
            focus: bottomRight,
          });
          ensureVisible(bottomRight);
          if (commitRange) {
            return commitRange({
              sheetId: projection.sheetId,
              anchor: { ...anchor },
              rows: parsed.rows,
              columns: parsed.columns,
              inputs: parsed.inputs,
            });
          }
          const input = parsed.inputs[0]!;
          return commit!({
            sheetId: projection.sheetId,
            cell: { ...anchor },
            input,
            kind: input.startsWith("=") ? "formula" : "value",
          });
        };
        runCommand(
          invoke,
          execute,
          () => {
            const current = selectionRef.current;
            if (
              target &&
              current.anchor.row === anchor.row &&
              current.anchor.col === anchor.col &&
              current.focus.row === target.bottom &&
              current.focus.col === target.right
            ) {
              updateSelection(previousSelection);
            }
          },
          prepare,
        );
      };
      execute();
    },
    [
      columnCount,
      commit,
      commitRange,
      editMode,
      editable,
      ensureVisible,
      forgetOptimisticInputs,
      projection.sheetId,
      rowCount,
      runCommand,
      updateSelection,
      t,
    ],
  );

  const copySelection = useCallback(
    (event: ReactClipboardEvent<HTMLDivElement>) => {
      if (editMode !== null) return;
      const selected = normalizeSelection(selectionRef.current);
      const rowsToCopy = selected.bottom - selected.top + 1;
      const columnsToCopy = selected.right - selected.left + 1;
      if (rowsToCopy * columnsToCopy > MAX_CLIPBOARD_CELLS) {
        event.preventDefault();
        reportCommandFailure(new Error(t("artifacts.spreadsheetGrid.selectedRangeIsTooLarge")));
        return;
      }
      const coverage = projection.coverage;
      if (
        coverage &&
        (selected.top < coverage.rowStart ||
          selected.bottom >= coverage.rowEnd ||
          selected.left < coverage.columnStart ||
          selected.right >= coverage.columnEnd)
      ) {
        event.preventDefault();
        reportCommandFailure(
          new Error(t("artifacts.spreadsheetGrid.selectedCellsAreStillLoading")),
        );
        return;
      }
      const output: string[] = [];
      for (let row = selected.top; row <= selected.bottom; row += 1) {
        const fields: string[] = [];
        for (let col = selected.left; col <= selected.right; col += 1) {
          fields.push(escapeSpreadsheetClipboardField(projection.readCell(row, col)?.input ?? ""));
        }
        output.push(fields.join("\t"));
      }
      event.clipboardData.setData("text/plain", output.join("\r\n"));
      event.preventDefault();
      setCommandFailure(null);
    },
    [editMode, projection, reportCommandFailure, t],
  );

  const beginEditing = useCallback(
    (initial?: string, cell: CellCoordinate = selectionRef.current.focus) => {
      if (!editable) return;
      ensureVisible(cell);
      const current = readEditInput(cell);
      initialDraftRef.current = current;
      selectDraftOnFocusRef.current = initial === undefined;
      setDraft(initial ?? current);
      setEditMode("cell");
    },
    [editable, ensureVisible, readEditInput],
  );

  const onGridKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLDivElement>) => {
      if (editMode !== null) return;
      if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
      switch (event.key) {
        case "ArrowUp":
          event.preventDefault();
          moveSelection(-1, 0, event.shiftKey);
          return;
        case "ArrowDown":
          event.preventDefault();
          moveSelection(1, 0, event.shiftKey);
          return;
        case "ArrowLeft":
          event.preventDefault();
          moveSelection(0, -1, event.shiftKey);
          return;
        case "ArrowRight":
          event.preventDefault();
          moveSelection(0, 1, event.shiftKey);
          return;
        case "Tab":
          event.preventDefault();
          moveSelection(0, event.shiftKey ? -1 : 1, false);
          return;
        case "Enter":
        case "F2":
          event.preventDefault();
          beginEditing();
          return;
        case "Backspace":
        case "Delete":
          event.preventDefault();
          clearSelection();
          return;
        case "Home": {
          event.preventDefault();
          const target =
            event.metaKey || event.ctrlKey
              ? { row: 0, col: 0 }
              : { row: selection.focus.row, col: 0 };
          updateSelection({ sheetId: projection.sheetId, anchor: target, focus: target });
          ensureVisible(target);
          return;
        }
        case "End": {
          event.preventDefault();
          const used = projection.usedRange;
          const target =
            event.metaKey || event.ctrlKey
              ? {
                  row: Math.min(rowCount - 1, (used?.row ?? 0) + (used?.rowCount ?? 1) - 1),
                  col: Math.min(columnCount - 1, (used?.col ?? 0) + (used?.colCount ?? 1) - 1),
                }
              : { row: selection.focus.row, col: columnCount - 1 };
          updateSelection({ sheetId: projection.sheetId, anchor: target, focus: target });
          ensureVisible(target);
          return;
        }
      }
      if (editable && !event.metaKey && !event.ctrlKey && !event.altKey && event.key.length === 1) {
        event.preventDefault();
        beginEditing(event.key);
      }
    },
    [
      beginEditing,
      clearSelection,
      columnCount,
      editMode,
      ensureVisible,
      moveSelection,
      editable,
      rowCount,
      selection.focus.row,
      updateSelection,
      projection.sheetId,
      projection.usedRange,
    ],
  );

  const onEditorKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLInputElement>) => {
      if (composingRef.current || event.nativeEvent.isComposing) return;
      if (event.key === "Enter") {
        event.preventDefault();
        commitDraft();
      } else if (event.key === "Escape") {
        event.preventDefault();
        committingRef.current = true;
        setDraft(readEditInput(selection.focus));
        setEditMode(null);
        viewportRef.current?.focus();
        queueMicrotask(() => {
          committingRef.current = false;
        });
      }
    },
    [commitDraft, readEditInput, selection.focus],
  );

  const onEditorCompositionStart = useCallback(() => {
    composingRef.current = true;
  }, []);

  const onEditorCompositionEnd = useCallback(
    (input: string) => {
      composingRef.current = false;
      if (!commitAfterCompositionRef.current) return;
      commitAfterCompositionRef.current = false;
      commitDraft(input);
    },
    [commitDraft],
  );

  const commitEditorOnBlur = useCallback(
    (mode: "cell" | "formula", input: string) => {
      if (editMode !== mode) return;
      if (composingRef.current) {
        commitAfterCompositionRef.current = true;
        return;
      }
      commitDraft(input);
    },
    [commitDraft, editMode],
  );

  const selectCell = useCallback(
    (cell: CellCoordinate, extend: boolean) => {
      const current = selectionRef.current;
      const next = {
        sheetId: projection.sheetId,
        anchor: extend ? current.anchor : cell,
        focus: cell,
      };
      updateSelection(next);
      setEditMode(null);
      viewportRef.current?.focus();
    },
    [projection.sheetId, updateSelection],
  );

  const hitTestCell = useCallback(
    (clientX: number, clientY: number): CellCoordinate | null => {
      const element = viewportRef.current;
      if (!element) return null;
      const bounds = element.getBoundingClientRect();
      const viewportX = clientX - bounds.left;
      const viewportY = clientY - bounds.top;
      const viewportWidth = element.clientWidth || FALLBACK_VIEWPORT_WIDTH;
      const viewportHeight = element.clientHeight || FALLBACK_VIEWPORT_HEIGHT;
      if (
        viewportX < ROW_HEADER_WIDTH ||
        viewportY < COLUMN_HEADER_HEIGHT ||
        viewportX >= viewportWidth ||
        viewportY >= viewportHeight
      ) {
        return null;
      }
      const horizontalProjection = buildScrollProjection(columns, ROW_HEADER_WIDTH, viewportWidth);
      const verticalProjection = buildScrollProjection(rows, COLUMN_HEADER_HEIGHT, viewportHeight);
      const logicalX =
        physicalToLogicalScroll(element.scrollLeft, horizontalProjection) +
        viewportX -
        ROW_HEADER_WIDTH;
      const logicalY =
        physicalToLogicalScroll(element.scrollTop, verticalProjection) +
        viewportY -
        COLUMN_HEADER_HEIGHT;
      if (logicalX < 0 || logicalY < 0 || logicalX >= columns.total || logicalY >= rows.total) {
        return null;
      }
      return {
        row: Math.min(rowCount - 1, indexAtOffset(rows, logicalY)),
        col: Math.min(columnCount - 1, indexAtOffset(columns, logicalX)),
      };
    },
    [columnCount, columns, rowCount, rows],
  );

  const onGridPointerDown = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      if (event.button !== 0) return;
      const cell = hitTestCell(event.clientX, event.clientY);
      if (!cell) return;
      event.preventDefault();
      const current = selectionRef.current;
      const anchor = event.shiftKey ? current.anchor : cell;
      selectingRef.current = { pointerId: event.pointerId, anchor };
      try {
        event.currentTarget.setPointerCapture(event.pointerId);
      } catch {
        // Synthetic test DOMs and old WebKit builds may not expose pointer capture.
      }
      updateSelection({ sheetId: projection.sheetId, anchor, focus: cell });
      setEditMode(null);
      event.currentTarget.focus();
    },
    [hitTestCell, projection.sheetId, updateSelection],
  );

  const onGridPointerMove = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      const selecting = selectingRef.current;
      if (!selecting || selecting.pointerId !== event.pointerId) return;
      const cell = hitTestCell(event.clientX, event.clientY);
      if (!cell) return;
      const current = selectionRef.current;
      if (current.focus.row === cell.row && current.focus.col === cell.col) return;
      updateSelection({ sheetId: projection.sheetId, anchor: selecting.anchor, focus: cell });
    },
    [hitTestCell, projection.sheetId, updateSelection],
  );

  const stopPointerSelection = useCallback((pointerId?: number) => {
    if (pointerId !== undefined && selectingRef.current?.pointerId !== pointerId) return;
    selectingRef.current = null;
  }, []);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const stopSelecting = () => stopPointerSelection();
    window.addEventListener("pointerup", stopSelecting);
    return () => window.removeEventListener("pointerup", stopSelecting);
  }, [stopPointerSelection]);

  const horizontalProjection = buildScrollProjection(columns, ROW_HEADER_WIDTH, viewport.width);
  const verticalProjection = buildScrollProjection(rows, COLUMN_HEADER_HEIGHT, viewport.height);
  const physicalScrollLeft = clampPhysicalScroll(viewport.scrollLeft, horizontalProjection);
  const physicalScrollTop = clampPhysicalScroll(viewport.scrollTop, verticalProjection);
  const logicalScrollLeft = physicalToLogicalScroll(viewport.scrollLeft, horizontalProjection);
  const logicalScrollTop = physicalToLogicalScroll(viewport.scrollTop, verticalProjection);
  const visibleRowWindow = visibleInterval(
    rows,
    logicalScrollTop,
    Math.max(1, viewport.height - COLUMN_HEADER_HEIGHT),
    0,
  );
  const visibleColumnWindow = visibleInterval(
    columns,
    logicalScrollLeft,
    Math.max(1, viewport.width - ROW_HEADER_WIDTH),
    0,
  );
  const projectedRowWindow = visibleInterval(
    rows,
    logicalScrollTop,
    Math.max(1, viewport.height - COLUMN_HEADER_HEIGHT),
    Math.max(0, overscanRows),
  );
  const projectedColumnWindow = visibleInterval(
    columns,
    logicalScrollLeft,
    Math.max(1, viewport.width - ROW_HEADER_WIDTH),
    Math.max(0, overscanColumns),
  );
  const { rows: rowWindow, columns: columnWindow } = boundVisibleWindows(
    projectedRowWindow,
    projectedColumnWindow,
    selection.focus,
  );
  const visibleRows = indexesBetween(rowWindow.start, rowWindow.end);
  const visibleColumns = indexesBetween(columnWindow.start, columnWindow.end);
  const rowLayout = visibleRows.map((row) => ({
    row,
    top: physicalScrollTop + COLUMN_HEADER_HEIGHT + axisOffsetAt(rows, row) - logicalScrollTop,
    height: axisSizeAt(rows, row),
  }));
  const columnLayout = visibleColumns.map((col) => ({
    col,
    left: physicalScrollLeft + ROW_HEADER_WIDTH + axisOffsetAt(columns, col) - logicalScrollLeft,
    width: axisSizeAt(columns, col),
  }));
  const activeCellVisible =
    selection.focus.row >= rowWindow.start &&
    selection.focus.row < rowWindow.end &&
    selection.focus.col >= columnWindow.start &&
    selection.focus.col < columnWindow.end;
  const activeCellId = `${reactId}-cell-${selection.focus.row}-${selection.focus.col}`;
  const hiddenActiveValue = activeCellVisible
    ? null
    : projection.readCell(selection.focus.row, selection.focus.col)?.value;

  useEffect(() => {
    if (!onViewportChange) return;
    const next: SpreadsheetViewport = {
      sheetId: projection.sheetId,
      rowStart: visibleRowWindow.start,
      rowEnd: visibleRowWindow.end,
      columnStart: visibleColumnWindow.start,
      columnEnd: visibleColumnWindow.end,
      overscanRowStart: projectedRowWindow.start,
      overscanRowEnd: projectedRowWindow.end,
      overscanColumnStart: projectedColumnWindow.start,
      overscanColumnEnd: projectedColumnWindow.end,
      logicalScrollLeft,
      logicalScrollTop,
      viewportWidth: viewport.width,
      viewportHeight: viewport.height,
    };
    let active = true;
    const notify = () => {
      if (active) onViewportChange(next);
    };
    if (typeof globalThis.requestAnimationFrame === "function") {
      const frame = globalThis.requestAnimationFrame(notify);
      return () => {
        active = false;
        globalThis.cancelAnimationFrame?.(frame);
      };
    }
    queueMicrotask(notify);
    return () => {
      active = false;
    };
  }, [
    logicalScrollLeft,
    logicalScrollTop,
    onViewportChange,
    projectedColumnWindow.end,
    projectedColumnWindow.start,
    projectedRowWindow.end,
    projectedRowWindow.start,
    viewport.height,
    viewport.width,
    visibleColumnWindow.end,
    visibleColumnWindow.start,
    visibleRowWindow.end,
    visibleRowWindow.start,
    projection.sheetId,
  ]);

  useClientLayoutEffect(() => {
    void canvasEpoch;
    const canvas = canvasRef.current;
    const viewportElement = viewportRef.current;
    const renderer = canvasRendererRef.current;
    if (!canvas || !viewportElement || !renderer) return;
    const normalized = normalizeSelection(selection);
    const theme = spreadsheetCanvasTheme(viewportElement);
    const paintStartedAt = performance.now();
    const stats = renderer.paint({
      canvas,
      projection,
      rows: canvasRows,
      columns: canvasColumns,
      selection: {
        ...normalized,
        focusRow: selection.focus.row,
        focusColumn: selection.focus.col,
      },
      logicalScrollLeft,
      logicalScrollTop,
      viewportWidth: viewport.width,
      viewportHeight: viewport.height,
      rowHeaderWidth: ROW_HEADER_WIDTH,
      columnHeaderHeight: COLUMN_HEADER_HEIGHT,
      dimensionRevision,
      devicePixelRatio: viewport.devicePixelRatio,
      theme,
    });
    const paintDurationMs = performance.now() - paintStartedAt;
    if (!stats) {
      if (canvasReady) setCanvasReady(false);
      return;
    }
    canvas.dataset.ogTileCacheSize = String(stats.cacheSize);
    canvas.dataset.ogPaintedTiles = String(stats.paintedTiles);
    canvas.dataset.ogReusedTiles = String(stats.reusedTiles);
    canvas.dataset.ogUncachedTiles = String(stats.uncachedTiles);
    canvas.dataset.ogDevicePixelRatio = String(stats.devicePixelRatio);
    canvas.dataset.ogLogicalScrollLeft = String(logicalScrollLeft);
    canvas.dataset.ogLogicalScrollTop = String(logicalScrollTop);
    canvas.dataset.ogPaintDurationMs = String(paintDurationMs);
    if (!canvasReady) setCanvasReady(true);
  }, [
    canvasColumns,
    canvasEpoch,
    canvasReady,
    canvasRows,
    dimensionRevision,
    logicalScrollLeft,
    logicalScrollTop,
    projection,
    revision,
    selection,
    viewport.devicePixelRatio,
    viewport.height,
    viewport.width,
  ]);

  return (
    <div
      className={cn("relative flex h-full min-w-0 flex-col bg-og-bg", className)}
      data-og-command-state={
        visibleCommandFailure ? "error" : pendingCommandCount > 0 ? "pending" : "idle"
      }
      style={{ minHeight: 256 }}
    >
      <div className="flex min-h-9 shrink-0 items-center border-b border-og-border bg-og-surface-1">
        <output
          aria-label={t("artifacts.spreadsheetGrid.selectedRange")}
          className="shrink-0 border-r border-og-border px-2 font-og-mono text-og-xs text-og-fg-muted"
          style={{ width: 96 }}
        >
          {selectionName(selection)}
        </output>
        <span aria-hidden className="px-2 font-og-mono text-og-sm italic text-og-fg-subtle">
          {t("artifacts.spreadsheetGrid.fx")}
        </span>
        <input
          aria-label={t("artifacts.spreadsheetGrid.formulaOrValue")}
          readOnly={!editable}
          aria-invalid={visibleCommandFailure ? "true" : undefined}
          value={draft}
          onFocus={() => {
            if (editable) {
              const current = readEditInput(selection.focus);
              initialDraftRef.current = current;
              setDraft(current);
              setEditMode("formula");
            }
          }}
          onInput={(event) => setDraft(event.currentTarget.value)}
          onKeyDown={onEditorKeyDown}
          onCompositionStart={onEditorCompositionStart}
          onCompositionEnd={(event) => onEditorCompositionEnd(event.currentTarget.value)}
          onBlur={(event) => commitEditorOnBlur("formula", event.currentTarget.value)}
          className="h-8 min-w-0 flex-1 bg-transparent px-1 font-og-mono text-og-sm text-og-fg outline-hidden placeholder:text-og-fg-subtle"
        />
        {visibleSyncStatus ? (
          <output
            aria-label={t("artifacts.spreadsheetGrid.spreadsheetSyncStatus")}
            className="shrink-0 px-2 text-og-xs text-og-fg-muted"
          >
            {visibleCommandFailure ? t("artifacts.spreadsheetGrid.notSaved") : visibleSyncStatus}
          </output>
        ) : null}
      </div>
      <div role="status" aria-live="polite" className="sr-only">
        {visibleCommandFailure?.message ??
          (pendingCommandCount > 0 ? t("artifacts.spreadsheetGrid.savingSpreadsheetChanges") : "")}
      </div>
      {visibleCommandFailure ? (
        <div
          role="alert"
          className="absolute bottom-2 left-2 z-50 flex items-center gap-2 rounded-og-sm border border-og-status-failed/30 bg-og-surface-1/95 px-2 py-1 text-og-xs text-og-status-failed shadow-og-sm"
          style={{ maxWidth: "calc(100% - 1rem)" }}
        >
          <span className="truncate">{visibleCommandFailure.message}</span>
          {visibleCommandFailure.retry ? (
            <button
              type="button"
              onClick={visibleCommandFailure.retry}
              className="shrink-0 rounded-og-xs px-1.5 py-0.5 font-medium outline-hidden hover:bg-og-surface-3 focus-visible:ring-2 focus-visible:ring-og-accent"
            >
              {t("artifacts.spreadsheetGrid.retry")}
            </button>
          ) : null}
        </div>
      ) : null}

      <div
        ref={viewportRef}
        role="grid"
        tabIndex={0}
        aria-label={t("artifacts.spreadsheetGrid.sheetnameSpreadsheet", {
          sheetName: projection.sheetName,
        })}
        aria-rowcount={rowCount}
        aria-colcount={columnCount}
        aria-multiselectable="true"
        aria-readonly={!editable}
        aria-busy={pendingCommandCount > 0 ? "true" : undefined}
        aria-activedescendant={activeCellId}
        onKeyDown={onGridKeyDown}
        onCopy={copySelection}
        onPaste={pasteClipboard}
        onCompositionEnd={(event) => {
          if (editMode === null && editable && event.data) beginEditing(event.data);
        }}
        onPointerDown={onGridPointerDown}
        onPointerMove={onGridPointerMove}
        onPointerUp={(event) => stopPointerSelection(event.pointerId)}
        onPointerCancel={(event) => stopPointerSelection(event.pointerId)}
        onDoubleClick={(event) => {
          const cell = hitTestCell(event.clientX, event.clientY);
          if (!cell) return;
          selectCell(cell, event.shiftKey);
          beginEditing(undefined, cell);
        }}
        onScroll={(event) => {
          const element = event.currentTarget;
          setViewport((current) => ({
            ...current,
            scrollLeft: element.scrollLeft,
            scrollTop: element.scrollTop,
          }));
        }}
        className="relative min-h-0 min-w-0 flex-1 overflow-auto overscroll-contain bg-og-surface-1 text-og-sm outline-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-og-accent"
      >
        <div
          role="rowgroup"
          className="relative"
          style={{
            width: horizontalProjection.physicalTotal,
            height: verticalProjection.physicalTotal,
            // Centered boundary handles must not enlarge the bounded scroll
            // extent at the final row/column. Unlike hidden, clip does not
            // create another scroll container for the sticky headers.
            overflow: "clip",
          }}
        >
          <canvas
            ref={canvasRef}
            aria-hidden="true"
            data-og-spreadsheet-canvas="retained-tiles"
            className="pointer-events-none absolute z-0 block"
            style={{
              left: physicalScrollLeft,
              top: physicalScrollTop,
              width: viewport.width,
              height: viewport.height,
            }}
          />
          <div
            aria-hidden
            className="sticky left-0 top-0 z-40 border-b border-r border-og-border bg-og-surface-2"
            style={{
              width: ROW_HEADER_WIDTH,
              height: COLUMN_HEADER_HEIGHT,
              ...(canvasReady
                ? { background: "transparent", borderColor: "transparent" }
                : undefined),
            }}
          />

          <div role="row" className="contents">
            {columnLayout.map(({ col, left, width }) => (
              <div
                key={`header-${col}`}
                role="columnheader"
                aria-colindex={col + 1}
                className="pointer-events-none sticky top-0 z-30 grid select-none place-items-center border-b border-r border-og-border bg-og-surface-2 text-og-xs font-medium text-og-fg-muted"
                style={{
                  position: "absolute",
                  left,
                  top: physicalScrollTop,
                  width,
                  height: COLUMN_HEADER_HEIGHT,
                  ...(canvasReady
                    ? {
                        background: "transparent",
                        borderColor: "transparent",
                        color: "transparent",
                      }
                    : undefined),
                }}
              >
                <span className="max-w-full overflow-hidden">{columnName(col)}</span>
                {!readOnly && resize ? (
                  <SpreadsheetResizeHandle
                    axis="column"
                    label={t("artifacts.spreadsheetGrid.resizeColumnColumnname", {
                      columnName: columnName(col),
                    })}
                    size={width}
                    {...resizing.handleProps("column", col)}
                  />
                ) : null}
              </div>
            ))}
          </div>

          {rowLayout.map(({ row, top, height }) => {
            return (
              <div
                key={`row-${row}`}
                role="row"
                aria-rowindex={row + 1}
                className="absolute left-0"
                style={{
                  top,
                  width: horizontalProjection.physicalTotal,
                  height,
                }}
              >
                <div
                  role="rowheader"
                  className="pointer-events-none sticky left-0 z-20 grid h-full select-none place-items-center border-b border-r border-og-border bg-og-surface-2 text-og-xs text-og-fg-muted"
                  style={{
                    width: ROW_HEADER_WIDTH,
                    ...(canvasReady
                      ? {
                          background: "transparent",
                          borderColor: "transparent",
                          color: "transparent",
                        }
                      : undefined),
                  }}
                >
                  {row + 1}
                  {!readOnly && resize ? (
                    <SpreadsheetResizeHandle
                      axis="row"
                      label={t("artifacts.spreadsheetGrid.resizeRowRow", { row: row + 1 })}
                      size={height}
                      {...resizing.handleProps("row", row)}
                    />
                  ) : null}
                </div>

                {columnLayout.map(({ col, left, width }) => {
                  const active = selection.focus.row === row && selection.focus.col === col;
                  const selected = isCellSelected(selection, row, col);
                  const data = projection.readCell(row, col) ?? {
                    value: null,
                    input: "",
                    format: {},
                  };
                  const value = data.value;
                  // Submitted input is a transient overlay, not a calculated or saved value.
                  const optimistic = editable
                    ? optimisticInputsRef.current.get(`${row}:${col}`)
                    : undefined;
                  const display = optimistic
                    ? optimistic.input
                    : formatSpreadsheetGeneralDisplay(value);
                  const address = cellName({ row, col });
                  const error = typeof value === "string" && value.startsWith("#");
                  return (
                    <div
                      key={col}
                      id={`${reactId}-cell-${row}-${col}`}
                      role="gridcell"
                      aria-colindex={col + 1}
                      aria-selected={selected}
                      aria-label={`${address}${display ? `, ${display}` : ""}${optimistic ? (optimistic.input.startsWith("=") ? ", pending formula, awaiting calculation" : ", pending edit") : ""}`}
                      data-og-pending-input={optimistic ? "true" : undefined}
                      data-og-cell={address}
                      className={cn(
                        "pointer-events-none absolute top-0 flex h-full min-w-0 overflow-hidden border-b border-r border-og-border px-1.5 text-og-fg",
                        (!canvasReady || optimistic) && selected && !active && "bg-og-accent/10",
                        (!canvasReady || optimistic) &&
                          active &&
                          "z-10 bg-og-accent/10 ring-2 ring-inset ring-og-accent",
                        !canvasReady && error && "text-og-status-failed",
                      )}
                      style={{
                        left,
                        width,
                        ...cellStyle(data.format),
                        ...(canvasReady && !optimistic
                          ? {
                              background: "transparent",
                              borderColor: "transparent",
                              color: "transparent",
                            }
                          : undefined),
                        ...(optimistic
                          ? {
                              background: data.format.fill ?? "var(--og-color-surface-1)",
                              zIndex: 10,
                            }
                          : undefined),
                      }}
                    >
                      {active && editMode === "cell" ? (
                        <input
                          ref={editorRef}
                          aria-label={t("artifacts.spreadsheetGrid.editAddress", { address })}
                          value={draft}
                          onInput={(event) => setDraft(event.currentTarget.value)}
                          onKeyDown={onEditorKeyDown}
                          onCompositionStart={onEditorCompositionStart}
                          onCompositionEnd={(event) =>
                            onEditorCompositionEnd(event.currentTarget.value)
                          }
                          onBlur={(event) => commitEditorOnBlur("cell", event.currentTarget.value)}
                          onPointerDown={(event) => event.stopPropagation()}
                          className="pointer-events-auto absolute inset-0 size-full bg-og-surface-1 px-1.5 font-og-mono text-og-sm text-og-fg outline-hidden ring-2 ring-inset ring-og-accent"
                        />
                      ) : (
                        <span className="block min-w-0 overflow-hidden text-ellipsis">
                          {display}
                        </span>
                      )}
                    </div>
                  );
                })}
              </div>
            );
          })}

          {!activeCellVisible ? (
            <div role="row" aria-rowindex={selection.focus.row + 1} className="sr-only">
              <div
                id={activeCellId}
                role="gridcell"
                aria-colindex={selection.focus.col + 1}
                aria-selected="true"
                aria-label={`${cellName(selection.focus)}${
                  hiddenActiveValue == null
                    ? ""
                    : `, ${formatSpreadsheetGeneralDisplay(hiddenActiveValue)}`
                }`}
              />
            </div>
          ) : null}
        </div>
      </div>
    </div>
  );
}
