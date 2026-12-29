import { describe, expect, test } from "bun:test";
import {
  CODEX_REALTIME_MODEL,
  CodexRealtimeError,
  type CodexAuthHeaders,
  type CodexRealtimeCallInput,
} from "@opengeni/codex";
import {
  CodexRealtimeBrokerError,
  OPENGENI_REALTIME_BASE_INSTRUCTIONS,
  REALTIME_AGENT_DEFINITION_MAX_BYTES,
  brokerSessionCodexRealtime,
  codexRealtimeFailureLogAttributes,
  openGeniRealtimeInstructions,
  type CodexRealtimeBrokerDependencies,
} from "../src/codex-realtime";
import { createObservability } from "@opengeni/observability";

const request = {
  sdp: "v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n",
  version: "v3" as const,
  instructions: "Current session context",
};
const response = {
  sdp: "v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n",
  version: "v3" as const,
  model: CODEX_REALTIME_MODEL,
};
const BEARER_DEFAULT = ["fixture", "bearer", "default"].join("-");
const BEARER_STALE = ["fixture", "bearer", "stale"].join("-");
const BEARER_FRESH = ["fixture", "bearer", "fresh"].join("-");
const ACCESS_TOKEN_FIELD: keyof Omit<CodexAuthHeaders, "clientVersion"> = "accessToken";

function tokenSnapshot(
  value = BEARER_DEFAULT,
  chatgptAccountId = "account-pin",
  isFedramp = false,
): Omit<CodexAuthHeaders, "clientVersion"> {
  return {
    [ACCESS_TOKEN_FIELD]: value,
    chatgptAccountId,
    isFedramp,
  };
}

function dependencies(
  overrides: Partial<CodexRealtimeBrokerDependencies> = {},
): CodexRealtimeBrokerDependencies {
  return {
    enabled: true,
    loadSelection: async () => ({
      pinnedCredentialId: "credential-pin",
      activeCredentialId: "credential-active",
      connectedCredentialIds: new Set(["credential-pin", "credential-active"]),
    }),
    loadSessionContext: async () => ({
      initialItems: [],
      shorterInitialItems: () => [],
      agent: {},
    }),
    tokenResolver: () => ({
      getToken: async () => tokenSnapshot(),
      refresh: async () => tokenSnapshot(),
    }),
    createCall: async () => response,
    ...overrides,
  };
}

