import { describe, expect, test } from "bun:test";

import {
  PAGE_PANE_ID,
  PANE_MIN_HEIGHT,
  PANE_MIN_WIDTH,
  SINGLE_PAGE,
  closePagePane,
  canAddPane,
  carrySizes,
  dragDivider,
  fitShares,
  fits,
  fitToRoom,
  followRoute,
  layoutRects,
  leaves,
  MAX_PANES,
  minimumSize,
  findLeaf,
  movePane,
  neighbourOf,
  paneBeside,
  paneMoveSides,
  panesInPageOrder,
  parseLayout,
  parseStoredWorkbench,
  placeInWhole,
  removePane,
  replaceItem,
  resizeSplit,
  splitPane,
  swapPanes,
  withoutItem,
  zoneAt,
  zoneRect,
  type DropZone,
  type Edge,
  type LayoutNode,
  type PaneItem,
  type PaneLeaf,
  type PaneSplit,
} from "./workbench-layout";

const W = "0d9f1c2b-3a4e-4f5a-8b6c-7d8e9f0a1b2c";
const CHAT_A = "1a2b3c4d-5e6f-4a1b-8c2d-3e4f5a6b7c8d";
const CHAT_B = "2b3c4d5e-6f7a-4b2c-9d3e-4f5a6b7c8d9e";
const CHAT_C = "3c4d5e6f-7a8b-4c3d-8e4f-5a6b7c8d9e0f";
const APP = "4d5e6f7a-8b9c-4d4e-9f5a-6b7c8d9e0f1a";

const chat = (sessionId: string): PaneItem => ({ kind: "chat", sessionId });
const leaf = (id: string, item: PaneItem): PaneLeaf => ({ type: "pane", id, item });

/** The arrangement's shape in short: page `P`, panes by id, `row(…)` / `col(…)`. */
function shape(node: LayoutNode): string {
  if (node.type === "pane") return node.id === PAGE_PANE_ID ? "P" : node.id;
  return `${node.direction === "row" ? "row" : "col"}(${node.children.map(shape).join(",")})`;
}

function sizesOf(node: LayoutNode): number[] {
  return node.type === "split" ? node.sizes.map((size) => Math.round(size * 100) / 100) : [];
}

describe("splitting", () => {
  test("each edge splits a pane on that side, left/right in a row and top/bottom in a column", () => {
    expect(shape(splitPane(SINGLE_PAGE, PAGE_PANE_ID, "right", leaf("a", chat(CHAT_A)))!)).toBe(
      "row(P,a)",
    );
    expect(shape(splitPane(SINGLE_PAGE, PAGE_PANE_ID, "left", leaf("a", chat(CHAT_A)))!)).toBe(
      "row(a,P)",
    );
    expect(shape(splitPane(SINGLE_PAGE, PAGE_PANE_ID, "bottom", leaf("a", chat(CHAT_A)))!)).toBe(
      "col(P,a)",
    );
    expect(shape(splitPane(SINGLE_PAGE, PAGE_PANE_ID, "top", leaf("a", chat(CHAT_A)))!)).toBe(
      "col(a,P)",
    );
    expect(
      sizesOf(splitPane(SINGLE_PAGE, PAGE_PANE_ID, "right", leaf("a", chat(CHAT_A)))!),
    ).toEqual([0.5, 0.5]);
  });

  test("splits nest any way, and a split in its parent's direction joins the parent", () => {
    const two = splitPane(SINGLE_PAGE, PAGE_PANE_ID, "right", leaf("a", chat(CHAT_A)))!;
    // The pane beside split top/bottom: a 3-pane L.
    const nested = splitPane(two, "a", "bottom", leaf("b", chat(CHAT_B)))!;
    expect(shape(nested)).toBe("row(P,col(a,b))");
    // Another pane to the right of the page joins the row instead of nesting.
    const three = splitPane(two, PAGE_PANE_ID, "right", leaf("c", chat(CHAT_C)))!;
    expect(shape(three)).toBe("row(P,c,a)");
    expect(sizesOf(three)).toEqual([0.25, 0.25, 0.5]);
    // Unknown panes split nothing.
    expect(splitPane(two, "missing", "left", leaf("b", chat(CHAT_B)))).toBeNull();
  });
});

