import { describe, expect, test } from "bun:test";
import { OpenGeniClient, type Session, type SessionEvent } from "@opengeni/sdk";

import { registerDom, renderHook, flush, actRun } from "./render-hook";
import { fakeClient, SESSION_ID, WORKSPACE_ID } from "./fake-client";
import { useSession } from "../src/hooks/use-session";

registerDom();

const serverSession = {
  id: SESSION_ID,
  workspaceId: WORKSPACE_ID,
  lastSequence: 0,
  title: null,
  titleSource: null,
} as Session;

function titleEvent(title: string, sequence = 1, source: "user" | "agent" = "user"): SessionEvent {
  return {
    id: `title-event-${sequence}`,
    workspaceId: WORKSPACE_ID,
    sessionId: SESSION_ID,
    sequence,
    type: "session.title_set",
    payload: { title, source },
    occurredAt: "2026-07-27T00:00:00.000Z",
    clientEventId: null,
    turnId: null,
  };
}

describe("useSession", () => {
  test("keeps its live title projection identity stable between parent renders", async () => {
    const client = fakeClient({ getSession: async () => serverSession });
    const hook = await renderHook(
      (events: SessionEvent[]) =>
        useSession(SESSION_ID, {
          client,
          workspaceId: WORKSPACE_ID,
          events,
        }),
      [] as SessionEvent[],
    );
    await flush();
    expect(hook.result.current.readRevision).toBe(1);

    await hook.rerender([titleEvent("Renamed")]);
    await flush();
    const renamed = hook.result.current.session;
    expect(renamed?.title).toBe("Renamed");
    expect(hook.result.current.readRevision).toBe(1);

    // The route/context bridge may re-render the hook after applying the
    // title. Reusing the projection prevents that render from retriggering its
    // session synchronization effect indefinitely.
    await hook.rerender([titleEvent("Renamed")]);
    expect(hook.result.current.session).toBe(renamed);
    await hook.unmount();
  });

  test("increments its authoritative read revision only after a trailing fresh detail read", async () => {
    const options: Array<{ fresh?: boolean } | undefined> = [];
    let channelId = "channel-old";
    const client = fakeClient({
      getSession: async (_workspaceId, _sessionId, requestOptions) => {
        options.push(requestOptions);
        return { ...serverSession, channelId };
      },
    });
    const hook = await renderHook(
      () => useSession(SESSION_ID, { client, workspaceId: WORKSPACE_ID, events: [] }),
      undefined,
    );
    await flush();

    expect(hook.result.current.readRevision).toBe(1);
    expect(options.map((option) => option?.fresh)).toEqual([true]);

    channelId = "channel-new";
    await actRun(async () => await hook.result.current.refresh());
    expect(hook.result.current.readRevision).toBe(2);
    expect(hook.result.current.session?.channelId).toBe("channel-new");
    expect(options.map((option) => option?.fresh)).toEqual([true, true]);
    await hook.unmount();
  });

  test("a failed rename does not show its error on the next conversation", async () => {
    const otherSessionId = "33333333-3333-4333-8333-333333333333";
    const client = fakeClient({
      getSession: async (_workspaceId, sessionId) => ({ ...serverSession, id: sessionId }),
      updateSession: async () => {
        throw new Error("rename refused");
      },
    });
    const hook = await renderHook(
      (sessionId: string) =>
        useSession(sessionId, { client, workspaceId: WORKSPACE_ID, events: [] }),
      SESSION_ID as string,
    );
    await flush();
    await actRun(async () => {
      await hook.result.current.updateTitle("New name");
    });
    expect(hook.result.current.mutationError?.message).toBe("rename refused");

    await hook.rerender(otherSessionId);
    await flush();
    expect(hook.result.current.session?.id).toBe(otherSessionId);
    expect(hook.result.current.mutationError).toBeNull();
    await hook.unmount();
  });

  test("a rename started through the previous conversation's callback is still sent", async () => {
    const otherSessionId = "33333333-3333-4333-8333-333333333333";
    const renamed: Array<[string, string | undefined]> = [];
    const client = fakeClient({
      getSession: async (_workspaceId, sessionId) => ({
        ...serverSession,
        id: sessionId,
        title: "Untouched",
      }),
      updateSession: async (_workspaceId, sessionId, update) => {
        renamed.push([sessionId, update.title]);
        return { ...serverSession, id: sessionId, title: update.title ?? null };
      },
    });
    const hook = await renderHook(
      (sessionId: string) =>
        useSession(sessionId, { client, workspaceId: WORKSPACE_ID, events: [] }),
      SESSION_ID as string,
    );
    await flush();
    const renamePrevious = hook.result.current.updateTitle;
    await hook.rerender(otherSessionId);
    await flush();

    let result: { id: string; title?: string | null } | null = null;
    await actRun(async () => {
      result = await renamePrevious("Saved late");
    });
    expect(renamed).toEqual([[SESSION_ID, "Saved late"]]);
    expect(result).toMatchObject({ id: SESSION_ID, title: "Saved late" });
    expect(hook.result.current.session).toMatchObject({ id: otherSessionId, title: "Untouched" });
    expect(hook.result.current.updating).toBe(false);
    await hook.unmount();
  });

  test("cancels its session detail read when the hook unmounts", async () => {
    let requestSignal: AbortSignal | undefined;
    const client = fakeClient({
      getSession: async (_workspaceId, _sessionId, requestOptions) => {
        requestSignal = requestOptions?.signal;
        return await new Promise<Session>(() => {});
      },
    });
    const hook = await renderHook(
      () => useSession(SESSION_ID, { client, workspaceId: WORKSPACE_ID, events: [] }),
      undefined,
    );
    await flush();

    expect(requestSignal?.aborted).toBe(false);
    await hook.unmount();
    expect(requestSignal?.aborted).toBe(true);
  });

  test("captures shared causality when a queued fresh detail GET actually starts", async () => {
    let requests = 0;
    let releaseActive!: () => void;
    const activeGate = new Promise<void>((resolve) => {
      releaseActive = resolve;
    });
    let channelId = "channel-old";
    let causalGeneration = 0;
    const beginRead = () => ++causalGeneration;
    const client = new OpenGeniClient({
      baseUrl: "https://api.example.test",
      fetch: async () => {
        requests += 1;
        const requestChannel = channelId;
        if (requests === 1) await activeGate;
        return new Response(JSON.stringify({ ...serverSession, channelId: requestChannel }), {
          headers: { "Content-Type": "application/json" },
        });
      },
    });

    const active = client.getSession(WORKSPACE_ID, SESSION_ID);
    const hook = await renderHook(
      () =>
        useSession(SESSION_ID, {
          client,
          workspaceId: WORKSPACE_ID,
          events: [],
          beginRead,
        }),
      undefined,
    );
    await flush();
    expect(requests).toBe(1);
    expect(hook.result.current.readGeneration).toBe(0);

    const laterListGeneration = beginRead();
    channelId = "channel-new";
    releaseActive();
    await active;
    await flush();

    expect(requests).toBe(2);
    expect(hook.result.current.session?.channelId).toBe("channel-new");
    expect(hook.result.current.readGeneration).toBeGreaterThan(laterListGeneration);
    await hook.unmount();
  });

  test("does not let historical title replay undo an authoritative row quarantine", async () => {
    const quarantinedSession = {
      ...serverSession,
      lastSequence: 7,
      title: "New conversation",
      titleSource: "agent",
    } as Session;
    const client = fakeClient({ getSession: async () => quarantinedSession });
    const hook = await renderHook(
      (events: SessionEvent[]) =>
        useSession(SESSION_ID, {
          client,
          workspaceId: WORKSPACE_ID,
          events,
        }),
      [] as SessionEvent[],
    );
    await flush();

    // A shared route feed can publish its historical tail only after the row
    // fetch completes. Sequence 7 is already represented by the fetched row,
    // whose title was quarantined independently of the append-only event.
    await hook.rerender([titleEvent("Password: swordfish", 7, "agent")]);
    await flush();
    expect(hook.result.current.session).toMatchObject({
      title: "New conversation",
      titleSource: "agent",
    });

    // A genuinely newer title event still updates the live projection.
    await hook.rerender([
      titleEvent("Password: swordfish", 7, "agent"),
      titleEvent("OAuth callback failures", 8, "agent"),
    ]);
    await flush();
    expect(hook.result.current.session).toMatchObject({
      title: "OAuth callback failures",
      titleSource: "agent",
    });
    await hook.unmount();
  });
});

