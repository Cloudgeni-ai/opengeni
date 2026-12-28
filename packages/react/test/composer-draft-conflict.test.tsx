import type { ChatClient } from "@opengeni/sdk";
/* ----------------------------------------------------------------------------
   "Draft changed" (409 DRAFT_CHANGED) on a composer draft save.

   - Send wins: an explicit Send delivers what is in the box exactly once and
     is never refused because of the draft. The server clears the draft only
     while it still holds what was sent; a newer draft from another device
     stays and the composer shows it.
   - One tab can fall behind its own writes (a save whose reply is lost, a
     save that lands after the composer remounted). That is not "another
     tab": autosave catches up silently.
   - Typing over another device's edit saves on top of it (latest typing
     wins), with nothing to choose.
   -------------------------------------------------------------------------- */
import { beforeEach, describe, expect, test } from "bun:test";
import {
  OpenGeniApiError,
  type ComposerDraft,
  type SessionEvent,
  type WorkspaceDraftsChangedEvent,
} from "@opengeni/sdk";
import { useMemo } from "react";

import { forgetAllComposerOperations } from "../src/hooks/use-composer/operation-memory";
import { useComposer } from "../src/hooks/use-composer";
import { type ComposerControllerState } from "../src/hooks/use-composer/types";
import { OpenGeniContext, type OpenGeniContextValue } from "../src/session-context";
import { fakeClient, fakeTurn, WORKSPACE_ID } from "./fake-client";
import { actRun, flush, registerDom, renderComponent, renderHook } from "./render-hook";

registerDom({ clock: "real" });

let sessionId = crypto.randomUUID();
beforeEach(() => {
  sessionId = crypto.randomUUID();
});

function draftChanged(): OpenGeniApiError {
  return new OpenGeniApiError(
    409,
    JSON.stringify({ code: "DRAFT_CHANGED", message: "Composer draft changed" }),
    { mutation: true },
  );
}

