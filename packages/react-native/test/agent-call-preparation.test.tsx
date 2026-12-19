import { describe, expect, mock, test } from "bun:test";
import { act, createElement, useEffect, useState, type ReactNode } from "react";
import type { OpenGeniClient } from "@opengeni/sdk";
import type {
  NativeCallAdapter,
  NativeCallEvent,
  NativeIncomingCall,
} from "../src/realtime/native-call";
import type { NativeOutsideCallContext } from "../src/realtime/agent-call";
import { registerDom, renderComponent } from "../../react/test/render-hook";

registerDom();
const host = (props: { children?: ReactNode }) => createElement("div", null, props.children);
mock.module("react-native", () => ({
  View: host,
  Text: host,
  Pressable: host,
  Modal: (props: { visible: boolean; children?: ReactNode }) =>
    props.visible ? host(props) : null,
  Alert: { alert() {} },
  StyleSheet: { create: (value: unknown) => value, absoluteFill: {} },
  Platform: { OS: "ios" },
  useWindowDimensions: () => ({ width: 400, height: 800 }),
  Keyboard: { dismiss() {} },
  Animated: {
    Value: class {
      interpolate() {
        return this;
      }
    },
    View: host,
    timing: () => ({
      start(finish: (result: { finished: boolean }) => void) {
        finish({ finished: true });
      },
      stop() {},
    }),
  },
}));
mock.module("react-native-screens", () => ({ FullWindowOverlay: host }));
mock.module("react-native-safe-area-context", () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 0 }),
}));
mock.module("../src/timeline/theme", () => ({ useNativeTimelineTheme: () => ({ colors: {} }) }));
mock.module("../src/realtime/call-view", () => ({
  DEFAULT_OPENGENI_NATIVE_CALL_LABELS: () => ({}),
  OpenGeniNativeCallView: () => createElement("div", null, "Call screen"),
  formatNativeCallDuration: () => "0:00",
  useNativeCallDuration: () => null,
}));
mock.module("@opengeni/react/session", () => ({
  useSessionEvents: () => ({ events: [], initialLoading: false }),
  useSession: () => ({ session: { title: "Test session", status: "idle" } }),
  useTurnQueue: () => ({ effectiveControl: { state: "active", settlement: null } }),
}));
const log: string[] = [];
let instance = 0;
const prepare = async () => {
  log.push("prepare");
};
const prepareIncoming = async () => {
  log.push("prepareIncoming");
};
const start = async () => {
  log.push("start");
};
mock.module("../src/realtime/use-native-session-realtime", () => ({
  useNativeSessionRealtime: () => {
    const [id] = useState(() => ++instance);
    useEffect(
      () => () => {
        log.push(`close:${id}`);
      },
      [id],
    );
    return {
      canStart: true,
      admissionBlocker: null,
      prepare,
      prepareIncoming,
      start,
      stop: async () => {
        log.push("stop");
      },
      setInputMuted() {},
      snapshot: { status: "idle", inputMuted: false },
    };
  },
}));
const { NativeAgentCallProvider, useNativeAgentCall } = await import("../src/realtime/agent-call");
const incoming: NativeIncomingCall = {
  callId: "c",
  sessionId: "s",
  workspaceId: "w",
  subjectId: null,
  title: "Test",
  reason: null,
  ringUntil: null,
  state: "ringing",
};

