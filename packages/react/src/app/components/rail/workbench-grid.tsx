// The workbench's panes on the canvas (lib/workbench.tsx): every pane, the
// page's included, is placed from the arrangement's tree, keyed by its id,
// so rearranging never reloads what a pane shows. Between panes is one
// hairline, the same as every divider, and dragging it resizes. While a
// chat, an app or a pane is dragged, a clear cover over the canvas shows
// where it would go: an edge of a pane splits it, its centre replaces it.
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type RefObject,
} from "react";

import { cn } from "../../lib/utils";
import { useOptionalAppContext } from "../../app-context";
import { pageTargetOf } from "../../lib/pane-targets";
import { requestSessionComposerFocus } from "../../lib/session-focus";
import { useUiEventTarget } from "../../lib/ui-events";
import {
  PAGE_PANE_ID,
  PANE_DRAG_TYPE,
  dragCarriesWorkbenchItem,
  readWorkbenchDrag,
  type PaneItem,
  type Workbench,
} from "../../lib/workbench";
import {
  appItem,
  canAddPane,
  findLeaf,
  fits,
  layoutRects,
  dragDivider,
  leafWithItem,
  movePane,
  sameItem,
  samePage,
  splitPane,
  zoneAt,
  zoneRect,
  type DividerRect,
  type DropZone,
  type LayoutNode,
  type PaneRect,
  type PaneSplit,
} from "../../lib/workbench-layout";

/** A pane's place on the canvas, with the one hairline toward its neighbours. */
export function paneFrameProps(rect: PaneRect | null | undefined): {
  style: CSSProperties | undefined;
  className: string | undefined;
} {
  if (!rect) return { style: undefined, className: undefined };
  return {
    style: { left: rect.x, top: rect.y, width: rect.width, height: rect.height },
    className: cn(
      "absolute",
      rect.x > 0.5 && "border-l",
      rect.y > 0.5 && "border-t",
      "border-og-border",
    ),
  };
}

/** The arrangement's rects, with a divider being dragged applied live. */
export function useWorkbenchRects(
  layout: LayoutNode,
  size: { width: number; height: number } | null,
  shown: boolean,
) {
  const [draft, setDraft] = useState<{ splitId: string; sizes: number[] } | null>(null);
  const live = draft ? withSizes(layout, draft.splitId, draft.sizes) : layout;
  const rects = shown && size ? layoutRects(live, size.width, size.height) : null;
  return { rects, live, setDraft };
}

function withSizes(node: LayoutNode, splitId: string, sizes: number[]): LayoutNode {
  if (node.type === "pane") return node;
  if (node.id === splitId && sizes.length === node.children.length) return { ...node, sizes };
  return { ...node, children: node.children.map((child) => withSizes(child, splitId, sizes)) };
}

function findSplit(node: LayoutNode, id: string): PaneSplit | null {
  if (node.type === "pane") return null;
  if (node.id === id) return node;
  for (const child of node.children) {
    const found = findSplit(child, id);
    if (found) return found;
  }
  return null;
}

const KEY_STEP_PX = 32;

/**
 * The handle on the hairline between two panes: quiet at rest (the hairline
 * is the only line), a stronger line on hover, the brand tint while dragged,
 * as the sidebar's. Arrow keys move it; a double click shares the room equally.
 */