/** The server's one draft slot: saves are fenced on its revision; Send is not. */
function draftServer() {
  const slot = { revision: 1, text: "" };
  const saves: string[] = [];
  const delivered: string[] = [];
  const submits: { clientEventId: string | undefined; expectedDraftRevision: number }[] = [];
  let loseNextSaveReply = false;
  let failSaves = false;
  let failNextSubmit = false;
  let refuseNextSubmit = false;
  let loseNextSubmitReply: { landed: boolean } | null = null;
  let dropNextSave = false;
  let holdNextSave: Promise<void> | null = null;
  let holdNextRead: Promise<void> | null = null;
  let holdNextSubmit: Promise<void> | null = null;
  let beforeSubmit: (() => void) | null = null;
  let sequence = 0;
  let reads = 0;
  const base = fakeClient({});
  const read = async (): Promise<ComposerDraft> => ({
    ...(await base.getComposerDraft(WORKSPACE_ID, sessionId)),
    revision: slot.revision,
    text: slot.text,
  });
  const client = fakeClient({
    getComposerDraft: async () => {
      reads += 1;
      // What the server held when the read arrived, however late the reply.
      const snapshot = await read();
      const held = holdNextRead;
      holdNextRead = null;
      if (held) await held;
      return snapshot;
    },
    saveComposerDraft: async (_workspaceId, _sessionId, request) => {
      const held = holdNextSave;
      holdNextSave = null;
      if (held) await held;
      if (dropNextSave) {
        dropNextSave = false;
        // Offline: the save never reached the server.
        throw new OpenGeniApiError(0, "", {
          code: "network_error",
          retryable: true,
          outcomeUnknown: true,
          mutation: true,
        });
      }
      if (failSaves) {
        saves.push(`${request.expectedRevision} ${request.text}: refused`);
        throw draftChanged();
      }
      if (request.expectedRevision !== slot.revision) {
        saves.push(`${request.expectedRevision} ${request.text}: draft changed`);
        throw draftChanged();
      }
      slot.revision += 1;
      slot.text = request.text;
      saves.push(`${request.expectedRevision} ${request.text}`);
      if (loseNextSaveReply) {
        loseNextSaveReply = false;
        // Committed, but the reply never reached the page.
        throw new OpenGeniApiError(0, "", {
          code: "network_error",
          retryable: true,
          outcomeUnknown: true,
          mutation: true,
        });
      }
      return await read();
    },
    submitComposerDraft: async (_workspaceId, _sessionId, request) => {
      const held = holdNextSubmit;
      holdNextSubmit = null;
      if (held) await held;
      beforeSubmit?.();
      beforeSubmit = null;
      submits.push({
        clientEventId: request.clientEventId,
        expectedDraftRevision: request.expectedDraftRevision,
      });
      if (failNextSubmit) {
        failNextSubmit = false;
        // Opengeni is updating: nothing was accepted, and the send is retried.
        throw new OpenGeniApiError(503, JSON.stringify({ message: "Updating" }), {
          mutation: true,
        });
      }
      if (refuseNextSubmit) {
        refuseNextSubmit = false;
        // Refused for good: nothing was accepted and nothing is retried.
        throw new OpenGeniApiError(
          422,
          JSON.stringify({ code: "invalid_request", message: "Not accepted" }),
          { mutation: true },
        );
      }
      const lose = loseNextSubmitReply;
      loseNextSubmitReply = null;
      const lostReply = () =>
        new OpenGeniApiError(0, "", {
          code: "network_error",
          retryable: true,
          outcomeUnknown: true,
          mutation: true,
        });
      // The connection dropped before the request reached the server.
      if (lose && !lose.landed) throw lostReply();
      // Clear the draft only while it still holds what was sent.
      if (request.expectedDraftRevision === slot.revision || request.text === slot.text) {
        slot.revision += 1;
        slot.text = "";
      }
      delivered.push(request.text);
      // Accepted, but the reply never reached the page.
      if (lose) throw lostReply();
      const accepted = {
        id: crypto.randomUUID(),
        workspaceId: WORKSPACE_ID,
        sessionId,
        sequence: ++sequence,
        type: "user.message",
        payload: { text: request.text },
        clientEventId: request.clientEventId ?? null,
        occurredAt: new Date().toISOString(),
      } as SessionEvent;
      const turn = fakeTurn({ prompt: request.text });
      return {
        accepted,
        turn,
        draft: await read(),
        receipt: {
          id: crypto.randomUUID(),
          action: "prompt.send",
          operationKey: request.clientEventId ?? crypto.randomUUID(),
          targetSessionId: sessionId,
          targetTurnId: turn.id,
          appliedControlRevision: null,
          appliedQueueVersion: null,
          appliedTurnVersion: null,
          appliedDraftRevision: slot.revision,
          createdAt: new Date().toISOString(),
        },
        routing: "accepted_for_execution",
        interruptionCount: 0,
        replay: false,
      };
    },
  });
  return {
    client,
    slot,
    saves,
    delivered,
    submits,
    /** How many times the draft was read. */
    reads: () => reads,
    /** Another tab (or device) of the same person edits the draft. */
    otherTabWrites(text: string) {
      slot.revision += 1;
      slot.text = text;
    },
    loseNextSaveReply() {
      loseNextSaveReply = true;
    },
    /** Every save is refused, as when another device keeps writing. */
    failSaves() {
      failSaves = true;
    },
    /** Runs just before the server accepts the next Send. */
    beforeSubmit(run: () => void) {
      beforeSubmit = run;
    },
    holdNextSave(): () => void {
      let release!: () => void;
      holdNextSave = new Promise<void>((resolve) => {
        release = resolve;
      });
      return release;
    },
    holdNextRead(): () => void {
      let release!: () => void;
      holdNextRead = new Promise<void>((resolve) => {
        release = resolve;
      });
      return release;
    },
    holdNextSubmit(): () => void {
      let release!: () => void;
      holdNextSubmit = new Promise<void>((resolve) => {
        release = resolve;
      });
      return release;
    },
    failNextSubmit() {
      failNextSubmit = true;
    },
    refuseNextSubmit() {
      refuseNextSubmit = true;
    },
    /** The next Send gets no reply; `landed` says whether the server took it. */
    loseNextSubmitReply(landed: boolean) {
      loseNextSubmitReply = { landed };
    },
    /** The next draft save never reaches the server. */
    dropNextSave() {
      dropNextSave = true;
    },
  };
}

async function until(condition: () => boolean): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (!condition() && Date.now() < deadline) await flush(10);
  await flush(20);
}

function mount(server: ReturnType<typeof draftServer>) {
  return renderHook(
    () => useComposer(sessionId, { client: server.client, workspaceId: WORKSPACE_ID }),
    undefined,
  );
}

/** A composer under a host that delivers "your drafts changed" hints. */
async function mountFollowing(server: ReturnType<typeof draftServer>) {
  const result: { current: ComposerControllerState | null } = { current: null };
  function Composer() {
    result.current = useComposer(sessionId, {
      client: server.client,
      workspaceId: WORKSPACE_ID,
    });
    return null;
  }
  function Harness({ event }: { event: WorkspaceDraftsChangedEvent | null }) {
    const value = useMemo<OpenGeniContextValue<ChatClient>>(
      () => ({
        client: server.client,
        workspaceId: WORKSPACE_ID,
        workspaceControlEvent: null,
        workspaceControlConnectionState: "live",
        workspaceInteractionEvent: null,
        workspaceInteractionConnectionState: "live",
        workspaceDraftsEvent: event,
        registerSessionReconciler: () => () => {},
        reconcileSession: async () => {},
      }),
      [event],
    );
    return (
      <OpenGeniContext.Provider value={value}>
        <Composer />
      </OpenGeniContext.Provider>
    );
  }
  const mounted = await renderComponent(<Harness event={null} />);
  return {
    result,
    /** The hint carries no text: the composer re-reads its own draft. */
    hint: async () =>
      await mounted.rerender(
        <Harness
          event={{
            type: "workspace.drafts.changed",
            workspaceId: WORKSPACE_ID,
            sessionIds: [sessionId],
            newSession: false,
          }}
        />,
      ),
    unmount: mounted.unmount,
  };
}

