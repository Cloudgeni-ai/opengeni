/**
 * SuperGrok consumers outside chat on the shared core (design 5.3, X2a):
 * transcription, realtime, the video/transcription availability and the
 * status probe. Only shared connections serve (decision 3) and nothing writes
 * the session binding or legacy pin (decision 6). The core runtime is
 * scripted here; its SQL authority is the db package's real-PostgreSQL suite.
 */
import { beforeEach, describe, expect, mock, test } from "bun:test";
import * as realDb from "@opengeni/db";
import { testSettings } from "@opengeni/testing/settings";
import { SUPERGROK_REALTIME_MODEL_ID } from "@opengeni/config";
import { resetXaiClientVersionFloorForTests, XAI_CLIENT_VERSION } from "@opengeni/xai-subscription";

const settings = testSettings({ supergrokSubscriptionEnabled: true });
const ACCOUNT = "11111111-1111-4111-8111-111111111111";
const WORKSPACE = "22222222-2222-4222-8222-222222222222";
const SESSION = "33333333-3333-4333-8333-333333333333";
const SHARED = "55555555-5555-4555-8555-555555555555";

let workspaceSettings: Record<string, unknown>;
let calls: string[];
let wakeFails = false;
let candidates: string[];
let probe: { kind: string };
let pool: {
  connections: Array<{
    connectionId: string;
    label: string | null;
    providerAccountId: string | null;
    source: "workspace" | "organization";
    status: string;
  }>;
  primaryConnectionId: string | null;
};
let personal: {
  connections: Array<{
    connectionId: string;
    label: string | null;
    providerAccountId: string | null;
    status: string;
  }>;
  ownPersonalWorkspace: boolean;
};
const PERSONAL = "66666666-6666-4666-8666-666666666666";

const token = (version: number) => ({
  credential: { accessToken: `core-access-${version}` },
  providerAccountId: "xai-user",
  providerState: {},
  planType: null,
  credentialVersion: version,
});

mock.module("@opengeni/db", () => ({
  ...realDb,
  getWorkspace: async () => ({ id: WORKSPACE, accountId: ACCOUNT }),
  getWorkspaceSettings: async () => workspaceSettings,
  getOrganizationModelDefaults: async () => ({
    sessionDefaults: null,
    allowedProviders: null,
    allowedModels: null,
    modelCompactionThresholds: {},
    realtimeVoice: {},
    realtimeDefaultModel: null,
    updatedAt: null,
  }),
  getActiveSessionHistoryItems: async () => [],
  getSessionRealtimeContinuity: async () => ({ thisCall: [], earlierCall: [] }),
  getSessionRealtimeAgentText: async () => null,
  isSessionStoppedSinceLastTurn: async () => false,
  readSessionAgentPrompt: async () => null,
  readSubscriptionCoreSessionOwner: async () => ({ ownerSubjectId: "user:owner" }),
  deliverSubscriptionCoreProviderWake: async (
    _db: unknown,
    provider: string,
    wake: { reason: string },
  ) => {
    calls.push(`wake:${provider}:${wake.reason}`);
    if (wakeFails) throw new Error("wake unavailable");
  },
  subscriptionCorePersonalConnections: () => ({
    readSubscriptionCorePersonalConnections: async (_db: unknown, scope: { subjectId: string }) => {
      calls.push(`personal-rows:${scope.subjectId}`);
      return personal;
    },
  }),
  subscriptionCoreAdministeredConnections: () => ({
    probeSubscriptionCoreAdministeredConnectionUsage: async (
      _db: unknown,
      _settings: unknown,
      scope: { kind: string; subjectId: string },
      connectionId: string,
    ) => {
      calls.push(`usage:${scope.kind}:${scope.subjectId}:${connectionId}`);
      return probe;
    },
  }),
  subscriptionCoreOperationConnections: () => ({
    listSubscriptionCoreOperationCandidates: async (
      _db: unknown,
      scope: { kind: string; subjectId?: string; sessionOwnerSubjectId?: string | null },
    ) => {
      calls.push(`candidates:${scope.kind}:${scope.subjectId ?? scope.sessionOwnerSubjectId}`);
      return candidates.map((connectionId) => ({ connectionId }));
    },
    readSubscriptionCoreWorkspaceConnections: async () => pool,
    probeSubscriptionCoreConnectionLiveModels: async (
      _db: unknown,
      _settings: unknown,
      _scope: unknown,
      connectionId: string,
    ) => {
      calls.push(`live-models:${connectionId}`);
      return probe;
    },
    runSubscriptionCoreOperation: async (
      _db: unknown,
      _settings: unknown,
      scope: { kind: string },
      input: { candidates: string[]; operationKind: string },
      run: (operation: unknown) => Promise<unknown>,
    ) => {
      calls.push(`lease:${input.operationKind}:${scope.kind}:${input.candidates.join(",")}`);
      if (input.candidates.length === 0) return { kind: "unavailable" };
      let version = 1;
      return {
        kind: "ran",
        value: await run({
          connectionId: input.candidates[0],
          resolver: {
            getToken: async () => token(version),
            refresh: async () => {
              calls.push("refresh:core");
              version += 1;
              return token(version);
            },
          },
          fetch: async (url: string, init?: RequestInit) => {
            calls.push(`fetch:${new Headers(init?.headers).get("authorization")}`);
            return await upstream(url, init);
          },
          fence: async () => true,
        }),
      };
    },
  }),
}));

