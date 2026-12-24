import { describe, expect, test } from "bun:test";
import sdkPackage from "../package.json";
import { OpenGeniClient, type OpenGeniClientOptions } from "../src/client";
import { OpenGeniClient as PublicClient } from "../src/index";
import { OpenGeniDocumentAuthorityClient } from "../src/document-authority-client";
import type { BrowserObservation, BrowserTargetListResponse } from "../src/interaction";
import {
  OpenGeniApiContractMismatchError,
  OpenGeniApiError,
  OpenGeniSessionListCursorError,
} from "../src/errors";
import {
  OPENGENI_API_CONTRACT_HEADER,
  OPENGENI_API_CONTRACT_REVISION,
  type RemoveEnrollmentResponse,
  type Session,
  type SessionLineageResponse,
  OPENGENI_CORRELATION_HEADER,
  type ComposerDraft,
  type SaveComposerDraftRequest,
  type VideoGenerationModelCapability,
  type WorkspaceVideoGenerationSettings,
} from "../src/types";
import { collect, makeEvent, SESSION_ID, sseBlock, WORKSPACE_ID } from "./helpers";

type RecordedRequest = {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: string | null;
};

function recordingFetch(responder: (request: RecordedRequest) => Response): {
  fetch: typeof fetch;
  requests: RecordedRequest[];
} {
  const requests: RecordedRequest[] = [];
  const impl = (async (input: string | URL | Request, init?: RequestInit) => {
    const request = new Request(input instanceof Request ? input : String(input), init);
    const recorded: RecordedRequest = {
      url: request.url,
      method: request.method,
      headers: Object.fromEntries(request.headers.entries()),
      body: init?.body !== undefined && init?.body !== null ? String(init.body) : null,
    };
    requests.push(recorded);
    return responder(recorded);
  }) as typeof fetch;
  return { fetch: impl, requests };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

test("HTTP and SSE requests identify the installed SDK without enabling strict contract mode", async () => {
  const { fetch, requests } = recordingFetch(() => jsonResponse({ id: WORKSPACE_ID }));
  const client = new OpenGeniClient({
    baseUrl: "https://api.example.test",
    apiKey: "fixture",
    fetch,
  });
  await client.getWorkspace(WORKSPACE_ID);
  const stream = await client.openEventStream(WORKSPACE_ID, SESSION_ID);
  await stream.cancel();
  expect(requests).toHaveLength(2);
  expect(
    requests.every((request) => request.headers["x-opengeni-sdk-version"] === sdkPackage.version),
  ).toBe(true);
});

test("sets session model defaults with a keyed PUT and exposes the comparison conflict", async () => {
  const expected = { model: "old-model", latencyMode: "standard" } as const;
  const request = {
    model: "new-model",
    reasoningEffort: "high",
    latencyMode: "fast",
    expected,
    idempotencyKey: "11111111-1111-4111-8111-111111111111",
  } as const;
  const response = {
    sessionId: SESSION_ID,
    model: request.model,
    reasoningEffort: request.reasoningEffort,
    latencyMode: request.latencyMode,
    effectiveFrom: "future_turns" as const,
    releasedCapacityWaitTurnId: null,
  };
  const current = { model: "other-model", reasoningEffort: "low", latencyMode: "standard" };
  const { fetch, requests } = recordingFetch((sent) =>
    JSON.parse(sent.body!).expected.model === expected.model
      ? jsonResponse(response)
      : jsonResponse(
          {
            error: {
              code: "conflict",
              message: "Settings changed",
              retryable: false,
              details: {
                reason: "model_settings_mismatch",
                current: { ...current, privateField: "ignored" },
              },
            },
          },
          409,
        ),
  );
  const client = new PublicClient({
    baseUrl: "https://api.example.test",
    apiKey: "fixture",
    fetch,
  });
  expect(await client.setSessionModelSettings(WORKSPACE_ID, SESSION_ID, request)).toEqual(response);
  expect(requests[0]).toMatchObject({
    method: "PUT",
    url: `https://api.example.test/v1/workspaces/${WORKSPACE_ID}/sessions/${SESSION_ID}/model-settings`,
    body: JSON.stringify(request),
  });
  const error = await client
    .setSessionModelSettings(WORKSPACE_ID, SESSION_ID, {
      ...request,
      expected: { model: "stale-model" },
    })
    .catch((failure: unknown) => failure);
  expect(error).toBeInstanceOf(OpenGeniApiError);
  expect(error).toMatchObject({ status: 409, retryable: false });
  expect((error as OpenGeniApiError).details).toEqual({
    reason: "model_settings_mismatch",
    current,
  });
});

function makeClient(
  responder: (request: RecordedRequest) => Response,
  options: Pick<OpenGeniClientOptions, "apiContract"> = {},
): {
  client: OpenGeniClient;
  requests: RecordedRequest[];
} {
  const { fetch, requests } = recordingFetch(responder);
  const client = new OpenGeniClient({
    baseUrl: "https://api.example.test/",
    apiKey: "og_test_key",
    fetch,
    ...options,
  });
  return { client, requests };
}

test("metadata-only tab opening opts into inventory while default opening still returns observation", async () => {
  const browserSessionId = "11111111-1111-4111-8111-111111111111";
  const target: BrowserObservation["target"] = {
    id: "synthetic-target",
    browserSessionId,
    controllerGeneration: "controller-1",
    targetGeneration: "target-1-generation",
    documentGeneration: "document-1",
    kind: "page",
    title: "Synthetic page",
    url: "https://new.example.test/",
    selected: true,
    attached: true,
    createdAt: "2026-01-01T00:00:00.000Z",
  };
  const inventory: BrowserTargetListResponse = {
    browserSessionId,
    controllerGeneration: "controller-1",
    targets: [target],
  };
  const observation: BrowserObservation = {
    protocolVersion: 1,
    observationId: "synthetic-observation",
    browserSessionId,
    target,
    frameId: "frame-1",
    semantic: { kind: "snapshot", roots: [], nodeCount: 0 },
    screenshot: null,
    focusedRef: null,
    changedRegions: [],
    diagnostics: {
      consoleErrorCount: 0,
      failedRequestCount: 0,
      downloadCount: 0,
      pageErrorCount: 0,
    },
    dialog: null,
    observedAt: "2026-01-01T00:00:00.000Z",
  };
  const { client, requests } = makeClient((request) =>
    jsonResponse(request.url.endsWith("/open-with-inventory") ? inventory : observation, 201),
  );
  expect(
    await client.openBrowserTargetWithInventory(WORKSPACE_ID, browserSessionId, {
      url: "https://new.example.test/",
    }),
  ).toEqual(inventory);
  expect(
    await client.openBrowserTarget(WORKSPACE_ID, browserSessionId, {
      url: "https://new.example.test/",
    }),
  ).toEqual(observation);
  expect(requests.map((request) => new URL(request.url).pathname)).toEqual([
    `/v1/workspaces/${WORKSPACE_ID}/browser-sessions/${browserSessionId}/targets/open-with-inventory`,
    `/v1/workspaces/${WORKSPACE_ID}/browser-sessions/${browserSessionId}/targets`,
  ]);
  expect(
    requests.every(
      (request) =>
        request.method === "POST" &&
        request.body === JSON.stringify({ url: "https://new.example.test/" }),
    ),
  ).toBe(true);
});

test("account settings opt into inactive inventory without changing the execution picker default", async () => {
  const { client, requests } = makeClient(() => jsonResponse({ connections: [] }));
  await client.listOwnConnectionAccounts(WORKSPACE_ID);
  await client.listOwnConnectionAccounts(WORKSPACE_ID, { includeInactive: true });
  expect(new URL(requests[0]!.url).search).toBe("");
  expect(new URL(requests[1]!.url).searchParams.get("includeInactive")).toBe("true");
});

const STRICT = { apiContract: "strict" } as const;

describe("OpenGeniClient", () => {
  test.each([undefined, false, true])(
    "defaults legacy Computer RFB grants to view only (%p)",
    async (inputAllowed) => {
      const { client } = makeClient(() =>
        jsonResponse({
          computerSessionId: SESSION_ID,
          controllerGeneration: "controller-1",
          targetId: "screen-1",
          expiresAt: "2026-08-10T12:00:00.000Z",
          stream: {
            kind: "direct_rfb",
            url: "wss://computer.example.test/rfb",
            protocols: ["binary", "opengeni.computer.rfb.v1", "opengeni.auth.fixture"],
            ...(inputAllowed === undefined ? {} : { inputAllowed }),
          },
        }),
      );
      const attachment = await client.attachComputerSession(WORKSPACE_ID, SESSION_ID, {
        targetId: "screen-1",
      });
      expect(attachment.stream.kind).toBe("direct_rfb");
      if (attachment.stream.kind === "direct_rfb")
        expect(attachment.stream.inputAllowed).toBe(inputAllowed === true);
    },
  );

  test("Claude sign-in uses scoped JSON browser mutations without passing tokens or requesting inference", async () => {
    const { client, requests } = makeClient(() =>
      jsonResponse({ connected: true, credentialVersion: 1 }),
    );
    const input = {
      attemptId: "22222222-2222-4222-8222-222222222222",
      code: "one-use-code#state",
    };
    await client.startWorkspaceClaudeSubscriptionOAuth(WORKSPACE_ID);
    await client.completeWorkspaceClaudeSubscriptionOAuth(WORKSPACE_ID, input);
    await client.startOrganizationClaudeSubscriptionOAuth("organization");
    await client.completeOrganizationClaudeSubscriptionOAuth("organization", input);
    expect(
      requests.map((r) => [
        new URL(r.url).pathname,
        r.method,
        r.headers["content-type"],
        JSON.parse(r.body!),
      ]),
    ).toEqual([
      [
        `/v1/workspaces/${WORKSPACE_ID}/model-providers/claude_subscription/oauth/start`,
        "POST",
        "application/json",
        {},
      ],
      [
        `/v1/workspaces/${WORKSPACE_ID}/model-providers/claude_subscription/oauth/complete`,
        "POST",
        "application/json",
        input,
      ],
      [
        "/v1/organizations/organization/model-providers/claude_subscription/oauth/start",
        "POST",
        "application/json",
        {},
      ],
      [
        "/v1/organizations/organization/model-providers/claude_subscription/oauth/complete",
        "POST",
        "application/json",
        input,
      ],
    ]);
  });
  test("Claude quota reads and refreshes preserve workspace/organization scope and never request inference", async () => {
    const { client, requests } = makeClient(() =>
      jsonResponse({
        connected: false,
        credentialVersion: null,
        windows: [],
        observedAt: null,
        source: null,
        refreshStatus: "not_checked",
        refreshCheckedAt: null,
      }),
    );
    await client.getWorkspaceClaudeSubscriptionUsage(WORKSPACE_ID);
    await client.refreshWorkspaceClaudeSubscriptionUsage(WORKSPACE_ID);
    await client.getOrganizationClaudeSubscriptionUsage("organization");
    await client.refreshOrganizationClaudeSubscriptionUsage("organization");
    expect(requests.map((request) => [request.method, new URL(request.url).pathname])).toEqual([
      ["GET", `/v1/workspaces/${WORKSPACE_ID}/model-providers/claude_subscription/usage`],
      ["POST", `/v1/workspaces/${WORKSPACE_ID}/model-providers/claude_subscription/usage/refresh`],
      ["GET", "/v1/organizations/organization/model-providers/claude_subscription/usage"],
      ["POST", "/v1/organizations/organization/model-providers/claude_subscription/usage/refresh"],
    ]);
    for (const request of requests) {
      if (request.method === "POST") {
        // Browser mutation routes require JSON even when no input fields are needed.
        expect(request.headers["content-type"]).toBe("application/json");
        expect(JSON.parse(request.body!)).toEqual({});
      } else {
        expect(request.body).toBeNull();
      }
    }
  });
  test("checkpoint recovery preview is read-only and explicit consent sends one exact request, never a Retry", async () => {
    const projection = {
      version: 1 as const,
      status: "eligible" as const,
      reason: null,
      checkpoint: null,
      operationId: null,
    };
    const request = {
      operationId: crypto.randomUUID(),
      acceptHistoricalCheckpoint: true as const,
      selection: {
        version: 1 as const,
        sessionId: SESSION_ID,
        sandboxGroupId: crypto.randomUUID(),
        leaseId: crypto.randomUUID(),
        routeEpoch: 1,
        authorityEpoch: 2,
        leaseEpoch: 3,
        workspaceGeneration: 44,
        archiveGeneration: 10,
        artifactId: crypto.randomUUID(),
        revision: "wa2:exact",
        capturedAt: "2026-09-16T06:24:07.000Z",
      },
    };
    const { client, requests } = makeClient((r) =>
      jsonResponse(
        r.method === "GET"
          ? projection
          : {
              outcome: "accepted",
              operationId: request.operationId,
              recovery: { ...projection, status: "consent_accepted" },
            },
      ),
    );
    expect(await client.getSandboxRecovery(WORKSPACE_ID, SESSION_ID)).toEqual(projection);
    expect((await client.recoverSandbox(WORKSPACE_ID, SESSION_ID, request)).recovery.status).toBe(
      "consent_accepted",
    );
    expect(requests.map((r) => r.method)).toEqual(["GET", "POST"]);
    expect(requests.every((r) => r.url.endsWith(`/sessions/${SESSION_ID}/sandbox-recovery`))).toBe(
      true,
    );
    expect(JSON.parse(requests[1]!.body!)).toEqual(request);
  });

  test("listSessionCodexAccounts uses the session-authorized projection without a caller-selected source", async () => {
    const response = {
      accounts: [],
      currentAccount: null,
      currentSelection: null,
      pinnedAccountId: null,
      lastAccountId: null,
      activeAccountId: null,
      settings: {
        rotationEnabled: false,
        rotationStrategy: "sharded" as const,
        activeCredentialId: null,
      },
    };
    const { client, requests } = makeClient(() => jsonResponse(response));
    expect(await client.listSessionCodexAccounts(WORKSPACE_ID, SESSION_ID)).toEqual(response);
    expect(requests[0]!.method).toBe("GET");
    expect(requests[0]!.url).toBe(
      `https://api.example.test/v1/workspaces/${WORKSPACE_ID}/sessions/${SESSION_ID}/codex-accounts`,
    );
  });
  test("retrySession preserves the exact failure and selected policy without a message", async () => {
    const request = {
      clientEventId: crypto.randomUUID(),
      failureEventId: crypto.randomUUID(),
      model: "selected-model",
      reasoningEffort: "high" as const,
      latencyMode: "fast" as const,
    };
    const response = {
      outcome: "accepted" as const,
      turnId: crypto.randomUUID(),
      failureEventId: request.failureEventId,
    };
    const { client, requests } = makeClient(() => jsonResponse(response));
    expect(await client.retrySession(WORKSPACE_ID, SESSION_ID, request)).toEqual(response);
    expect(requests).toHaveLength(1);
    expect(requests[0]!.method).toBe("POST");
    expect(requests[0]!.url).toBe(
      `https://api.example.test/v1/workspaces/${WORKSPACE_ID}/sessions/${SESSION_ID}/retry`,
    );
    expect(JSON.parse(requests[0]!.body!)).toEqual(request);
    expect(requests[0]!.body).not.toContain('"text"');
  });
  test("session pages require affirmative sort and archive acknowledgments", async () => {
    for (const response of [
      [],
      { pinned: [], sessions: [], nextCursor: null },
      { pinned: [], sessions: [], nextCursor: null, sortBy: "updatedAt", archiveStatus: "active" },
    ]) {
      const { client } = makeClient(() => jsonResponse(response));
      await expect(client.listSessionPage(WORKSPACE_ID, { sortBy: "name" })).rejects.toThrow(
        "does not support",
      );
      await expect(client.listSessionPage(WORKSPACE_ID, { archiveStatus: "all" })).rejects.toThrow(
        "does not support",
      );
    }
    const { client, requests } = makeClient(() =>
      jsonResponse({
        pinned: [],
        sessions: [],
        nextCursor: null,
        sortBy: "name",
        archiveStatus: "all",
      }),
    );
    expect(
      await client.listSessionPage(WORKSPACE_ID, { sortBy: "name", archiveStatus: "all" }),
    ).toMatchObject({
      sortBy: "name",
      archiveStatus: "all",
    });
    expect(requests[0]!.url).toContain("sortBy=name&archiveStatus=all");
  });

  test("uses organization-scoped shared-workspace control-plane routes", async () => {
    const organizationId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const membershipId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    const { client, requests } = makeClient(() => jsonResponse({}));

    await client.createOrganizationWorkspace(organizationId, {
      name: "Product systems",
      operationId: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
    });
    await client.updateOrganizationWorkspace(organizationId, WORKSPACE_ID, {
      name: "Product systems",
      expectedUpdatedAt: "2026-08-25T12:00:00.000Z",
      operationId: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
    });
    await client.updateOrganizationWorkspaceSettings(organizationId, WORKSPACE_ID, {
      memoryEnabled: true,
    });
    await client.deleteOrganizationWorkspace(organizationId, WORKSPACE_ID);
    await client.putOrganizationWorkspaceMember(organizationId, WORKSPACE_ID, membershipId, {
      role: "member",
      expectedUpdatedAt: null,
      operationId: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee",
    });
    await client.putOrganizationWorkspaceMember(organizationId, WORKSPACE_ID, membershipId, {
      role: "custom",
      permissions: ["workspace:read"],
      expectedUpdatedAt: "2026-08-25T12:00:00.000Z",
      operationId: "ffffffff-ffff-4fff-8fff-ffffffffffff",
    });
    await client.revokeOrganizationWorkspaceMember(organizationId, WORKSPACE_ID, membershipId, {
      expectedUpdatedAt: "2026-08-25T12:00:00.000Z",
      operationId: "99999999-9999-4999-8999-999999999999",
    });

    expect(requests.map((request) => `${request.method} ${new URL(request.url).pathname}`)).toEqual(
      [
        `POST /v1/organizations/${organizationId}/workspaces`,
        `PATCH /v1/organizations/${organizationId}/workspaces/${WORKSPACE_ID}`,
        `PATCH /v1/organizations/${organizationId}/workspaces/${WORKSPACE_ID}/settings`,
        `DELETE /v1/organizations/${organizationId}/workspaces/${WORKSPACE_ID}`,
        `PUT /v1/organizations/${organizationId}/workspaces/${WORKSPACE_ID}/members/${membershipId}`,
        `PUT /v1/organizations/${organizationId}/workspaces/${WORKSPACE_ID}/members/${membershipId}`,
        `POST /v1/organizations/${organizationId}/workspaces/${WORKSPACE_ID}/members/${membershipId}/revoke`,
      ],
    );
    expect(JSON.parse(requests[0]!.body!)).toEqual({
      name: "Product systems",
      operationId: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
    });
    expect(JSON.parse(requests[4]!.body!)).toEqual({
      role: "member",
      expectedUpdatedAt: null,
      operationId: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee",
    });
  });

  test("manages bounded session/always personal grants without exposing once", async () => {
    const authorityId = "66666666-6666-4666-8666-666666666666";
    const grantId = "77777777-7777-4777-8777-777777777777";
    const { fetch, requests } = recordingFetch(() => jsonResponse({}));
    const client = new OpenGeniDocumentAuthorityClient({
      baseUrl: "https://api.example.test/",
      apiKey: "og_test_key",
      fetch,
    });
    await client.listUserResourceAuthorities(WORKSPACE_ID, {
      resourceKind: "document",
      cursor: authorityId,
      limit: 25,
    });
    await client.issueUserResourceGrant(WORKSPACE_ID, authorityId, {
      scope: "user",
      resourceKind: "document",
      mode: "session",
      context: "workspace_shared",
      sessionId: SESSION_ID,
      expectedAuthorityEpoch: 3,
      workspaceSharedAcknowledged: true,
    });
    await client.revokeUserResourceGrant(WORKSPACE_ID, grantId);
    expect(requests.map((request) => `${request.method} ${new URL(request.url).pathname}`)).toEqual(
      [
        `GET /v1/workspaces/${WORKSPACE_ID}/user-resource-authorities`,
        `POST /v1/workspaces/${WORKSPACE_ID}/user-resource-authorities/${authorityId}/grants`,
        `DELETE /v1/workspaces/${WORKSPACE_ID}/user-resource-authorities/grants/${grantId}`,
      ],
    );
    const listUrl = new URL(requests[0]!.url);
    expect(Object.fromEntries(listUrl.searchParams)).toEqual({
      scope: "user",
      resourceKind: "document",
      cursor: authorityId,
      limit: "25",
    });
    expect(JSON.parse(requests[1]!.body!)).toEqual({
      scope: "user",
      resourceKind: "document",
      mode: "session",
      context: "workspace_shared",
      sessionId: SESSION_ID,
      expectedAuthorityEpoch: 3,
      workspaceSharedAcknowledged: true,
    });
    expect(new URL(requests[2]!.url).searchParams.get("scope")).toBe("user");
  });

  test("sends explicit visibility and fork idempotency contracts without inventing defaults", async () => {
    const visibilityResponse = {
      operationId: "11111111-1111-4111-8111-111111111111",
      eventId: "22222222-2222-4222-8222-222222222222",
      eventSequence: 7,
      visibility: "private" as const,
      authorityEpoch: 2,
      changed: true,
      replay: false,
      revokedGrantCount: 1,
    };
    const forkResponse = {
      operationId: "33333333-3333-4333-8333-333333333333",
      eventId: "44444444-4444-4444-8444-444444444444",
      eventSequence: 1,
      sessionId: "55555555-5555-4555-8555-555555555555",
      workspaceId: WORKSPACE_ID,
      visibility: "private" as const,
      authorityEpoch: 1 as const,
      copiedHistoryItemCount: 4,
      replay: false,
    };
    const { client, requests } = makeClient((request) =>
      jsonResponse(request.method === "PUT" ? visibilityResponse : forkResponse),
    );

    expect(
      await client.updateSessionVisibility(WORKSPACE_ID, SESSION_ID, {
        visibility: "private",
        expectedAuthorityEpoch: 1,
        idempotencyKey: "sdk-visibility-1",
      }),
    ).toEqual(visibilityResponse);
    expect(
      await client.forkSession(WORKSPACE_ID, SESSION_ID, {
        idempotencyKey: "sdk-session-copy-1",
        visibility: "workspace",
        workspaceSharedAcknowledged: true,
      }),
    ).toEqual(forkResponse);
    expect(requests).toEqual([
      expect.objectContaining({
        method: "PUT",
        url: `https://api.example.test/v1/workspaces/${WORKSPACE_ID}/sessions/${SESSION_ID}/visibility`,
        body: JSON.stringify({
          visibility: "private",
          expectedAuthorityEpoch: 1,
          idempotencyKey: "sdk-visibility-1",
        }),
      }),
      expect.objectContaining({
        method: "POST",
        url: `https://api.example.test/v1/workspaces/${WORKSPACE_ID}/sessions/${SESSION_ID}/forks`,
        body: JSON.stringify({
          idempotencyKey: "sdk-session-copy-1",
          visibility: "workspace",
          workspaceSharedAcknowledged: true,
        }),
      }),
    ]);
  });

  test("identity-scoped workspace reads forward AbortSignal cancellation", async () => {
    let receivedSignal: AbortSignal | undefined;
    const client = new OpenGeniClient({
      baseUrl: "https://api.example.test",
      fetch: async (_input, init) => {
        receivedSignal = init?.signal ?? undefined;
        return await new Promise<Response>((_resolve, reject) => {
          receivedSignal?.addEventListener(
            "abort",
            () => reject(receivedSignal?.reason ?? new DOMException("Aborted", "AbortError")),
            { once: true },
          );
        });
      },
    });
    const abort = new AbortController();
    const request = client.getWorkspaceCapture(WORKSPACE_ID, SESSION_ID, {
      signal: abort.signal,
    });
    abort.abort();

    expect(receivedSignal).toBe(abort.signal);
    await expect(request).rejects.toHaveProperty("name", "AbortError");
  });

  test("machine polling forwards AbortSignal cancellation", async () => {
    let receivedSignal: AbortSignal | undefined;
    const client = new OpenGeniClient({
      baseUrl: "https://api.example.test",
      fetch: async (_input, init) => {
        receivedSignal = init?.signal ?? undefined;
        return await new Promise<Response>((_resolve, reject) => {
          receivedSignal?.addEventListener(
            "abort",
            () => reject(receivedSignal?.reason ?? new DOMException("Aborted", "AbortError")),
            { once: true },
          );
        });
      },
    });
    const abort = new AbortController();
    const request = client.listMachines(WORKSPACE_ID, {
      sessionId: SESSION_ID,
      signal: abort.signal,
    });
    abort.abort();

    expect(receivedSignal).toBe(abort.signal);
    await expect(request).rejects.toHaveProperty("name", "AbortError");
  });

  test("an event list read forwards AbortSignal cancellation", async () => {
    let receivedSignal: AbortSignal | undefined;
    const client = new OpenGeniClient({
      baseUrl: "https://api.example.test",
      fetch: async (_input, init) => {
        receivedSignal = init?.signal ?? undefined;
        return await new Promise<Response>((_resolve, reject) => {
          receivedSignal?.addEventListener(
            "abort",
            () => reject(receivedSignal?.reason ?? new DOMException("Aborted", "AbortError")),
            { once: true },
          );
        });
      },
    });
    const abort = new AbortController();
    const request = client.listEvents(WORKSPACE_ID, SESSION_ID, {
      includeTypes: ["user.message"],
      signal: abort.signal,
    });
    abort.abort();

    expect(receivedSignal).toBe(abort.signal);
    await expect(request).rejects.toHaveProperty("name", "AbortError");
  });

  test("a viewer attach forwards AbortSignal cancellation", async () => {
    let receivedSignal: AbortSignal | undefined;
    let receivedBody: unknown;
    const client = new OpenGeniClient({
      baseUrl: "https://api.example.test",
      fetch: async (_input, init) => {
        receivedSignal = init?.signal ?? undefined;
        receivedBody = JSON.parse(String(init?.body));
        return await new Promise<Response>((_resolve, reject) => {
          receivedSignal?.addEventListener(
            "abort",
            () => reject(receivedSignal?.reason ?? new DOMException("Aborted", "AbortError")),
            { once: true },
          );
        });
      },
    });
    const abort = new AbortController();
    const request = client.attachViewer(
      WORKSPACE_ID,
      SESSION_ID,
      { desktop: true },
      { signal: abort.signal },
    );
    abort.abort();

    expect(receivedSignal).toBe(abort.signal);
    expect(receivedBody).toEqual({ desktop: true });
    await expect(request).rejects.toHaveProperty("name", "AbortError");
  });

  test("updateMachineOperationPolicy patches the exact revision-fenced contract", async () => {
    const enrollmentId = "11111111-1111-4111-8111-111111111111";
    const response = {
      memoryMaxBytes: 1_073_741_824,
      memoryHighBytes: null,
      cpuMaxMillicores: 1_500,
      revision: 3,
      updatedAt: "2026-08-14T10:00:00.000Z",
    };
    const { client, requests } = makeClient(() => jsonResponse(response));

    expect(
      await client.updateMachineOperationPolicy(WORKSPACE_ID, enrollmentId, {
        memoryMaxBytes: 1_073_741_824,
        memoryHighBytes: null,
        cpuMaxMillicores: 1_500,
        expectedRevision: 2,
      }),
    ).toEqual(response);
    expect(requests[0]).toMatchObject({
      method: "PATCH",
      url: `https://api.example.test/v1/workspaces/${WORKSPACE_ID}/machines/${enrollmentId}/operation-policy`,
      body: JSON.stringify({
        memoryMaxBytes: 1_073_741_824,
        memoryHighBytes: null,
        cpuMaxMillicores: 1_500,
        expectedRevision: 2,
      }),
    });
  });

  test("removeEnrollment posts the workspace-scoped idempotent removal contract", async () => {
    const enrollmentId = "11111111-1111-4111-8111-111111111111";
    const response: RemoveEnrollmentResponse = {
      revoked: true,
      outcome: "removed",
      enrollmentId,
      machineName: "Jrgens-MacBook-Pro-2.local",
      lastSeenAt: "2026-08-04T09:13:46.102Z",
      revokedAt: "2026-08-04T10:00:00.000Z",
      code: null,
      message: "Machine access was revoked. History was retained for audit.",
      action: "A fresh human-approved device-flow enrollment is required to reconnect.",
      dependentSessions: [],
    };
    const { client, requests } = makeClient(() => jsonResponse(response));
    const result = await client.removeEnrollment(WORKSPACE_ID, enrollmentId, {
      expectedUpdatedAt: "2026-08-04T09:00:00.000Z",
      idempotencyKey: "remove-sdk-contract-1",
    });

    expect(result).toEqual(response);
    expect(requests[0]).toMatchObject({
      method: "POST",
      url: `https://api.example.test/v1/workspaces/${WORKSPACE_ID}/enrollments/${enrollmentId}/revoke`,
    });
    expect(JSON.parse(requests[0]!.body!)).toEqual({
      expectedUpdatedAt: "2026-08-04T09:00:00.000Z",
      idempotencyKey: "remove-sdk-contract-1",
    });
  });

  test("createSession posts the request with bearer auth and strips the trailing base slash", async () => {
    const session = {
      id: SESSION_ID,
      workspaceId: WORKSPACE_ID,
      status: "queued",
      initialTurnId: "00000000-0000-4000-8000-000000000099",
    };
    const { client, requests } = makeClient(() => jsonResponse(session, 202));
    const created = await client.createSession(WORKSPACE_ID, {
      initialMessage: "hello",
      modelContext: "Host context for the initial turn.",
      sandboxBackend: "none",
      expectedNewSessionDraftRevision: 4,
    });
    expect(created).toEqual(session as never);
    expect(requests).toHaveLength(1);
    const request = requests[0]!;
    expect(request.url).toBe(`https://api.example.test/v1/workspaces/${WORKSPACE_ID}/sessions`);
    expect(request.method).toBe("POST");
    expect(request.headers.authorization).toBe("Bearer og_test_key");
    expect(request.headers[OPENGENI_API_CONTRACT_HEADER]).toBe(OPENGENI_API_CONTRACT_REVISION);
    expect(request.headers["content-type"]).toBe("application/json");
    expect(JSON.parse(request.body!)).toEqual({
      initialMessage: "hello",
      modelContext: "Host context for the initial turn.",
      sandboxBackend: "none",
      expectedNewSessionDraftRevision: 4,
    });
  });

  test("gets and saves the actor-private new-session draft", async () => {
    const draft = {
      revision: 3,
      text: "recover me",
      resources: [],
      tools: [],
      toolsProvided: false,
      model: "gpt-5.4",
      reasoningEffort: "medium",
      latencyMode: "standard",
      selectedProjectChannelId: null,
      options: { sandboxBackend: "none" },
      updatedAt: "2026-07-20T01:02:03.000Z",
    };
    const { client, requests } = makeClient(() => jsonResponse(draft));

    expect(await client.getNewSessionDraft(WORKSPACE_ID)).toEqual(draft as never);
    expect(
      await client.saveNewSessionDraft(WORKSPACE_ID, {
        expectedRevision: 2,
        text: draft.text,
        resources: [],
        tools: [],
        toolsProvided: false,
        model: draft.model,
        reasoningEffort: "medium",
        latencyMode: "standard",
        selectedProjectChannelId: null,
        options: { sandboxBackend: "none" },
      }),
    ).toEqual(draft as never);

    expect(requests.map((request) => [request.method, request.url])).toEqual([
      ["GET", `https://api.example.test/v1/workspaces/${WORKSPACE_ID}/new-session-draft`],
      ["PUT", `https://api.example.test/v1/workspaces/${WORKSPACE_ID}/new-session-draft`],
    ]);
    expect(JSON.parse(requests[1]!.body!)).toEqual({
      expectedRevision: 2,
      text: "recover me",
      resources: [],
      tools: [],
      toolsProvided: false,
      model: "gpt-5.4",
      reasoningEffort: "medium",
      latencyMode: "standard",
      selectedProjectChannelId: null,
      options: { sandboxBackend: "none" },
    });
  });

  test("actor-private draft and file reads forward AbortSignal cancellation", async () => {
    const fileId = "00000000-0000-4000-8000-000000000011";
    const received: Array<{ path: string; signal: AbortSignal | undefined }> = [];
    const client = new OpenGeniClient({
      baseUrl: "https://api.example.test",
      fetch: async (input, init) => {
        const signal = init?.signal ?? undefined;
        received.push({ path: new URL(String(input)).pathname, signal });
        return await new Promise<Response>((_resolve, reject) => {
          signal?.addEventListener(
            "abort",
            () => reject(signal.reason ?? new DOMException("Aborted", "AbortError")),
            { once: true },
          );
        });
      },
    });
    const abort = new AbortController();
    const settled = Promise.allSettled([
      client.getNewSessionDraft(WORKSPACE_ID, { signal: abort.signal }),
      client.getFile(WORKSPACE_ID, fileId, { signal: abort.signal }),
    ]);
    abort.abort();

    expect(received).toEqual([
      {
        path: `/v1/workspaces/${WORKSPACE_ID}/new-session-draft`,
        signal: abort.signal,
      },
      {
        path: `/v1/workspaces/${WORKSPACE_ID}/files/${fileId}`,
        signal: abort.signal,
      },
    ]);
    expect(await settled).toEqual([
      expect.objectContaining({ status: "rejected", reason: expect.any(DOMException) }),
      expect.objectContaining({ status: "rejected", reason: expect.any(DOMException) }),
    ]);
  });

  test("route-owned finite reads forward one lifecycle AbortSignal", async () => {
    const received: Array<{ path: string; signal: AbortSignal | undefined }> = [];
    const client = new OpenGeniClient({
      baseUrl: "https://api.example.test",
      fetch: async (input, init) => {
        const signal = init?.signal ?? undefined;
        received.push({ path: new URL(String(input)).pathname, signal });
        return await new Promise<Response>((_resolve, reject) => {
          signal?.addEventListener(
            "abort",
            () => reject(signal.reason ?? new DOMException("Aborted", "AbortError")),
            { once: true },
          );
        });
      },
    });
    const abort = new AbortController();
    const settled = Promise.allSettled([
      client.listTurns(WORKSPACE_ID, SESSION_ID, {
        latestStarted: true,
        signal: abort.signal,
      }),
      client.getComposerDraft(WORKSPACE_ID, SESSION_ID, { signal: abort.signal }),
      client.getClientConfig({ signal: abort.signal }),
      client.listSessionPage(WORKSPACE_ID, { limit: 12, signal: abort.signal }),
      client.getWorkspaceModelCatalog(WORKSPACE_ID, { signal: abort.signal }),
      client.getWorkspaceRealtimeModelCatalog(WORKSPACE_ID, { signal: abort.signal }),
    ]);
    abort.abort();

    expect(received).toEqual([
      { path: `/v1/workspaces/${WORKSPACE_ID}/sessions/${SESSION_ID}/turns`, signal: abort.signal },
      {
        path: `/v1/workspaces/${WORKSPACE_ID}/sessions/${SESSION_ID}/composer-draft`,
        signal: abort.signal,
      },
      { path: "/v1/config/client", signal: abort.signal },
      { path: `/v1/workspaces/${WORKSPACE_ID}/sessions`, signal: abort.signal },
      { path: `/v1/workspaces/${WORKSPACE_ID}/model-catalog`, signal: abort.signal },
      { path: `/v1/workspaces/${WORKSPACE_ID}/realtime-model-catalog`, signal: abort.signal },
    ]);
    for (const result of await settled) {
      expect(result).toEqual(
        expect.objectContaining({ status: "rejected", reason: expect.any(DOMException) }),
      );
    }
  });

  test("submits one exact revision-fenced established-session draft", async () => {
    const response = {
      accepted: makeEvent(9),
      turn: { id: "turn-9" },
      draft: {
        revision: 8,
        text: "",
        annotations: [],
        resources: [],
        model: "gpt-5.6-sol",
        reasoningEffort: "high",
        latencyMode: "priority",
        sourceTurnId: null,
        sourceTurnVersion: null,
        updatedAt: "2026-08-18T12:00:00.000Z",
      },
      interruptionCount: 0,
      replay: false,
    };
    const { client, requests } = makeClient(() => jsonResponse(response));

    expect(
      await client.submitComposerDraft(WORKSPACE_ID, SESSION_ID, {
        expectedDraftRevision: 7,
        clientEventId: "submit-draft-7",
        delivery: "send",
        text: "freeze exactly this",
        annotations: [],
        resources: [],
        model: "gpt-5.6-sol",
        reasoningEffort: "high",
        latencyMode: "priority",
        connectionAccounts: [],
      }),
    ).toEqual(response as never);

    expect(requests).toHaveLength(1);
    expect([requests[0]!.method, requests[0]!.url]).toEqual([
      "POST",
      `https://api.example.test/v1/workspaces/${WORKSPACE_ID}/sessions/${SESSION_ID}/composer-draft/submit`,
    ]);
    expect(JSON.parse(requests[0]!.body!)).toEqual({
      expectedDraftRevision: 7,
      clientEventId: "submit-draft-7",
      delivery: "send",
      text: "freeze exactly this",
      annotations: [],
      resources: [],
      model: "gpt-5.6-sol",
      reasoningEffort: "high",
      latencyMode: "priority",
      connectionAccounts: [],
    });
  });

  test("getSession and listEvents hit the expected paths and query params", async () => {
    const { client, requests } = makeClient((request) =>
      request.url.includes("/events")
        ? jsonResponse([makeEvent(3)])
        : jsonResponse({ id: SESSION_ID }),
    );
    const session = await client.getSession(WORKSPACE_ID, SESSION_ID);
    const events = await client.listEvents(WORKSPACE_ID, SESSION_ID, {
      after: 2,
      before: 9,
      limit: 10,
      compact: true,
    });
    expect(session.id).toBe(SESSION_ID);
    expect(events.map((event) => event.sequence)).toEqual([3]);
    expect(requests[0]!.url).toBe(
      `https://api.example.test/v1/workspaces/${WORKSPACE_ID}/sessions/${SESSION_ID}`,
    );
    expect(requests[1]!.url).toBe(
      `https://api.example.test/v1/workspaces/${WORKSPACE_ID}/sessions/${SESSION_ID}/events?after=2&before=9&limit=10&compact=1`,
    );
  });

  test("coalesces simultaneous identical session projection reads", async () => {
    let requests = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const client = new OpenGeniClient({
      baseUrl: "https://api.example.test",
      fetch: async (input) => {
        requests += 1;
        await gate;
        return jsonResponse(
          String(input).endsWith("/lineage")
            ? { ancestors: [], children: [] }
            : { id: SESSION_ID, workspaceId: WORKSPACE_ID },
        );
      },
    });
    const sessionReads = [
      client.getSession(WORKSPACE_ID, SESSION_ID),
      client.getSession(WORKSPACE_ID, SESSION_ID),
    ];
    const lineageReads = [
      client.getSessionLineage(WORKSPACE_ID, SESSION_ID),
      client.getSessionLineage(WORKSPACE_ID, SESSION_ID),
    ];
    const queueReads = [
      client.getQueue(WORKSPACE_ID, SESSION_ID),
      client.getQueue(WORKSPACE_ID, SESSION_ID),
    ];
    const goalReads = [
      client.getGoal(WORKSPACE_ID, SESSION_ID),
      client.getGoal(WORKSPACE_ID, SESSION_ID),
    ];
    await Bun.sleep(1);
    expect(requests).toBe(4);
    release();
    await Promise.all([...sessionReads, ...lineageReads, ...queueReads, ...goalReads]);
    expect(requests).toBe(4);
  });

  test("a fresh queue read waits for its own request instead of joining an older one", async () => {
    let requests = 0;
    let releaseStale!: () => void;
    const staleGate = new Promise<void>((resolve) => {
      releaseStale = resolve;
    });
    const client = new OpenGeniClient({
      baseUrl: "https://api.example.test",
      fetch: async () => {
        requests += 1;
        const request = requests;
        if (request === 1) await staleGate;
        return jsonResponse({ version: request, stoppingPreviousAttempt: request === 1 });
      },
    });
    const stale = client.getQueue(WORKSPACE_ID, SESSION_ID);
    const joined = client.getQueue(WORKSPACE_ID, SESSION_ID);
    const fresh = client.getQueue(WORKSPACE_ID, SESSION_ID, { fresh: true });
    await Bun.sleep(1);
    expect(requests).toBe(1);
    releaseStale();
    expect(await stale).toMatchObject({ version: 1, stoppingPreviousAttempt: true });
    expect(await joined).toMatchObject({ version: 1 });
    expect(await fresh).toMatchObject({ version: 2, stoppingPreviousAttempt: false });
    expect(requests).toBe(2);
  });

  test("keeps a shared session read alive while another caller is still waiting", async () => {
    let requests = 0;
    let requestSignal: AbortSignal | undefined;
    let resolveRequest!: (response: Response) => void;
    const client = new OpenGeniClient({
      baseUrl: "https://api.example.test",
      fetch: async (_input, init) => {
        requests += 1;
        requestSignal = init?.signal ?? undefined;
        return await new Promise<Response>((resolve) => {
          resolveRequest = resolve;
        });
      },
    });
    const firstAbort = new AbortController();
    const secondAbort = new AbortController();
    const first = client.getSession(WORKSPACE_ID, SESSION_ID, { signal: firstAbort.signal });
    const second = client.getSession(WORKSPACE_ID, SESSION_ID, { signal: secondAbort.signal });

    firstAbort.abort();

    await expect(first).rejects.toHaveProperty("name", "AbortError");
    expect(requests).toBe(1);
    expect(requestSignal?.aborted).toBe(false);
    resolveRequest(jsonResponse({ id: SESSION_ID, workspaceId: WORKSPACE_ID }));
    expect((await second).id).toBe(SESSION_ID);
    expect(requests).toBe(1);
  });

  test("aborts an abandoned shared session read and lets a later caller retry", async () => {
    let requests = 0;
    const requestSignals: AbortSignal[] = [];
    const client = new OpenGeniClient({
      baseUrl: "https://api.example.test",
      fetch: async (_input, init) => {
        requests += 1;
        const signal = init?.signal;
        if (!signal) throw new Error("expected a native request signal");
        requestSignals.push(signal);
        if (requests === 1) {
          return await new Promise<Response>((_resolve, reject) => {
            signal.addEventListener(
              "abort",
              () => reject(signal.reason ?? new DOMException("Aborted", "AbortError")),
              { once: true },
            );
          });
        }
        return jsonResponse({ id: SESSION_ID, workspaceId: WORKSPACE_ID });
      },
    });
    const firstAbort = new AbortController();
    const secondAbort = new AbortController();
    const first = client.getSession(WORKSPACE_ID, SESSION_ID, { signal: firstAbort.signal });
    const second = client.getSession(WORKSPACE_ID, SESSION_ID, { signal: secondAbort.signal });

    firstAbort.abort();
    expect(requestSignals[0]?.aborted).toBe(false);
    secondAbort.abort();

    expect(requestSignals[0]?.aborted).toBe(true);
    expect(await Promise.allSettled([first, second])).toEqual([
      expect.objectContaining({ status: "rejected", reason: expect.any(DOMException) }),
      expect.objectContaining({ status: "rejected", reason: expect.any(DOMException) }),
    ]);
    expect((await client.getSession(WORKSPACE_ID, SESSION_ID)).id).toBe(SESSION_ID);
    expect(requests).toBe(2);
    expect(requestSignals[1]?.aborted).toBe(false);
  });

  test("does not launch a queued fresh read after its only caller leaves", async () => {
    let requests = 0;
    let releaseInitial!: () => void;
    const initialGate = new Promise<void>((resolve) => {
      releaseInitial = resolve;
    });
    const client = new OpenGeniClient({
      baseUrl: "https://api.example.test",
      fetch: async () => {
        requests += 1;
        if (requests === 1) await initialGate;
        return jsonResponse({ id: SESSION_ID, workspaceId: WORKSPACE_ID });
      },
    });
    const active = client.getSession(WORKSPACE_ID, SESSION_ID);
    const queuedAbort = new AbortController();
    const queued = client.getSession(WORKSPACE_ID, SESSION_ID, {
      fresh: true,
      signal: queuedAbort.signal,
    });

    queuedAbort.abort();
    await expect(queued).rejects.toHaveProperty("name", "AbortError");
    releaseInitial();
    await active;
    await Bun.sleep(1);
    expect(requests).toBe(1);
  });

  test("replays a pre-settlement lineage start generation without restamping a late joiner", async () => {
    let requests = 0;
    let releaseInitial!: () => void;
    let markInitialStarted!: () => void;
    const initialGate = new Promise<void>((resolve) => {
      releaseInitial = resolve;
    });
    const initialStarted = new Promise<void>((resolve) => {
      markInitialStarted = resolve;
    });
    let causalGeneration = 0;
    const joinedStarts: number[] = [];
    const client = new OpenGeniClient({
      baseUrl: "https://api.example.test",
      beginSharedRead: () => ++causalGeneration,
      fetch: async () => {
        requests += 1;
        const request = requests;
        if (request === 1) {
          markInitialStarted();
          await initialGate;
        }
        return jsonResponse({
          ancestors: [{ id: `ancestor-${request}` }],
          children: [],
          truncated: false,
        });
      },
    });

    const active = client.getSessionLineage(WORKSPACE_ID, SESSION_ID);
    await initialStarted;
    const acceptedMoveGeneration = ++causalGeneration;
    const joined = client.getSessionLineage(WORKSPACE_ID, SESSION_ID, {
      onRequestStart: (generation) => joinedStarts.push(generation ?? 0),
    });

    expect(requests).toBe(1);
    expect(joinedStarts).toEqual([1]);
    expect(joinedStarts[0]).toBeLessThan(acceptedMoveGeneration);
    expect(causalGeneration).toBe(acceptedMoveGeneration);
    releaseInitial();
    expect((await active).ancestors[0]?.id).toBe("ancestor-1");
    expect((await joined).ancestors[0]?.id).toBe("ancestor-1");
  });

  test("replays a post-settlement lineage start generation to an authority joiner", async () => {
    let requests = 0;
    let releaseInitial!: () => void;
    let markInitialStarted!: () => void;
    const initialGate = new Promise<void>((resolve) => {
      releaseInitial = resolve;
    });
    const initialStarted = new Promise<void>((resolve) => {
      markInitialStarted = resolve;
    });
    let causalGeneration = 0;
    const acceptedMoveGeneration = ++causalGeneration;
    const joinedStarts: number[] = [];
    const client = new OpenGeniClient({
      baseUrl: "https://api.example.test",
      beginSharedRead: () => ++causalGeneration,
      fetch: async () => {
        requests += 1;
        markInitialStarted();
        await initialGate;
        return jsonResponse({
          ancestors: [{ id: "ancestor-channel-c" }],
          children: [],
          truncated: false,
        });
      },
    });

    const active = client.getSessionLineage(WORKSPACE_ID, SESSION_ID);
    await initialStarted;
    const joined = client.getSessionLineage(WORKSPACE_ID, SESSION_ID, {
      onRequestStart: (generation) => joinedStarts.push(generation ?? 0),
    });

    expect(requests).toBe(1);
    expect(joinedStarts).toEqual([2]);
    expect(joinedStarts[0]).toBeGreaterThan(acceptedMoveGeneration);
    expect(causalGeneration).toBe(2);
    releaseInitial();
    expect((await active).ancestors[0]?.id).toBe("ancestor-channel-c");
    expect((await joined).ancestors[0]?.id).toBe("ancestor-channel-c");
  });

  test("shares the selected lineage read during request-start re-entry", async () => {
    let requests = 0;
    let causalGeneration = 0;
    const observedGenerations: number[] = [];
    let reentered!: Promise<SessionLineageResponse>;
    const client = new OpenGeniClient({
      baseUrl: "https://api.example.test",
      beginSharedRead: () => ++causalGeneration,
      fetch: async () => {
        requests += 1;
        return jsonResponse({
          ancestors: [{ id: "ancestor-shared" }],
          children: [],
          truncated: false,
        });
      },
    });

    const selected = client.getSessionLineage(WORKSPACE_ID, SESSION_ID, {
      onRequestStart: (generation) => {
        observedGenerations.push(generation ?? 0);
        reentered = client.getSessionLineage(WORKSPACE_ID, SESSION_ID, {
          onRequestStart: (joinedGeneration) => observedGenerations.push(joinedGeneration ?? 0),
        });
      },
    });

    expect((await selected).ancestors[0]?.id).toBe("ancestor-shared");
    expect((await reentered).ancestors[0]?.id).toBe("ancestor-shared");
    expect(requests).toBe(1);
    expect(causalGeneration).toBe(1);
    expect(observedGenerations).toEqual([1, 1]);
  });

  test("queues a re-entrant fresh read behind failure and cleans up for retry", async () => {
    let requests = 0;
    let causalGeneration = 0;
    let rejectInitial!: (reason?: unknown) => void;
    let markInitialStarted!: () => void;
    const initialGate = new Promise<Response>((_resolve, reject) => {
      rejectInitial = reject;
    });
    const initialStarted = new Promise<void>((resolve) => {
      markInitialStarted = resolve;
    });
    const observedGenerations: number[] = [];
    let reenteredFresh!: Promise<Session>;
    const client = new OpenGeniClient({
      baseUrl: "https://api.example.test",
      beginSharedRead: () => ++causalGeneration,
      fetch: async () => {
        requests += 1;
        const request = requests;
        if (request === 1) {
          markInitialStarted();
          return await initialGate;
        }
        return jsonResponse({ id: SESSION_ID, workspaceId: WORKSPACE_ID, request });
      },
    });

    const selected = client.getSession(WORKSPACE_ID, SESSION_ID, {
      onRequestStart: (generation) => {
        observedGenerations.push(generation ?? 0);
        reenteredFresh = client.getSession(WORKSPACE_ID, SESSION_ID, {
          fresh: true,
          onRequestStart: (freshGeneration) => observedGenerations.push(freshGeneration ?? 0),
        });
      },
    });
    await initialStarted;
    await Bun.sleep(1);
    expect(requests).toBe(1);
    expect(observedGenerations).toEqual([1]);

    rejectInitial(new Error("initial read failed"));
    await expect(selected).rejects.toThrow("initial read failed");
    expect((reenteredFresh as Promise<Session & { request: number }>).then).toBeFunction();
    expect(((await reenteredFresh) as Session & { request: number }).request).toBe(2);
    expect(observedGenerations).toEqual([1, 2]);

    expect(
      (
        (await client.getSession(WORKSPACE_ID, SESSION_ID)) as Session & {
          request: number;
        }
      ).request,
    ).toBe(3);
    expect(requests).toBe(3);
    expect(causalGeneration).toBe(3);
  });

  test("queues one fresh session read behind an existing projection read", async () => {
    let requests = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const client = new OpenGeniClient({
      baseUrl: "https://api.example.test",
      fetch: async () => {
        requests += 1;
        const request = requests;
        if (request === 1) await gate;
        return jsonResponse({ id: SESSION_ID, workspaceId: WORKSPACE_ID, request });
      },
    });
    const initial = client.getSession(WORKSPACE_ID, SESSION_ID);
    const freshReads = [
      client.getSession(WORKSPACE_ID, SESSION_ID, { fresh: true }),
      client.getSession(WORKSPACE_ID, SESSION_ID, { fresh: true }),
    ];
    await Bun.sleep(1);
    expect(requests).toBe(1);
    release();
    expect(((await initial) as Session & { request: number }).request).toBe(1);
    const reconciled = await Promise.all(freshReads);
    expect(requests).toBe(2);
    expect(reconciled.map((session) => (session as Session & { request: number }).request)).toEqual(
      [2, 2],
    );
  });

  test("shares a queued successor with a predecessor settlement reaction", async () => {
    let requests = 0;
    let releaseActive!: () => void;
    const activeGate = new Promise<void>((resolve) => {
      releaseActive = resolve;
    });
    const client = new OpenGeniClient({
      baseUrl: "https://api.example.test",
      fetch: async () => {
        throw new Error("single-flight regression uses the selected read directly");
      },
    });
    const sharedRead = (
      client as unknown as {
        sharedRead<T>(
          key: string,
          read: () => Promise<T>,
          options?: { fresh?: boolean },
        ): Promise<T>;
      }
    ).sharedRead.bind(client);
    const read = async () => {
      requests += 1;
      const request = requests;
      if (request === 1) await activeGate;
      return { id: SESSION_ID, workspaceId: WORKSPACE_ID, request } as Session & {
        request: number;
      };
    };

    const active = sharedRead("session", read);
    // Register this reaction before the fresh successor is queued. When the
    // predecessor settles it must join that queued successor, not launch a
    // competing request during the active-entry cleanup gap.
    const reactionRead = active.then(() => sharedRead("session", read));
    const queuedFresh = sharedRead("session", read, { fresh: true });
    await Bun.sleep(1);
    expect(requests).toBe(1);

    releaseActive();
    expect((await active).request).toBe(1);
    const [reactionResult, queuedResult] = await Promise.all([reactionRead, queuedFresh]);
    expect(requests).toBe(2);
    expect([reactionResult, queuedResult].map((result) => result.request)).toEqual([2, 2]);
  });

  test("queues a new fresh generation behind an active trailing read", async () => {
    let requests = 0;
    let releaseInitial!: () => void;
    let releaseTrailing!: () => void;
    let markTrailingStarted!: () => void;
    const initialGate = new Promise<void>((resolve) => {
      releaseInitial = resolve;
    });
    const trailingGate = new Promise<void>((resolve) => {
      releaseTrailing = resolve;
    });
    const trailingStarted = new Promise<void>((resolve) => {
      markTrailingStarted = resolve;
    });
    const client = new OpenGeniClient({
      baseUrl: "https://api.example.test",
      fetch: async () => {
        requests += 1;
        const request = requests;
        if (request === 1) await initialGate;
        if (request === 2) {
          markTrailingStarted();
          await trailingGate;
        }
        return jsonResponse({ id: SESSION_ID, workspaceId: WORKSPACE_ID, request });
      },
    });

    const initial = client.getSession(WORKSPACE_ID, SESSION_ID);
    const preWriteFresh = client.getSession(WORKSPACE_ID, SESSION_ID, { fresh: true });
    releaseInitial();
    await trailingStarted;

    const ordinaryDuringTrailing = client.getSession(WORKSPACE_ID, SESSION_ID);
    const postWriteFresh = [
      client.getSession(WORKSPACE_ID, SESSION_ID, { fresh: true }),
      client.getSession(WORKSPACE_ID, SESSION_ID, { fresh: true }),
    ];
    await Bun.sleep(1);
    expect(requests).toBe(2);

    releaseTrailing();
    expect(((await initial) as Session & { request: number }).request).toBe(1);
    expect(((await preWriteFresh) as Session & { request: number }).request).toBe(2);
    expect(((await ordinaryDuringTrailing) as Session & { request: number }).request).toBe(2);
    expect(
      (await Promise.all(postWriteFresh)).map(
        (session) => (session as Session & { request: number }).request,
      ),
    ).toEqual([3, 3]);
    expect(requests).toBe(3);
  });

  test("queues a fresh generation after a started successor clears its active slot", async () => {
    let requests = 0;
    let releaseInitial!: () => void;
    let releaseQueued!: () => void;
    let markQueuedStarted!: () => void;
    const initialGate = new Promise<void>((resolve) => {
      releaseInitial = resolve;
    });
    const queuedGate = new Promise<void>((resolve) => {
      releaseQueued = resolve;
    });
    const queuedStarted = new Promise<void>((resolve) => {
      markQueuedStarted = resolve;
    });
    let queuedRead!: Promise<Session & { request: number }>;
    const client = new OpenGeniClient({
      baseUrl: "https://api.example.test",
      fetch: async () => {
        throw new Error("single-flight regression uses the selected read directly");
      },
    });
    const sharedRead = (
      client as unknown as {
        sharedRead<T>(
          key: string,
          read: () => Promise<T>,
          options?: { fresh?: boolean },
        ): Promise<T>;
      }
    ).sharedRead.bind(client);
    const read = () => {
      requests += 1;
      const request = requests;
      const result = { id: SESSION_ID, workspaceId: WORKSPACE_ID, request } as Session & {
        request: number;
      };
      if (request === 1) return initialGate.then(() => result);
      if (request === 2) {
        queuedRead = queuedGate.then(() => result);
        markQueuedStarted();
        return queuedRead;
      }
      return Promise.resolve(result);
    };

    const initial = sharedRead("session", read);
    const queuedFresh = sharedRead("session", read, { fresh: true });
    releaseInitial();
    await queuedStarted;

    // launchSingleFlightRead's finally clears the active slot before the
    // queued entry's public promise settles. A write continuation in that gap
    // still requires a successor generation, not the completed queued read.
    const postWriteFresh = queuedRead.then(() => sharedRead("session", read, { fresh: true }));
    releaseQueued();

    expect((await initial).request).toBe(1);
    expect((await queuedFresh).request).toBe(2);
    expect((await postWriteFresh).request).toBe(3);
    expect(requests).toBe(3);
  });

  test("notifies queued fresh callers only when their shared GET actually starts", async () => {
    let requests = 0;
    let releaseActive!: () => void;
    const activeGate = new Promise<void>((resolve) => {
      releaseActive = resolve;
    });
    let channelId = "channel-old";
    let causalGeneration = 0;
    let queuedReadGeneration = 0;
    const client = new OpenGeniClient({
      baseUrl: "https://api.example.test",
      fetch: async () => {
        requests += 1;
        if (requests === 1) await activeGate;
        return jsonResponse({ id: SESSION_ID, workspaceId: WORKSPACE_ID, channelId });
      },
    });

    const active = client.getSession(WORKSPACE_ID, SESSION_ID);
    const queued = client.getSession(WORKSPACE_ID, SESSION_ID, {
      fresh: true,
      onRequestStart: () => {
        queuedReadGeneration = ++causalGeneration;
      },
    });
    await Bun.sleep(1);
    expect(requests).toBe(1);
    expect(queuedReadGeneration).toBe(0);

    const laterListGeneration = ++causalGeneration;
    channelId = "channel-new";
    releaseActive();
    await active;
    expect((await queued).channelId).toBe("channel-new");
    expect(requests).toBe(2);
    expect(queuedReadGeneration).toBeGreaterThan(laterListGeneration);
  });

  test("updates an existing session MCP approval policy through the dedicated route", async () => {
    const response = {
      server: {
        id: "external_tools",
        name: "External tools",
        url: "https://tools.example.test/mcp",
        headerNames: [],
        credentialVersion: 1,
        requireApproval: ["write_record"],
        connectionRef: null,
      },
      effectiveFrom: "next_attempt" as const,
    };
    const { client, requests } = makeClient(() => jsonResponse(response));
    expect(
      await client.updateSessionMcpApprovalPolicy(WORKSPACE_ID, SESSION_ID, "external_tools", {
        requireApproval: ["write_record"],
      }),
    ).toEqual(response);
    expect(requests).toHaveLength(1);
    expect(requests[0]!.method).toBe("PATCH");
    expect(requests[0]!.url).toBe(
      `https://api.example.test/v1/workspaces/${WORKSPACE_ID}/sessions/${SESSION_ID}/mcp-servers/external_tools/approval-policy`,
    );
    expect(JSON.parse(requests[0]!.body!)).toEqual({
      requireApproval: ["write_record"],
    });
  });

  test("updates an existing session tool policy through the dedicated route", async () => {
    const response = { id: SESSION_ID, toolPolicyVersion: 2 } as unknown as Session;
    const { client, requests } = makeClient(() => jsonResponse(response));
    expect(
      await client.updateSessionToolPolicy(WORKSPACE_ID, SESSION_ID, {
        mode: "explicit",
        tools: [],
        firstPartyMcpTools: [],
        expectedVersion: 1,
      }),
    ).toEqual(response);
    expect(requests).toHaveLength(1);
    expect(requests[0]!.method).toBe("PUT");
    expect(requests[0]!.url).toBe(
      `https://api.example.test/v1/workspaces/${WORKSPACE_ID}/sessions/${SESSION_ID}/tool-policy`,
    );
    expect(JSON.parse(requests[0]!.body!)).toEqual({
      mode: "explicit",
      tools: [],
      firstPartyMcpTools: [],
      expectedVersion: 1,
    });
  });

  test("opts an existing session back in to workspace-default tools", async () => {
    const response = {
      id: SESSION_ID,
      toolPolicy: { mode: "workspace_default", inheritedFromSessionId: null },
      toolPolicyVersion: 4,
    } as unknown as Session;
    const { client, requests } = makeClient(() => jsonResponse(response));

    expect(
      await client.updateSessionToolPolicy(WORKSPACE_ID, SESSION_ID, {
        mode: "workspace_default",
        expectedVersion: 3,
      }),
    ).toEqual(response);
    expect(requests).toHaveLength(1);
    expect(requests[0]!.method).toBe("PUT");
    expect(JSON.parse(requests[0]!.body!)).toEqual({
      mode: "workspace_default",
      expectedVersion: 3,
    });
  });

  test("listEventPage round-trips monitoring filters and exact page headers", async () => {
    const event = makeEvent(42, "turn.completed", { result: "authoritative" });
    const body = JSON.stringify([event]);
    const { client, requests } = makeClient(
      () =>
        new Response(body, {
          headers: {
            "Content-Type": "application/json",
            "X-OpenGeni-Event-Mode": "forensic",
            "X-OpenGeni-Event-Direction": "after",
            "X-OpenGeni-Payload-Mode": "full",
            "X-OpenGeni-Page-Bytes": "321",
            "X-OpenGeni-Page-Max-Bytes": "1048576",
            "X-OpenGeni-Page-Truncated": "true",
            "X-OpenGeni-Has-More": "true",
            "X-OpenGeni-Truncated-By": "bytes",
            "X-OpenGeni-Covered-First": "42",
            "X-OpenGeni-Covered-Last": "42",
            "X-OpenGeni-Next-After": "42",
            "X-OpenGeni-Forensic-Exact": "true",
            "X-OpenGeni-Conversation-Filter": "2",
          },
        }),
    );

    const page = await client.listEventPage(WORKSPACE_ID, SESSION_ID, {
      after: 12,
      before: 99,
      limit: 3,
      compact: true,
      mode: "forensic",
      direction: "after",
      payloadMode: "full",
      includeTypes: ["turn.completed", "turn.failed"],
      excludeTypes: ["turn.failed"],
      includeClasses: ["terminal", "checkpoint"],
      excludeClasses: ["failure"],
    });

    expect(page).toEqual({
      events: [event],
      mode: "forensic",
      payloadMode: "full",
      direction: "after",
      bytes: 321,
      maxBytes: 1_048_576,
      truncated: true,
      hasMore: true,
      truncatedBy: "bytes",
      coveredSequence: { first: 42, last: 42 },
      nextAfter: 42,
      nextBefore: null,
      forensicExact: true,
      conversationFilter: 2,
    });
    expect(requests[0]!.url).toBe(
      `https://api.example.test/v1/workspaces/${WORKSPACE_ID}/sessions/${SESSION_ID}/events?after=12&before=99&limit=3&compact=1&mode=forensic&direction=after&payloadMode=full&includeTypes=turn.completed%2Cturn.failed&excludeTypes=turn.failed&includeClasses=terminal%2Ccheckpoint&excludeClasses=failure`,
    );
  });

  test("listEventPage asks for tool-output previews only when requested", async () => {
    const event = makeEvent(42, "turn.completed", { result: "authoritative" });
    const { client, requests } = makeClient(() => jsonResponse([event]));

    await client.listEventPage(WORKSPACE_ID, SESSION_ID, {
      includeTypes: ["agent.toolCall.output"],
      payloadMode: "full",
      toolOutputs: "preview",
    });
    expect(requests[0]!.url).toBe(
      `https://api.example.test/v1/workspaces/${WORKSPACE_ID}/sessions/${SESSION_ID}/events?payloadMode=full&includeTypes=agent.toolCall.output&toolOutputs=preview`,
    );
  });

  test("listEventPage sends exclusive latest lookups and rejects runtime filter conflicts", async () => {
    const event = makeEvent(42, "turn.completed", { result: "authoritative" });
    const { client, requests } = makeClient(() => jsonResponse([event]));

    await client.listEventPage(WORKSPACE_ID, SESSION_ID, {
      latest: "terminal",
      payloadMode: "summary",
    });
    expect(requests[0]!.url).toBe(
      `https://api.example.test/v1/workspaces/${WORKSPACE_ID}/sessions/${SESSION_ID}/events?payloadMode=summary&latest=terminal`,
    );

    await expect(
      client.listEventPage(WORKSPACE_ID, SESSION_ID, {
        latest: "terminal",
        includeClasses: ["failure"],
      } as never),
    ).rejects.toThrow("latest cannot be combined with event filters");
    expect(requests).toHaveLength(1);
  });

  test("listEventPage and getLatestEventResult consume compact results without another turn", async () => {
    const compact = {
      version: 1,
      semanticClass: "terminal",
      source: {
        id: "00000000-0000-4000-8000-000000000042",
        type: "turn.completed",
        sequence: 42,
        occurredAt: "2026-07-19T00:00:00.000Z",
        turnId: null,
        turnGeneration: 8,
        turnAttemptId: null,
        turnAssociation: "current",
      },
      id: "00000000-0000-4000-8000-000000000042",
      type: "turn.completed",
      sequence: 42,
      occurredAt: "2026-07-19T00:00:00.000Z",
      turnId: null,
      turnGeneration: 8,
      turnAttemptId: null,
      turnAssociation: "current",
      coveredSequence: { first: 42, last: 42 },
      status: "completed",
      text: null,
      output: "done",
      result: "done",
      failure: null,
      checkpoint: null,
      receipt: null,
      truncation: {
        truncated: false,
        fields: [],
        originalBytes: null,
        deliveredBytes: 20,
      },
    };
    const { client, requests } = makeClient(() => jsonResponse(compact));

    const result = await client.listEventPage(WORKSPACE_ID, SESSION_ID, {
      latest: "terminal",
      resultMode: "compact",
    });
    expect(result?.result).toBe("done");
    expect(requests[0]!.url).toBe(
      `https://api.example.test/v1/workspaces/${WORKSPACE_ID}/sessions/${SESSION_ID}/events?resultMode=compact&latest=terminal`,
    );

    const recovered = await client.getLatestEventResult(WORKSPACE_ID, SESSION_ID);
    expect(recovered?.sequence).toBe(42);
    expect(requests[1]!.url).toBe(
      `https://api.example.test/v1/workspaces/${WORKSPACE_ID}/sessions/${SESSION_ID}/events?resultMode=compact&latest=terminal`,
    );
  });

  test("compact latest preserves a truthful null when no matching event exists", async () => {
    const { client } = makeClient(() => jsonResponse(null));
    await expect(
      client.listEventPage(WORKSPACE_ID, SESSION_ID, {
        latest: "receipt",
        resultMode: "compact",
      }),
    ).resolves.toBeNull();
  });

  test("sendMessage wraps text in a user.message control event", async () => {
    const accepted = makeEvent(4, "user.message", { text: "do the thing" });
    const { client, requests } = makeClient(() => jsonResponse(accepted, 202));
    const result = await client.sendMessage(WORKSPACE_ID, SESSION_ID, {
      text: "do the thing",
      modelContext: "Host context for this turn.",
      clientEventId: "ce-1",
      controlEtag: "control-1",
      expectedDraftRevision: 3,
      connectionAccounts: [],
    });
    expect(result.sequence).toBe(4);
    const request = requests[0]!;
    expect(request.url).toBe(
      `https://api.example.test/v1/workspaces/${WORKSPACE_ID}/sessions/${SESSION_ID}/events`,
    );
    expect(JSON.parse(request.body!)).toEqual({
      type: "user.message",
      clientEventId: "ce-1",
      payload: {
        text: "do the thing",
        modelContext: "Host context for this turn.",
        controlEtag: "control-1",
        expectedDraftRevision: 3,
        connectionAccounts: [],
      },
    });
  });

  test("sendMessage rejects the retired per-message tools field before transport", async () => {
    const { client, requests } = makeClient(() => jsonResponse(makeEvent(4, "user.message"), 202));

    await expect(
      client.sendMessage(WORKSPACE_ID, SESSION_ID, {
        text: "do the thing",
        tools: [],
      } as never),
    ).rejects.toThrow(
      "Message-level tools are not supported; update the session tool policy before sending.",
    );
    expect(requests).toHaveLength(0);
  });

  test("pause and terminal cancel use atomic control while approval posts a typed event", async () => {
    const { client, requests } = makeClient(() =>
      jsonResponse({ event: makeEvent(5, "user.pause") }, 202),
    );
    await client.pauseSession(WORKSPACE_ID, SESSION_ID, { reason: "pause" });
    await client.cancelSession(WORKSPACE_ID, SESSION_ID, {
      reason: "host deleted",
      clientEventId: "cancel-1",
    });
    await client.sendApprovalDecision(WORKSPACE_ID, SESSION_ID, {
      approvalId: "ap-1",
      decision: "approve",
    });
    expect(JSON.parse(requests[0]!.body!)).toMatchObject({
      action: "pause",
      reason: "pause",
    });
    expect(JSON.parse(requests[0]!.body!).clientEventId).toEqual(expect.any(String));
    expect(JSON.parse(requests[1]!.body!)).toEqual({
      action: "cancel",
      reason: "host deleted",
      clientEventId: "cancel-1",
    });
    expect(JSON.parse(requests[2]!.body!)).toEqual({
      type: "user.approvalDecision",
      payload: { approvalId: "ap-1", decision: "approve" },
    });
  });

  test("lists, reads, and settles structured human-input requests", async () => {
    const request = {
      id: "33333333-3333-4333-8333-333333333333",
      workspaceId: WORKSPACE_ID,
      sessionId: SESSION_ID,
      turnId: "44444444-4444-4444-8444-444444444444",
      turnGeneration: 1,
      creationAttemptId: "55555555-5555-4555-8555-555555555555",
      toolCallId: "human-call-1",
      status: "pending" as const,
      questions: [
        {
          id: "choice",
          kind: "single_select" as const,
          prompt: "Choose",
          options: [{ id: "staging", label: "Staging" }],
          required: true,
          allowOther: false,
        },
      ],
      allowSkip: false,
      response: null,
      respondedBy: null,
      respondedAt: null,
      expiresAt: null,
      createdAt: "2026-07-21T00:00:00.000Z",
      updatedAt: "2026-07-21T00:00:00.000Z",
    };
    let call = 0;
    const accepted = makeEvent(6, "user.humanInputResponse", {
      requestId: request.id,
      response: { outcome: "answered", answers: [{ questionId: "choice", values: ["staging"] }] },
    });
    const { client, requests } = makeClient(() => {
      call += 1;
      if (call === 1) return jsonResponse({ requests: [request] });
      if (call === 2) return jsonResponse(request);
      return jsonResponse(accepted, 202);
    });

    expect(
      await client.listHumanInputRequests(WORKSPACE_ID, SESSION_ID, { status: "pending" }),
    ).toEqual([request]);
    expect(await client.getHumanInputRequest(WORKSPACE_ID, SESSION_ID, request.id)).toEqual(
      request,
    );
    expect(
      await client.submitHumanInputResponse(
        WORKSPACE_ID,
        SESSION_ID,
        request.id,
        {
          outcome: "answered",
          answers: [{ questionId: "choice", values: ["staging"] }],
        },
        { clientEventId: "human-response-1" },
      ),
    ).toEqual(accepted);

    expect(requests[0]!.url).toEndWith(
      `/v1/workspaces/${WORKSPACE_ID}/sessions/${SESSION_ID}/human-input-requests?status=pending`,
    );
    expect(requests[1]!.url).toEndWith(
      `/v1/workspaces/${WORKSPACE_ID}/sessions/${SESSION_ID}/human-input-requests/${request.id}`,
    );
    expect(JSON.parse(requests[2]!.body!)).toEqual({
      type: "user.humanInputResponse",
      clientEventId: "human-response-1",
      payload: {
        requestId: request.id,
        response: {
          outcome: "answered",
          answers: [{ questionId: "choice", values: ["staging"] }],
        },
      },
    });
  });

  test("clearSessionContext posts an explicit confirm to the context/clear route (204, no body)", async () => {
    const { client, requests } = makeClient(() => new Response(null, { status: 204 }));
    await client.clearSessionContext(WORKSPACE_ID, SESSION_ID);
    expect(requests).toHaveLength(1);
    expect(requests[0]!.url).toBe(
      `https://api.example.test/v1/workspaces/${WORKSPACE_ID}/sessions/${SESSION_ID}/context/clear`,
    );
    expect(requests[0]!.method).toBe("POST");
    expect(JSON.parse(requests[0]!.body!)).toEqual({ confirm: true });
  });

  test("clearSessionContext surfaces a 409 (cannot clear mid-turn) as OpenGeniApiError", async () => {
    const { client } = makeClient(() => new Response("session is running", { status: 409 }));
    const error = await client.clearSessionContext(WORKSPACE_ID, SESSION_ID).then(
      () => null,
      (caught: unknown) => caught,
    );
    expect(error).toBeInstanceOf(OpenGeniApiError);
    expect((error as OpenGeniApiError).status).toBe(409);
  });

  test("compactSessionContext posts to context/compact and returns the trigger result", async () => {
    const { client, requests } = makeClient(() =>
      jsonResponse({
        status: "pending",
        message: "Compaction will run at the next safe boundary.",
      }),
    );
    const result = await client.compactSessionContext(WORKSPACE_ID, SESSION_ID);
    expect(result).toEqual({
      status: "pending",
      message: "Compaction will run at the next safe boundary.",
    });
    expect(requests[0]!.url).toBe(
      `https://api.example.test/v1/workspaces/${WORKSPACE_ID}/sessions/${SESSION_ID}/context/compact`,
    );
    expect(requests[0]!.method).toBe("POST");
    expect(JSON.parse(requests[0]!.body!)).toEqual({});
  });

  test("mutation transport failures become typed outcome-unknown errors without raw details", async () => {
    const client = new OpenGeniClient({
      baseUrl: "https://api.example.test",
      fetch: async () => {
        throw new TypeError("PRIVATE proxy body and bearer secret");
      },
    });
    const error = await client
      .sendMessage(WORKSPACE_ID, SESSION_ID, {
        text: "preserve this operation",
        clientEventId: "same-id-on-retry",
      })
      .catch((caught) => caught);

    expect(error).toBeInstanceOf(OpenGeniApiError);
    expect(error).toMatchObject({
      status: 0,
      code: "network_error",
      retryable: true,
      outcomeUnknown: true,
      body: "",
    });
    expect((error as Error).message).toMatch(
      /^The request could not be confirmed — reconcile before retrying\. Reference: [0-9a-f-]{36}\.$/,
    );
    expect((error as Error).message).not.toContain("PRIVATE");
    expect((error as Error).message).not.toContain("bearer");
  });

  test("interactive session commands stop waiting and preserve outcome-unknown truth", async () => {
    const client = new OpenGeniClient({
      baseUrl: "https://api.example.test",
      sessionCommandTimeoutMs: 5,
      // The SDK boundary must remain finite even when a custom transport
      // incorrectly ignores AbortSignal.
      fetch: async () => await new Promise<Response>(() => undefined),
    });

    const error = await client
      .pauseSession(WORKSPACE_ID, SESSION_ID, { clientEventId: "bounded-pause" })
      .catch((cause) => cause);

    expect(error).toBeInstanceOf(OpenGeniApiError);
    expect(error).toMatchObject({
      status: 0,
      code: "network_error",
      retryable: true,
      outcomeUnknown: true,
    });
  });

  test("rejects invalid interactive command deadlines instead of creating instant or immortal timeouts", () => {
    expect(
      () =>
        new OpenGeniClient({
          baseUrl: "https://api.example.test",
          sessionCommandTimeoutMs: Number.NaN,
        }),
    ).toThrow("sessionCommandTimeoutMs must be a finite positive number");
    expect(
      () =>
        new OpenGeniClient({
          baseUrl: "https://api.example.test",
          sessionCommandTimeoutMs: Number.POSITIVE_INFINITY,
        }),
    ).toThrow("sessionCommandTimeoutMs must be a finite positive number");
    expect(
      () =>
        new OpenGeniClient({
          baseUrl: "https://api.example.test",
          sessionCommandTimeoutMs: -1,
        }),
    ).toThrow("sessionCommandTimeoutMs must be a finite positive number");
    expect(
      () =>
        new OpenGeniClient({
          baseUrl: "https://api.example.test",
          sessionCommandTimeoutMs: 0,
        }),
    ).toThrow("sessionCommandTimeoutMs must be a finite positive number");
  });

  test("non-JSON error responses discard the body instead of surfacing proxy text", async () => {
    const { client } = makeClient(() => new Response("workspace not found", { status: 404 }));
    const error = await client.getSession(WORKSPACE_ID, SESSION_ID).then(
      () => null,
      (caught: unknown) => caught,
    );
    expect(error).toBeInstanceOf(OpenGeniApiError);
    expect((error as OpenGeniApiError).status).toBe(404);
    expect((error as OpenGeniApiError).body).toBe("");
    expect((error as OpenGeniApiError).code).toBeUndefined();
    expect((error as OpenGeniApiError).message).toMatch(
      /^API 404: Request failed\. Reference: [0-9a-f-]{36}\.$/,
    );
  });

  test("API error text an agent may relay names no platform and keeps the reference", async () => {
    const requestId = "0f0e0d0c-0b0a-4908-8706-050403020100";
    const { client } = makeClient(
      () =>
        new Response(
          JSON.stringify({
            code: "internal_error",
            message: "The workspace could not complete the request.",
            requestId,
          }),
          { status: 500, headers: { "content-type": "application/json" } },
        ),
    );
    const error = await client.getSession(WORKSPACE_ID, SESSION_ID).then(
      () => null,
      (caught: unknown) => caught,
    );
    expect(error).toBeInstanceOf(OpenGeniApiError);
    expect((error as Error).message).toBe(
      `API 500: The workspace could not complete the request. Reference: ${requestId}.`,
    );
    expect((error as Error).message).not.toMatch(/opengeni/i);
  });

  test("decodes structured API error code/message while retaining the raw body", async () => {
    const body = JSON.stringify({
      code: "INVALID_SESSION_CREATE_REQUEST",
      message: "Invalid session create request: initialMessage failed schema validation",
    });
    const { client } = makeClient(
      () => new Response(body, { status: 422, headers: { "content-type": "application/json" } }),
    );
    const error = await client.createSession(WORKSPACE_ID, { initialMessage: "private text" }).then(
      () => null,
      (caught: unknown) => caught,
    );

    expect(error).toBeInstanceOf(OpenGeniApiError);
    expect(error).toMatchObject({
      status: 422,
      code: "INVALID_SESSION_CREATE_REQUEST",
      body,
    });
    expect((error as Error).message).toMatch(
      /^API 422: Invalid session create request: initialMessage failed schema validation Reference: [0-9a-f-]{36}\.$/,
    );
  });

  test("decodes the canonical nested error envelope", async () => {
    const body = JSON.stringify({
      error: {
        status: 503,
        code: "upstream_unavailable",
        message: "The workspace is temporarily unavailable — retry.",
        retryable: true,
        requestId: "api-safe-503",
      },
    });
    const { client } = makeClient(
      () => new Response(body, { status: 503, headers: { "content-type": "application/json" } }),
    );
    const error = await client.getSession(WORKSPACE_ID, SESSION_ID).catch((caught) => caught);

    expect(error).toMatchObject({
      status: 503,
      code: "upstream_unavailable",
      retryable: true,
      correlationId: "api-safe-503",
      outcomeUnknown: false,
      body,
      message: "The workspace is temporarily unavailable — retry. Reference: api-safe-503.",
    });
  });

  test("uses canonical outcome-unknown truth for an accepted mutation transport failure", async () => {
    const body = JSON.stringify({
      error: {
        status: 503,
        code: "upstream_unavailable",
        message: "Opengeni could not confirm the controller mutation.",
        retryable: true,
        outcomeUnknown: true,
        requestId: "controller-mutation-503",
      },
    });
    const { client } = makeClient(
      () => new Response(body, { status: 503, headers: { "content-type": "application/json" } }),
    );
    const error = await client
      .sendMessage(WORKSPACE_ID, SESSION_ID, {
        text: "continue",
        clientEventId: "same-id",
      })
      .catch((caught) => caught);

    expect(error).toMatchObject({
      status: 503,
      retryable: true,
      outcomeUnknown: true,
      correlationId: "controller-mutation-503",
    });
  });

  test("preserves an actionable canonical 503 message instead of masking it as retryable", async () => {
    const body = JSON.stringify({
      error: {
        status: 503,
        code: "upstream_unavailable",
        message:
          "X connection is not configured. An operator must add X OAuth credentials to OPENGENI_SOCIAL_OAUTH_CLIENTS_JSON.",
        retryable: false,
        requestId: "social-oauth-config-missing",
        details: { oauthReason: "operator_oauth_app_missing", provider: "x" },
      },
    });
    const { client } = makeClient(
      () => new Response(body, { status: 503, headers: { "content-type": "application/json" } }),
    );
    const error = await client.getSession(WORKSPACE_ID, SESSION_ID).catch((caught) => caught);

    expect(error).toMatchObject({
      status: 503,
      code: "upstream_unavailable",
      retryable: false,
      correlationId: "social-oauth-config-missing",
      outcomeUnknown: false,
      details: { oauthReason: "operator_oauth_app_missing", provider: "x" },
      message:
        "X connection is not configured. An operator must add X OAuth credentials to OPENGENI_SOCIAL_OAUTH_CLIENTS_JSON. Reference: social-oauth-config-missing.",
    });
  });

  test("raw nginx 502/503/504 responses stay bounded across composer request classes", async () => {
    const draft: ComposerDraft = {
      revision: 3,
      text: "draft stays local",
      resources: [],
      model: "model-x",
      reasoningEffort: "medium",
      latencyMode: "standard",
      sourceTurnId: null,
      sourceTurnVersion: null,
      updatedAt: null,
    };
    const save: SaveComposerDraftRequest = {
      expectedRevision: 3,
      text: draft.text,
      resources: [],
      model: draft.model,
      reasoningEffort: draft.reasoningEffort,
      latencyMode: draft.latencyMode,
    };
    const operations = [
      {
        name: "draft load",
        mutation: false,
        run: async (client: OpenGeniClient) =>
          await client.getComposerDraft(WORKSPACE_ID, SESSION_ID),
      },
      {
        name: "draft save",
        mutation: true,
        run: async (client: OpenGeniClient) =>
          await client.saveComposerDraft(WORKSPACE_ID, SESSION_ID, save),
      },
      {
        name: "send",
        mutation: true,
        run: async (client: OpenGeniClient) =>
          await client.sendMessage(WORKSPACE_ID, SESSION_ID, {
            text: draft.text,
            clientEventId: "safe-send-id",
          }),
      },
      {
        name: "steer",
        mutation: true,
        run: async (client: OpenGeniClient) =>
          await client.steerMessage(WORKSPACE_ID, SESSION_ID, {
            text: draft.text,
            clientEventId: "safe-steer-id",
          }),
      },
    ];

    for (const status of [502, 503, 504]) {
      for (const operation of operations) {
        const correlationId = `edge-${status}-${operation.name.replace(" ", "-")}`;
        const html = `<html><body><h1>${status} PRIVATE-UPSTREAM-BODY</h1>${"x".repeat(32_000)}</body></html>`;
        const { client, requests } = makeClient(
          () =>
            new Response(html, {
              status,
              headers: {
                "content-type": "text/html; charset=utf-8",
                [OPENGENI_CORRELATION_HEADER]: correlationId,
              },
            }),
        );
        const error = await operation.run(client).catch((caught) => caught);

        expect(error, `${operation.name} ${status}`).toBeInstanceOf(OpenGeniApiError);
        expect(error).toMatchObject({
          status,
          code: "upstream_unavailable",
          retryable: true,
          correlationId,
          outcomeUnknown: operation.mutation,
          body: "",
        });
        expect((error as Error).message).toBe(
          `The workspace is temporarily unavailable — retry. Reference: ${correlationId}.`,
        );
        expect((error as Error).message).not.toContain("PRIVATE-UPSTREAM-BODY");
        expect(requests[0]!.headers[OPENGENI_CORRELATION_HEADER]).toMatch(/^[0-9a-f-]{36}$/);
      }
    }
  });

  test("an unexpected successful HTML mutation is outcome-unknown and body-free", async () => {
    const { client } = makeClient(
      () =>
        new Response("<html>PRIVATE SUCCESS BODY</html>", {
          status: 200,
          headers: { "content-type": "text/html", [OPENGENI_CORRELATION_HEADER]: "edge-200" },
        }),
    );
    const error = await client
      .sendMessage(WORKSPACE_ID, SESSION_ID, {
        text: "preserve me",
        clientEventId: "same-id-on-retry",
      })
      .catch((caught) => caught);

    expect(error).toMatchObject({
      status: 502,
      code: "upstream_unavailable",
      retryable: true,
      correlationId: "edge-200",
      outcomeUnknown: true,
      body: "",
    });
    expect((error as Error).message).not.toContain("PRIVATE SUCCESS BODY");
  });

  test("oversized JSON errors are discarded rather than partially retained", async () => {
    const body = JSON.stringify({ message: `PRIVATE-${"x".repeat(20_000)}` });
    const { client } = makeClient(
      () =>
        new Response(body, {
          status: 503,
          headers: { "content-type": "application/json", "content-length": String(body.length) },
        }),
    );
    const error = await client.getSession(WORKSPACE_ID, SESSION_ID).catch((caught) => caught);
    expect(error).toMatchObject({ status: 503, body: "", retryable: true });
    expect((error as Error).message).not.toContain("PRIVATE");
    expect((error as Error).message.length).toBeLessThan(256);
  });

  test("strict JSON and void requests fail closed when the API response contract differs", async () => {
    const mismatchHeaders = { [OPENGENI_API_CONTRACT_HEADER]: "future-contract" };
    const jsonClient = makeClient(
      () => new Response(JSON.stringify({ id: SESSION_ID }), { headers: mismatchHeaders }),
      STRICT,
    ).client;
    await expect(jsonClient.getSession(WORKSPACE_ID, SESSION_ID)).rejects.toEqual(
      expect.objectContaining({
        name: "OpenGeniApiContractMismatchError",
        expected: OPENGENI_API_CONTRACT_REVISION,
        actual: "future-contract",
      }),
    );

    const voidClient = makeClient(
      () => new Response(null, { status: 204, headers: mismatchHeaders }),
      STRICT,
    ).client;
    await expect(voidClient.clearSessionContext(WORKSPACE_ID, SESSION_ID)).rejects.toBeInstanceOf(
      OpenGeniApiContractMismatchError,
    );
  });

  test("strict client bootstrap validates its payload contract even if a proxy strips the header", async () => {
    const { client } = makeClient(
      () => jsonResponse({ apiContractRevision: "future-contract" }),
      STRICT,
    );
    await expect(client.getClientConfig()).rejects.toMatchObject({
      name: "OpenGeniApiContractMismatchError",
      expected: OPENGENI_API_CONTRACT_REVISION,
      actual: "future-contract",
    });
  });

  test("a server-side API key client keeps working across additive contract revisions", async () => {
    const mismatchHeaders = { [OPENGENI_API_CONTRACT_HEADER]: "future-contract" };
    const { client, requests } = makeClient((request) =>
      request.url.endsWith("/v1/config/client")
        ? new Response(JSON.stringify({ apiContractRevision: "future-contract" }), {
            headers: { "content-type": "application/json", ...mismatchHeaders },
          })
        : request.method === "GET"
          ? new Response(JSON.stringify({ id: SESSION_ID }), {
              headers: { "content-type": "application/json", ...mismatchHeaders },
            })
          : new Response(null, { status: 204, headers: mismatchHeaders }),
    );
    expect((await client.getClientConfig()).apiContractRevision).toBe("future-contract");
    expect(await client.getSession(WORKSPACE_ID, SESSION_ID)).toMatchObject({ id: SESSION_ID });
    await client.clearSessionContext(WORKSPACE_ID, SESSION_ID);
    // It still states its own revision so the API can refuse a truly breaking one.
    expect(requests.at(-1)!.headers[OPENGENI_API_CONTRACT_HEADER]).toBe(
      OPENGENI_API_CONTRACT_REVISION,
    );
  });

  test("a browser client without an API key defaults to strict", async () => {
    const globals = globalThis as { window?: unknown; document?: unknown };
    const previous = { window: globals.window, document: globals.document };
    globals.window = {};
    globals.document = {};
    try {
      const { fetch } = recordingFetch(() =>
        jsonResponse({ apiContractRevision: "future-contract" }),
      );
      const browser = new OpenGeniClient({ baseUrl: "https://api.example.test", fetch });
      await expect(browser.getClientConfig()).rejects.toBeInstanceOf(
        OpenGeniApiContractMismatchError,
      );
      const keyed = new OpenGeniClient({
        baseUrl: "https://api.example.test",
        apiKey: "delegated-token",
        fetch,
      });
      expect((await keyed.getClientConfig()).apiContractRevision).toBe("future-contract");
    } finally {
      globals.window = previous.window;
      globals.document = previous.document;
    }
  });

  test("merges extra headers from a header factory", async () => {
    const { fetch, requests } = recordingFetch(() => jsonResponse([]));
    const client = new OpenGeniClient({
      baseUrl: "https://api.example.test",
      apiKey: "og_test_key",
      headers: () => ({ "x-request-id": "rid-1" }),
      fetch,
    });
    await client.listSessions(WORKSPACE_ID, { limit: 5 });
    expect(requests[0]!.url).toBe(
      `https://api.example.test/v1/workspaces/${WORKSPACE_ID}/sessions?limit=5`,
    );
    expect(requests[0]!.headers["x-request-id"]).toBe("rid-1");
    expect(requests[0]!.headers.authorization).toBe("Bearer og_test_key");
  });

  test("requires a dedicated attention-filter receipt and forwards complete totals", async () => {
    const old = makeClient(() =>
      jsonResponse({ pinned: [], sessions: [], nextCursor: null, filtersApplied: true }),
    );
    await expect(
      old.client.listSessionSummaryPage(WORKSPACE_ID, { needsYouOnly: true }),
    ).rejects.toThrow("attention session filtering");
    await expect(
      old.client.listSessionSummaryPage(WORKSPACE_ID, {
        parentSessionId: null,
        includeTotals: true,
      }),
    ).rejects.toThrow("complete session totals");
    const totals = { needsYouCount: 12, groups: [] };
    const { client, requests } = makeClient(() =>
      jsonResponse({
        pinned: [],
        sessions: [],
        nextCursor: null,
        filtersApplied: true,
        needsYouOnly: true,
        totals,
      }),
    );
    expect(
      (
        await client.listSessionSummaryPage(WORKSPACE_ID, {
          parentSessionId: null,
          includeTotals: true,
          needsYouOnly: true,
        })
      ).totals,
    ).toEqual(totals);
    expect(requests[0]!.url).toContain("includeTotals=true");
    expect(requests[0]!.url).toContain("needsYouOnly=true");
  });

  test("reads counts in place of totals, and totals from servers without counts", async () => {
    const id = "00000000-0000-4000-8000-000000000001";
    const page = { pinned: [], sessions: [], nextCursor: null, projection: "summary" };
    const root = { parentSessionId: null, includeTotals: true, treeStats: "children" as const };
    const counts = { after: "now", hiddenSites: "", trees: [], changed: [], gone: [] };
    const { client, requests } = makeClient(() => jsonResponse({ ...page, counts }));
    const named = { after: "2026-01-01T00:00:00Z", changed: [id], trees: [id] };
    for (const request of ["all" as const, named, { ...named, changed: [], trees: [] }])
      expect(
        (await client.listSessionSummaryPage(WORKSPACE_ID, { ...root, counts: request })).counts,
      ).toEqual(counts);
    const asked = requests.map(({ url }) =>
      Object.fromEntries(
        [...new URL(url).searchParams].filter(([name]) => /^(counts|treeStats)/.test(name)),
      ),
    );
    expect(asked).toEqual([
      { counts: "all", treeStats: "children" },
      {
        counts: "changed",
        countsAfter: named.after,
        countsChanged: id,
        countsTrees: id,
        treeStats: "children",
      },
      { counts: "changed", countsAfter: named.after, treeStats: "children" },
    ]);
    const totals = { needsYouCount: 0, groups: [] };
    const old = makeClient(() => jsonResponse({ ...page, totals }));
    expect(
      await old.client.listSessionSummaryPage(WORKSPACE_ID, { ...root, counts: "all" }),
    ).toMatchObject({ totals });
    const neither = makeClient(() => jsonResponse(page));
    await expect(
      neither.client.listSessionSummaryPage(WORKSPACE_ID, { ...root, counts: "all" }),
    ).rejects.toThrow("complete session totals");
  });

  test("selects sessions by id only on servers that acknowledge the selection", async () => {
    const ids = [crypto.randomUUID(), crypto.randomUUID()];
    const old = makeClient(() =>
      jsonResponse({ pinned: [], sessions: [], nextCursor: null, filtersApplied: true }),
    );
    await expect(
      old.client.listSessionSummaryPage(WORKSPACE_ID, { sessionIds: ids }),
    ).rejects.toThrow("session id filtering");
    const latestTurn = {
      id: ids[1]!,
      status: "completed" as const,
      startedAt: null,
      finishedAt: null,
    };
    const { client, requests } = makeClient(() =>
      jsonResponse({
        projection: "summary",
        pinned: [],
        sessions: [{ id: ids[0], latestTurn }],
        nextCursor: null,
        filtersApplied: true,
        sessionIdsApplied: true,
      }),
    );
    const page = await client.listSessionSummaryPage(WORKSPACE_ID, {
      sessionIds: ids,
      includePinned: false,
    });
    expect(page.sessions[0]!.latestTurn).toEqual(latestTurn);
    const url = new URL(requests[0]!.url);
    expect(url.searchParams.get("sessionIds")).toBe(ids.join(","));
    expect(url.searchParams.get("projection")).toBe("summary");
    // An empty selection matches nothing without a request.
    expect(await client.listSessionSummaryPage(WORKSPACE_ID, { sessionIds: [] })).toMatchObject({
      projection: "summary",
      sessions: [],
      nextCursor: null,
    });
    expect(requests).toHaveLength(1);
  });

  test("reads the newest chats of many projects and says when the server cannot", async () => {
    const ids = Array.from({ length: 41 }, () => crypto.randomUUID());
    const { client, requests } = makeClient((request) =>
      jsonResponse({
        available: true,
        projects: new URL(request.url).searchParams
          .get("channelIds")!
          .split(",")
          .map((channelId) => ({ channelId, sessions: [], nextCursor: null })),
      }),
    );
    const read = await client.listProjectChats(WORKSPACE_ID, {
      channelIds: [...ids, ids[0]!, ids[1]!.toUpperCase()],
      limit: 4,
    });
    expect(read.available).toBe(true);
    expect(read.projects.map((project) => project.channelId)).toEqual(ids);
    expect(
      requests.map((request) => {
        const { pathname, searchParams } = new URL(request.url);
        return [pathname, searchParams.get("view"), searchParams.get("limit")];
      }),
    ).toEqual([
      [`/v1/workspaces/${WORKSPACE_ID}/sessions`, "project_chats", "4"],
      [`/v1/workspaces/${WORKSPACE_ID}/sessions`, "project_chats", "4"],
    ]);
    // Asking for no projects needs no request.
    expect(await client.listProjectChats(WORKSPACE_ID, { channelIds: [] })).toEqual({
      available: true,
      projects: [],
    });
    expect(requests).toHaveLength(2);
    // An older server returns its plain list; a newer one may not be ready yet.
    for (const reply of [[{ id: ids[0] }], { available: false, projects: [] }]) {
      const other = makeClient(() => jsonResponse(reply));
      expect(await other.client.listProjectChats(WORKSPACE_ID, { channelIds: ids })).toEqual({
        available: false,
        projects: [],
      });
      expect(other.requests).toHaveLength(1);
    }
  });

  test("compact session pages retain cursors and filters across a rolling API upgrade", async () => {
    const { client, requests } = makeClient(() =>
      jsonResponse({
        pinned: [],
        sessions: [],
        nextCursor: "next-page",
        filtersApplied: true,
        sortBy: "name",
      }),
    );
    expect(
      await client.listSessionSummaryPage(WORKSPACE_ID, { channelId: null, sortBy: "name" }),
    ).toEqual({
      projection: "summary",
      pinned: [],
      sessions: [],
      nextCursor: "next-page",
      filtersApplied: true,
      sortBy: "name",
    });
    expect(new URL(requests[0]!.url).searchParams.get("projection")).toBe("summary");
    const older = makeClient(() => jsonResponse([])).client;
    await expect(older.listSessionSummaryPage(WORKSPACE_ID, { cursor: "opaque" })).rejects.toThrow(
      "stable session-page cursors",
    );
    await expect(older.listSessionSummaryPage(WORKSPACE_ID, { channelId: null })).rejects.toThrow(
      "filtered session lists",
    );
    const summaryServer = makeClient(() =>
      jsonResponse({ projection: "summary", pinned: [], sessions: [], nextCursor: null }),
    ).client;
    await expect(summaryServer.listSessionPage(WORKSPACE_ID)).rejects.toThrow(
      "full session details",
    );
    expect((await summaryServer.listSessionSummaryPage(WORKSPACE_ID)).projection).toBe("summary");
  });

  test("listSessions stays array-shaped while listSessionPage adds pin cursors", async () => {
    const { client, requests } = makeClient((request) =>
      request.url.includes("view=page")
        ? jsonResponse({
            pinned: [],
            sessions: [],
            nextCursor: null,
            ...(request.url.includes("channelId=") || request.url.includes("createdBySubjectId=")
              ? { filtersApplied: true }
              : {}),
          })
        : jsonResponse([]),
    );
    await client.listSessions(WORKSPACE_ID, { limit: 5, parentSessionId: null });
    await client.listSessions(WORKSPACE_ID, { parentSessionId: SESSION_ID });
    await client.listSessionPage(WORKSPACE_ID, {
      limit: 7,
      cursor: "opaque-cursor",
      search: "  pinned work  ",
    });
    await client.listSessionPage(WORKSPACE_ID, { pinsOnly: true });
    await client.listSessionPage(WORKSPACE_ID, {
      channelId: null,
      createdBy: { kind: "subject", subjectId: "user:ada" },
      updatedFrom: "2026-09-04T00:00:00.000Z",
      updatedBefore: "2026-09-05T00:00:00.000Z",
    });
    await client.getSessionLineage(WORKSPACE_ID, SESSION_ID);
    await client.listSessionPage(WORKSPACE_ID, {
      createdBy: { subjectId: "api_key:key-1" },
    });
    expect(requests[0]!.url).toBe(
      `https://api.example.test/v1/workspaces/${WORKSPACE_ID}/sessions?limit=5&parentSessionId=null`,
    );
    expect(requests[1]!.url).toBe(
      `https://api.example.test/v1/workspaces/${WORKSPACE_ID}/sessions?parentSessionId=${SESSION_ID}`,
    );
    expect(requests[2]!.url).toBe(
      `https://api.example.test/v1/workspaces/${WORKSPACE_ID}/sessions?view=page&limit=7&cursor=opaque-cursor&search=pinned+work`,
    );
    expect(requests[3]!.url).toBe(
      `https://api.example.test/v1/workspaces/${WORKSPACE_ID}/sessions?view=page&pinsOnly=true`,
    );
    expect(requests[4]!.url).toBe(
      `https://api.example.test/v1/workspaces/${WORKSPACE_ID}/sessions?view=page&channelId=null&createdByKind=subject&createdBySubjectId=user%3Aada&updatedFrom=2026-09-04T00%3A00%3A00.000Z&updatedBefore=2026-09-05T00%3A00%3A00.000Z`,
    );
    expect(requests[5]!.url).toBe(
      `https://api.example.test/v1/workspaces/${WORKSPACE_ID}/sessions/${SESSION_ID}/lineage`,
    );
    // Without a kind, every session the subject created, whichever kind it was frozen as.
    expect(requests[6]!.url).toBe(
      `https://api.example.test/v1/workspaces/${WORKSPACE_ID}/sessions?view=page&createdBySubjectId=api_key%3Akey-1`,
    );
  });

  test("can request ordinary pages without repeatedly hydrating pinned details", async () => {
    const { client, requests } = makeClient(() =>
      jsonResponse({ pinned: [], sessions: [], nextCursor: null }),
    );
    await client.listSessionPage(WORKSPACE_ID, { limit: 4, includePinned: false });
    expect(requests[0]!.url).toBe(
      `https://api.example.test/v1/workspaces/${WORKSPACE_ID}/sessions?view=page&limit=4&includePinned=false`,
    );
  });

  test("lists compact topology roots, children, and scoped discovery through the dedicated endpoint", async () => {
    const { client, requests } = makeClient(() =>
      jsonResponse({ sessions: [], total: 0, hasMore: false, nextCursor: null }),
    );
    await client.listAgentTopology(WORKSPACE_ID, { limit: 25, parentSessionId: null });
    await client.listAgentTopology(WORKSPACE_ID, {
      limit: 10,
      parentSessionId: SESSION_ID,
      cursor: "opaque",
    });
    await client.listAgentTopology(WORKSPACE_ID, {
      rootSessionId: SESSION_ID,
      query: "  rollout  ",
      statuses: ["running", "requires_action"],
      activeOnly: true,
      recentHours: 24,
      claimLimit: 3,
    });
    await client.listAgentTopology(WORKSPACE_ID, {
      subject: {
        namespace: "github",
        type: "pull_request",
        canonicalKey: "cloudgeni-ai/opengeni#384",
      },
    });
    await client.listAgentTopology(WORKSPACE_ID, { search: "  rollout  " });
    await expect(
      client.listAgentTopology(WORKSPACE_ID, {
        query: "rollout",
        subject: {
          namespace: "github",
          type: "pull_request",
          canonicalKey: "cloudgeni-ai/opengeni#384",
        },
      }),
    ).rejects.toThrow("query cannot be combined with an exact subject");
    expect(requests.map((request) => request.url)).toEqual([
      `https://api.example.test/v1/workspaces/${WORKSPACE_ID}/agent-topology?limit=25&parentSessionId=null`,
      `https://api.example.test/v1/workspaces/${WORKSPACE_ID}/agent-topology?limit=10&parentSessionId=${SESSION_ID}&cursor=opaque`,
      `https://api.example.test/v1/workspaces/${WORKSPACE_ID}/agent-topology?rootSessionId=${SESSION_ID}&query=rollout&statuses=running%2Crequires_action&activeOnly=true&recentHours=24&claimLimit=3`,
      `https://api.example.test/v1/workspaces/${WORKSPACE_ID}/agent-topology?subjectNamespace=github&subjectType=pull_request&subjectKey=cloudgeni-ai%2Fopengeni%23384`,
      `https://api.example.test/v1/workspaces/${WORKSPACE_ID}/agent-topology?query=rollout`,
    ]);
  });

  test("listSessionPage falls back to an older server's array endpoint", async () => {
    const legacy = [
      { id: SESSION_ID, workspaceId: WORKSPACE_ID },
    ] as unknown as import("../src/types").Session[];
    const { client, requests } = makeClient(() => jsonResponse(legacy));
    await expect(client.listSessionPage(WORKSPACE_ID, { limit: 5 })).resolves.toEqual({
      pinned: [],
      sessions: legacy,
      nextCursor: null,
    });
    expect(requests.map((request) => request.url)).toEqual([
      `https://api.example.test/v1/workspaces/${WORKSPACE_ID}/sessions?view=page&limit=5`,
    ]);
    await expect(
      client.listSessionPage(WORKSPACE_ID, { cursor: "unsupported-on-legacy" }),
    ).rejects.toThrow("does not support stable session-page cursors");
    await expect(
      client.listSessionPage(WORKSPACE_ID, { search: "unsupported-on-legacy" }),
    ).rejects.toThrow("does not support session search");
    await expect(
      client.listSessions(WORKSPACE_ID, { search: "unsupported-on-legacy" }),
    ).rejects.toThrow("does not support session search");
    await expect(client.listSessionPage(WORKSPACE_ID, { pinsOnly: true })).rejects.toThrow(
      "does not support pins-only session lists",
    );
    await expect(client.listSessionPage(WORKSPACE_ID, { channelId: null })).rejects.toThrow(
      "does not support filtered session lists",
    );
  });

  test("filtered session pages fail closed when an older page response lacks filter support", async () => {
    const { client } = makeClient(() =>
      jsonResponse({ pinned: [], sessions: [], nextCursor: null }),
    );
    await expect(
      client.listSessionPage(WORKSPACE_ID, {
        createdBy: { kind: "subject", subjectId: "user:ada" },
      }),
    ).rejects.toThrow("does not support filtered session lists");
  });

  test("App-filtered lists require explicit server support, including with other filters", async () => {
    const old = makeClient(() =>
      jsonResponse({ pinned: [], sessions: [], nextCursor: null, filtersApplied: true }),
    );
    await expect(
      old.client.listSessions(WORKSPACE_ID, { originSiteId: SESSION_ID }),
    ).rejects.toThrow("does not support app-filtered session lists");
    await expect(
      old.client.listSessionPage(WORKSPACE_ID, { originSiteId: SESSION_ID, channelId: null }),
    ).rejects.toThrow("does not support app-filtered session lists");
    const modern = makeClient(() =>
      jsonResponse({
        pinned: [],
        sessions: [],
        nextCursor: null,
        filtersApplied: true,
        originSiteId: SESSION_ID,
      }),
    );
    await expect(
      modern.client.listSessions(WORKSPACE_ID, { originSiteId: SESSION_ID }),
    ).resolves.toEqual([]);
    expect(modern.requests[0]!.url).toContain(`originSiteId=${SESSION_ID}`);
    expect(modern.requests[0]!.url).toContain("view=page");
    await expect(
      modern.client.listSessionPage(WORKSPACE_ID, { originSiteId: "current" }),
    ).resolves.toMatchObject({ originSiteId: SESSION_ID });
  });

  test("rails can include app conversations or receive them as app rows", async () => {
    const siteGroups = [
      {
        siteId: SESSION_ID,
        channelId: null,
        title: "Analytics",
        conversations: 2,
        updatedAt: "2026-10-22T12:00:00.000Z",
        createdAt: "2026-10-22T11:00:00.000Z",
        total: 2,
        attention: 0,
        attentionSince: null,
        failed: 0,
        active: 0,
        queued: 0,
        waiting: 0,
        unread: 0,
        activeWork: 0,
      },
    ];
    const { client, requests } = makeClient(() =>
      jsonResponse({
        pinned: [],
        sessions: [],
        nextCursor: null,
        filtersApplied: true,
        siteConversations: "group",
        siteGroups,
      }),
    );
    await expect(
      client.listSessionPage(WORKSPACE_ID, { parentSessionId: null, siteConversations: "group" }),
    ).resolves.toMatchObject({ siteConversations: "group", siteGroups });
    expect(requests[0]!.url).toContain("siteConversations=group");
    await client.listSessionPage(WORKSPACE_ID, { pinsOnly: true, siteConversations: "include" });
    expect(requests[1]!.url).toContain("siteConversations=include");
    await client.listSessionPage(WORKSPACE_ID, {});
    expect(requests[2]!.url).not.toContain("siteConversations");
  });

  test("folded automation runs and the automation filter go to the server; an unconfirmed filter fails", async () => {
    const { client, requests } = makeClient(() =>
      jsonResponse({
        pinned: [],
        sessions: [],
        nextCursor: null,
        filtersApplied: true,
        scheduledRuns: "group",
        scheduledTaskId: "reviewer",
      }),
    );
    await expect(
      client.listSessionPage(WORKSPACE_ID, { parentSessionId: null, scheduledRuns: "group" }),
    ).resolves.toMatchObject({ scheduledRuns: "group" });
    expect(requests[0]!.url).toContain("scheduledRuns=group");
    await client.listSessionSummaryPage(WORKSPACE_ID, { scheduledTaskId: "reviewer" });
    expect(requests[1]!.url).toContain("scheduledTaskId=reviewer");
    await client.listSessionPage(WORKSPACE_ID, {});
    expect(requests[2]!.url).not.toContain("scheduledRuns");
    expect(requests[2]!.url).not.toContain("scheduledTaskId");

    // An older server ignores the filter and would list every session.
    const old = makeClient(() =>
      jsonResponse({ pinned: [], sessions: [], nextCursor: null, filtersApplied: true }),
    );
    await expect(
      old.client.listSessionPage(WORKSPACE_ID, { scheduledTaskId: "reviewer" }),
    ).rejects.toThrow("automation-filtered");
    // Folding is opt-in: without its receipt the page is an ordinary one.
    await expect(
      old.client.listSessionPage(WORKSPACE_ID, { scheduledRuns: "group" }),
    ).resolves.toMatchObject({ sessions: [] });
  });

  test("App access lists fail closed on older servers and owner management uses native routes", async () => {
    const old = makeClient(() =>
      jsonResponse({ pinned: [], sessions: [], nextCursor: null, filtersApplied: true }),
    );
    await expect(
      old.client.listSessionPage(WORKSPACE_ID, { siteAccessId: SESSION_ID }),
    ).rejects.toThrow("app access-filtered");
    const modern = makeClient(() =>
      jsonResponse({
        pinned: [],
        sessions: [],
        nextCursor: null,
        filtersApplied: true,
        siteAccessId: SESSION_ID,
      }),
    );
    await expect(
      modern.client.listSessionPage(WORKSPACE_ID, { siteAccessId: "current" }),
    ).resolves.toMatchObject({ siteAccessId: SESSION_ID });
    expect(modern.requests[0]!.url).toContain("siteAccessId=current");
    await modern.client.setSiteSessionAccess(WORKSPACE_ID, SESSION_ID, SESSION_ID, true);
    await modern.client.setSiteSessionAccess(WORKSPACE_ID, SESSION_ID, SESSION_ID, false);
    await modern.client.listSiteSessionAccess(WORKSPACE_ID, SESSION_ID);
    expect(modern.requests.slice(1).map((request) => request.method)).toEqual([
      "PUT",
      "DELETE",
      "GET",
    ]);
    expect(modern.requests[1]!.url).toContain(
      `/published-artifacts/${SESSION_ID}/session-access/${SESSION_ID}`,
    );
  });

  test("listSessionPage types only an expired snapshot cursor as recoverable", async () => {
    const expired = makeClient(() => new Response("snapshot expired", { status: 410 })).client;
    const unavailable = makeClient(
      () => new Response("temporarily unavailable", { status: 500 }),
    ).client;
    const invalid = makeClient(() => new Response("cursor invalid", { status: 400 })).client;

    const expiredError = await expired
      .listSessionPage(WORKSPACE_ID, { cursor: "expired" })
      .catch((error: unknown) => error);
    expect(expiredError).toBeInstanceOf(OpenGeniSessionListCursorError);
    expect(expiredError).toMatchObject({ status: 410, body: "" });

    const invalidError = await invalid
      .listSessionPage(WORKSPACE_ID, { cursor: "tampered" })
      .catch((error: unknown) => error);
    expect(invalidError).toBeInstanceOf(OpenGeniApiError);
    expect(invalidError).not.toBeInstanceOf(OpenGeniSessionListCursorError);
    expect(invalidError).toMatchObject({ status: 400, body: "" });

    const unavailableError = await unavailable
      .listSessionPage(WORKSPACE_ID, { cursor: "still-valid" })
      .catch((error: unknown) => error);
    expect(unavailableError).toBeInstanceOf(OpenGeniApiError);
    expect(unavailableError).not.toBeInstanceOf(OpenGeniSessionListCursorError);
    expect(unavailableError).toMatchObject({ status: 500, body: "" });
  });

  test("listSessions search flattens the pin-aware page without losing section order", async () => {
    const pinned = { id: "pinned" } as unknown as import("../src/types").Session;
    const ordinary = { id: "ordinary" } as unknown as import("../src/types").Session;
    const { client, requests } = makeClient(() =>
      jsonResponse({ pinned: [pinned], sessions: [ordinary], nextCursor: "next" }),
    );

    await expect(client.listSessions(WORKSPACE_ID, { search: "  exact match  " })).resolves.toEqual(
      [pinned, ordinary],
    );
    expect(requests[0]!.url).toBe(
      `https://api.example.test/v1/workspaces/${WORKSPACE_ID}/sessions?view=page&search=exact+match`,
    );
  });

  test("workspace-control list exposes truthful continuation metadata", async () => {
    const event = {
      id: "33333333-3333-4333-8333-333333333333",
      workspaceId: WORKSPACE_ID,
      sequence: 7,
      revision: 7,
      type: "workspace.control.changed" as const,
      scope: "workspace" as const,
      rootSessionId: null,
      action: "pause" as const,
      automatic: false,
      reason: null,
      actor: "operator",
      occurredAt: new Date().toISOString(),
    };
    const body = JSON.stringify([event]);
    const { client, requests } = makeClient(
      () =>
        new Response(body, {
          headers: {
            "Content-Type": "application/json",
            "X-OpenGeni-Page-Bytes": String(new TextEncoder().encode(body).byteLength),
            "X-OpenGeni-Page-Truncated": "true",
            "X-OpenGeni-Next-After": "7",
          },
        }),
    );

    await expect(
      client.listWorkspaceControlEvents(WORKSPACE_ID, { after: 3, limit: 1 }),
    ).resolves.toEqual([event]);
    await expect(
      client.listWorkspaceControlEventPage(WORKSPACE_ID, { after: 3, limit: 1 }),
    ).resolves.toEqual({
      events: [event],
      bytes: new TextEncoder().encode(body).byteLength,
      truncated: true,
      nextAfter: 7,
    });
    expect(requests[0]!.url).toBe(
      `https://api.example.test/v1/workspaces/${WORKSPACE_ID}/control-events?after=3&limit=1`,
    );
    expect(requests[1]!.url).toBe(requests[0]!.url);
  });
  test("streamEvents consumes the SSE endpoint end to end through fetch", async () => {
    const wire = [makeEvent(1), makeEvent(2)].map(sseBlock).join("");
    const { client, requests } = makeClient((request) => {
      if (request.url.includes("/events/stream")) {
        return new Response(wire, {
          status: 200,
          headers: { "Content-Type": "text/event-stream" },
        });
      }
      throw new Error(`unexpected request: ${request.url}`);
    });
    const events = await collect(
      client.streamEvents(WORKSPACE_ID, SESSION_ID, { reconnect: false }),
    );
    expect(events.map((event) => event.sequence)).toEqual([1, 2]);
    expect(requests[0]!.url).toBe(
      `https://api.example.test/v1/workspaces/${WORKSPACE_ID}/sessions/${SESSION_ID}/events/stream?after=0`,
    );
    expect(requests[0]!.headers.accept).toBe("text/event-stream");
    expect(requests[0]!.headers.authorization).toBe("Bearer og_test_key");
  });

  test("openEventStream rejects non-2xx responses with OpenGeniApiError", async () => {
    const { client } = makeClient(() => new Response("no access", { status: 403 }));
    await expect(client.openEventStream(WORKSPACE_ID, SESSION_ID)).rejects.toMatchObject({
      status: 403,
    });
  });

  test("video generation uses typed control endpoints and mints playback without fetching bytes", async () => {
    const artifactId = "55555555-5555-4555-8555-555555555555";
    const operationId = "66666666-6666-4666-8666-666666666666";
    const policy = {
      schemaVersion: 1 as const,
      revision: 2,
      fundingSource: "opengeni_credits" as const,
      enabledModelIds: ["bytedance/seedance-2.5"],
      defaultModelId: "bytedance/seedance-2.5",
    };
    const model = {
      modelId: "bytedance/seedance-2.5",
      label: "Seedance 2.5",
      providerLabel: "ByteDance",
      sourceModes: ["text"],
      resolutions: ["480p", "720p"],
      aspectRatios: ["16:9"],
      duration: { minSeconds: 4, maxSeconds: 12, stepSeconds: 1 },
      supportsAudio: true,
    } satisfies VideoGenerationModelCapability;
    const settings = {
      schemaVersion: 1 as const,
      policy,
      fundingOptions: [
        {
          source: "opengeni_credits" as const,
          label: "Opengeni",
          description: "Uses Opengeni credits.",
          available: true,
          unavailableReason: null,
        },
        {
          source: "workspace_gateway" as const,
          label: "Your Gateway",
          description: "Uses your workspace Gateway key.",
          available: false,
          unavailableReason: "Connect a Gateway key.",
        },
      ],
      availableModels: [model],
      capabilities: {
        schemaVersion: 1 as const,
        capabilityRevision: "revision-1",
        defaultModelId: model.modelId,
        models: [model],
      },
    } satisfies WorkspaceVideoGenerationSettings;
    const operation = {
      schemaVersion: 1 as const,
      operationId,
      modelId: model.modelId,
      status: "accepted" as const,
      createdAt: "2026-08-10T10:00:00.000Z",
      updatedAt: "2026-08-10T10:00:01.000Z",
      terminal: null,
    };
    const playback = {
      schemaVersion: 1 as const,
      artifactId,
      url: "https://storage.example.test/video.mp4?signature=opaque",
      expiresAt: "2026-08-10T10:05:00.000Z",
      contentType: "video/mp4" as const,
      sizeBytes: 2_000_000,
      sha256: "a".repeat(64),
      acceptRanges: "bytes" as const,
    };
    const { client, requests } = makeClient((request) => {
      if (request.url.endsWith("/video-generation")) return jsonResponse(settings);
      if (request.url.endsWith("/video-generation/policy")) return jsonResponse(policy);
      if (request.url.endsWith(`/video-generation/operations/${operationId}`)) {
        return jsonResponse(operation);
      }
      if (request.url.endsWith(`/artifacts/${artifactId}/playback-source`)) {
        return jsonResponse(playback);
      }
      throw new Error(`unexpected request: ${request.url}`);
    });

    expect(await client.getVideoGenerationSettings(WORKSPACE_ID)).toEqual(settings);
    expect(
      await client.updateVideoGenerationPolicy(WORKSPACE_ID, {
        expectedRevision: 1,
        fundingSource: "opengeni_credits",
        enabledModelIds: [model.modelId],
        defaultModelId: model.modelId,
      }),
    ).toEqual(policy);
    expect(await client.getVideoGenerationOperation(WORKSPACE_ID, operationId)).toEqual(operation);
    expect(await client.createVideoArtifactPlaybackSource(WORKSPACE_ID, artifactId)).toEqual(
      playback,
    );
    expect(requests.map((request) => request.method)).toEqual(["GET", "PUT", "GET", "POST"]);
    expect(JSON.parse(requests[1]!.body!)).toEqual({
      expectedRevision: 1,
      fundingSource: "opengeni_credits",
      enabledModelIds: [model.modelId],
      defaultModelId: model.modelId,
    });
    expect(requests).toHaveLength(4);
  });

  test("both raw SSE transports reject contract skew without entering reconnect loops", async () => {
    const { client } = makeClient(
      () =>
        new Response("", {
          headers: {
            "Content-Type": "text/event-stream",
            [OPENGENI_API_CONTRACT_HEADER]: "future-contract",
          },
        }),
      STRICT,
    );
    await expect(client.openEventStream(WORKSPACE_ID, SESSION_ID)).rejects.toBeInstanceOf(
      OpenGeniApiContractMismatchError,
    );
    await expect(client.openWorkspaceControlEventStream(WORKSPACE_ID)).rejects.toBeInstanceOf(
      OpenGeniApiContractMismatchError,
    );
  });
});

test("filters schedules by session on the server", async () => {
  const { fetch, requests } = recordingFetch(() => Response.json([]));
  const client = new OpenGeniClient({ baseUrl: "https://example.com", fetch });
  await client.listScheduledTasks(WORKSPACE_ID, { sessionId: SESSION_ID, limit: 10, offset: 20 });
  const url = new URL(requests[0]!.url);
  expect(url.searchParams.get("sessionId")).toBe(SESSION_ID);
  expect(url.searchParams.get("limit")).toBe("10");
  expect(url.searchParams.get("offset")).toBe("20");
});

test("sets a workspace duration timer through the public endpoint", async () => {
  const { client, requests } = makeClient(() => jsonResponse({ ok: true }));
  const request = {
    action: "set" as const,
    pauseInSeconds: 1800,
    pauseForSeconds: 7200,
    clientEventId: "timer-save",
    expectedRevision: 7,
  };
  expect(await client.setWorkspacePauseTimer(WORKSPACE_ID, request)).toEqual({ ok: true });
  expect(requests[0]!.url).toEndWith(`/v1/workspaces/${WORKSPACE_ID}/pause-timer`);
  expect(requests[0]!.method).toBe("POST");
  expect(JSON.parse(requests[0]!.body!)).toEqual(request);
});

test("Claude account disconnects send JSON for scoped browser mutation guards", async () => {
  const { client, requests } = makeClient(() => jsonResponse({ disconnected: true }));
  await client.disconnectClaudeSubscriptionAccount(
    WORKSPACE_ID,
    "11111111-1111-4111-8111-111111111111",
  );
  await client.disconnectOrganizationClaudeSubscriptionAccount(
    "22222222-2222-4222-8222-222222222222",
    "11111111-1111-4111-8111-111111111111",
  );
  expect(requests).toHaveLength(2);
  for (const request of requests) {
    expect(request.method).toBe("DELETE");
    expect(request.headers["content-type"]).toBe("application/json");
    expect(request.body).toBe("{}");
  }
});

test("bodiless browser-guarded mutations still send JSON", async () => {
  const organizationId = "22222222-2222-4222-8222-222222222222";
  const { client, requests } = makeClient((request) =>
    request.method === "POST"
      ? jsonResponse({
          userCode: "ABCD-EFGH",
          verificationUri: "https://auth.example.test/codex/device",
          intervalSeconds: 5,
          state: "signed",
        })
      : new Response(null, { status: 204 }),
  );
  await client.codexConnectStart(WORKSPACE_ID);
  await client.deleteOrganizationMcpConnection(
    organizationId,
    "11111111-1111-4111-8111-111111111111",
  );
  await client.revokePersonalApiKey(organizationId, "33333333-3333-4333-8333-333333333333");
  expect(requests.map((request) => request.method)).toEqual(["POST", "DELETE", "DELETE"]);
  for (const request of requests) {
    expect(request.headers["content-type"]).toBe("application/json");
    expect(request.body).toBe("{}");
  }
});