describe("composer draft changed", () => {
  test("Send after another tab changed the draft delivers the sender's text once", async () => {
    const server = draftServer();
    const hook = await mount(server);
    try {
      await flush(20);
      await actRun(() => hook.result.current.setValue("draft"));
      await until(() => server.slot.text === "draft");
      await actRun(() => hook.result.current.setValue("what I send"));
      server.otherTabWrites("from the other tab");
      await actRun(async () => {
        await hook.result.current.send();
      });
      await until(() => server.delivered.length > 0);

      expect(server.delivered).toEqual(["what I send"]);
      // Send saved nothing first, so never over the other tab's newer draft:
      // it stays, and shows.
      expect(server.saves).toEqual(["1 draft"]);
      expect(server.slot.text).toBe("from the other tab");
      await until(() => hook.result.current.value === "from the other tab");
      expect(hook.result.current.value).toBe("from the other tab");
      expect(hook.result.current.draftConflict).toBeNull();
      expect(hook.result.current.error).toBeNull();
      expect(
        (hook.result.current.optimisticMessages ?? []).filter(
          (message) => message.state === "failed",
        ),
      ).toEqual([]);
    } finally {
      await hook.unmount();
    }
  });

  test("Send whose text is already saved at a newer revision just sends it", async () => {
    const server = draftServer();
    const hook = await mount(server);
    try {
      await flush(20);
      await actRun(() => hook.result.current.setValue("same text"));
      // The same text arrives at a newer revision this page does not know.
      server.otherTabWrites("same text");
      await actRun(async () => {
        await hook.result.current.send();
      });
      await until(() => server.delivered.length > 0);

      expect(server.delivered).toEqual(["same text"]);
      // Nothing is saved first; the server clears the draft holding the sent text.
      expect(server.saves).toEqual([]);
      expect(server.slot.text).toBe("");
      expect(hook.result.current.draftConflict).toBeNull();
      expect(hook.result.current.error).toBeNull();
      expect(
        (hook.result.current.optimisticMessages ?? []).filter(
          (message) => message.state === "failed",
        ),
      ).toEqual([]);
    } finally {
      await hook.unmount();
    }
  });

  test("a save whose reply was lost is this tab's own write, not another tab", async () => {
    const server = draftServer();
    const hook = await mount(server);
    try {
      await flush(20);
      server.loseNextSaveReply();
      await actRun(() => hook.result.current.setValue("hello"));
      await until(() => server.slot.text === "hello");
      await flush(50);
      await actRun(() => hook.result.current.setValue("hello world"));
      await until(() => server.slot.text === "hello world");

      expect(server.saves).toEqual(["1 hello", "1 hello world: draft changed", "2 hello world"]);
      expect(hook.result.current.draftConflict).toBeNull();
      expect(hook.result.current.draft?.revision).toBe(3);

      await actRun(async () => {
        await hook.result.current.send();
      });
      await until(() => server.delivered.length > 0);
      expect(server.delivered).toEqual(["hello world"]);
    } finally {
      await hook.unmount();
    }
  });

  test("Send saves over this tab's own write whose reply was lost, then clears the draft", async () => {
    const server = draftServer();
    const hook = await mount(server);
    try {
      await flush(20);
      server.loseNextSaveReply();
      await actRun(() => hook.result.current.setValue("hello"));
      await until(() => server.slot.text === "hello");
      await flush(50);
      // Sent before autosave catches up: the newer draft is this tab's own.
      await actRun(() => hook.result.current.setValue("hello world"));
      await actRun(async () => {
        await hook.result.current.send();
      });
      await until(() => server.delivered.length > 0);

      expect(server.delivered).toEqual(["hello world"]);
      expect(server.saves).toEqual(["1 hello", "1 hello world: draft changed", "2 hello world"]);
      expect(server.slot.text).toBe("");
    } finally {
      await hook.unmount();
    }
  });

  test("a save landing after the composer remounted is this tab's own write", async () => {
    const server = draftServer();
    const first = await mount(server);
    await flush(20);
    const release = server.holdNextSave();
    await actRun(() => first.result.current.setValue("typed before leaving"));
    // Past the autosave delay: the save is now on the wire, held by the server.
    await flush(600);
    // The person leaves the chat and comes back while that save is in flight:
    // the new composer reads the draft before the old save commits.
    await first.unmount();
    const second = await mount(server);
    try {
      await flush(20);
      expect(second.result.current.draft?.revision).toBe(1);
      release();
      await until(() => server.slot.text === "typed before leaving");
      await actRun(() => second.result.current.setValue("typed after coming back"));
      await until(() => server.slot.text === "typed after coming back");

      expect(second.result.current.draftConflict).toBeNull();
      expect(second.result.current.error).toBeNull();
    } finally {
      await second.unmount();
    }
  });

  test("typing over another device's edit saves on top of it, with nothing to choose", async () => {
    const server = draftServer();
    const hook = await mount(server);
    try {
      await flush(20);
      server.otherTabWrites("theirs");
      await actRun(() => hook.result.current.setValue("mine"));
      // The latest typing wins: the save moves onto the newer revision.
      await until(() => server.slot.text === "mine");
      expect(hook.result.current.draftConflict).toBeNull();
      expect(hook.result.current.error).toBeNull();
      expect(hook.result.current.value).toBe("mine");
    } finally {
      await hook.unmount();
    }
  });

  test("Send goes through even when the pre-send save is refused", async () => {
    const server = draftServer();
    const hook = await mount(server);
    try {
      await flush(20);
      server.failSaves();
      await actRun(() => hook.result.current.setValue("send me anyway"));
      await actRun(async () => {
        await hook.result.current.send();
      });
      await until(() => server.delivered.length > 0);

      expect(server.delivered).toEqual(["send me anyway"]);
      expect(hook.result.current.draftConflict).toBeNull();
      expect(hook.result.current.error).toBeNull();
      expect(
        (hook.result.current.optimisticMessages ?? []).filter(
          (message) => message.state === "failed",
        ),
      ).toEqual([]);
    } finally {
      await hook.unmount();
    }
  });

  test("after Send, a newer draft from another device stays and is shown", async () => {
    const server = draftServer();
    const hook = await mount(server);
    try {
      await flush(20);
      await actRun(() => hook.result.current.setValue("first message"));
      await until(() => server.slot.text === "first message");
      // Another device types its next message while this Send is on the wire.
      server.beforeSubmit(() => server.otherTabWrites("typed on my phone"));
      await actRun(async () => {
        await hook.result.current.send();
      });
      await until(() => server.delivered.length > 0);
      await until(() => hook.result.current.value === "typed on my phone");

      expect(server.delivered).toEqual(["first message"]);
      expect(server.slot.text).toBe("typed on my phone");
      expect(hook.result.current.value).toBe("typed on my phone");
      expect(hook.result.current.draftConflict).toBeNull();
      expect(hook.result.current.error).toBeNull();
    } finally {
      await hook.unmount();
    }
  });

  test("a composer nobody is typing in follows the person's other device live", async () => {
    const server = draftServer();
    const mounted = await mountFollowing(server);
    const { result } = mounted;
    try {
      await flush(20);
      server.otherTabWrites("typed on my laptop");
      await mounted.hint();
      await until(() => result.current?.value === "typed on my laptop");
      expect(result.current?.value).toBe("typed on my laptop");
      expect(result.current?.draft?.revision).toBe(server.slot.revision);
      expect(result.current?.draftConflict).toBeNull();
    } finally {
      await mounted.unmount();
    }
  });

  test("a change announced while the draft is being read is read again, not missed", async () => {
    const server = draftServer();
    const mounted = await mountFollowing(server);
    const { result } = mounted;
    try {
      await flush(20);
      // A read starts, and answers with the draft as it was then.
      const release = server.holdNextRead();
      await mounted.hint();
      await flush(20);
      // Meanwhile the other device saves and its hint arrives.
      server.otherTabWrites("typed on my laptop");
      await mounted.hint();
      release();
      await until(() => result.current?.value === "typed on my laptop");
      expect(result.current?.value).toBe("typed on my laptop");
      expect(result.current?.draft?.revision).toBe(server.slot.revision);
    } finally {
      await mounted.unmount();
    }
  });

  test("a retried Send repeats its first attempt exactly, even after the draft moved on", async () => {
    const server = draftServer();
    const mounted = await mountFollowing(server);
    const { result } = mounted;
    try {
      await flush(20);
      await actRun(() => result.current!.setValue("deploy it"));
      await until(() => server.slot.text === "deploy it");
      server.failNextSubmit();
      await actRun(async () => {
        await result.current!.send();
      });
      await until(() => server.submits.length === 1);
      // While the send waits to be retried, the person's laptop saves a new draft.
      server.otherTabWrites("next thought");
      await mounted.hint();
      await until(() => result.current?.draft?.revision === server.slot.revision);
      await until(() => server.delivered.length > 0);

      expect(server.delivered).toEqual(["deploy it"]);
      expect(server.submits).toHaveLength(2);
      expect(server.submits[1]).toEqual(server.submits[0]!);
      // The newer draft was not what was sent, so it stays.
      expect(server.slot.text).toBe("next thought");
    } finally {
      await mounted.unmount();
    }
  });

  test("Send never clears a newer draft from another device that was read but not shown", async () => {
    const server = draftServer();
    const mounted = await mountFollowing(server);
    const { result } = mounted;
    try {
      await flush(20);
      await actRun(() => result.current!.setValue("draft"));
      await until(() => server.slot.text === "draft");
      const sentFrom = server.slot.revision;
      await actRun(() => result.current!.setValue("what I send"));
      // Before that typing is saved, the person's phone saves a draft and its
      // hint arrives. The typing here stays in the box.
      server.otherTabWrites("typed on my phone");
      await mounted.hint();
      await until(() => result.current?.draft?.revision === server.slot.revision);
      expect(result.current?.value).toBe("what I send");
      await actRun(async () => {
        await result.current!.send();
      });
      await until(() => server.delivered.length > 0);
      await until(() => result.current?.value === "typed on my phone");

      expect(server.delivered).toEqual(["what I send"]);
      // Send went ahead from the draft this page last saved, without saving
      // over the phone's draft, so the server kept it.
      expect(server.submits.map((submit) => submit.expectedDraftRevision)).toEqual([sentFrom]);
      expect(server.saves.filter((save) => save.includes("what I send"))).toEqual([]);
      expect(server.slot.text).toBe("typed on my phone");
      expect(result.current?.value).toBe("typed on my phone");
    } finally {
      await mounted.unmount();
    }
  });

  test("a refused Send that left a newer draft in place never blanks it", async () => {
    const server = draftServer();
    const hook = await mount(server);
    try {
      await flush(20);
      await actRun(() => hook.result.current.setValue("draft"));
      await until(() => server.slot.text === "draft");
      await actRun(() => hook.result.current.setValue("what I send"));
      server.otherTabWrites("typed on my phone");
      server.refuseNextSubmit();
      await actRun(async () => {
        await hook.result.current.send();
      });
      await until(() => server.submits.length > 0);
      await until(() =>
        (hook.result.current.optimisticMessages ?? []).some(
          (message) => message.state === "failed",
        ),
      );
      // Well past the autosave pause.
      await flush(1_200);

      expect(server.delivered).toEqual([]);
      expect(server.slot.text).toBe("typed on my phone");
      expect(server.saves.filter((save) => !save.includes("draft changed"))).toEqual(["1 draft"]);
    } finally {
      await hook.unmount();
    }
  });

  test("a newer draft read while a Send is on the wire survives that Send being refused", async () => {
    const server = draftServer();
    const mounted = await mountFollowing(server);
    const { result } = mounted;
    try {
      await flush(20);
      await actRun(() => result.current!.setValue("what I send"));
      await until(() => server.slot.text === "what I send");
      const release = server.holdNextSubmit();
      server.refuseNextSubmit();
      await actRun(async () => {
        await result.current!.send();
      });
      await flush(50);
      // While the Send is on the wire, the person's phone saves a draft and
      // its hint is read.
      server.otherTabWrites("typed on my phone");
      await mounted.hint();
      await until(() => result.current?.draft?.revision === server.slot.revision);
      release();
      await until(() =>
        (result.current?.optimisticMessages ?? []).some((message) => message.state === "failed"),
      );
      // Well past the autosave pause.
      await flush(1_200);

      expect(server.delivered).toEqual([]);
      expect(server.slot.text).toBe("typed on my phone");
      expect(server.saves).toEqual(["1 what I send"]);
    } finally {
      await mounted.unmount();
    }
  });

  test("Steer waits for this page's own running save before choosing its draft basis", async () => {
    const server = draftServer();
    const mounted = await mountFollowing(server);
    const { result } = mounted;
    try {
      await flush(20);
      await actRun(() => result.current!.setValue("draft"));
      await until(() => server.slot.text === "draft");
      await actRun(() => result.current!.setValue("what I sen"));
      // The phone saves a draft and its hint is read while this page types.
      server.otherTabWrites("typed on my phone");
      await mounted.hint();
      await until(() => result.current?.draft?.revision === server.slot.revision);
      // Autosave then saves the typing here on top, but its reply is slow.
      const release = server.holdNextSave();
      await flush(700);
      await actRun(() => result.current!.setValue("what I send"));
      let steered: Promise<boolean> | null = null;
      await actRun(() => {
        steered = result.current!.steer();
      });
      await flush(20);
      release();
      await actRun(async () => {
        await steered;
      });
      await until(() => server.delivered.length > 0);

      expect(server.delivered).toEqual(["what I send"]);
      // The page's own save was the basis, so the draft holding a piece of
      // the sent message was cleared, not kept; nothing was saved first.
      expect(server.saves).toEqual(["1 draft", "3 what I sen"]);
      expect(server.submits.map((submit) => submit.expectedDraftRevision)).toEqual([4]);
      expect(server.slot.text).toBe("");
    } finally {
      await mounted.unmount();
    }
  });
});