function fixture(
  connectsBeforeAnswer?: boolean,
  serverPrepares = false,
  extra: {
    resolveOutsideCall?(context: NativeOutsideCallContext): Promise<string>;
    beforeCall?(): Promise<boolean>;
    prepareCalls?: boolean;
    instantConnect?: boolean;
  } = {},
) {
  const { instantConnect, ...providerExtra } = extra;
  const listeners = new Set<(event: NativeCallEvent) => void>();
  let finishAnswer!: (value: unknown) => void;
  let catalogLoads = 0;
  const catalogWorkspaces: string[] = [];
  const systemTargets: (string | null)[] = [];
  const ended: string[] = [];
  const requests: string[] = [];
  const client = {
    getWorkspaceRealtimeModelCatalog: async (workspaceId: string) => {
      catalogLoads++;
      catalogWorkspaces.push(workspaceId);
      return {
        models: [
          {
            id: "gpt-live-1-boulder-alpha",
            label: "Live",
            available: true,
            incomingPreparation: serverPrepares,
            ...(instantConnect ? { capabilities: { instantConnect: true } } : {}),
          },
        ],
      };
    },
    getAgentCall: async () => {
      requests.push("watch");
      return { state: "ringing" };
    },
    answerAgentCall: async () => {
      requests.push("answer");
      log.push("claim");
      return new Promise((resolve) => {
        finishAnswer = resolve;
      });
    },
    declineAgentCall: async () => {
      requests.push("decline");
      return { state: "declined" };
    },
  } as unknown as OpenGeniClient;
  const adapter: NativeCallAdapter = {
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    incoming: {
      connectsBeforeAnswer,
      takeIncomingCalls: async () => [],
      getVoipToken: async () => null,
      endIncomingCall: (id) => void ended.push(id),
    },
    takePendingStartRequest: async () => null,
    startCall: async ({ target }) => {
      systemTargets.push(target);
    },
    reportConnected() {},
    endCall: async (callId) => {
      ended.push(callId);
    },
    setMuted: async () => {},
    setSpeaker: async () => {},
  };
  let calls: ReturnType<typeof useNativeAgentCall>;
  function Child() {
    calls = useNativeAgentCall();
    return null;
  }
  const tree = (ready = true, subjectId?: string | null) =>
    createElement(
      NativeAgentCallProvider,
      {
        client: ready
          ? client
          : ({
              ...client,
              answerAgentCall: async () => {
                requests.push("unauthenticated answer");
                throw new Error("authentication required");
              },
            } as unknown as OpenGeniClient),
        workspaceId: ready ? "w" : null,
        incomingSubjectId: subjectId,
        codexConnected: true,
        ...providerExtra,
        callAdapter: adapter,
        webrtc: {
          createPeerConnection: () => {
            throw Error("mocked");
          },
          getUserMedia: async () => {
            throw Error("mocked");
          },
        },
      },
      createElement(Child),
    );
  return {
    tree,
    render: () => renderComponent(tree()),
    requests,
    adapter,
    emit: (event: NativeCallEvent) => {
      for (const listener of listeners) listener(event);
    },
    answer: () => finishAnswer({ state: "answered", answeredHere: true }),
    catalogLoads: () => catalogLoads,
    catalogWorkspaces,
    systemTargets,
    ended,
    call: () => calls.callSession("s"),
    prepareCall: () => calls.prepareCall("s"),
  };
}