describe("closing", () => {
  test("a closed pane's room goes to its neighbour, and a split of one becomes that one", () => {
    const three: PaneSplit = {
      type: "split",
      id: "s",
      direction: "row",
      children: [SINGLE_PAGE, leaf("a", chat(CHAT_A)), leaf("b", chat(CHAT_B))],
      sizes: [0.5, 0.3, 0.2],
    };
    const closedMiddle = removePane(three, "a");
    expect(shape(closedMiddle)).toBe("row(P,b)");
    // The one before it takes the room.
    expect(sizesOf(closedMiddle)).toEqual([0.8, 0.2]);
    // The first takes from the one after it.
    const firstGone = removePane(
      { ...three, children: [leaf("a", chat(CHAT_A)), SINGLE_PAGE, leaf("b", chat(CHAT_B))] },
      "a",
    );
    expect(sizesOf(firstGone)).toEqual([0.8, 0.2]);
    expect(removePane(removePane(three, "a"), "b")).toEqual(SINGLE_PAGE);
    // The page's pane can't be removed this way.
    expect(removePane(three, PAGE_PANE_ID)).toBe(three);
  });

  test("closing a nested pane collapses its split into the neighbour", () => {
    const nested = splitPane(
      splitPane(SINGLE_PAGE, PAGE_PANE_ID, "right", leaf("a", chat(CHAT_A)))!,
      "a",
      "bottom",
      leaf("b", chat(CHAT_B)),
    )!;
    expect(shape(removePane(nested, "b"))).toBe("row(P,a)");
    expect(shape(removePane(nested, "a"))).toBe("row(P,b)");
  });

  test("closing the page's pane makes its neighbour the page, to open on the page", () => {
    const nested = splitPane(
      splitPane(SINGLE_PAGE, PAGE_PANE_ID, "right", leaf("a", chat(CHAT_A)))!,
      "a",
      "bottom",
      leaf("b", { kind: "app", appId: APP }),
    )!;
    expect(neighbourOf(nested, PAGE_PANE_ID)?.id).toBe("a");
    const closed = closePagePane(nested)!;
    expect(closed.promoted).toEqual(chat(CHAT_A));
    // The page now stands where its neighbour was.
    expect(shape(closed.root)).toBe("col(P,b)");
    expect(closePagePane(SINGLE_PAGE)).toBeNull();
  });
});

describe("moving", () => {
  const nested = (): LayoutNode =>
    splitPane(
      splitPane(SINGLE_PAGE, PAGE_PANE_ID, "right", leaf("a", chat(CHAT_A)))!,
      "a",
      "bottom",
      leaf("b", chat(CHAT_B)),
    )!;

  test("a pane moves to another pane's edge, and swaps at its centre", () => {
    expect(shape(movePane(nested(), "b", PAGE_PANE_ID, "left"))).toBe("row(b,P,a)");
    expect(shape(movePane(nested(), "b", PAGE_PANE_ID, "top"))).toBe("row(col(b,P),a)");
    expect(shape(movePane(nested(), "b", PAGE_PANE_ID, "center"))).toBe("row(b,col(a,P))");
    // The page's pane moves like any other.
    expect(shape(movePane(nested(), PAGE_PANE_ID, "b", "bottom"))).toBe("col(a,b,P)");
    // Onto itself, nothing moves.
    const same = nested();
    expect(movePane(same, "a", "a", "left")).toBe(same);
  });

  test("a pane's item is replaced in place; the page's never is", () => {
    const two = splitPane(SINGLE_PAGE, PAGE_PANE_ID, "right", leaf("a", chat(CHAT_A)))!;
    expect(leaves(replaceItem(two, "a", chat(CHAT_B)))[1]!.item).toEqual(chat(CHAT_B));
    expect(replaceItem(two, PAGE_PANE_ID, chat(CHAT_B))).toBe(two);
  });

  test("opening on the page what a pane shows puts the page in its place", () => {
    const two = splitPane(SINGLE_PAGE, PAGE_PANE_ID, "right", leaf("a", chat(CHAT_A)))!;
    // The page showed chat B; chat A, beside it, opens on the page.
    const followed = followRoute(two, chat(CHAT_A), chat(CHAT_B));
    expect(shape(followed)).toBe("row(a,P)");
    expect(leaves(followed)[0]!.item).toEqual(chat(CHAT_B));
    // With nothing shown before (a settings page), its place closes.
    expect(followRoute(two, chat(CHAT_A), null)).toEqual(SINGLE_PAGE);
    // Something no pane shows changes nothing.
    expect(followRoute(two, chat(CHAT_C), chat(CHAT_B))).toBe(two);
  });
});