let upstream: (url: string, init?: RequestInit) => Promise<Response>;

const { createXaiSubscriptionTranscriptionProvider } =
  await import("@opengeni/core/transcription-service");
const { createRealtimeWebsocketConnection, RealtimeWebsocketBrokerError } =
  await import("../src/realtime-websocket");
const { readXaiCoreStatus, workspaceXaiOperationAvailable } =
  await import("../src/xai-subscription-core");

/** An xAI that refuses clients older than 99.0.1 and records what it was sent. */
const requiring = (answer: unknown) => {
  const sent: { version: string; body: unknown }[] = [];
  upstream = async (_url, init) => {
    const version = new Headers(init?.headers).get("x-grok-client-version")!;
    const body = init?.body;
    sent.push({
      version,
      body: body instanceof FormData ? await (body.get("file") as File).bytes() : body,
    });
    return version === "99.0.1"
      ? Response.json(answer)
      : new Response(`Grok CLI version (${version}) is outdated, update to 99.0.1`, {
          status: 403,
        });
  };
  return sent;
};

beforeEach(() => {
  resetXaiClientVersionFloorForTests();
  workspaceSettings = {};
  calls = [];
  candidates = [SHARED];
  probe = { kind: "read" };
  pool = {
    connections: [
      {
        connectionId: SHARED,
        label: "Team",
        providerAccountId: "xai-user",
        source: "organization",
        status: "active",
      },
    ],
    primaryConnectionId: SHARED,
  };
  personal = { connections: [], ownPersonalWorkspace: false };
  upstream = async () => Response.json({ text: "hello", language: "en" });
});

const transcribe = () =>
  createXaiSubscriptionTranscriptionProvider({ settings, db: {} as never })
    .transcribe(
      {
        audio: { bytes: new Uint8Array([1, 2, 3]), mimeType: "audio/webm", fileName: "clip.webm" },
        model: "grok-stt",
        diarize: false,
        scope: {
          workspaceId: WORKSPACE,
          accountId: ACCOUNT,
          subjectId: "user:caller",
          requestId: "request-1",
        },
      },
      null,
    )
    .then(({ text, languages }) => ({ text, languages }));

describe("SuperGrok transcription on the shared core", () => {
  test("core: a sessionless transcription lease on a shared candidate of the caller's workspace", async () => {
    expect(await transcribe()).toEqual({ text: "hello", languages: ["en"] });
    expect(calls).toEqual([
      "candidates:workspace:user:caller",
      `lease:transcription:workspace:${SHARED}`,
      "fetch:Bearer core-access-1",
    ]);
  });

  test("core: a refused bearer refreshes once through the core seam and retries", async () => {
    let first = true;
    upstream = async () => {
      if (first) {
        first = false;
        return new Response("{}", { status: 401 });
      }
      return Response.json({ text: "again" });
    };
    expect(await transcribe()).toEqual({ text: "again", languages: [] });
    expect(calls.slice(-3)).toEqual([
      "fetch:Bearer core-access-1",
      "refresh:core",
      "fetch:Bearer core-access-2",
    ]);
  });

  test("core: a 403 bad-credentials answer refreshes once through the core seam and retries", async () => {
    let first = true;
    upstream = async () => {
      if (first) {
        first = false;
        return Response.json(
          {
            error:
              "The OAuth2 access token could not be validated. [WKE=unauthenticated:bad-credentials]",
          },
          { status: 403 },
        );
      }
      return Response.json({ text: "again" });
    };
    expect(await transcribe()).toEqual({ text: "again", languages: [] });
    expect(calls.slice(-3)).toEqual([
      "fetch:Bearer core-access-1",
      "refresh:core",
      "fetch:Bearer core-access-2",
    ]);
  });

  test("a refused Grok client version is learned and the same audio sent once more", async () => {
    const sent = requiring({ text: "heard" });
    expect(await transcribe()).toEqual({ text: "heard", languages: [] });
    expect(sent.map((s) => s.version)).toEqual([XAI_CLIENT_VERSION, "99.0.1"]);
    expect(sent[1]!.body).toEqual(new Uint8Array([1, 2, 3]));
    expect(calls.filter((call) => call.startsWith("refresh"))).toEqual([]);
    await transcribe();
    expect(sent.map((s) => s.version).slice(2)).toEqual(["99.0.1"]);
  });

  test("core without a shared candidate is final, never a fallback", async () => {
    candidates = [];
    await expect(transcribe()).rejects.toMatchObject({ code: "unavailable", fallbackSafe: false });
  });

  test("SUB-FAIL-10: core: a subscription out of credit says so, and the next provider may hear it", async () => {
    upstream = async () =>
      Response.json(
        {
          code: "The caller does not have permission to execute the specified operation",
          error:
            "You have run out of credits or need a Grok subscription. Add credits at https://grok.com/?_s=usage or upgrade at https://grok.com/supergrok. [WKE=personal-team-blocked:spending-limit]",
        },
        { status: 403 },
      );
    await expect(transcribe()).rejects.toMatchObject({
      code: "unavailable",
      providerCode: "quota_exceeded",
      fallbackSafe: true,
    });
    expect(calls.filter((call) => call.startsWith("refresh"))).toEqual([]);
  });

  test("availability: core needs a shared candidate", async () => {
    const input = { accountId: ACCOUNT, workspaceId: WORKSPACE, subjectId: "user:caller" };
    candidates = [];
    expect(await workspaceXaiOperationAvailable({} as never, settings, input)).toBe(false);
    candidates = [SHARED];
    expect(await workspaceXaiOperationAvailable({} as never, settings, input)).toBe(true);
  });
});

