import type { ChatClient } from "@opengeni/sdk";
/* ----------------------------------------------------------------------------
   Phase 5 sandbox workspace hook tests: capability negotiation drives gated
   rendering; 409 (consent) and 429 (viewer cap) surface as typed signals; the
   terminal/files/git hooks project Channel-A data; stream.url.rotated folds in.
   -------------------------------------------------------------------------- */
import { describe, expect, jest, test } from "bun:test";
import { OpenGeniApiError, type AttachViewerRequest, type SessionEvent } from "@opengeni/sdk";
import { StreamFrame, StreamOpenAck } from "@opengeni/agent-proto";
import { actRun, registerDom, renderHook, flush, withVirtualClock } from "./render-hook";
import { fakeClient, SESSION_ID, WORKSPACE_ID } from "./fake-client";
import {
  fakeAttachResponse,
  fakeCapabilities,
  fakeColdCapabilities,
  fakeEvent,
  fakeFileDiff,
  fakeHeadlessCapabilities,
} from "./sandbox-fixtures";
import { useSandboxFiles } from "../src/hooks/use-sandbox-files";
import { useSandboxGit } from "../src/hooks/use-sandbox-git";
import { useSandboxTerminal } from "../src/hooks/use-sandbox-terminal";
import { useSessionCapabilities } from "../src/hooks/use-session-capabilities";
import {
  useRelayFrameStream,
  type DesktopWebSocketLike,
} from "../src/hooks/use-relay-frame-stream";
import type { SessionClientLike } from "../src/client";

registerDom();

const ctx = { workspaceId: WORKSPACE_ID };
const SECOND_SESSION_ID = "33333333-3333-4333-8333-333333333333";

