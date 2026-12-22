/* ----------------------------------------------------------------------------
   Opening a finished turn: the fold's time fits its height, only the part in
   view travels, and steps that arrive after it opened grow it in one glide.
   Sizes, ResizeObserver and element animations are stand-ins.
   -------------------------------------------------------------------------- */
import { afterEach, beforeEach, expect, test } from "bun:test";
import { actRun, registerDom, renderComponent } from "./render-hook";
import { foldDuration } from "../src/timeline/fold-motion";
import { TurnSummary, type TurnSummaryProps } from "../src/timeline/turn-summary";
import { MOTION_INSPECT_SCALE } from "../src/lib/motion-inspect";

registerDom();

let bodyHeight = 0;
let resize: (() => void)[] = [];
let glides: { from: string; to: string; duration: number }[] = [];
let reduced = false;
let restore: () => void = () => {};

beforeEach(() => {
  bodyHeight = 34;
  resize = [];
  glides = [];
  reduced = false;
  const proto = window.HTMLElement.prototype;
  const saved = {
    rect: proto.getBoundingClientRect,
    animate: proto.animate,
    getAnimations: proto.getAnimations,
    observer: globalThis.ResizeObserver,
    matchMedia: window.matchMedia,
  };
  proto.getBoundingClientRect = function () {
    return { top: 100, left: 0, width: 300, height: bodyHeight } as DOMRect;
  };
  proto.getAnimations = () => [];
  proto.animate = function (frames: Keyframe[], options: KeyframeAnimationOptions) {
    glides.push({
      from: String(frames[0]!.height),
      to: String(frames[1]!.height),
      duration: Number(options.duration),
    });
    return { cancel() {} } as Animation;
  } as typeof proto.animate;
  globalThis.ResizeObserver = class {
    constructor(private readonly callback: () => void) {}
    observe(target: Element) {
      if (target.parentElement?.hasAttribute("data-og-fold-content")) resize.push(this.callback);
    }
    unobserve() {}
    disconnect() {
      resize = resize.filter((callback) => callback !== this.callback);
    }
  } as unknown as typeof ResizeObserver;
  window.matchMedia = ((query: string) => ({
    get matches() {
      return reduced && query.includes("reduced-motion");
    },
    addEventListener() {},
    removeEventListener() {},
  })) as unknown as typeof window.matchMedia;
  restore = () => {
    proto.getBoundingClientRect = saved.rect;
    proto.animate = saved.animate;
    proto.getAnimations = saved.getAnimations;
    globalThis.ResizeObserver = saved.observer;
    window.matchMedia = saved.matchMedia;
  };
});
afterEach(() => restore());

async function openTurn(props: Partial<TurnSummaryProps> = { outcome: "complete" }) {
  const view = await renderComponent(
    <TurnSummary items={[]} {...props}>
      <div>the steps</div>
    </TurnSummary>,
  );
  const trigger = view.container.querySelector<HTMLElement>("button")!;
  const toggle = () => actRun(() => trigger.click());
  if (trigger.getAttribute("data-state") !== "open") await toggle();
  const panel = view.container.querySelector<HTMLElement>("[data-og-fold-content]")!;
  const grow = (height: number) =>
    actRun(() => {
      bodyHeight = height;
      for (const callback of resize) callback();
    });
  return { view, panel, toggle, grow };
}

test("a taller fold takes longer, up to a limit; a row or two keeps the usual time", () => {
  expect(foldDuration(34)).toBe(120 * MOTION_INSPECT_SCALE);
  expect(foldDuration(400)).toBe(240 * MOTION_INSPECT_SCALE);
  expect(foldDuration(30_000)).toBe(360 * MOTION_INSPECT_SCALE);
});

test("opening travels only the part in view, in a time that fits it", async () => {
  bodyHeight = 30_000;
  const { view, panel, toggle } = await openTurn();
  const inView = window.innerHeight - 100;
  const expected = `${foldDuration(inView)}ms`;
  expect(panel.style.getPropertyValue("--radix-collapsible-content-height")).toBe(`${inView}px`);
  expect(panel.style.animationDuration).toBe(expected);
  await toggle();
  bodyHeight = 250;
  await toggle();
  const reopened = view.container.querySelector<HTMLElement>("[data-og-fold-content]")!;
  expect(reopened.style.getPropertyValue("--radix-collapsible-content-height")).toBe("250px");
  expect(reopened.style.animationDuration).toBe(`${foldDuration(250)}ms`);
  await view.unmount();
});

test("steps that arrive after opening grow the fold in one glide", async () => {
  const { view, grow } = await openTurn();
  await grow(200);
  expect(glides).toEqual([{ from: "34px", to: "200px", duration: foldDuration(166) }]);
  await grow(200);
  expect(glides).toHaveLength(1);
  await view.unmount();
});

test("a row the reader opens inside the fold moves by its own rules", async () => {
  const { view, panel, grow } = await openTurn();
  await actRun(() => {
    panel.dispatchEvent(new window.Event("pointerdown", { bubbles: true }));
  });
  await grow(200);
  expect(glides).toEqual([]);
  await view.unmount();
});

test("reduced motion shows late steps at once", async () => {
  reduced = true;
  const { view, grow } = await openTurn();
  await grow(200);
  expect(glides).toEqual([]);
  await view.unmount();
});

test("a running turn keeps the plain disclosure", async () => {
  const { view, panel, grow } = await openTurn({
    status: { kind: "working" } as TurnSummaryProps["status"],
  });
  await grow(200);
  expect(resize).toEqual([]);
  expect(glides).toEqual([]);
  expect(panel.style.animationDuration).toBe("");
  await view.unmount();
});