describe("sizes", () => {
  test("rects place each pane and divider, keeping each pane's minimum", () => {
    const nested = splitPane(
      splitPane(SINGLE_PAGE, PAGE_PANE_ID, "right", leaf("a", chat(CHAT_A)))!,
      "a",
      "bottom",
      leaf("b", chat(CHAT_B)),
    )!;
    const { panes, dividers } = layoutRects(nested, 1200, 800);
    expect(panes).toEqual([
      { id: PAGE_PANE_ID, x: 0, y: 0, width: 600, height: 800 },
      { id: "a", x: 600, y: 0, width: 600, height: 400 },
      { id: "b", x: 600, y: 400, width: 600, height: 400 },
    ]);
    expect(dividers.map(({ direction, x, y, length }) => ({ direction, x, y, length }))).toEqual([
      { direction: "row", x: 600, y: 0, length: 800 },
      { direction: "column", x: 600, y: 400, length: 600 },
    ]);
    // A pane squeezed below its minimum by a narrow window takes it back.
    const squeezed = resizeSplit(nested, (nested as PaneSplit).id, [0.9, 0.1]);
    expect(layoutRects(squeezed, 1000, 800).panes[1]!.width).toBe(PANE_MIN_WIDTH);
    expect(fitShares([0.5, 0.5], [100, 100], 150)).toEqual([75, 75]);
  });

  test("dragging a divider moves only its two neighbours, never past their minimum", () => {
    const three: PaneSplit = {
      type: "split",
      id: "s",
      direction: "row",
      children: [SINGLE_PAGE, leaf("a", chat(CHAT_A)), leaf("b", chat(CHAT_B))],
      sizes: [1 / 3, 1 / 3, 1 / 3],
    };
    const moved = dragDivider(three, 0, 500, 1500);
    expect(moved.map((size) => Math.round(size * 1500))).toEqual([500, 500, 500]);
    const wider = dragDivider(three, 0, 600, 1500);
    expect(wider.map((size) => Math.round(size * 1500))).toEqual([600, 400, 500]);
    // Past the next pane's minimum it stops there.
    const far = dragDivider(three, 0, 990, 1500);
    expect(far.map((size) => Math.round(size * 1500))).toEqual([
      1000 - PANE_MIN_WIDTH,
      PANE_MIN_WIDTH,
      500,
    ]);
  });

  test("an arrangement fits only where every pane has its minimum", () => {
    const nested = splitPane(
      splitPane(SINGLE_PAGE, PAGE_PANE_ID, "right", leaf("a", chat(CHAT_A)))!,
      "a",
      "bottom",
      leaf("b", chat(CHAT_B)),
    )!;
    expect(minimumSize(nested)).toEqual({ width: 2 * PANE_MIN_WIDTH, height: 2 * PANE_MIN_HEIGHT });
    expect(fits(nested, 2 * PANE_MIN_WIDTH, 2 * PANE_MIN_HEIGHT)).toBe(true);
    expect(fits(nested, 2 * PANE_MIN_WIDTH - 1, 900)).toBe(false);
  });

  test("a layout too big for the window shows what fits: its last panes close first", () => {
    const three = splitPane(
      splitPane(SINGLE_PAGE, PAGE_PANE_ID, "right", leaf("a", chat(CHAT_A)))!,
      "a",
      "right",
      leaf("b", chat(CHAT_B)),
    )!;
    expect(fitToRoom(three, 3 * PANE_MIN_WIDTH, 800)).toBe(three);
    expect(shape(fitToRoom(three, 2 * PANE_MIN_WIDTH, 800))).toBe("row(P,a)");
    expect(shape(fitToRoom(three, PANE_MIN_WIDTH, 800))).toBe("P");
    // Closed panes give their room to their neighbours, whatever the page's place.
    const pageLast = splitPane(
      splitPane(SINGLE_PAGE, PAGE_PANE_ID, "left", leaf("a", chat(CHAT_A)))!,
      "a",
      "top",
      leaf("b", chat(CHAT_B)),
    )!;
    expect(shape(fitToRoom(pageLast, 2 * PANE_MIN_WIDTH, PANE_MIN_HEIGHT))).toBe("row(b,P)");
  });

  test("another pane can be added only below the cap and where it fits", () => {
    const room = { width: 10_000, height: 10_000 };
    let layout: LayoutNode = SINGLE_PAGE;
    for (let index = 1; index < MAX_PANES; index += 1) {
      layout = splitPane(layout, PAGE_PANE_ID, "right", leaf(`p${index}`, chat(CHAT_A)))!;
    }
    expect(leaves(layout)).toHaveLength(MAX_PANES);
    expect(canAddPane(layout, room)).toBe(true);
    const seventh = splitPane(layout, PAGE_PANE_ID, "bottom", leaf("p7", chat(CHAT_B)));
    expect(canAddPane(seventh, room)).toBe(false);
    const second = splitPane(SINGLE_PAGE, PAGE_PANE_ID, "right", leaf("a", chat(CHAT_A)));
    expect(canAddPane(second, { width: 2 * PANE_MIN_WIDTH - 1, height: 800 })).toBe(false);
    expect(canAddPane(second, null)).toBe(false);
    expect(canAddPane(null, room)).toBe(false);
  });

  test("the page holds the panes in one order however they're arranged, so none reloads", () => {
    const app = leaf("b", { kind: "app", appId: APP });
    const layout = splitPane(
      splitPane(SINGLE_PAGE, PAGE_PANE_ID, "right", leaf("a", chat(CHAT_A)))!,
      "a",
      "bottom",
      app,
    )!;
    const order = (node: LayoutNode) => panesInPageOrder(node).map((each) => each.id);
    expect(order(layout)).toEqual(["a", "b", PAGE_PANE_ID]);
    expect(order(swapPanes(layout, "a", "b"))).toEqual(order(layout));
    expect(order(movePane(layout, "b", PAGE_PANE_ID, "left"))).toEqual(order(layout));
  });

  test("shares set in a smaller window carry back to the whole arrangement, its hidden panes kept", () => {
    const three = splitPane(
      splitPane(SINGLE_PAGE, PAGE_PANE_ID, "right", leaf("a", chat(CHAT_A)))!,
      "a",
      "right",
      leaf("b", chat(CHAT_B)),
    )!;
    const saved = resizeSplit(three, three.id, [1, 1, 1]);
    const shown = fitToRoom(saved, 2 * PANE_MIN_WIDTH, 800);
    expect(shape(shown)).toBe("row(P,a)");
    const resized = resizeSplit(shown, shown.id, [0.3, 0.7]);
    const carried = carrySizes(saved, resized);
    expect(shape(carried)).toBe("row(P,a,b)");
    // b keeps its third, which fitting gives a again: the window shows what was set.
    expect(sizesOf(carried)).toEqual([0.3, 0.37, 0.33]);
    expect(sizesOf(fitToRoom(carried, 2 * PANE_MIN_WIDTH, 800))).toEqual([0.3, 0.7]);
    // A split fitting collapsed to one of its panes still takes its share.
    const nested = splitPane(
      splitPane(SINGLE_PAGE, PAGE_PANE_ID, "right", leaf("a", chat(CHAT_A)))!,
      "a",
      "bottom",
      leaf("b", chat(CHAT_B)),
    )!;
    const low = fitToRoom(nested, 1000, PANE_MIN_HEIGHT);
    expect(shape(low)).toBe("row(P,a)");
    const outer = carrySizes(nested, resizeSplit(low, low.id, [0.3, 0.7]));
    expect(shape(outer)).toBe("row(P,col(a,b))");
    expect(sizesOf(outer)).toEqual([0.3, 0.7]);
    // A group fitting merges into its parent (page above, Y over Z beside X;
    // X hidden): a resize that changes nothing changes nothing, and a
    // resize shows as set, however often.
    const grouped = splitPane(
      splitPane(
        splitPane(SINGLE_PAGE, PAGE_PANE_ID, "bottom", leaf("y", chat(CHAT_A)))!,
        "y",
        "right",
        leaf("x", chat(CHAT_B)),
      )!,
      "y",
      "bottom",
      leaf("z", chat(CHAT_C)),
    )!;
    expect(shape(grouped)).toBe("col(P,row(col(y,z),x))");
    const narrow = fitToRoom(grouped, 500, 1000);
    expect(shape(narrow)).toBe("col(P,y,z)");
    const same = carrySizes(grouped, narrow);
    expect(same).toEqual(grouped);
    let current = grouped;
    for (let step = 0; step < 5; step += 1) {
      const view = fitToRoom(current, 500, 1000);
      current = carrySizes(current, resizeSplit(view, view.id, [0.4, 0.3, 0.3]));
      expect(sizesOf(fitToRoom(current, 500, 1000))).toEqual([0.4, 0.3, 0.3]);
    }
    expect(shape(current)).toBe("col(P,row(col(y,z),x))");
    // Shrinking a pane below the hidden share it took shrinks that share too.
    const wide: LayoutNode = {
      type: "split",
      id: "w",
      direction: "row",
      children: [leaf("s", chat(CHAT_A)), leaf("h", chat(CHAT_B)), SINGLE_PAGE],
      sizes: [0.1, 0.6, 0.3],
    };
    const small = fitToRoom(wide, 900, 800);
    expect(shape(small)).toBe("row(s,P)");
    expect(sizesOf(small)).toEqual([0.7, 0.3]);
    for (const asked of [
      [0.5, 0.5],
      [0.4, 0.6],
      [0.3, 0.7],
    ]) {
      const back = carrySizes(wide, resizeSplit(small, small.id, asked));
      expect(shape(back)).toBe("row(s,h,P)");
      expect(sizesOf(fitToRoom(back, 900, 800))).toEqual(asked);
    }
  });

  test("any arrangement resized in any smaller window shows as set, its hidden panes kept", () => {
    // A small fixed generator, so a failure is the same on every run.
    let seed = 7;
    const random = () => {
      seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
      return seed / 2_147_483_648;
    };
    const zones: Edge[] = ["left", "right", "top", "bottom"];
    let checked = 0;
    for (let round = 0; round < 400; round += 1) {
      let layout: LayoutNode = SINGLE_PAGE;
      const count = 2 + Math.floor(random() * 6);
      for (let index = 1; index < count; index += 1) {
        const all = leaves(layout);
        const target = all[Math.floor(random() * all.length)]!.id;
        const zone = zones[Math.floor(random() * zones.length)]!;
        layout = splitPane(layout, target, zone, leaf(`p${index}`, chat(CHAT_A))) ?? layout;
      }
      const width = 400 + Math.floor(random() * 1600);
      const height = 300 + Math.floor(random() * 900);
      const shown = fitToRoom(layout, width, height);
      if (shown.type !== "split") continue;
      const splits: PaneSplit[] = [];
      const collect = (node: LayoutNode) => {
        if (node.type !== "split") return;
        splits.push(node);
        node.children.forEach(collect);
      };
      collect(shown);
      const split = splits[Math.floor(random() * splits.length)]!;
      const asked = split.children.map(() => 0.1 + random());
      const resized = resizeSplit(shown, split.id, asked);
      const back = carrySizes(layout, resized);
      expect(leaves(back).map((each) => each.id)).toEqual(leaves(layout).map((each) => each.id));
      const again = layoutRects(fitToRoom(back, width, height), width, height).panes;
      const expected = layoutRects(resized, width, height).panes;
      expect(again.map((pane) => pane.id)).toEqual(expected.map((pane) => pane.id));
      again.forEach((pane, index) => {
        const want = expected[index]!;
        expect(Math.abs(pane.x - want.x) + Math.abs(pane.width - want.width)).toBeLessThan(0.5);
        expect(Math.abs(pane.y - want.y) + Math.abs(pane.height - want.height)).toBeLessThan(0.5);
      });
      checked += 1;
    }
    expect(checked).toBeGreaterThan(100);
  });

  test("a pane hidden after its group merged into the outer split still gives its share inside the group", () => {
    // A column of p0, p4 and a row holding (p3 over the page) beside p5 and p6.
    const saved: LayoutNode = {
      type: "split",
      id: "outer",
      direction: "column",
      children: [
        leaf("p0", chat(CHAT_A)),
        leaf("p4", chat(CHAT_B)),
        {
          type: "split",
          id: "row",
          direction: "row",
          children: [
            {
              type: "split",
              id: "inner",
              direction: "column",
              children: [leaf("p3", chat(CHAT_C)), SINGLE_PAGE],
              sizes: [0.5, 0.5],
            },
            leaf("p5", { kind: "app", appId: APP }),
            leaf("p6", chat(CHAT_A)),
          ],
          sizes: [0.4, 0.3, 0.3],
        },
      ],
      sizes: [0.2, 0.3, 0.5],
    };
    const shown = fitToRoom(saved, 500, 700);
    expect(shape(shown)).toBe("col(p0,p4,P)");
    expect(sizesOf(shown)).toEqual([0.2, 0.3, 0.5]);
    const asked = [0.15, 0.35, 0.5];
    const back = carrySizes(saved, resizeSplit(shown, shown.id, asked));
    expect(shape(back)).toBe(shape(saved));
    expect(sizesOf(fitToRoom(back, 500, 700))).toEqual(asked);
  });

  test("a placement in a smaller window shows exactly as on screen, keeping hidden panes where it can", () => {
    const room = { width: 1231, height: 600 };
    const saved: LayoutNode = {
      type: "split",
      id: "r",
      direction: "row",
      children: [
        SINGLE_PAGE,
        leaf("p2", chat(CHAT_A)),
        leaf("p1", chat(CHAT_B)),
        leaf("p0", chat(CHAT_C)),
      ],
      sizes: [0.22, 0.25, 0.43, 0.1],
    };
    const move = (tree: LayoutNode) => movePane(tree, PAGE_PANE_ID, "p1", "left");
    const placed = placeInWhole(saved, room, move);
    const onScreen = move(fitToRoom(saved, room.width, room.height));
    expect(shape(placed)).toBe("row(p2,P,p1,p0)");
    const px = (tree: LayoutNode) =>
      layoutRects(tree, room.width, room.height).panes.map(
        (pane) => `${pane.id}:${Math.round(pane.x)}+${Math.round(pane.width)}`,
      );
    expect(px(fitToRoom(placed, room.width, room.height))).toEqual(px(onScreen));

    let seed = 11;
    const random = () => {
      seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
      return seed / 2_147_483_648;
    };
    const edges: Edge[] = ["left", "right", "top", "bottom"];
    const zones: DropZone[] = [...edges, "center"];
    let keptHidden = 0;
    for (let round = 0; round < 600; round += 1) {
      let layout: LayoutNode = SINGLE_PAGE;
      const count = 3 + Math.floor(random() * 4);
      for (let index = 1; index < count; index += 1) {
        const all = leaves(layout);
        const target = all[Math.floor(random() * all.length)]!.id;
        layout =
          splitPane(
            layout,
            target,
            edges[Math.floor(random() * 4)]!,
            leaf(`p${index}`, chat(CHAT_A)),
          ) ?? layout;
      }
      layout = resizeSplit(
        layout,
        layout.id,
        layout.type === "split" ? layout.sizes.map(() => 0.2 + random()) : [],
      );
      const size = {
        width: 400 + Math.floor(random() * 1600),
        height: 300 + Math.floor(random() * 900),
      };
      const shown = fitToRoom(layout, size.width, size.height);
      const visible = leaves(shown);
      if (visible.length < 2) continue;
      const a = visible[Math.floor(random() * visible.length)]!.id;
      const b = visible[Math.floor(random() * visible.length)]!.id;
      const kind = Math.floor(random() * 3);
      const zone = zones[Math.floor(random() * 5)]!;
      const edge = edges[Math.floor(random() * 4)]!;
      const edit =
        kind === 0
          ? (tree: LayoutNode) => movePane(tree, a, b, zone)
          : kind === 1
            ? (tree: LayoutNode) => splitPane(tree, b, edge, leaf("new", chat(CHAT_B)))
            : (tree: LayoutNode) => replaceItem(tree, b, chat(CHAT_C));
      const expected = edit(shown);
      if (!expected || !fits(expected, size.width, size.height)) continue;
      const result = placeInWhole(layout, size, edit);
      const fitted = fitToRoom(result, size.width, size.height);
      const want = layoutRects(expected, size.width, size.height).panes;
      const got = layoutRects(fitted, size.width, size.height).panes;
      expect(got.map((pane) => pane.id).sort()).toEqual(want.map((pane) => pane.id).sort());
      for (const pane of want) {
        const other = got.find((each) => each.id === pane.id)!;
        expect(Math.abs(other.x - pane.x) + Math.abs(other.width - pane.width)).toBeLessThanOrEqual(
          2,
        );
        expect(
          Math.abs(other.y - pane.y) + Math.abs(other.height - pane.height),
        ).toBeLessThanOrEqual(2);
      }
      if (leaves(result).length > leaves(fitted).length) keptHidden += 1;
    }
    expect(keptHidden).toBeGreaterThan(20);
  });
});

