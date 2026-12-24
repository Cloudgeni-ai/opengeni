import { afterEach, describe, expect, test } from "bun:test";
import { act, useState } from "react";

import { ChatComposer } from "../src/components/chat-composer";
import { composerKeySubmitMode, isHardwareKeyboardKey } from "../src/components/composer/keyboard";
import * as Composer from "../src/composer";
import type { ComposerState } from "../src/hooks/use-composer/types";
import { promptSendDestination } from "../src/session-status-model";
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

function composer(spy: {
  sends: string[];
  pauses: number;
  resumes: number;
  stops?: number;
}): ComposerState {
  return {
    ...(spy.stops !== undefined
      ? {
          stop: async () => {
            spy.stops = (spy.stops ?? 0) + 1;
          },
          stopping: false,
        }
      : {}),
    value: "next prompt",
    setValue: () => {},
    hasDraftContent: () => true,
    send: async () => {
      spy.sends.push("send");
      return true;
    },
    steer: async () => {
      spy.sends.push("steer");
      return true;
    },
    sending: false,
    canSend: true,
    pause: async () => {
      spy.pauses += 1;
    },
    pausing: false,
    resume: async () => {
      spy.resumes += 1;
    },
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

/** The same composer with nothing typed: while it works, Send is Stop. */
function emptyComposer(spy: Parameters<typeof composer>[0]): ComposerState {
  return { ...composer(spy), value: "", hasDraftContent: () => false, canSend: false };
}

async function press(textarea: HTMLTextAreaElement, init: KeyboardEventInit): Promise<void> {
  await act(async () => {
    textarea.focus();
    textarea.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "Enter",
        bubbles: true,
        cancelable: true,
        ...init,
      }),
    );
    await Promise.resolve();
  });
}