describe("native call preparation lifecycle", () => {
  test("an answer taken natively during startup still arrives if the account loads first", async () => {
    log.length = 0;
    const f = fixture();
    let replay!: (calls: NativeIncomingCall[]) => void;
    let takes = 0;
    f.adapter.incoming!.takeIncomingCalls = async () => {
      if (++takes > 1) return [];
      return new Promise<NativeIncomingCall[]>((resolve) => {
        replay = resolve;
      });
    };
    const view = await renderComponent(f.tree(false));
    try {
      await view.rerender(f.tree(true));
      await act(async () => replay([{ ...incoming, state: "answered" }]));
      expect(takes).toBe(1);
      expect(f.requests).toEqual(["answer"]);
      await act(async () => f.answer());
      expect(log.filter((entry) => entry === "start")).toHaveLength(1);
    } finally {
      await view.unmount();
    }
  });

  test("a restored client never takes over another account's in-flight answer", async () => {
    log.length = 0;
    const f = fixture();
    const view = await renderComponent(f.tree(true, "user:a"));
    try {
      await act(async () =>
        f.emit({
          type: "incomingAnswered",
          call: { ...incoming, state: "answered", subjectId: "user:a" },
        }),
      );
      await view.rerender(f.tree(false));
      await view.rerender(f.tree(true, "user:b"));
      await act(async () => f.answer());
      expect(f.ended).toEqual([incoming.callId]);
      expect(log).not.toContain("start");
    } finally {
      await view.unmount();
    }
  });

  test.each(["event", "replay"])(
    "a cold %s answer waits for the signed-in client exactly once",
    async (source) => {
      log.length = 0;
      const f = fixture();
      const answer = { ...incoming, state: "answered" as const, subjectId: "user:a" };
      let replay!: (calls: NativeIncomingCall[]) => void;
      f.adapter.incoming!.takeIncomingCalls = () =>
        new Promise((resolve) => {
          replay = resolve;
        });
      const view = await renderComponent(f.tree(false));
      try {
        await act(async () => f.emit({ type: "incoming", call: incoming }));
        await view.rerender(f.tree(false)); // Server restored; credential still loading.
        await act(async () => {
          if (source === "event") f.emit({ type: "incomingAnswered", call: answer });
          replay(source === "event" ? [incoming] : [answer]);
        });
        expect(f.requests).toEqual([]);
        expect(log).toEqual([]);
        expect(f.catalogLoads()).toBe(0);
        await view.rerender(f.tree(true, "user:a"));
        await act(async () => f.emit({ type: "incomingAnswered", call: answer }));
        expect(f.requests).toEqual(["answer"]);
        expect(log).toContain("prepare");
        await act(async () => f.answer());
        expect(log.filter((entry) => entry === "start")).toHaveLength(1);
        expect(document.body.textContent).toContain("Call screen");
      } finally {
        await view.unmount();
      }
    },
  );

  test.each(["ringing", "declined", "ended", "expired", "other account", "signed out"])(
    "cold call: %s",
    async (state) => {
      log.length = 0;
      const f = fixture();
      const view = await renderComponent(f.tree(false));
      try {
        const call = {
          ...incoming,
          subjectId: "user:a",
          ringUntil: state === "expired" ? new Date(0).toISOString() : null,
        };
        await act(async () => {
          f.emit({ type: "incoming", call });
          if (state === "declined")
            f.emit({ type: "incomingDeclined", call: { ...call, state: "declined" } });
          else if (state !== "ringing")
            f.emit({ type: "incomingAnswered", call: { ...call, state: "answered" } });
          if (state === "ended") f.emit({ type: "ended", callId: call.callId });
        });
        expect(f.requests).toEqual([]);
        if (state === "signed out") await view.rerender(f.tree(false, null));
        await view.rerender(f.tree(true, state === "other account" ? "user:b" : "user:a"));
        expect(f.requests).toEqual(
          state === "ringing" ? ["watch"] : state === "declined" ? ["decline"] : [],
        );
        if (state !== "ringing") expect(log).toEqual([]);
        if (["expired", "other account", "signed out"].includes(state))
          expect(f.ended).toEqual([call.callId]);
      } finally {
        await view.unmount();
      }
    },
  );

  test.each([
    [true, true, "prepareIncoming"],
    [false, true, "prepare"],
    [undefined, true, "prepare"],
    [true, false, "prepare"],
  ] as const)(
    "preconnect requires both the native audio gate (%s) and server support (%s)",
    async (nativeGate, serverGate, expected) => {
      log.length = 0;
      instance = 0;
      const f = fixture(nativeGate, serverGate);
      const rendered = await f.render();
      await act(async () => f.emit({ type: "incoming", call: incoming }));
      expect(log).toEqual([expected]);
      expect(document.body.textContent).not.toContain("Call screen");
      await act(async () =>
        f.emit({ type: "incomingDeclined", call: { ...incoming, state: "declined" } }),
      );
      expect(log).toEqual([expected, "close:1"]);
      await rendered.unmount();
    },
  );
  test("loads catalog before the call, hides ring preparation, and retains it on Answer", async () => {
    log.length = 0;
    instance = 0;
    const f = fixture();
    const rendered = await f.render();
    expect(f.catalogLoads()).toBe(1);
    expect(instance).toBe(0);
    await act(async () => f.emit({ type: "incoming", call: incoming }));
    expect(instance).toBe(1);
    expect(log).toEqual(["prepare"]);
    expect(document.body.textContent).not.toContain("Call screen");
    await act(async () =>
      f.emit({ type: "incomingAnswered", call: { ...incoming, state: "answered" } }),
    );
    expect(log).toEqual(["prepare", "claim"]);
    await act(async () => f.answer());
    expect(instance).toBe(1);
    expect(log).toContain("start");
    expect(log).not.toContain("close:1");
    expect(document.body.textContent).toContain("Call screen");
    await rendered.unmount();
    expect(log).toContain("close:1");
  });

  test("decline disposes the hidden preparation without starting voice", async () => {
    log.length = 0;
    instance = 0;
    const f = fixture();
    const rendered = await f.render();
    await act(async () => f.emit({ type: "incoming", call: incoming }));
    await act(async () =>
      f.emit({ type: "incomingDeclined", call: { ...incoming, state: "declined" } }),
    );
    expect(log).toEqual(["prepare", "close:1"]);
    await rendered.unmount();
  });

  test("a fully warmed outgoing call is not mistaken for an ended call on its first render", async () => {
    log.length = 0;
    instance = 0;
    const f = fixture();
    const rendered = await f.render();
    await act(async () => f.call());
    expect(log).toContain("start");
    expect(log).not.toContain("close:1");
    expect(document.body.textContent).toContain("Call screen");
    await rendered.unmount();
  });

  test("a session on screen prepares its call silently, and pressing call uses that same preparation", async () => {
    log.length = 0;
    instance = 0;
    const f = fixture(undefined, false, { instantConnect: true });
    const rendered = await f.render();
    let release!: () => void;
    await act(async () => {
      release = f.prepareCall();
    });
    expect(instance).toBe(1);
    expect(log).toEqual(["prepare"]);
    expect(document.body.textContent).not.toContain("Call screen");
    expect(f.systemTargets).toEqual([]);
    await act(async () => f.call());
    expect(instance).toBe(1);
    expect(log.filter((entry) => entry === "start")).toHaveLength(1);
    expect(log).not.toContain("close:1");
    expect(document.body.textContent).toContain("Call screen");
    // Leaving the screen during the call leaves the call alone.
    await act(async () => release());
    expect(log).not.toContain("close:1");
    await rendered.unmount();
  });

  test("leaving the screen drops an unused preparation", async () => {
    log.length = 0;
    instance = 0;
    const f = fixture(undefined, false, { instantConnect: true });
    const rendered = await f.render();
    let release!: () => void;
    await act(async () => {
      release = f.prepareCall();
    });
    expect(instance).toBe(1);
    await act(async () => release());
    expect(log).toEqual(["prepare", "close:1"]);
    expect(log).not.toContain("start");
    await rendered.unmount();
  });

  test.each([
    ["the voice cannot prepare in advance", {}],
    ["the host asks before a call and has not opted in", { beforeCall: async () => true }],
  ])("nothing is prepared when %s", async (_name, extra) => {
    log.length = 0;
    instance = 0;
    const f = fixture(undefined, false, {
      ...extra,
      instantConnect: "beforeCall" in extra,
    });
    const rendered = await f.render();
    await act(async () => {
      f.prepareCall();
    });
    expect(instance).toBe(0);
    expect(log).toEqual([]);
    await rendered.unmount();
  });

  test("a voice command calls its chat in the workspace it names, not the current one", async () => {
    log.length = 0;
    instance = 0;
    const contexts: NativeOutsideCallContext[] = [];
    const f = fixture(undefined, false, {
      resolveOutsideCall: async (context) => {
        contexts.push(context);
        return context.requested ?? "fresh";
      },
    });
    const rendered = await f.render();
    await act(async () => f.emit({ type: "startRequested", target: "s2", workspaceId: "w2" }));
    expect(contexts).toHaveLength(1);
    expect(contexts[0]).toMatchObject({
      workspaceId: "w2",
      requested: "s2",
      requestedWorkspaceId: "w2",
    });
    // The call runs in the named workspace, and Phone recents calls it back there.
    expect(f.catalogWorkspaces.at(-1)).toBe("w2");
    expect(f.systemTargets).toEqual(["w2/s2"]);
    expect(document.body.textContent).toContain("Call screen");
    await rendered.unmount();
  });

  test("a request without a session stays in the current workspace and generic in recents", async () => {
    log.length = 0;
    instance = 0;
    const contexts: NativeOutsideCallContext[] = [];
    const f = fixture(undefined, false, {
      resolveOutsideCall: async (context) => {
        contexts.push(context);
        return "fresh";
      },
    });
    const rendered = await f.render();
    await act(async () => f.emit({ type: "startRequested", target: null, workspaceId: "w2" }));
    expect(contexts[0]).toMatchObject({ workspaceId: "w", requested: null });
    expect(contexts[0]?.requestedWorkspaceId).toBeNull();
    expect(f.systemTargets).toEqual([null]);
    await rendered.unmount();
  });
});