export function PaneDivider({
  divider,
  layout,
  onDraft,
  onCommit,
}: {
  divider: DividerRect;
  layout: LayoutNode;
  onDraft: (draft: { splitId: string; sizes: number[] } | null) => void;
  onCommit: (splitId: string, sizes: number[]) => void;
}) {
  const [active, setActive] = useState(false);
  const end = useRef<(() => void) | null>(null);
  useEffect(() => () => end.current?.(), []);
  const row = divider.direction === "row";
  const split = findSplit(layout, divider.splitId);
  const total = row ? divider.box.width : divider.box.height;
  const sizesAt = (position: number) =>
    split ? dragDivider(split, divider.index, position, total) : null;
  const start = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0 || !split) return;
    event.preventDefault();
    const origin = row ? event.clientX : event.clientY;
    const from = row ? divider.x - divider.box.x : divider.y - divider.box.y;
    let latest: number[] | null = null;
    setActive(true);
    document.body.style.userSelect = "none";
    document.body.style.cursor = row ? "col-resize" : "row-resize";
    const move = (moveEvent: PointerEvent) => {
      latest = sizesAt(from + (row ? moveEvent.clientX : moveEvent.clientY) - origin);
      if (latest) onDraft({ splitId: divider.splitId, sizes: latest });
    };
    const teardown = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", cancel);
      document.body.style.userSelect = "";
      document.body.style.cursor = "";
      end.current = null;
      setActive(false);
    };
    const up = () => {
      teardown();
      if (latest) onCommit(divider.splitId, latest);
      onDraft(null);
    };
    const cancel = () => {
      teardown();
      onDraft(null);
    };
    end.current = cancel;
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
    window.addEventListener("pointercancel", cancel);
  };
  const onKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    const back = row ? "ArrowLeft" : "ArrowUp";
    const forward = row ? "ArrowRight" : "ArrowDown";
    if (event.key !== back && event.key !== forward) return;
    event.preventDefault();
    const at = row ? divider.x - divider.box.x : divider.y - divider.box.y;
    const sizes = sizesAt(at + (event.key === forward ? KEY_STEP_PX : -KEY_STEP_PX));
    if (sizes) onCommit(divider.splitId, sizes);
  };
  const before = split?.sizes[divider.index] ?? 0;
  const pair = before + (split?.sizes[divider.index + 1] ?? 0);
  return (
    <div
      role="separator"
      tabIndex={0}
      aria-orientation={row ? "vertical" : "horizontal"}
      aria-label="Resize panes"
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={pair > 0 ? Math.round((before / pair) * 100) : 50}
      data-pane-divider=""
      onPointerDown={start}
      onKeyDown={onKeyDown}
      onDoubleClick={() => {
        if (!split) return;
        onCommit(
          divider.splitId,
          split.children.map(() => 1 / split.children.length),
        );
      }}
      style={
        row
          ? { left: divider.x - 4, top: divider.y, height: divider.length }
          : { top: divider.y - 4, left: divider.x, width: divider.length }
      }
      className={cn(
        "group/divider absolute z-30 touch-none select-none outline-hidden",
        row ? "w-2 cursor-col-resize" : "h-2 cursor-row-resize",
      )}
    >
      <span
        aria-hidden="true"
        className={cn(
          "absolute transition-[width,height,background-color] duration-150",
          row ? "inset-y-0 left-1 w-px" : "inset-x-0 top-1 h-px",
          active
            ? cn("bg-og-accent/70", row ? "w-0.5" : "h-0.5")
            : cn(
                "bg-transparent group-hover/divider:bg-og-border-strong group-focus-visible/divider:bg-og-accent/70",
                row
                  ? "group-hover/divider:w-0.5 group-focus-visible/divider:w-0.5"
                  : "group-hover/divider:h-0.5 group-focus-visible/divider:h-0.5",
              ),
        )}
      />
    </div>
  );
}

/**
 * A drag that leaves the page or is dropped elsewhere (another window, a row
 * that vanished mid-drag) may never send this page `dragend` or `drop`; with
 * no `dragover` for this long the cover lifts, so it never blocks clicks.
 */
const DROP_IDLE_MS = 1000;

type Target = { paneId: string; zone: DropZone };

/**
 * While a chat, an app or a pane is dragged, a clear cover over the canvas
 * (so an app's frame never takes the drop) shows where it would go. An edge
 * splits the pane under it; the centre opens it there: on the page by
 * opening it, in another pane in place of what it shows, or, for a pane,
 * by swapping the two. The composer's file drops are untouched, since none
 * of these is being dragged then.
 */