/* A Send carries its own content and saves nothing first, so a message typed
   and sent within the autosave pause is in no draft. When that Send gets no
   answer it may never have reached the server: the message is kept as the
   draft so it outlives the page and shows on the person's other devices, as
   it did when every Send saved first. Never once the server took it, and
   never over another device's newer draft. */
for (const path of ["an idle Send", "a busy Send"] as const) {
  const mountOn = (server: ReturnType<typeof draftServer>) =>
    renderHook(
      () =>
        useComposer(sessionId, {
          client: server.client,
          workspaceId: WORKSPACE_ID,
          ...(path === "a busy Send"
            ? { busySend: "steer" as const, sendDestination: () => "queue" as const }
            : {}),
        }),
      undefined,
    );
  const MESSAGE = "sent before autosave";

  describe(`${path} that gets no answer`, () => {
    test("is kept as the draft until it is delivered", async () => {
      const server = draftServer();
      const hook = await mountOn(server);
      try {
        await flush(20);
        server.loseNextSubmitReply(false);
        await actRun(() => hook.result.current.setValue(MESSAGE));
        await actRun(() => {
          void hook.result.current.send();
        });
        await until(() => server.slot.text === MESSAGE);

        expect(server.delivered).toEqual([]);
        expect(server.slot.text).toBe(MESSAGE);
        // The box stays empty: the message waits in the timeline.
        expect(hook.result.current.value).toBe("");

        if (path === "a busy Send") {
          const unconfirmed = (hook.result.current.optimisticMessages ?? []).find(
            (message) => message.text === MESSAGE,
          );
          expect(unconfirmed).toMatchObject({ state: "failed", outcomeUnknown: true });
          await actRun(() =>
            hook.result.current.retryOptimisticMessage!(unconfirmed!.clientEventId),
          );
        }
        // Delivered (the idle Send retries by itself): the kept draft clears.
        await until(() => server.delivered.length > 0);
        expect(server.delivered).toEqual([MESSAGE]);
        expect(new Set(server.submits.map((submit) => submit.clientEventId)).size).toBe(1);
        await until(() => server.slot.text === "");
        expect(server.slot.text).toBe("");
        expect(hook.result.current.value).toBe("");
      } finally {
        await hook.unmount();
      }
    });

    test("refused with a 503 while Opengeni is updating, is kept as the draft until delivered", async () => {
      const server = draftServer();
      const hook = await mountOn(server);
      try {
        await flush(20);
        server.failNextSubmit();
        await actRun(() => hook.result.current.setValue(MESSAGE));
        await actRun(() => {
          void hook.result.current.send();
        });
        await until(() => server.slot.text === MESSAGE);
        expect(server.slot.text).toBe(MESSAGE);
        expect(server.delivered).toEqual([]);
        if (path === "a busy Send") {
          // Refused before anything was accepted: back in the untouched box.
          expect(hook.result.current.value).toBe(MESSAGE);
          await actRun(() => {
            void hook.result.current.send();
          });
        } else {
          // Held and retried by itself; the box stays empty.
          expect(hook.result.current.value).toBe("");
        }
        await until(() => server.delivered.length > 0);
        expect(server.delivered).toEqual([MESSAGE]);
        await until(() => server.slot.text === "");
        expect(server.slot.text).toBe("");
        expect(hook.result.current.value).toBe("");
      } finally {
        await hook.unmount();
      }
    });

    test("kept while offline, its draft write goes out once the browser is back online", async () => {
      const server = draftServer();
      const hook = await mountOn(server);
      try {
        await flush(20);
        server.loseNextSubmitReply(false);
        server.dropNextSave();
        await actRun(() => hook.result.current.setValue(MESSAGE));
        await actRun(() => {
          void hook.result.current.send();
        });
        await until(() => server.submits.length > 0);
        await flush(100);
        expect(server.slot.text).toBe("");

        await actRun(() => {
          window.dispatchEvent(new Event("online"));
        });
        await until(() => server.slot.text === MESSAGE);
        expect(server.slot.text).toBe(MESSAGE);
        expect(hook.result.current.value).toBe("");
      } finally {
        await hook.unmount();
      }
    });

    test("is never kept as the draft once the server took it", async () => {
      const server = draftServer();
      const hook = await mountOn(server);
      try {
        await flush(20);
        server.loseNextSubmitReply(true);
        await actRun(() => hook.result.current.setValue(MESSAGE));
        await actRun(() => {
          void hook.result.current.send();
        });
        await until(() => server.delivered.length > 0);
        await flush(200);

        expect(server.delivered).toEqual([MESSAGE]);
        // Its write names the revision the send went ahead from, which the
        // accepted send moved past: refused, the sent text stays out.
        expect(server.slot.text).toBe("");
        expect(hook.result.current.value).toBe("");
      } finally {
        await hook.unmount();
      }
    });

    // An idle Send is retried by itself (above); a busy one waits for Retry.
    test.if(path === "a busy Send")(
      "stays kept when the composer remounts in the same page",
      async () => {
        const server = draftServer();
        const hook = await mountOn(server);
        try {
          await flush(20);
          server.loseNextSubmitReply(false);
          await actRun(() => hook.result.current.setValue(MESSAGE));
          await actRun(() => {
            void hook.result.current.send();
          });
          await until(() => server.slot.text === MESSAGE);
        } finally {
          await hook.unmount();
        }
        // The person switches to another chat and back.
        const remounted = await mountOn(server);
        try {
          await flush(1_200);
          expect(server.slot.text).toBe(MESSAGE);
          expect(server.delivered).toEqual([]);
        } finally {
          await remounted.unmount();
        }
      },
      15_000,
    );

    test("never writes over another device's newer draft", async () => {
      const server = draftServer();
      const hook = await mountOn(server);
      try {
        await flush(20);
        server.loseNextSubmitReply(false);
        server.beforeSubmit(() => server.otherTabWrites("from the other device"));
        await actRun(() => hook.result.current.setValue(MESSAGE));
        await actRun(() => {
          void hook.result.current.send();
        });
        await until(() => server.submits.length > 0);
        await flush(200);

        expect(server.slot.text).toBe("from the other device");
        expect(server.saves.filter((save) => save.endsWith(` ${MESSAGE}`))).toEqual([]);
      } finally {
        await hook.unmount();
      }
    });

    test("is kept as the draft while newer typing waits, then the typing saves", async () => {
      const server = draftServer();
      const hook = await mountOn(server);
      try {
        await flush(20);
        server.loseNextSubmitReply(false);
        const release = server.holdNextSubmit();
        await actRun(() => hook.result.current.setValue(MESSAGE));
        await actRun(() => {
          void hook.result.current.send();
        });
        await actRun(() => hook.result.current.setValue("and one more thing"));
        release();
        await until(() => server.slot.text === MESSAGE);
        expect(server.slot.text).toBe(MESSAGE);
        expect(hook.result.current.value).toBe("and one more thing");

        if (path === "a busy Send") {
          const unconfirmed = (hook.result.current.optimisticMessages ?? []).find(
            (message) => message.text === MESSAGE,
          );
          await actRun(() =>
            hook.result.current.retryOptimisticMessage!(unconfirmed!.clientEventId),
          );
        }
        await until(() => server.delivered.length > 0);
        expect(server.delivered).toEqual([MESSAGE]);
        await until(() => server.slot.text === "and one more thing");
        expect(server.slot.text).toBe("and one more thing");
        expect(hook.result.current.value).toBe("and one more thing");
      } finally {
        await hook.unmount();
      }
    });
  });
}