describe("ChatComposer delivery and lifecycle controls", () => {
  test("a custom footer keeps native input, focus and keyboard delivery", async () => {
    const spy = { sends: [] as string[], pauses: 0, resumes: 0 };
    const focusRef = { current: null as { focusInput: () => void } | null };
    mounted = await renderComponent(
      <ChatComposer
        composer={composer(spy)}
        focusRef={focusRef}
        footer={
          <Composer.Footer>
            <span>Business controls</span>
            <Composer.SendButton />
          </Composer.Footer>
        }
      />,
    );
    const input = mounted.container.querySelector("textarea")!;
    focusRef.current?.focusInput();
    expect(document.activeElement).toBe(input);
    expect(mounted.container.textContent).toContain("Business controls");
    expect(mounted.container.querySelectorAll("textarea")).toHaveLength(1);
    await press(input, {});
    await press(input, { metaKey: true });
    expect(spy.sends).toEqual(["send", "steer"]);
  });
  test("keeps the mobile footer on one nowrap row when controls and actions share the bar", async () => {
    const spy = { sends: [] as string[], pauses: 0, resumes: 0 };
    mounted = await renderComponent(
      <ChatComposer
        composer={composer(spy)}
        controlsStart={<span data-testid="chat-model">model</span>}
        actionsStart={<span data-testid="voice">voice</span>}
        transcriptionSuppressed
      />,
    );
    const footer = [...mounted.container.querySelectorAll("div")].find((node) =>
      node.className.includes("max-sm:flex-nowrap"),
    );
    expect(footer).toBeTruthy();
    expect(footer?.className).toContain("sm:flex-wrap");
    const actions = [...mounted.container.querySelectorAll("span")].find((node) =>
      node.className.includes("max-sm:shrink-0"),
    );
    expect(actions).toBeTruthy();
    expect(actions?.className).toContain("max-sm:flex-nowrap");
    const controlsStart = mounted.container.querySelector(
      '[data-testid="chat-model"]',
    )?.parentElement;
    expect(controlsStart?.className).toContain("flex-1");
    expect(controlsStart?.className).toContain("min-w-0");
  });

  test("Enter queues while Cmd/Ctrl+Enter steers", async () => {
    const spy = { sends: [] as string[], pauses: 0, resumes: 0 };
    mounted = await renderComponent(<ChatComposer composer={composer(spy)} />);
    const textarea = mounted.container.querySelector("textarea");
    expect(textarea).not.toBeNull();

    await press(textarea!, {});
    await press(textarea!, { metaKey: true });
    await press(textarea!, { ctrlKey: true });

    expect(spy.sends).toEqual(["send", "steer", "steer"]);
    expect(textarea?.getAttribute("aria-keyshortcuts")).toContain("Meta+Enter");
  });

  test("the other send choice sits beside Send exactly while Send takes its busy path", async () => {
    const spy = { sends: [] as string[], pauses: 0, resumes: 0 };
    const alternate = () =>
      mounted!.container.querySelector<HTMLButtonElement>("[data-og-composer-alternate-send]");
    const state = (alternateSend: "queue" | "steer" | null): ComposerState => ({
      ...composer(spy),
      busySend: alternateSend === "queue" ? "steer" : "queue",
      alternateSend,
      sendAlternate: async () => {
        spy.sends.push(`alternate:${alternateSend}`);
        return true;
      },
    });
    // Nothing running or waiting: Send is the only way to send, even when the
    // host reports a run (the button follows the composer, not the host).
    mounted = await renderComponent(<ChatComposer composer={state(null)} running />);
    expect(alternate()).toBeNull();

    // Send queues: Steer sits beside it, labelled on every width.
    await mounted.rerender(<ChatComposer composer={state("steer")} />);
    expect(alternate()?.textContent).toBe("Steer");
    expect(alternate()?.getAttribute("title")).toContain("usually within seconds");
    // The shortcut is announced as a shortcut, not read out in the description.
    expect(alternate()?.getAttribute("title")).not.toContain("Cmd/Ctrl");
    expect(alternate()?.getAttribute("aria-keyshortcuts")).toBe("Meta+Enter Control+Enter");
    await act(async () => alternate()?.click());
    expect(spy.sends).toEqual(["alternate:steer"]);

    // Send steers: Queue sits beside it, so touch users can still queue.
    await mounted.rerender(<ChatComposer composer={state("queue")} />);
    expect(alternate()?.textContent).toBe("Queue");
    expect(alternate()?.getAttribute("data-analytics-action")).toBe("queue");
    await act(async () => alternate()?.click());
    expect(spy.sends).toEqual(["alternate:steer", "alternate:queue"]);

    // Cmd/Ctrl+Enter is the same choice.
    const textarea = mounted.container.querySelector("textarea")!;
    await press(textarea, { metaKey: true });
    expect(spy.sends).toEqual(["alternate:steer", "alternate:queue", "alternate:queue"]);

    // A host without the alternate delivery never shows a Queue that steers.
    await mounted.rerender(
      <ChatComposer composer={{ ...state("queue"), sendAlternate: undefined }} />,
    );
    expect(alternate()).toBeNull();

    // Nothing to send: no alternate choice either.
    await mounted.rerender(
      <ChatComposer composer={{ ...state("queue"), value: "", canSend: false }} />,
    );
    expect(alternate()).toBeNull();
  });

  test("after sending the other way, focus returns to the message box and only that control spins", async () => {
    const spy = { sends: [] as string[], pauses: 0, resumes: 0 };
    let finish: (sent: boolean) => void = () => {};
    const state: ComposerState = {
      ...composer(spy),
      alternateSend: "steer",
      sendAlternate: () => new Promise<boolean>((resolve) => (finish = resolve)),
    };
    mounted = await renderComponent(<ChatComposer composer={state} />);
    const alternate = mounted.container.querySelector<HTMLButtonElement>(
      "[data-og-composer-alternate-send]",
    )!;
    const send = mounted.container.querySelector<HTMLButtonElement>(
      'button[data-analytics-action="send"]',
    )!;
    alternate.focus();
    await act(async () => alternate.click());
    // In flight: the alternate shows progress; Send keeps its arrow.
    expect(alternate.querySelector(".animate-og-spin")).not.toBeNull();
    expect(send.querySelector(".animate-og-spin")).toBeNull();
    await act(async () => finish(true));
    expect(document.activeElement).toBe(mounted.container.querySelector("textarea"));
  });

  test("an annotation note blocking Send also explains the disabled alternate", async () => {
    const spy = { sends: [] as string[], pauses: 0, resumes: 0 };
    mounted = await renderComponent(
      <ChatComposer
        composer={{
          ...composer(spy),
          alternateSend: "steer",
          sendAlternate: async () => true,
          annotations: [
            {
              id: "a1",
              kind: "text",
              quote: "x",
              note: "",
            } as never,
          ],
        }}
      />,
    );
    const alternate = mounted.container.querySelector<HTMLButtonElement>(
      "[data-og-composer-alternate-send]",
    );
    const send = mounted.container.querySelector<HTMLButtonElement>(
      'button[data-analytics-action="send"]',
    );
    expect(alternate?.getAttribute("title")).toBe(send?.getAttribute("title"));
  });

  test("with a draft, Pause steps aside on narrow composers so Send and its choice keep room", async () => {
    const spy = { sends: [] as string[], pauses: 0, resumes: 0 };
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
    const pause = () =>
      mounted!.container.querySelector<HTMLButtonElement>('button[data-analytics-action="pause"]');
    mounted = await renderComponent(
      <ChatComposer composer={composer(spy)} effectiveControl={active} runControl="pause" />,
    );
    expect(pause()?.className).toContain("og-composer-pause-yields");
    expect(pause()?.className).toContain("max-sm:hidden");
    await mounted.rerender(
      <ChatComposer
        composer={{ ...composer(spy), value: "", canSend: false }}
        effectiveControl={active}
        runControl="pause"
      />,
    );
    expect(pause()?.className).not.toContain("og-composer-pause-yields");
  });

  test("runControl pause: one Pause control; paused replaces it with one Resume control", async () => {
    const spy = { sends: [] as string[], pauses: 0, resumes: 0 };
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
    mounted = await renderComponent(
      <ChatComposer composer={composer(spy)} effectiveControl={active} runControl="pause" />,
    );

    const pause = mounted.container.querySelector<HTMLButtonElement>(
      'button[aria-label="Pause this workstream"]',
    );
    expect(pause).not.toBeNull();
    // A stable, content-free label hosts may read for product analytics.
    expect(pause?.getAttribute("data-analytics-action")).toBe("pause");
    expect(
      mounted.container.querySelectorAll('button[aria-label="Pause this workstream"]'),
    ).toHaveLength(1);
    expect(
      [...mounted.container.querySelectorAll("button")].some(
        (button) => button.textContent?.trim() === "Resume",
      ),
    ).toBe(false);
    await act(async () => pause?.click());
    expect(spy.pauses).toBe(1);

    const blocker = {
      kind: "session" as const,
      sessionId: "22222222-2222-4222-8222-222222222222",
      displayName: "Paused here",
      actor: null,
      reason: null,
      changedAt: null,
      revision: 1,
    };
    const paused = {
      ...active,
      state: "paused" as const,
      directState: "paused" as const,
      controlVersion: 1,
      controlEtag: "paused",
      primaryBlocker: blocker,
      blockers: [blocker],
      resumeOptions: [
        {
          scope: "selected" as const,
          targetId: blocker.sessionId,
          selectedStateAfter: "active" as const,
          impactCopy: "Runs",
        },
      ],
    };
    await mounted.rerender(<ChatComposer composer={composer(spy)} effectiveControl={paused} />);
    const resume = mounted.container.querySelector<HTMLButtonElement>(
      'button[aria-label="Resume this workstream"]',
    );
    expect(resume).not.toBeNull();
    expect(
      mounted.container.querySelector('button[aria-label="Pause this workstream"]'),
    ).toBeNull();
    await act(async () => resume?.click());
    expect(spy.resumes).toBe(1);
  });

  test("paused state overrides a custom active-state placeholder", async () => {
    const spy = { sends: [] as string[], pauses: 0, resumes: 0 };
    const blocker = {
      kind: "session" as const,
      sessionId: "22222222-2222-4222-8222-222222222222",
      displayName: "Paused here",
      actor: null,
      reason: null,
      changedAt: null,
      revision: 1,
    };
    const paused: EffectiveSessionControl = {
      state: "paused",
      controlVersion: 1,
      controlEtag: "paused",
      directState: "paused",
      primaryBlocker: blocker,
      additionalBlockerCount: 0,
      blockers: [blocker],
      resumeOptions: [],
      override: null,
      settlement: null,
    };
    mounted = await renderComponent(
      <ChatComposer
        composer={composer(spy)}
        effectiveControl={paused}
        placeholder="Custom active placeholder"
      />,
    );

    expect(mounted.container.querySelector("textarea")?.placeholder).toBe(
      "Message the agent — it will wait in the queue…",
    );
    expect(
      mounted.container.querySelector('button[aria-label="Add message to queue"]'),
    ).not.toBeNull();
  });

  test("the send button queues and explains the steer shortcut", async () => {
    const spy = { sends: [] as string[], pauses: 0, resumes: 0 };
    mounted = await renderComponent(<ChatComposer composer={composer(spy)} />);
    const send = mounted.container.querySelector<HTMLButtonElement>(
      'button[aria-label="Send message"]',
    );
    // Tips are Radix tooltips (not native `title`); tip copy is on data-og-tip.
    expect(send?.getAttribute("data-og-tip")).toContain("Queue message");
    expect(send?.getAttribute("data-og-tip")).toContain("Cmd/Ctrl+Enter");
    expect(send?.getAttribute("data-analytics-action")).toBe("send");
    await act(async () => send?.click());
    expect(spy.sends).toEqual(["send"]);
  });

  test("one Send: no other choice, Cmd/Ctrl+Enter sends, and no Queue or Steer words", async () => {
    const spy = { sends: [] as string[], pauses: 0, resumes: 0 };
    const single: ComposerState = {
      ...composer(spy),
      busySend: "steer",
      singleSend: true,
      alternateSend: null,
    };
    mounted = await renderComponent(<ChatComposer composer={single} running />);
    expect(mounted.container.querySelector("[data-og-composer-alternate-send]")).toBeNull();
    const textarea = mounted.container.querySelector("textarea")!;
    await press(textarea, {});
    await press(textarea, { metaKey: true });
    await press(textarea, { ctrlKey: true });
    expect(spy.sends).toEqual(["send", "send", "send"]);
    const words = (root: HTMLElement) =>
      [
        root.textContent ?? "",
        ...[...root.querySelectorAll("*")].flatMap((node) =>
          ["aria-label", "title", "placeholder", "data-og-tip"].map(
            (name) => node.getAttribute(name) ?? "",
          ),
        ),
      ].join(" ");
    expect(words(mounted.container)).not.toMatch(/queue|steer/i);

    const paused: EffectiveSessionControl = {
      state: "paused",
      controlVersion: 1,
      controlEtag: "paused",
      directState: "paused",
      primaryBlocker: null,
      additionalBlockerCount: 0,
      blockers: [],
      resumeOptions: [],
      override: null,
      settlement: null,
    };
    await mounted.rerender(
      <ChatComposer composer={single} effectiveControl={paused} queuedAheadCount={2} />,
    );
    expect(textarea.placeholder).toBe("Message the agent — it reads it when it resumes…");
    expect(words(mounted.container)).not.toMatch(/queue|steer/i);
  });

  test.each([false, true])("annotation review survives custom footer: %s", async (customFooter) => {
    const spy = { sends: [] as string[], pauses: 0, resumes: 0 };
    let reviewRequests = 0;
    mounted = await renderComponent(
      <ChatComposer
        footer={
          customFooter ? (
            <Composer.Footer>
              <Composer.SendButton />
            </Composer.Footer>
          ) : undefined
        }
        composer={{
          ...composer(spy),
          canSend: false,
          annotations: [
            {
              id: "00000000-0000-4000-8000-000000000701",
              quote: "beta",
              note: "",
              source: {
                kind: "assistant_message",
                eventId: "00000000-0000-4000-8000-000000000702",
                eventType: "agent.message.completed",
                sequence: 4,
                turnId: "00000000-0000-4000-8000-000000000703",
                startOffset: 0,
                endOffset: 4,
                contextBefore: "",
                contextAfter: "",
              },
            },
          ],
          updateAnnotation: () => {},
          removeAnnotation: () => {},
          requestAnnotationReview: () => {
            reviewRequests += 1;
          },
        }}
      />,
    );
    const send = mounted.container.querySelector<HTMLButtonElement>(
      'button[aria-label="Send message"]',
    );
    expect(send?.disabled).toBe(true);
    expect(send?.getAttribute("data-og-tip")).toBe("Add a note to each quote before sending.");
    const textarea = mounted.container.querySelector<HTMLTextAreaElement>(
      'textarea[aria-label="Message the agent"]',
    );
    expect(textarea).not.toBeNull();
    await press(textarea!, { key: "Enter" });
    expect(spy.sends).toEqual([]);
    expect(reviewRequests).toBe(1);
    expect(mounted.container.textContent).toContain("Add a note to each quote before sending.");
  });

  test.each([false, true])(
    "annotation Enter returns to the composer with custom footer: %s",
    async (customFooter) => {
      await import("../src/components/timeline-annotations-dialog");
      const spy = { sends: [] as string[], pauses: 0, resumes: 0 };
      function Harness() {
        const [note, setNote] = useState("");
        return (
          <ChatComposer
            footer={
              customFooter ? (
                <Composer.Footer>
                  <Composer.SendButton />
                </Composer.Footer>
              ) : undefined
            }
            composer={{
              ...composer(spy),
              annotations: [
                {
                  id: "00000000-0000-4000-8000-000000000701",
                  quote: "beta",
                  note,
                  source: {
                    kind: "assistant_message",
                    eventId: "00000000-0000-4000-8000-000000000702",
                    eventType: "agent.message.completed",
                    sequence: 4,
                    turnId: "00000000-0000-4000-8000-000000000703",
                    startOffset: 0,
                    endOffset: 4,
                    contextBefore: "",
                    contextAfter: "",
                  },
                },
              ],
              annotationReviewTargetId: "00000000-0000-4000-8000-000000000701",
              updateAnnotation: (_id, next) => setNote(next),
              removeAnnotation: () => {},
            }}
          />
        );
      }
      mounted = await renderComponent(<Harness />);
      const input = mounted.container.querySelector<HTMLTextAreaElement>(
        'textarea[aria-label="Message the agent"]',
      )!;
      const note = document.body.querySelector<HTMLTextAreaElement>('textarea[aria-label="Note"]')!;
      expect(note).not.toBeNull();
      // Empty notes, multiline input and IME confirmation must not complete review.
      await press(note, {});
      expect(document.activeElement).toBe(note);
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set?.call(
          note,
          "Keep this constraint.",
        );
        note.dispatchEvent(new InputEvent("input", { bubbles: true }));
      });
      await press(note, { shiftKey: true });
      expect(document.activeElement).toBe(note);
      await press(note, { isComposing: true });
      expect(document.activeElement).toBe(note);
      await press(note, {});
      expect(document.body.querySelector("[data-og-annotation-review]")).toBeNull();
      expect(document.activeElement).toBe(input);
      expect(input.value).toBe("next prompt");
      expect(spy.sends).toEqual([]);

      const trigger = mounted.container.querySelector<HTMLButtonElement>(
        'button[aria-label="Review 1\u00a0annotation"]',
      )!;
      await act(async () => trigger.click());
      await act(async () =>
        document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })),
      );
      expect(document.body.querySelector("[data-og-annotation-review]")).toBeNull();
      expect(document.activeElement).toBe(trigger);
    },
  );

  test("a disabled send button can explain the exact route-level blocker", async () => {
    const spy = { sends: [] as string[], pauses: 0, resumes: 0 };
    const sendTitle =
      "This workspace-visible chat uses an Only me Variable Set. Confirm private credential use below before sending.";
    mounted = await renderComponent(
      <ChatComposer composer={{ ...composer(spy), canSend: false }} messages={{ sendTitle }} />,
    );
    const send = mounted.container.querySelector<HTMLButtonElement>(
      'button[aria-label="Send message"]',
    );
    expect(send?.disabled).toBe(true);
    expect(send?.getAttribute("data-og-tip")).toBe(sendTitle);
    await act(async () => send?.click());
    expect(spy.sends).toEqual([]);
  });

  test("inherited Pause names and links every blocker while keeping one primary Resume", async () => {
    const spy = { sends: [] as string[], pauses: 0, resumes: 0 };
    const parentId = "33333333-3333-4333-8333-333333333333";
    const workspaceBlocker = {
      kind: "workspace" as const,
      displayName: "Cloudgeni",
      actor: "Example User",
      reason: "Maintenance",
      changedAt: "2026-07-16T12:00:00.000Z",
      revision: 8,
    };
    const parentBlocker = {
      kind: "session" as const,
      sessionId: parentId,
      displayName: "Parent orchestrator",
      actor: null,
      reason: null,
      changedAt: null,
      revision: 9,
    };
    const paused: EffectiveSessionControl = {
      state: "paused",
      controlVersion: 9,
      controlEtag: "inherited-pause",
      directState: "active",
      primaryBlocker: parentBlocker,
      additionalBlockerCount: 1,
      blockers: [parentBlocker, workspaceBlocker],
      resumeOptions: [
        {
          scope: "selected",
          targetId: "22222222-2222-4222-8222-222222222222",
          selectedStateAfter: "active",
          impactCopy: "Resume this workstream",
        },
        {
          scope: "workspace",
          selectedStateAfter: "paused",
          remainingPrimaryBlocker: parentBlocker,
          impactCopy: "Resume workspace",
        },
      ],
      override: null,
      settlement: null,
    };
    mounted = await renderComponent(
      <ChatComposer
        composer={composer(spy)}
        effectiveControl={paused}
        controlLinks={{
          workspaceHref: "/workspaces/cloudgeni",
          sessionHref: (sessionId) => `/sessions/${sessionId}`,
        }}
      />,
    );

    expect(mounted.container.textContent).toContain("Paused by Parent orchestrator");
    await act(async () => {
      mounted?.container
        .querySelector<HTMLButtonElement>('button[aria-label="Show pause details"]')
        ?.click();
    });
    expect(
      mounted.container.querySelector<HTMLAnchorElement>(`a[href="/sessions/${parentId}"]`)
        ?.textContent,
    ).toBe("Parent orchestrator");
    expect(
      mounted.container.querySelector<HTMLAnchorElement>('a[href="/workspaces/cloudgeni"]')
        ?.textContent,
    ).toBe("Cloudgeni");
    expect(
      mounted.container.querySelectorAll('button[aria-label="Resume this workstream"]'),
    ).toHaveLength(1);
  });

  test("while it works with nothing typed, Send is Stop: it stops, never pauses, and the next message just sends", async () => {
    const spy = { sends: [] as string[], pauses: 0, resumes: 0, stops: 0 };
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
    const stop = () =>
      mounted!.container.querySelector<HTMLButtonElement>('button[aria-label="Stop"]');
    const pause = () =>
      mounted!.container.querySelector('button[aria-label="Pause this workstream"]');
    mounted = await renderComponent(
      <ChatComposer
        composer={{ ...emptyComposer(spy), working: false }}
        effectiveControl={active}
      />,
    );
    // Idle: Send, and neither Stop nor Pause.
    expect(stop()).toBeNull();
    expect(pause()).toBeNull();
    expect(mounted.container.querySelector('button[data-analytics-action="send"]')).not.toBeNull();

    await mounted.rerender(
      <ChatComposer
        composer={{ ...emptyComposer(spy), working: true }}
        effectiveControl={active}
      />,
    );
    expect(pause()).toBeNull();
    expect(stop()?.getAttribute("data-analytics-action")).toBe("stop");
    expect(stop()?.getAttribute("title")).toBe("Stop");
    expect(stop()?.hasAttribute("aria-keyshortcuts")).toBe(false);
    // One button: Stop takes Send's place, never a second button beside it.
    expect(mounted.container.querySelectorAll(".og-composer-actions button")).toHaveLength(1);
    expect(mounted.container.querySelector('button[data-analytics-action="send"]')).toBeNull();
    await act(async () => stop()?.click());
    expect(spy.stops).toBe(1);
    expect(spy.pauses).toBe(0);

    // Stopped: the chat is idle and active, with no Resume anywhere; the next
    // message is an ordinary send.
    await mounted.rerender(
      <ChatComposer composer={{ ...composer(spy), working: false }} effectiveControl={active} />,
    );
    expect(stop()).toBeNull();
    expect(
      mounted.container.querySelector('button[aria-label="Resume this workstream"]'),
    ).toBeNull();
    const textarea = mounted.container.querySelector("textarea")!;
    expect(textarea.getAttribute("placeholder")).toBe("Message the agent…");
    await press(textarea, {});
    expect(spy.sends).toEqual(["send"]);
  });

  test("an accepted Stop stays stopping until the chat stops working, then goes away", async () => {
    const spy = { sends: [] as string[], pauses: 0, resumes: 0, stops: 0 };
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
    const stop = () =>
      mounted!.container.querySelector<HTMLButtonElement>('button[aria-label="Stop"]');
    mounted = await renderComponent(
      <ChatComposer
        composer={{ ...emptyComposer(spy), working: true }}
        effectiveControl={active}
      />,
    );
    await act(async () => stop()?.click());
    expect(spy.stops).toBe(1);
    // The news that the run ended has not arrived yet: Stop does not come
    // back as if nothing happened, and pressing it again sends nothing.
    await mounted.rerender(
      <ChatComposer
        composer={{ ...emptyComposer(spy), working: true }}
        effectiveControl={active}
      />,
    );
    expect(stop()?.disabled).toBe(true);
    await act(async () => stop()?.click());
    expect(spy.stops).toBe(1);

    await mounted.rerender(
      <ChatComposer
        composer={{ ...emptyComposer(spy), working: false }}
        effectiveControl={active}
      />,
    );
    expect(stop()).toBeNull();
  });

  test("a Stop that was not accepted offers Stop again", async () => {
    const spy = { sends: [] as string[], pauses: 0, resumes: 0, stops: 0 };
    const stop = () =>
      mounted!.container.querySelector<HTMLButtonElement>('button[aria-label="Stop"]');
    const refused = { ...emptyComposer(spy), working: true, stop: async () => false };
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
    mounted = await renderComponent(<ChatComposer composer={refused} effectiveControl={active} />);
    await act(async () => stop()?.click());
    expect(stop()?.disabled).toBe(false);
  });

  test("a custom composer with its own send control keeps the standalone Stop", async () => {
    const spy = { sends: [] as string[], pauses: 0, resumes: 0, stops: 0 };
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
    function CustomComposer({
      state,
      librarySend,
    }: {
      state: ComposerState;
      librarySend: boolean;
    }) {
      const controller = Composer.useChatComposerController({
        delivery: state,
        draft: state,
        control: state,
        effectiveControl: active,
        runControl: "stop",
      });
      return (
        <Composer.Root controller={controller}>
          <Composer.Frame>
            <Composer.Surface>
              <Composer.Input />
              <Composer.Footer>
                <Composer.Actions>
                  <Composer.StopButton />
                  {librarySend ? (
                    <Composer.SendButton />
                  ) : (
                    <button type="button" data-host-send="">
                      Go
                    </button>
                  )}
                </Composer.Actions>
              </Composer.Footer>
            </Composer.Surface>
          </Composer.Frame>
        </Composer.Root>
      );
    }
    const stops = () => mounted!.container.querySelectorAll("[data-og-composer-stop]");
    const typed = { ...composer(spy), working: true };
    // Its own send control: Stop stays a separate button, even with a draft.
    mounted = await renderComponent(<CustomComposer state={typed} librarySend={false} />);
    expect(stops()).toHaveLength(1);
    await act(async () => (stops()[0] as HTMLButtonElement).click());
    expect(spy.stops).toBe(1);
    // Nothing working: no Stop.
    await mounted.rerender(
      <CustomComposer state={{ ...composer(spy), working: false }} librarySend={false} />,
    );
    expect(stops()).toHaveLength(0);
    // Beside the library Send, Send is the one Stop.
    await mounted.rerender(
      <CustomComposer state={{ ...emptyComposer(spy), working: true }} librarySend />,
    );
    expect(stops()).toHaveLength(1);
    expect(stops()[0]!.getAttribute("data-analytics-action")).toBe("stop");
    expect(mounted.container.querySelector("[data-host-send]")).toBeNull();
  });

  test("typing while it works turns Stop back into Send, which queues; clearing brings Stop back", async () => {
    const spy = { sends: [] as string[], pauses: 0, resumes: 0, stops: 0 };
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
    const stop = () => mounted!.container.querySelector('button[data-analytics-action="stop"]');
    const send = () =>
      mounted!.container.querySelector<HTMLButtonElement>('button[data-analytics-action="send"]');
    mounted = await renderComponent(
      <ChatComposer composer={{ ...composer(spy), working: true }} effectiveControl={active} />,
    );
    expect(stop()).toBeNull();
    expect(send()?.getAttribute("title")).toBe("Queue message (Enter); steer with Cmd/Ctrl+Enter");
    await act(async () => send()?.click());
    expect(spy.sends).toEqual(["send"]);
    expect(spy.stops).toBe(0);
    // Escape never stops, with or without a draft.
    const textarea = mounted.container.querySelector("textarea")!;
    await act(async () => {
      textarea.focus();
      textarea.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
      );
      await Promise.resolve();
    });
    expect(spy.stops).toBe(0);
    await mounted.rerender(
      <ChatComposer
        composer={{ ...emptyComposer(spy), working: true }}
        effectiveControl={active}
      />,
    );
    expect(send()).toBeNull();
    expect(stop()).not.toBeNull();
  });

  test("a pause applied elsewhere still shows the paused strip with Resume under Stop", async () => {
    const spy = { sends: [] as string[], pauses: 0, resumes: 0, stops: 0 };
    const blocker = {
      kind: "session" as const,
      sessionId: "22222222-2222-4222-8222-222222222222",
      displayName: "Paused here",
      actor: null,
      reason: null,
      changedAt: null,
      revision: 1,
    };
    const paused: EffectiveSessionControl = {
      state: "paused",
      controlVersion: 1,
      controlEtag: "paused",
      directState: "paused",
      primaryBlocker: blocker,
      additionalBlockerCount: 0,
      blockers: [blocker],
      resumeOptions: [],
      override: null,
      settlement: null,
    };
    mounted = await renderComponent(
      <ChatComposer composer={{ ...composer(spy), working: true }} effectiveControl={paused} />,
    );
    expect(mounted.container.querySelector('button[aria-label="Stop"]')).toBeNull();
    expect(
      mounted.container.querySelector('button[aria-label="Resume this workstream"]'),
    ).not.toBeNull();
  });

  test("a composer state without Stop keeps Pause behind Send as Stop", async () => {
    const spy = { sends: [] as string[], pauses: 0, resumes: 0 };
    mounted = await renderComponent(
      <ChatComposer
        composer={{ ...emptyComposer(spy), working: true }}
        running
        runControl="stop"
      />,
    );
    const stop = mounted.container.querySelector<HTMLButtonElement>('button[aria-label="Stop"]');
    expect(stop).not.toBeNull();
    await act(async () => stop?.click());
    expect(spy.pauses).toBe(1);
  });

  test("runControl none hides every run control", async () => {
    const spy = { sends: [] as string[], pauses: 0, resumes: 0 };
    mounted = await renderComponent(
      <ChatComposer
        composer={composer(spy)}
        runControl="none"
        running
        effectiveControl={{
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
        }}
      />,
    );
    expect(mounted.container.querySelector('button[aria-label="Stop"]')).toBeNull();
    expect(
      mounted.container.querySelector('button[aria-label="Pause this workstream"]'),
    ).toBeNull();
  });
});