describe("useSessionCapabilities", () => {
  test("a warm session negotiates to ready and exposes the doc as UI truth", async () => {
    const client = fakeClient({ getStreamCapabilities: async () => fakeCapabilities() });
    const hook = await renderHook(
      () => useSessionCapabilities(SESSION_ID, { ...ctx, client }),
      undefined,
    );
    await flush();
    expect(hook.result.current.state).toBe("ready");
    expect(hook.result.current.capabilities?.DesktopStream.transport).toBe("vnc-ws");
    expect(hook.result.current.capabilities?.FileSystem.available).toBe(true);
    await hook.unmount();
  });

  test("a headless backend negotiates ready with desktop transport null (gated off)", async () => {
    const client = fakeClient({ getStreamCapabilities: async () => fakeHeadlessCapabilities() });
    const hook = await renderHook(
      () => useSessionCapabilities(SESSION_ID, { ...ctx, client }),
      undefined,
    );
    await flush();
    expect(hook.result.current.state).toBe("ready");
    // The desktop surface is present-but-unavailable (a value, never a crash).
    expect(hook.result.current.capabilities?.DesktopStream.transport).toBeNull();
    expect(hook.result.current.capabilities?.DesktopStream.reason).toBe("backend_unsupported");
    await hook.unmount();
  });

  test("a boxless cold lease with no warm-up rests on-demand — it never polls or errors", async () => {
    let calls = 0;
    const client = fakeClient({
      getStreamCapabilities: async () => {
        calls += 1;
        return fakeColdCapabilities();
      },
    });
    const hook = await renderHook(
      // No attach requested: under lazy provisioning a chat-only turn creates no
      // box, so the cold lease is the benign on-demand resting state — NOT an
      // error, and it must NOT poll (that is what falsely drove "sandbox offline").
      () => useSessionCapabilities(SESSION_ID, { ...ctx, client, warmingPollMs: 20 }),
      undefined,
    );
    await flush();
    expect(hook.result.current.state).toBe("on-demand");
    // The structured surfaces are still negotiated (a value, never a crash).
    expect(hook.result.current.capabilities?.FileSystem.available).toBe(true);
    // Well past several poll windows: it stays on-demand and issues no further
    // reads (the single negotiate read is the only call).
    await flush(200);
    expect(hook.result.current.state).toBe("on-demand");
    expect(calls).toBe(1);
    await hook.unmount();
  });

  test("ownership-disabled 404 is on-demand, not Sandbox unavailable", async () => {
    const client = fakeClient({
      getStreamCapabilities: async () => {
        throw new OpenGeniApiError(
          404,
          JSON.stringify({
            status: 404,
            code: "not_found",
            message: "sandbox ownership is not enabled for this deployment",
          }),
        );
      },
    });
    const hook = await renderHook(
      () => useSessionCapabilities(SESSION_ID, { ...ctx, client }),
      undefined,
    );
    await flush();
    expect(hook.result.current.state).toBe("on-demand");
    expect(hook.result.current.error).toBeNull();
    await hook.unmount();
  });

  test("a draining lease without intent stays on-demand and never polls or attaches", async () => {
    let capabilityCalls = 0;
    let attachCalls = 0;
    const client = fakeClient({
      getStreamCapabilities: async () => {
        capabilityCalls += 1;
        return fakeCapabilities({ liveness: "draining" });
      },
      attachViewer: async () => {
        attachCalls += 1;
        return fakeAttachResponse();
      },
    });
    const hook = await renderHook(
      () => useSessionCapabilities(SESSION_ID, { ...ctx, client, warmingPollMs: 20 }),
      undefined,
    );
    await flush(120);

    expect(hook.result.current.state).toBe("on-demand");
    expect(hook.result.current.capabilities?.liveness).toBe("draining");
    expect(capabilityCalls).toBe(1);
    expect(attachCalls).toBe(0);
    await hook.unmount();
  });

  test("a cold lease WITH a warm-up in flight polls toward warm (then ready)", async () => {
    let calls = 0;
    const client = fakeClient({
      getStreamCapabilities: async () => {
        calls += 1;
        // First read cold; subsequent polls return warm.
        return calls >= 2 ? fakeCapabilities({ liveness: "warm" }) : fakeColdCapabilities();
      },
      // The viewer cap is reached, so no holder is acquired — but a warm-up WAS
      // requested (attachDesktop), so the hook keeps polling toward warm.
      attachViewer: async () => {
        throw new OpenGeniApiError(429, "viewer cap reached");
      },
    });
    const hook = await renderHook(
      () =>
        useSessionCapabilities(SESSION_ID, {
          ...ctx,
          client,
          attachDesktop: true,
          warmingPollMs: 80,
        }),
      undefined,
    );
    await flush();
    expect(hook.result.current.state).toBe("cold");
    // Let the poll fire (well past warmingPollMs) and observe warm.
    await flush(200);
    expect(hook.result.current.state).toBe("ready");
    await hook.unmount();
  });

  test("desktop attach 409 surfaces an acknowledgment requirement", async () => {
    const client = fakeClient({
      getStreamCapabilities: async () => fakeCapabilities(),
      attachViewer: async () => {
        throw new OpenGeniApiError(409, "stream_acknowledgment_required");
      },
    });
    const hook = await renderHook(
      () => useSessionCapabilities(SESSION_ID, { ...ctx, client, attachDesktop: true }),
      undefined,
    );
    await flush();
    expect(hook.result.current.acknowledgmentRequired).toBe("unredacted");
    // Structured surfaces still negotiated; the session is still usable.
    expect(hook.result.current.capabilities?.FileSystem.available).toBe(true);
    await hook.unmount();
  });

  test("desktop attach 409 shared_acknowledgment maps to the shared consent", async () => {
    const client = fakeClient({
      getStreamCapabilities: async () =>
        fakeCapabilities({ DesktopStream: { ...fakeCapabilities().DesktopStream, shared: true } }),
      attachViewer: async () => {
        throw new OpenGeniApiError(409, "shared_acknowledgment_required");
      },
    });
    const hook = await renderHook(
      () => useSessionCapabilities(SESSION_ID, { ...ctx, client, attachDesktop: true }),
      undefined,
    );
    await flush();
    expect(hook.result.current.acknowledgmentRequired).toBe("shared");
    await hook.unmount();
  });

  test("desktop attach 429 surfaces the viewer cap (friendly message path)", async () => {
    const client = fakeClient({
      getStreamCapabilities: async () => fakeCapabilities(),
      attachViewer: async () => {
        throw new OpenGeniApiError(429, "viewer cap reached");
      },
    });
    const hook = await renderHook(
      () => useSessionCapabilities(SESSION_ID, { ...ctx, client, attachDesktop: true }),
      undefined,
    );
    await flush();
    expect(hook.result.current.viewerCapReached).toBe(true);
    expect(hook.result.current.viewerCapReason).toBe("viewers");
    await hook.unmount();
  });

  test("unmounting while the attach waits on a starting box aborts the attach", async () => {
    // The server holds the attach while the box starts; switching chats or
    // closing the panel must abort it so the server frees that viewer at once.
    let attachSignal: AbortSignal | undefined;
    let attachedViewerId: string | undefined;
    const detached: string[] = [];
    const client = fakeClient({
      getStreamCapabilities: async () => fakeCapabilities(),
      attachViewer: async (_w, _s, request, options) => {
        attachSignal = options?.signal;
        attachedViewerId = request?.viewerId;
        return await new Promise((_resolve, reject) => {
          options?.signal?.addEventListener("abort", () => reject(options.signal?.reason), {
            once: true,
          });
        });
      },
      heartbeatViewer: async () => ({ alive: true }),
      detachViewer: async (_w, _s, viewerId) => {
        detached.push(viewerId);
      },
    });
    const hook = await renderHook(
      () => useSessionCapabilities(SESSION_ID, { ...ctx, client, attachDesktop: true }),
      undefined,
    );
    await flush();
    expect(attachSignal).toBeDefined();
    expect(attachSignal!.aborted).toBe(false);
    await hook.unmount();
    expect(attachSignal!.aborted).toBe(true);
    // The client names its viewer before attaching, so it releases that exact
    // holder even though the attach never answered (the server's release of an
    // aborted attach stays a backstop).
    expect(attachedViewerId).toMatch(/^[0-9a-f-]{36}$/);
    expect(detached).toEqual([attachedViewerId!]);
    expect(hook.result.current.error).toBeNull();
  });

  test("a successful desktop attach folds the minted live address into the doc", async () => {
    const client = fakeClient({
      getStreamCapabilities: async () =>
        fakeCapabilities({
          DesktopStream: { ...fakeCapabilities().DesktopStream, url: null, token: null },
        }),
      attachViewer: async () => fakeAttachResponse(),
      heartbeatViewer: async () => ({ alive: true }),
      detachViewer: async () => {},
    });
    const hook = await renderHook(
      () => useSessionCapabilities(SESSION_ID, { ...ctx, client, attachDesktop: true }),
      undefined,
    );
    await flush();
    expect(hook.result.current.viewerId).toBe("44444444-4444-4444-8444-444444444444");
    expect(hook.result.current.capabilities?.DesktopStream.url).toContain("box.modal.example");
    await hook.unmount();
  });

  test("a 403 on negotiate is a hard error (forbidden viewer)", async () => {
    const client = fakeClient({
      getStreamCapabilities: async () => {
        throw new OpenGeniApiError(403, "forbidden");
      },
    });
    const hook = await renderHook(
      () => useSessionCapabilities(SESSION_ID, { ...ctx, client }),
      undefined,
    );
    await flush();
    expect(hook.result.current.state).toBe("error");
    await hook.unmount();
  });

  test("a later stream.url.rotated folds a fresh url in, fencing stale epochs", async () => {
    const client = fakeClient({
      getStreamCapabilities: async () => fakeCapabilities({ leaseEpoch: 2 }),
    });
    const events: SessionEvent[] = [];
    const hook = await renderHook(
      (props: { events: SessionEvent[] }) =>
        useSessionCapabilities(SESSION_ID, { ...ctx, client, events: props.events }),
      { events },
    );
    await flush();
    const before = hook.result.current.capabilities?.DesktopStream.url;
    // A stale rotation (epoch 1 < known 2) is dropped; a fresh one (epoch 3) wins.
    const rotated = [
      fakeEvent(10, "stream.url.rotated", {
        url: "https://stale.example/vnc.html",
        token: "t",
        expiresAt: null,
        leaseEpoch: 1,
        transport: "vnc-ws",
        viewerId: null,
      }),
      fakeEvent(11, "stream.url.rotated", {
        url: "https://fresh.example/vnc.html",
        token: "t2",
        expiresAt: null,
        leaseEpoch: 3,
        transport: "vnc-ws",
        viewerId: null,
      }),
    ];
    await hook.rerender({ events: rotated });
    await flush();
    expect(hook.result.current.capabilities?.DesktopStream.url).not.toBe(before);
    expect(hook.result.current.capabilities?.DesktopStream.url).toContain("fresh.example");
    await hook.unmount();
  });

  test("attachDesktop on a headless backend never calls attachViewer (graceful)", async () => {
    let attachCalls = 0;
    const client = fakeClient({
      getStreamCapabilities: async () => fakeHeadlessCapabilities(),
      attachViewer: async () => {
        attachCalls += 1;
        throw new Error("should not be called");
      },
    });
    const hook = await renderHook(
      () => useSessionCapabilities(SESSION_ID, { ...ctx, client, attachDesktop: true }),
      undefined,
    );
    await flush();
    expect(attachCalls).toBe(0);
    expect(hook.result.current.state).toBe("ready");
    expect(hook.result.current.capabilities?.DesktopStream.transport).toBeNull();
    await hook.unmount();
  });

  test("attachTerminal on a firehose-only backend never acquires a holder", async () => {
    let attachCalls = 0;
    const client = fakeClient({
      getStreamCapabilities: async () => fakeHeadlessCapabilities(),
      attachViewer: async () => {
        attachCalls += 1;
        return fakeAttachResponse();
      },
    });
    const hook = await renderHook(
      () => useSessionCapabilities(SESSION_ID, { ...ctx, client, attachTerminal: true }),
      undefined,
    );
    await flush();
    expect(attachCalls).toBe(0);
    expect(hook.result.current.state).toBe("ready");
    await hook.unmount();
  });

  test.each(["cold", "draining"] as const)(
    "attachFiles explicitly reacquires a %s box for wake-on-edit",
    async (liveness) => {
      // Edit intent legitimately acquires a holder (that IS the wake), including
      // across teardown. Passive review stays capture-backed; this explicit path
      // asks the server to cold-create or safely re-arm before returning warm.
      let attachCalls = 0;
      const attachRequests: AttachViewerRequest[] = [];
      const client = fakeClient({
        getStreamCapabilities: async () =>
          liveness === "cold" ? fakeColdCapabilities() : fakeCapabilities({ liveness: "draining" }),
        attachViewer: async (_w: string, _s: string, opts: AttachViewerRequest) => {
          attachCalls += 1;
          attachRequests.push(opts);
          return fakeAttachResponse({
            terminalUrl: "https://terminal.example/should-not-fold",
            terminalToken: "unrequested",
            terminalTransport: "pty-ws",
          });
        },
        heartbeatViewer: async () => ({ alive: true }),
        detachViewer: async () => {},
      });
      const hook = await renderHook(
        () => useSessionCapabilities(SESSION_ID, { ...ctx, client, attachFiles: true }),
        undefined,
      );
      await flush();
      expect(attachCalls).toBe(1);
      expect(attachRequests[0]).toEqual({
        viewerId: expect.any(String),
        desktop: false,
        terminal: false,
        files: true,
        lastInteractionAgeMs: expect.any(Number),
      });
      expect(hook.result.current.capabilities?.Terminal.url).toBeNull();
      // A holder was minted → the box is live, not resting on the benign on-demand state.
      expect(hook.result.current.state).toBe("ready");
      await hook.unmount();
    },
  );

  test("terminal intent requests and folds only a fresh terminal grant", async () => {
    const attachRequests: AttachViewerRequest[] = [];
    const client = fakeClient({
      getStreamCapabilities: async () => fakeColdCapabilities(),
      attachViewer: async (_w, _s, opts = {}) => {
        attachRequests.push(opts);
        return fakeAttachResponse({
          dataPlaneUrl: null,
          streamToken: null,
          streamExpiresAt: null,
          transport: null,
          client: null,
          terminalUrl: "https://terminal.example/fresh",
          terminalToken: "fresh-terminal-token",
          terminalExpiresAt: "2026-08-09T12:02:00.000Z",
          terminalTransport: "pty-ws",
        });
      },
      heartbeatViewer: async () => ({ alive: true }),
      detachViewer: async () => {},
    });
    const hook = await renderHook(
      () => useSessionCapabilities(SESSION_ID, { ...ctx, client, attachTerminal: true }),
      undefined,
    );
    await flush();

    expect(attachRequests[0]).toEqual({
      viewerId: expect.any(String),
      desktop: false,
      terminal: true,
      files: false,
      lastInteractionAgeMs: expect.any(Number),
      renewsStreamTokens: true,
    });
    expect(hook.result.current.capabilities?.Terminal).toMatchObject({
      transport: "pty-ws",
      url: "https://terminal.example/fresh",
      token: "fresh-terminal-token",
      expiresAt: "2026-08-09T12:02:00.000Z",
    });
    expect(hook.result.current.capabilities?.DesktopStream.url).toBeNull();
    await hook.unmount();
  });

  test("an explicit terminal grant that degrades releases its holder and surfaces an error", async () => {
    const detached: string[] = [];
    const client = fakeClient({
      getStreamCapabilities: async () => fakeColdCapabilities(),
      attachViewer: async () =>
        fakeAttachResponse({
          terminalUrl: null,
          terminalToken: null,
          terminalExpiresAt: null,
          terminalTransport: null,
        }),
      detachViewer: async (_workspaceId, _sessionId, viewerId) => {
        detached.push(viewerId);
      },
    });
    const hook = await renderHook(
      () => useSessionCapabilities(SESSION_ID, { ...ctx, client, attachTerminal: true }),
      undefined,
    );
    await flush();

    expect(hook.result.current.state).toBe("error");
    expect(hook.result.current.error?.message).toBe("live plane unavailable");
    expect(detached).toEqual([fakeAttachResponse().viewerId]);
    await hook.unmount();
  });

  test("no attach intent: a cold session NEVER calls attachViewer — browsing is free (Refinement 1)", async () => {
    // With no desktop/terminal/edit intent, a cold lease must warm nothing: reviewing
    // capture-served Changes/Files costs zero Modal box-hours.
    let attachCalls = 0;
    const client = fakeClient({
      getStreamCapabilities: async () => fakeColdCapabilities(),
      attachViewer: async () => {
        attachCalls += 1;
        return fakeAttachResponse();
      },
    });
    const hook = await renderHook(
      () => useSessionCapabilities(SESSION_ID, { ...ctx, client, warmingPollMs: 20 }),
      undefined,
    );
    await flush(80);
    expect(attachCalls).toBe(0);
    expect(hook.result.current.state).toBe("on-demand");
    await hook.unmount();
  });

  test("disabled hook stays idle (panel collapsed)", async () => {
    const client = fakeClient({ getStreamCapabilities: async () => fakeCapabilities() });
    const hook = await renderHook(
      () => useSessionCapabilities(SESSION_ID, { ...ctx, client, enabled: false }),
      undefined,
    );
    await flush();
    expect(hook.result.current.state).toBe("idle");
    expect(hook.result.current.capabilities).toBeNull();
    await hook.unmount();
  });

  test("a session switch aborts the obsolete capability request", async () => {
    let obsoleteSignal: AbortSignal | undefined;
    const client = fakeClient({
      getStreamCapabilities: async (_workspaceId, sessionId, options) => {
        if (sessionId === SESSION_ID) {
          obsoleteSignal = options?.signal;
          return await new Promise<ReturnType<typeof fakeCapabilities>>(() => {});
        }
        return fakeCapabilities({ leaseEpoch: 22 });
      },
    });
    const hook = await renderHook(
      (props: { sessionId: string }) => useSessionCapabilities(props.sessionId, { ...ctx, client }),
      { sessionId: SESSION_ID },
    );
    await flush();
    expect(obsoleteSignal?.aborted).toBe(false);

    await hook.rerender({ sessionId: SECOND_SESSION_ID });
    await flush();

    expect(obsoleteSignal?.aborted).toBe(true);
    expect(hook.result.current.state).toBe("ready");
    expect(hook.result.current.capabilities?.leaseEpoch).toBe(22);
    await hook.unmount();
  });

  test("a session switch renders zero frames of the previous capability document", async () => {
    let resolveSecond: (value: ReturnType<typeof fakeCapabilities>) => void = () => {};
    const secondCapabilities = new Promise<ReturnType<typeof fakeCapabilities>>((resolve) => {
      resolveSecond = resolve;
    });
    const client = fakeClient({
      getStreamCapabilities: async (_workspaceId, sessionId) =>
        sessionId === SESSION_ID ? fakeCapabilities({ leaseEpoch: 11 }) : await secondCapabilities,
    });
    const observations: Array<{ sessionId: string; leaseEpoch: number | null }> = [];
    const hook = await renderHook(
      (props: { sessionId: string }) => {
        const result = useSessionCapabilities(props.sessionId, { ...ctx, client });
        observations.push({
          sessionId: props.sessionId,
          leaseEpoch: result.capabilities?.leaseEpoch ?? null,
        });
        return result;
      },
      { sessionId: SESSION_ID },
    );
    await flush();
    expect(hook.result.current.capabilities?.leaseEpoch).toBe(11);
    observations.length = 0;

    await hook.rerender({ sessionId: SECOND_SESSION_ID });
    expect(
      observations.some(
        (observation) =>
          observation.sessionId === SECOND_SESSION_ID && observation.leaseEpoch === 11,
      ),
    ).toBe(false);
    expect(hook.result.current.capabilities).toBeNull();

    await actRun(() => resolveSecond(fakeCapabilities({ leaseEpoch: 22 })));
    await flush();
    expect(hook.result.current.capabilities?.leaseEpoch).toBe(22);
    await hook.unmount();
  });

  test("a late viewer attach is released against its original session after identity loss", async () => {
    let resolveAttach: (value: ReturnType<typeof fakeAttachResponse>) => void = () => {};
    const attachResult = new Promise<ReturnType<typeof fakeAttachResponse>>((resolve) => {
      resolveAttach = resolve;
    });
    const detached: Array<{ sessionId: string; viewerId: string }> = [];
    let requestedViewerId: string | undefined;
    const client = fakeClient({
      getStreamCapabilities: async (_workspaceId, sessionId) =>
        sessionId === SESSION_ID ? fakeCapabilities() : fakeHeadlessCapabilities(),
      attachViewer: async (_workspaceId, _sessionId, request) => {
        requestedViewerId = request?.viewerId;
        return await attachResult;
      },
      detachViewer: async (_workspaceId, sessionId, viewerId) => {
        detached.push({ sessionId, viewerId });
      },
    });
    const hook = await renderHook(
      (props: { sessionId: string }) =>
        useSessionCapabilities(props.sessionId, { ...ctx, client, attachDesktop: true }),
      { sessionId: SESSION_ID },
    );
    await flush();

    await hook.rerender({ sessionId: SECOND_SESSION_ID });
    await actRun(() => resolveAttach(fakeAttachResponse()));
    await flush();

    expect(detached).toEqual([
      // Released at the identity switch, before the attach answered.
      { sessionId: SESSION_ID, viewerId: requestedViewerId! },
      // And whatever holder the late answer names, against the old session.
      {
        sessionId: SESSION_ID,
        viewerId: "44444444-4444-4444-8444-444444444444",
      },
    ]);
    expect(hook.result.current.viewerId).toBeNull();
    await hook.unmount();
  });

  test("re-negotiating the same session re-attaches the held viewer instead of releasing it", async () => {
    // Every turn or provision edge re-negotiates. Releasing the holder there
    // and acquiring a new one cost a DELETE per edge (the release acceptance
    // saw 43 of them in one live phase) and let the session's viewer count dip
    // to zero under the people watching it.
    const attaches: Array<string | undefined> = [];
    const detached: Array<{ sessionId: string; viewerId: string }> = [];
    const client = fakeClient({
      getStreamCapabilities: async () => fakeCapabilities(),
      attachViewer: async (_workspaceId, _sessionId, request) => {
        attaches.push(request?.viewerId);
        return fakeAttachResponse({ viewerId: request?.viewerId ?? crypto.randomUUID() });
      },
      heartbeatViewer: async () => ({ alive: true }),
      detachViewer: async (_workspaceId, sessionId, viewerId) => {
        detached.push({ sessionId, viewerId });
      },
    });
    const hook = await renderHook(
      (props: { sessionId: string }) =>
        useSessionCapabilities(props.sessionId, { ...ctx, client, attachDesktop: true }),
      { sessionId: SESSION_ID },
    );
    await flush();
    const held = hook.result.current.viewerId;
    expect(held).toMatch(/^[0-9a-f-]{36}$/);

    await actRun(() => hook.result.current.renegotiate());
    await flush();
    await actRun(() => hook.result.current.renegotiate());
    await flush();

    expect(detached).toEqual([]);
    expect(attaches).toEqual([held!, held!, held!]);
    expect(hook.result.current.viewerId).toBe(held);
    expect(hook.result.current.state).toBe("ready");

    // Leaving the session still releases it, against that session.
    await hook.rerender({ sessionId: SECOND_SESSION_ID });
    await flush();
    expect(detached).toEqual([{ sessionId: SESSION_ID, viewerId: held! }]);
    await hook.unmount();
  });

  test("unmounting and closing the plane release a held viewer", async () => {
    const detached: string[] = [];
    const client = fakeClient({
      getStreamCapabilities: async () => fakeCapabilities(),
      attachViewer: async (_workspaceId, _sessionId, request) =>
        fakeAttachResponse({ viewerId: request?.viewerId ?? crypto.randomUUID() }),
      heartbeatViewer: async () => ({ alive: true }),
      detachViewer: async (_workspaceId, _sessionId, viewerId) => {
        detached.push(viewerId);
      },
    });
    const hook = await renderHook(
      (props: { attachDesktop: boolean }) =>
        useSessionCapabilities(SESSION_ID, { ...ctx, client, attachDesktop: props.attachDesktop }),
      { attachDesktop: true },
    );
    await flush();
    const first = hook.result.current.viewerId!;
    // No plane wanted any more: the holder is released, not carried.
    await hook.rerender({ attachDesktop: false });
    await flush();
    expect(detached).toEqual([first]);
    expect(hook.result.current.viewerId).toBeNull();

    await hook.rerender({ attachDesktop: true });
    await flush();
    const second = hook.result.current.viewerId!;
    expect(second).not.toBe(first);
    await hook.unmount();
    await flush();
    expect(detached).toEqual([first, second]);
  });

  test("a refused re-attach of a held viewer releases that holder", async () => {
    let refuse = false;
    const detached: string[] = [];
    const client = fakeClient({
      getStreamCapabilities: async () => fakeCapabilities(),
      attachViewer: async (_workspaceId, _sessionId, request) => {
        if (refuse) throw new OpenGeniApiError(429, "viewer limit reached");
        return fakeAttachResponse({ viewerId: request?.viewerId ?? crypto.randomUUID() });
      },
      heartbeatViewer: async () => ({ alive: true }),
      detachViewer: async (_workspaceId, _sessionId, viewerId) => {
        detached.push(viewerId);
      },
    });
    const hook = await renderHook(
      () => useSessionCapabilities(SESSION_ID, { ...ctx, client, attachDesktop: true }),
      undefined,
    );
    await flush();
    const held = hook.result.current.viewerId!;
    refuse = true;
    await actRun(() => hook.result.current.renegotiate());
    await flush();
    expect(detached).toEqual([held]);
    expect(hook.result.current.viewerCapReached).toBe(true);
    await hook.unmount();
    await flush();
    expect(detached).toEqual([held]);
  });
});

