import type {
  PresentationChart,
  PresentationImage,
  PresentationPosition,
  PresentationShape,
  Slide,
} from "@opengeni/artifact-tool/reference";
import {
  ChevronLeftIcon,
  ChevronRightIcon,
  ExpandIcon,
  FilePlus2Icon,
  MinusIcon,
  PlusIcon,
  Trash2Icon,
  TypeIcon,
} from "lucide-react";
import {
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { cn } from "../../../lib/cn";
import { type OpenGeniText, useOpenGeniText } from "../../../messages/runtime";
import { ConfirmDialog } from "../../../ui/confirm-dialog";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "../../../ui/tooltip";
import { resolveColor } from "./draw-basics";
import type { CanvasImageEntry } from "./draw-object";
import {
  type DisplayObject,
  buildSpatialIndex,
  finite,
  hitTest,
  listSlideObjects,
  normalizeEditorPosition,
  objectBounds,
  objectRotation,
  positionFromDrag,
  querySpatialIndex,
  selectionTransform,
} from "./objects";
import {
  CANVAS_OVERSCAN_PX,
  SlideThumbnail,
  disposeCanvasImageCache,
  paintSlideCanvas,
} from "./slide-canvas";
import type { PresentationCommit, PresentationEditorProps, PresentationObject } from "./types";

const MIN_ZOOM = 0.2;

const MAX_ZOOM = 4;

const RAIL_ITEM_HEIGHT = 116;

const RAIL_OVERSCAN = 3;

const DEFAULT_RAIL_HEIGHT = 640;

const MOBILE_RAIL_ITEM_HEIGHT = 44;

const MOBILE_RAIL_OVERSCAN = 3;

const DEFAULT_MOBILE_LIST_HEIGHT = 264;

const DEFAULT_VIEWPORT = { width: 960, height: 640 };

type ViewportMetrics = {
  scrollLeft: number;
  scrollTop: number;
  width: number;
  height: number;
  stageLeft: number;
  stageTop: number;
};

export type DragState = {
  pointerId: number;
  mode: "move" | "resize";
  object: PresentationObject;
  rotation: number;
  start: { x: number; y: number };
  before: PresentationPosition;
};

type TextEdit = {
  slideId: string;
  shape: PresentationShape;
  before: string;
};

export type DraftPosition = {
  objectId: string;
  position: PresentationPosition;
};

function nextSlideIndexFromKey(key: string, activeIndex: number, length: number): number | null {
  if (length === 0) return null;
  if (key === "ArrowDown") return Math.min(length - 1, activeIndex + 1);
  if (key === "ArrowUp") return Math.max(0, activeIndex - 1);
  if (key === "Home") return 0;
  if (key === "End") return length - 1;
  return null;
}

export function PresentationEditorCore({
  presentation,
  revision,
  activeSlideId: controlledSlideId,
  defaultActiveSlideId,
  selectedObjectId: controlledSelectionId,
  defaultSelectedObjectId = null,
  zoom: controlledZoom,
  defaultZoom = 0.75,
  readOnly = false,
  authoringBlockedReason,
  className,
  onSlideChange,
  onSelectionChange,
  onCommit,
  onCommandError,
  onZoomChange,
}: PresentationEditorProps) {
  const t = useOpenGeniText();
  const mutationsBlocked = readOnly || authoringBlockedReason !== undefined;
  const authoringStatus = readOnly
    ? null
    : authoringBlockedReason === "pending_conflict"
      ? t("artifacts.presentationEditor.anEarlierChangeNeedsAttention")
      : authoringBlockedReason === "prior_writer"
        ? t("artifacts.presentationEditor.savingEarlierChanges")
        : null;
  const slides = presentation.slides.items;
  const firstSlideId = slides[0]?.id ?? null;
  const [localSlideId, setLocalSlideId] = useState(
    defaultActiveSlideId ?? controlledSlideId ?? firstSlideId,
  );
  const requestedSlideId = controlledSlideId ?? localSlideId;
  const activeSlide = slides.find((slide) => slide.id === requestedSlideId) ?? slides[0] ?? null;
  const activeIndex = activeSlide ? slides.indexOf(activeSlide) : -1;

  const [localSelectionId, setLocalSelectionId] = useState<string | null>(defaultSelectedObjectId);
  const selectedId = controlledSelectionId === undefined ? localSelectionId : controlledSelectionId;
  const [localZoom, setLocalZoom] = useState(() => clampZoom(defaultZoom));
  const zoom = clampZoom(controlledZoom ?? localZoom);
  const [fitMode, setFitMode] = useState(false);
  const [viewportMeasured, setViewportMeasured] = useState(false);
  const [modelEpoch, setModelEpoch] = useState(0);
  const [pendingCommands, setPendingCommands] = useState(0);
  const [commandFailure, setCommandFailure] = useState<{
    message: string;
    retry: () => void;
  } | null>(null);
  const [rail, setRail] = useState({
    scrollTop: 0,
    height: DEFAULT_RAIL_HEIGHT,
  });
  const [mobileSelectorOpen, setMobileSelectorOpen] = useState(false);
  const [mobileRail, setMobileRail] = useState({
    scrollTop: 0,
    height: DEFAULT_MOBILE_LIST_HEIGHT,
  });
  const [viewport, setViewport] = useState<ViewportMetrics>({
    scrollLeft: 0,
    scrollTop: 0,
    ...DEFAULT_VIEWPORT,
    stageLeft: 0,
    stageTop: 0,
  });
  const [draftPosition, setDraftPosition] = useState<DraftPosition | null>(null);
  const [textEdit, setTextEdit] = useState<TextEdit | null>(null);
  const [textDraft, setTextDraft] = useState("");
  const [paintEpoch, setPaintEpoch] = useState(0);
  const railRef = useRef<HTMLDivElement>(null);
  const mobileSelectorTriggerRef = useRef<HTMLButtonElement>(null);
  const mobileSelectorPanelRef = useRef<HTMLDivElement>(null);
  const mobileRailRef = useRef<HTMLDivElement>(null);
  const viewportRef = useRef<HTMLDivElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const overlayRef = useRef<SVGSVGElement>(null);
  const editorRef = useRef<HTMLTextAreaElement>(null);
  const dragRef = useRef<DragState | null>(null);
  const textEditRef = useRef<TextEdit | null>(null);
  const imageCacheRef = useRef(new Map<string, CanvasImageEntry>());
  const mountedRef = useRef(true);
  const commandScopeRef = useRef(0);
  const commandVersionsRef = useRef(new Map<string, number>());
  const pendingSlideIdRef = useRef<string | null>(null);
  const pendingObjectIdRef = useRef<string | null>(null);
  const mobileRailScrollOnOpenRef = useRef(0);
  const domId = useId().replaceAll(":", "");
  const selectionProxyId = `${domId}-presentation-selection`;
  const instructionsId = `${domId}-presentation-instructions`;

  const objects = useMemo(
    () => (activeSlide ? listSlideObjects(activeSlide) : []),
    // revision is a deliberate host invalidation token; modelEpoch covers local commits.
    // oxlint-disable-next-line react-hooks/exhaustive-deps
    [activeSlide, modelEpoch, revision],
  );
  const objectById = useMemo(
    () => new Map(objects.map((entry) => [entry.id, entry] as const)),
    [objects],
  );
  const objectIndexById = useMemo(
    () => new Map(objects.map((entry, index) => [entry.id, index] as const)),
    [objects],
  );
  const selected = selectedId ? (objectById.get(selectedId) ?? null) : null;
  const spatialIndex = useMemo(
    () => buildSpatialIndex(objects, presentation.slideSize),
    [objects, presentation.slideSize],
  );
  const effectiveSelectedPosition =
    selected && draftPosition?.objectId === selected.id
      ? draftPosition.position
      : selected
        ? copyPosition(selected.object.position)
        : null;

  useEffect(() => {
    const pendingSlideId = pendingSlideIdRef.current;
    if (
      pendingSlideId &&
      controlledSlideId === undefined &&
      slides.some((slide) => slide.id === pendingSlideId)
    ) {
      pendingSlideIdRef.current = null;
      setLocalSlideId(pendingSlideId);
      return;
    }
    if (
      activeSlide &&
      requestedSlideId !== activeSlide.id &&
      controlledSlideId === undefined &&
      pendingSlideId === null
    ) {
      setLocalSlideId(activeSlide.id);
    }
  }, [activeSlide, controlledSlideId, requestedSlideId, slides]);

  useEffect(() => {
    if (selectedId && !objectById.has(selectedId) && controlledSelectionId === undefined) {
      setLocalSelectionId(null);
    }
  }, [controlledSelectionId, objectById, selectedId]);

  useEffect(() => {
    const pendingObjectId = pendingObjectIdRef.current;
    if (pendingObjectId && controlledSelectionId === undefined && objectById.has(pendingObjectId)) {
      pendingObjectIdRef.current = null;
      setLocalSelectionId(pendingObjectId);
    }
  }, [controlledSelectionId, objectById]);

  useLayoutEffect(() => {
    const element = railRef.current;
    if (!element || typeof ResizeObserver === "undefined") return;
    const measure = () =>
      setRail((current) => ({
        scrollTop: element.scrollTop,
        height: element.clientHeight || current.height,
      }));
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  useLayoutEffect(() => {
    if (!mobileSelectorOpen) return;
    const element = mobileRailRef.current;
    if (!element) return;
    element.scrollTop = mobileRailScrollOnOpenRef.current;
    element.focus();
    const measure = () =>
      setMobileRail((current) => ({
        scrollTop: element.scrollTop,
        height: element.clientHeight || current.height,
      }));
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [mobileSelectorOpen]);

  useEffect(() => {
    if (!mobileSelectorOpen) return;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target;
      if (!(target instanceof Node)) return;
      if (mobileSelectorTriggerRef.current?.contains(target)) return;
      if (mobileSelectorPanelRef.current?.contains(target)) return;
      setMobileSelectorOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      setMobileSelectorOpen(false);
      mobileSelectorTriggerRef.current?.focus();
    };
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [mobileSelectorOpen]);

  useLayoutEffect(() => {
    const element = viewportRef.current;
    if (!element) return;
    const measure = () => {
      const stage = stageRef.current;
      const measuredWidth = element.clientWidth;
      const measuredHeight = element.clientHeight;
      const next: ViewportMetrics = {
        scrollLeft: element.scrollLeft,
        scrollTop: element.scrollTop,
        width: measuredWidth || DEFAULT_VIEWPORT.width,
        height: measuredHeight || DEFAULT_VIEWPORT.height,
        stageLeft: stage?.offsetLeft ?? 0,
        stageTop: stage?.offsetTop ?? 0,
      };
      setViewport((current) => (sameViewport(current, next) ? current : next));
      if (measuredWidth > 0 && measuredHeight > 0) setViewportMeasured(true);
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    if (stageRef.current) observer.observe(stageRef.current);
    return () => observer.disconnect();
  }, [activeSlide?.id, presentation.slideSize.height, presentation.slideSize.width, zoom]);

  useLayoutEffect(() => {
    const imageCache = imageCacheRef.current;
    return () => disposeCanvasImageCache(imageCache);
  }, [activeSlide]);

  useEffect(() => {
    const edit = textEditRef.current;
    const currentEntry = edit ? objectById.get(edit.shape.id) : null;
    if (
      edit &&
      activeSlide?.id === edit.slideId &&
      currentEntry?.kind === "shape" &&
      !currentEntry.readOnly &&
      (currentEntry.object as PresentationShape).geometry !== "line"
    ) {
      const rebound = {
        ...edit,
        shape: currentEntry.object as PresentationShape,
      };
      textEditRef.current = rebound;
      setTextEdit(rebound);
    } else {
      textEditRef.current = null;
      setTextEdit(null);
    }
  }, [activeSlide?.id, objectById]);

  useEffect(() => {
    dragRef.current = null;
    setDraftPosition(null);
    commandScopeRef.current += 1;
    commandVersionsRef.current.clear();
    setPendingCommands(0);
    setCommandFailure(null);
  }, [activeSlide?.id, revision]);

  useEffect(() => {
    const edit = textEditRef.current;
    if (edit && edit.shape.id !== selectedId) {
      textEditRef.current = null;
      setTextEdit(null);
    }
    const drag = dragRef.current;
    if (drag && drag.object.id !== selectedId) {
      dragRef.current = null;
      setDraftPosition(null);
    }
  }, [selectedId]);

  useEffect(() => {
    if (!readOnly) return;
    dragRef.current = null;
    setDraftPosition(null);
    textEditRef.current = null;
    setTextEdit(null);
  }, [readOnly]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      dragRef.current = null;
      textEditRef.current = null;
    };
  }, []);

  useEffect(() => {
    const element = railRef.current;
    if (!element || activeIndex < 0) return;
    const top = activeIndex * RAIL_ITEM_HEIGHT;
    const bottom = top + RAIL_ITEM_HEIGHT;
    const height = element.clientHeight || rail.height;
    if (top >= element.scrollTop && bottom <= element.scrollTop + height) return;
    const nextTop = Math.max(0, top - height / 2);
    element.scrollTop = nextTop;
    setRail((current) => ({ ...current, scrollTop: nextTop }));
  }, [activeIndex, rail.height]);

  const visibleSlideRegion = useMemo<PresentationPosition>(() => {
    const slideWidth = presentation.slideSize.width;
    const slideHeight = presentation.slideSize.height;
    const stageWidth = slideWidth * zoom;
    const stageHeight = slideHeight * zoom;
    if (stageWidth <= viewport.width && stageHeight <= viewport.height) {
      return { left: 0, top: 0, width: slideWidth, height: slideHeight };
    }
    const overscan = CANVAS_OVERSCAN_PX / zoom;
    const visibleLeft = Math.max(0, (viewport.scrollLeft - viewport.stageLeft) / zoom);
    const visibleTop = Math.max(0, (viewport.scrollTop - viewport.stageTop) / zoom);
    const left = Math.max(0, visibleLeft - overscan);
    const top = Math.max(0, visibleTop - overscan);
    return {
      left,
      top,
      width: Math.max(0, Math.min(slideWidth - left, viewport.width / zoom + overscan * 2)),
      height: Math.max(0, Math.min(slideHeight - top, viewport.height / zoom + overscan * 2)),
    };
  }, [presentation.slideSize.height, presentation.slideSize.width, viewport, zoom]);

  const visibleObjectIndexes = useMemo(() => {
    if (!activeSlide) return [];
    if (
      visibleSlideRegion.left === 0 &&
      visibleSlideRegion.top === 0 &&
      visibleSlideRegion.width === presentation.slideSize.width &&
      visibleSlideRegion.height === presentation.slideSize.height
    ) {
      return objects.map((_, index) => index);
    }
    const visible = querySpatialIndex(spatialIndex, visibleSlideRegion);
    const selectedIndex = selectedId ? (objectIndexById.get(selectedId) ?? -1) : -1;
    if (selectedIndex >= 0 && !visible.includes(selectedIndex)) visible.push(selectedIndex);
    const draftIndex = draftPosition ? (objectIndexById.get(draftPosition.objectId) ?? -1) : -1;
    if (draftIndex >= 0 && !visible.includes(draftIndex)) visible.push(draftIndex);
    return visible.sort((a, b) => a - b);
  }, [
    activeSlide,
    objects,
    objectIndexById,
    presentation.slideSize,
    draftPosition,
    selectedId,
    spatialIndex,
    visibleSlideRegion,
  ]);

  useLayoutEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || !activeSlide) return;
    paintSlideCanvas(t, {
      canvas,
      slide: activeSlide,
      slideSize: presentation.slideSize,
      zoom,
      objects,
      objectIndexes: visibleObjectIndexes,
      renderRegion: visibleSlideRegion,
      draftPosition,
      imageCache: imageCacheRef.current,
      requestRepaint: () => setPaintEpoch((value) => value + 1),
    });
  }, [
    activeSlide,
    draftPosition,
    objects,
    paintEpoch,
    presentation.slideSize,
    visibleObjectIndexes,
    visibleSlideRegion,
    zoom,
    t,
  ]);

  const selectObject = useCallback(
    (entry: DisplayObject | null) => {
      textEditRef.current = null;
      setTextEdit(null);
      setDraftPosition(null);
      if (controlledSelectionId === undefined) setLocalSelectionId(entry?.id ?? null);
      if (activeSlide) onSelectionChange?.(entry?.object ?? null, activeSlide);
    },
    [activeSlide, controlledSelectionId, onSelectionChange],
  );

  const selectSlide = useCallback(
    (slide: Slide, index: number) => {
      if (controlledSlideId === undefined) setLocalSlideId(slide.id);
      selectObject(null);
      onSlideChange?.(slide, index);
    },
    [controlledSlideId, onSlideChange, selectObject],
  );

  const changeZoom = useCallback(
    (next: number) => {
      const clamped = clampZoom(next);
      setFitMode(false);
      if (clamped === zoom) return;
      if (controlledZoom === undefined) setLocalZoom(clamped);
      onZoomChange?.(clamped);
    },
    [controlledZoom, onZoomChange, zoom],
  );

  const applyFittedZoom = useCallback(() => {
    const next = fittedPresentationZoom(viewport, presentation.slideSize);
    if (next === zoom) return;
    if (controlledZoom === undefined) setLocalZoom(next);
    onZoomChange?.(next);
  }, [controlledZoom, onZoomChange, presentation.slideSize, viewport, zoom]);

  const fitSlide = useCallback(() => {
    setFitMode(true);
    applyFittedZoom();
  }, [applyFittedZoom]);

  useLayoutEffect(() => {
    if (!viewportMeasured || controlledZoom !== undefined) return;
    const fitted = fittedPresentationZoom(viewport, presentation.slideSize);
    if (!fitMode && zoom <= fitted) return;
    if (!fitMode) setFitMode(true);
    applyFittedZoom();
  }, [
    applyFittedZoom,
    controlledZoom,
    fitMode,
    presentation.slideSize,
    viewport,
    viewportMeasured,
    zoom,
  ]);

  const runCommit = useCallback(
    (key: string, command: PresentationCommit, rollback: () => void, retry: () => void) => {
      if (mutationsBlocked || !onCommit) return;
      const version = (commandVersionsRef.current.get(key) ?? 0) + 1;
      commandVersionsRef.current.set(key, version);
      const scope = commandScopeRef.current;
      setCommandFailure(null);
      let result: void | Promise<void>;
      try {
        result = onCommit(command);
      } catch (cause) {
        if (
          !mountedRef.current ||
          commandScopeRef.current !== scope ||
          commandVersionsRef.current.get(key) !== version
        ) {
          return;
        }
        rollback();
        const error = asPresentationError(cause);
        setCommandFailure({ message: error.message, retry });
        onCommandError?.(error);
        return;
      }
      if (!result || typeof result.then !== "function") return;
      setPendingCommands((current) => current + 1);
      void Promise.resolve(result).then(
        () => {
          if (!mountedRef.current || commandScopeRef.current !== scope) return;
          setPendingCommands((current) => Math.max(0, current - 1));
        },
        (cause) => {
          if (!mountedRef.current || commandScopeRef.current !== scope) return;
          setPendingCommands((current) => Math.max(0, current - 1));
          if (commandVersionsRef.current.get(key) !== version) return;
          rollback();
          const error = asPresentationError(cause);
          setCommandFailure({ message: error.message, retry });
          onCommandError?.(error);
        },
      );
    },
    [mutationsBlocked, onCommandError, onCommit],
  );

  const commitPosition = useCallback(
    (entry: DisplayObject, kind: "move" | "resize", next: PresentationPosition) => {
      if (!activeSlide || mutationsBlocked || entry.readOnly) return;
      const before = copyPosition(entry.object.position);
      const after = normalizeEditorPosition(next);
      if (samePosition(before, after)) return;
      entry.object.position = after;
      setModelEpoch((value) => value + 1);
      const command: PresentationCommit = {
        kind,
        slideId: activeSlide.id,
        objectId: entry.id,
        before,
        after,
      };
      const submit = () =>
        runCommit(
          `position:${activeSlide.id}:${entry.id}`,
          command,
          () => {
            entry.object.position = before;
            setModelEpoch((value) => value + 1);
          },
          () => {
            entry.object.position = after;
            setModelEpoch((value) => value + 1);
            submit();
          },
        );
      submit();
    },
    [activeSlide, mutationsBlocked, runCommit],
  );

  const insertSlide = useCallback(() => {
    if (mutationsBlocked) return;
    const slideId = randomPresentationId();
    const index = activeIndex < 0 ? slides.length : activeIndex + 1;
    const command: PresentationCommit = { kind: "slide-insert", slideId, index };
    const submit = () => {
      pendingSlideIdRef.current = slideId;
      runCommit(
        `slide-insert:${slideId}`,
        command,
        () => {
          if (pendingSlideIdRef.current === slideId) pendingSlideIdRef.current = null;
        },
        submit,
      );
    };
    submit();
  }, [activeIndex, mutationsBlocked, runCommit, slides.length]);

  const deleteSlide = useCallback(
    (slideId: string) => {
      const index = slides.findIndex((slide) => slide.id === slideId);
      if (mutationsBlocked || index < 0) return;
      const command: PresentationCommit = { kind: "slide-delete", slideId, index };
      const submit = () => runCommit(`slide-delete:${slideId}`, command, () => undefined, submit);
      submit();
    },
    [mutationsBlocked, runCommit, slides],
  );

  const insertTextBox = useCallback(() => {
    if (mutationsBlocked || !activeSlide) return;
    const objectId = randomPresentationId();
    const position = nextTextBoxPosition(objects, presentation.slideSize);
    const command: PresentationCommit = {
      kind: "object-insert",
      slideId: activeSlide.id,
      objectId,
      index: activeSlide.elements.length,
      position,
    };
    const submit = () => {
      pendingObjectIdRef.current = objectId;
      runCommit(
        `object-insert:${activeSlide.id}:${objectId}`,
        command,
        () => {
          if (pendingObjectIdRef.current === objectId) pendingObjectIdRef.current = null;
        },
        submit,
      );
    };
    submit();
  }, [activeSlide, objects, presentation.slideSize, mutationsBlocked, runCommit]);

  const deleteObject = useCallback(
    (slideId: string, objectId: string) => {
      const entry = activeSlide?.id === slideId ? objectById.get(objectId) : undefined;
      if (mutationsBlocked || !entry || entry.readOnly) return;
      const command: PresentationCommit = { kind: "object-delete", slideId, objectId };
      const submit = () =>
        runCommit(`object-delete:${slideId}:${objectId}`, command, () => undefined, submit);
      submit();
    },
    [activeSlide, mutationsBlocked, objectById, runCommit],
  );

  // One delete control: it acts on the selected editable object, otherwise on
  // the current slide, names its target, and always asks before deleting. The
  // dialog keeps the target it was opened for, so a collaborator's change
  // while it is open never redirects the deletion.
  const deleteTriggerRef = useRef<HTMLButtonElement>(null);
  const addSlideRef = useRef<HTMLButtonElement>(null);
  const [confirmingDelete, setConfirmingDelete] = useState<PresentationDeleteTarget | null>(null);
  const deleteTarget: PresentationDeleteTarget | null =
    selected && !selected.readOnly && activeSlide
      ? {
          kind: "object",
          slideId: activeSlide.id,
          objectId: selected.id,
          name: objectLabel(t, selected),
        }
      : activeSlide
        ? { kind: "slide", slideId: activeSlide.id, index: activeIndex }
        : null;
  const deleteEnabled = !mutationsBlocked && deleteTarget !== null;
  const deleteKind = deleteTarget?.kind ?? "slide";
  const deleteLabel =
    deleteKind === "object"
      ? t("artifacts.presentationEditor.deleteObject")
      : t("artifacts.presentationEditor.deleteSlide");
  const confirmingTargetExists =
    confirmingDelete === null
      ? false
      : confirmingDelete.kind === "slide"
        ? slides.some((slide) => slide.id === confirmingDelete.slideId)
        : activeSlide?.id === confirmingDelete.slideId && objectById.has(confirmingDelete.objectId);
  useEffect(() => {
    if (confirmingDelete !== null && (mutationsBlocked || !confirmingTargetExists)) {
      setConfirmingDelete(null);
    }
  }, [confirmingDelete, confirmingTargetExists, mutationsBlocked]);
  const confirmDelete = useCallback(() => {
    if (confirmingDelete?.kind === "object") {
      deleteObject(confirmingDelete.slideId, confirmingDelete.objectId);
    } else if (confirmingDelete?.kind === "slide") {
      deleteSlide(confirmingDelete.slideId);
    }
  }, [confirmingDelete, deleteObject, deleteSlide]);

  const startTextEdit = useCallback(
    (entry: DisplayObject | null) => {
      if (mutationsBlocked || !entry || entry.readOnly || entry.kind !== "shape") return;
      const shape = entry.object as PresentationShape;
      if (shape.geometry === "line") return;
      const before = shape.text.toString();
      if (!activeSlide) return;
      const edit = { slideId: activeSlide.id, shape, before };
      textEditRef.current = edit;
      setTextEdit(edit);
      setTextDraft(before);
    },
    [activeSlide, mutationsBlocked],
  );

  useEffect(() => {
    if (!textEdit) return;
    editorRef.current?.focus();
    editorRef.current?.select();
  }, [textEdit]);

  const finishTextEdit = useCallback(
    (cancel = false) => {
      const edit = textEditRef.current;
      if (!edit || (!cancel && authoringBlockedReason !== undefined)) return;
      textEditRef.current = null;
      setTextEdit(null);
      const { shape, before, slideId } = edit;
      if (!activeSlide || activeSlide.id !== slideId) return;
      if (cancel || mutationsBlocked || before === textDraft) return;
      shape.text.set(textDraft);
      setModelEpoch((value) => value + 1);
      const command: PresentationCommit = {
        kind: "text",
        slideId,
        objectId: shape.id,
        before,
        after: textDraft,
      };
      const submit = () =>
        runCommit(
          `text:${slideId}:${shape.id}`,
          command,
          () => {
            shape.text.set(before);
            setModelEpoch((value) => value + 1);
          },
          () => {
            shape.text.set(textDraft);
            setModelEpoch((value) => value + 1);
            submit();
          },
        );
      submit();
    },
    [activeSlide, authoringBlockedReason, mutationsBlocked, runCommit, textDraft],
  );

  const cycleObject = useCallback(
    (direction: -1 | 1) => {
      if (objects.length === 0) return;
      const current = selected ? objects.indexOf(selected) : direction === 1 ? -1 : 0;
      const next = (current + direction + objects.length) % objects.length;
      selectObject(objects[next] ?? null);
    },
    [objects, selectObject, selected],
  );

  const changeSlideBy = useCallback(
    (amount: -1 | 1) => {
      if (activeIndex < 0) return;
      const nextIndex = Math.max(0, Math.min(slides.length - 1, activeIndex + amount));
      const next = slides[nextIndex];
      if (next && next !== activeSlide) selectSlide(next, nextIndex);
    },
    [activeIndex, activeSlide, selectSlide, slides],
  );

  const toggleMobileSlideSelector = useCallback(() => {
    setMobileSelectorOpen((open) => {
      if (open) return false;
      const index = Math.max(0, activeIndex);
      const height = DEFAULT_MOBILE_LIST_HEIGHT;
      const maxScroll = Math.max(0, slides.length * MOBILE_RAIL_ITEM_HEIGHT - height);
      const scrollTop = Math.max(
        0,
        Math.min(
          maxScroll,
          index * MOBILE_RAIL_ITEM_HEIGHT - height / 2 + MOBILE_RAIL_ITEM_HEIGHT / 2,
        ),
      );
      mobileRailScrollOnOpenRef.current = scrollTop;
      setMobileRail({ scrollTop, height });
      return true;
    });
  }, [activeIndex, slides.length]);

  const chooseMobileSlide = useCallback(
    (slide: Slide, index: number) => {
      if (slide !== activeSlide) selectSlide(slide, index);
      setMobileSelectorOpen(false);
      mobileSelectorTriggerRef.current?.focus();
    },
    [activeSlide, selectSlide],
  );

  const handleCanvasKeyDown = useCallback(
    (event: ReactKeyboardEvent<SVGSVGElement>) => {
      if (event.metaKey || event.ctrlKey) {
        if (event.key === "+" || event.key === "=") {
          event.preventDefault();
          changeZoom(zoom * 1.15);
        } else if (event.key === "-") {
          event.preventDefault();
          changeZoom(zoom / 1.15);
        } else if (event.key === "0") {
          event.preventDefault();
          fitSlide();
        }
        return;
      }
      if (event.key === "]") {
        event.preventDefault();
        cycleObject(1);
        return;
      }
      if (event.key === "[") {
        event.preventDefault();
        cycleObject(-1);
        return;
      }
      if (event.key === "PageDown") {
        event.preventDefault();
        changeSlideBy(1);
        return;
      }
      if (event.key === "PageUp") {
        event.preventDefault();
        changeSlideBy(-1);
        return;
      }
      if (event.key === "Escape") {
        event.preventDefault();
        selectObject(null);
        return;
      }
      if (event.key === "Enter" || event.key === "F2") {
        if (selected?.kind === "shape") {
          event.preventDefault();
          startTextEdit(selected);
        }
        return;
      }
      if (!selected || !event.key.startsWith("Arrow")) return;
      event.preventDefault();
      if (mutationsBlocked || selected.readOnly) return;
      const amount = event.shiftKey ? 10 : 1;
      const dx = event.key === "ArrowLeft" ? -amount : event.key === "ArrowRight" ? amount : 0;
      const dy = event.key === "ArrowUp" ? -amount : event.key === "ArrowDown" ? amount : 0;
      const before = selected.object.position;
      commitPosition(
        selected,
        event.altKey ? "resize" : "move",
        event.altKey
          ? {
              ...before,
              width: Math.max(8, before.width + dx),
              height: Math.max(8, before.height + dy),
            }
          : { ...before, left: before.left + dx, top: before.top + dy },
      );
    },
    [
      changeSlideBy,
      changeZoom,
      commitPosition,
      cycleObject,
      fitSlide,
      mutationsBlocked,
      selectObject,
      selected,
      startTextEdit,
      zoom,
    ],
  );

  const pointFromPointer = useCallback(
    (event: ReactPointerEvent<SVGElement>): { x: number; y: number } => {
      const rect =
        overlayRef.current?.getBoundingClientRect() ?? event.currentTarget.getBoundingClientRect();
      const width = rect.width || presentation.slideSize.width * zoom;
      const height = rect.height || presentation.slideSize.height * zoom;
      return {
        x: ((event.clientX - rect.left) / Math.max(1, width)) * presentation.slideSize.width,
        y: ((event.clientY - rect.top) / Math.max(1, height)) * presentation.slideSize.height,
      };
    },
    [presentation.slideSize.height, presentation.slideSize.width, zoom],
  );

  const beginDrag = useCallback(
    (event: ReactPointerEvent<SVGElement>, entry: DisplayObject, mode: "move" | "resize") => {
      event.preventDefault();
      event.stopPropagation();
      selectObject(entry);
      if (mutationsBlocked || entry.readOnly) return;
      const start = pointFromPointer(event);
      const before = copyPosition(entry.object.position);
      dragRef.current = {
        pointerId: event.pointerId,
        mode,
        object: entry.object,
        rotation: objectRotation(entry),
        start,
        before,
      };
      setDraftPosition({ objectId: entry.id, position: before });
      overlayRef.current?.setPointerCapture?.(event.pointerId);
    },
    [pointFromPointer, mutationsBlocked, selectObject],
  );

  const handlePointerDown = useCallback(
    (event: ReactPointerEvent<SVGSVGElement>) => {
      if (event.button !== 0) return;
      const point = pointFromPointer(event);
      const hit = hitTest(spatialIndex, point.x, point.y);
      if (!hit) {
        selectObject(null);
        return;
      }
      beginDrag(event, hit, "move");
    },
    [beginDrag, pointFromPointer, selectObject, spatialIndex],
  );

  const handlePointerMove = useCallback(
    (event: ReactPointerEvent<SVGSVGElement>) => {
      const drag = dragRef.current;
      if (!drag || drag.pointerId !== event.pointerId || mutationsBlocked) return;
      const point = pointFromPointer(event);
      setDraftPosition({ objectId: drag.object.id, position: positionFromDrag(drag, point) });
    },
    [mutationsBlocked, pointFromPointer],
  );

  const finishDrag = useCallback(
    (event: ReactPointerEvent<SVGSVGElement>, cancel = false) => {
      const drag = dragRef.current;
      if (
        !drag ||
        drag.pointerId !== event.pointerId ||
        (!cancel && authoringBlockedReason !== undefined)
      )
        return;
      dragRef.current = null;
      const captureTarget = overlayRef.current;
      if (captureTarget?.hasPointerCapture?.(event.pointerId)) {
        captureTarget.releasePointerCapture(event.pointerId);
      }
      setDraftPosition(null);
      if (cancel) return;
      const entry = objectById.get(drag.object.id);
      if (!entry) return;
      const point = pointFromPointer(event);
      commitPosition(entry, drag.mode, positionFromDrag(drag, point));
    },
    [authoringBlockedReason, commitPosition, objectById, pointFromPointer],
  );

  const handleLostPointerCapture = useCallback(
    (event: ReactPointerEvent<SVGSVGElement>) => {
      const drag = dragRef.current;
      if (!drag || drag.pointerId !== event.pointerId || authoringBlockedReason !== undefined)
        return;
      dragRef.current = null;
      setDraftPosition(null);
    },
    [authoringBlockedReason],
  );

  const railStart = Math.max(0, Math.floor(rail.scrollTop / RAIL_ITEM_HEIGHT) - RAIL_OVERSCAN);
  const railEnd = Math.min(
    slides.length,
    Math.ceil((rail.scrollTop + rail.height) / RAIL_ITEM_HEIGHT) + RAIL_OVERSCAN,
  );
  const mobileRailStart = Math.max(
    0,
    Math.floor(mobileRail.scrollTop / MOBILE_RAIL_ITEM_HEIGHT) - MOBILE_RAIL_OVERSCAN,
  );
  const mobileRailEnd = Math.min(
    slides.length,
    Math.ceil((mobileRail.scrollTop + mobileRail.height) / MOBILE_RAIL_ITEM_HEIGHT) +
      MOBILE_RAIL_OVERSCAN,
  );
  const slideCountLabel =
    activeIndex >= 0 ? `${activeIndex + 1} / ${slides.length}` : `0 / ${slides.length}`;
  const stageWidth = presentation.slideSize.width * zoom;
  const stageHeight = presentation.slideSize.height * zoom;

  return (
    <div
      className={cn("flex size-full min-w-0 flex-col bg-og-surface-1", className)}
      style={{ minHeight: "22rem" }}
      data-og-presentation-editor
      data-og-painted-object-count={visibleObjectIndexes.length}
      data-og-command-state={
        commandFailure || authoringBlockedReason === "pending_conflict"
          ? "error"
          : pendingCommands > 0 || authoringBlockedReason === "prior_writer"
            ? "pending"
            : "idle"
      }
      aria-busy={
        pendingCommands > 0 || authoringBlockedReason === "prior_writer" ? "true" : undefined
      }
    >
      <div
        role="toolbar"
        aria-label={t("artifacts.presentationEditor.presentationControls")}
        className="flex h-10 shrink-0 items-center border-b border-og-border bg-og-surface-2"
      >
        <div className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto px-2 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
          <button
            type="button"
            aria-label={t("artifacts.presentationEditor.previousSlide")}
            disabled={activeIndex <= 0}
            onClick={() => changeSlideBy(-1)}
            className="grid size-7 shrink-0 place-items-center rounded-og-sm text-og-fg-muted hover:bg-og-surface-3 hover:text-og-fg disabled:opacity-35 [&>svg]:size-3.5"
          >
            <ChevronLeftIcon />
          </button>
          <button
            ref={mobileSelectorTriggerRef}
            type="button"
            aria-label={t("artifacts.presentationEditor.chooseSlide")}
            aria-haspopup="listbox"
            aria-expanded={mobileSelectorOpen}
            aria-controls={mobileSelectorOpen ? `${domId}-mobile-slides` : undefined}
            disabled={slides.length === 0}
            data-og-mobile-slide-selector
            onClick={toggleMobileSlideSelector}
            className="inline-flex min-h-11 min-w-16 shrink-0 items-center justify-center rounded-og-sm px-2 text-og-xs tabular-nums text-og-fg-muted hover:bg-og-surface-3 hover:text-og-fg disabled:opacity-35 sm:hidden"
          >
            <span>{slideCountLabel}</span>
          </button>
          <span className="hidden min-w-16 shrink-0 text-center text-og-xs tabular-nums text-og-fg-muted sm:inline">
            {slideCountLabel}
          </span>
          <button
            type="button"
            aria-label={t("artifacts.presentationEditor.nextSlide")}
            disabled={activeIndex < 0 || activeIndex >= slides.length - 1}
            onClick={() => changeSlideBy(1)}
            className="grid size-7 shrink-0 place-items-center rounded-og-sm text-og-fg-muted hover:bg-og-surface-3 hover:text-og-fg disabled:opacity-35 [&>svg]:size-3.5"
          >
            <ChevronRightIcon />
          </button>
          <button
            type="button"
            ref={addSlideRef}
            aria-label={t("artifacts.presentationEditor.addSlide")}
            disabled={mutationsBlocked}
            onClick={insertSlide}
            className="ml-0.5 grid size-7 shrink-0 place-items-center rounded-og-sm text-og-fg-muted hover:bg-og-surface-3 hover:text-og-fg disabled:opacity-35 [&>svg]:size-3.5"
          >
            <FilePlus2Icon />
          </button>
          <span className="mx-1 h-4 w-px shrink-0 bg-og-border" />
          <button
            type="button"
            aria-label={t("artifacts.presentationEditor.zoomOut")}
            onClick={() => changeZoom(zoom / 1.15)}
            className="grid size-7 shrink-0 place-items-center rounded-og-sm text-og-fg-muted hover:bg-og-surface-3 hover:text-og-fg [&>svg]:size-3.5"
          >
            <MinusIcon />
          </button>
          <span className="min-w-11 shrink-0 text-center text-og-xs tabular-nums text-og-fg-muted">
            {Math.round(zoom * 100)}%
          </span>
          <button
            type="button"
            aria-label={t("artifacts.presentationEditor.zoomIn")}
            onClick={() => changeZoom(zoom * 1.15)}
            className="grid size-7 shrink-0 place-items-center rounded-og-sm text-og-fg-muted hover:bg-og-surface-3 hover:text-og-fg [&>svg]:size-3.5"
          >
            <PlusIcon />
          </button>
          <button
            type="button"
            aria-label={t("artifacts.presentationEditor.fitSlide")}
            onClick={fitSlide}
            className="ml-0.5 grid size-7 shrink-0 place-items-center rounded-og-sm text-og-fg-muted hover:bg-og-surface-3 hover:text-og-fg [&>svg]:size-3.5"
          >
            <ExpandIcon />
          </button>
          <span className="mx-1 h-4 w-px shrink-0 bg-og-border" />
          <button
            type="button"
            aria-label={t("artifacts.presentationEditor.addTextBox")}
            disabled={mutationsBlocked || !activeSlide}
            onClick={insertTextBox}
            className="grid size-7 shrink-0 place-items-center rounded-og-sm text-og-fg-muted hover:bg-og-surface-3 hover:text-og-fg disabled:opacity-35 [&>svg]:size-3.5"
          >
            <TypeIcon />
          </button>
          <span className="mx-1 h-4 w-px shrink-0 bg-og-border" />
          <TooltipProvider delayDuration={300}>
            <Tooltip>
              <TooltipTrigger asChild>
                <button
                  ref={deleteTriggerRef}
                  type="button"
                  data-og-presentation-delete={deleteKind}
                  disabled={!deleteEnabled}
                  onClick={() => setConfirmingDelete(deleteTarget)}
                  className="inline-flex h-7 shrink-0 items-center gap-1.5 rounded-og-sm px-2 text-og-xs text-og-fg-muted hover:bg-og-surface-3 hover:text-og-status-failed disabled:opacity-35 [&>svg]:size-3.5"
                >
                  <Trash2Icon aria-hidden />
                  <span>{deleteLabel}</span>
                </button>
              </TooltipTrigger>
              <TooltipContent side="bottom">
                {deleteKind === "object"
                  ? t("artifacts.presentationEditor.deleteObjectHint")
                  : t("artifacts.presentationEditor.deleteSlideHint")}
              </TooltipContent>
            </Tooltip>
          </TooltipProvider>
        </div>
        <span
          className="hidden max-w-44 shrink-0 truncate border-l border-og-border px-2 text-og-xs text-og-fg-subtle sm:block"
          title={
            commandFailure
              ? t("artifacts.presentationEditor.changeNotSaved")
              : authoringStatus
                ? authoringStatus
                : pendingCommands > 0
                  ? t("artifacts.presentationEditor.saving")
                  : mutationsBlocked
                    ? t("artifacts.presentationEditor.viewOnly")
                    : selected
                      ? `${objectLabel(t, selected)}${selected.readOnly ? " · View only" : ""}`
                      : t("artifacts.presentationEditor.selectAnObjectToEdit")
          }
        >
          {commandFailure
            ? t("artifacts.presentationEditor.changeNotSaved")
            : authoringStatus
              ? authoringStatus
              : pendingCommands > 0
                ? t("artifacts.presentationEditor.saving")
                : mutationsBlocked
                  ? t("artifacts.presentationEditor.viewOnly")
                  : selected
                    ? `${objectLabel(t, selected)}${selected.readOnly ? " · View only" : ""}`
                    : t("artifacts.presentationEditor.selectAnObjectToEdit")}
        </span>
      </div>

      <div role="status" aria-live="polite" className="sr-only">
        {commandFailure?.message ??
          authoringStatus ??
          (pendingCommands > 0 ? t("artifacts.presentationEditor.savingPresentationChanges") : "")}
      </div>

      <div className="relative flex min-h-0 min-w-0 flex-1">
        <div
          ref={railRef}
          role="listbox"
          tabIndex={0}
          aria-label={t("artifacts.presentationEditor.slides")}
          aria-orientation="vertical"
          aria-activedescendant={
            activeSlide && activeIndex >= railStart && activeIndex < railEnd
              ? `${domId}-slide-${safeDomId(activeSlide.id)}`
              : undefined
          }
          className="relative hidden w-40 shrink-0 overflow-y-auto border-r border-og-border bg-og-surface-2/70 outline-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-og-accent sm:block"
          data-og-slide-rail
          data-og-window-start={railStart}
          data-og-window-end={railEnd}
          onScroll={(event) => {
            const scrollTop = event.currentTarget.scrollTop;
            const height = event.currentTarget.clientHeight;
            setRail((current) => ({
              scrollTop,
              height: height || current.height,
            }));
          }}
          onKeyDown={(event) => {
            const nextIndex = nextSlideIndexFromKey(event.key, activeIndex, slides.length);
            if (nextIndex === null) return;
            event.preventDefault();
            const next = slides[nextIndex];
            if (next && next !== activeSlide) selectSlide(next, nextIndex);
          }}
        >
          <div className="relative w-full" style={{ height: slides.length * RAIL_ITEM_HEIGHT }}>
            {slides.slice(railStart, railEnd).map((slide, offset) => {
              const index = railStart + offset;
              const active = slide === activeSlide;
              return (
                <button
                  key={slide.id}
                  id={`${domId}-slide-${safeDomId(slide.id)}`}
                  type="button"
                  role="option"
                  tabIndex={-1}
                  aria-selected={active}
                  aria-label={t("artifacts.presentationEditor.slideIndexValue", {
                    index: index + 1,
                    value: slide.title ? `: ${slide.title}` : "",
                  })}
                  onClick={() => selectSlide(slide, index)}
                  className={cn(
                    "absolute left-0 flex w-full items-start gap-2 px-2 py-2 text-left transition-colors",
                    active
                      ? "bg-og-surface-3 text-og-fg"
                      : "text-og-fg-muted hover:bg-og-surface-3/70 hover:og-raised",
                  )}
                  style={{ top: index * RAIL_ITEM_HEIGHT, height: 116 }}
                  data-og-slide-index={index}
                >
                  <span className="w-5 shrink-0 pt-0.5 text-right text-og-xs tabular-nums text-og-fg-subtle">
                    {index + 1}
                  </span>
                  <span
                    className={cn(
                      "block min-w-0 flex-1 overflow-hidden border bg-white shadow-og-sm",
                      active ? "border-og-accent" : "border-og-border",
                    )}
                    style={{ aspectRatio: "16 / 9", borderRadius: 3 }}
                  >
                    <SlideThumbnail
                      slide={slide}
                      width={presentation.slideSize.width}
                      height={presentation.slideSize.height}
                      paintRevision={`${String(revision ?? "")}:${modelEpoch}`}
                    />
                  </span>
                </button>
              );
            })}
          </div>
        </div>

        {mobileSelectorOpen ? (
          <div
            ref={mobileSelectorPanelRef}
            className="absolute left-2 top-2 z-40 max-w-56 overflow-hidden rounded-og-md border border-og-border bg-og-surface-1 shadow-og-md sm:hidden"
            style={{ width: "calc(100% - 1rem)" }}
          >
            <div
              ref={mobileRailRef}
              id={`${domId}-mobile-slides`}
              role="listbox"
              tabIndex={0}
              aria-label={t("artifacts.presentationEditor.slides")}
              aria-orientation="vertical"
              aria-activedescendant={
                activeSlide && activeIndex >= mobileRailStart && activeIndex < mobileRailEnd
                  ? `${domId}-mobile-slide-${safeDomId(activeSlide.id)}`
                  : undefined
              }
              className="max-h-72 overflow-y-auto outline-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-og-accent"
              data-og-mobile-slide-list
              data-og-window-start={mobileRailStart}
              data-og-window-end={mobileRailEnd}
              onScroll={(event) => {
                const scrollTop = event.currentTarget.scrollTop;
                const height = event.currentTarget.clientHeight;
                setMobileRail((current) => ({
                  scrollTop,
                  height: height || current.height,
                }));
              }}
              onKeyDown={(event) => {
                if (event.key === "Escape") {
                  event.preventDefault();
                  setMobileSelectorOpen(false);
                  mobileSelectorTriggerRef.current?.focus();
                  return;
                }
                const nextIndex = nextSlideIndexFromKey(event.key, activeIndex, slides.length);
                if (nextIndex === null) return;
                event.preventDefault();
                const next = slides[nextIndex];
                if (!next) return;
                if (next !== activeSlide) selectSlide(next, nextIndex);
                const list = event.currentTarget;
                const top = nextIndex * MOBILE_RAIL_ITEM_HEIGHT;
                const bottom = top + MOBILE_RAIL_ITEM_HEIGHT;
                if (top < list.scrollTop) list.scrollTop = top;
                else if (bottom > list.scrollTop + list.clientHeight) {
                  list.scrollTop = bottom - list.clientHeight;
                }
              }}
            >
              <div
                className="relative w-full"
                style={{ height: slides.length * MOBILE_RAIL_ITEM_HEIGHT }}
              >
                {slides.slice(mobileRailStart, mobileRailEnd).map((slide, offset) => {
                  const index = mobileRailStart + offset;
                  const active = slide === activeSlide;
                  return (
                    <button
                      key={slide.id}
                      id={`${domId}-mobile-slide-${safeDomId(slide.id)}`}
                      type="button"
                      role="option"
                      tabIndex={-1}
                      aria-selected={active}
                      aria-label={t("artifacts.presentationEditor.slideIndexValue", {
                        index: index + 1,
                        value: slide.title ? `: ${slide.title}` : "",
                      })}
                      onClick={() => chooseMobileSlide(slide, index)}
                      className={cn(
                        "absolute left-0 flex min-h-11 w-full items-center gap-2 px-2 text-left",
                        active
                          ? "bg-og-surface-3 text-og-fg"
                          : "text-og-fg-muted hover:bg-og-surface-3/70 hover:og-raised",
                      )}
                      style={{
                        top: index * MOBILE_RAIL_ITEM_HEIGHT,
                        height: MOBILE_RAIL_ITEM_HEIGHT,
                      }}
                      data-og-mobile-slide-index={index}
                    >
                      <span className="w-7 shrink-0 text-right text-og-xs tabular-nums text-og-fg-subtle">
                        {index + 1}
                      </span>
                      <span className="min-w-0 flex-1 truncate text-og-sm">
                        {slide.title ||
                          t("artifacts.presentationEditor.slideIndex", { index: index + 1 })}
                      </span>
                    </button>
                  );
                })}
              </div>
            </div>
          </div>
        ) : null}

        <div
          ref={viewportRef}
          className="relative min-h-0 min-w-0 flex-1 overflow-auto bg-og-surface-3/60 p-6"
          onScroll={(event) => {
            const element = event.currentTarget;
            const width = element.clientWidth || viewport.width;
            const height = element.clientHeight || viewport.height;
            const next: ViewportMetrics = {
              scrollLeft: element.scrollLeft,
              scrollTop: element.scrollTop,
              width,
              height,
              stageLeft: stageRef.current?.offsetLeft ?? 0,
              stageTop: stageRef.current?.offsetTop ?? 0,
            };
            setViewport((current) => (sameViewport(current, next) ? current : next));
            if (element.clientWidth > 0 && element.clientHeight > 0) setViewportMeasured(true);
          }}
          data-og-presentation-viewport
        >
          {commandFailure ? (
            <div
              role="alert"
              className="absolute left-2 top-2 z-30 flex w-fit items-center gap-2 rounded-og-sm border border-og-status-failed/30 bg-og-surface-1/95 px-2 py-1 text-og-xs text-og-status-failed shadow-og-sm"
              style={{ maxWidth: "calc(100% - 1rem)" }}
            >
              <span className="truncate">{commandFailure.message}</span>
              <button
                type="button"
                disabled={mutationsBlocked}
                onClick={() => {
                  if (!mutationsBlocked) commandFailure.retry();
                }}
                className="shrink-0 rounded-og-xs px-1.5 py-0.5 font-medium outline-hidden hover:bg-og-surface-3 focus-visible:ring-2 focus-visible:ring-og-accent"
              >
                {t("artifacts.presentationEditor.retry")}
              </button>
            </div>
          ) : null}
          {activeSlide ? (
            <div
              ref={stageRef}
              className="relative mx-auto shrink-0 overflow-hidden shadow-og-lg"
              style={{ width: stageWidth, height: stageHeight, backgroundColor: "#fff" }}
              data-og-presentation-stage
              // The slide is white paper in both app themes, so its selection
              // chrome uses the light palette to stay visible on it.
              data-og-theme="light"
            >
              <canvas
                ref={canvasRef}
                aria-hidden
                className="absolute inset-0 size-full"
                style={{ width: stageWidth, height: stageHeight }}
              />
              <svg
                ref={overlayRef}
                role="application"
                tabIndex={0}
                aria-label={t("artifacts.presentationEditor.slideActiveindexEditor", {
                  activeIndex: activeIndex + 1,
                })}
                aria-describedby={
                  selected ? `${instructionsId} ${selectionProxyId}` : instructionsId
                }
                aria-readonly={mutationsBlocked || selected?.readOnly || undefined}
                viewBox={`0 0 ${presentation.slideSize.width} ${presentation.slideSize.height}`}
                className="absolute inset-0 size-full touch-none outline-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-og-accent"
                onKeyDown={handleCanvasKeyDown}
                onPointerDown={handlePointerDown}
                onPointerMove={handlePointerMove}
                onPointerUp={(event) => finishDrag(event)}
                onPointerCancel={(event) => finishDrag(event, true)}
                onLostPointerCapture={handleLostPointerCapture}
                onDoubleClick={() => startTextEdit(selected)}
              >
                {selected && effectiveSelectedPosition ? (
                  <g
                    data-og-presentation-object={selected.id}
                    transform={selectionTransform(selected, effectiveSelectedPosition)}
                  >
                    <rect
                      x={effectiveSelectedPosition.left}
                      y={effectiveSelectedPosition.top}
                      width={effectiveSelectedPosition.width}
                      height={effectiveSelectedPosition.height}
                      fill="transparent"
                      stroke="var(--og-color-accent-deep)"
                      strokeWidth={2}
                      vectorEffect="non-scaling-stroke"
                      pointerEvents="none"
                    />
                    {!mutationsBlocked && !selected.readOnly ? (
                      <circle
                        cx={effectiveSelectedPosition.left + effectiveSelectedPosition.width}
                        cy={effectiveSelectedPosition.top + effectiveSelectedPosition.height}
                        r={6 / zoom}
                        fill="var(--og-color-accent-deep)"
                        stroke="white"
                        strokeWidth={1.5}
                        vectorEffect="non-scaling-stroke"
                        className="cursor-nwse-resize"
                        onPointerDown={(event) => beginDrag(event, selected, "resize")}
                      />
                    ) : null}
                  </g>
                ) : null}
              </svg>

              {selected ? (
                <span id={selectionProxyId} role="status" aria-live="polite" className="sr-only">
                  {accessibleObjectLabel(t, selected)}
                </span>
              ) : null}

              <span id={instructionsId} className="sr-only">
                {t("artifacts.presentationEditor.useBracketKeysToSelect")}
              </span>

              {textEdit && selected?.id === textEdit.shape.id && effectiveSelectedPosition ? (
                <textarea
                  ref={editorRef}
                  aria-label={t("artifacts.presentationEditor.editName", {
                    name: textEdit.shape.name,
                  })}
                  value={textDraft}
                  readOnly={mutationsBlocked}
                  maxLength={1_000_000}
                  onChange={(event) => {
                    if (!mutationsBlocked) setTextDraft(event.currentTarget.value);
                  }}
                  onInput={(event) => {
                    if (!mutationsBlocked) setTextDraft(event.currentTarget.value);
                  }}
                  onBlur={() => finishTextEdit()}
                  onKeyDown={(event) => {
                    if (event.key === "Escape") {
                      event.preventDefault();
                      finishTextEdit(true);
                    } else if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
                      event.preventDefault();
                      finishTextEdit();
                    }
                  }}
                  className="absolute resize-none overflow-hidden border-2 border-og-accent p-1 outline-hidden"
                  style={{
                    left: effectiveSelectedPosition.left * zoom,
                    top: effectiveSelectedPosition.top * zoom,
                    width: effectiveSelectedPosition.width * zoom,
                    height: effectiveSelectedPosition.height * zoom,
                    backgroundColor: "#fffffff2",
                    color: resolveColor(textEdit.shape.text.style.color ?? "slate-950"),
                    fontFamily: textEdit.shape.text.style.fontFamily ?? "Arial, sans-serif",
                    fontSize: Math.max(8, (textEdit.shape.text.style.fontSize ?? 18) * zoom),
                    fontWeight: textEdit.shape.text.style.bold ? 700 : 400,
                    fontStyle: textEdit.shape.text.style.italic ? "italic" : "normal",
                    textAlign: textEdit.shape.text.style.alignment ?? "left",
                    transform:
                      textEdit.shape.rotation === 0
                        ? undefined
                        : `rotate(${textEdit.shape.rotation}deg)`,
                    transformOrigin: "center",
                  }}
                />
              ) : null}
            </div>
          ) : (
            <div className="grid size-full min-h-72 place-items-center text-og-sm text-og-fg-muted">
              {t("artifacts.presentationEditor.thisPresentationHasNoSlides")}
            </div>
          )}
        </div>
      </div>
      <ConfirmDialog
        open={confirmingDelete !== null}
        onOpenChange={(open) => {
          if (!open) setConfirmingDelete(null);
        }}
        title={
          confirmingDelete?.kind === "object"
            ? t("artifacts.presentationEditor.deleteObjectTitle", { name: confirmingDelete.name })
            : t("artifacts.presentationEditor.deleteSlideTitle", {
                index: (confirmingDelete?.index ?? activeIndex) + 1,
              })
        }
        description={
          confirmingDelete?.kind === "object"
            ? t("artifacts.presentationEditor.deleteObjectDescription")
            : t("artifacts.presentationEditor.deleteSlideDescription")
        }
        confirmLabel={
          confirmingDelete?.kind === "object"
            ? t("artifacts.presentationEditor.deleteObject")
            : t("artifacts.presentationEditor.deleteSlide")
        }
        restoreFocusRef={deleteTriggerRef}
        restoreFocusFallbackRef={addSlideRef}
        onConfirm={confirmDelete}
      />
    </div>
  );
}