describe("ChatComposer while the agent is idle", () => {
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
  const spy = () => ({ sends: [] as string[], pauses: 0, resumes: 0 });
  // These cover the Pause control (runControl="pause"); Stop lives in Send.
  const pauseButton = () =>
    mounted!.container.querySelector<HTMLButtonElement>(
      'button[data-analytics-action="pause"], button[data-analytics-action="stop"]',
    );
  const sendButton = () =>
    mounted!.container.querySelector<HTMLButtonElement>('button[data-analytics-action="send"]');
  const wait = async (ms: number) =>
    await act(async () => await new Promise((resolve) => setTimeout(resolve, ms)));

  test("nothing running: no Pause, no Queue or Steer, and Send just sends", async () => {
    const state = { ...composer(spy()), working: false, alternateSend: null };
    mounted = await renderComponent(
      <ChatComposer runControl="pause" composer={state} effectiveControl={active} />,
    );
    expect(pauseButton()).toBeNull();
    expect(mounted.container.querySelector("[data-og-composer-alternate-send]")).toBeNull();
    expect(sendButton()?.getAttribute("title")).toBe("Send message (Enter)");
    expect(sendButton()?.getAttribute("aria-label")).toBe("Send message");
  });

  test("while the agent works, Pause and the queue wording are offered", async () => {
    const state = { ...composer(spy()), working: true };
    mounted = await renderComponent(
      <ChatComposer runControl="pause" composer={state} effectiveControl={active} />,
    );
    expect(pauseButton()).not.toBeNull();
    expect(sendButton()?.getAttribute("title")).toBe(
      "Queue message (Enter); steer with Cmd/Ctrl+Enter",
    );
  });

  test("an idle conversation whose started work still runs keeps Pause, with plain Send", async () => {
    const state = { ...composer(spy()), working: false };
    mounted = await renderComponent(
      <ChatComposer runControl="pause" composer={state} effectiveControl={active} running />,
    );
    expect(pauseButton()).not.toBeNull();
    expect(sendButton()?.getAttribute("title")).toBe("Send message (Enter)");
  });

  test("a delivery that does not report working keeps the working controls", async () => {
    mounted = await renderComponent(
      <ChatComposer runControl="pause" composer={composer(spy())} effectiveControl={active} />,
    );
    expect(pauseButton()).not.toBeNull();
  });

  test("the switch to idle does not blink between a turn and the queued message after it", async () => {
    const base = composer(spy());
    // `working` as the chat page derives it: a queued prompt keeps it true,
    // so it only falls once the queue has already emptied.
    const render = (status: "running" | "idle", queued: number) => (
      <ChatComposer
        runControl="pause"
        composer={{
          ...base,
          working:
            promptSendDestination({ status, activeTurnId: null, queuedPrompts: queued }) ===
            "queue",
        }}
        effectiveControl={active}
        queuedAheadCount={queued}
      />
    );
    mounted = await renderComponent(render("running", 1));
    expect(pauseButton()).not.toBeNull();
    // The turn ends with a message queued, which is then admitted: the queue
    // empties before the next turn's running status arrives.
    await mounted.rerender(render("idle", 1));
    expect(pauseButton()).not.toBeNull();
    await mounted.rerender(render("idle", 0));
    expect(pauseButton()).not.toBeNull();
    await wait(200);
    await mounted.rerender(render("running", 0));
    expect(pauseButton()).not.toBeNull();
    await wait(1_100);
    expect(pauseButton()).not.toBeNull();
    // Done for real, with nothing queued: Pause leaves with the work.
    await mounted.rerender(render("idle", 0));
    expect(pauseButton()).toBeNull();
    expect(sendButton()?.getAttribute("title")).toBe("Send message (Enter)");
  });

  test("a finished turn with nothing queued drops Pause at once, never beside Done", async () => {
    const base = composer(spy());
    const render = (working: boolean) => (
      <ChatComposer
        runControl="pause"
        composer={{ ...base, working }}
        effectiveControl={active}
        running={working}
      />
    );
    mounted = await renderComponent(render(true));
    expect(pauseButton()).not.toBeNull();
    // The header says Done in this same render: Pause must not linger.
    await mounted.rerender(render(false));
    expect(pauseButton()).toBeNull();
  });

  test("Pause's room stays in the controls while it is hidden, so the row never changes width", async () => {
    const slot = () =>
      mounted!.container.querySelector<HTMLElement>("[data-og-composer-pause-slot]");
    const controls = () => mounted!.container.querySelector<HTMLElement>(".og-composer-controls");
    const boxOf = (element: Element | null) =>
      (element?.className ?? "")
        .split(/\s+/)
        .filter((name) =>
          /^(?:pointer-coarse:)?size-|^og-composer-pause-yields$|^max-sm:hidden$/.test(name),
        )
        .sort();
    const base = composer(spy());
    const render = (state: ComposerState, control = active) => (
      <ChatComposer
        runControl="pause"
        composer={state}
        effectiveControl={control}
        controlsStart={<span data-model-controls="">Model</span>}
      />
    );
    // Idle with an empty draft: no Pause, but its box keeps its room at the
    // end of the controls, invisible and hidden from assistive technology.
    const empty = { ...base, value: "", hasDraftContent: () => false, canSend: false };
    mounted = await renderComponent(render({ ...empty, working: false }));
    expect(pauseButton()).toBeNull();
    expect(slot()).not.toBeNull();
    expect(slot()?.getAttribute("aria-hidden")).toBe("true");
    expect(slot()?.className).toContain("invisible");
    expect(controls()?.lastElementChild).toBe(slot());
    const idleBox = boxOf(slot());
    // Working: Pause takes the same box in the actions and the room is released.
    await mounted.rerender(render({ ...empty, working: true }));
    expect(slot()).toBeNull();
    expect(boxOf(pauseButton())).toEqual(idleBox);
    // With a draft, both step aside on narrow composers the same way.
    await mounted.rerender(render({ ...base, working: true }));
    const draftBox = boxOf(pauseButton());
    expect(draftBox).toContain("og-composer-pause-yields");
    await mounted.rerender(render({ ...base, working: false }));
    await wait(1_100);
    expect(pauseButton()).toBeNull();
    expect(boxOf(slot())).toEqual(draftBox);
    // Paused (Pause is never offered there) or without control: no room either.
    await mounted.rerender(render({ ...base, working: false }, { ...active, state: "paused" }));
    expect(slot()).toBeNull();
    await mounted.rerender(
      <ChatComposer
        runControl="pause"
        composer={{ ...base, working: false }}
        controlsStart={<span>Model</span>}
      />,
    );
    expect(slot()).toBeNull();
  });

  test("a custom composer from the public parts keeps one row width when idle and working", async () => {
    const box = (element: Element | null) =>
      (element?.className ?? "")
        .split(/\s+/)
        .filter((name) => /^(?:pointer-coarse:)?size-/.test(name))
        .sort();
    function CustomComposer({ state }: { state: ComposerState }) {
      const controller = Composer.useChatComposerController({
        delivery: state,
        draft: state,
        control: state,
        effectiveControl: active,
        runControl: "pause",
      });
      return (
        <Composer.Root controller={controller}>
          <Composer.Frame>
            <Composer.Surface>
              <Composer.Input />
              <Composer.Footer>
                <Composer.Controls>
                  <span data-model-controls="">Model</span>
                  <Composer.PauseButtonSlot />
                </Composer.Controls>
                <Composer.Actions>
                  <Composer.PauseButton />
                  <Composer.StopButton />
                  <Composer.SendButton />
                </Composer.Actions>
              </Composer.Footer>
            </Composer.Surface>
          </Composer.Frame>
        </Composer.Root>
      );
    }
    const slot = () => mounted!.container.querySelector("[data-og-composer-pause-slot]");
    const row = () =>
      [slot(), pauseButton()]
        .filter((element): element is HTMLElement => element !== null)
        .map((element) => box(element));
    const empty = {
      ...composer(spy()),
      value: "",
      hasDraftContent: () => false,
      canSend: false,
    };
    // Idle: Pause is hidden and the slot keeps exactly one Pause-sized box.
    mounted = await renderComponent(<CustomComposer state={{ ...empty, working: false }} />);
    expect(pauseButton()).toBeNull();
    expect(slot()?.getAttribute("aria-hidden")).toBe("true");
    const idle = row();
    expect(idle).toHaveLength(1);
    expect(idle[0]!.length).toBeGreaterThan(0);
    // Working: Pause shows in the same box and the slot gives its room back.
    await mounted.rerender(<CustomComposer state={{ ...empty, working: true }} />);
    expect(slot()).toBeNull();
    expect(row()).toEqual(idle);
  });

  test("at the turn's end Steer, Send's queue wording and Pause leave together", async () => {
    const base = composer(spy());
    const render = (working: boolean) => (
      <ChatComposer
        runControl="pause"
        composer={{
          ...base,
          working,
          alternateSend: working ? "steer" : null,
          sendAlternate: async () => true,
        }}
        effectiveControl={active}
      />
    );
    const alternate = () => mounted!.container.querySelector("[data-og-composer-alternate-send]");
    mounted = await renderComponent(render(true));
    expect(alternate()).not.toBeNull();
    expect(sendButton()?.getAttribute("title")).toBe(
      "Queue message (Enter); steer with Cmd/Ctrl+Enter",
    );
    await mounted.rerender(render(false));
    expect(alternate()).toBeNull();
    expect(sendButton()?.getAttribute("title")).toBe("Send message (Enter)");
    // Nothing is queued, so Pause leaves with them.
    expect(pauseButton()).toBeNull();
    // A host that reports a Steer choice while idle does not get it shown.
    await mounted.rerender(
      <ChatComposer
        runControl="pause"
        composer={{
          ...base,
          working: false,
          alternateSend: "steer",
          sendAlternate: async () => true,
        }}
        effectiveControl={active}
      />,
    );
    expect(alternate()).toBeNull();
  });

  test("an idle conversation with a pending wake keeps Pause, with plain Send", async () => {
    // The session route passes `running` while a timed wait or an automation
    // can still wake the session; with nothing pending it shows only Send.
    const state = { ...composer(spy()), working: false, alternateSend: null };
    mounted = await renderComponent(
      <ChatComposer runControl="pause" composer={state} effectiveControl={active} running />,
    );
    expect(pauseButton()).not.toBeNull();
    expect(mounted.container.querySelector("[data-og-composer-pause-slot]")).toBeNull();
    expect(sendButton()?.getAttribute("title")).toBe("Send message (Enter)");
  });
});