describe("useSandboxTerminal", () => {
  test("projects the agent firehose + pty output into ordered chunks", async () => {
    const events: SessionEvent[] = [
      fakeEvent(1, "sandbox.command.output.delta", { stream: "stdout", chunk: "hello\n" }),
      fakeEvent(2, "terminal.pty.started", {
        ptyId: "p1",
        cols: 80,
        rows: 24,
        shell: "/bin/bash",
        cwd: "",
      }),
      fakeEvent(3, "terminal.pty.output.delta", {
        ptyId: "p1",
        stream: "stdout",
        chunk: "$ ls\n",
        seq: 0,
      }),
      fakeEvent(4, "terminal.pty.output.delta", {
        ptyId: "p1",
        stream: "stderr",
        chunk: "oops\n",
        seq: 1,
      }),
    ];
    const client = fakeClient({});
    const hook = await renderHook(
      () => useSandboxTerminal(SESSION_ID, { client, workspaceId: WORKSPACE_ID, events }),
      undefined,
    );
    await flush();
    const result = hook.result.current;
    expect(result.chunks.map((c) => c.text)).toEqual(["hello\n", "$ ls\n", "oops\n"]);
    expect(result.running).toBe(true);
    // The default pty (supportsInput true on started) yields a write fn.
    expect(typeof result.write).toBe("function");
    await hook.unmount();
  });

  test("interactive mode OPENS a pty and exposes write before the started event arrives", async () => {
    // The read-only bug: nothing ever opened a PTY, so write stayed null and the
    // terminal could only watch. interactive:true must call terminalPtyOpen and
    // surface `write` immediately (bound to the returned ptyId), then close on
    // unmount.
    const opens: unknown[] = [];
    const writes: { ptyId: string; data: string }[] = [];
    const closes: string[] = [];
    const client = fakeClient({
      terminalPtyOpen: async () => {
        opens.push(true);
        return { ptyId: "opened-1", streamVia: "sse-events" as const, supportsInput: true };
      },
      terminalPtyWrite: async (_ws, _s, req) => {
        writes.push(req);
      },
      terminalPtyClose: async (_ws, _s, req) => {
        closes.push(req.ptyId);
      },
    });
    const hook = await renderHook(
      // No started event yet — write must still be live off the open's response.
      () =>
        useSandboxTerminal(SESSION_ID, {
          client,
          workspaceId: WORKSPACE_ID,
          events: [],
          interactive: true,
        }),
      undefined,
    );
    await flush();
    expect(opens.length).toBe(1);
    expect(hook.result.current.activePtyId).toBe("opened-1");
    expect(typeof hook.result.current.write).toBe("function");
    hook.result.current.write?.("ls\n");
    await flush();
    expect(writes).toEqual([{ ptyId: "opened-1", data: "ls\n" }]);
    await hook.unmount();
    await flush();
    expect(closes).toContain("opened-1");
  });

  test("non-interactive (default) NEVER opens a pty (projection-only)", async () => {
    let opened = false;
    const client = fakeClient({
      terminalPtyOpen: async () => {
        opened = true;
        return { ptyId: "x", streamVia: "sse-events" as const, supportsInput: true };
      },
    });
    const hook = await renderHook(
      () => useSandboxTerminal(SESSION_ID, { client, workspaceId: WORKSPACE_ID, events: [] }),
      undefined,
    );
    await flush();
    expect(opened).toBe(false);
    expect(hook.result.current.write).toBeNull();
    await hook.unmount();
  });

  test("interactive mode does not open a PTY until a draining lease becomes warm", async () => {
    let opens = 0;
    const client = fakeClient({
      terminalPtyOpen: async () => {
        opens += 1;
        return { ptyId: "opened-1", streamVia: "sse-events" as const, supportsInput: true };
      },
      terminalPtyClose: async () => {},
    });
    const hook = await renderHook(
      (props: { liveness: string }) =>
        useSandboxTerminal(SESSION_ID, {
          client,
          workspaceId: WORKSPACE_ID,
          events: [],
          interactive: true,
          liveness: props.liveness,
        }),
      { liveness: "draining" },
    );
    await flush();
    expect(opens).toBe(0);

    await hook.rerender({ liveness: "warm" });
    await flush();
    expect(opens).toBe(1);
    expect(hook.result.current.activePtyId).toBe("opened-1");
    await hook.unmount();
  });

  test("a closed pty stops running and drops the write fn", async () => {
    const events: SessionEvent[] = [
      fakeEvent(1, "terminal.pty.started", {
        ptyId: "p1",
        cols: 80,
        rows: 24,
        shell: "/bin/bash",
        cwd: "",
      }),
      fakeEvent(2, "terminal.pty.exited", { ptyId: "p1", exitCode: 0, reason: "exit" }),
    ];
    const hook = await renderHook(
      () =>
        useSandboxTerminal(SESSION_ID, {
          client: fakeClient({}),
          workspaceId: WORKSPACE_ID,
          events,
        }),
      undefined,
    );
    await flush();
    expect(hook.result.current.running).toBe(false);
    expect(hook.result.current.write).toBeNull();
    await hook.unmount();
  });

  test("a session switch renders zero frames of the old PTY and filters retained old events", async () => {
    let resolveSecond: (value: {
      ptyId: string;
      streamVia: "sse-events";
      supportsInput: true;
    }) => void = () => {};
    const secondOpen = new Promise<{
      ptyId: string;
      streamVia: "sse-events";
      supportsInput: true;
    }>((resolve) => {
      resolveSecond = resolve;
    });
    const oldEvents = [
      fakeEvent(1, "terminal.pty.output.delta", {
        ptyId: "opened-old",
        stream: "stdout",
        chunk: "old-session-secret\n",
        seq: 0,
      }),
    ];
    const client = fakeClient({
      terminalPtyOpen: async (_workspaceId, sessionId) =>
        sessionId === SESSION_ID
          ? { ptyId: "opened-old", streamVia: "sse-events" as const, supportsInput: true }
          : await secondOpen,
      terminalPtyClose: async () => {},
    });
    const observations: Array<{ sessionId: string; activePtyId: string | null }> = [];
    const hook = await renderHook(
      (props: { sessionId: string }) => {
        const result = useSandboxTerminal(props.sessionId, {
          client,
          workspaceId: WORKSPACE_ID,
          events: oldEvents,
          interactive: true,
        });
        observations.push({ sessionId: props.sessionId, activePtyId: result.activePtyId });
        return result;
      },
      { sessionId: SESSION_ID },
    );
    await flush();
    expect(hook.result.current.activePtyId).toBe("opened-old");
    expect(hook.result.current.chunks.map((chunk) => chunk.text)).toContain("old-session-secret\n");
    observations.length = 0;

    await hook.rerender({ sessionId: SECOND_SESSION_ID });

    expect(
      observations.some(
        (observation) =>
          observation.sessionId === SECOND_SESSION_ID && observation.activePtyId === "opened-old",
      ),
    ).toBe(false);
    expect(hook.result.current.activePtyId).toBeNull();
    expect(hook.result.current.chunks).toEqual([]);

    await actRun(() =>
      resolveSecond({ ptyId: "opened-new", streamVia: "sse-events", supportsInput: true }),
    );
    await flush();
    expect(hook.result.current.activePtyId).toBe("opened-new");
    await hook.unmount();
  });

  test("a late write failure from the old session cannot reopen the new session PTY", async () => {
    let rejectOldWrite: (cause: Error) => void = () => {};
    const oldWrite = new Promise<void>((_resolve, reject) => {
      rejectOldWrite = reject;
    });
    const opened: string[] = [];
    const client = fakeClient({
      terminalPtyOpen: async (_workspaceId, sessionId) => {
        opened.push(sessionId);
        return {
          ptyId: sessionId === SESSION_ID ? "opened-old" : "opened-new",
          streamVia: "sse-events" as const,
          supportsInput: true,
        };
      },
      terminalPtyWrite: async (_workspaceId, sessionId) => {
        if (sessionId === SESSION_ID) await oldWrite;
      },
      terminalPtyClose: async () => {},
    });
    const hook = await renderHook(
      (props: { sessionId: string }) =>
        useSandboxTerminal(props.sessionId, {
          client,
          workspaceId: WORKSPACE_ID,
          events: [],
          interactive: true,
        }),
      { sessionId: SESSION_ID },
    );
    await flush();
    hook.result.current.write?.("pwd\n");
    await hook.rerender({ sessionId: SECOND_SESSION_ID });
    await flush();
    expect(hook.result.current.activePtyId).toBe("opened-new");

    await actRun(() => rejectOldWrite(new OpenGeniApiError(409, "pty session lost")));
    await flush();

    expect(hook.result.current.activePtyId).toBe("opened-new");
    expect(opened).toEqual([SESSION_ID, SECOND_SESSION_ID]);
    await hook.unmount();
  });
});