function asPresentationError(cause: unknown): Error {
  return cause instanceof Error ? cause : new Error("Presentation change failed");
}

type PresentationDeleteTarget =
  | { kind: "slide"; slideId: string; index: number }
  | { kind: "object"; slideId: string; objectId: string; name: string };

function objectLabel(t: OpenGeniText, entry: DisplayObject): string {
  const object = entry.object;
  if (entry.kind === "shape") {
    const shape = object as PresentationShape;
    return shape.text.toString().trim() || shape.name || t("artifacts.presentationEditor.shape");
  }
  if (entry.kind === "chart")
    return (
      (object as PresentationChart).title || object.name || t("artifacts.presentationEditor.chart")
    );
  if (entry.kind === "image")
    return (
      (object as PresentationImage).alt || object.name || t("artifacts.presentationEditor.image")
    );
  if (entry.kind === "table") return object.name || t("artifacts.presentationEditor.table");
  return object.name || t("artifacts.presentationEditor.group");
}

function accessibleObjectLabel(t: OpenGeniText, entry: DisplayObject): string {
  const position = entry.object.position;
  return `${objectLabel(t, entry)}. Position ${Math.round(position.left)}, ${Math.round(position.top)}. Size ${Math.round(position.width)} by ${Math.round(position.height)}.`;
}