describe("Return on a phone's screen keyboard", () => {
  const realMatchMedia = window.matchMedia;
  const realViewport = Object.getOwnPropertyDescriptor(window, "visualViewport");
  afterEach(() => {
    window.matchMedia = realMatchMedia;
    if (realViewport) Object.defineProperty(window, "visualViewport", realViewport);
    else delete (window as { visualViewport?: unknown }).visualViewport;
  });
  /** The visible page height: a screen keyboard takes about 300px of it. */
  function viewport(keyboardHeight: number) {
    Object.defineProperty(window, "visualViewport", {
      configurable: true,
      value: { height: window.innerHeight - keyboardHeight, scale: 1 },
    });
  }
  // Touch only (a phone): no pointer is fine. A computer, or a tablet with a
  // trackpad, has a fine pointer.
  function pointers(primary: "coarse" | "fine", anyFine: boolean) {
    window.matchMedia = ((query: string) => ({
      matches:
        query === "(pointer: coarse)"
          ? primary === "coarse"
          : query === "(any-pointer: fine)"
            ? anyFine
            : false,
      media: query,
      addEventListener: () => {},
      removeEventListener: () => {},
      addListener: () => {},
      removeListener: () => {},
    })) as unknown as typeof window.matchMedia;
  }
  async function enter(
    init: KeyboardEventInit,
    keysBefore: string[] = [],
  ): Promise<{ sends: string[]; prevented: boolean }> {
    const spy = { sends: [] as string[], pauses: 0, resumes: 0 };
    mounted = await renderComponent(<ChatComposer composer={composer(spy)} />);
    const textarea = mounted.container.querySelector("textarea")!;
    const event = new KeyboardEvent("keydown", {
      key: "Enter",
      bubbles: true,
      cancelable: true,
      ...init,
    });
    await act(async () => {
      textarea.focus();
      for (const key of keysBefore) {
        textarea.dispatchEvent(
          new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }),
        );
      }
      textarea.dispatchEvent(event);
      await Promise.resolve();
    });
    await mounted.unmount();
    mounted = null;
    return { sends: spy.sends, prevented: event.defaultPrevented };
  }

  test("adds a new line on a phone; the send button sends", async () => {
    pointers("coarse", false);
    expect(await enter({})).toEqual({ sends: [], prevented: false });
    // A hardware keyboard's Cmd/Ctrl+Enter still sends (the other way).
    expect((await enter({ metaKey: true })).sends).toEqual(["steer"]);
  });

  test("sends on a computer and on a tablet with a trackpad", async () => {
    pointers("fine", true);
    expect(await enter({})).toEqual({ sends: ["send"], prevented: true });
    pointers("coarse", true);
    expect(await enter({})).toEqual({ sends: ["send"], prevented: true });
    // Shift+Enter is a new line everywhere.
    pointers("fine", true);
    expect(await enter({ shiftKey: true })).toEqual({ sends: [], prevented: false });
  });

  test("on a touch-only tablet, a hardware keyboard keeps Enter to send", async () => {
    pointers("coarse", false);
    // The screen keyboard shows: Return adds a new line.
    viewport(300);
    expect(await enter({})).toEqual({ sends: [], prevented: false });
    // A keyboard case: no screen keyboard, only a shortcut bar at most.
    viewport(55);
    expect(await enter({})).toEqual({ sends: ["send"], prevented: true });
  });

  test("a screen keyboard that shrinks the whole page (an app's web view) still adds a new line", async () => {
    pointers("coarse", false);
    const fullHeight = window.innerHeight;
    viewport(0);
    expect(await enter({})).toEqual({ sends: ["send"], prevented: true });
    // `interactive-widget=resizes-content`: the keyboard shrinks both heights.
    Object.defineProperty(window, "innerHeight", { configurable: true, value: fullHeight - 300 });
    try {
      viewport(0);
      expect(await enter({})).toEqual({ sends: [], prevented: false });
    } finally {
      Object.defineProperty(window, "innerHeight", { configurable: true, value: fullHeight });
    }
  });

  test("a shorter page at the same width defers to a hardware key; a new width is not guessed", async () => {
    pointers("coarse", false);
    const fullHeight = window.innerHeight;
    const fullWidth = window.innerWidth;
    const resize = (width: number, height: number) => {
      Object.defineProperty(window, "innerWidth", { configurable: true, value: width });
      Object.defineProperty(window, "innerHeight", { configurable: true, value: height });
      viewport(0);
    };
    try {
      resize(fullWidth, fullHeight);
      expect(await enter({})).toEqual({ sends: ["send"], prevented: true });
      // Split screen on a tablet with a keyboard case: shorter, and it sent an arrow key.
      resize(fullWidth, fullHeight - 300);
      expect(await enter({}, ["ArrowLeft"])).toEqual({ sends: ["send"], prevented: true });
      // Turned sideways with a web view's keyboard already up: this width was
      // never seen without it, so Return adds a new line, as on any phone.
      const sideways = async () => {
        const spy = { sends: [] as string[], pauses: 0, resumes: 0 };
        mounted = await renderComponent(<ChatComposer composer={composer(spy)} />);
        const textarea = mounted.container.querySelector("textarea")!;
        const event = new KeyboardEvent("keydown", {
          key: "Enter",
          bubbles: true,
          cancelable: true,
        });
        await act(async () => {
          textarea.focus();
          resize(fullHeight, fullWidth - 300);
          textarea.dispatchEvent(event);
          await Promise.resolve();
        });
        await mounted.unmount();
        mounted = null;
        return { sends: spy.sends, prevented: event.defaultPrevented };
      };
      expect(await sideways()).toEqual({ sends: [], prevented: false });
    } finally {
      resize(fullWidth, fullHeight);
    }
  });

  test("a hardware key counts only until the page changes height, as when a screen keyboard rises", async () => {
    pointers("coarse", false);
    const fullHeight = window.innerHeight;
    const resize = (height: number) => {
      Object.defineProperty(window, "innerHeight", { configurable: true, value: height });
      viewport(0);
    };
    const spy = { sends: [] as string[], pauses: 0, resumes: 0 };
    try {
      resize(fullHeight);
      mounted = await renderComponent(<ChatComposer composer={composer(spy)} />);
      const textarea = mounted.container.querySelector("textarea")!;
      const pressKey = async (key: string) => {
        const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true });
        await act(async () => {
          textarea.dispatchEvent(event);
          await Promise.resolve();
        });
        return event.defaultPrevented;
      };
      await act(async () => textarea.focus());
      // A split screen with a Bluetooth keyboard: shorter, and an arrow key.
      resize(fullHeight - 200);
      await pressKey("ArrowLeft");
      expect(await pressKey("Enter")).toBe(true);
      expect(spy.sends).toEqual(["send"]);
      // The keyboard is put away and the screen keyboard shrinks the page more.
      resize(fullHeight - 500);
      expect(await pressKey("Enter")).toBe(false);
      expect(spy.sends).toEqual(["send"]);
    } finally {
      await mounted?.unmount();
      mounted = null;
      resize(fullHeight);
    }
  });

  test("where the screen keyboard can't be measured, a key only hardware sends switches Enter to send", async () => {
    pointers("coarse", false);
    delete (window as { visualViewport?: unknown }).visualViewport;
    expect(await enter({}, ["a"])).toEqual({ sends: [], prevented: false });
    expect(await enter({}, ["ArrowLeft"])).toEqual({ sends: ["send"], prevented: true });
    expect(isHardwareKeyboardKey({ key: "Tab" })).toBe(false);
    expect(isHardwareKeyboardKey({ key: "z", ctrlKey: true })).toBe(true);
  });

  test("composerKeySubmitMode", () => {
    expect(composerKeySubmitMode({ key: "Enter", shiftKey: false }, false)).toBe("queue");
    expect(composerKeySubmitMode({ key: "Enter", shiftKey: false }, true)).toBeNull();
    expect(composerKeySubmitMode({ key: "Enter", shiftKey: false, ctrlKey: true }, true)).toBe(
      "steer",
    );
    expect(composerKeySubmitMode({ key: "a", shiftKey: false }, false)).toBeNull();
  });
});

