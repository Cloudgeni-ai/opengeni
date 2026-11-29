import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { SITE_CHARTS_JS } from "./site-charts";

type Draw = (el: unknown, options: unknown) => unknown;
type Format = (v: unknown, o?: unknown) => unknown;
type Og = {
  fmt: { date: Format; delta: Format };
  kpis: Draw;
  bars: Draw;
  line: Draw;
  scatter: Draw;
  table: Draw;
};

const WIDTH = 600;
let win: Window;
let og: Og;
const saved: Record<string, unknown> = {};
const scope = globalThis as unknown as Record<string, unknown>;

beforeAll(() => {
  win = new Window({ url: "https://app.example/" });
  const proto = win.HTMLElement.prototype as unknown as object;
  Object.defineProperty(proto, "clientWidth", { configurable: true, get: () => WIDTH });
  (win.HTMLCanvasElement.prototype as unknown as { getContext: () => unknown }).getContext =
    () => ({
      font: "",
      measureText: (t: string) => ({ width: t.length * 7 }),
    });
  for (const key of ["window", "document", "Node", "getComputedStyle", "requestAnimationFrame"]) {
    saved[key] = scope[key];
  }
  scope.window = win;
  scope.document = win.document;
  scope.Node = win.Node;
  scope.getComputedStyle = win.getComputedStyle.bind(win);
  scope.requestAnimationFrame = (f: () => void) => setTimeout(f, 0);
  new Function(SITE_CHARTS_JS)();
  og = (win as unknown as { og: Og }).og;
});

afterAll(() => {
  for (const [key, value] of Object.entries(saved)) scope[key] = value;
  void win.happyDOM.close();
});

function mount(): HTMLElement {
  const el = win.document.createElement("div");
  win.document.body.appendChild(el);
  return el as unknown as HTMLElement;
}

