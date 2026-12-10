import { describe, expect, test } from "bun:test";
import type { ReactNode } from "react";
import type { SessionDetailsResponse } from "@opengeni/sdk";

import { flush, registerDom, renderHook } from "./render-hook";
import { AppContext, type AppContextValue } from "../src/app/app-context";
import { useChatDetailsSummary } from "../src/app/components/session/chat-details-panel";
import type { Session } from "../src/app/types";
import { retainSharedQueries } from "../src/hooks/shared-query";

registerDom({ clock: "virtual" });

const session = {
  id: "5c1e0a9b-7d2f-4e3a-9b8c-1d2e3f4a5b6c",
  workspaceId: "0d9f1c2b-3a4e-4f5a-8b6c-7d8e9f0a1b2c",
  status: "idle",
} as Session;

function details(context: SessionDetailsResponse["context"]): SessionDetailsResponse {
  return { sessionId: session.id, context, connections: null, instructions: null, knowledge: null };
}

const partial = {
  usedTokens: 84_000,
  windowTokens: null,
  compactAtTokens: null,
  parts: null,
  capturedAt: null,
};
const complete = { ...partial, windowTokens: 200_000, compactAtTokens: 160_000 };

let replies: Array<SessionDetailsResponse | Error | Promise<SessionDetailsResponse>> = [];
let reads = 0;
const client = {
  getSessionDetails: async () => {
    const reply = replies[Math.min(reads++, replies.length - 1)]!;
    if (reply instanceof Error) throw reply;
    return await reply;
  },
};
const context = { client } as unknown as AppContextValue;
const wrapper = ({ children }: { children: ReactNode }) => (
  <AppContext.Provider value={context}>{children}</AppContext.Provider>
);