describe("the main button on an empty composer", () => {
  test("Send keeps its place until a voice control is on screen, then steps aside for it", async () => {
    const spy = { sends: [] as string[], pauses: 0, resumes: 0 };
    const idle = { ...emptyComposer(spy), working: false };
    const send = () =>
      mounted!.container.querySelector<HTMLButtonElement>('button[data-analytics-action="send"]');
    // Voice not shown yet (its models load, or none exists here): a disabled Send holds the place.
    mounted = await renderComponent(<ChatComposer composer={idle} idleAction={null} />);
    expect(send()).not.toBeNull();
    expect(send()!.disabled).toBe(true);
    expect(send()!.className).toContain("[&:is(.og-realtime-control~*)]:hidden");
    // Voice on screen in the same composer: it is the main button, and Send's CSS hides it.
    await mounted.rerender(
      <ChatComposer
        composer={idle}
        idleAction={<div className="og-realtime-control" data-testid="voice" />}
      />,
    );
    expect(mounted.container.querySelector('[data-testid="voice"]')).not.toBeNull();
    // The CSS rule matches: voice is a preceding sibling of Send.
    expect(
      mounted.container.querySelector(
        '.og-realtime-control ~ button[data-analytics-action="send"]',
      ),
    ).not.toBeNull();
    // Typing: Send is the main button with no hide rule.
    await mounted.rerender(
      <ChatComposer composer={{ ...composer(spy), working: false }} idleAction={null} />,
    );
    expect(send()!.className).not.toContain("og-realtime-control");
  });
});
