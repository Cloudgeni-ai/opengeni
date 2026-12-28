import { afterAll, describe, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";

const ownsDom = !GlobalRegistrator.isRegistered;
if (ownsDom) GlobalRegistrator.register();
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT =
  true;
const { act } = await import("react");
const { createRoot } = await import("react-dom/client");
const { StickyBarColumn, StickyBarEdge } = await import("./sticky-bar-edge");

afterAll(() => {
  if (ownsDom) GlobalRegistrator.unregister();
});

describe("sticky bars that reach the window's edge", () => {
  test("the cover paints the page background outward from the bar, clipped to its width", async () => {
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    await act(async () => {
      root.render(
        <StickyBarColumn className="flex">
          <StickyBarEdge edge="bottom" />
          <StickyBarEdge edge="top" />
        </StickyBarColumn>,
      );
    });
    const bottom = host.querySelector<HTMLElement>('[data-og-sticky-edge="bottom"]');
    const top = host.querySelector<HTMLElement>('[data-og-sticky-edge="top"]');
    expect(bottom?.getAttribute("aria-hidden")).toBe("true");
    expect(bottom?.style.boxShadow).toContain("var(--og-color-bg)");
    expect(bottom?.style.clipPath).toBe("inset(0 0 -100vh 0)");
    expect(top?.style.clipPath).toBe("inset(-100vh 0 0 0)");
    expect(bottom?.className).toContain("pointer-events-none");
    // The column ends the cover, and doesn't scroll itself. What is really
    // painted is checked in test/e2e/meeting-sticky-bars.browser.e2e.ts.
    const column = host.querySelector<HTMLElement>("[data-og-sticky-column]");
    expect(column?.className.split(" ")).toEqual(["min-w-0", "overflow-y-clip", "flex"]);
    await act(async () => root.unmount());
    host.remove();
  });
});
