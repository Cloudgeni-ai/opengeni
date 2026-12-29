import { describe, expect, test } from "bun:test";
import {
  ModelPolicyRefusedError,
  SessionTargetMachineOfflineError,
  signDelegatedAccessToken,
} from "@opengeni/contracts";
import { UnsupportedLatencyModeError } from "@opengeni/config";
import { modelUnavailableHttpException } from "@opengeni/core";
import type { ApiRouteDeps } from "@opengeni/core";
import { SessionTenancyManagedHumanRequiredError } from "@opengeni/core";
import {
  SessionTenancyNotActivatedError,
  SessionCreateConnectionSelectionUnavailableError,
} from "@opengeni/db";
import { MemoryEventBus } from "@opengeni/testing/fakes";
import { testSettings } from "@opengeni/testing/settings";
import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { registerSessionRoutes } from "../src/routes/sessions";
import { sessionCreateErrorResponse } from "../src/routes/sessions/http-responses";

const delegationSecret = "session-create-errors-test-secret";
const workspaceId = "00000000-0000-4000-8000-000000000082";
const accountId = "00000000-0000-4000-8000-000000000083";

async function bearer() {
  return `Bearer ${await signDelegatedAccessToken(delegationSecret, {
    accountId,
    workspaceId,
    subjectId: "session-create-error-tester",
    permissions: ["sessions:create", "sessions:read"],
    principalKind: "human_session",
    exp: Math.floor(Date.now() / 1000) + 3_600,
  })}`;
}

function routeDeps(): ApiRouteDeps {
  return {
    settings: testSettings({ productAccessMode: "managed", delegationSecret }),
    // Schema rejection happens before createSessionForRequest touches storage.
    // Deliberately fail loud if that ordering regresses.
    db: new Proxy(
      {},
      {
        get() {
          throw new Error("malformed create request touched the database");
        },
      },
    ),
    bus: new MemoryEventBus(),
    workflowClient: {},
    objectStorage: null,
    githubStateSecret: "test",
    documentIndexer: { indexDocument: async () => {} },
    getDocumentServices: () => ({}),
  } as unknown as ApiRouteDeps;
}

