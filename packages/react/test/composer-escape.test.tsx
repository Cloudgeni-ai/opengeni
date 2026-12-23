import { afterEach, describe, expect, test } from "bun:test";
import { act } from "react";

import { ChatComposer } from "../src/components/chat-composer";
import type { ComposerState } from "../src/hooks/use-composer/types";
import type { EffectiveSessionControl } from "@opengeni/sdk";
import { registerDom, renderComponent, type RenderedComponent } from "./render-hook";

registerDom();

let mounted: RenderedComponent | null = null;

afterEach(async () => {
  if (mounted) {
    const current = mounted;
    mounted = null;
    await current.unmount();
  }
});

const active: EffectiveSessionControl = {
  state: "active",
  controlVersion: 0,
  controlEtag: "active",
  directState: "active",
  primaryBlocker: null,
  additionalBlockerCount: 0,
  blockers: [],
  resumeOptions: [],
  override: null,
  settlement: null,
};

function composer(spy: { stops: number; pauses: number }, value = ""): ComposerState {
  return {
    value,
    setValue: () => {},
    hasDraftContent: () => value.length > 0,
    send: async () => true,
    steer: async () => true,
    sending: false,
    canSend: value.length > 0,
    working: true,
    pause: async () => {
      spy.pauses += 1;
    },
    pausing: false,
    stop: async () => {
      spy.stops += 1;
    },
    stopping: false,
    resume: async () => {},
    resumeScope: async () => {},
    resuming: false,
    draft: null,
    draftRevision: 0,
    draftLoading: false,
    draftSaving: false,
    draftConflict: null,
    applyDraft: () => {},
    reloadDraft: async () => {},
    resolveDraftConflict: async () => {},
    restoredResources: [],
    removeRestoredResource: () => {},
    error: null,
    clearError: () => {},
  };
}

async function escape(target: EventTarget): Promise<KeyboardEvent> {
  const event = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
  await act(async () => {
    target.dispatchEvent(event);
    await Promise.resolve();
  });
  return event;
}

function textarea(): HTMLTextAreaElement {
  return mounted!.container.querySelector("textarea")!;
}

function stopButton(): HTMLButtonElement | null {
  return mounted!.container.querySelector<HTMLButtonElement>(
    'button[data-analytics-action="stop"]',
  );
}

describe("Escape never stops a running chat", () => {
  test("Escape does not call stop while Stop is offered; the Stop button still does", async () => {
    const spy = { stops: 0, pauses: 0 };
    mounted = await renderComponent(
      <ChatComposer composer={composer(spy)} effectiveControl={active} />,
    );
    // The chat works and the box is empty, so Send is the Stop control.
    expect(stopButton()).not.toBeNull();
    expect(stopButton()?.hasAttribute("aria-keyshortcuts")).toBe(false);
    expect(stopButton()?.getAttribute("title")).toBe("Stop");

    textarea().focus();
    const inBox = await escape(textarea());
    const onPage = await escape(document.body);
    expect(spy.stops).toBe(0);
    expect(spy.pauses).toBe(0);
    expect(inBox.defaultPrevented).toBe(false);
    expect(onPage.defaultPrevented).toBe(false);
    expect(stopButton()).not.toBeNull();

    await act(async () => stopButton()?.click());
    expect(spy.stops).toBe(1);
  });

  test("Escape with a draft while the chat works does not stop either", async () => {
    const spy = { stops: 0, pauses: 0 };
    mounted = await renderComponent(
      <ChatComposer composer={composer(spy, "keep this")} effectiveControl={active} />,
    );
    textarea().focus();
    await escape(textarea());
    expect(spy.stops).toBe(0);
    expect(spy.pauses).toBe(0);
  });

  test("the slash-command autocomplete still closes on Escape, and nothing stops", async () => {
    const spy = { stops: 0, pauses: 0 };
    mounted = await renderComponent(
      <ChatComposer
        composer={composer(spy, "/")}
        effectiveControl={active}
        commandContext={{
          client: {} as never,
          workspaceId: "11111111-1111-4111-8111-111111111111",
          sessionId: "22222222-2222-4222-8222-222222222222",
          status: null,
          permissions: [] as never,
        }}
      />,
    );
    textarea().focus();
    expect(mounted.container.querySelector('[role="listbox"]')).not.toBeNull();
    // The command list takes the first Escape to close itself.
    const closing = await escape(textarea());
    expect(closing.defaultPrevented).toBe(true);
    // With the list closed, a second Escape is left alone.
    const after = await escape(textarea());
    expect(after.defaultPrevented).toBe(false);
    expect(spy.stops).toBe(0);
  });
});