describe("chart helpers in a DOM", () => {
  test("table: a string highlight marks the row whose first column matches", () => {
    const el = mount();
    og.table(el, {
      rows: [
        { name: "a", v: null },
        { name: "b", v: 2 },
      ],
      columns: [{ key: "name" }, { key: "v" }],
      highlight: "b",
    });
    const rows = el.querySelectorAll("tbody tr");
    expect(rows[1]!.className).toBe("og-highlight");
    expect(rows[0]!.className).toBe("");
    // A null first value still right-aligns a numeric column.
    expect(el.querySelectorAll("thead th")[1]!.className).toContain("og-num");
  });

  test("table: sorting keeps keyboard focus on the sort button", () => {
    const el = mount();
    og.table(el, { rows: [{ v: 1 }, { v: 3 }, { v: 2 }], columns: [{ key: "v" }] });
    (el.querySelector(".og-sort") as HTMLButtonElement).click();
    expect(win.document.activeElement).toBe(el.querySelector("th[aria-sort] .og-sort") as never);
    expect([...el.querySelectorAll("tbody th")].map((c) => c.textContent)).toEqual(["3", "2", "1"]);
  });

  test("bars: missing values sort last and labels are not read twice", () => {
    const el = mount();
    og.bars(el, {
      data: [
        { label: "a", v: -2 },
        { label: "b", v: null },
        { label: "c", v: 5 },
      ],
      value: "v",
    });
    const labels = [...el.querySelectorAll(".og-bars-label")];
    expect(labels.map((l) => l.textContent)).toEqual(["c", "a", "b"]);
    expect(labels.every((l) => l.getAttribute("aria-hidden") === "true")).toBe(true);
  });

  test("line: unsorted x stays inside the frame and a lone point gets a dot", () => {
    const el = mount();
    og.line(el, {
      data: [
        { x: 3, y: 1 },
        { x: 1, y: null },
        { x: 2, y: 4 },
        { x: 4, y: null },
        { x: 5, y: 2 },
      ],
      x: "x",
      y: "y",
      refs: [{ label: "no value" }],
    });
    const d = el.querySelector(".og-line")!.getAttribute("d")!;
    const xs = [...d.matchAll(/[ML]([\d.]+),/g)].map((m) => Number(m[1]));
    expect(xs.length).toBe(3);
    expect(Math.max(...xs)).toBeLessThanOrEqual(WIDTH);
    expect(xs).toEqual([...xs].sort((a, b) => a - b));
    expect(el.querySelectorAll("circle.og-dot")).toHaveLength(1);
    expect(el.innerHTML).not.toContain("NaN");
  });

  test("scatter: highlighting one point by label keeps the groups in colour", () => {
    const el = mount();
    og.scatter(el, {
      data: [
        { name: "ours", who: "A", x: 1, y: 2 },
        { name: "theirs", who: "B", x: 2, y: 1 },
      ],
      x: "x",
      y: "y",
      label: "name",
      group: "who",
      highlight: "ours",
    });
    const fills = [...el.querySelectorAll("circle.og-dot")].map((c) => c.getAttribute("style"));
    expect(fills.some((f) => f!.includes("--og-series-muted"))).toBe(false);
    expect(el.querySelector("svg")!.getAttribute("role")).toBe("group");
    expect(el.querySelectorAll("circle.og-dot-hl")).toHaveLength(1);
  });

  test("empty data shows the empty state", () => {
    const el = mount();
    og.line(el, { data: [], x: "x", y: "y", empty: "Nothing yet" });
    expect(el.querySelector(".og-empty")!.textContent).toBe("Nothing yet");
  });

  test("kpis: big money reads compact with the exact figure on hover, and a trend draws a sparkline", () => {
    const el = mount();
    og.kpis(el, [
      { label: "Won", value: 494525, format: "money", trend: [1, 3, null, 2, 5] },
      { label: "Weighted", value: 69303, format: "money", trend: "up" },
      { label: "Per deal", value: 6303, format: "money", trend: [4] },
      { label: "Exact", value: 69303, format: { type: "money", compact: false } },
    ]);
    const values = [...el.querySelectorAll(".og-kpi-value")];
    expect(values.map((v) => v.textContent)).toEqual(["$494.5K", "$69.3K", "$6,303", "$69,303"]);
    expect(values.map((v) => v.getAttribute("title"))).toEqual(["$494,525", "$69,303", null, null]);
    const sparks = el.querySelectorAll("svg.og-kpi-spark");
    expect(sparks).toHaveLength(1);
    expect(sparks[0]!.getAttribute("aria-hidden")).toBe("true");
    expect(sparks[0]!.querySelector("path")!.getAttribute("d")!.match(/M/g)).toHaveLength(2);
    // The other cards keep the sparkline's space, so their changes line up.
    expect(el.querySelectorAll(".og-kpi-spark-none")).toHaveLength(3);
    const plain = mount();
    og.kpis(plain, [{ label: "No trend", value: 1 }]);
    expect(plain.querySelectorAll(".og-kpi-spark")).toHaveLength(0);
  });

  test("line: points that share a label with the one before are labelled once", () => {
    const labels = (data: unknown[], x: string) => {
      const el = mount();
      og.line(el, { data, x, y: "v" });
      return [...el.querySelectorAll("svg > text")]
        .map((t) => t.textContent!)
        .filter((t) => /[A-Za-z]/.test(t));
    };
    const hourly = labels(
      Array.from({ length: 72 }, (_, i) => ({
        t: new Date(Date.UTC(2026, 10, 22, i)).toISOString(),
        v: i % 5,
      })),
      "t",
    );
    expect(hourly.length).toBeGreaterThan(1);
    expect(new Set(hourly).size).toBe(hourly.length);
    // A label that comes back later (the next year's quarters) is kept.
    const quarters = labels(
      ["Q1", "Q2", "Q3", "Q4", "Q1", "Q2", "Q3", "Q4"].map((q, i) => ({ q, v: i })),
      "q",
    );
    expect(quarters.filter((q) => q === "Q1")).toHaveLength(2);
  });

  test("table: a long table opens at 15 rows unless limit says otherwise", () => {
    const rows = Array.from({ length: 40 }, (_, i) => ({ name: `r${i}`, v: i }));
    const columns = [{ key: "name" }, { key: "v" }];
    const long = mount();
    og.table(long, { rows, columns });
    expect(long.querySelectorAll("tbody tr")).toHaveLength(15);
    expect(long.querySelector(".og-more")!.textContent).toBe("Show all 40");
    const all = mount();
    og.table(all, { rows, columns, limit: false });
    expect(all.querySelectorAll("tbody tr")).toHaveLength(40);
    const few = mount();
    og.table(few, { rows: rows.slice(0, 25), columns });
    expect(few.querySelectorAll("tbody tr")).toHaveLength(25);
  });

  test("formats: date-only strings are local dates and rounded-to-zero deltas are flat", () => {
    const tz = process.env.TZ;
    process.env.TZ = "America/New_York";
    const day = og.fmt.date("2026-01-15") as string;
    if (tz === undefined) delete process.env.TZ;
    else process.env.TZ = tz;
    expect(day).toContain("15");
    expect(og.fmt.delta(0.04)).toEqual({ text: "0%", tone: "flat" });
  });
});
