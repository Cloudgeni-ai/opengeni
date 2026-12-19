import { describe, expect, test } from "bun:test";
import { SessionRealtimeModel as SessionRealtimeModelSchema } from "@opengeni/contracts";
import {
  createSessionRealtimeController,
  hasStoredSessionRealtimeOwnerProof,
  isSessionRealtimeModel,
  SESSION_REALTIME_MODELS,
  sessionRealtimeOwnerStorageKey,
  sessionRealtimeOwnerStorageNamespace,
  sessionRealtimeTransportKind,
  sessionRealtimeUsesWebrtc,
  type SessionRealtimeClientLike,
  type SessionRealtimeModel,
} from "../src/realtime";

const WORKSPACE_ID = "11111111-1111-4111-8111-111111111111";
const SESSION_ID = "22222222-2222-4222-8222-222222222222";

const MODELS: readonly SessionRealtimeModel[] = SESSION_REALTIME_MODELS;

function storageFixture() {
  const values = new Map<string, string>();
  return {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => values.set(key, value),
    removeItem: (key: string) => values.delete(key),
  };
}

describe("@opengeni/sdk/realtime", () => {
  test("lists exactly the realtime models the API accepts", () => {
    expect([...SESSION_REALTIME_MODELS].sort()).toEqual(
      [...SessionRealtimeModelSchema.options].sort(),
    );
    for (const model of SESSION_REALTIME_MODELS) expect(isSessionRealtimeModel(model)).toBe(true);
    expect(isSessionRealtimeModel("workspace-elevenlabs/unknown")).toBe(false);
    expect(isSessionRealtimeModel(null)).toBe(false);
  });

  test("selects the exact transport and owner namespace for every public model", () => {
    for (const model of MODELS) {
      const expected =
        model === "opengeni-azure/gpt-live-1"
          ? "azure-live"
          : model.startsWith("opengeni-openai/") || model.startsWith("workspace-openai/")
            ? "gpt-live"
            : model === "gpt-live-1-boulder-alpha"
              ? "codex"
              : "websocket";
      expect(sessionRealtimeTransportKind(model)).toBe(expected);
      expect(sessionRealtimeUsesWebrtc(model)).toBe(expected !== "websocket");
      // Persisted owner keys keep their historical per-provider namespaces.
      const namespace =
        expected === "azure-live"
          ? "azure-live-owner"
          : expected === "gpt-live"
            ? "gpt-live-owner"
            : expected === "codex"
              ? "codex-realtime-owner"
              : model === "supergrok/grok-voice-think-fast-2.0"
                ? "xai-realtime-owner"
                : "gateway-realtime-owner";
      expect(sessionRealtimeOwnerStorageNamespace(model)).toBe(namespace);
      expect(sessionRealtimeOwnerStorageKey(WORKSPACE_ID, SESSION_ID, model)).toBe(
        `opengeni:${namespace}:${WORKSPACE_ID}:${SESSION_ID}`,
      );
    }
  });

  test("preserves pre-controller owner presence while controller startup validates proof", () => {
    const storage = storageFixture();
    const model = "workspace-gateway/openai/gpt-realtime-mini" as const;
    const key = sessionRealtimeOwnerStorageKey(WORKSPACE_ID, SESSION_ID, model);
    storage.setItem(
      key,
      JSON.stringify({
        version: 1,
        workspaceId: WORKSPACE_ID,
        sessionId: SESSION_ID,
        operationId: "33333333-3333-4333-8333-333333333333",
        browserInstanceId: "44444444-4444-4444-8444-444444444444",
        ownerKey: "opengeni-realtime-owner:55555555-5555-4555-8555-555555555555",
      }),
    );

    expect(
      hasStoredSessionRealtimeOwnerProof({
        workspaceId: WORKSPACE_ID,
        sessionId: SESSION_ID,
        model,
        storage,
      }),
    ).toBe(true);

    const controller = createSessionRealtimeController({
      client: {} as SessionRealtimeClientLike,
      workspaceId: WORKSPACE_ID,
      sessionId: SESSION_ID,
      model,
      storage,
      setInterval: () => 0,
      clearInterval: () => undefined,
      setTimeout: () => 0,
      clearTimeout: () => undefined,
    });
    expect(controller.snapshot().status).toBe("recovering");
    controller.close();

    storage.setItem(key, "not-json");
    expect(
      hasStoredSessionRealtimeOwnerProof({
        workspaceId: WORKSPACE_ID,
        sessionId: SESSION_ID,
        model,
        storage,
      }),
    ).toBe(true);

    const invalidController = createSessionRealtimeController({
      client: {} as SessionRealtimeClientLike,
      workspaceId: WORKSPACE_ID,
      sessionId: SESSION_ID,
      model,
      storage,
      setInterval: () => 0,
      clearInterval: () => undefined,
      setTimeout: () => 0,
      clearTimeout: () => undefined,
    });
    expect(invalidController.snapshot().status).toBe("idle");
    expect(storage.getItem(key)).toBeNull();
    invalidController.close();

    expect(
      hasStoredSessionRealtimeOwnerProof({
        workspaceId: WORKSPACE_ID,
        sessionId: SESSION_ID,
        model,
        storage: {
          getItem: () => {
            throw new Error("storage unavailable");
          },
          setItem: () => undefined,
          removeItem: () => undefined,
        },
      }),
    ).toBe(false);
  });

  test("keeps the complete proxy-client contract structural and backend-facing", () => {
    const client = {
      getWorkspaceRealtimeModelCatalog: async () => ({ models: [] }),
      beginSessionRealtime: async () => ({}) as never,
      heartbeatSessionRealtime: async () => ({}) as never,
      negotiateCodexRealtimeWebrtc: async () => ({}) as never,
      negotiateRealtimeWebsocket: async () => ({}) as never,
      negotiateGatewayRealtime: async () => ({}) as never,
      negotiateXaiSubscriptionRealtime: async () => ({}) as never,
      activateCodexRealtimeConnection: async () => ({}) as never,
      syncSessionRealtimeLedger: async () => ({ accepted: [], outbound: [] }),
      endSessionRealtime: async () => ({}) as never,
    } satisfies SessionRealtimeClientLike;

    expect(Object.keys(client).sort()).toEqual(
      [
        "activateCodexRealtimeConnection",
        "beginSessionRealtime",
        "endSessionRealtime",
        "getWorkspaceRealtimeModelCatalog",
        "heartbeatSessionRealtime",
        "negotiateCodexRealtimeWebrtc",
        "negotiateRealtimeWebsocket",
        "negotiateGatewayRealtime",
        "negotiateXaiSubscriptionRealtime",
        "syncSessionRealtimeLedger",
      ].sort(),
    );
  });
});