/* A durable Send saves nothing first, so a Send refused for good (nothing
   accepted, nothing retried) is kept as the draft too: the person can close
   the page and still find the message, on this device or another. Never over
   another device's newer draft, and removing the failed message clears it. */
describe("a refused Send", () => {
  const MESSAGE = "refused before autosave";
  const mountIdle = (server: ReturnType<typeof draftServer>) =>
    renderHook(
      () => useComposer(sessionId, { client: server.client, workspaceId: WORKSPACE_ID }),
      undefined,
    );
  const failedMessage = (hook: { result: { current: ComposerControllerState } }) =>
    (hook.result.current.optimisticMessages ?? []).find(
      (message) => message.text === MESSAGE && message.state === "failed",
    );

  test("sent before any autosave is kept as the draft and found on another device", async () => {
    const server = draftServer();
    const hook = await mountIdle(server);
    try {
      await flush(20);
      server.refuseNextSubmit();
      await actRun(() => hook.result.current.setValue(MESSAGE));
      await actRun(() => {
        void hook.result.current.send();
      });
      await until(() => failedMessage(hook) !== undefined);
      // Well past the autosave pause.
      await flush(1_200);

      expect(server.delivered).toEqual([]);
      expect(failedMessage(hook)).toBeDefined();
      expect(hook.result.current.value).toBe("");
      expect(server.slot.text).toBe(MESSAGE);
    } finally {
      await hook.unmount();
    }
    // The page closed; the person opens the chat on another device.
    forgetAllComposerOperations();
    const other = await mountIdle(server);
    try {
      await until(() => other.result.current.value === MESSAGE);
      expect(other.result.current.value).toBe(MESSAGE);
    } finally {
      await other.unmount();
    }
  }, 15_000);

  test("on a reload of the same page, the failed message and its kept draft both stay", async () => {
    const server = draftServer();
    const hook = await mountIdle(server);
    try {
      await flush(20);
      server.refuseNextSubmit();
      await actRun(() => hook.result.current.setValue(MESSAGE));
      await actRun(() => {
        void hook.result.current.send();
      });
      await until(() => server.slot.text === MESSAGE);
    } finally {
      await hook.unmount();
    }
    const reloaded = await mountIdle(server);
    try {
      await until(() => failedMessage(reloaded) !== undefined);
      await flush(1_200);
      expect(failedMessage(reloaded)).toBeDefined();
      expect(server.slot.text).toBe(MESSAGE);
      expect(server.delivered).toEqual([]);
    } finally {
      await reloaded.unmount();
    }
  }, 15_000);

  test("never writes over another device's newer draft", async () => {
    const server = draftServer();
    const hook = await mountIdle(server);
    try {
      await flush(20);
      server.refuseNextSubmit();
      server.beforeSubmit(() => server.otherTabWrites("from the other device"));
      await actRun(() => hook.result.current.setValue(MESSAGE));
      await actRun(() => {
        void hook.result.current.send();
      });
      await until(() => failedMessage(hook) !== undefined);
      await flush(1_200);

      expect(server.slot.text).toBe("from the other device");
      expect(server.saves.filter((save) => save.endsWith(` ${MESSAGE}`))).toEqual([]);
      // Still there to retry or restore.
      expect(failedMessage(hook)).toBeDefined();
    } finally {
      await hook.unmount();
    }
  }, 15_000);

  test("removing the failed message clears the draft that kept it", async () => {
    const server = draftServer();
    const hook = await mountIdle(server);
    try {
      await flush(20);
      server.refuseNextSubmit();
      await actRun(() => hook.result.current.setValue(MESSAGE));
      await actRun(() => {
        void hook.result.current.send();
      });
      await until(() => server.slot.text === MESSAGE);
      const failed = failedMessage(hook)!;
      await actRun(() => hook.result.current.removeOptimisticMessage!(failed.clientEventId));
      await until(() => server.slot.text === "");

      expect(server.slot.text).toBe("");
      expect(failedMessage(hook)).toBeUndefined();
      await flush(1_200);
      expect(server.slot.text).toBe("");
      expect(hook.result.current.value).toBe("");
    } finally {
      await hook.unmount();
    }
  }, 15_000);

  test("removing it leaves a newer draft from another device", async () => {
    const server = draftServer();
    const hook = await mountIdle(server);
    try {
      await flush(20);
      server.refuseNextSubmit();
      await actRun(() => hook.result.current.setValue(MESSAGE));
      await actRun(() => {
        void hook.result.current.send();
      });
      await until(() => server.slot.text === MESSAGE);
      server.otherTabWrites("from the other device");
      const failed = failedMessage(hook)!;
      await actRun(() => hook.result.current.removeOptimisticMessage!(failed.clientEventId));
      await flush(1_200);

      expect(server.slot.text).toBe("from the other device");
    } finally {
      await hook.unmount();
    }
  }, 15_000);

  test("restoring it puts it back in the box, and the draft still holds it", async () => {
    const server = draftServer();
    const hook = await mountIdle(server);
    try {
      await flush(20);
      server.refuseNextSubmit();
      await actRun(() => hook.result.current.setValue(MESSAGE));
      await actRun(() => {
        void hook.result.current.send();
      });
      await until(() => server.slot.text === MESSAGE);
      const failed = failedMessage(hook)!;
      await actRun(() => hook.result.current.restoreOptimisticMessage!(failed.clientEventId));
      await flush(1_200);

      expect(hook.result.current.value).toBe(MESSAGE);
      expect(failedMessage(hook)).toBeUndefined();
      expect(server.slot.text).toBe(MESSAGE);
      // Sent again from the box, it is delivered and the draft clears.
      await actRun(() => {
        void hook.result.current.send();
      });
      await until(() => server.delivered.length > 0);
      await until(() => server.slot.text === "");
      expect(server.delivered).toEqual([MESSAGE]);
      expect(server.slot.text).toBe("");
      expect(hook.result.current.value).toBe("");
    } finally {
      await hook.unmount();
    }
  }, 15_000);

  test("a busy Send refused for good comes back into the box and its draft", async () => {
    const server = draftServer();
    const hook = await renderHook(
      () =>
        useComposer(sessionId, {
          client: server.client,
          workspaceId: WORKSPACE_ID,
          busySend: "steer",
          sendDestination: () => "queue",
        }),
      undefined,
    );
    try {
      await flush(20);
      server.refuseNextSubmit();
      await actRun(() => hook.result.current.setValue(MESSAGE));
      await actRun(() => {
        void hook.result.current.send();
      });
      await until(() => server.submits.length > 0);
      await flush(1_200);

      expect(server.delivered).toEqual([]);
      expect(hook.result.current.value).toBe(MESSAGE);
      expect(server.slot.text).toBe(MESSAGE);
    } finally {
      await hook.unmount();
    }
  }, 15_000);
});

