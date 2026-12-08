import { describe, expect, test } from "bun:test";
import {
  DECISION_ASSETS_MAX_TOTAL_BYTES,
  DECISION_ASSET_MAX_BYTES,
  signDelegatedAccessToken,
  type Permission,
} from "@opengeni/contracts";
import type { DecisionCallService } from "@opengeni/core";
import { testSettings } from "@opengeni/testing/settings";
import { createApp } from "../src/app";

const SECRET = "inference-route-test";
const WORKSPACE = "00000000-0000-4000-8000-000000000011";
const ACCOUNT = "00000000-0000-4000-8000-000000000012";
const validDecision = {
  input: { text: "hello" },
  questions: { matches: { type: "predicate", instructions: "Does it match?" } },
};
function app(service: DecisionCallService | null) {
  return createApp({
    settings: testSettings({
      productAccessMode: "managed",
      delegationSecret: SECRET,
      voiceInputProviderOrder: "",
    }),
    db: {} as never,
    bus: {} as never,
    workflowClient: {} as never,
    managedAuth: null,
    transcription: null,
    modelCalls: null,
    decisions: service,
  });
}
async function bearer(permissions: Permission[] = ["sessions:create"], workspaceId = WORKSPACE) {
  return `Bearer ${await signDelegatedAccessToken(SECRET, { accountId: ACCOUNT, workspaceId, subjectId: "caller", permissions, principalKind: "service", exp: Math.floor(Date.now() / 1000) + 600 })}`;
}
function harness() {
  const calls: unknown[] = [];
  const service: DecisionCallService = {
    decide: async (input) => {
      calls.push(input);
      return {
        id: input.requestId,
        object: "decision",
        model: "configured",
        answers: { matches: { type: "refusal", reason: "Unknown" } },
        usage: {
          model: "configured",
          provider: "test",
          requests: 1,
          inputTokens: 2,
          outputTokens: null,
          costUsd: null,
          costSource: "unknown",
        },
      };
    },
    flushUsage: async () => {},
  };
  return { application: app(service), calls };
}

describe("stateless inference HTTP authority and validation", () => {
  const endpoint = "decisions";
  const body = { ...validDecision, tenantLabel: "customer" };
  const path = `/v1/workspaces/${WORKSPACE}/${endpoint}`;
  test(`${endpoint} requires the same authenticated sessions:create authority`, async () => {
    const h = harness();
    for (const [authorization, status] of [
      [undefined, 401],
      [await bearer(["sessions:read"]), 403],
    ] as const) {
      const result = await h.application.request(path, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(authorization ? { authorization } : {}),
        },
        body: JSON.stringify(body),
      });
      expect(result.status).toBe(status);
    }
    expect(h.calls).toHaveLength(0);
  });
  test(`${endpoint} forwards exact caller and cancellation, generates distinct settlement identities`, async () => {
    const h = harness();
    const signal = new AbortController().signal;
    for (let n = 0; n < 2; n++) {
      const result = await h.application.request(path, {
        method: "POST",
        headers: { authorization: await bearer(), "content-type": "application/json" },
        body: JSON.stringify(body),
        signal,
      });
      expect(result.status).toBe(200);
      const response = await result.json();
      expect(response).toMatchObject({ answers: { matches: { type: "refusal" } } });
    }
    expect(h.calls[0]).toMatchObject({
      workspaceId: WORKSPACE,
      accountId: ACCOUNT,
      subjectId: "caller",
      grant: { principalKind: "service" },
      request: body,
    });
    const first = h.calls[0] as { requestId: string; signal: AbortSignal };
    expect(first.requestId).not.toBe((h.calls[1] as typeof first).requestId);
    expect(first.signal.aborted).toBe(false);
  });
  test(`${endpoint} cannot choose a model, credential, stream, dimensions or settlement key`, async () => {
    const h = harness();
    for (const extra of [
      { model: "other" },
      { apiKey: "other" },
      { stream: true },
      { requestId: "replay" },
      { dimensions: 1 },
    ]) {
      const result = await h.application.request(path, {
        method: "POST",
        headers: { authorization: await bearer(), "content-type": "application/json" },
        body: JSON.stringify({ ...body, ...extra }),
      });
      expect(result.status).toBe(400);
    }
    expect(h.calls).toHaveLength(0);
  });
  test(`${endpoint} handles missing service and malformed JSON`, async () => {
    const headers = { authorization: await bearer(), "content-type": "application/json" };
    expect(
      (await app(null).request(path, { method: "POST", headers, body: JSON.stringify(body) }))
        .status,
    ).toBe(503);
    expect(
      (await harness().application.request(path, { method: "POST", headers, body: "{" })).status,
    ).toBe(400);
  });
  test("invalid question types, empty questions/criteria, missing input and invalid tenant labels are rejected", async () => {
    const h = harness();
    for (const invalidBody of [
      { questions: validDecision.questions },
      { ...validDecision, tenantLabel: "" },
      { ...validDecision, tenantLabel: "x".repeat(257) },
      { input: "x", questions: {} },
      { input: "x", questions: { q: { type: "choice", instructions: "pick", criteria: {} } } },
      { input: "x", questions: { q: { type: "score", instructions: "score", criteria: [] } } },
      { input: "x", questions: { q: { type: "text", instructions: "write" } } },
    ]) {
      expect(
        (
          await h.application.request(`/v1/workspaces/${WORKSPACE}/decisions`, {
            method: "POST",
            headers: { authorization: await bearer(), "content-type": "application/json" },
            body: JSON.stringify(invalidBody),
          })
        ).status,
      ).toBe(400);
    }
    expect(h.calls).toHaveLength(0);
  });
  test("images up to the total cap fit the route's request body and reach the service; larger ones are refused with their field", async () => {
    const jpeg = (bytes: number) => {
      const data = Buffer.alloc(bytes);
      data.set([0xff, 0xd8, 0xff, 0xe0]);
      return { type: "image", format: "jpeg", dataBase64: data.toString("base64") };
    };
    const post = async (payload: unknown) =>
      await h.application.request(path, {
        method: "POST",
        headers: { authorization: await bearer(), "content-type": "application/json" },
        body: JSON.stringify(payload),
      });
    const h = harness();
    const count = DECISION_ASSETS_MAX_TOTAL_BYTES / DECISION_ASSET_MAX_BYTES;
    const assets = Object.fromEntries(
      Array.from({ length: count }, (_, i) => [`photo${i}`, jpeg(DECISION_ASSET_MAX_BYTES)]),
    );
    const full = { ...validDecision, input: Object.keys(assets).join(", "), assets };
    expect((await post(full)).status).toBe(200);
    expect(h.calls).toHaveLength(1);
    expect((h.calls[0] as { request: { assets: object } }).request.assets).toEqual(assets);

    const tooLarge = await post({
      ...validDecision,
      input: "photo0",
      assets: { photo0: jpeg(DECISION_ASSET_MAX_BYTES + 1) },
    });
    expect(tooLarge.status).toBe(400);
    expect(await tooLarge.json()).toMatchObject({
      error: { type: "invalid_request_error", param: "assets.photo0.dataBase64" },
    });
    expect(
      (
        await post({
          ...full,
          input: `${full.input}, extra`,
          assets: { ...assets, extra: jpeg(64) },
        })
      ).status,
    ).toBe(400);
    expect(h.calls).toHaveLength(1);
  });
});