describe("useSandboxFiles", () => {
  test("lists the tree (depth 1) and overlays git status, expands lazily", async () => {
    const listCalls: string[] = [];
    let batchCalls = 0;
    let activeProviderReads = 0;
    let maxActiveProviderReads = 0;
    const initialReadOrder: string[] = [];
    const gitStatus: SessionClientLike<ChatClient>["gitStatus"] = async () => ({
      isRepo: true,
      head: "main",
      detached: false,
      upstream: null,
      ahead: 0,
      behind: 0,
      files: [
        {
          path: "src/app.ts",
          oldPath: null,
          index: null,
          worktree: "modified",
          isConflicted: false,
        },
      ],
      revision: 1,
    });
    const client = fakeClient({
      gitStatus,
      gitReadBatch: async (workspaceId, sessionId, request, options) => {
        activeProviderReads += 1;
        maxActiveProviderReads = Math.max(maxActiveProviderReads, activeProviderReads);
        initialReadOrder.push("git");
        const results = await Promise.all(
          request.requests.map(async (item) => ({
            status: await gitStatus(workspaceId, sessionId, item.status, options),
          })),
        );
        activeProviderReads -= 1;
        return { results };
      },
      fsListBatch: async (workspaceId, sessionId, request, options) => {
        batchCalls += 1;
        activeProviderReads += 1;
        maxActiveProviderReads = Math.max(maxActiveProviderReads, activeProviderReads);
        initialReadOrder.push("files");
        const response = {
          results: await Promise.all(
            request.requests.map(
              async (item) => await client.fsList(workspaceId, sessionId, item, options),
            ),
          ),
        };
        activeProviderReads -= 1;
        return response;
      },
      fsList: async (_ws, _s, req) => {
        listCalls.push(req?.path ?? "");
        if ((req?.path ?? "") === "src") {
          return {
            root: {
              name: "src",
              path: "src",
              type: "dir",
              sizeBytes: null,
              mtimeMs: null,
              mode: null,
              truncated: false,
              children: [
                {
                  name: "app.ts",
                  path: "src/app.ts",
                  type: "file",
                  sizeBytes: 100,
                  mtimeMs: null,
                  mode: null,
                  truncated: false,
                },
              ],
            },
            revision: 1,
            truncated: false,
          };
        }
        return {
          root: {
            name: "",
            path: "",
            type: "dir",
            sizeBytes: null,
            mtimeMs: null,
            mode: null,
            truncated: false,
            children: [
              {
                name: "src",
                path: "src",
                type: "dir",
                sizeBytes: null,
                mtimeMs: null,
                mode: null,
                truncated: false,
              },
              {
                name: "README.md",
                path: "README.md",
                type: "file",
                sizeBytes: 10,
                mtimeMs: null,
                mode: null,
                truncated: false,
              },
            ],
          },
          revision: 1,
          truncated: false,
        };
      },
    });
    const hook = await renderHook(
      () => useSandboxFiles(SESSION_ID, { client, workspaceId: WORKSPACE_ID }),
      undefined,
    );
    await flush();
    expect(hook.result.current.tree.map((n) => n.name)).toEqual(["src", "README.md"]);
    // Lazy expand "src".
    await actRun(() => hook.result.current.expand("src"));
    await flush();
    const src = hook.result.current.tree.find((n) => n.path === "src");
    expect(src?.children?.[0]?.name).toBe("app.ts");
    // The modified file carries the git-status overlay.
    expect(src?.children?.[0]?.status).toBe("modified");
    expect(batchCalls).toBe(1);
    expect(maxActiveProviderReads).toBe(1);
    expect(initialReadOrder.slice(0, 2)).toEqual(["files", "git"]);
    expect(listCalls).toContain("src");
    await hook.unmount();
  });

  test("canonical roots keep list, tree, status, and top-level mutations in one namespace", async () => {
    const listedPaths: string[] = [];
    const route = { epoch: 9, root: "/workspace" };
    let created = false;
    const client = fakeClient({
      gitStatus: async (_workspaceId, _sessionId, request) => {
        expect(request?.path).toBe("/workspace");
        return {
          isRepo: true,
          head: "main",
          detached: false,
          upstream: null,
          ahead: 0,
          behind: 0,
          files: [
            {
              path: "README.md",
              oldPath: null,
              index: null,
              worktree: "modified",
              isConflicted: false,
            },
          ],
          revision: 1,
        };
      },
      fsList: async (_workspaceId, _sessionId, request) => {
        const path = request?.path ?? "";
        listedPaths.push(path);
        expect(request?.route).toEqual(route);
        return {
          root: {
            name: "workspace",
            path: "/workspace",
            type: "dir",
            sizeBytes: null,
            mtimeMs: null,
            mode: null,
            truncated: false,
            children: [
              {
                name: "README.md",
                path: "/workspace/README.md",
                type: "file",
                sizeBytes: 10,
                mtimeMs: null,
                mode: null,
                truncated: false,
              },
              ...(created
                ? [
                    {
                      name: "new",
                      path: "/workspace/new",
                      type: "dir" as const,
                      sizeBytes: null,
                      mtimeMs: null,
                      mode: null,
                      truncated: false,
                      children: [],
                    },
                  ]
                : []),
            ],
          },
          revision: 1,
          truncated: false,
        };
      },
      fsMkdir: async (_workspaceId, _sessionId, request) => {
        expect(request.path).toBe("/workspace/new");
        expect(request.route).toEqual(route);
        created = true;
        return { path: request.path, revision: 2 };
      },
    });
    const hook = await renderHook(
      () =>
        useSandboxFiles(SESSION_ID, {
          client,
          workspaceId: WORKSPACE_ID,
          rootPath: "/workspace",
          route,
        }),
      undefined,
    );
    await flush();

    expect(listedPaths[0]).toBe("/workspace");
    expect(hook.result.current.tree[0]).toMatchObject({
      path: "/workspace/README.md",
      status: "modified",
    });
    await actRun(() => hook.result.current.createDir("/workspace/new"));
    await flush();
    expect(hook.result.current.tree.some((node) => node.path === "/workspace/new")).toBe(true);
    expect(listedPaths).toContain("/workspace");
    await hook.unmount();
  });

  test("UNC roots keep both leading separators across repository frontier prefetch", async () => {
    const root = "//server/share/repo";
    const listedPaths: string[] = [];
    const client = fakeClient({
      fsList: async (_workspaceId, _sessionId, request) => {
        const path = request?.path ?? "";
        listedPaths.push(path);
        return {
          root: {
            name: path.split("/").filter(Boolean).at(-1) ?? "",
            path,
            type: "dir",
            sizeBytes: null,
            mtimeMs: null,
            mode: null,
            children: [],
            truncated: false,
          },
          revision: 1,
          truncated: false,
        };
      },
      gitStatus: async () => ({
        isRepo: false,
        head: null,
        detached: false,
        upstream: null,
        ahead: 0,
        behind: 0,
        files: [],
        revision: 1,
      }),
    });
    const hook = await renderHook(
      () =>
        useSandboxFiles(SESSION_ID, {
          client,
          workspaceId: WORKSPACE_ID,
          rootPath: root,
          repoPaths: ["packages/app"],
        }),
      undefined,
    );
    await flush();

    expect(listedPaths).toContain(root);
    expect(listedPaths).toContain("//server/share/repo/packages");
    expect(listedPaths).toContain("//server/share/repo/packages/app");
    expect(listedPaths.some((path) => path.startsWith("/server/"))).toBe(false);
    await hook.unmount();
  });

  test("a depth-bounded dir (children: []) is treated as unexpanded so lazy expand fires", async () => {
    // The REAL bug: a live depth-1 fsList returns each dir at the boundary with
    // `children: []` (listed, but grandchildren not). If we kept `[]` the
    // FileBrowser's `children === undefined` lazy-expand guard never fires and
    // clicking the folder does nothing. fsNodeToTree must map empty -> undefined.
    const client = fakeClient({
      gitStatus: async () => ({
        isRepo: false,
        head: null,
        detached: false,
        upstream: null,
        ahead: 0,
        behind: 0,
        files: [],
        revision: 0,
      }),
      fsList: async () => ({
        root: {
          name: "",
          path: "",
          type: "dir",
          sizeBytes: null,
          mtimeMs: null,
          mode: null,
          truncated: false,
          children: [
            // The provider returns an EMPTY children array for the depth-boundary dir.
            {
              name: ".config",
              path: ".config",
              type: "dir",
              sizeBytes: null,
              mtimeMs: 1,
              mode: 493,
              truncated: false,
              children: [],
            },
          ],
        },
        revision: 0,
        truncated: false,
      }),
    });
    const hook = await renderHook(
      () => useSandboxFiles(SESSION_ID, { client, workspaceId: WORKSPACE_ID }),
      undefined,
    );
    await flush();
    const dir = hook.result.current.tree.find((n) => n.path === ".config");
    expect(dir?.kind).toBe("dir");
    // children must be UNDEFINED (the unexpanded marker), NOT [] — else expand
    // is dead and the folder renders as a permanently-empty leaf.
    expect(dir?.children).toBeUndefined();
    await hook.unmount();
  });

  test("createFile is OPTIMISTIC: the node appears immediately, expansion preserved, no root re-list", async () => {
    let rootLists = 0;
    const writes: string[] = [];
    const client = fakeClient({
      gitStatus: async () => ({
        isRepo: false,
        head: null,
        detached: false,
        upstream: null,
        ahead: 0,
        behind: 0,
        files: [],
        revision: 0,
      }),
      fsList: async (_ws, _s, req) => {
        const path = req?.path ?? "";
        if (path === "") rootLists++;
        if (path === "src") {
          // After the create, a real server re-list of src includes the new file.
          const children = [
            {
              name: "app.ts",
              path: "src/app.ts",
              type: "file" as const,
              sizeBytes: 1,
              mtimeMs: null,
              mode: null,
              truncated: false,
            },
          ];
          if (writes.includes("src/new.ts")) {
            children.push({
              name: "new.ts",
              path: "src/new.ts",
              type: "file" as const,
              sizeBytes: 0,
              mtimeMs: null,
              mode: null,
              truncated: false,
            });
          }
          return {
            root: {
              name: "src",
              path: "src",
              type: "dir" as const,
              sizeBytes: null,
              mtimeMs: null,
              mode: null,
              truncated: false,
              children,
            },
            revision: 0,
            truncated: false,
          };
        }
        return {
          root: {
            name: "",
            path: "",
            type: "dir",
            sizeBytes: null,
            mtimeMs: null,
            mode: null,
            truncated: false,
            children: [
              {
                name: "src",
                path: "src",
                type: "dir",
                sizeBytes: null,
                mtimeMs: null,
                mode: null,
                truncated: false,
              },
            ],
          },
          revision: 0,
          truncated: false,
        };
      },
      fsWrite: async (_ws, _s, req) => {
        writes.push(req.path);
        return { path: req.path, sizeBytes: 0, revision: 5 };
      },
    });
    const hook = await renderHook(
      () => useSandboxFiles(SESSION_ID, { client, workspaceId: WORKSPACE_ID }),
      undefined,
    );
    await flush();
    // Expand src so it has loaded children we must NOT lose.
    await actRun(() => hook.result.current.expand("src"));
    await flush();
    expect(hook.result.current.tree.find((n) => n.path === "src")?.children?.length).toBe(1);
    const rootListsBefore = rootLists;

    await actRun(() => hook.result.current.createFile("src/new.ts"));
    await flush();
    const src = hook.result.current.tree.find((n) => n.path === "src");
    // The new file is spliced in (optimistic) AND the existing app.ts survives —
    // no collapse. The write went through.
    expect(src?.children?.map((c) => c.name).sort()).toEqual(["app.ts", "new.ts"]);
    expect(writes).toEqual(["src/new.ts"]);
    // NO root re-list happened (the old flow did a full root collapse-reload here).
    expect(rootLists).toBe(rootListsBefore);
    await hook.unmount();
  });

  test("a failed optimistic mutation REVERTS the tree and reports via onMutationError", async () => {
    const errors: { op: string; message: string }[] = [];
    const client = fakeClient({
      gitStatus: async () => ({
        isRepo: false,
        head: null,
        detached: false,
        upstream: null,
        ahead: 0,
        behind: 0,
        files: [],
        revision: 0,
      }),
      fsList: async () => ({
        root: {
          name: "",
          path: "",
          type: "dir",
          sizeBytes: null,
          mtimeMs: null,
          mode: null,
          truncated: false,
          children: [
            {
              name: "a.ts",
              path: "a.ts",
              type: "file",
              sizeBytes: 1,
              mtimeMs: null,
              mode: null,
              truncated: false,
            },
          ],
        },
        revision: 0,
        truncated: false,
      }),
      fsWrite: async () => {
        throw new OpenGeniApiError(409, "destination exists");
      },
    });
    const hook = await renderHook(
      () =>
        useSandboxFiles(SESSION_ID, {
          client,
          workspaceId: WORKSPACE_ID,
          onMutationError: (e, op) => errors.push({ op, message: e.message }),
        }),
      undefined,
    );
    await flush();
    await actRun(() => hook.result.current.createFile("b.ts").catch(() => {}));
    await flush();
    // The optimistic b.ts was rolled back — only the original a.ts remains.
    expect(hook.result.current.tree.map((n) => n.name)).toEqual(["a.ts"]);
    expect(errors).toHaveLength(1);
    expect(errors[0]?.op).toBe("create file");
    expect(errors[0]?.message).toContain("destination exists");
    await hook.unmount();
  });

  test("self-emitted fs.changed (source:write) is IGNORED — no re-list, no collapse", async () => {
    let listCalls = 0;
    const client = fakeClient({
      gitStatus: async () => ({
        isRepo: false,
        head: null,
        detached: false,
        upstream: null,
        ahead: 0,
        behind: 0,
        files: [],
        revision: 0,
      }),
      fsList: async () => {
        listCalls++;
        return {
          root: {
            name: "",
            path: "",
            type: "dir",
            sizeBytes: null,
            mtimeMs: null,
            mode: null,
            truncated: false,
            children: [
              {
                name: "a.ts",
                path: "a.ts",
                type: "file",
                sizeBytes: 1,
                mtimeMs: null,
                mode: null,
                truncated: false,
              },
            ],
          },
          revision: 0,
          truncated: false,
        };
      },
    });
    const hook = await renderHook(
      (props: { events: SessionEvent[] }) =>
        useSandboxFiles(SESSION_ID, { client, workspaceId: WORKSPACE_ID, events: props.events }),
      { events: [] as SessionEvent[] },
    );
    await flush();
    const listsAfterInitial = listCalls;
    // A self-emitted write echo must NOT trigger any reconcile/list.
    await hook.rerender({
      events: [
        fakeEvent(1, "fs.changed", {
          changes: [{ path: "a.ts", kind: "modified", isDir: false, sizeBytes: 2 }],
          source: "write",
          revision: 1,
          leaseEpoch: 0,
        }),
      ],
    });
    await flush(220);
    expect(listCalls).toBe(listsAfterInitial);
    await hook.unmount();
  });

  test("an EXTERNAL fs.changed reconciles ONLY the affected parent (targeted, not root collapse)", async () => {
    const listPaths: string[] = [];
    const client = fakeClient({
      gitStatus: async () => ({
        isRepo: false,
        head: null,
        detached: false,
        upstream: null,
        ahead: 0,
        behind: 0,
        files: [],
        revision: 0,
      }),
      fsList: async (_ws, _s, req) => {
        const path = req?.path ?? "";
        listPaths.push(path);
        if (path === "src") {
          return {
            root: {
              name: "src",
              path: "src",
              type: "dir",
              sizeBytes: null,
              mtimeMs: null,
              mode: null,
              truncated: false,
              children: [
                {
                  name: "app.ts",
                  path: "src/app.ts",
                  type: "file",
                  sizeBytes: 1,
                  mtimeMs: null,
                  mode: null,
                  truncated: false,
                },
                {
                  name: "added.ts",
                  path: "src/added.ts",
                  type: "file",
                  sizeBytes: 3,
                  mtimeMs: null,
                  mode: null,
                  truncated: false,
                },
              ],
            },
            revision: 0,
            truncated: false,
          };
        }
        return {
          root: {
            name: "",
            path: "",
            type: "dir",
            sizeBytes: null,
            mtimeMs: null,
            mode: null,
            truncated: false,
            children: [
              {
                name: "src",
                path: "src",
                type: "dir",
                sizeBytes: null,
                mtimeMs: null,
                mode: null,
                truncated: false,
              },
            ],
          },
          revision: 0,
          truncated: false,
        };
      },
    });
    const hook = await renderHook(
      (props: { events: SessionEvent[] }) =>
        useSandboxFiles(SESSION_ID, { client, workspaceId: WORKSPACE_ID, events: props.events }),
      { events: [] as SessionEvent[] },
    );
    await flush();
    await actRun(() => hook.result.current.expand("src"));
    await flush();
    listPaths.length = 0;
    // The AGENT writes src/added.ts → reconcile ONLY "src" (not a root re-list).
    await hook.rerender({
      events: [
        fakeEvent(1, "fs.changed", {
          changes: [{ path: "src/added.ts", kind: "created", isDir: false, sizeBytes: 3 }],
          source: "agent",
          revision: 7,
          leaseEpoch: 0,
        }),
      ],
    });
    await flush(220);
    expect(listPaths).toEqual(["src"]);
    const src = hook.result.current.tree.find((n) => n.path === "src");
    expect(src?.children?.map((c) => c.name).sort()).toEqual(["added.ts", "app.ts"]);
    await hook.unmount();
  });

  test("readFile proxies fs.read for the viewer pane (no repo required)", async () => {
    const reads: string[] = [];
    const client = fakeClient({
      gitStatus: async () => ({
        isRepo: false,
        head: null,
        detached: false,
        upstream: null,
        ahead: 0,
        behind: 0,
        files: [],
        revision: 0,
      }),
      fsList: async () => ({
        root: {
          name: "",
          path: "",
          type: "dir",
          sizeBytes: null,
          mtimeMs: null,
          mode: null,
          truncated: false,
          children: [
            {
              name: "main.ts",
              path: "main.ts",
              type: "file",
              sizeBytes: 12,
              mtimeMs: null,
              mode: null,
              truncated: false,
            },
          ],
        },
        revision: 0,
        truncated: false,
      }),
      fsRead: async (_ws, _s, req) => {
        reads.push(req.path);
        return {
          path: req.path,
          encoding: "utf8" as const,
          content: "export {}\n",
          sizeBytes: 10,
          truncated: false,
          isBinary: false,
          revision: 0,
        };
      },
    });
    const hook = await renderHook(
      () => useSandboxFiles(SESSION_ID, { client, workspaceId: WORKSPACE_ID }),
      undefined,
    );
    await flush();
    const res = await hook.result.current.readFile("main.ts");
    expect(res.content).toBe("export {}\n");
    expect(reads).toEqual(["main.ts"]);
    await hook.unmount();
  });
});