describe("the host's permission before a call", () => {
  test("a call from a session waits for it, and starts nothing when it is refused", async () => {
    log.length = 0;
    instance = 0;
    const answers = [false, true];
    let asked = 0;
    const f = fixture(undefined, false, {
      beforeCall: async () => {
        asked++;
        return answers.shift() ?? true;
      },
    });
    const rendered = await f.render();
    await act(async () => f.call());
    expect(asked).toBe(1);
    expect(log).not.toContain("start");
    expect(document.body.textContent).not.toContain("Call screen");
    await act(async () => f.call());
    expect(asked).toBe(2);
    expect(log).toContain("start");
    expect(document.body.textContent).toContain("Call screen");
    // Bringing the running call back to the front asks nothing.
    await act(async () => f.call());
    expect(asked).toBe(2);
    await rendered.unmount();
  });

  test("a call from outside the app is refused before any session is made for it", async () => {
    log.length = 0;
    instance = 0;
    const contexts: NativeOutsideCallContext[] = [];
    const f = fixture(undefined, false, {
      beforeCall: async () => false,
      resolveOutsideCall: async (context) => {
        contexts.push(context);
        return "fresh";
      },
    });
    const rendered = await f.render();
    await act(async () => f.emit({ type: "startRequested", target: null }));
    expect(contexts).toHaveLength(0);
    expect(f.systemTargets).toEqual([]);
    expect(document.body.textContent).not.toContain("Call screen");
    await rendered.unmount();
  });

  test("an answered agent call that is refused ends without starting voice", async () => {
    log.length = 0;
    instance = 0;
    const f = fixture(undefined, false, { beforeCall: async () => false });
    const rendered = await f.render();
    await act(async () => f.emit({ type: "incoming", call: incoming }));
    await act(async () =>
      f.emit({ type: "incomingAnswered", call: { ...incoming, state: "answered" } }),
    );
    await act(async () => f.answer());
    expect(log).not.toContain("start");
    expect(f.ended).toEqual(["c"]);
    expect(document.body.textContent).not.toContain("Call screen");
    await rendered.unmount();
  });
});