describe("drop zones", () => {
  test("near an edge is that edge, and the middle is the centre", () => {
    const rect = { width: 1000, height: 600 };
    expect(zoneAt(rect, 50, 300)).toBe("left");
    expect(zoneAt(rect, 950, 300)).toBe("right");
    expect(zoneAt(rect, 500, 30)).toBe("top");
    expect(zoneAt(rect, 500, 580)).toBe("bottom");
    expect(zoneAt(rect, 500, 300)).toBe("center");
    expect(zoneRect({ x: 10, y: 0, width: 1000, height: 600 }, "right")).toEqual({
      x: 510,
      y: 0,
      width: 500,
      height: 600,
    });
    expect(zoneRect({ x: 0, y: 0, width: 1000, height: 600 }, "top").height).toBe(300);
  });
});

describe("remembering", () => {
  test("a stored arrangement reads back, checked", () => {
    const nested = splitPane(
      splitPane(SINGLE_PAGE, PAGE_PANE_ID, "right", leaf("a", chat(CHAT_A)))!,
      "a",
      "bottom",
      leaf("b", { kind: "app", appId: APP }),
    )!;
    expect(parseLayout(JSON.parse(JSON.stringify(nested)))).toEqual(nested);
    const stored = parseStoredWorkbench(
      JSON.parse(JSON.stringify({ v: 2, byWorkspace: { [W]: nested, "not-an-id": nested } })),
    );
    expect(Object.keys(stored.byWorkspace)).toEqual([W]);
    // An app pane keeps the page it opened at; a bad one reads as the root.
    const atPage = splitPane(SINGLE_PAGE, PAGE_PANE_ID, "right", {
      type: "pane",
      id: "c",
      item: { kind: "app", appId: APP, href: "/reports?tab=monthly" },
    })!;
    expect(parseLayout(JSON.parse(JSON.stringify(atPage)))).toEqual(atPage);
    const badPage = JSON.parse(
      JSON.stringify(atPage).replace("/reports?tab=monthly", "https://evil.example/"),
    );
    expect(leaves(parseLayout(badPage))[1]!.item).toEqual({ kind: "app", appId: APP });
  });

  test("anything unreadable is the page alone; bad panes drop out", () => {
    expect(parseLayout(null)).toEqual(SINGLE_PAGE);
    expect(parseLayout({ type: "pane", id: "a", item: chat(CHAT_A) })).toEqual(SINGLE_PAGE);
    // The page twice.
    expect(
      parseLayout({
        type: "split",
        id: "s",
        direction: "row",
        children: [SINGLE_PAGE, { ...SINGLE_PAGE }],
        sizes: [1, 1],
      }),
    ).toEqual(SINGLE_PAGE);
    // A pane whose chat isn't id-shaped, or shown twice, drops out.
    const read = parseLayout({
      type: "split",
      id: "s",
      direction: "row",
      children: [
        SINGLE_PAGE,
        { type: "pane", id: "a", item: { kind: "chat", sessionId: "../../admin" } },
        { type: "pane", id: "b", item: chat(CHAT_B) },
        { type: "pane", id: "c", item: chat(CHAT_B) },
      ],
      sizes: [2, 1, 1, 1],
    });
    expect(shape(read)).toBe("row(P,b)");
    expect(sizesOf(read)).toEqual([0.67, 0.33]);
  });

  test("the first version's chat beside the page reads as a row", () => {
    const stored = parseStoredWorkbench({
      side: { workspaceId: W, sessionId: CHAT_A },
      swapped: true,
      width: 520,
    });
    const tree = stored.byWorkspace[W]!;
    expect(shape(tree).replace(/p[a-z0-9]+/, "a")).toBe("row(a,P)");
    expect(leaves(tree)[0]!.item).toEqual(chat(CHAT_A));
    expect(parseStoredWorkbench({ side: null, swapped: false }).byWorkspace).toEqual({});
  });
});