describe("useSandboxGit", () => {
  test("projects status + diff into the Pierre hunk contract", async () => {
    const client = fakeClient({
      gitStatus: async () => ({
        isRepo: true,
        head: "feature",
        detached: false,
        upstream: "origin/feature",
        ahead: 1,
        behind: 0,
        files: [],
        revision: 1,
      }),
      gitDiff: async () => ({
        files: [
          {
            path: "a.ts",
            oldPath: null,
            status: "modified",
            isBinary: false,
            isImage: false,
            additions: 1,
            deletions: 0,
            truncated: false,
            hunks: [
              {
                oldStart: 1,
                oldLines: 0,
                newStart: 1,
                newLines: 1,
                header: "@@",
                lines: [{ type: "add", oldNo: null, newNo: 1, text: "x" }],
              },
            ],
          },
        ],
        revision: 1,
      }),
    });
    const hook = await renderHook(
      () => useSandboxGit(SESSION_ID, { client, workspaceId: WORKSPACE_ID }),
      undefined,
    );
    await flush();
    expect(hook.result.current.isRepo).toBe(true);
    expect(hook.result.current.branch).toBe("feature");
    expect(hook.result.current.ahead).toBe(1);
    expect(hook.result.current.diff[0]?.hunks[0]?.lines[0]?.type).toBe("add");
    await hook.unmount();
  });

  test("warm multi-repo mode reads every advertised root and qualifies its diff", async () => {
    const statusRoots: string[] = [];
    const diffRoots: string[] = [];
    const includeUntracked: (boolean | undefined)[] = [];
    let batchCalls = 0;
    const gitStatus: SessionClientLike<ChatClient>["gitStatus"] = async (
      _workspaceId,
      _sessionId,
      request,
    ) => {
      const root = request?.path ?? "";
      statusRoots.push(root);
      return {
        isRepo: true,
        head: `${root}-main`,
        detached: false,
        upstream: null,
        ahead: root === "api" ? 1 : 0,
        behind: root === "web" ? 2 : 0,
        files: [],
        revision: 1,
      };
    };
    const gitDiff: SessionClientLike<ChatClient>["gitDiff"] = async (
      _workspaceId,
      _sessionId,
      request,
    ) => {
      const root = request?.path ?? "";
      diffRoots.push(root);
      includeUntracked.push(request?.includeUntracked);
      return {
        files: [fakeFileDiff({ path: root === "api" ? "src/server.ts" : "src/app.tsx" })],
        revision: 1,
      };
    };
    const client = fakeClient({
      gitStatus,
      gitDiff,
      gitReadBatch: async (workspaceId, sessionId, request, options) => {
        batchCalls += 1;
        return {
          results: await Promise.all(
            request.requests.map(async (item) => ({
              status: await gitStatus(workspaceId, sessionId, item.status, options),
              ...(item.diff
                ? { diff: await gitDiff(workspaceId, sessionId, item.diff, options) }
                : {}),
            })),
          ),
        };
      },
    });
    const hook = await renderHook(
      () =>
        useSandboxGit(SESSION_ID, {
          client,
          workspaceId: WORKSPACE_ID,
          liveness: "warm",
          repoPaths: ["api", "web"],
        }),
      undefined,
    );
    await flush();

    expect(statusRoots).toEqual(["api", "web"]);
    expect(diffRoots).toEqual(["api", "web"]);
    expect(includeUntracked).toEqual([true, true]);
    expect(batchCalls).toBe(1);
    expect(hook.result.current.repoCount).toBe(2);
    expect(hook.result.current.repoRoots).toEqual(["api", "web"]);
    expect(hook.result.current.branch).toBeNull();
    expect(hook.result.current.ahead).toBe(1);
    expect(hook.result.current.behind).toBe(2);
    expect(hook.result.current.diff.map((file) => [file.path, file.repoRoot])).toEqual([
      ["api/src/server.ts", "api"],
      ["web/src/app.tsx", "web"],
    ]);
    await hook.unmount();
  });

  test("warm multi-repo mode chunks 33 and 65 roots at the 32-request protocol boundary", async () => {
    for (const [rootCount, expectedBatchSizes] of [
      [33, [32, 1]],
      [65, [32, 32, 1]],
    ] as const) {
      const roots = Array.from(
        { length: rootCount },
        (_, index) => `repo-${String(index).padStart(2, "0")}`,
      );
      const batches: string[][] = [];
      const client = fakeClient({
        gitReadBatch: async (_workspaceId, _sessionId, request) => {
          const batchRoots = request.requests.map((item) => item.status.path ?? "");
          batches.push(batchRoots);
          if (request.requests.length > 32) {
            throw new Error("GitReadBatchRequest exceeded 32 requests");
          }
          return {
            results: batchRoots.map((root) => ({
              status: {
                isRepo: true,
                head: `${root}-main`,
                detached: false,
                upstream: null,
                ahead: 0,
                behind: 0,
                files: [],
                revision: 1,
              },
              diff: { files: [fakeFileDiff({ path: "src/index.ts" })], revision: 1 },
            })),
          };
        },
      });
      const hook = await renderHook(
        () =>
          useSandboxGit(SESSION_ID, {
            client,
            workspaceId: WORKSPACE_ID,
            liveness: "warm",
            repoPaths: roots,
          }),
        undefined,
      );
      await flush();

      expect(batches.map((batch) => batch.length)).toEqual([...expectedBatchSizes]);
      expect(batches.flat()).toEqual(roots);
      expect(hook.result.current.error).toBeNull();
      expect(hook.result.current.repoCount).toBe(rootCount);
      expect(hook.result.current.repoRoots).toEqual(roots);
      expect(hook.result.current.diff.map((file) => file.path)).toEqual(
        roots.map((root) => `${root}/src/index.ts`),
      );
      await hook.unmount();
    }
  });

  test("warm multi-repo mode keeps an exact 32-root request in one batch", async () => {
    const roots = Array.from(
      { length: 32 },
      (_, index) => `repo-${String(index).padStart(2, "0")}`,
    );
    const batchSizes: number[] = [];
    const client = fakeClient({
      gitReadBatch: async (_workspaceId, _sessionId, request) => {
        batchSizes.push(request.requests.length);
        return {
          results: request.requests.map((item) => ({
            status: {
              isRepo: true,
              head: `${item.status.path ?? ""}-main`,
              detached: false,
              upstream: null,
              ahead: 0,
              behind: 0,
              files: [],
              revision: 1,
            },
            diff: { files: [], revision: 1 },
          })),
        };
      },
    });
    const hook = await renderHook(
      () =>
        useSandboxGit(SESSION_ID, {
          client,
          workspaceId: WORKSPACE_ID,
          liveness: "warm",
          repoPaths: roots,
        }),
      undefined,
    );
    await flush();

    expect(batchSizes).toEqual([32]);
    expect(hook.result.current.error).toBeNull();
    expect(hook.result.current.repoRoots).toEqual(roots);
    await hook.unmount();
  });

  test("warm multi-repo mode fails closed when a batch result count cannot map to its roots", async () => {
    const roots = ["api", "web"];
    const client = fakeClient({
      gitReadBatch: async () => ({
        results: [
          {
            status: {
              isRepo: true,
              head: "api-main",
              detached: false,
              upstream: null,
              ahead: 0,
              behind: 0,
              files: [],
              revision: 1,
            },
            diff: { files: [], revision: 1 },
          },
        ],
      }),
    });
    const hook = await renderHook(
      () =>
        useSandboxGit(SESSION_ID, {
          client,
          workspaceId: WORKSPACE_ID,
          liveness: "warm",
          repoPaths: roots,
        }),
      undefined,
    );
    await flush();

    expect(hook.result.current.error?.message).toBe(
      "Workspace Git batch returned 1 results for 2 repositories.",
    );
    expect(hook.result.current.repoRoots).toEqual([]);
    expect(hook.result.current.diff).toEqual([]);
    await hook.unmount();
  });

  test("a non-repo box reports isRepo false with an empty diff (not an error)", async () => {
    const client = fakeClient({
      gitStatus: async () => ({
        isRepo: false,
        head: null,
        detached: false,
        upstream: null,
        ahead: 0,
        behind: 0,
        files: [],
        revision: 0,
      }),
    });
    const hook = await renderHook(
      () => useSandboxGit(SESSION_ID, { client, workspaceId: WORKSPACE_ID }),
      undefined,
    );
    await flush();
    expect(hook.result.current.isRepo).toBe(false);
    expect(hook.result.current.diff).toEqual([]);
    expect(hook.result.current.error).toBeNull();
    await hook.unmount();
  });
});