describe("SuperGrok realtime on the shared core", () => {
  const create = () =>
    createRealtimeWebsocketConnection({
      db: {} as never,
      settings,
      accountId: ACCOUNT,
      workspaceId: WORKSPACE,
      sessionId: SESSION,
      model: SUPERGROK_REALTIME_MODEL_ID,
    } as never);

  test("core: the session owner's shared candidates under a realtime lease; no pin or binding", async () => {
    upstream = async () => Response.json({ value: "secret", expires_at: 1 });
    const secret = await create().catch((error: unknown) => error);
    expect(secret).toMatchObject({
      token: "secret",
      protocol: "openai",
      url: "wss://api.x.ai/v1/realtime?model=grok-voice-think-fast-2.0",
      protocols: ["xai-client-secret.secret"],
    });
    // Byte-identical to the session.update clients built before the server owned it.
    const connection = secret as { instructions: string; sessionUpdate: unknown };
    expect(JSON.stringify(connection.sessionUpdate)).toBe(
      JSON.stringify({
        type: "session.update",
        session: {
          instructions: connection.instructions,
          voice: "eve",
          reasoning: { effort: "high" },
          turn_detection: { type: "server_vad", prefix_padding_ms: 300, silence_duration_ms: 500 },
          audio: {
            input: {
              format: { type: "audio/pcm", rate: 24_000 },
              transcription: { model: "grok-transcribe" },
            },
            output: { format: { type: "audio/pcm", rate: 24_000 } },
          },
          tools: [
            {
              type: "function",
              name: "delegate_to_session",
              description:
                "Relay execution work, actions, and session tasks to the underlying session agent, which decides how to do them.",
              parameters: {
                type: "object",
                properties: {
                  request: {
                    type: "string",
                    description:
                      "The user's request in their own words and language, plus only the conversational context needed to understand it. Do not add tools, methods, steps, or details the user did not say.",
                  },
                },
                required: ["request"],
                additionalProperties: false,
              },
            },
          ],
        },
      }),
    );
    expect(calls).toContain("candidates:session:user:owner");
    expect(calls).toContain(`lease:realtime:session:${SHARED}`);
  });

  test("a refused Grok client version is learned and the call still starts", async () => {
    const sent = requiring({ value: "secret", expires_at: 1 });
    expect(await create()).toMatchObject({ token: "secret" });
    expect(sent.map((s) => s.version)).toEqual([XAI_CLIENT_VERSION, "99.0.1"]);
    expect(sent[1]!.body).toBe(sent[0]!.body);
    await create();
    expect(sent.map((s) => s.version).slice(2)).toEqual(["99.0.1"]);
  });

  test("a client version refused again is not reported as a rejected account", async () => {
    upstream = async () =>
      new Response("Grok CLI version (99.0.1) is outdated, update to 99.0.1", { status: 403 });
    await expect(create()).rejects.toMatchObject({
      code: "provider_error",
      message: expect.stringContaining("until Opengeni is updated"),
    });
    expect(calls.filter((call) => call.startsWith("refresh"))).toEqual([]);
    upstream = async () => Response.json({ error: "no" }, { status: 403 });
    await expect(create()).rejects.toMatchObject({ code: "credential_unavailable" });
  });

  test("core: the workspace's voice for SuperGrok replaces the default", async () => {
    upstream = async () => Response.json({ value: "secret", expires_at: 1 });
    workspaceSettings = { realtimeVoice: { [SUPERGROK_REALTIME_MODEL_ID]: { voice: "ara" } } };
    const connection = (await create()) as { sessionUpdate: { session: { voice: string } } };
    expect(connection.sessionUpdate.session.voice).toBe("ara");
  });

  test("core with SuperGrok subscriptions disabled for the deployment reads no credential", async () => {
    calls.length = 0;
    await expect(
      createRealtimeWebsocketConnection({
        db: {} as never,
        settings: testSettings({ supergrokSubscriptionEnabled: false }),
        accountId: ACCOUNT,
        workspaceId: WORKSPACE,
        sessionId: SESSION,
        model: SUPERGROK_REALTIME_MODEL_ID,
      } as never),
    ).rejects.toBeInstanceOf(RealtimeWebsocketBrokerError);
    expect(calls).toEqual([]);
  });
});