test("shared reconciliation preserves a command update preceding the latest title", async () => {
  let reads = 0;
  let value = serverSession;
  const client = fakeClient({
    getSession: async () => {
      reads += 1;
      return value;
    },
  });
  const hook = await renderHook(
    (events: SessionEvent[]) =>
      useSession(SESSION_ID, { client, workspaceId: WORKSPACE_ID, events }),
    [] as SessionEvent[],
  );
  await flush();
  const commandEvent = { ...titleEvent("", 1), type: "session.command.started", payload: {} };
  value = {
    ...serverSession,
    title: "Renamed",
    titleSource: "user",
    lastSequence: 2,
    backgroundCommandActivity: { state: "running", count: 1 },
  };
  await hook.rerender([commandEvent, titleEvent("Renamed", 2)]);
  await flush();
  expect(hook.result.current.session?.backgroundCommandActivity).toEqual({
    state: "running",
    count: 1,
  });
  expect(hook.result.current.session?.title).toBe("Renamed");
  expect(reads).toBe(2);
  await hook.unmount();
});

test("useSession refreshes wait settlement and pending-input status without replay loops", async () => {
  let value = {
    ...serverSession,
    status: "idle",
    inputWait: { deadlineAt: "2099-09-08T14:00:00Z", reason: "CI" },
  } as Session;
  let reads = 0;
  const client = fakeClient({
    getSession: async () => {
      reads++;
      return value;
    },
  });
  const hook = await renderHook(
    (events: SessionEvent[]) =>
      useSession(SESSION_ID, { client, workspaceId: WORKSPACE_ID, events }),
    [] as SessionEvent[],
  );
  await flush();
  expect(hook.result.current.session?.inputWait).not.toBeNull();
  value = { ...value, status: "queued", inputWait: null, lastSequence: 2 };
  const event = {
    ...titleEvent("", 2),
    type: "session.wait.finished",
    payload: { outcome: "timeout" },
  } as SessionEvent;
  await hook.rerender([event]);
  await flush();
  expect(hook.result.current.session).toMatchObject({ status: "queued", inputWait: null });
  const readsAfter = reads;
  await hook.rerender([event]);
  await flush();
  expect(reads).toBe(readsAfter);
  value = { ...value, status: "running", lastSequence: 3 };
  await hook.rerender([event, { ...event, sequence: 3, type: "system.update.pending" }]);
  await flush();
  expect(hook.result.current.session?.status).toBe("running");
  await hook.unmount();
});