describe("replacing and keyboard moves", () => {
  const WIDE = { width: 1600, height: 900 };

  test("replacing a pane in a smaller window keeps an unrelated hidden pane", () => {
    const saved: LayoutNode = {
      type: "split",
      id: "r",
      direction: "row",
      children: [
        leaf("pb", chat(CHAT_B)),
        leaf("pa", chat(CHAT_A)),
        {
          type: "split",
          id: "c",
          direction: "column",
          children: [leaf("pc", chat(CHAT_C)), SINGLE_PAGE],
          sizes: [0.5, 0.5],
        },
      ],
      sizes: [0.3, 0.3, 0.4],
    };
    const room = { width: 700, height: 500 };
    expect(shape(fitToRoom(saved, room.width, room.height))).toBe("row(pb,P)");
    const item = chat(CHAT_A);
    const placed = placeInWhole(
      saved,
      room,
      (tree) => replaceItem(withoutItem(tree, item), "pb", item),
      { replaces: "pb" },
    );
    expect(shape(placed)).toBe("row(pb,col(pc,P))");
    expect(findLeaf(placed, "pb")?.item).toEqual(item);
    expect(
      leaves(placed).filter((each) => each.item?.kind === "chat" && each.item.sessionId === CHAT_A),
    ).toHaveLength(1);
    // Without `replaces`, the stricter match falls back to what was on screen.
    const strict = placeInWhole(saved, room, (tree) =>
      replaceItem(withoutItem(tree, item), "pb", item),
    );
    expect(shape(strict)).toBe("row(pb,P)");
  });

  test("the pane beside the focused one, on each side", () => {
    const tree: LayoutNode = {
      type: "split",
      id: "r",
      direction: "row",
      children: [
        leaf("x", chat(CHAT_A)),
        {
          type: "split",
          id: "c",
          direction: "column",
          children: [leaf("y", chat(CHAT_B)), SINGLE_PAGE],
          sizes: [0.5, 0.5],
        },
      ],
      sizes: [0.5, 0.5],
    };
    expect(paneBeside(tree, PAGE_PANE_ID, "left", WIDE)).toBe("x");
    expect(paneBeside(tree, PAGE_PANE_ID, "top", WIDE)).toBe("y");
    expect(paneBeside(tree, PAGE_PANE_ID, "right", WIDE)).toBeNull();
    expect(paneBeside(tree, PAGE_PANE_ID, "bottom", WIDE)).toBeNull();
    expect(paneBeside(tree, "x", "right", WIDE)).not.toBeNull();
    expect(paneBeside(tree, "x", "left", WIDE)).toBeNull();
    expect(paneBeside(SINGLE_PAGE, PAGE_PANE_ID, "left", WIDE)).toBeNull();
    // Moving the page up past y swaps them in their column; left past x leaves it.
    expect(shape(movePane(tree, PAGE_PANE_ID, "y", "top"))).toBe("row(x,col(P,y))");
    expect(shape(movePane(tree, PAGE_PANE_ID, "x", "left"))).toBe("row(P,x,y)");
  });

  test("the pane beside is the one on screen, minimum sizes included", () => {
    // Two columns of two; the right one's 5% / 95% shares show as 220 / 220.
    const tree: LayoutNode = {
      type: "split",
      id: "r",
      direction: "row",
      children: [
        {
          type: "split",
          id: "a",
          direction: "column",
          children: [SINGLE_PAGE, leaf("b", chat(CHAT_A))],
          sizes: [0.5, 0.5],
        },
        {
          type: "split",
          id: "c",
          direction: "column",
          children: [leaf("d", chat(CHAT_B)), leaf("e", chat(CHAT_C))],
          sizes: [0.05, 0.95],
        },
      ],
      sizes: [0.5, 0.5],
    };
    const room = { width: 1100, height: 440 };
    expect(paneBeside(tree, PAGE_PANE_ID, "right", room)).toBe("d");
    expect(paneBeside(tree, "b", "right", room)).toBe("e");
    expect(paneBeside(tree, "d", "left", room)).toBe(PAGE_PANE_ID);
  });

  test("⌘K offers a move only where it changes the arrangement and still fits", () => {
    const tree: LayoutNode = {
      type: "split",
      id: "r",
      direction: "row",
      children: [
        SINGLE_PAGE,
        {
          type: "split",
          id: "c",
          direction: "column",
          children: [
            {
              type: "split",
              id: "t",
              direction: "row",
              children: [leaf("p3", chat(CHAT_A)), leaf("p2", chat(CHAT_B))],
              sizes: [0.5, 0.5],
            },
            leaf("p1", chat(CHAT_C)),
          ],
          sizes: [0.5, 0.5],
        },
      ],
      sizes: [0.34, 0.66],
    };
    // Down makes three rows, 660 px tall: not in 649, but in 700.
    expect(paneMoveSides(tree, "p3", { width: 1455, height: 649 })).toEqual(["left", "right"]);
    expect(paneMoveSides(tree, "p3", { width: 1455, height: 700 })).toEqual([
      "left",
      "right",
      "bottom",
    ]);
    expect(paneMoveSides(tree, "p3", null)).toEqual([]);
    expect(paneMoveSides(SINGLE_PAGE, PAGE_PANE_ID, { width: 1455, height: 700 })).toEqual([]);
  });
});
