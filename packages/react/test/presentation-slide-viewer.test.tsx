import { afterEach, describe, expect, test } from "bun:test";

import type { PresentationEditorProjection } from "../src/artifacts-presentation";
import { actRun, registerDom, renderComponent, type RenderedComponent } from "./render-hook";

registerDom();
const {
  PresentationSlideViewer,
  SLIDE_VIEWER_COUNTER_SPACE,
  SLIDE_VIEWER_MARGIN,
  fitSlide,
  slideIndexAt,
  slideIndexFromKey,
  slideText,
} = await import("../src/components/artifacts/presentation-slide-viewer");

function deck(count: number): PresentationEditorProjection {
  return {
    revision: 1,
    slideSize: { width: 1280, height: 720 },
    slides: Array.from({ length: count }, (_, index) => ({
      id: `slide-${index + 1}`,
      title: `Slide ${index + 1}`,
      elements: [
        {
          kind: "shape" as const,
          id: `title-${index + 1}`,
          name: "Title",
          geometry: "textbox",
          position: { left: 80, top: 80, width: 800, height: 120 },
          text: `Title ${index + 1}`,
        },
      ],
    })),
  };
}

/** happy-dom lays nothing out: give the pager a phone's size. */
function sizePager(pager: HTMLElement, width: number, height: number) {
  Object.defineProperty(pager, "clientWidth", { configurable: true, get: () => width });
  Object.defineProperty(pager, "clientHeight", { configurable: true, get: () => height });
}

async function scrollTo(pager: HTMLElement, left: number) {
  await actRun(() => {
    pager.scrollLeft = left;
    pager.dispatchEvent(new Event("scroll", { bubbles: true }));
  });
}

const counter = (rendered: RenderedComponent) =>
  rendered.container.querySelector("[data-og-slide-counter]")?.textContent ?? null;
const pagerOf = (rendered: RenderedComponent) =>
  rendered.container.querySelector<HTMLElement>("[data-og-slide-pager]")!;
/** Messages keep a number and its next word together with a no-break space. */
const plain = (text: string | null | undefined) => text?.replace(/\u00a0/gu, " ") ?? null;
const announced = (rendered: RenderedComponent) =>
  plain(rendered.container.querySelector("[data-og-slide-announcer]")?.textContent);
const position = { left: 0, top: 0, width: 10, height: 10 };
const paintedSlides = (rendered: RenderedComponent) =>
  [...rendered.container.querySelectorAll("[data-og-slide-index]")]
    .filter((page) => page.querySelector("canvas"))
    .map((page) => Number(page.getAttribute("data-og-slide-index")));

let mounted: RenderedComponent | null = null;
afterEach(async () => {
  await mounted?.unmount();
  mounted = null;
});