export function WorkbenchDropZone({
  workbench,
  layout,
  rects,
  canvasRef,
  routeItem,
  splitShown,
  onOpenOnPage,
}: {
  workbench: Workbench;
  layout: LayoutNode;
  /** The panes' rects while split; the page fills the canvas otherwise. */
  rects: PaneRect[] | null;
  canvasRef: RefObject<HTMLDivElement | null>;
  /** What the page shows, which a drop moves like the page's pane. */
  routeItem: PaneItem | null;
  splitShown: boolean;
  onOpenOnPage: (item: PaneItem) => void;
}) {
  const [dragging, setDragging] = useState(false);
  const [target, setTarget] = useState<Target | null>(null);
  const pageItem = useRef(routeItem);
  pageItem.current = routeItem;
  const alone = useRef(!splitShown);
  alone.current = !splitShown;
  // The pane whose header is being dragged (its id is readable only on drop).
  const draggedPane = useRef<string | null>(null);
  // The chat or app a row of this window is dragging (readable only on drop).
  const draggedItem = useRef<PaneItem | null>(null);
  useEffect(() => {
    let idle: ReturnType<typeof setTimeout> | undefined;
    // A drag of what the page shows, alone, which has nowhere to go.
    let pageDrag = false;
    const reset = () => {
      clearTimeout(idle);
      pageDrag = false;
      setDragging(false);
      setTarget(null);
    };
    const keepAlive = () => {
      clearTimeout(idle);
      idle = setTimeout(reset, DROP_IDLE_MS);
    };
    // A row marks the drag as a chat's only in its own handler, after this
    // capture listener, so the row itself says what is being dragged.
    const onDragStart = (event: DragEvent) => {
      const source = event.target instanceof Element ? event.target : null;
      const row = source?.closest("[data-session-row][draggable=true]");
      const pane = source?.closest("[data-pane-drag]");
      draggedPane.current = pane?.getAttribute("data-pane-drag") ?? null;
      const rowChat = row?.getAttribute("data-session-row");
      const appRow = source?.closest("[data-app-drag]");
      const rowApp = appRow?.getAttribute("data-app-drag");
      draggedItem.current = rowChat
        ? { kind: "chat", sessionId: rowChat.toLowerCase() }
        : rowApp
          ? appItem(rowApp, appRow?.getAttribute("data-app-href"))
          : null;
      if (!row && !pane) return;
      pageDrag =
        alone.current &&
        rowChat !== undefined &&
        rowChat !== null &&
        sameItem(pageItem.current, { kind: "chat", sessionId: rowChat.toLowerCase() });
      if (pageDrag) return;
      setDragging(true);
      keepAlive();
    };
    const onDragEnter = (event: DragEvent) => {
      if (pageDrag || !dragCarriesWorkbenchItem(event.dataTransfer)) return;
      setDragging(true);
      keepAlive();
    };
    const onDragOver = (event: DragEvent) => {
      if (!pageDrag && dragCarriesWorkbenchItem(event.dataTransfer)) keepAlive();
    };
    // This window's own drag is over (it ends only where it started): a
    // later pane drag from another window is never mistaken for it.
    const onDragEnd = () => {
      draggedPane.current = null;
      draggedItem.current = null;
      reset();
    };
    // Reset once the drop has been handled: a capture listener would
    // re-render (and remove the cover) before the cover's own drop handler.
    window.addEventListener("dragstart", onDragStart, true);
    window.addEventListener("dragenter", onDragEnter, true);
    window.addEventListener("dragover", onDragOver, true);
    window.addEventListener("dragend", onDragEnd);
    window.addEventListener("drop", reset);
    window.addEventListener("blur", reset);
    return () => {
      clearTimeout(idle);
      window.removeEventListener("dragstart", onDragStart, true);
      window.removeEventListener("dragenter", onDragEnter, true);
      window.removeEventListener("dragover", onDragOver, true);
      window.removeEventListener("dragend", onDragEnd);
      window.removeEventListener("drop", reset);
      window.removeEventListener("blur", reset);
    };
  }, []);
  const room = workbench.room;
  const panes: PaneRect[] =
    rects ??
    (room ? [{ id: PAGE_PANE_ID, x: 0, y: 0, width: room.width, height: room.height }] : []);
  // While the panes aren't shown, the page alone is the arrangement.
  const current: LayoutNode = splitShown ? layout : { type: "pane", id: PAGE_PANE_ID, item: null };
  const targetAt = (clientX: number, clientY: number): Target | null => {
    const box = canvasRef.current?.getBoundingClientRect();
    if (!box) return null;
    const x = clientX - box.left - (canvasRef.current?.clientLeft ?? 0);
    const y = clientY - box.top - (canvasRef.current?.clientTop ?? 0);
    const pane = panes.find(
      (each) => x >= each.x && x < each.x + each.width && y >= each.y && y < each.y + each.height,
    );
    if (!pane) return null;
    return { paneId: pane.id, zone: zoneAt(pane, x - pane.x, y - pane.y) };
  };
  // Whether a drop there does something, with room for every pane.
  const allowed = (at: Target, moving: string | null): boolean => {
    if (!room) return false;
    if (moving !== null) {
      // Onto its own pane: only a sidebar entry for another page of the
      // app, at the centre. A pane's header carries no item, so it never
      // targets itself.
      if (moving === at.paneId) {
        const dragged = draggedItem.current;
        if (at.zone !== "center" || dragged?.kind !== "app") return false;
        const shown =
          at.paneId === PAGE_PANE_ID ? pageItem.current : findLeaf(current, at.paneId)?.item;
        return !samePage(dragged, shown ?? null);
      }
      const moved = movePane(current, moving, at.paneId, at.zone);
      return moved !== current && fits(moved, room.width, room.height);
    }
    if (at.zone === "center") return true;
    const probe = splitPane(current, at.paneId, at.zone, {
      type: "pane",
      id: "probe",
      item: { kind: "chat", sessionId: "00000000-0000-4000-8000-000000000000" },
    });
    return canAddPane(probe, room);
  };
  // What the drop moves rather than adds: a pane by its header, or the pane
  // already showing the chat or app a row drags (a move needs no new room).
  const movingDuringDrag = (types: readonly string[]): string | null => {
    if (types.includes(PANE_DRAG_TYPE)) return draggedPane.current;
    const item = draggedItem.current;
    if (!item) return null;
    if (sameItem(item, pageItem.current)) return PAGE_PANE_ID;
    return splitShown ? (leafWithItem(current, item)?.id ?? null) : null;
  };
  if (!dragging) return null;
  const preview = target ? panes.find((pane) => pane.id === target.paneId) : null;
  const shape = preview && target ? zoneRect(preview, target.zone) : null;
  return (
    <div
      data-workbench-drop-cover=""
      className="absolute inset-0 z-40"
      onDragOver={(event) => {
        const at = targetAt(event.clientX, event.clientY);
        const types = Array.from(event.dataTransfer.types);
        const moving = movingDuringDrag(types);
        // Another window's pane header has nothing to move here.
        const foreignPane = types.includes(PANE_DRAG_TYPE) && moving === null;
        if (!at || foreignPane || !allowed(at, moving)) {
          setTarget(null);
          event.dataTransfer.dropEffect = "none";
          return;
        }
        setTarget((before) =>
          before?.paneId === at.paneId && before.zone === at.zone ? before : at,
        );
        event.preventDefault();
        event.dataTransfer.dropEffect = "move";
      }}
      onDragLeave={(event) => {
        const next = event.relatedTarget;
        if (next instanceof Node && event.currentTarget.contains(next)) return;
        setTarget(null);
      }}
      onDrop={(event) => {
        const at = targetAt(event.clientX, event.clientY);
        const dragged = readWorkbenchDrag(event.dataTransfer);
        setDragging(false);
        setTarget(null);
        if (!at || !dragged) return;
        event.preventDefault();
        if (dragged.kind === "pane") {
          // Only a pane of this window: every window has a page pane with
          // the same id, and another window's header says nothing here.
          if (draggedPane.current === dragged.paneId && findLeaf(current, dragged.paneId))
            workbench.movePane(dragged.paneId, at.paneId, at.zone);
          return;
        }
        // Something from another workspace (dragged in from another window)
        // can't sit beside this one.
        if (dragged.workspaceId && dragged.workspaceId !== workbench.workspaceId) return;
        // What the page shows moves with the page's pane.
        if (sameItem(dragged.item, pageItem.current)) {
          if (at.paneId !== PAGE_PANE_ID) workbench.movePane(PAGE_PANE_ID, at.paneId, at.zone);
          // An entry for another of the app's pages opens that page there.
          if (!samePage(dragged.item, pageItem.current)) onOpenOnPage(dragged.item);
          return;
        }
        // The page's centre opens it on the page, unless another pane
        // already shows it: then the two swap, as the preview showed.
        if (
          at.paneId === PAGE_PANE_ID &&
          at.zone === "center" &&
          !leafWithItem(current, dragged.item)
        ) {
          onOpenOnPage(dragged.item);
          return;
        }
        workbench.open(dragged.item, at.paneId, at.zone);
      }}
    >
      {shape ? (
        <div
          data-workbench-drop-preview={target?.zone}
          aria-hidden="true"
          style={{
            left: shape.x + 8,
            top: shape.y + 8,
            width: Math.max(0, shape.width - 16),
            height: Math.max(0, shape.height - 16),
          }}
          className="pointer-events-none absolute rounded-og-lg border border-og-accent/40 bg-og-accent/5 motion-safe:transition-[left,top,width,height] motion-safe:duration-100"
        />
      ) : null}
    </div>
  );
}

