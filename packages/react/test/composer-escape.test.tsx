import { afterEach, describe, expect, test } from "bun:test";
import { act } from "react";

import { ChatComposer } from "../src/components/chat-composer";
import type { ComposerState } from "../src/hooks/use-composer";
import type { EffectiveSessionControl } from "@opengeni/sdk";
import { registerDom, renderComponent, type RenderedComponent } from "./render-hook";

registerDom();

let mounted: RenderedComponent | null = null;
const extraNodes: Element[] = [];

afterEach(async () => {
  for (const node of extraNodes.splice(0)) node.remove();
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

async function escape(target: EventTarget, init: KeyboardEventInit = {}): Promise<KeyboardEvent> {
  const event = new KeyboardEvent("keydown", {
    key: "Escape",
    bubbles: true,
    cancelable: true,
    ...init,
  });
  await act(async () => {
    target.dispatchEvent(event);
    await Promise.resolve();
  });
  return event;
}

function textarea(): HTMLTextAreaElement {
  return mounted!.container.querySelector("textarea")!;
}

describe("Escape stops a running chat", () => {
  test("Escape in the composer stops the run, like Stop", async () => {
    const spy = { stops: 0, pauses: 0 };
    mounted = await renderComponent(
      <ChatComposer composer={composer(spy)} effectiveControl={active} />,
    );
    textarea().focus();
    const event = await escape(textarea());
    expect(spy.stops).toBe(1);
    expect(spy.pauses).toBe(0);
    expect(event.defaultPrevented).toBe(true);
  });

  test("Escape does nothing while nothing runs", async () => {
    const spy = { stops: 0, pauses: 0 };
    mounted = await renderComponent(
      <ChatComposer composer={{ ...composer(spy), working: false }} effectiveControl={active} />,
    );
    await escape(textarea());
    expect(spy.stops).toBe(0);
  });

  test("Escape during an IME composition belongs to the composition", async () => {
    const spy = { stops: 0, pauses: 0 };
    mounted = await renderComponent(
      <ChatComposer composer={composer(spy)} effectiveControl={active} />,
    );
    await escape(textarea(), { isComposing: true });
    await escape(textarea(), { keyCode: 229 } as KeyboardEventInit);
    expect(spy.stops).toBe(0);
  });

  test("an open menu or dialog takes Escape first", async () => {
    const spy = { stops: 0, pauses: 0 };
    mounted = await renderComponent(
      <ChatComposer composer={composer(spy)} effectiveControl={active} />,
    );
    const menu = document.createElement("div");
    menu.setAttribute("role", "menu");
    document.body.append(menu);
    extraNodes.push(menu);
    await escape(textarea());
    expect(spy.stops).toBe(0);
    menu.remove();

    const dialog = document.createElement("div");
    dialog.setAttribute("role", "dialog");
    dialog.setAttribute("aria-modal", "true");
    document.body.append(dialog);
    extraNodes.push(dialog);
    await escape(textarea());
    expect(spy.stops).toBe(0);
    dialog.remove();

    await escape(textarea());
    expect(spy.stops).toBe(1);
  });

  test("a closed drawer left mounted and hidden does not block Escape", async () => {
    const spy = { stops: 0, pauses: 0 };
    mounted = await renderComponent(
      <ChatComposer composer={composer(spy)} effectiveControl={active} />,
    );
    // The phone sidebar stays mounted as a hidden modal dialog.
    const drawer = document.createElement("div");
    drawer.setAttribute("hidden", "");
    const dialog = document.createElement("div");
    dialog.setAttribute("role", "dialog");
    dialog.setAttribute("aria-modal", "true");
    drawer.append(dialog);
    document.body.append(drawer);
    extraNodes.push(drawer);
    await escape(textarea());
    expect(spy.stops).toBe(1);
  });

  test("a chat shown inside a dialog still stops with Escape", async () => {
    const spy = { stops: 0, pauses: 0 };
    const dialog = document.createElement("div");
    dialog.setAttribute("role", "dialog");
    dialog.setAttribute("aria-modal", "true");
    document.body.append(dialog);
    extraNodes.push(dialog);
    mounted = await renderComponent(
      <ChatComposer composer={composer(spy)} effectiveControl={active} />,
    );
    dialog.append(mounted.container);
    await escape(textarea());
    expect(spy.stops).toBe(1);
  });

  test("Escape something else already handled does not stop", async () => {
    const spy = { stops: 0, pauses: 0 };
    mounted = await renderComponent(
      <ChatComposer composer={composer(spy)} effectiveControl={active} />,
    );
    const claim = (event: Event) => event.preventDefault();
    document.addEventListener("keydown", claim, true);
    try {
      await escape(textarea());
    } finally {
      document.removeEventListener("keydown", claim, true);
    }
    expect(spy.stops).toBe(0);
  });

  test("the slash-command autocomplete closes on Escape without stopping", async () => {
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
    await escape(textarea());
    expect(spy.stops).toBe(0);
    // The palette is closed now; the next Escape stops.
    await escape(textarea());
    expect(spy.stops).toBe(1);
  });

  test("Escape in another text field elsewhere on the page is that field's", async () => {
    const spy = { stops: 0, pauses: 0 };
    mounted = await renderComponent(
      <ChatComposer composer={composer(spy)} effectiveControl={active} />,
    );
    const search = document.createElement("input");
    document.body.append(search);
    extraNodes.push(search);
    search.focus();
    await escape(search);
    expect(spy.stops).toBe(0);
  });

  test("with nothing focused, Escape stops the only chat on screen", async () => {
    const spy = { stops: 0, pauses: 0 };
    mounted = await renderComponent(
      <ChatComposer composer={composer(spy)} effectiveControl={active} />,
    );
    await escape(document.body);
    expect(spy.stops).toBe(1);
  });

  test("Escape that dismisses the annotate bubble on selected text does not stop", async () => {
    // The bubble marks the Escape it uses handled, so the composer leaves it alone.
    const source = await Bun.file(
      new URL("../src/components/timeline-annotation-selection.tsx", import.meta.url),
    ).text();
    expect(source).toContain("if (candidateOpenRef.current) event.preventDefault();");
    expect(source).toContain('document.addEventListener("keydown", onDocumentKeyDown);');
    // And a document listener that handles Escape (as the bubble's does)
    // runs before the composer's window listener, which then leaves it alone.
    const spy = { stops: 0, pauses: 0 };
    mounted = await renderComponent(
      <ChatComposer composer={composer(spy)} effectiveControl={active} />,
    );
    const dismissBubble = (event: KeyboardEvent) => {
      if (event.key === "Escape") event.preventDefault();
    };
    document.addEventListener("keydown", dismissBubble);
    try {
      await escape(document.body);
    } finally {
      document.removeEventListener("keydown", dismissBubble);
    }
    expect(spy.stops).toBe(0);
    await escape(document.body);
    expect(spy.stops).toBe(1);
  });
});