describe("session create error envelope", () => {
  test("unsupported latency is an actionable non-500 create rejection", async () => {
    const app = new Hono();
    app.post("/rejected", (c) =>
      sessionCreateErrorResponse(
        c,
        new UnsupportedLatencyModeError("scripted-model", "fast", ["standard"]),
      ),
    );
    const response = await app.request("http://x/rejected", { method: "POST" });
    expect(response.status).toBe(422);
    expect(await response.json()).toMatchObject({
      code: "SESSION_CREATE_REJECTED",
      message: "latency mode fast is not runnable for model scripted-model (allowed: standard)",
      details: { code: "UNSUPPORTED_LATENCY_MODE", allowedLatencyModes: ["standard"] },
    });
  });
  test("an unavailable model keeps its typed code, so the composer can name it", async () => {
    const app = new Hono();
    app.post("/rejected", (c) =>
      sessionCreateErrorResponse(c, modelUnavailableHttpException("codex/gpt-6-sol")),
    );
    const response = await app.request("http://x/rejected", { method: "POST" });
    expect(response.status).toBe(422);
    expect(await response.json()).toEqual({
      code: "SESSION_CREATE_REJECTED",
      message: "model is not available: codex/gpt-6-sol",
      details: { code: "model_unavailable", modelId: "codex/gpt-6-sol" },
    });
  });
  test("an offline machine is named without its id, so the composer can say which to reconnect", async () => {
    const sandboxId = "00000000-0000-4000-8000-000000000084";
    const cause = new SessionTargetMachineOfflineError(sandboxId, "build-box");
    const app = new Hono();
    app.post("/rejected", (c) =>
      sessionCreateErrorResponse(c, new HTTPException(422, { message: cause.message, cause })),
    );
    const response = await app.request("http://x/rejected", { method: "POST" });
    expect(response.status).toBe(422);
    const body = (await response.json()) as { message: string };
    expect(body).toEqual({
      code: "SESSION_CREATE_REJECTED",
      message: "build-box is offline. Reconnect it or choose another machine.",
      details: { code: "machine_offline", sandboxId, machineName: "build-box" },
    });
    // Older clients show the message as is: it never carries the raw id.
    expect(body.message).not.toContain(sandboxId);
  });
  test("a model policy refusal says which rule, so the composer can word it", async () => {
    const message = `model "codex/gpt-6-sol" uses credits, which are turned off in this workspace`;
    const app = new Hono();
    app.post("/rejected", (c) =>
      sessionCreateErrorResponse(
        c,
        new HTTPException(422, {
          message,
          cause: new ModelPolicyRefusedError("codex/gpt-6-sol", "credits", message),
        }),
      ),
    );
    const response = await app.request("http://x/rejected", { method: "POST" });
    expect(response.status).toBe(422);
    expect(await response.json()).toEqual({
      code: "SESSION_CREATE_REJECTED",
      message,
      details: { code: "model_policy", modelId: "codex/gpt-6-sol", reason: "credits" },
    });
  });
  test("connection selection refusal is actionable without returning its private driver cause", async () => {
    const app = new Hono();
    const failure = new SessionCreateConnectionSelectionUnavailableError(
      new Error("private-query-and-credential"),
    );
    app.get("/rejected", (c) => sessionCreateErrorResponse(c, failure));
    const response = await app.request("http://x/rejected");
    expect(response.status).toBe(409);
    const raw = await response.text();
    expect(JSON.parse(raw)).toEqual({
      code: "SESSION_CREATE_CONNECTION_SELECTION_UNAVAILABLE",
      message: failure.message,
      retryable: false,
    });
    expect(raw).not.toContain("private-");
  });
  test("returns value-free actionable 422 JSON for malformed create schema", async () => {
    const app = new Hono();
    registerSessionRoutes(app, routeDeps());
    const privateValue = "do-not-reflect-this-private-draft";
    const response = await app.request(`http://x/v1/workspaces/${workspaceId}/sessions`, {
      method: "POST",
      headers: {
        authorization: await bearer(),
        "content-type": "application/json",
      },
      body: JSON.stringify({ initialMessage: { privateValue } }),
    });

    expect(response.status).toBe(422);
    expect(response.headers.get("content-type")).toContain("application/json");
    const raw = await response.text();
    expect(raw).not.toContain(privateValue);
    expect(JSON.parse(raw)).toEqual({
      code: "INVALID_SESSION_CREATE_REQUEST",
      message: "Invalid session create request: initialMessage failed schema validation",
    });
  });

  test("returns the same stable 422 JSON contract for malformed JSON", async () => {
    const app = new Hono();
    registerSessionRoutes(app, routeDeps());
    const response = await app.request(`http://x/v1/workspaces/${workspaceId}/sessions`, {
      method: "POST",
      headers: {
        authorization: await bearer(),
        "content-type": "application/json",
      },
      body: '{"initialMessage":',
    });

    expect(response.status).toBe(422);
    expect(response.headers.get("content-type")).toContain("application/json");
    expect(await response.json()).toEqual({
      code: "INVALID_SESSION_CREATE_REQUEST",
      message: "Invalid session create request: request body must contain valid JSON",
    });
  });

  test("encodes a safe domain rejection and preserves non-422 HTTP behavior", async () => {
    const app = new Hono();
    app.get("/rejected", (c) =>
      sessionCreateErrorResponse(
        c,
        new HTTPException(422, {
          message:
            "workingDir requires targetSandboxId (it is the targeted machine's working directory)",
        }),
      ),
    );
    app.get("/forbidden", (c) =>
      sessionCreateErrorResponse(c, new HTTPException(403, { message: "still forbidden" })),
    );

    const rejected = await app.request("http://x/rejected");
    expect(rejected.status).toBe(422);
    expect(rejected.headers.get("content-type")).toContain("application/json");
    expect(await rejected.json()).toEqual({
      code: "SESSION_CREATE_REJECTED",
      message:
        "workingDir requires targetSandboxId (it is the targeted machine's working directory)",
    });

    const forbidden = await app.request("http://x/forbidden");
    expect(forbidden.status).toBe(403);
    expect(await forbidden.text()).toBe("still forbidden");
  });

  test("returns actionable private-create authority and activation errors", async () => {
    const app = new Hono();
    app.get("/managed-required", (c) =>
      sessionCreateErrorResponse(c, new SessionTenancyManagedHumanRequiredError()),
    );
    app.get("/not-activated", (c) =>
      sessionCreateErrorResponse(c, new SessionTenancyNotActivatedError()),
    );

    const managedRequired = await app.request("http://x/managed-required");
    expect(managedRequired.status).toBe(403);
    expect(await managedRequired.json()).toEqual({
      code: "SESSION_CREATE_FORBIDDEN",
      message: "Only managed-account users can create an Only-me session.",
    });
    const notActivated = await app.request("http://x/not-activated");
    expect(notActivated.status).toBe(409);
    expect(await notActivated.json()).toEqual({
      code: "SESSION_TENANCY_NOT_ACTIVATED",
      message: "Private sessions are not enabled for this organization.",
    });
  });
});