describe("SuperGrok status on the shared core", () => {
  let ownerVerified = true;
  const read = () =>
    readXaiCoreStatus(
      { db: {} as never, settings },
      {
        accountId: ACCOUNT,
        workspaceId: WORKSPACE,
        subjectId: "user:caller",
        models: async () => ["model"],
        ownerVerified: async () => {
          calls.push("owner-check");
          return ownerVerified;
        },
      },
    );

  test("core validates the effective primary with one live model read", async () => {
    expect(await read()).toEqual({
      connected: true,
      valid: true,
      accountCount: 1,
      models: ["model"],
      activeAccount: { id: SHARED, label: "Team", subject: "xai-user", scope: "organization" },
    });
    expect(calls).toEqual(["personal-rows:user:caller", `live-models:${SHARED}`]);
    probe = { kind: "relogin" };
    expect(await read()).toMatchObject({ connected: true, valid: false, models: [] });
  });

  test("core without an effective primary reports nothing usable", async () => {
    pool = { ...pool, primaryConnectionId: null };
    expect(await read()).toEqual({ connected: true, valid: false, accountCount: 1 });
  });

  test("the viewer's own personal account counts; it is effective only in their Personal workspace without a shared primary", async () => {
    const own = {
      connectionId: PERSONAL,
      label: "Mine",
      providerAccountId: "xai-me",
      status: "active",
    };
    // A shared primary stays the effective account.
    personal = { connections: [own], ownPersonalWorkspace: true };
    expect(await read()).toMatchObject({
      connected: true,
      valid: true,
      accountCount: 2,
      activeAccount: { id: SHARED, scope: "organization" },
    });
    // Without one, the owner's personal account, validated as its owner.
    pool = { connections: [], primaryConnectionId: null };
    calls = [];
    expect(await read()).toEqual({
      connected: true,
      valid: true,
      accountCount: 1,
      models: ["model"],
      activeAccount: { id: PERSONAL, label: "Mine", subject: "xai-me", scope: "user" },
    });
    expect(calls).toEqual([
      "personal-rows:user:caller",
      "owner-check",
      `usage:personal_owner:user:caller:${PERSONAL}`,
    ]);
    // A live reading that ends a stored exhaustion wakes the organization's
    // SuperGrok core waiters; a failed wake never fails the status.
    probe = { kind: "read", recovered: true } as typeof probe;
    calls = [];
    expect(await read()).toMatchObject({ connected: true, valid: true });
    expect(calls.at(-1)).toBe("wake:xai:usage_recovered");
    wakeFails = true;
    expect(await read()).toMatchObject({ connected: true, valid: true });
    wakeFails = false;
    probe = { kind: "read" };
    // A caller who fails the owner check (a read-only key, an agent): the
    // stored count only, with no live read and no wake.
    ownerVerified = false;
    probe = { kind: "read", recovered: true } as typeof probe;
    calls = [];
    expect(await read()).toEqual({ connected: true, valid: false, accountCount: 1 });
    expect(calls).toEqual(["personal-rows:user:caller", "owner-check"]);
    ownerVerified = true;
    probe = { kind: "read" };
    // A paused personal account, or another workspace: connected, not effective.
    personal = { connections: [{ ...own, status: "needs_relogin" }], ownPersonalWorkspace: true };
    expect(await read()).toEqual({ connected: true, valid: false, accountCount: 1 });
    personal = { connections: [own], ownPersonalWorkspace: false };
    calls = [];
    expect(await read()).toEqual({ connected: true, valid: false, accountCount: 1 });
    expect(calls.some((call) => call.startsWith("usage:") || call === "owner-check")).toBe(false);
  });
});