/* A host passes its callbacks inline and hands the composer the session's
   events. A delivered message waiting for its turn must not make the composer
   read its draft again and again. */
test("a delivered Send waiting for its turn does not keep re-reading the draft", async () => {
  const server = draftServer();
  const hook = await renderHook(
    (props: { events: SessionEvent[] }) =>
      useComposer(sessionId, {
        client: server.client,
        workspaceId: WORKSPACE_ID,
        events: props.events,
        onSent: () => {},
        onSubmitted: () => {},
      }),
    { events: [] as SessionEvent[] },
  );
  try {
    await flush(20);
    await actRun(() => hook.result.current.setValue("wait your turn"));
    await actRun(() => {
      void hook.result.current.send();
    });
    await until(() => server.delivered.length > 0);
    await flush(100);
    const admitted: SessionEvent = {
      id: crypto.randomUUID(),
      workspaceId: WORKSPACE_ID,
      sessionId,
      sequence: 1,
      type: "user.message",
      payload: { text: "wait your turn" },
      clientEventId: server.submits[0]!.clientEventId ?? null,
      occurredAt: new Date().toISOString(),
    } as SessionEvent;
    const events = [admitted];
    await hook.rerender({ events });
    await flush(100);
    expect(hook.result.current.optimisticMessages).toMatchObject([{ state: "queued" }]);
    const before = server.reads();
    // The host renders again for its own reasons (a clock, other state, the
    // event stream), with new inline callbacks, and every other time a new
    // events array holding the same events.
    for (let render = 0; render < 10; render += 1) {
      await hook.rerender({ events: render % 2 === 0 ? events : [...events] });
      await flush(20);
    }
    await flush(200);

    expect(server.reads() - before).toBe(0);
    expect(server.delivered).toEqual(["wait your turn"]);
  } finally {
    await hook.unmount();
  }
}, 15_000);