describe("session Codex realtime broker", () => {
  test("a failed history read waits for outstanding configuration before releasing its caller", async () => {
    let finishConfig!: () => void;
    let complete = false;
    const pending = brokerSessionCodexRealtime(
      dependencies({
        loadSessionContext: async () => {
          throw Error("history failed");
        },
        loadProviderConfig: async () => {
          await new Promise<void>((resolve) => {
            finishConfig = resolve;
          });
          return { model: "live", architecture: "voice", version: "v3" };
        },
        createCall: async () => {
          throw Error("must not create a call");
        },
      }),
      { sessionId: "session-one", request },
    ).catch((error) => {
      complete = true;
      return error;
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(complete).toBe(false);
    finishConfig();
    expect((await pending).message).toBe("history failed");
  });

  test("setup timing logs retain only known phase names and finite durations", () => {
    const logs: string[] = [];
    const original = console.log;
    console.log = (line: string) => {
      logs.push(line);
    };
    try {
      const observer = createObservability(
        {
          observabilityStructuredLogs: true,
          serviceName: "opengeni",
          environment: "test",
        } as never,
        { component: "api" },
      );
      observer.info("Realtime setup phase completed", {
        realtimeSetupPhase: "config",
        durationMs: 123,
      });
      observer.info("Realtime setup phase completed", {
        realtimeSetupPhase: "untrusted-value",
        durationMs: 1,
      });
    } finally {
      console.log = original;
    }
    expect(JSON.parse(logs[0]!).realtimeSetupPhase).toBe("config");
    expect(JSON.parse(logs[0]!).durationMs).toBe(123);
    expect(JSON.parse(logs[1]!)).not.toHaveProperty("realtimeSetupPhase");
  });

  test("resolves token and configuration while history is loading, then sends unchanged history", async () => {
    let finishHistory!: (items: []) => void;
    const order: string[] = [];
    const history = new Promise<[]>((resolve) => {
      finishHistory = resolve;
    });
    const providerConfig = { model: "live", architecture: "voice", version: "v3" } as const;
    const call = brokerSessionCodexRealtime(
      dependencies({
        loadSessionContext: async () => {
          order.push("history");
          return { initialItems: await history, shorterInitialItems: () => [], agent: {} };
        },
        tokenResolver: () => ({
          getToken: async () => {
            order.push("token");
            return tokenSnapshot();
          },
          refresh: async () => tokenSnapshot(),
        }),
        loadProviderConfig: async () => {
          order.push("config");
          finishHistory([]);
          return providerConfig;
        },
        createCall: async (_auth, input, options) => {
          order.push("call");
          expect(input.initialItems).toEqual([]);
          expect(options.providerConfig).toEqual(providerConfig);
          return response;
        },
      }),
      { sessionId: "session-one", request },
    );
    await call;
    expect(order).toEqual(["history", "token", "config", "call"]);
  });

  test("a config 401 refreshes exactly once before creating any call", async () => {
    let configs = 0;
    let refreshes = 0;
    let calls = 0;
    await brokerSessionCodexRealtime(
      dependencies({
        tokenResolver: () => ({
          getToken: async () => tokenSnapshot(),
          refresh: async () => {
            refreshes++;
            return tokenSnapshot();
          },
        }),
        loadProviderConfig: async () => {
          if (++configs === 1) throw new CodexRealtimeError("authentication", "rejected", 401);
          return { model: "live", architecture: "voice", version: "v3" };
        },
        createCall: async () => {
          calls++;
          return response;
        },
      }),
      { sessionId: "session-one", request },
    );
    expect({ configs, refreshes, calls }).toEqual({ configs: 2, refreshes: 1, calls: 1 });
  });

  test("binds the session pin and account to a V3 call without returning either identity", async () => {
    let selected: string | null = null;
    let capturedAuth: CodexAuthHeaders | null = null;
    let capturedInput: CodexRealtimeCallInput | null = null;
    const result = await brokerSessionCodexRealtime(
      dependencies({
        tokenResolver: (credentialId) => {
          selected = credentialId;
          return {
            getToken: async () => tokenSnapshot(BEARER_DEFAULT, "account-bound", true),
            refresh: async () => {
              throw new Error("refresh must not run");
            },
          };
        },
        createCall: async (auth, input) => {
          capturedAuth = auth;
          capturedInput = input;
          return response;
        },
      }),
      { sessionId: "session-one", request },
    );

    expect(selected).toBe("credential-pin");
    expect(capturedAuth?.accessToken).toBe(BEARER_DEFAULT);
    expect(capturedAuth?.chatgptAccountId).toBe("account-bound");
    expect(capturedAuth?.isFedramp).toBe(true);
    expect(capturedAuth?.clientVersion).toBe("0.179.0");
    expect(capturedInput).toEqual({
      ...request,
      sessionId: "session-one",
      initialItems: [],
      instructions: openGeniRealtimeInstructions(),
    });
    expect(result).toEqual(response);
    expect(JSON.stringify(result)).not.toContain("credential-pin");
    expect(JSON.stringify(result)).not.toContain("account-bound");
    expect(JSON.stringify(result)).not.toContain(BEARER_DEFAULT);
  });

  test("falls back from a disconnected pin to the connected active credential", async () => {
    let selected: string | null = null;
    await brokerSessionCodexRealtime(
      dependencies({
        loadSelection: async () => ({
          pinnedCredentialId: "credential-disconnected",
          activeCredentialId: "credential-active",
          connectedCredentialIds: new Set(["credential-active"]),
        }),
        tokenResolver: (credentialId) => {
          selected = credentialId;
          return dependencies().tokenResolver(credentialId);
        },
      }),
      { sessionId: "session-one", request },
    );
    expect(selected).toBe("credential-active");
  });

  test("calls on a connected plan with voice when the session's plan has none", async () => {
    const selectedFor = async (connected: string[], voiceless: string[]) => {
      let selected: string | null = null;
      await brokerSessionCodexRealtime(
        dependencies({
          loadSelection: async () => ({
            pinnedCredentialId: null,
            activeCredentialId: "credential-free",
            connectedCredentialIds: new Set(connected),
            voicelessCredentialIds: new Set(voiceless),
            voiceCredentialIds: connected.filter((id) => !voiceless.includes(id)),
          }),
          tokenResolver: (credentialId) => {
            selected = credentialId;
            return dependencies().tokenResolver(credentialId);
          },
        }),
        { sessionId: "session-one", request },
      );
      return selected;
    };
    expect(await selectedFor(["credential-free", "credential-pro"], ["credential-free"])).toBe(
      "credential-pro",
    );
    // Without another subscription, the provider decides.
    expect(await selectedFor(["credential-free"], ["credential-free"])).toBe("credential-free");
    expect(await selectedFor(["credential-free", "credential-pro"], [])).toBe("credential-free");
  });

  test("adds server-projected history and reuses the exact snapshot on an auth retry", async () => {
    const history = [
      { role: "user" as const, text: "prior request" },
      { role: "assistant" as const, text: "prior answer" },
    ];
    let historyReads = 0;
    const calls: CodexRealtimeCallInput[] = [];
    await brokerSessionCodexRealtime(
      dependencies({
        loadSessionContext: async () => {
          historyReads += 1;
          return { initialItems: history, shorterInitialItems: () => [], agent: {} };
        },
        tokenResolver: () => ({
          getToken: async () => tokenSnapshot(BEARER_STALE),
          refresh: async () => tokenSnapshot(BEARER_FRESH),
        }),
        createCall: async (_auth, input) => {
          calls.push(input);
          if (calls.length === 1) {
            throw new CodexRealtimeError("authentication", "rejected", 401);
          }
          return response;
        },
      }),
      { sessionId: "session-one", request },
    );
    expect(historyReads).toBe(1);
    expect(calls).toEqual([
      {
        ...request,
        sessionId: "session-one",
        initialItems: history,
        instructions: openGeniRealtimeInstructions(),
      },
      {
        ...request,
        sessionId: "session-one",
        initialItems: history,
        instructions: openGeniRealtimeInstructions(),
      },
    ]);
  });

  test("provides unified unbranded realtime and backend instructions", async () => {
    let captured: CodexRealtimeCallInput | null = null;
    await brokerSessionCodexRealtime(
      dependencies({
        createCall: async (_auth, input) => {
          captured = input;
          return response;
        },
      }),
      {
        sessionId: "session-one",
        request: { sdp: request.sdp, version: request.version },
      },
    );

    expect(captured?.instructions).toBe(OPENGENI_REALTIME_BASE_INSTRUCTIONS);
    expect(captured?.instructions).toStartWith(
      "## Identity, tone, and role\n\nYou are the realtime conversational interface for the current session.",
    );
    expect(captured?.instructions).toContain("Treat the system as one unified assistant.");
    expect(captured?.instructions).toContain("For actions or tasks, always use the backend.");
    expect(captured?.instructions).toContain(
      "Do not claim that you cannot perform an action or lack access to tools",
    );
    // An interrupted answer is finished after the remark, unless the person is
    // done with it.
    expect(captured?.instructions).toContain(
      "First deal with what they said. Then, in the same turn, say what was left of your answer",
    );
    expect(captured?.instructions).toContain(
      "Leave the rest out only if the user asks you to stop or wait, says they no longer need it, or corrects or changes what they asked so that it no longer applies.",
    );
    // A request that seems to reach outside the conversation is still passed
    // on, never refused aloud while the backend does it.
    expect(captured?.instructions).toContain(
      "even when a request seems to reach beyond this conversation, such as passing feedback to the developers.",
    );
    expect(captured?.instructions).toContain(
      "Never say you can't do something you pass on; you may say you are passing it on.",
    );
    // Addresses are taken out of the text a voice gets; the voice knows what
    // the words standing in for them mean.
    expect(captured?.instructions).toContain(
      'Where a text has "(link)", "(file)", "(image)" or "(chat)", an address was left out for you: the words just before it, if any, are what the user can open in the chat.',
    );
    expect(captured?.instructions).toContain(
      "If it isn't, never say that it is in the chat: say that you don't have it, and pass the request to the backend unless it has just answered that there is none.",
    );
    // A transcript that turns the agent's name into a similar one still
    // addresses the agent.
    expect(captured?.instructions).toContain(
      "When the user addresses you by a name that sounds like yours, they mean you: just answer, and never correct their pronunciation or the transcript.",
    );
    expect(captured?.instructions).toContain(
      "queued_for_execution means it is waiting behind existing work",
    );
    expect(captured?.instructions).toContain(
      "accepted_for_steering means it was given priority as a change of direction, while any prior work may still be yielding",
    );
    expect(captured?.instructions).toContain(
      "Live context wrapped in <session_human_input_request> means current work is paused for the user's answer.",
    );
    expect(captured?.instructions).toContain(
      "If the user answers conversationally, create exactly one delegation containing the relevant question and the user's answer",
    );
    expect(captured?.instructions).toContain(
      "An answered or skipped response came through the structured session UI and is already routed",
    );
    expect(captured?.instructions).toContain(
      "Send the user's request in their own words and in the language they spoke",
    );
    expect(captured?.instructions).toContain(
      "Do not add tools, commands, methods, steps, scope, examples, output formats, or assumptions the user did not state",
    );
    expect(captured?.instructions).toContain(
      "When the user corrects, criticizes, or redirects work, relay what they said as they said it",
    );
    expect(captured?.instructions).toContain(
      "or when the answer is already in the session context or this conversation",
    );
    expect(captured?.instructions).toContain(
      'Never answer it with a promise such as "I\'ll do that" or "I\'ll stop that" without passing it on.',
    );
    expect(captured?.instructions).toContain(
      "Never state a result, status, change, name, number, time, or identifier the backend has not reported.",
    );
    // While a delegation runs the voice model has no answer: it must not fill
    // the wait with facts of its own or treat working notes as findings.
    expect(captured?.instructions).toContain(
      "is the backend's working notes while it runs: plans, guesses, and partial observations, not conclusions.",
    );
    expect(captured?.instructions).toContain(
      "While a delegation is running you do not know its answer, even if you think you can guess it. Never answer a delegated question yourself from general knowledge, the session history, or progress notes",
    );
    expect(captured?.instructions).not.toContain("complete standalone task");
    expect(captured?.instructions).not.toContain("make a reasonable assumption");
    expect(captured?.instructions).not.toContain("Opengeni");
    expect(captured?.instructions).not.toContain("client delegation");
    expect(captured?.instructions).not.toContain("Steer with");
  });

  test("never takes instructions from the client", async () => {
    let captured: CodexRealtimeCallInput | null = null;
    await brokerSessionCodexRealtime(
      dependencies({
        createCall: async (_auth, input) => {
          captured = input;
          return response;
        },
      }),
      // A client from an earlier release still sends its own instructions.
      { sessionId: "session-one", request },
    );
    expect(captured!.instructions).toBe(OPENGENI_REALTIME_BASE_INSTRUCTIONS);
    expect(captured!.instructions).not.toContain("Current session context");
  });

  test("speaks for the session's own agent, after the shared rules", async () => {
    let captured: CodexRealtimeCallInput | null = null;
    await brokerSessionCodexRealtime(
      dependencies({
        loadSessionContext: async () => ({
          initialItems: [],
          agent: {
            identity: "You are Ada, the support agent for Example Tours.",
            agentInstructions: "Help travellers with their bookings.",
            sessionInstructions: "Answer in French.",
          },
        }),
        createCall: async (_auth, input) => {
          captured = input;
          return response;
        },
      }),
      { sessionId: "session-one", request },
    );
    const instructions = captured!.instructions!;
    // The shared rules stay an identical prefix for every session.
    expect(instructions).toStartWith(
      `${OPENGENI_REALTIME_BASE_INSTRUCTIONS}\n\n## The agent you speak for\n\n`,
    );
    expect(instructions).toContain(
      "<agent_definition>\nYou are Ada, the support agent for Example Tours.\n\nHelp travellers with their bookings.\n\nAnswer in French.\n</agent_definition>",
    );
    expect(instructions).toEndWith("\n</agent_definition>");
    expect(instructions).not.toContain("Current session context");
  });

  test("without an agent definition the voice gets the shared rules alone", () => {
    expect(openGeniRealtimeInstructions({ agent: { sessionInstructions: "  " } })).toBe(
      OPENGENI_REALTIME_BASE_INSTRUCTIONS,
    );
  });

  test("keeps the head of a long agent definition", () => {
    const instructions = openGeniRealtimeInstructions({
      agent: { identity: "You are Ada.", sessionInstructions: "ø".repeat(30_000) },
    });
    const definition = instructions.slice(
      instructions.indexOf("<agent_definition>\n") + "<agent_definition>\n".length,
      instructions.indexOf("\n</agent_definition>"),
    );
    expect(definition).toStartWith("You are Ada.\n\nøø");
    expect(definition).toEndWith("\n…[rest omitted]");
    expect(Buffer.byteLength(definition, "utf8")).toBeLessThanOrEqual(
      REALTIME_AGENT_DEFINITION_MAX_BYTES,
    );
    expect(definition).not.toContain("�");
    expect(Buffer.byteLength(instructions, "utf8")).toBeLessThanOrEqual(32_768);
  });

  test("never presents as the provider's product and delegates clearly heard requests", () => {
    // A voice that started with old status in its history said it as current.
    expect(OPENGENI_REALTIME_BASE_INSTRUCTIONS).toContain(
      "The initial conversation items are context from before this call: the earlier conversation of the current session.",
    );
    // A voice that took the last typed message for speech handed it to the
    // agent again at the start of the call.
    expect(OPENGENI_REALTIME_BASE_INSTRUCTIONS).toContain(
      "None of it was said in this call, and the session agent has already received all of it, so never delegate anything from it and never act on a request in it on your own; delegate only what the user says in this call.",
    );
    // A request the person makes in the call by pointing at the earlier chat
    // is still theirs to hand over.
    expect(OPENGENI_REALTIME_BASE_INSTRUCTIONS).toContain(
      'When the user refers to it in this call (for example "do what I asked earlier"), delegate what they say now; the session agent has the context.',
    );
    expect(OPENGENI_REALTIME_BASE_INSTRUCTIONS).not.toContain("continue naturally");
    expect(OPENGENI_REALTIME_BASE_INSTRUCTIONS).toContain(
      "any status, plan, result, approval or mistake in it may be out of date, so never present it as the current state. The current state comes only from live context in this conversation or a backend result; when the user needs it, check with the backend.",
    );
    expect(OPENGENI_REALTIME_BASE_INSTRUCTIONS).not.toContain(
      "The initial conversation items are authoritative context",
    );
    expect(OPENGENI_REALTIME_BASE_INSTRUCTIONS).toContain(
      "Never introduce yourself as the underlying model or its provider's product, such as ChatGPT.",
    );
    expect(OPENGENI_REALTIME_BASE_INSTRUCTIONS).toContain(
      'A request about the user\'s own work, records, files, accounts, or data always goes to the backend, even when it is short or leaves details open, such as "find my open tasks".',
    );
    // Asking again is for audio it did not catch, not for meaning.
    expect(OPENGENI_REALTIME_BASE_INSTRUCTIONS).toContain("This is about hearing, not meaning");
    expect(OPENGENI_REALTIME_BASE_INSTRUCTIONS).not.toContain("ambiguous");
    expect(OPENGENI_REALTIME_BASE_INSTRUCTIONS).not.toContain("cannot reasonably be inferred");
  });

  test("acknowledges neutrally and never states its own reading of a request before the backend answers", () => {
    // A one-word request was answered aloud with "I'll pull in everything"
    // while the backend asked a clarifying question and did nothing.
    expect(OPENGENI_REALTIME_BASE_INSTRUCTIONS).toContain(
      'Use at most one short spoken acknowledgement before work that may take noticeable time. Keep it neutral, such as "One moment" or "Checking". Until the backend reports back, you do not know how it will read the request or what it will do: it may do something else or ask the user a question instead. So the acknowledgement never says what you understood, what the work will cover, or what will happen, such as "I\'ll pull in everything". Describe what is being done only as the backend reports it.',
    );
  });

  test("forces one refresh after a provider 401, then retries exactly once", async () => {
    let getTokenCalls = 0;
    let refreshCalls = 0;
    const bearerCalls: string[] = [];
    const result = await brokerSessionCodexRealtime(
      dependencies({
        tokenResolver: () => ({
          getToken: async () => {
            getTokenCalls += 1;
            return tokenSnapshot(BEARER_STALE, "account-one");
          },
          refresh: async () => {
            refreshCalls += 1;
            return tokenSnapshot(BEARER_FRESH, "account-one");
          },
        }),
        createCall: async (auth) => {
          bearerCalls.push(auth.accessToken);
          if (bearerCalls.length === 1) {
            throw new CodexRealtimeError("authentication", "rejected", 401);
          }
          return response;
        },
      }),
      { sessionId: "session-one", request },
    );
    expect(result).toEqual(response);
    expect(getTokenCalls).toBe(1);
    expect(refreshCalls).toBe(1);
    expect(bearerCalls).toEqual([BEARER_STALE, BEARER_FRESH]);
  });

  test("turns a second 401 into reconnect-required without another retry", async () => {
    let calls = 0;
    let refreshes = 0;
    const pending = brokerSessionCodexRealtime(
      dependencies({
        tokenResolver: () => ({
          getToken: async () => tokenSnapshot(BEARER_STALE, "account-one"),
          refresh: async () => {
            refreshes += 1;
            return tokenSnapshot(BEARER_FRESH, "account-one");
          },
        }),
        createCall: async () => {
          calls += 1;
          throw new CodexRealtimeError("authentication", "provider body must not escape", 401);
        },
      }),
      { sessionId: "session-one", request },
    );
    await expect(pending).rejects.toMatchObject({
      reason: "reconnect_required",
      providerStatus: 401,
    });
    expect(calls).toBe(2);
    expect(refreshes).toBe(1);
    try {
      await pending;
    } catch (error) {
      expect(error).toBeInstanceOf(CodexRealtimeBrokerError);
      expect((error as Error).message).not.toContain("provider body");
    }
  });

  test("does not refresh or fall back for entitlement/provider failures", async () => {
    let calls = 0;
    let refreshes = 0;
    const pending = brokerSessionCodexRealtime(
      dependencies({
        tokenResolver: () => ({
          getToken: async () => tokenSnapshot(BEARER_DEFAULT, "account-one"),
          refresh: async () => {
            refreshes += 1;
            throw new Error("not expected");
          },
        }),
        createCall: async () => {
          calls += 1;
          throw new CodexRealtimeError("entitlement", "not entitled", 403);
        },
      }),
      { sessionId: "session-one", request },
    );
    await expect(pending).rejects.toMatchObject({
      reason: "entitlement_denied",
    });
    expect(calls).toBe(1);
    expect(refreshes).toBe(0);
  });

  test("fails closed when disabled or no selected connected credential exists", async () => {
    await expect(
      brokerSessionCodexRealtime(dependencies({ enabled: false }), {
        sessionId: "session-one",
        request,
      }),
    ).rejects.toMatchObject({ reason: "subscription_disabled" });
    await expect(
      brokerSessionCodexRealtime(
        dependencies({
          loadSelection: async () => ({
            pinnedCredentialId: "pin",
            activeCredentialId: "active",
            connectedCredentialIds: new Set(),
          }),
        }),
        { sessionId: "session-one", request },
      ),
    ).rejects.toMatchObject({ reason: "credential_unavailable" });
  });

  test("forwards request cancellation to the provider boundary", async () => {
    const abort = new AbortController();
    let signal: AbortSignal | undefined;
    await brokerSessionCodexRealtime(
      dependencies({
        createCall: async (_auth, _input, options) => {
          signal = options.signal;
          return response;
        },
      }),
      { sessionId: "session-one", request, signal: abort.signal },
    );
    expect(signal).toBe(abort.signal);
  });
});

describe("refused realtime negotiation log line", () => {
  test("carries the provider reason under reviewed fields and keeps the client message safe", async () => {
    const pending = brokerSessionCodexRealtime(
      dependencies({
        createCall: async () => {
          throw new CodexRealtimeError(
            "incompatible",
            "Codex subscription realtime is unavailable",
            404,
            {
              stage: "call",
              providerErrorCode: "Not Found",
              configSource: "fallback",
              advertisedVersion: "v4",
              providerModel: "gpt-live-1-codex",
              providerArchitecture: "avas",
            },
          );
        },
      }),
      { sessionId: "session-one", request },
    );
    const error = await pending.catch((caught: unknown) => caught as CodexRealtimeBrokerError);
    expect(error).toBeInstanceOf(CodexRealtimeBrokerError);
    expect(error.message).toBe("Connected Codex subscription is not compatible with realtime V3");

    const lines: string[] = [];
    const original = console.warn;
    console.warn = (line: string) => lines.push(line);
    try {
      createObservability(
        {
          observabilityStructuredLogs: true,
          serviceName: "opengeni",
          environment: "test",
        } as never,
        { component: "api" },
      ).warn("Realtime WebRTC negotiation rejected", codexRealtimeFailureLogAttributes(error));
    } finally {
      console.warn = original;
    }
    expect(JSON.parse(lines[0]!)).toMatchObject({
      message: "Realtime WebRTC negotiation rejected",
      reason: "incompatible",
      providerStatus: 404,
      realtimeFailureMessage: "Codex subscription realtime is unavailable",
      realtimeStage: "call",
      providerErrorCode: "Not Found",
      realtimeConfigSource: "fallback",
      realtimeAdvertisedVersion: "v4",
      realtimeProviderModel: "gpt-live-1-codex",
      realtimeProviderArchitecture: "avas",
    });
  });

  test("drops values outside the reviewed grammars", () => {
    const lines: string[] = [];
    const original = console.warn;
    console.warn = (line: string) => lines.push(line);
    try {
      createObservability(
        {
          observabilityStructuredLogs: true,
          serviceName: "opengeni",
          environment: "test",
        } as never,
        { component: "api" },
      ).warn("Realtime WebRTC negotiation rejected", {
        realtimeStage: "elsewhere",
        realtimeFailureMessage: 'Bearer "secret" for person@example.com',
        providerErrorCode: "person@example.com",
        realtimeProviderModel: "model with spaces",
      });
    } finally {
      console.warn = original;
    }
    const line = JSON.parse(lines[0]!) as Record<string, unknown>;
    expect(line).not.toHaveProperty("realtimeStage");
    expect(line).not.toHaveProperty("realtimeFailureMessage");
    expect(line).not.toHaveProperty("providerErrorCode");
    expect(line).not.toHaveProperty("realtimeProviderModel");
  });
});