function nextTextBoxPosition(
  objects: readonly DisplayObject[],
  slideSize: Readonly<{ width: number; height: number }>,
): PresentationPosition {
  const width = slideSize.width * 0.6;
  const height = Math.max(48, slideSize.height * 0.16);
  const lefts = [0.2, 0.08, 0.32].map((ratio) =>
    Math.max(0, Math.min(slideSize.width - width, slideSize.width * ratio)),
  );
  const tops = [0.2, 0.42, 0.64, 0.06].map((ratio) =>
    Math.max(0, Math.min(slideSize.height - height, slideSize.height * ratio)),
  );
  const occupied = objects.map(objectBounds);
  let best: PresentationPosition | null = null;
  let bestOverlap = Number.POSITIVE_INFINITY;
  for (const left of lefts) {
    for (const top of tops) {
      const candidate = normalizeEditorPosition({ left, top, width, height });
      const overlap = occupied.reduce(
        (total, bounds) => total + intersectionArea(candidate, bounds),
        0,
      );
      if (overlap < bestOverlap) {
        best = candidate;
        bestOverlap = overlap;
        if (overlap === 0) return candidate;
      }
    }
  }
  return best ?? normalizeEditorPosition({ left: 0, top: 0, width, height });
}

function intersectionArea(a: PresentationPosition, b: PresentationPosition): number {
  const width = Math.max(
    0,
    Math.min(a.left + a.width, b.left + b.width) - Math.max(a.left, b.left),
  );
  const height = Math.max(0, Math.min(a.top + a.height, b.top + b.height) - Math.max(a.top, b.top));
  return width * height;
}

