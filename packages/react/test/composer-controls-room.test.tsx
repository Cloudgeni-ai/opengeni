import { afterEach, expect, test } from "bun:test";
import type { ReactNode } from "react";
import type { ComposerState } from "../src/hooks/use-composer/types";
import { flush, registerDom, renderComponent, type RenderedComponent } from "./render-hook";

// Register the DOM before motion loads: without one it never runs a frame.
registerDom();
const { ChatComposer } = await import("../src/components/chat-composer");

let mounted: RenderedComponent | null = null;
const nativeRect = HTMLElement.prototype.getBoundingClientRect;

afterEach(async () => {
  HTMLElement.prototype.getBoundingClientRect = nativeRect;
  const current = mounted;
  mounted = null;
  await current?.unmount();
});

const composer = {
  value: "",
  setValue: () => {},
  hasDraftContent: () => false,
  send: async () => true,
  steer: async () => true,
  canSend: false,
  draft: null,
  restoredResources: [],
  error: null,
  clearError: () => {},
} as unknown as ComposerState;

test("controls that make room for a new action are moved, never scaled", async () => {
  // The controls lie narrower and further right once the action is beside them.
  HTMLElement.prototype.getBoundingClientRect = function (this: HTMLElement) {
    const controls = this.querySelector(":scope > [data-level-name]") !== null;
    if (!controls) return new DOMRect(0, 0, 400, 40);
    const action = document.querySelector("[data-new-action]") !== null;
    return action ? new DOMRect(60, 0, 130, 40) : new DOMRect(40, 0, 176, 40);
  };
  const view = (actionsEnd?: ReactNode) => (
    <ChatComposer
      composer={composer}
      controlsStart={<span data-level-name="">Thorough</span>}
      actionsStart={<span>Dictate</span>}
      actionsEnd={actionsEnd}
    />
  );
  mounted = await renderComponent(view());
  const controls =
    mounted.container.querySelector<HTMLElement>("[data-level-name]")!.parentElement!;

  await mounted.rerender(
    view(
      <button type="button" data-new-action="">
        Call
      </button>,
    ),
  );
  const transforms: string[] = [];
  for (let step = 0; step < 10; step += 1) {
    await flush(16);
    transforms.push(controls.style.transform);
  }

  // The move is animated, so this test does see the layout animation.
  expect(transforms.some((transform) => transform.includes("translate"))).toBe(true);
  expect(transforms.filter((transform) => transform.includes("scale"))).toEqual([]);
});