/** Shares a pane's focus handlers: the pane in use is the one pointed at or focused. */
export function useFocusPane(workbench: Workbench | null, paneId: string) {
  const focusPane = workbench?.focusPane;
  const focus = useCallback(() => focusPane?.(paneId), [focusPane, paneId]);
  return workbench ? { onPointerDownCapture: focus, onFocusCapture: focus } : {};
}

/**
 * Closes a pane. Closing the page's hands the page to its neighbour, which
 * opens there; closing another returns the cursor to the page's chat
 * composer, never to the page body.
 */
export function useClosePane(
  workbench: Pick<Workbench, "closePane" | "closePagePane"> | null,
  openOnPage: (item: PaneItem) => void,
): (id: string) => void {
  const pageWindow = useUiEventTarget("window");
  const pageChat = useOptionalAppContext()?.session ?? null;
  return useCallback(
    (id: string) => {
      if (!workbench) return;
      if (id === PAGE_PANE_ID) {
        const promoted = workbench.closePagePane();
        if (promoted) openOnPage(promoted);
        return;
      }
      workbench.closePane(id);
      if (!pageChat) return;
      const page = pageTargetOf(pageWindow);
      requestAnimationFrame(() =>
        requestSessionComposerFocus(page, pageChat.workspaceId, pageChat.id, "keyboard"),
      );
    },
    [openOnPage, pageChat, pageWindow, workbench],
  );
}