describe("useSessionCapabilities viewer interaction reporting", () => {
  const beatingCapabilities = () => fakeCapabilities({ viewerHeartbeatIntervalMs: 15 });

  test("each viewer heartbeat reports how long ago the person last interacted", async () => {
    const beats: { leaseEpoch: number; lastInteractionAgeMs?: number }[] = [];
    const client = fakeClient({
      getStreamCapabilities: async () => beatingCapabilities(),
      attachViewer: async () => fakeAttachResponse({ viewerIdleDrainMs: 1_800_000 }),
      heartbeatViewer: async (_workspaceId, _sessionId, _viewerId, body) => {
        beats.push(body as { leaseEpoch: number; lastInteractionAgeMs?: number });
        return { alive: true };
      },
      detachViewer: async () => {},
    });
    const hook = await renderHook(
      () =>
        useSessionCapabilities(SESSION_ID, {
          ...ctx,
          client,
          attachDesktop: true,
        }),
      undefined,
    );
    await flush(60);
    expect(beats.length).toBeGreaterThan(0);
    for (const beat of beats) {
      expect(typeof beat.lastInteractionAgeMs).toBe("number");
      expect(beat.lastInteractionAgeMs).toBeGreaterThanOrEqual(0);
    }
    await hook.unmount();
  });

  test("a viewer released while the person was away re-attaches on their next interaction", async () => {
    let attaches = 0;
    let alive = true;
    const client = fakeClient({
      getStreamCapabilities: async () => beatingCapabilities(),
      attachViewer: async () => {
        attaches += 1;
        // A tiny idle window: the person counts as away almost at once.
        return fakeAttachResponse({ viewerIdleDrainMs: 1 });
      },
      heartbeatViewer: async () => ({ alive }),
      detachViewer: async () => {},
    });
    const hook = await renderHook(
      () =>
        useSessionCapabilities(SESSION_ID, {
          ...ctx,
          client,
          attachDesktop: true,
        }),
      undefined,
    );
    await flush(30);
    expect(attaches).toBe(1);
    // The server's idle drain released the holder.
    alive = false;
    await flush(80);
    expect(hook.result.current.state).toBe("on-demand");
    expect(hook.result.current.viewerId).toBeNull();
    expect(attaches).toBe(1);
    // The person comes back: the page re-attaches and resumes the box.
    alive = true;
    await actRun(() => {
      window.dispatchEvent(new Event("keydown"));
    });
    await flush(30);
    expect(attaches).toBe(2);
    expect(hook.result.current.state).toBe("ready");
    await hook.unmount();
  });

  test("without an idle window from the server (older API) a lost holder re-attaches at once", async () => {
    let attaches = 0;
    let alive = true;
    const client = fakeClient({
      getStreamCapabilities: async () => beatingCapabilities(),
      attachViewer: async () => {
        attaches += 1;
        return fakeAttachResponse();
      },
      heartbeatViewer: async () => {
        const result = { alive };
        alive = true;
        return result;
      },
      detachViewer: async () => {},
    });
    const hook = await renderHook(
      () =>
        useSessionCapabilities(SESSION_ID, {
          ...ctx,
          client,
          attachDesktop: true,
        }),
      undefined,
    );
    await flush(30);
    expect(attaches).toBe(1);
    alive = false;
    await flush(80);
    expect(attaches).toBeGreaterThanOrEqual(2);
    await hook.unmount();
  });
  test("the attach reports interaction, and an outside re-check while the person is away does not re-attach", async () => {
    const attaches: AttachViewerRequest[] = [];
    let alive = true;
    const client = fakeClient({
      getStreamCapabilities: async () => beatingCapabilities(),
      attachViewer: async (_workspaceId, _sessionId, request) => {
        attaches.push(request ?? {});
        return fakeAttachResponse({ viewerIdleDrainMs: 1 });
      },
      heartbeatViewer: async () => ({ alive }),
      detachViewer: async () => {},
    });
    const hook = await renderHook(
      () => useSessionCapabilities(SESSION_ID, { ...ctx, client, attachDesktop: true }),
      undefined,
    );
    await flush(30);
    expect(attaches).toHaveLength(1);
    expect(typeof attaches[0]!.lastInteractionAgeMs).toBe("number");
    alive = false;
    await flush(80);
    expect(hook.result.current.state).toBe("on-demand");
    // Something else (a workspace event) asks for a fresh negotiation.
    await actRun(() => hook.result.current.renegotiate());
    await flush(60);
    expect(attaches).toHaveLength(1);
    alive = true;
    await actRun(() => {
      window.dispatchEvent(new Event("pointerdown"));
    });
    await flush(30);
    expect(attaches).toHaveLength(2);
    await hook.unmount();
  });

  test("a refused attach (429) on a cold box settles without polling for a warm-up", async () => {
    let reads = 0;
    const client = fakeClient({
      getStreamCapabilities: async () => {
        reads += 1;
        return fakeColdCapabilities();
      },
      attachViewer: async () => {
        throw new OpenGeniApiError(
          429,
          "this workspace already keeps 3 computers running with no task; close one or start a task in this chat",
        );
      },
    });
    const hook = await renderHook(
      () =>
        useSessionCapabilities(SESSION_ID, {
          ...ctx,
          client,
          attachDesktop: true,
          warmingPollMs: 10,
        }),
      undefined,
    );
    await flush(80);
    expect(hook.result.current.viewerCapReached).toBe(true);
    expect(hook.result.current.viewerCapReason).toBe("computers");
    expect(hook.result.current.state).toBe("on-demand");
    expect(reads).toBe(1);
    await hook.unmount();
  });

  test("a 429 is told apart by its machine-readable refusal, whatever its message says", async () => {
    let reads = 0;
    const refusal = (viewerRefusal: string) =>
      new OpenGeniApiError(
        429,
        JSON.stringify({
          error: { code: "limit_exceeded", message: "Limit reached.", details: { viewerRefusal } },
        }),
      );
    const client = fakeClient({
      getStreamCapabilities: async () => {
        reads += 1;
        return fakeColdCapabilities();
      },
      attachViewer: async () => {
        throw refusal("computer_limit");
      },
    });
    const hook = await renderHook(
      () =>
        useSessionCapabilities(SESSION_ID, {
          ...ctx,
          client,
          attachDesktop: true,
          warmingPollMs: 10,
        }),
      undefined,
    );
    await flush(80);
    expect(hook.result.current.viewerCapReached).toBe(true);
    expect(hook.result.current.viewerCapReason).toBe("computers");
    expect(hook.result.current.state).toBe("on-demand");
    expect(reads).toBe(1);
    await hook.unmount();
  });

  test("a box stopped while its page went unused re-attaches on the next interaction, not as a viewer cap", async () => {
    let attaches = 0;
    const client = fakeClient({
      getStreamCapabilities: async () =>
        attaches > 1 ? beatingCapabilities() : fakeColdCapabilities(),
      attachViewer: async () => {
        attaches += 1;
        if (attaches === 1) {
          throw new OpenGeniApiError(
            429,
            "the sandbox was stopped because its page went unused; interact with the page to resume it",
          );
        }
        return fakeAttachResponse({ viewerIdleDrainMs: 1_800_000 });
      },
      heartbeatViewer: async () => ({ alive: true }),
      detachViewer: async () => {},
    });
    const hook = await renderHook(
      () =>
        useSessionCapabilities(SESSION_ID, {
          ...ctx,
          client,
          attachDesktop: true,
          warmingPollMs: 10,
        }),
      undefined,
    );
    await flush(40);
    expect(attaches).toBe(1);
    expect(hook.result.current.viewerCapReached).toBe(false);
    expect(hook.result.current.state).toBe("on-demand");
    await actRun(() => {
      window.dispatchEvent(new Event("keydown"));
    });
    await flush(40);
    expect(attaches).toBe(2);
    expect(hook.result.current.viewerId).not.toBeNull();
    await hook.unmount();
  });
});

