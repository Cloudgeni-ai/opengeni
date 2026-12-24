import { describe, expect, test } from "bun:test";
import { act } from "react";
import { registerDom, renderComponent, flush } from "./render-hook";

registerDom();
// Radix decides at import whether there is a document to portal into.
const { CopyButton } = await import("../src/components/copy-button");
const { TooltipProvider } = await import("../src/components/tooltip");

describe("a button whose tooltip mounts on demand", () => {
  test("the first hover opens the tooltip after the delay, on the same button", async () => {
    const r = await renderComponent(
      <TooltipProvider delayDuration={40}>
        <CopyButton text="hello there" label="Copy message" />
      </TooltipProvider>,
    );
    const button = r.container.querySelector("button[data-og-copy]")!;
    const move = (type: string, pointerType: string) =>
      act(async () => {
        const event = new MouseEvent(type, { bubbles: true, relatedTarget: document.body });
        Object.defineProperty(event, "pointerType", { value: pointerType });
        button.dispatchEvent(event);
      });
    const wait = (ms: number) => act(() => new Promise<void>((done) => setTimeout(done, ms)));
    const tooltip = () => document.querySelector('[role="tooltip"]');

    await move("pointermove", "touch");
    await wait(80);
    expect(tooltip()).toBeNull();

    // One move is enough, also when the pointer then rests.
    await move("pointermove", "mouse");
    expect(tooltip()).toBeNull();
    await wait(80);
    expect(tooltip()?.textContent).toContain("Copy message");
    expect(button.getAttribute("aria-describedby")).toBe(tooltip()!.id);
    expect(r.container.querySelector("button[data-og-copy]")).toBe(button);
    await r.unmount();
  });

  test("a pointer that leaves before the delay opens nothing", async () => {
    const r = await renderComponent(
      <TooltipProvider delayDuration={40} disableHoverableContent>
        <CopyButton text="hello there" label="Copy message" />
      </TooltipProvider>,
    );
    const button = r.container.querySelector("button[data-og-copy]")!;
    await act(async () => {
      for (const type of ["pointermove", "pointerout"]) {
        const event = new MouseEvent(type, { bubbles: true, relatedTarget: document.body });
        Object.defineProperty(event, "pointerType", { value: "mouse" });
        button.dispatchEvent(event);
      }
    });
    await act(() => new Promise<void>((done) => setTimeout(done, 80)));
    expect(document.querySelector('[role="tooltip"]')).toBeNull();
    await r.unmount();
  });

  test("keyboard focus opens the tooltip at once and blur closes it", async () => {
    const r = await renderComponent(
      <TooltipProvider delayDuration={400}>
        <CopyButton text="hello there" label="Copy message" />
      </TooltipProvider>,
    );
    const button = r.container.querySelector<HTMLButtonElement>("button[data-og-copy]")!;
    await act(async () => button.focus());
    await flush();
    const tooltip = document.querySelector('[role="tooltip"]');
    expect(tooltip?.textContent).toContain("Copy message");
    expect(button.getAttribute("aria-describedby")).toBe(tooltip!.id);
    expect(document.activeElement).toBe(button);
    await act(async () => button.blur());
    await flush();
    expect(document.querySelector('[role="tooltip"]')).toBeNull();
    expect(button.hasAttribute("aria-describedby")).toBe(false);
    await r.unmount();
  });
});