describe("slide viewer paging", () => {
  test("a slide fits the screen whole, full width in portrait and full height in landscape", () => {
    const slide = { width: 1280, height: 720 };
    expect(fitSlide({ width: 366, height: 700 }, slide)).toEqual({ width: 366, height: 205 });
    expect(fitSlide({ width: 820, height: 342 }, slide)).toEqual({ width: 608, height: 342 });
    expect(fitSlide({ width: 0, height: 700 }, slide)).toEqual({ width: 0, height: 0 });
    expect(fitSlide({ width: 300, height: 300 }, { width: 0, height: 0 })).toEqual({
      width: 0,
      height: 0,
    });
  });

  test("the shown slide is the nearest page, never out of range", () => {
    expect(slideIndexAt(0, 390, 5)).toBe(0);
    expect(slideIndexAt(190, 390, 5)).toBe(0);
    expect(slideIndexAt(200, 390, 5)).toBe(1);
    expect(slideIndexAt(390 * 4, 390, 5)).toBe(4);
    expect(slideIndexAt(390 * 9, 390, 5)).toBe(4);
    expect(slideIndexAt(-40, 390, 5)).toBe(0);
    expect(slideIndexAt(100, 0, 5)).toBe(0);
    expect(slideIndexAt(100, 390, 0)).toBe(0);
  });

  test("arrow, page and Home/End keys step through the deck within its ends", () => {
    expect(slideIndexFromKey("ArrowRight", 0, 3)).toBe(1);
    expect(slideIndexFromKey("ArrowRight", 2, 3)).toBe(2);
    expect(slideIndexFromKey("ArrowLeft", 0, 3)).toBe(0);
    expect(slideIndexFromKey("PageUp", 2, 3)).toBe(1);
    expect(slideIndexFromKey("End", 0, 3)).toBe(2);
    expect(slideIndexFromKey("Home", 2, 3)).toBe(0);
    expect(slideIndexFromKey("Enter", 1, 3)).toBeNull();
  });

  test("swiping moves the counter and paints only the shown slide and its neighbours", async () => {
    mounted = await renderComponent(<PresentationSlideViewer projection={deck(5)} title="Deck" />);
    const pager = pagerOf(mounted);
    expect(pager.getAttribute("aria-label")).toBe("Deck");
    expect(mounted.container.querySelectorAll('[aria-roledescription="slide"]')).toHaveLength(5);
    expect(counter(mounted)).toBe("1 / 5");

    sizePager(pager, 390, 700);
    await actRun(() => window.dispatchEvent(new Event("resize")));
    await scrollTo(pager, 390 * 2);
    expect(counter(mounted)).toBe("3 / 5");
    expect(paintedSlides(mounted)).toEqual([1, 2, 3]);
    // Slides off screen are hidden from assistive technology.
    const hidden = [...mounted.container.querySelectorAll('[aria-roledescription="slide"]')].map(
      (page) => page.getAttribute("aria-hidden"),
    );
    expect(hidden).toEqual(["true", "true", null, "true", "true"]);

    await scrollTo(pager, 390 * 4);
    expect(counter(mounted)).toBe("5 / 5");
    expect(paintedSlides(mounted)).toEqual([3, 4]);
  });

  test("a screen reader hears which slide is shown and the slide's words", async () => {
    mounted = await renderComponent(<PresentationSlideViewer projection={deck(3)} />);
    const pager = pagerOf(mounted);
    expect(pager.getAttribute("aria-roledescription")).toBe("carousel");
    const slides = [...mounted.container.querySelectorAll('[aria-roledescription="slide"]')];
    expect(slides.map((slide) => plain(slide.getAttribute("aria-label")))).toEqual([
      "Slide 1 of 3",
      "Slide 2 of 3",
      "Slide 3 of 3",
    ]);
    expect(slides[1]!.textContent).toBe("Title 2");
    expect(announced(mounted)).toBe("Slide 1 of 3");
    sizePager(pager, 390, 700);
    await actRun(() => window.dispatchEvent(new Event("resize")));
    await scrollTo(pager, 390);
    expect(announced(mounted)).toBe("Slide 2 of 3");
  });

  test("a slide's words come from its text, tables, groups, charts and images", () => {
    expect(
      slideText({
        id: "s",
        elements: [
          {
            kind: "shape",
            id: "a",
            name: "a",
            geometry: "textbox",
            position,
            text: " Q4\n review ",
          },
          {
            kind: "table",
            id: "b",
            name: "b",
            position,
            rows: [[{ text: "Owner" }, null, { text: "" }]],
          },
          {
            kind: "group",
            id: "c",
            name: "c",
            position,
            childOffset: { left: 0, top: 0 },
            childExtent: { width: 1, height: 1 },
            children: [
              {
                kind: "shape",
                id: "d",
                name: "d",
                geometry: "rect",
                position,
                text: "Inside",
              },
            ],
          },
          {
            kind: "chart",
            id: "e",
            name: "e",
            type: "bar",
            position,
            title: "Usage",
            series: [],
          },
          { kind: "image", id: "f", name: "f", position, alt: "Logo" },
        ],
      }),
    ).toBe("Q4 review. Owner. Inside. Usage. Logo");
    expect(slideText(undefined)).toBe("");
  });

  test("an empty deck says it has no slides", async () => {
    mounted = await renderComponent(<PresentationSlideViewer projection={deck(0)} />);
    expect(mounted.container.textContent).toContain("This presentation has no slides.");
    expect(counter(mounted)).toBeNull();
  });

  test("each slide is sized to fit the page above the counter", async () => {
    mounted = await renderComponent(<PresentationSlideViewer projection={deck(2)} />);
    const pager = pagerOf(mounted);
    sizePager(pager, 390, 700);
    await actRun(() => window.dispatchEvent(new Event("resize")));
    const box = mounted.container.querySelector<HTMLElement>("[data-og-slide-index] > div")!;
    const width = 390 - 2 * SLIDE_VIEWER_MARGIN;
    expect(box.style.width).toBe(`${width}px`);
    expect(box.style.height).toBe(`${Math.floor((width * 720) / 1280)}px`);
    const page = mounted.container.querySelector<HTMLElement>("[data-og-slide-index]")!;
    expect(page.style.paddingBottom).toBe(`${SLIDE_VIEWER_COUNTER_SPACE}px`);
  });

  test("turning the phone keeps the same slide in view", async () => {
    mounted = await renderComponent(<PresentationSlideViewer projection={deck(4)} />);
    const pager = pagerOf(mounted);
    sizePager(pager, 390, 700);
    await actRun(() => window.dispatchEvent(new Event("resize")));
    await scrollTo(pager, 390 * 2);
    sizePager(pager, 844, 360);
    await actRun(() => window.dispatchEvent(new Event("resize")));
    expect(pager.scrollLeft).toBe(844 * 2);
    expect(counter(mounted)).toBe("3 / 4");
  });

  test("a one-slide deck shows no counter, and a shrinking deck keeps the counter in range", async () => {
    mounted = await renderComponent(<PresentationSlideViewer projection={deck(1)} />);
    expect(counter(mounted)).toBeNull();
    await mounted.unmount();

    mounted = await renderComponent(<PresentationSlideViewer projection={deck(3)} />);
    const pager = pagerOf(mounted);
    sizePager(pager, 390, 700);
    await actRun(() => window.dispatchEvent(new Event("resize")));
    await scrollTo(pager, 390 * 2);
    expect(counter(mounted)).toBe("3 / 3");
    await mounted.rerender(<PresentationSlideViewer projection={{ ...deck(2), revision: 2 }} />);
    expect(counter(mounted)).toBe("2 / 2");
  });
});