describe("chat Details summary", () => {
  test("a partial context is read again, through a failed read, until it is complete", async () => {
    replies = [details(partial), new Error("Opengeni API 503"), details(complete)];
    reads = 0;
    const hook = await renderHook(() => useChatDetailsSummary(session), undefined, { wrapper });
    try {
      await flush();
      expect(reads).toBe(1);
      expect(hook.result.current?.context?.windowTokens).toBeNull();
      // The failed re-read keeps the partial summary, so the retries go on.
      await flush(3_000);
      expect(reads).toBe(2);
      expect(hook.result.current?.context?.usedTokens).toBe(84_000);
      await flush(3_000);
      expect(reads).toBe(3);
      expect(hook.result.current?.context?.windowTokens).toBe(200_000);
      // Complete: no more reads.
      await flush(10_000);
      expect(reads).toBe(3);
    } finally {
      await hook.unmount();
    }
  });

  test("a turn ending while the next one starts in the same batch reads the context again", async () => {
    replies = [details(complete)];
    reads = 0;
    const running = { ...session, status: "running" } as Session;
    const hook = await renderHook(
      (props: { turnEnd: number | null }) => useChatDetailsSummary(running, props.turnEnd),
      { turnEnd: 40 as number | null },
      { wrapper },
    );
    try {
      await flush();
      expect(reads).toBe(1);
      // One turn's end and the next turn's start arrive together: still running.
      await hook.rerender({ turnEnd: 52 });
      await flush();
      expect(reads).toBe(2);
      // Nothing new ended: no read.
      await hook.rerender({ turnEnd: 52 });
      await flush();
      expect(reads).toBe(2);
    } finally {
      await hook.unmount();
    }
  });

  test("history arriving on open isn't a turn that just ended", async () => {
    replies = [details(complete)];
    reads = 0;
    // The chat was read through sequence 30; its history page arrives later.
    const opened = { ...session, lastSequence: 30 } as Session;
    const hook = await renderHook(
      (props: { turnEnd: number | null }) => useChatDetailsSummary(opened, props.turnEnd),
      { turnEnd: null as number | null },
      { wrapper },
    );
    try {
      await flush();
      await hook.rerender({ turnEnd: 30 });
      await flush();
      expect(reads).toBe(1);
    } finally {
      await hook.unmount();
    }
  });

  test("a first turn's start, end and the next start in one batch read the context again", async () => {
    replies = [details(complete)];
    reads = 0;
    const queued = { ...session, status: "queued", lastSequence: 10 } as Session;
    const running = { ...queued, status: "running" } as Session;
    const hook = await renderHook(
      (props: { chat: Session; turnEnd: number | null }) =>
        useChatDetailsSummary(props.chat, props.turnEnd),
      { chat: queued, turnEnd: null as number | null },
      { wrapper },
    );
    try {
      await flush();
      expect(reads).toBe(1);
      await hook.rerender({ chat: running, turnEnd: 25 });
      await flush();
      expect(reads).toBe(2);
    } finally {
      await hook.unmount();
    }
  });

  test("each turn's end gets its own retries for a partial context", async () => {
    // Every read answers with a new (still partial) summary, as the API does.
    replies = Array.from({ length: 12 }, () => details({ ...partial }));
    reads = 0;
    const running = { ...session, status: "running", lastSequence: 40 } as Session;
    const hook = await renderHook(
      (props: { turnEnd: number | null }) => useChatDetailsSummary(running, props.turnEnd),
      { turnEnd: 40 as number | null },
      { wrapper },
    );
    try {
      await flush();
      for (let step = 0; step < 4; step += 1) await flush(3_000);
      // One read and three retries, then it stops.
      expect(reads).toBe(4);
      await hook.rerender({ turnEnd: 52 });
      await flush();
      expect(reads).toBe(5);
      for (let step = 0; step < 4; step += 1) await flush(3_000);
      expect(reads).toBe(8);
    } finally {
      await hook.unmount();
    }
  });

  test("reopening Details reads the summary again, even within the cache window", async () => {
    const before = details({ ...complete, usedTokens: 50_000 });
    const after = details({ ...complete, usedTokens: 90_000 });
    replies = [before, after];
    reads = 0;
    const chat = { ...session, id: "7e2f1b0c-8d3a-4f4b-9c5d-2e3f4a5b6c7d", lastSequence: 60 };
    // The app keeps reads across mounts, so the first summary stays cached.
    const release = retainSharedQueries(client);
    const first = await renderHook(() => useChatDetailsSummary(chat as Session, 60), undefined, {
      wrapper,
    });
    await flush();
    expect(first.result.current?.context?.usedTokens).toBe(50_000);
    await first.unmount();
    // Back a moment later, after a turn ended while Details was closed.
    const second = await renderHook(() => useChatDetailsSummary(chat as Session, 72), undefined, {
      wrapper,
    });
    try {
      await flush();
      expect(reads).toBe(2);
      expect(second.result.current?.context?.usedTokens).toBe(90_000);
    } finally {
      await second.unmount();
      release();
    }
  });

  test("reopening Details while an earlier read is in flight reads once more behind it", async () => {
    let land!: (reply: SessionDetailsResponse) => void;
    const held = new Promise<SessionDetailsResponse>((resolve) => {
      land = resolve;
    });
    replies = [held, details({ ...complete, usedTokens: 90_000 })];
    reads = 0;
    const chat = { ...session, id: "3a9c7e51-2b4d-4f6a-8e1c-9d0b2a3c4e5f", lastSequence: 60 };
    const release = retainSharedQueries(client);
    const first = await renderHook(() => useChatDetailsSummary(chat as Session, 60), undefined, {
      wrapper,
    });
    await flush();
    expect(reads).toBe(1);
    // Closed while that read is still out; a turn ends; Details opens again.
    await first.unmount();
    const second = await renderHook(() => useChatDetailsSummary(chat as Session, 72), undefined, {
      wrapper,
    });
    try {
      await flush();
      // The earlier read lands with the context from before the turn ended.
      land(details({ ...complete, usedTokens: 50_000 }));
      await flush();
      await flush(12_000);
      expect(reads).toBe(2);
      expect(second.result.current?.context?.usedTokens).toBe(90_000);
    } finally {
      await second.unmount();
      release();
    }
  });
});