test("useSession re-reads the chat when a connection card's wait is withdrawn", async () => {
  const notice = (
    sequence: number,
    type: "session.notification.posted" | "session.notification.withdrawn",
    key: string,
  ) => ({ ...titleEvent("", sequence), type, payload: { key } }) as SessionEvent;
  const cardKey = "connection-card:capability:mcp:opengeni";
  // History the first read already covers: posting and settling earlier cards.
  const history = [
    notice(1, "session.notification.posted", "connection-card:capability:mcp:linear"),
    notice(2, "session.notification.withdrawn", "connection-card:capability:mcp:linear"),
    notice(3, "session.notification.posted", "agent:build-done"),
    notice(4, "session.notification.posted", cardKey),
  ];
  let value = {
    ...serverSession,
    status: "idle",
    awaitingConnectionSince: "2026-12-07T12:15:00.000Z",
    lastSequence: 4,
  } as Session;
  let reads = 0;
  const client = fakeClient({
    getSession: async () => {
      reads++;
      return value;
    },
  });
  const hook = await renderHook(
    (events: SessionEvent[]) =>
      useSession(SESSION_ID, { client, workspaceId: WORKSPACE_ID, events }),
    history,
  );
  await flush();
  expect(hook.result.current.session?.awaitingConnectionSince).toBe("2026-12-07T12:15:00.000Z");
  // The read covers the history, so none of it reads again.
  expect(reads).toBe(1);
  // A notice that isn't a connection card leaves the wait alone: no read.
  value = { ...value, lastSequence: 5 };
  const other = notice(5, "session.notification.posted", "agent:review-ready");
  await hook.rerender([...history, other]);
  await flush();
  expect(reads).toBe(1);
  value = { ...value, awaitingConnectionSince: null, lastSequence: 6 };
  const withdrawn = notice(6, "session.notification.withdrawn", cardKey);
  await hook.rerender([...history, other, withdrawn]);
  await flush();
  expect(hook.result.current.session?.awaitingConnectionSince).toBeNull();
  const readsAfter = reads;
  await hook.rerender([...history, other, withdrawn]);
  await flush();
  expect(reads).toBe(readsAfter);
  await hook.unmount();
});

test("a coherent failed detail cursor lets the revival event refresh browser state", async () => {
  let calls = 0;
  const client = new OpenGeniClient({
    baseUrl: "https://api.example.test",
    fetch: async () => {
      calls += 1;
      return new Response(
        JSON.stringify({
          ...serverSession,
          status: calls === 1 ? "failed" : "running",
          lastSequence: calls === 1 ? 40 : 41,
          failureDiagnostics:
            calls === 1
              ? {
                  eventId: "failure",
                  sequence: 40,
                  turnId: null,
                  occurredAt: "2026-09-11T00:00:00Z",
                  payload: { error: "provider unavailable" },
                }
              : null,
        }),
        { headers: { "Content-Type": "application/json" } },
      );
    },
  });
  const hook = await renderHook(
    (events: SessionEvent[]) =>
      useSession(SESSION_ID, {
        client,
        workspaceId: WORKSPACE_ID,
        events,
      }),
    [] as SessionEvent[],
  );
  await flush();
  expect(hook.result.current.session?.status).toBe("failed");
  const revival: SessionEvent = {
    ...titleEvent("unused", 41),
    type: "session.status.changed",
    payload: { status: "running" },
  };
  await hook.rerender([revival]);
  await flush();
  expect(calls).toBe(2);
  expect(hook.result.current.session?.status).toBe("running");
  expect(hook.result.current.session?.failureDiagnostics).toBeNull();
  await hook.unmount();
});