describe("useSessionCapabilities stream renewal", () => {
  const at = (ms: number) => new Date(Date.now() + ms).toISOString();
  const LIFETIME_MS = 120_000;
  const relayCapabilities = () =>
    fakeCapabilities({
      Terminal: {
        ...fakeCapabilities().Terminal,
        transport: "relay-pty",
        ptyCapable: true,
        reason: null,
      },
    });
  const relayHolder = () =>
    fakeAttachResponse({
      transport: "relay-frames",
      client: "frames",
      dataPlaneUrl: "wss://relay.example/stream?port=6080",
      streamToken: "desktop-0",
      streamExpiresAt: at(LIFETIME_MS),
      terminalUrl: "wss://relay.example/stream?port=7681",
      terminalToken: "terminal-0",
      terminalExpiresAt: at(LIFETIME_MS),
      terminalTransport: "relay-pty",
      // Long enough that both streams are first renewed halfway to their expiry.
      viewerHeartbeatIntervalMs: LIFETIME_MS,
    });

  type Plane = "desktop" | "terminal";
  /** What the server answers a stream's nth renewal. */
  type Answer = (renewal: number, plane: Plane) => "ok" | Error;

  /** Runs `body` on the virtual clock against a server whose renewals `answer` gives. */
  async function withRenewal(
    answer: Answer,
    body: (view: {
      hook: Rendered;
      server: Server;
      advance: (ms: number) => Promise<void>;
    }) => Promise<void>,
  ) {
    await withVirtualClock(async () => {
      const server = new Server(answer);
      const hook = await render(server);
      const advance = async (ms: number) => {
        // In steps, so that a timer set by an answered request also runs.
        for (let left = ms; left > 0; left -= 1_000) {
          await actRun(async () => {
            jest.advanceTimersByTime(Math.min(left, 1_000));
            for (let i = 0; i < 10; i += 1) await Promise.resolve();
          });
        }
      };
      await advance(10);
      try {
        await body({ hook, server, advance });
      } finally {
        await hook.unmount();
      }
    });
  }

  class Server {
    attaches: AttachViewerRequest[] = [];
    /** The tokens each stream presented. */
    renewals: Record<Plane, string[]> = { desktop: [], terminal: [] };
    renewed: Record<Plane, number> = { desktop: 0, terminal: 0 };
    constructor(readonly answer: Answer) {}
    client = fakeClient({
      getStreamCapabilities: async () => relayCapabilities(),
      attachViewer: async (_workspaceId, _sessionId, request) => {
        this.attaches.push(request!);
        return relayHolder();
      },
      renewViewerStreams: async (_workspaceId, _sessionId, _viewerId, held) => {
        // One stream per request: a refused one must not hold the other back.
        expect(Object.keys(held)).toHaveLength(1);
        const plane = held.streamToken ? "desktop" : "terminal";
        this.renewals[plane].push((held.streamToken ?? held.terminalToken)!);
        const answer = this.answer(this.renewals[plane].length, plane);
        if (answer !== "ok") throw answer;
        this.renewed[plane] += 1;
        const token = `${plane}-${this.renewed[plane]}`;
        const desktop = plane === "desktop";
        return {
          streamToken: desktop ? token : null,
          streamExpiresAt: desktop ? at(LIFETIME_MS) : null,
          terminalToken: desktop ? null : token,
          terminalExpiresAt: desktop ? null : at(LIFETIME_MS),
        };
      },
      heartbeatViewer: async () => ({ alive: true }),
      detachViewer: async () => {},
    });
  }

  const render = async (server: Server) => {
    const states: string[] = [];
    const hook = await renderHook(() => {
      const caps = useSessionCapabilities(SESSION_ID, {
        ...ctx,
        client: server.client,
        attachDesktop: true,
        attachTerminal: true,
      });
      states.push(caps.state);
      return caps;
    }, undefined);
    return Object.assign(hook, { states });
  };
  type Rendered = Awaited<ReturnType<typeof render>>;
  const tokens = (hook: Rendered) => [
    hook.result.current.capabilities?.DesktopStream.token,
    hook.result.current.capabilities?.Terminal.token,
  ];

  test("the streams get new tokens well before each expiry, without attaching again", async () => {
    await withRenewal(
      () => "ok",
      async ({ hook, server, advance }) => {
        expect(server.attaches[0]?.renewsStreamTokens).toBe(true);
        expect(hook.result.current.state).toBe("ready");
        const desktopUrl = hook.result.current.capabilities?.DesktopStream.url;
        hook.states.length = 0;
        await advance(5 * LIFETIME_MS);
        expect(server.renewed.desktop).toBeGreaterThanOrEqual(5);
        expect(server.renewed.terminal).toBeGreaterThanOrEqual(5);
        expect(server.attaches).toHaveLength(1);
        expect(new Set(hook.states)).toEqual(new Set(["ready"]));
        expect(hook.result.current.capabilities?.DesktopStream.url).toBe(desktopUrl);
        expect(tokens(hook)).toEqual([
          `desktop-${server.renewed.desktop}`,
          `terminal-${server.renewed.terminal}`,
        ]);
        // Each renewal presents the token the previous one gave.
        for (const plane of ["desktop", "terminal"] as const) {
          expect(server.renewals[plane]).toEqual(
            server.renewals[plane].map((_, index) => `${plane}-${index}`),
          );
        }
        expect(
          Date.parse(hook.result.current.capabilities!.Terminal.expiresAt!) - Date.now(),
        ).toBeGreaterThanOrEqual(LIFETIME_MS / 2 - 1_000);
      },
    );
  });

  for (const [label, failure] of [
    ["an API that is briefly away", new TypeError("fetch failed")],
    ["a machine that is briefly away", new OpenGeniApiError(503, "not connected")],
    ["a replica without the renewal route", new OpenGeniApiError(404, "not found")],
  ] as const) {
    test(`${label} when a renewal is due is asked again before the token expires`, async () => {
      await withRenewal(
        (renewal) => (renewal === 1 || renewal > 4 ? "ok" : failure),
        async ({ hook, server, advance }) => {
          await advance(LIFETIME_MS / 2 + 1_000);
          expect(server.renewed).toEqual({ desktop: 1, terminal: 1 });
          hook.states.length = 0;
          await advance(LIFETIME_MS / 2 + 1_000);
          expect(server.renewed).toEqual({ desktop: 1, terminal: 1 });
          // The terminal asking for a new grant meanwhile does not disturb the desktop.
          await actRun(() => hook.result.current.refreshStreams());
          await advance(20_000);
          expect(server.renewed).toEqual({ desktop: 2, terminal: 2 });
          expect(tokens(hook)).toEqual(["desktop-2", "terminal-2"]);
          expect(server.attaches).toHaveLength(1);
          expect(new Set(hook.states)).toEqual(new Set(["ready"]));
        },
      );
    });
  }

  test("an API away past the expiry recovers by itself once it is back", async () => {
    let away = true;
    await withRenewal(
      () =>
        away
          ? new TypeError("fetch failed")
          : new OpenGeniApiError(409, "the stream has to be opened again"),
      async ({ hook, server, advance }) => {
        await advance(2 * LIFETIME_MS);
        expect(server.attaches).toHaveLength(1);
        away = false;
        await advance(6_000);
        expect(server.attaches).toHaveLength(2);
        expect(hook.result.current.state).toBe("ready");
        expect(tokens(hook)).toEqual(["desktop-0", "terminal-0"]);
      },
    );
  });

  test("lost access ends the renewals", async () => {
    await withRenewal(
      () => new OpenGeniApiError(403, "forbidden"),
      async ({ hook, server, advance }) => {
        await advance(3 * LIFETIME_MS);
        expect(server.renewals).toEqual({ desktop: ["desktop-0"], terminal: ["terminal-0"] });
        expect(server.attaches).toHaveLength(1);
        expect(tokens(hook)).toEqual(["desktop-0", "terminal-0"]);
      },
    );
  });

  for (const [label, refusal, consent] of [
    ["the person may no longer watch", new OpenGeniApiError(403, "forbidden"), null],
    [
      "needs consent again",
      new OpenGeniApiError(409, "shared_acknowledgment_required"),
      "shared" as const,
    ],
  ] as const) {
    test(`a desktop that ${label} leaves the terminal running`, async () => {
      await withRenewal(
        (_renewal, plane) => (plane === "desktop" ? refusal : "ok"),
        async ({ hook, server, advance }) => {
          hook.states.length = 0;
          await advance(3 * LIFETIME_MS);
          expect(server.renewals.desktop).toHaveLength(1);
          expect(server.renewed.terminal).toBeGreaterThanOrEqual(3);
          expect(server.attaches).toHaveLength(1);
          expect(new Set(hook.states)).toEqual(new Set(["ready"]));
          expect(tokens(hook)).toEqual(["desktop-0", `terminal-${server.renewed.terminal}`]);
          expect(hook.result.current.acknowledgmentRequired).toBe(consent);
        },
      );
    });
  }

  test("a stream that asked for a credential during the retries still gets an answer", async () => {
    await withRenewal(
      (renewal) =>
        renewal === 1 ? new TypeError("fetch failed") : new OpenGeniApiError(403, "forbidden"),
      async ({ hook, server, advance }) => {
        await advance(LIFETIME_MS / 2 + 1_000);
        await actRun(() => hook.result.current.refreshStreams());
        expect(server.attaches).toHaveLength(1);
        await advance(6_000);
        // Negotiating again is what shows the person why.
        expect(server.attaches).toHaveLength(2);
      },
    );
  });

  test("a client without renewal does not claim it", async () => {
    let request: AttachViewerRequest | undefined;
    const scripted = fakeClient({
      getStreamCapabilities: async () => relayCapabilities(),
      attachViewer: async (_workspaceId, _sessionId, sent) => {
        request = sent;
        return relayHolder();
      },
      heartbeatViewer: async () => ({ alive: true }),
      detachViewer: async () => {},
    });
    // A host's own client from before renewal existed.
    const client = new Proxy(scripted, {
      get: (target, name) =>
        name === "renewViewerStreams" ? undefined : Reflect.get(target, name, target),
    });
    const hook = await renderHook(
      () => useSessionCapabilities(SESSION_ID, { ...ctx, client, attachTerminal: true }),
      undefined,
    );
    await flush();
    expect(request).toBeDefined();
    expect(request).not.toHaveProperty("renewsStreamTokens");
    await hook.unmount();
  });

  // The server keeps no viewer holder for a connected machine, so its heartbeat
  // always answers alive:false.
  describe("the desktop of a connected machine", () => {
    const HEARTBEAT_MS = 45_000;
    const IDLE_MS = 10 * 60_000;
    type Listener = Parameters<DesktopWebSocketLike["addEventListener"]>[1];

    class Socket implements DesktopWebSocketLike {
      binaryType = "blob";
      private readonly listeners = new Map<string, Set<Listener>>();
      addEventListener(type: string, listener: Listener) {
        const set = this.listeners.get(type) ?? new Set();
        this.listeners.set(type, set.add(listener));
      }
      removeEventListener(type: string, listener: Listener) {
        this.listeners.get(type)?.delete(listener);
      }
      send() {}
      close() {}
      emit(type: string, data?: ArrayBuffer) {
        for (const listener of [...(this.listeners.get(type) ?? [])]) listener({ data });
      }
      message(tag: number, body: Uint8Array) {
        this.emit("message", Uint8Array.from([tag, ...body]).buffer);
      }
    }

    async function withDesktop(
      body: (view: {
        sockets: Socket[];
        attaches: () => number;
        /** Lets time pass, with a frame each second on the newest stream if asked. */
        advance: (ms: number, frames: boolean) => Promise<void>;
      }) => Promise<void>,
      refusal?: Error,
    ) {
      await withVirtualClock(async () => {
        const sockets: Socket[] = [];
        let attaches = 0;
        const client = fakeClient({
          getStreamCapabilities: async () =>
            fakeCapabilities({ viewerHeartbeatIntervalMs: HEARTBEAT_MS }),
          attachViewer: async () => {
            attaches += 1;
            return fakeAttachResponse({
              transport: "relay-frames",
              client: "frames",
              dataPlaneUrl: `wss://relay.example/stream?port=6080&channel=C${attaches}`,
              streamToken: "desktop",
              streamExpiresAt: at(LIFETIME_MS),
              viewerIdleDrainMs: IDLE_MS,
            });
          },
          renewViewerStreams: async () => {
            if (refusal) throw refusal;
            return {
              streamToken: "desktop",
              streamExpiresAt: at(LIFETIME_MS),
              terminalToken: null,
              terminalExpiresAt: null,
            };
          },
          heartbeatViewer: async () => ({ alive: false }),
          detachViewer: async () => {},
        });
        const containerRef = { current: document.createElement("div") };
        const hook = await renderHook(() => {
          const { capabilities } = useSessionCapabilities(SESSION_ID, {
            ...ctx,
            client,
            attachDesktop: true,
          });
          useRelayFrameStream({
            capability: capabilities?.DesktopStream ?? null,
            containerRef,
            webSocketFactory: () => {
              const socket = new Socket();
              sockets.push(socket);
              return socket;
            },
          });
        }, undefined);
        const opened = new Set<Socket>();
        const advance = async (ms: number, frames: boolean) => {
          for (let left = ms; left > 0; left -= 1_000) {
            await actRun(async () => {
              const socket = sockets.at(-1);
              if (frames && socket) {
                if (!opened.has(socket)) {
                  opened.add(socket);
                  socket.emit("open");
                  socket.message(
                    2,
                    StreamOpenAck.encode(StreamOpenAck.fromPartial({ accepted: true })).finish(),
                  );
                }
                socket.message(
                  3,
                  StreamFrame.encode(
                    StreamFrame.fromPartial({ data: new Uint8Array([1]) }),
                  ).finish(),
                );
              }
              jest.advanceTimersByTime(Math.min(left, 1_000));
              for (let i = 0; i < 10; i += 1) await Promise.resolve();
            });
          }
        };
        await actRun(() => {
          window.dispatchEvent(new Event("keydown"));
        });
        await advance(1_000, false);
        try {
          expect(sockets).toHaveLength(1);
          await body({ sockets, attaches: () => attaches, advance });
        } finally {
          await hook.unmount();
        }
      });
    }

    test("keeps its stream while frames arrive", async () => {
      await withDesktop(async ({ sockets, attaches, advance }) => {
        await advance(5 * HEARTBEAT_MS, true);
        expect(attaches()).toBe(1);
        expect(sockets).toHaveLength(1);
      });
    });

    test("opens a new stream after its connection closed", async () => {
      await withDesktop(async ({ sockets, attaches, advance }) => {
        await advance(HEARTBEAT_MS - 5_000, true);
        await actRun(() => sockets[0]!.emit("close"));
        await advance(6_000, false);
        expect(attaches()).toBe(2);
        expect(sockets).toHaveLength(2);
      });
    });

    for (const [label, status] of [
      ["a server without renewal", 404],
      ["a server that refuses the renewal", 403],
    ] as const) {
      test(`attaches again at every heartbeat with ${label}`, async () => {
        await withDesktop(
          async ({ attaches, advance }) => {
            await advance(4 * HEARTBEAT_MS + 1_000, true);
            expect(attaches()).toBe(5);
          },
          new OpenGeniApiError(status, "refused"),
        );
      });
    }

    test("opens a new stream when an open connection has gone silent", async () => {
      await withDesktop(async ({ attaches, advance }) => {
        await advance(10_000, true);
        await advance(HEARTBEAT_MS - 5_000, false);
        expect(attaches()).toBe(2);
      });
    });

    test("opens a new stream soon after one went silent just before a heartbeat", async () => {
      await withDesktop(async ({ attaches, advance }) => {
        await advance(HEARTBEAT_MS - 5_000, true);
        await advance(14_000, false);
        expect(attaches()).toBe(1);
        await advance(8_000, false);
        expect(attaches()).toBe(2);
      });
    });

    test("keeps a stream that was only silent for a moment around a heartbeat", async () => {
      await withDesktop(async ({ sockets, attaches, advance }) => {
        await advance(HEARTBEAT_MS - 5_000, true);
        await advance(14_000, false);
        await advance(2 * HEARTBEAT_MS, true);
        expect(attaches()).toBe(1);
        expect(sockets).toHaveLength(1);
      });
    });

    test("still rests once the person has been away for the idle window", async () => {
      await withDesktop(async ({ attaches, advance }) => {
        await advance(IDLE_MS + HEARTBEAT_MS, true);
        expect(attaches()).toBe(1);
        await actRun(() => {
          window.dispatchEvent(new Event("keydown"));
        });
        await advance(2_000, true);
        expect(attaches()).toBe(2);
      });
    });
  });
});