function copyPosition(position: PresentationPosition): PresentationPosition {
  return {
    left: position.left,
    top: position.top,
    width: position.width,
    height: position.height,
  };
}

function samePosition(a: PresentationPosition, b: PresentationPosition): boolean {
  return a.left === b.left && a.top === b.top && a.width === b.width && a.height === b.height;
}

function sameViewport(a: ViewportMetrics, b: ViewportMetrics): boolean {
  return (
    a.scrollLeft === b.scrollLeft &&
    a.scrollTop === b.scrollTop &&
    a.width === b.width &&
    a.height === b.height &&
    a.stageLeft === b.stageLeft &&
    a.stageTop === b.stageTop
  );
}

function clampZoom(value: number): number {
  return Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, finite(value, 0.75)));
}

function fittedPresentationZoom(
  viewport: Pick<ViewportMetrics, "width" | "height">,
  slideSize: Readonly<{ width: number; height: number }>,
): number {
  const horizontalRoom = Math.max(1, viewport.width - 48);
  const verticalRoom = Math.max(1, viewport.height - 48);
  return clampZoom(Math.min(horizontalRoom / slideSize.width, verticalRoom / slideSize.height));
}

function safeDomId(value: string): string {
  return value.replaceAll(/[^a-zA-Z0-9_-]/g, "-");
}

function randomPresentationId(): string {
  for (;;) {
    const bytes = crypto.getRandomValues(new Uint8Array(16));
    if (bytes.some((byte) => byte !== 0)) {
      return [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");
    }
  }
}
