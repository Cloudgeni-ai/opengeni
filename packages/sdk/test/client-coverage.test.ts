import { describe, expect, test } from "bun:test";
import { OpenGeniClient } from "../src/artifact-client";
import { OpenGeniEmbeddingClient } from "../src/embedding-client";
import { OpenGeniApiError, OpenGeniSecureContextRequiredError } from "../src/errors";
import type { AccessContext, AccessCredential, Workspace } from "../src/index";
import {
  OPENGENI_API_CONTRACT_REVISION,
  OPENGENI_CORRELATION_HEADER,
  RETAINED_OUTPUT_MAX_PAGE_BYTES,
  type ConnectionMetadata,
  type SessionTurn,
} from "../src/types";
import { makeEvent, SESSION_ID, WORKSPACE_ID } from "./helpers";

const ENVIRONMENT_ID = "33333333-3333-4333-8333-333333333333";
const TASK_ID = "44444444-4444-4444-8444-444444444444";
const SANDBOX_ID = "44444444-4444-4444-8444-444444444445";
const FILE_ID = "55555555-5555-4555-8555-555555555555";
const UPLOAD_ID = "66666666-6666-4666-8666-666666666666";
const BASE_ID = "77777777-7777-4777-8777-777777777777";
const DOCUMENT_ID = "88888888-8888-4888-8888-888888888888";
const TURN_A = "99999999-9999-4999-8999-999999999991";
const TURN_B = "99999999-9999-4999-8999-999999999992";

test("workspace-only file reads use a distinct route that older APIs reject", async () => {
  const requests: string[] = [];
  const client = new OpenGeniEmbeddingClient({
    baseUrl: "https://api.example.test",
    apiKey: "dummy",
    fetch: async (input) => {
      requests.push(String(input));
      return Response.json({ content: "", encoding: "base64", sizeBytes: 0 });
    },
  });
  await client.fsRead(WORKSPACE_ID, SESSION_ID, { path: "a", workspaceOnly: true });
  await client.fsRead(WORKSPACE_ID, SESSION_ID, { path: "a" });
  expect(requests[0]).toEndWith("/fs/read-workspace");
  expect(requests[1]).toEndWith("/fs/read");
});

type RecordedRequest = {
  url: string;
  method: string;
  credentials: RequestCredentials;
  headers: Record<string, string>;
  body: string | null;
  signal: AbortSignal;
};

function recordingFetch(responder: (request: RecordedRequest) => Response | Promise<Response>): {
  fetch: typeof fetch;
  requests: RecordedRequest[];
} {
  const requests: RecordedRequest[] = [];
  const impl = (async (input: string | URL | Request, init?: RequestInit) => {
    const request = new Request(input instanceof Request ? input : String(input), init);
    const recorded: RecordedRequest = {
      url: request.url,
      method: request.method,
      // Bun's Request currently reports `include` regardless of the supplied
      // RequestInit value, so record the caller's explicit policy directly.
      credentials: init?.credentials ?? request.credentials,
      headers: Object.fromEntries(request.headers.entries()),
      body:
        init?.body !== undefined && init?.body !== null
          ? typeof init.body === "string"
            ? init.body
            : await new Response(init.body as BodyInit).text()
          : null,
      signal: request.signal,
    };
    requests.push(recorded);
    return await responder(recorded);
  }) as typeof fetch;
  return { fetch: impl, requests };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function makeClient(responder: (request: RecordedRequest) => Response | Promise<Response>): {
  client: OpenGeniClient;
  requests: RecordedRequest[];
} {
  const { fetch, requests } = recordingFetch(responder);
  const client = new OpenGeniClient({
    baseUrl: "https://api.example.test",
    apiKey: "og_test_key",
    fetch,
  });
  return { client, requests };
}

function fakeTurn(overrides: Partial<SessionTurn>): SessionTurn {
  return {
    id: TURN_A,
    workspaceId: WORKSPACE_ID,
    sessionId: SESSION_ID,
    triggerEventId: "00000000-0000-4000-8000-000000000001",
    temporalWorkflowId: "wf",
    status: "queued",
    source: "user",
    position: 1,
    prompt: "queued work",
    resources: [],
    tools: [],
    model: "model-x",
    reasoningEffort: "medium",
    latencyMode: "standard",
    sandboxBackend: "none",
    sandboxOs: null,
    metadata: {},
    version: 1,
    executionGeneration: 0,
    activeAttemptId: null,
    lineage: {},
    initiator: { kind: "subject", subjectId: "user:test" },
    initiatorContext: {},
    cancelledBy: null,
    cancelReason: null,
    startedAt: null,
    finishedAt: null,
    createdAt: "2026-06-12T00:00:00.000Z",
    updatedAt: "2026-06-12T00:00:00.000Z",
    ...overrides,
  };
}

describe("OpenGeniClient Channel-A batches", () => {
  test("uses one typed request for file frontiers and one for repository status+diff", async () => {
    const listResult = {
      root: {
        name: "",
        path: "",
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
    const status = {
      isRepo: true,
      head: "main",
      detached: false,
      upstream: "origin/main",
      ahead: 0,
      behind: 0,
      files: [],
      revision: 1,
    };
    const diff = { files: [], revision: 1 };
    const { client, requests } = makeClient((request) =>
      request.url.endsWith("/fs/list-batch")
        ? jsonResponse({ results: [listResult, listResult] })
        : jsonResponse({ results: [{ status, diff }] }),
    );

    await client.fsListBatch(WORKSPACE_ID, SESSION_ID, {
      requests: [
        { path: "", depth: 1 },
        { path: "repositories", depth: 1 },
      ],
    });
    await client.gitReadBatch(WORKSPACE_ID, SESSION_ID, {
      requests: [
        {
          status: { path: "repositories/demo" },
          diff: {
            path: "repositories/demo",
            fromRef: "origin/HEAD",
            includeUntracked: true,
          },
        },
      ],
    });

    expect(requests.map((request) => request.url)).toEqual([
      `https://api.example.test/v1/workspaces/${WORKSPACE_ID}/sessions/${SESSION_ID}/fs/list-batch`,
      `https://api.example.test/v1/workspaces/${WORKSPACE_ID}/sessions/${SESSION_ID}/git/read-batch`,
    ]);
    expect(requests.map((request) => JSON.parse(request.body ?? "null"))).toEqual([
      {
        requests: [
          { path: "", depth: 1 },
          { path: "repositories", depth: 1 },
        ],
      },
      {
        requests: [
          {
            status: { path: "repositories/demo" },
            diff: {
              path: "repositories/demo",
              fromRef: "origin/HEAD",
              includeUntracked: true,
            },
          },
        ],
      },
    ]);
  });

  test("publishes a sandbox file through the session-scoped artifact route", async () => {
    const artifactId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const receipt = {
      type: "sandbox_file" as const,
      sandboxPath: "/workspace/reports/summary.pdf",
      filename: "summary.pdf",
      artifact: {
        available: true as const,
        artifactId,
        kind: "file" as const,
        contentType: "application/pdf",
        originalBytes: 4,
        sha256: "a".repeat(64),
        retainedAt: "2026-08-17T00:00:00.000Z",
        retention: { policy: "workspace_file" as const, expiresAt: null },
        retrieval: {
          method: "GET" as const,
          path: `/v1/workspaces/${WORKSPACE_ID}/artifacts/${artifactId}/content`,
          acceptRanges: "bytes" as const,
          maxRangeBytes: RETAINED_OUTPUT_MAX_PAGE_BYTES,
        },
      },
    };
    const { client, requests } = makeClient(() => jsonResponse(receipt));

    expect(
      await client.publishSandboxFileArtifact(WORKSPACE_ID, SESSION_ID, {
        path: "reports/summary.pdf",
      }),
    ).toEqual(receipt);
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({
      method: "POST",
      // The server may answer with upload progress instead of holding the
      // request while a large file moves; servers that predate it ignore this.
      url: `https://api.example.test/v1/workspaces/${WORKSPACE_ID}/sessions/${SESSION_ID}/artifacts/publish?respondAsync=true`,
    });
    expect(JSON.parse(requests[0]!.body!)).toEqual({
      path: "reports/summary.pdf",
    });

    // While the upload moves, the same request is repeated until the receipt.
    let calls = 0;
    const progress = {
      type: "sandbox_file_upload" as const,
      state: "uploading" as const,
      sandboxPath: "/workspace/reports/summary.pdf",
      filename: "summary.pdf",
      sizeBytes: 4,
      transferredBytes: 2,
      retryAfterMs: 1,
    };
    const polled = makeClient(() => {
      calls += 1;
      return calls < 3 ? jsonResponse(progress, 202) : jsonResponse(receipt);
    });
    expect(
      await polled.client.publishSandboxFileArtifact(WORKSPACE_ID, SESSION_ID, {
        path: "reports/summary.pdf",
      }),
    ).toEqual(receipt);
    expect(polled.requests).toHaveLength(3);
    expect(new Set(polled.requests.map((request) => request.body)).size).toBe(1);
  });
});

describe("OpenGeniClient turn queue", () => {
  test("steerMessage performs one atomic server request", async () => {
    const accepted = makeEvent(7, "user.message", { text: "do this now" });
    const steerTurn = fakeTurn({
      id: TURN_B,
      position: 1,
      triggerEventId: accepted.id,
    });
    const { client, requests } = makeClient(() =>
      jsonResponse({ accepted, turn: steerTurn, interruptionCount: 1, replay: false }, 202),
    );
    const result = await client.steerMessage(WORKSPACE_ID, SESSION_ID, "do this now");
    expect(result.accepted.id).toBe(accepted.id);
    expect(result.turn.id).toBe(TURN_B);
    expect(result.interruptionCount).toBe(1);
    expect(result.replay).toBe(false);
    expect(requests).toHaveLength(1);
    expect(requests[0]!.method).toBe("POST");
    expect(requests[0]!.url).toBe(
      `https://api.example.test/v1/workspaces/${WORKSPACE_ID}/sessions/${SESSION_ID}/steer`,
    );
    expect(JSON.parse(requests[0]!.body!)).toEqual({ text: "do this now" });
  });

  test("steerMessage forwards idempotency, control, and draft fences", async () => {
    const accepted = makeEvent(9, "user.message", { text: "now" });
    const steerTurn = fakeTurn({
      id: TURN_B,
      position: 1,
      triggerEventId: accepted.id,
    });
    const { client, requests } = makeClient(() => jsonResponse({ accepted, turn: steerTurn }, 202));
    const result = await client.steerMessage(WORKSPACE_ID, SESSION_ID, {
      text: "now",
      clientEventId: "steer-once",
      controlEtag: "sc1:observed",
      expectedDraftRevision: 4,
    });
    expect(result.turn.id).toBe(TURN_B);
    expect(JSON.parse(requests[0]!.body!)).toEqual({
      text: "now",
      clientEventId: "steer-once",
      controlEtag: "sc1:observed",
      expectedDraftRevision: 4,
    });
  });

  test("steerMessage surfaces an atomic control conflict without fallback calls", async () => {
    const { client, requests } = makeClient(() =>
      jsonResponse({ message: "session control changed" }, 409),
    );
    let thrown: unknown;
    try {
      await client.steerMessage(WORKSPACE_ID, SESSION_ID, {
        text: "now",
        controlEtag: "sc1:stale",
      });
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(OpenGeniApiError);
    expect((thrown as OpenGeniApiError).status).toBe(409);
    expect(requests).toHaveLength(1);
    expect(requests[0]!.url.endsWith("/steer")).toBe(true);
  });
});

describe("OpenGeniClient goals", () => {
  test("getGoal GETs the session goal", async () => {
    const { client, requests } = makeClient(() => jsonResponse({ id: "goal-1", status: "active" }));
    const goal = await client.getGoal(WORKSPACE_ID, SESSION_ID);
    expect(goal.status).toBe("active");
    expect(requests[0]!.url).toBe(
      `https://api.example.test/v1/workspaces/${WORKSPACE_ID}/sessions/${SESSION_ID}/goal`,
    );
  });

  test("findGoal opts in to a successful null for a goal-less session", async () => {
    const { client, requests } = makeClient(() => jsonResponse(null));
    expect(await client.findGoal(WORKSPACE_ID, SESSION_ID)).toBeNull();
    expect(requests[0]!.method).toBe("GET");
    expect(requests[0]!.url).toBe(
      `https://api.example.test/v1/workspaces/${WORKSPACE_ID}/sessions/${SESSION_ID}/goal?absent=null`,
    );
  });

  test("findGoal returns an existing goal and keeps 404s (older servers) as errors", async () => {
    const goalClient = makeClient(() => jsonResponse({ id: "goal-1", status: "active" }));
    expect((await goalClient.client.findGoal(WORKSPACE_ID, SESSION_ID))?.status).toBe("active");

    const legacy = makeClient(() => jsonResponse({ message: "session goal not found" }, 404));
    const error = await legacy.client.findGoal(WORKSPACE_ID, SESSION_ID).then(
      () => null,
      (caught: unknown) => caught,
    );
    expect(error).toBeInstanceOf(OpenGeniApiError);
    expect((error as OpenGeniApiError).status).toBe(404);
  });

  test("findGoal and getGoal never share one in-flight read", async () => {
    const { client, requests } = makeClient(() => jsonResponse({ id: "goal-1", status: "active" }));
    await Promise.all([
      client.getGoal(WORKSPACE_ID, SESSION_ID),
      client.findGoal(WORKSPACE_ID, SESSION_ID),
    ]);
    expect(requests.map((request) => new URL(request.url).search).sort()).toEqual([
      "",
      "?absent=null",
    ]);
  });

  test("pauseGoal and resumeGoal PATCH the documented status transitions", async () => {
    const { client, requests } = makeClient(() => jsonResponse({ id: "goal-1", status: "paused" }));
    await client.pauseGoal(WORKSPACE_ID, SESSION_ID, {
      rationale: "manual review",
    });
    await client.resumeGoal(WORKSPACE_ID, SESSION_ID);
    expect(requests[0]!.method).toBe("PATCH");
    expect(JSON.parse(requests[0]!.body!)).toEqual({
      status: "paused",
      rationale: "manual review",
    });
    expect(JSON.parse(requests[1]!.body!)).toEqual({ status: "active" });
  });

  test("preserves the raw revision list and pages through the separately named route", async () => {
    const revisionId = "33333333-3333-4333-8333-333333333333";
    const { client, requests } = makeClient((request) => {
      if (request.method !== "GET") return jsonResponse({ id: "goal-1", status: "active" });
      return new URL(request.url).pathname.endsWith("/page")
        ? jsonResponse({ revisions: [], hasMore: false, nextCursor: null })
        : jsonResponse([]);
    });
    const revisions = await client.listGoalRevisions(WORKSPACE_ID, SESSION_ID);
    expect(revisions).toEqual([]);
    await client.listGoalRevisionPage(WORKSPACE_ID, SESSION_ID, {
      limit: 25,
      before: revisionId,
    });
    await client.applyGoalRevision(WORKSPACE_ID, SESSION_ID, revisionId, {
      expectedObjectiveRevision: 3,
    });
    await client.rejectGoalRevision(WORKSPACE_ID, SESSION_ID, revisionId, {
      expectedObjectiveRevision: 3,
      rationale: "keep current intent",
    });
    await client.rollbackGoalRevision(WORKSPACE_ID, SESSION_ID, revisionId, {
      expectedObjectiveRevision: 4,
      rationale: "restore prior intent",
    });
    expect(requests.map((request) => `${request.method} ${new URL(request.url).pathname}`)).toEqual(
      [
        `GET /v1/workspaces/${WORKSPACE_ID}/sessions/${SESSION_ID}/goal/revisions`,
        `GET /v1/workspaces/${WORKSPACE_ID}/sessions/${SESSION_ID}/goal/revisions/page`,
        `POST /v1/workspaces/${WORKSPACE_ID}/sessions/${SESSION_ID}/goal/revisions/${revisionId}/apply`,
        `POST /v1/workspaces/${WORKSPACE_ID}/sessions/${SESSION_ID}/goal/revisions/${revisionId}/reject`,
        `POST /v1/workspaces/${WORKSPACE_ID}/sessions/${SESSION_ID}/goal/revisions/${revisionId}/rollback`,
      ],
    );
    expect(new URL(requests[0]!.url).searchParams.toString()).toBe("");
    expect(new URL(requests[1]!.url).searchParams.toString()).toBe(`limit=25&before=${revisionId}`);
    expect(requests.slice(2).map((request) => JSON.parse(request.body!))).toEqual([
      { expectedObjectiveRevision: 3 },
      { expectedObjectiveRevision: 3, rationale: "keep current intent" },
      { expectedObjectiveRevision: 4, rationale: "restore prior intent" },
    ]);
  });

  test("deleteGoal DELETEs the session goal route", async () => {
    const { client, requests } = makeClient(() => new Response(null, { status: 204 }));
    await client.deleteGoal(WORKSPACE_ID, SESSION_ID);
    expect(requests[0]!.method).toBe("DELETE");
    expect(requests[0]!.url).toBe(
      `https://api.example.test/v1/workspaces/${WORKSPACE_ID}/sessions/${SESSION_ID}/goal`,
    );
  });
});

describe("OpenGeniClient access + workspaces", () => {
  test("organization lifecycle methods use the managed-human endpoints and exact bodies", async () => {
    const { client, requests } = makeClient(() => jsonResponse({}));
    const organizationId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const invitationId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    const membershipId = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
    const operationId = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
    await client.createAdditionalOrganization({
      name: "Product team",
      workspaceName: "General",
      operationId,
    });
    await client.listOrganizationInvitations({
      cursor: invitationId,
      limit: 25,
    });
    await client.listOrganizationInvitationsForOrganization(organizationId, {
      cursor: invitationId,
      limit: 25,
    });
    await client.createOrganizationInvitation(organizationId, {
      email: "person@example.test",
      role: "member",
      expiresAt: "2026-08-17T00:00:00.000Z",
      operationId,
    });
    await client.acceptOrganizationInvitation(invitationId, {
      expectedRevision: 1,
      operationId,
    });
    await client.revokeOrganizationInvitation(organizationId, invitationId, {
      expectedRevision: 1,
      operationId,
    });
    await client.listOrganizationMembers(organizationId);
    await client.updateOrganizationMember(organizationId, membershipId, {
      kind: "suspend",
      expectedAuthorizationRevision: 2,
      operationId,
    });
    await client.getOrganizationRetentionPolicy(organizationId);
    await client.updateOrganizationRetentionPolicy(organizationId, {
      mode: "delete_after",
      retentionDays: 30,
      expectedVersion: 1,
      operationId,
    });
    expect(requests.map((request) => `${request.method} ${new URL(request.url).pathname}`)).toEqual(
      [
        "POST /v1/organizations/additional",
        "GET /v1/organization-invitations",
        `GET /v1/organizations/${organizationId}/invitations`,
        `POST /v1/organizations/${organizationId}/invitations`,
        `POST /v1/organization-invitations/${invitationId}/accept`,
        `POST /v1/organizations/${organizationId}/invitations/${invitationId}/revoke`,
        `GET /v1/organizations/${organizationId}/members`,
        `PATCH /v1/organizations/${organizationId}/members/${membershipId}`,
        `GET /v1/organizations/${organizationId}/retention-policy`,
        `PATCH /v1/organizations/${organizationId}/retention-policy`,
      ],
    );
    expect(JSON.parse(requests[0]!.body!)).toEqual({
      name: "Product team",
      workspaceName: "General",
      operationId,
    });
    expect(new URL(requests[2]!.url).searchParams.get("cursor")).toBe(invitationId);
    expect(new URL(requests[2]!.url).searchParams.get("limit")).toBe("25");
    expect(new URL(requests[1]!.url).searchParams.get("cursor")).toBe(invitationId);
    expect(new URL(requests[1]!.url).searchParams.get("limit")).toBe("25");
    expect(JSON.parse(requests[7]!.body!)).toEqual({
      kind: "suspend",
      expectedAuthorizationRevision: 2,
      operationId,
    });
  });

  test("organization recovery methods preserve resource and command operation identities", async () => {
    const { client, requests } = makeClient(() => jsonResponse({}));
    const organizationId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const recoveryOperationId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    const commandOperationId = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
    const custodians: [string, string, string] = [
      "11111111-1111-4111-8111-111111111111",
      "22222222-2222-4222-8222-222222222222",
      "33333333-3333-4333-8333-333333333333",
    ];
    await client.getOrganizationRecovery(organizationId);
    await client.configureOrganizationRecoveryPolicy(organizationId, {
      custodianMembershipIds: custodians,
      expectedPolicyRevision: 0,
      operationId: commandOperationId,
    });
    await client.acceptOrganizationRecoveryCustody(organizationId, {
      expectedPolicyRevision: 1,
      operationId: commandOperationId,
    });
    await client.disableOrganizationRecoveryPolicy(organizationId, {
      expectedPolicyRevision: 1,
      operationId: commandOperationId,
    });
    await client.startOrganizationRecoveryOperation(organizationId, {
      targetMembershipId: custodians[0],
      expectedPolicyRevision: 1,
      operationId: commandOperationId,
    });
    const command = { expectedOperationRevision: 2, operationId: commandOperationId };
    await client.approveOrganizationRecoveryOperation(organizationId, recoveryOperationId, command);
    await client.cancelOrganizationRecoveryOperation(organizationId, recoveryOperationId, command);
    await client.executeOrganizationRecoveryOperation(organizationId, recoveryOperationId, command);

    expect(requests.map((request) => `${request.method} ${new URL(request.url).pathname}`)).toEqual(
      [
        `GET /v1/organizations/${organizationId}/recovery`,
        `PUT /v1/organizations/${organizationId}/recovery/policy`,
        `POST /v1/organizations/${organizationId}/recovery/policy/accept`,
        `POST /v1/organizations/${organizationId}/recovery/policy/disable`,
        `POST /v1/organizations/${organizationId}/recovery/operations`,
        `POST /v1/organizations/${organizationId}/recovery/operations/${recoveryOperationId}/approve`,
        `POST /v1/organizations/${organizationId}/recovery/operations/${recoveryOperationId}/cancel`,
        `POST /v1/organizations/${organizationId}/recovery/operations/${recoveryOperationId}/execute`,
      ],
    );
    expect(JSON.parse(requests[1]!.body!)).toEqual({
      custodianMembershipIds: custodians,
      expectedPolicyRevision: 0,
      operationId: commandOperationId,
    });
    expect(JSON.parse(requests[7]!.body!)).toEqual(command);
  });

  test.each([
    {
      kind: "organization_api_key",
      access: "full",
      accountId: ENVIRONMENT_ID,
      workspaceId: null,
      effectiveWorkspacePermissions: ["workspace:read", "sessions:create", "members:manage"],
      note: "All shared workspaces in this organization; Personal workspaces are excluded.",
    },
    {
      kind: "workspace_api_key",
      accountId: ENVIRONMENT_ID,
      workspaceId: WORKSPACE_ID,
      effectiveWorkspacePermissions: ["workspace:read", "sessions:read", "secrets:read"],
      note: "Only this workspace; secrets:read is explicitly granted.",
    },
  ] satisfies AccessCredential[])(
    "getAccessContext preserves $kind credential metadata and existing grants",
    async (credential) => {
      const access: AccessContext = {
        mode: "managed",
        subjectId: "api_key:test",
        accountGrants: [
          {
            accountId: ENVIRONMENT_ID,
            subjectId: "api_key:test",
            permissions: ["account:read"],
          },
        ],
        workspaceGrants: [],
        defaultAccountId: ENVIRONMENT_ID,
        defaultWorkspaceId: credential.workspaceId,
        credential,
      };
      const { client, requests } = makeClient(() => jsonResponse(access));

      const result = await client.getAccessContext();

      expect(result).toEqual(access);
      expect(result.credential).toEqual(credential);
      expect(result.accountGrants).toEqual(access.accountGrants);
      expect(result.workspaceGrants).toEqual(access.workspaceGrants);
      expect(requests).toHaveLength(1);
      expect(requests[0]!.method).toBe("GET");
      expect(new URL(requests[0]!.url).pathname).toBe("/v1/access/me");
    },
  );

  test("getAccessContext accepts older servers without credential metadata", async () => {
    const access: AccessContext = {
      mode: "managed",
      subjectId: "api_key:legacy",
      accountGrants: [],
      workspaceGrants: [
        {
          workspaceId: WORKSPACE_ID,
          accountId: ENVIRONMENT_ID,
          subjectId: "api_key:legacy",
          permissions: ["workspace:read", "sessions:read"],
        },
      ],
      defaultAccountId: ENVIRONMENT_ID,
      defaultWorkspaceId: WORKSPACE_ID,
    };
    const { client } = makeClient(() => jsonResponse(access));

    const result = await client.getAccessContext();

    expect(result).toEqual(access);
    expect(result.credential).toBeUndefined();
    expect(result).not.toHaveProperty("credential");
  });

  test("getAccessContext and workspace CRUD hit the expected endpoints", async () => {
    const { client, requests } = makeClient((request) => {
      if (request.url.endsWith("/v1/access/me")) {
        return jsonResponse({
          mode: "local",
          subjectId: "s",
          accountGrants: [],
          workspaceGrants: [],
          defaultAccountId: null,
          defaultWorkspaceId: null,
        });
      }
      return jsonResponse({ id: WORKSPACE_ID, name: "Ops" });
    });
    await client.getAccessContext();
    await client.listOrganizationMemberships();
    await client.listWorkspaces();
    await client.createWorkspace({ name: "Ops" });
    await client.getWorkspace(WORKSPACE_ID);
    await client.updateWorkspace(WORKSPACE_ID, { name: "Ops 2", slug: null });
    await client.setWorkspaceDefaultRig(WORKSPACE_ID, {
      rigId: "22222222-2222-4222-8222-222222222222",
    });
    expect(requests.map((request) => `${request.method} ${new URL(request.url).pathname}`)).toEqual(
      [
        "GET /v1/access/me",
        "GET /v1/organization-memberships",
        "GET /v1/workspaces",
        "POST /v1/workspaces",
        `GET /v1/workspaces/${WORKSPACE_ID}`,
        `PATCH /v1/workspaces/${WORKSPACE_ID}`,
        `PUT /v1/workspaces/${WORKSPACE_ID}/default-rig`,
      ],
    );
    expect(JSON.parse(requests[5]!.body!)).toEqual({
      name: "Ops 2",
      slug: null,
    });
    expect(JSON.parse(requests[6]!.body!)).toEqual({
      rigId: "22222222-2222-4222-8222-222222222222",
    });
  });

  test("listWorkspacesPage reads one page, and listWorkspaces still reads the whole list at once", async () => {
    const workspace = (id: string) => ({ id, name: id }) as unknown as Workspace;
    const paged = makeClient(() =>
      jsonResponse({ workspaces: [workspace("c")], nextCursor: "c2" }),
    );
    expect(await paged.client.listWorkspacesPage({ limit: 1, cursor: "c1" })).toEqual({
      workspaces: [workspace("c")],
      nextCursor: "c2",
    });
    const url = new URL(paged.requests[0]!.url);
    expect(Object.fromEntries(url.searchParams)).toEqual({
      view: "page",
      limit: "1",
      cursor: "c1",
    });

    const older = makeClient(() => jsonResponse([workspace("a"), workspace("b")]));
    expect(await older.client.listWorkspacesPage()).toEqual({
      workspaces: [workspace("a"), workspace("b")],
      nextCursor: null,
    });
    // An older API cannot resume from a cursor; never pretend it did.
    await expect(older.client.listWorkspacesPage({ cursor: "c1" })).rejects.toThrow(
      "does not support workspace pages",
    );

    // One request for the complete list, without page parameters.
    const whole = makeClient(() => jsonResponse([workspace("a"), workspace("b")]));
    expect((await whole.client.listWorkspaces()).map((item) => item.id)).toEqual(["a", "b"]);
    expect(whole.requests).toHaveLength(1);
    expect(new URL(whole.requests[0]!.url).search).toBe("");
  });

  test("getClientConfig fetches the public bootstrap endpoint and returns the provider-grouped models", async () => {
    const config = {
      deploymentRevision: "rev-1",
      apiContractRevision: OPENGENI_API_CONTRACT_REVISION,
      defaultModel: "gpt-5.6-sol",
      allowedModels: ["gpt-5.6-sol", "accounts/fireworks/models/glm-5p2"],
      models: [
        {
          id: "gpt-5.6-sol",
          label: "GPT-5.6 Sol",
          provider: "openai",
          providerLabel: "OpenAI",
          api: "responses",
          contextWindowTokens: 400000,
        },
        {
          id: "accounts/fireworks/models/glm-5p2",
          label: "GLM 5.2",
          provider: "fireworks",
          providerLabel: "Fireworks AI",
          api: "chat",
          contextWindowTokens: 1048576,
        },
      ],
      defaultReasoningEffort: "medium",
      allowedReasoningEfforts: ["low", "medium", "high"],
      mcpServers: [{ id: "documents", name: "Documents" }],
      fileUploads: { enabled: true, maxSizeBytes: 26214400 },
      productAccessMode: "managed",
      managedAuthSessionSetMode: "dual",
      auth: { mode: "managedSession", session: "cookie" },
    };
    const { client, requests } = makeClient(() => jsonResponse(config));
    const result = await client.getClientConfig();
    expect(requests).toHaveLength(1);
    expect(requests[0]!.method).toBe("GET");
    expect(new URL(requests[0]!.url).pathname).toBe("/v1/config/client");
    expect(result.defaultModel).toBe("gpt-5.6-sol");
    expect(result.managedAuthSessionSetMode).toBe("dual");
    expect(result.models.map((model) => `${model.provider}:${model.id}:${model.api}`)).toEqual([
      "openai:gpt-5.6-sol:responses",
      "fireworks:accounts/fireworks/models/glm-5p2:chat",
    ]);
  });

  test("getClientConfig forwards an explicit workspace without losing request options", async () => {
    const { client, requests } = makeClient(() =>
      jsonResponse({ apiContractRevision: OPENGENI_API_CONTRACT_REVISION }),
    );
    const controller = new AbortController();
    await client.getClientConfig({ workspaceId: "workspace/a b", signal: controller.signal });
    expect(new URL(requests[0]!.url).searchParams.get("workspaceId")).toBe("workspace/a b");
  });

  test("getWorkspaceModelCatalog fetches authenticated selectability", async () => {
    const catalog = {
      models: [
        {
          id: "gpt-5.6-sol",
          label: "GPT-5.6 Sol",
          provider: "openai",
          providerLabel: "OpenAI",
          api: "responses",
          credentialReadiness: {
            status: "ready",
            reason: null,
            basis: "configuration",
            checkedAt: null,
          },
          policyAllowed: true,
          availability: {
            status: "unknown",
            selectable: true,
            reason: null,
            checkedAt: null,
          },
        },
      ],
    } as const;
    const { client, requests } = makeClient(() => jsonResponse(catalog));
    const result = await client.getWorkspaceModelCatalog(WORKSPACE_ID);
    expect(requests).toHaveLength(1);
    expect(requests[0]!.method).toBe("GET");
    expect(new URL(requests[0]!.url).pathname).toBe(`/v1/workspaces/${WORKSPACE_ID}/model-catalog`);
    expect(result.models[0]?.availability.selectable).toBe(true);
    expect(result.models[0]?.credentialReadiness.status).toBe("ready");
  });

  test("workspace Gateway custom models send operation-bound create/delete requests", async () => {
    const customModelId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const createOperationId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    const deleteOperationId = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
    const model = {
      id: customModelId,
      upstreamModelId: "anthropic/claude-sonnet-4.6",
      label: null,
      version: 1,
      createdAt: "2026-08-30T12:00:00.000Z",
      updatedAt: "2026-08-30T12:00:00.000Z",
    };
    const responses = [{ models: [model] }, model, null];
    const { client, requests } = makeClient(() => {
      const response = responses.shift();
      return response === null ? new Response(null, { status: 204 }) : jsonResponse(response);
    });

    expect(await client.listWorkspaceGatewayCustomModels(WORKSPACE_ID)).toEqual({
      models: [model],
    });
    expect(
      await client.createWorkspaceGatewayCustomModel(WORKSPACE_ID, {
        operationId: createOperationId,
        upstreamModelId: model.upstreamModelId,
      }),
    ).toEqual(model);
    await client.deleteWorkspaceGatewayCustomModel(WORKSPACE_ID, customModelId, {
      expectedVersion: model.version,
      operationId: deleteOperationId,
    });

    expect(requests.map((request) => `${request.method} ${new URL(request.url).pathname}`)).toEqual(
      [
        `GET /v1/workspaces/${WORKSPACE_ID}/gateway-custom-models`,
        `POST /v1/workspaces/${WORKSPACE_ID}/gateway-custom-models`,
        `DELETE /v1/workspaces/${WORKSPACE_ID}/gateway-custom-models/${customModelId}`,
      ],
    );
    expect(JSON.parse(requests[1]!.body!)).toEqual({
      operationId: createOperationId,
      upstreamModelId: model.upstreamModelId,
    });
    expect(JSON.parse(requests[2]!.body!)).toEqual({
      expectedVersion: 1,
      operationId: deleteOperationId,
    });

    await expect(
      client.deleteWorkspaceGatewayCustomModel(WORKSPACE_ID, "../connections", {
        expectedVersion: 1,
        operationId: deleteOperationId,
      }),
    ).rejects.toThrow("customModelId must be a UUID");
    expect(requests).toHaveLength(3);
  });

  test("workspace OpenRouter custom models use the peer operation-bound routes", async () => {
    const customModelId = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
    const createOperationId = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
    const deleteOperationId = "ffffffff-ffff-4fff-8fff-ffffffffffff";
    const model = {
      id: customModelId,
      upstreamModelId: "anthropic/claude-sonnet-4.6",
      label: "Claude Sonnet 4.6",
      version: 1,
      createdAt: "2026-08-31T12:00:00.000Z",
      updatedAt: "2026-08-31T12:00:00.000Z",
    };
    const responses = [{ models: [model] }, model, null];
    const { client, requests } = makeClient(() => {
      const response = responses.shift();
      return response === null ? new Response(null, { status: 204 }) : jsonResponse(response);
    });

    expect(await client.listWorkspaceOpenRouterCustomModels(WORKSPACE_ID)).toEqual({
      models: [model],
    });
    expect(
      await client.createWorkspaceOpenRouterCustomModel(WORKSPACE_ID, {
        operationId: createOperationId,
        upstreamModelId: model.upstreamModelId,
        label: model.label,
      }),
    ).toEqual(model);
    await client.deleteWorkspaceOpenRouterCustomModel(WORKSPACE_ID, customModelId, {
      expectedVersion: model.version,
      operationId: deleteOperationId,
    });

    expect(requests.map((request) => `${request.method} ${new URL(request.url).pathname}`)).toEqual(
      [
        `GET /v1/workspaces/${WORKSPACE_ID}/openrouter-custom-models`,
        `POST /v1/workspaces/${WORKSPACE_ID}/openrouter-custom-models`,
        `DELETE /v1/workspaces/${WORKSPACE_ID}/openrouter-custom-models/${customModelId}`,
      ],
    );
    expect(JSON.parse(requests[1]!.body!)).toEqual({
      operationId: createOperationId,
      upstreamModelId: model.upstreamModelId,
      label: model.label,
    });
    expect(JSON.parse(requests[2]!.body!)).toEqual({
      expectedVersion: 1,
      operationId: deleteOperationId,
    });

    await expect(
      client.deleteWorkspaceOpenRouterCustomModel(WORKSPACE_ID, "../connections", {
        expectedVersion: 1,
        operationId: deleteOperationId,
      }),
    ).rejects.toThrow("customModelId must be a UUID");
    expect(requests).toHaveLength(3);
  });

  test("workspace model access policy reads and fully replaces the allowlist", async () => {
    const responses = [
      { allowedProviders: ["codex-subscription"], allowedModels: null },
      {
        allowedProviders: null,
        allowedModels: ["codex/gpt-5.6-sol", "supergrok/grok-4.6"],
      },
    ];
    const { client, requests } = makeClient(() => jsonResponse(responses.shift()));

    expect(await client.getWorkspaceModelAccessPolicy(WORKSPACE_ID)).toEqual({
      allowedProviders: ["codex-subscription"],
      allowedModels: null,
    });
    expect(
      await client.updateWorkspaceModelAccessPolicy(WORKSPACE_ID, {
        allowedProviders: null,
        allowedModels: ["codex/gpt-5.6-sol", "supergrok/grok-4.6"],
      }),
    ).toEqual({
      allowedProviders: null,
      allowedModels: ["codex/gpt-5.6-sol", "supergrok/grok-4.6"],
    });

    expect(requests.map((request) => `${request.method} ${new URL(request.url).pathname}`)).toEqual(
      [
        `GET /v1/workspaces/${WORKSPACE_ID}/model-policy`,
        `PUT /v1/workspaces/${WORKSPACE_ID}/model-policy`,
      ],
    );
    expect(JSON.parse(requests[1]!.body!)).toEqual({
      allowedProviders: null,
      allowedModels: ["codex/gpt-5.6-sol", "supergrok/grok-4.6"],
    });
  });

  test("Slack user-link access methods use token-free continuation routes", async () => {
    const requestId = "00000000-0000-4000-8000-000000000099";
    const accessRequest = {
      id: requestId,
      workspaceId: WORKSPACE_ID,
      workspaceDisplayName: "Platform",
      subjectLabel: "Ada",
      status: "pending" as const,
      version: 2,
      expiresAt: "2026-08-10T14:00:00.000Z",
      requestedAt: "2026-08-10T13:45:00.000Z",
      decidedAt: null,
      completedAt: null,
      createdAt: "2026-08-10T13:44:00.000Z",
      updatedAt: "2026-08-10T13:45:00.000Z",
    };
    const { client, requests } = makeClient((request) =>
      request.url.endsWith("/members/access-requests/slack")
        ? jsonResponse({ requests: [accessRequest] })
        : jsonResponse(accessRequest),
    );

    await client.prepareSlackUserLinkAccess(WORKSPACE_ID, {
      linkToken: "signed-link",
    });
    await client.getSlackUserLinkAccess(WORKSPACE_ID, requestId);
    await client.requestSlackUserLinkWorkspaceAccess(WORKSPACE_ID, requestId, {
      expectedVersion: 1,
      idempotencyKey: "request-1",
    });
    await client.linkSlackUserAsOrganizationMember(WORKSPACE_ID, requestId, {
      expectedVersion: 1,
      idempotencyKey: "link-1",
    });
    await client.cancelSlackUserLinkAccess(WORKSPACE_ID, requestId, {
      expectedVersion: 2,
      idempotencyKey: "cancel-1",
    });
    await client.listSlackUserLinkAccessRequests(WORKSPACE_ID);
    await client.approveSlackUserLinkAccessRequest(WORKSPACE_ID, requestId, {
      expectedVersion: 2,
      idempotencyKey: "approve-1",
      permissions: ["sessions:create"],
    });
    await client.denySlackUserLinkAccessRequest(WORKSPACE_ID, requestId, {
      expectedVersion: 2,
      idempotencyKey: "deny-1",
    });

    expect(requests.map((request) => `${request.method} ${new URL(request.url).pathname}`)).toEqual(
      [
        `POST /v1/workspaces/${WORKSPACE_ID}/integrations/slack/user-link-intents`,
        `GET /v1/workspaces/${WORKSPACE_ID}/integrations/slack/user-link-intents/${requestId}`,
        `POST /v1/workspaces/${WORKSPACE_ID}/integrations/slack/user-link-intents/${requestId}/request-access`,
        `POST /v1/workspaces/${WORKSPACE_ID}/integrations/slack/user-link-intents/${requestId}/link`,
        `POST /v1/workspaces/${WORKSPACE_ID}/integrations/slack/user-link-intents/${requestId}/cancel`,
        `GET /v1/workspaces/${WORKSPACE_ID}/members/access-requests/slack`,
        `POST /v1/workspaces/${WORKSPACE_ID}/members/access-requests/slack/${requestId}/approve`,
        `POST /v1/workspaces/${WORKSPACE_ID}/members/access-requests/slack/${requestId}/deny`,
      ],
    );
    expect(JSON.parse(requests[0]!.body!)).toEqual({
      linkToken: "signed-link",
    });
    expect(requests.slice(1).every((request) => !request.url.includes("signed-link"))).toBe(true);
  });
});

describe("OpenGeniClient scheduled tasks", () => {
  test("sends a model-only patch without inventing a replacement config", async () => {
    const { client, requests } = makeClient(() => jsonResponse({ id: TASK_ID }));
    await client.updateScheduledTask(WORKSPACE_ID, TASK_ID, {
      agentConfigPatch: { model: "example-model", reasoningEffort: "high" },
    });
    expect(requests).toHaveLength(1);
    expect(requests[0]?.method).toBe("PATCH");
    expect(JSON.parse(requests[0]!.body!)).toEqual({
      agentConfigPatch: { model: "example-model", reasoningEffort: "high" },
    });
  });

  test("normalizes Connected Machine working directories before sending", async () => {
    const { client, requests } = makeClient(() => jsonResponse({ id: TASK_ID }));
    await client.createScheduledTask(WORKSPACE_ID, {
      name: "machine root",
      schedule: { type: "interval", everySeconds: 3600 },
      agentConfig: {
        prompt: "check drift",
        machineTarget: { targetSandboxId: SANDBOX_ID, workingDir: "   " },
      },
    });
    await client.updateScheduledTask(WORKSPACE_ID, TASK_ID, {
      agentConfig: {
        prompt: "check drift",
        machineTarget: { targetSandboxId: SANDBOX_ID, workingDir: "  repos/app  " },
      },
    });

    expect(JSON.parse(requests[0]!.body!)).toMatchObject({
      agentConfig: { machineTarget: { targetSandboxId: SANDBOX_ID } },
    });
    expect(JSON.parse(requests[0]!.body!).agentConfig.machineTarget).not.toHaveProperty(
      "workingDir",
    );
    expect(JSON.parse(requests[1]!.body!)).toMatchObject({
      agentConfig: {
        machineTarget: { targetSandboxId: SANDBOX_ID, workingDir: "repos/app" },
      },
    });
  });

  test("create, update, pause, resume, trigger, delete, and runs", async () => {
    const { client, requests } = makeClient(() => jsonResponse({ id: TASK_ID }));
    await client.createScheduledTask(WORKSPACE_ID, {
      name: "drift",
      schedule: { type: "interval", everySeconds: 3600 },
      agentConfig: { prompt: "check drift" },
    });
    await client.updateScheduledTask(WORKSPACE_ID, TASK_ID, {
      name: "drift v2",
    });
    await client.pauseScheduledTask(WORKSPACE_ID, TASK_ID);
    await client.resumeScheduledTask(WORKSPACE_ID, TASK_ID);
    await client.triggerScheduledTask(WORKSPACE_ID, TASK_ID);
    await client.deleteScheduledTask(WORKSPACE_ID, TASK_ID);
    await client.listScheduledTaskRuns(WORKSPACE_ID, TASK_ID, { limit: 5 });
    expect(
      requests.map(
        (request) =>
          `${request.method} ${new URL(request.url).pathname}${new URL(request.url).search}`,
      ),
    ).toEqual([
      `POST /v1/workspaces/${WORKSPACE_ID}/scheduled-tasks`,
      `PATCH /v1/workspaces/${WORKSPACE_ID}/scheduled-tasks/${TASK_ID}`,
      `POST /v1/workspaces/${WORKSPACE_ID}/scheduled-tasks/${TASK_ID}/pause`,
      `POST /v1/workspaces/${WORKSPACE_ID}/scheduled-tasks/${TASK_ID}/resume`,
      `POST /v1/workspaces/${WORKSPACE_ID}/scheduled-tasks/${TASK_ID}/trigger`,
      `DELETE /v1/workspaces/${WORKSPACE_ID}/scheduled-tasks/${TASK_ID}`,
      `GET /v1/workspaces/${WORKSPACE_ID}/scheduled-tasks/${TASK_ID}/runs?limit=5`,
    ]);
  });

  test("refreshes access against the reviewed head and lists access attention", async () => {
    const digest = "a".repeat(64);
    const { client, requests } = makeClient((request) =>
      new URL(request.url).pathname.endsWith("/attention")
        ? jsonResponse({
            tasks: [
              {
                taskId: TASK_ID,
                taskName: "Post the daily summary",
                executionDigest: digest,
                runId: TASK_ID,
                firedAt: "2026-09-17T08:00:00.000Z",
                unavailableAccounts: [{ id: "gmail", name: "Gmail" }],
                failures: [
                  {
                    serverId: "slack",
                    name: "Slack",
                    providerDomain: "slack.com",
                    reason: "personal_authority_unavailable",
                    count: 2,
                    firstOccurredAt: "2026-09-17T08:00:05.000Z",
                  },
                ],
              },
            ],
          })
        : jsonResponse({ id: TASK_ID }),
    );
    await client.refreshScheduledTaskAccess(WORKSPACE_ID, TASK_ID, {
      executionDigest: digest,
      leaveOut: { connectors: ["notion"], openGeniTools: ["browser_read"] },
    });
    const attention = await client.listScheduledTaskAccessAttention(WORKSPACE_ID);
    expect(attention.map((item) => item.failures[0]?.reason)).toEqual([
      "personal_authority_unavailable",
    ]);
    expect(attention[0]?.unavailableAccounts).toEqual([{ id: "gmail", name: "Gmail" }]);
    expect(requests.map((request) => `${request.method} ${new URL(request.url).pathname}`)).toEqual(
      [
        `POST /v1/workspaces/${WORKSPACE_ID}/scheduled-tasks/${TASK_ID}/refresh-access`,
        `GET /v1/workspaces/${WORKSPACE_ID}/scheduled-tasks/attention`,
      ],
    );
    expect(JSON.parse(requests[0]!.body!)).toEqual({
      executionDigest: digest,
      leaveOut: { connectors: ["notion"], openGeniTools: ["browser_read"] },
    });
  });
});

describe("OpenGeniClient vaults", () => {
  test("vault, item, field and session-policy routes", async () => {
    const vaultId = "00000000-0000-4000-8000-0000000000a1";
    const itemId = "00000000-0000-4000-8000-0000000000a2";
    const fieldId = "00000000-0000-4000-8000-0000000000a3";
    const { client, requests } = makeClient((request) => {
      const path = new URL(request.url).pathname;
      if (request.method === "DELETE") return new Response(null, { status: 204 });
      if (path.endsWith("/vaults")) return jsonResponse({ vaults: [] });
      if (path.endsWith("/versions")) return jsonResponse({ versions: [] });
      return jsonResponse({ id: vaultId });
    });
    const vaults = client.vaults(WORKSPACE_ID);
    expect(await vaults.listVaults()).toEqual([]);
    await vaults.createVault({ name: "Deploy", ownerKind: "workspace" });
    await vaults.listItems(vaultId, { q: "github", includeArchived: true });
    await vaults.revealField(vaultId, itemId, fieldId, 2);
    expect(await vaults.listFieldVersions(vaultId, itemId, fieldId)).toEqual([]);
    await vaults.deleteItem(vaultId, itemId, true);
    await vaults.setSessionVaultPolicy(SESSION_ID, { mode: "selected", vaultIds: [vaultId] });
    const base = `/v1/workspaces/${WORKSPACE_ID}`;
    expect(
      requests.map((request) => {
        const url = new URL(request.url);
        return `${request.method} ${url.pathname}${url.search}`;
      }),
    ).toEqual([
      `GET ${base}/vaults`,
      `POST ${base}/vaults`,
      `GET ${base}/vaults/${vaultId}/items?q=github&includeArchived=true`,
      `POST ${base}/vaults/${vaultId}/items/${itemId}/fields/${fieldId}/reveal`,
      `GET ${base}/vaults/${vaultId}/items/${itemId}/fields/${fieldId}/versions`,
      `DELETE ${base}/vaults/${vaultId}/items/${itemId}?permanent=true`,
      `PUT ${base}/sessions/${SESSION_ID}/vault-policy`,
    ]);
    expect(JSON.parse(requests[3]!.body!)).toEqual({ version: 2 });
    expect(JSON.parse(requests[6]!.body!)).toEqual({
      policy: { mode: "selected", vaultIds: [vaultId] },
    });
  });
});

describe("OpenGeniClient files", () => {
  test("uploadFile fails before any request when the browser context is insecure", async () => {
    const windowDescriptor = Object.getOwnPropertyDescriptor(globalThis, "window");
    Object.defineProperty(globalThis, "window", {
      configurable: true,
      value: { isSecureContext: false },
    });
    const { client, requests } = makeClient(() => {
      throw new Error("fetch must not run from an insecure browser context");
    });

    try {
      const error = await client
        .uploadFile(WORKSPACE_ID, {
          filename: "insecure.txt",
          contentType: "text/plain",
          data: "x",
          sha256: "a".repeat(64),
        })
        .then(
          () => null,
          (caught: unknown) => caught,
        );

      expect(error).toBeInstanceOf(OpenGeniSecureContextRequiredError);
      expect(error).toMatchObject({
        code: "secure_context_required",
        reason: "insecure_context",
        retryable: false,
      });
      expect((error as Error).message).toContain("this page is open over HTTP");
      expect(requests).toHaveLength(0);
    } finally {
      if (windowDescriptor) {
        Object.defineProperty(globalThis, "window", windowDescriptor);
      } else {
        Reflect.deleteProperty(globalThis, "window");
      }
    }
  });

  test("uploadFile returns the typed secure-context error when Web Crypto is unavailable", async () => {
    const windowDescriptor = Object.getOwnPropertyDescriptor(globalThis, "window");
    const cryptoDescriptor = Object.getOwnPropertyDescriptor(globalThis, "crypto");
    Object.defineProperty(globalThis, "window", {
      configurable: true,
      value: { isSecureContext: true },
    });
    Object.defineProperty(globalThis, "crypto", {
      configurable: true,
      value: { getRandomValues: cryptoDescriptor?.value?.getRandomValues },
    });
    const { client, requests } = makeClient(() => {
      throw new Error("fetch must not run without Web Crypto");
    });

    try {
      const error = await client
        .uploadFile(WORKSPACE_ID, {
          filename: "unsupported.txt",
          contentType: "text/plain",
          data: "x",
          sha256: "a".repeat(64),
        })
        .then(
          () => null,
          (caught: unknown) => caught,
        );

      expect(error).toBeInstanceOf(OpenGeniSecureContextRequiredError);
      expect(error).toMatchObject({
        code: "secure_context_required",
        reason: "web_crypto_unavailable",
        retryable: false,
      });
      expect(requests).toHaveLength(0);
    } finally {
      if (windowDescriptor) {
        Object.defineProperty(globalThis, "window", windowDescriptor);
      } else {
        Reflect.deleteProperty(globalThis, "window");
      }
      if (cryptoDescriptor) {
        Object.defineProperty(globalThis, "crypto", cryptoDescriptor);
      } else {
        Reflect.deleteProperty(globalThis, "crypto");
      }
    }
  });

  test("uploadFile preserves a supplied checksum in a non-browser runtime without Web Crypto", async () => {
    const windowDescriptor = Object.getOwnPropertyDescriptor(globalThis, "window");
    const cryptoDescriptor = Object.getOwnPropertyDescriptor(globalThis, "crypto");
    Reflect.deleteProperty(globalThis, "window");
    Object.defineProperty(globalThis, "crypto", {
      configurable: true,
      value: { randomUUID: () => "00000000-0000-4000-8000-000000000001" },
    });
    const suppliedSha256 = "A".repeat(64);
    const { client, requests } = makeClient((request) => {
      if (request.url.endsWith("/files/uploads")) {
        return jsonResponse(
          {
            fileId: FILE_ID,
            uploadId: UPLOAD_ID,
            putUrl: "https://storage.example.test/put/non-browser",
            requiredHeaders: {},
            expiresAt: "",
            maxSizeBytes: 1,
          },
          201,
        );
      }
      if (request.url.startsWith("https://storage.example.test/")) {
        return new Response(null, { status: 200 });
      }
      return jsonResponse({ file: { id: FILE_ID, status: "ready" } });
    });

    try {
      await client.uploadFile(WORKSPACE_ID, {
        filename: "server.txt",
        contentType: "text/plain",
        data: "x",
        sha256: suppliedSha256,
      });

      expect(JSON.parse(requests[0]!.body!).sha256).toBe(suppliedSha256);
    } finally {
      if (windowDescriptor) {
        Object.defineProperty(globalThis, "window", windowDescriptor);
      } else {
        Reflect.deleteProperty(globalThis, "window");
      }
      if (cryptoDescriptor) {
        Object.defineProperty(globalThis, "crypto", cryptoDescriptor);
      } else {
        Reflect.deleteProperty(globalThis, "crypto");
      }
    }
  });

  test("uploadFile runs begin -> signed PUT -> complete and returns the ready file", async () => {
    const begin = {
      fileId: FILE_ID,
      uploadId: UPLOAD_ID,
      putUrl: "https://storage.example.test/put/abc",
      // Realistic backend shape: every real backend (Azure/S3/GCS) puts a
      // lowercase `content-type` into requiredHeaders (see packages/storage/src
      // index.ts:74/152/208). The SDK must rely on this and not also set its own
      // `Content-Type` key, or WHATWG Headers comma-joins the two into
      // "text/plain, text/plain" and the server's COMPLETE check 422s.
      requiredHeaders: {
        "content-type": "text/plain",
        "x-ms-blob-type": "BlockBlob",
      },
      expiresAt: "2026-06-12T01:00:00.000Z",
      maxSizeBytes: 1024 * 1024,
    };
    const file = { id: FILE_ID, status: "ready", filename: "notes.txt" };
    const { client, requests } = makeClient((request) => {
      if (request.url.endsWith("/files/uploads")) {
        return jsonResponse(begin, 201);
      }
      if (request.url.startsWith("https://storage.example.test/")) {
        return new Response(null, { status: 200 });
      }
      if (request.url.endsWith(`/files/uploads/${UPLOAD_ID}/complete`)) {
        return jsonResponse({ file });
      }
      throw new Error(`unexpected request: ${request.url}`);
    });
    const uploaded = await client.uploadFile(WORKSPACE_ID, {
      filename: "notes.txt",
      contentType: "text/plain",
      data: "hello world",
    });
    expect(uploaded).toEqual(file as never);
    expect(requests).toHaveLength(3);
    expect(JSON.parse(requests[0]!.body!)).toEqual({
      filename: "notes.txt",
      contentType: "text/plain",
      sizeBytes: 11,
      sha256: "b94d27b9934d3e08a52e52d7da7dabfac484efe37a5380ee9088f7ace2efcde9",
      multipart: true,
    });
    const put = requests[1]!;
    expect(put.method).toBe("PUT");
    expect(put.url).toBe(begin.putUrl);
    expect(put.credentials).toBe("omit");
    expect(put.headers["x-ms-blob-type"]).toBe("BlockBlob");
    // Regression guard: the PUT must send exactly ONE content-type value. If the
    // SDK redundantly sets a `Content-Type` key alongside the backend's lowercase
    // `content-type`, WHATWG Headers comma-joins them to "text/plain, text/plain",
    // the object store persists that verbatim, and COMPLETE rejects it with a 422
    // ("uploaded object content type does not match file metadata").
    expect(put.headers["content-type"]).toBe("text/plain");
    // API credentials must never be sent to object storage.
    expect(put.headers.authorization).toBeUndefined();
    expect(put.body).toBe("hello world");
    expect(requests[2]!.url).toContain(`/files/uploads/${UPLOAD_ID}/complete`);
  });

  test("uploadFile sends signed parts and retries a failed part on its own", async () => {
    const data = `${"a".repeat(10)}${"b".repeat(10)}${"c".repeat(10)}`;
    const parts = [0, 1, 2].map((index) => ({
      partNumber: index + 1,
      offset: index * 10,
      sizeBytes: 10,
      url: `https://storage.example.test/part/${index + 1}`,
      requiredHeaders: {},
    }));
    const begin = {
      fileId: FILE_ID,
      uploadId: UPLOAD_ID,
      putUrl: parts[0]!.url,
      requiredHeaders: {},
      expiresAt: "2026-06-12T01:00:00.000Z",
      maxSizeBytes: 5 * 1024 ** 4,
      parts,
    };
    const file = { id: FILE_ID, status: "ready", filename: "big.bin" };
    let failedOnce = false;
    const { client, requests } = makeClient((request) => {
      if (request.url.endsWith("/files/uploads")) return jsonResponse(begin, 201);
      if (request.url === parts[1]!.url && !failedOnce) {
        failedOnce = true;
        return new Response("slow down", { status: 503 });
      }
      if (request.url.startsWith("https://storage.example.test/part/")) {
        return new Response(null, { status: 200 });
      }
      if (request.url.endsWith(`/files/uploads/${UPLOAD_ID}/complete`)) {
        return jsonResponse({ file });
      }
      throw new Error(`unexpected request: ${request.url}`);
    });
    const uploaded = await client.uploadFile(WORKSPACE_ID, {
      filename: "big.bin",
      contentType: "application/octet-stream",
      data: new TextEncoder().encode(data),
    });
    expect(uploaded).toEqual(file as never);
    const partPuts = requests.filter((request) => request.url.includes("/part/"));
    expect(partPuts.map((request) => request.method)).toEqual(["PUT", "PUT", "PUT", "PUT"]);
    expect(partPuts.every((request) => request.credentials === "omit")).toBe(true);
    const bodies = new Map(partPuts.map((request) => [request.url, request.body]));
    expect(bodies.get(parts[0]!.url)).toBe("a".repeat(10));
    expect(bodies.get(parts[1]!.url)).toBe("b".repeat(10));
    expect(bodies.get(parts[2]!.url)).toBe("c".repeat(10));
    expect(partPuts.filter((request) => request.url === parts[1]!.url)).toHaveLength(2);
    expect(requests.at(-1)!.url).toContain(`/files/uploads/${UPLOAD_ID}/complete`);
  });

  test("uploadFile does not resend a refused part and starts no further parts", async () => {
    const parts = Array.from({ length: 6 }, (_, index) => ({
      partNumber: index + 1,
      offset: index * 10,
      sizeBytes: 10,
      url: `https://storage.example.test/part/${index + 1}`,
      requiredHeaders: {},
    }));
    const { client, requests } = makeClient(async (request) => {
      if (request.url.endsWith("/files/uploads")) {
        return jsonResponse(
          {
            fileId: FILE_ID,
            uploadId: UPLOAD_ID,
            putUrl: parts[0]!.url,
            requiredHeaders: {},
            expiresAt: "2026-06-12T01:00:00.000Z",
            maxSizeBytes: 5 * 1024 ** 4,
            parts,
          },
          201,
        );
      }
      // An expired signature fails the same way every time.
      if (request.url === parts[1]!.url) return new Response("expired", { status: 403 });
      if (request.url.startsWith("https://storage.example.test/part/")) {
        await new Promise((resolve) => setTimeout(resolve, 20));
        return new Response(null, { status: 200 });
      }
      throw new Error(`unexpected request: ${request.url}`);
    });
    const error = await client
      .uploadFile(WORKSPACE_ID, {
        filename: "big.bin",
        contentType: "application/octet-stream",
        data: new TextEncoder().encode("x".repeat(60)),
      })
      .catch((caught: unknown) => caught);
    expect(error).toMatchObject({ status: 403 });
    const partPuts = requests.filter((request) => request.url.includes("/part/"));
    expect(partPuts.filter((request) => request.url === parts[1]!.url)).toHaveLength(1);
    // Four parts were in flight; the two still queued never started.
    expect(partPuts).toHaveLength(4);
    expect(requests.some((request) => request.url.endsWith("/complete"))).toBe(false);
  });

  test("uploadFile aborts a stalled signed PUT at the caller deadline", async () => {
    const observed: { putSignal?: AbortSignal } = {};
    const { client, requests } = makeClient(async (request) => {
      if (request.url.endsWith("/files/uploads")) {
        return jsonResponse(
          {
            fileId: FILE_ID,
            uploadId: UPLOAD_ID,
            putUrl: "https://storage.example.test/put/stalled",
            requiredHeaders: {},
            expiresAt: "",
            maxSizeBytes: 1,
          },
          201,
        );
      }
      if (request.url.startsWith("https://storage.example.test/")) {
        observed.putSignal = request.signal;
        return await new Promise<Response>(() => undefined);
      }
      throw new Error("complete must not run after a timed-out PUT");
    });

    const error = await client
      .uploadFile(WORKSPACE_ID, {
        filename: "stalled.txt",
        contentType: "text/plain",
        data: "x",
        timeoutMs: 10,
      })
      .then(
        () => null,
        (caught: unknown) => caught,
      );

    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe("File upload timed out. Retry the upload.");
    expect(observed.putSignal?.aborted).toBe(true);
    expect(requests).toHaveLength(2);
    expect(requests.some((request) => request.url.includes("/complete"))).toBe(false);
  });

  test("uploadFile rejects an invalid timeout before creating an upload", async () => {
    const { client, requests } = makeClient(() => {
      throw new Error("fetch must not run for invalid input");
    });
    const error = await client
      .uploadFile(WORKSPACE_ID, {
        filename: "invalid.txt",
        contentType: "text/plain",
        data: "x",
        timeoutMs: 0,
      })
      .then(
        () => null,
        (caught: unknown) => caught,
      );

    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe("File upload timeout must be a positive number");
    expect(requests).toHaveLength(0);
  });

  test("uploadFile preserves a caller-supplied checksum", async () => {
    const suppliedSha256 = "A".repeat(64);
    const { client, requests } = makeClient((request) => {
      if (request.url.endsWith("/files/uploads")) {
        return jsonResponse(
          {
            fileId: FILE_ID,
            uploadId: UPLOAD_ID,
            putUrl: "https://storage.example.test/put/supplied",
            requiredHeaders: {},
            expiresAt: "",
            maxSizeBytes: 1,
          },
          201,
        );
      }
      if (request.url.startsWith("https://storage.example.test/")) {
        return new Response(null, { status: 200 });
      }
      return jsonResponse({ file: { id: FILE_ID, status: "ready" } });
    });

    await client.uploadFile(WORKSPACE_ID, {
      filename: "a",
      contentType: "text/plain",
      data: "x",
      sha256: suppliedSha256,
    });

    expect(JSON.parse(requests[0]!.body!).sha256).toBe(suppliedSha256);
  });

  test("uploadFile lets a caller-sent source PUT its own bytes between begin and complete", async () => {
    const begin = {
      fileId: FILE_ID,
      uploadId: UPLOAD_ID,
      putUrl: "https://storage.example.test/put/video",
      requiredHeaders: { "content-type": "video/quicktime", "x-amz-meta-sha256": "x" },
      expiresAt: "",
      maxSizeBytes: 5_000_000_000,
    };
    const file = { id: FILE_ID, status: "ready", filename: "IMG_0001.MOV" };
    const { client, requests } = makeClient((request) => {
      if (request.url.endsWith("/files/uploads")) return jsonResponse(begin, 201);
      if (request.url.endsWith(`/files/uploads/${UPLOAD_ID}/complete`)) {
        return jsonResponse({ file });
      }
      throw new Error(`the SDK must not send the bytes itself: ${request.url}`);
    });
    const sent: Array<{ url: string; headers: Record<string, string>; sizeBytes: number }> = [];
    const uploaded = await client.uploadFile(WORKSPACE_ID, {
      filename: "IMG_0001.MOV",
      contentType: "video/quicktime",
      data: {
        sizeBytes: 734_003_200,
        send: async ({ url, headers, sizeBytes, signal }) => {
          expect(signal.aborted).toBe(false);
          sent.push({ url, headers, sizeBytes });
          return { status: 200 };
        },
      },
    });

    expect(uploaded).toEqual(file as never);
    // Begin carries the exact size and no digest: the SDK never reads the bytes.
    expect(JSON.parse(requests[0]!.body!)).toEqual({
      filename: "IMG_0001.MOV",
      contentType: "video/quicktime",
      sizeBytes: 734_003_200,
    });
    expect(sent).toEqual([
      { url: begin.putUrl, headers: begin.requiredHeaders, sizeBytes: 734_003_200 },
    ]);
    expect(requests.map((request) => new URL(request.url).pathname)).toEqual([
      `/v1/workspaces/${WORKSPACE_ID}/files/uploads`,
      `/v1/workspaces/${WORKSPACE_ID}/files/uploads/${UPLOAD_ID}/complete`,
    ]);
  });

  test("uploadFile passes a caller-supplied digest through for a caller-sent source", async () => {
    const { client, requests } = makeClient((request) => {
      if (request.url.endsWith("/files/uploads")) {
        return jsonResponse(
          {
            fileId: FILE_ID,
            uploadId: UPLOAD_ID,
            putUrl: "https://storage.example.test/put/photo",
            requiredHeaders: {},
            expiresAt: "",
            maxSizeBytes: 10,
          },
          201,
        );
      }
      return jsonResponse({ file: { id: FILE_ID, status: "ready" } });
    });
    await client.uploadFile(WORKSPACE_ID, {
      filename: "photo.jpg",
      contentType: "image/jpeg",
      sha256: "b".repeat(64),
      data: { sizeBytes: 3, send: async () => ({ status: 201 }) },
    });
    expect(JSON.parse(requests[0]!.body!).sha256).toBe("b".repeat(64));
  });

  test("uploadFile reports a caller-sent PUT's failure status and does not complete", async () => {
    const { client, requests } = makeClient((request) => {
      if (request.url.endsWith("/files/uploads")) {
        return jsonResponse(
          {
            fileId: FILE_ID,
            uploadId: UPLOAD_ID,
            putUrl: "https://storage.example.test/put/denied",
            requiredHeaders: {},
            expiresAt: "",
            maxSizeBytes: 10,
          },
          201,
        );
      }
      throw new Error("complete must not run after a failed PUT");
    });
    const error = await client
      .uploadFile(WORKSPACE_ID, {
        filename: "clip.mp4",
        contentType: "video/mp4",
        data: { sizeBytes: 3, send: async () => ({ status: 403 }) },
      })
      .then(
        () => null,
        (caught: unknown) => caught,
      );
    expect(error).toBeInstanceOf(OpenGeniApiError);
    expect((error as OpenGeniApiError).status).toBe(403);
    expect(requests).toHaveLength(1);
  });

  test("uploadFile aborts a caller-sent PUT at the deadline", async () => {
    const observed: { signal?: AbortSignal } = {};
    const { client } = makeClient((request) => {
      if (request.url.endsWith("/files/uploads")) {
        return jsonResponse(
          {
            fileId: FILE_ID,
            uploadId: UPLOAD_ID,
            putUrl: "https://storage.example.test/put/stalled-source",
            requiredHeaders: {},
            expiresAt: "",
            maxSizeBytes: 10,
          },
          201,
        );
      }
      throw new Error("complete must not run after a timed-out PUT");
    });
    const error = await client
      .uploadFile(WORKSPACE_ID, {
        filename: "clip.mp4",
        contentType: "video/mp4",
        timeoutMs: 10,
        data: {
          sizeBytes: 3,
          send: ({ signal }) => {
            observed.signal = signal;
            return new Promise(() => undefined);
          },
        },
      })
      .then(
        () => null,
        (caught: unknown) => caught,
      );
    expect((error as Error).message).toBe("File upload timed out. Retry the upload.");
    expect(observed.signal?.aborted).toBe(true);
  });

  test("uploadFile stops the PUT in flight and never completes when the caller cancels", async () => {
    const controller = new AbortController();
    const observed: { signal?: AbortSignal } = {};
    const { client, requests } = makeClient((request) => {
      if (request.url.endsWith("/files/uploads")) {
        return jsonResponse(
          {
            fileId: FILE_ID,
            uploadId: UPLOAD_ID,
            putUrl: "https://storage.example.test/put/cancelled",
            requiredHeaders: {},
            expiresAt: "",
            maxSizeBytes: 10,
          },
          201,
        );
      }
      throw new Error("complete must not run after a cancelled PUT");
    });
    const pending = client.uploadFile(WORKSPACE_ID, {
      filename: "clip.mp4",
      contentType: "video/mp4",
      signal: controller.signal,
      data: {
        sizeBytes: 3,
        send: ({ signal }) => {
          observed.signal = signal;
          controller.abort();
          return new Promise(() => undefined);
        },
      },
    });
    const error = await pending.then(
      () => null,
      (caught: unknown) => caught,
    );
    expect((error as Error).message).toBe("File upload was cancelled.");
    expect(observed.signal?.aborted).toBe(true);
    expect(requests).toHaveLength(1);

    const { client: unused, requests: none } = makeClient(() => {
      throw new Error("an already-cancelled upload must not start");
    });
    const early = await unused
      .uploadFile(WORKSPACE_ID, {
        filename: "a.txt",
        contentType: "text/plain",
        data: "x",
        signal: controller.signal,
      })
      .then(
        () => null,
        (caught: unknown) => caught,
      );
    expect((early as Error).message).toBe("File upload was cancelled.");
    expect(none).toHaveLength(0);
  });

  test("uploadFile rejects a caller-sent source without an exact size before any request", async () => {
    const { client, requests } = makeClient(() => {
      throw new Error("fetch must not run for invalid input");
    });
    for (const sizeBytes of [0, -1, 1.5, Number.NaN]) {
      const error = await client
        .uploadFile(WORKSPACE_ID, {
          filename: "clip.mp4",
          contentType: "video/mp4",
          data: { sizeBytes, send: async () => ({ status: 200 }) },
        })
        .then(
          () => null,
          (caught: unknown) => caught,
        );
      expect((error as Error).message).toBe(
        "File upload size must be a positive whole number of bytes",
      );
    }
    expect(requests).toHaveLength(0);
  });

  test("uploadFile snapshots an ArrayBuffer before hashing and uploading it", async () => {
    const data = new ArrayBuffer(5);
    new Uint8Array(data).set(new TextEncoder().encode("hello"));
    const { client, requests } = makeClient((request) => {
      if (request.url.endsWith("/files/uploads")) {
        new Uint8Array(data).fill("x".charCodeAt(0));
        return jsonResponse(
          {
            fileId: FILE_ID,
            uploadId: UPLOAD_ID,
            putUrl: "https://storage.example.test/put/snapshot",
            requiredHeaders: {},
            expiresAt: "",
            maxSizeBytes: 5,
          },
          201,
        );
      }
      if (request.url.startsWith("https://storage.example.test/")) {
        return new Response(null, { status: 200 });
      }
      return jsonResponse({ file: { id: FILE_ID, status: "ready" } });
    });

    await client.uploadFile(WORKSPACE_ID, {
      filename: "snapshot.txt",
      contentType: "text/plain",
      data,
    });

    expect(JSON.parse(requests[0]!.body!).sha256).toBe(
      "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824",
    );
    expect(requests[1]!.body).toBe("hello");
  });

  test("uploadFile surfaces a failed signed PUT as OpenGeniApiError without completing", async () => {
    const { client, requests } = makeClient((request) => {
      if (request.url.endsWith("/files/uploads")) {
        return jsonResponse(
          {
            fileId: FILE_ID,
            uploadId: UPLOAD_ID,
            putUrl: "https://storage.example.test/put/x",
            requiredHeaders: {},
            expiresAt: "",
            maxSizeBytes: 1,
          },
          201,
        );
      }
      return new Response("denied", { status: 403 });
    });
    const error = await client
      .uploadFile(WORKSPACE_ID, {
        filename: "a",
        contentType: "text/plain",
        data: "x",
      })
      .then(
        () => null,
        (caught: unknown) => caught,
      );
    expect(error).toBeInstanceOf(OpenGeniApiError);
    expect((error as OpenGeniApiError).status).toBe(403);
    expect(requests.some((request) => request.url.includes("/complete"))).toBe(false);
  });

  test("uploadFile discards raw HTML gateway PUT failures and never completes", async () => {
    const correlationId = "storage-edge-503";
    const { client, requests } = makeClient((request) => {
      if (request.url.endsWith("/files/uploads")) {
        return jsonResponse(
          {
            fileId: FILE_ID,
            uploadId: UPLOAD_ID,
            putUrl: "https://storage.example.test/put/gateway",
            requiredHeaders: {},
            expiresAt: "",
            maxSizeBytes: 1,
          },
          201,
        );
      }
      return new Response("<html><body>proxy detail must not escape</body></html>", {
        status: 503,
        headers: {
          "content-type": "text/html",
          [OPENGENI_CORRELATION_HEADER]: correlationId,
        },
      });
    });

    const error = await client
      .uploadFile(WORKSPACE_ID, {
        filename: "a",
        contentType: "text/plain",
        data: "x",
      })
      .then(
        () => null,
        (caught: unknown) => caught,
      );

    expect(error).toBeInstanceOf(OpenGeniApiError);
    expect(error).toMatchObject({
      status: 503,
      code: "upstream_unavailable",
      retryable: true,
      correlationId,
      outcomeUnknown: true,
      body: "",
      message: `The workspace is temporarily unavailable — retry. Reference: ${correlationId}.`,
    });
    expect(requests).toHaveLength(2);
    expect(requests.some((request) => request.url.includes("/complete"))).toBe(false);
  });

  test("getFile and createFileDownloadUrl hit the expected endpoints", async () => {
    const { client, requests } = makeClient(() =>
      jsonResponse({
        url: "https://storage.example.test/get/x",
        expiresAt: "",
      }),
    );
    await client.getFile(WORKSPACE_ID, FILE_ID);
    await client.createFileDownloadUrl(WORKSPACE_ID, FILE_ID);
    expect(requests.map((request) => `${request.method} ${new URL(request.url).pathname}`)).toEqual(
      [
        `GET /v1/workspaces/${WORKSPACE_ID}/files/${FILE_ID}`,
        `POST /v1/workspaces/${WORKSPACE_ID}/files/${FILE_ID}/download-url`,
      ],
    );
  });

  test("listFiles preserves ownership filters and the opaque page cursor", async () => {
    const { client, requests } = makeClient(() => jsonResponse({ files: [], nextCursor: null }));
    expect(
      await client.listFiles(WORKSPACE_ID, {
        scope: "personal",
        limit: 12,
        cursor: "opaque/page+cursor",
      }),
    ).toEqual({ files: [], nextCursor: null });
    const url = new URL(requests[0]!.url);
    expect(requests[0]!.method).toBe("GET");
    expect(url.pathname).toBe(`/v1/workspaces/${WORKSPACE_ID}/files`);
    expect(Object.fromEntries(url.searchParams)).toEqual({
      scope: "personal",
      limit: "12",
      cursor: "opaque/page+cursor",
    });
  });

  test("reads retained metadata and one authenticated bounded API range", async () => {
    const metadata = {
      available: true as const,
      artifactId: FILE_ID,
      kind: "tool_result" as const,
      contentType: "application/json",
      originalBytes: 5_000_000,
      sha256: "a".repeat(64),
      retainedAt: "2026-07-21T00:00:00.000Z",
      retention: { policy: "workspace_file" as const, expiresAt: null },
      retrieval: {
        method: "GET" as const,
        path: `/v1/workspaces/${WORKSPACE_ID}/artifacts/${FILE_ID}/content`,
        acceptRanges: "bytes" as const,
        maxRangeBytes: RETAINED_OUTPUT_MAX_PAGE_BYTES,
      },
    };
    const expected = new Uint8Array([4, 5, 6, 7]);
    const { client, requests } = makeClient((request) => {
      if (request.url.endsWith(`/artifacts/${FILE_ID}`)) return jsonResponse(metadata);
      if (request.url.endsWith(`/artifacts/${FILE_ID}/content`)) {
        return new Response(expected, {
          status: 206,
          headers: {
            "Accept-Ranges": "bytes",
            "Content-Length": String(expected.byteLength),
            "Content-Range": "bytes 4-7/5000000",
            "Content-Type": "application/json",
          },
        });
      }
      throw new Error(`unexpected request: ${request.url}`);
    });

    expect(await client.getRetainedArtifact(WORKSPACE_ID, FILE_ID)).toEqual(metadata);
    const content = await client.getRetainedArtifactContent(WORKSPACE_ID, FILE_ID, {
      range: "bytes=4-7",
    });
    expect(content).toEqual({
      bytes: expected,
      status: 206,
      contentType: "application/json",
      contentLength: 4,
      contentRange: "bytes 4-7/5000000",
      acceptRanges: "bytes",
    });
    expect(requests.map((request) => new URL(request.url).pathname)).toEqual([
      `/v1/workspaces/${WORKSPACE_ID}/artifacts/${FILE_ID}`,
      `/v1/workspaces/${WORKSPACE_ID}/artifacts/${FILE_ID}/content`,
    ]);
    expect(requests[1]!.headers.range).toBe("bytes=4-7");
    expect(requests[1]!.headers.authorization).toBe("Bearer og_test_key");
    expect(requests.some((request) => request.url.includes("download-url"))).toBeFalse();
  });

  test("fails closed when retained content exceeds the SDK byte ceiling", async () => {
    let cancelReason: unknown;
    const oversized = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(new Uint8Array(RETAINED_OUTPUT_MAX_PAGE_BYTES + 1));
      },
      cancel(reason) {
        cancelReason = reason;
      },
    });
    const { client } = makeClient(
      () =>
        new Response(oversized, {
          status: 206,
          headers: {
            "Accept-Ranges": "bytes",
            "Content-Range": `bytes 0-${RETAINED_OUTPUT_MAX_PAGE_BYTES}/${RETAINED_OUTPUT_MAX_PAGE_BYTES + 1}`,
          },
        }),
    );
    const error = await client.getRetainedArtifactContent(WORKSPACE_ID, FILE_ID).then(
      () => null,
      (caught: unknown) => caught,
    );
    expect(error).toBeInstanceOf(OpenGeniApiError);
    expect((error as OpenGeniApiError).status).toBe(502);
    expect((error as OpenGeniApiError).body).toContain("exceeds the SDK byte limit");
    expect(cancelReason).toBe("retained artifact response exceeded the SDK byte limit");
  });

  test("cancels retained content rejected from response headers before reading bytes", async () => {
    let cancelReason: unknown;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(new Uint8Array([1]));
      },
      cancel(reason) {
        cancelReason = reason;
      },
    });
    const { client } = makeClient(
      () =>
        new Response(body, {
          status: 206,
          headers: {
            "Accept-Ranges": "bytes",
            "Content-Length": String(RETAINED_OUTPUT_MAX_PAGE_BYTES + 1),
          },
        }),
    );

    await expect(client.getRetainedArtifactContent(WORKSPACE_ID, FILE_ID)).rejects.toThrow(
      "exceeds the SDK byte limit",
    );
    expect(cancelReason).toBe("invalid retained artifact content-length");
  });

  test("assembles a retained screenshot across authenticated ranges with bounded retry and SHA", async () => {
    const bytes = new Uint8Array(RETAINED_OUTPUT_MAX_PAGE_BYTES + 17);
    for (let index = 0; index < bytes.byteLength; index += 1) bytes[index] = index % 251;
    const digest = await crypto.subtle.digest("SHA-256", bytes.slice().buffer);
    const sha256 = new Uint8Array(digest).toHex();
    const metadata = {
      available: true as const,
      artifactId: FILE_ID,
      kind: "computer_screenshot" as const,
      contentType: "image/png",
      originalBytes: bytes.byteLength,
      sha256,
      retainedAt: "2026-07-31T00:00:00.000Z",
      dimensions: { width: 1024, height: 768 },
      retention: {
        policy: "session_screenshot" as const,
        expiresAt: "2026-08-30T00:00:00.000Z",
      },
      retrieval: {
        method: "GET" as const,
        path: `/v1/workspaces/${WORKSPACE_ID}/sessions/${SESSION_ID}/artifacts/${FILE_ID}/content`,
        acceptRanges: "bytes" as const,
        maxRangeBytes: RETAINED_OUTPUT_MAX_PAGE_BYTES,
      },
    };
    let retried = false;
    const { client, requests } = makeClient((request) => {
      const path = new URL(request.url).pathname;
      if (path.endsWith(`/artifacts/${FILE_ID}`)) return jsonResponse(metadata);
      const match = /^bytes=(\d+)-(\d+)$/.exec(request.headers.range ?? "");
      if (!match) throw new Error("missing exact screenshot range");
      const start = Number(match[1]);
      const end = Number(match[2]);
      if (start === RETAINED_OUTPUT_MAX_PAGE_BYTES && !retried) {
        retried = true;
        return jsonResponse({ message: "temporary" }, 503);
      }
      const page = bytes.slice(start, end + 1);
      return new Response(page, {
        status: 206,
        headers: {
          "Accept-Ranges": "bytes",
          "Content-Length": String(page.byteLength),
          "Content-Range": `bytes ${start}-${end}/${bytes.byteLength}`,
          "Content-Type": "image/png",
        },
      });
    });

    const downloaded = await client.downloadRetainedScreenshot(WORKSPACE_ID, SESSION_ID, FILE_ID);
    expect(downloaded.metadata).toEqual(metadata);
    expect(downloaded.bytes).toEqual(bytes);
    expect(requests.filter((request) => request.headers.range)).toHaveLength(3);
    expect(
      requests.every((request) => request.headers.authorization === "Bearer og_test_key"),
    ).toBe(true);
  });

  test.each([
    ["computer_screenshot", "image/png", true],
    ["computer_screenshot", "image/jpeg", true],
    ["computer_screenshot", "image/webp", true],
    ["browser_screenshot", "image/png", true],
    ["browser_screenshot", "image/jpeg", true],
    ["browser_screenshot", "image/webp", true],
    ["computer_screenshot", "image/svg+xml", false],
    ["browser_screenshot", "image/svg+xml", false],
    ["generated_image", "image/jpeg", false],
  ] as const)(
    "validates retained %s %s before screenshot download",
    async (kind, contentType, supported) => {
      const bytes = Uint8Array.of(0xff, 0xd8, 0xff, 0xd9);
      const sha256 = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes.buffer)).toHex();
      const metadata = {
        available: true as const,
        artifactId: FILE_ID,
        kind,
        contentType,
        originalBytes: bytes.byteLength,
        sha256,
        retainedAt: "2026-09-24T00:00:00.000Z",
        dimensions: { width: 1440, height: 900 },
        retention: {
          policy: "session_screenshot" as const,
          expiresAt: "2026-10-24T00:00:00.000Z",
        },
        retrieval: {
          method: "GET" as const,
          path: `/v1/workspaces/${WORKSPACE_ID}/sessions/${SESSION_ID}/artifacts/${FILE_ID}/content`,
          acceptRanges: "bytes" as const,
          maxRangeBytes: RETAINED_OUTPUT_MAX_PAGE_BYTES,
        },
      };
      const { client, requests } = makeClient((request) =>
        request.url.endsWith(`/artifacts/${FILE_ID}`)
          ? jsonResponse(metadata)
          : new Response(bytes, {
              status: 206,
              headers: {
                "Accept-Ranges": "bytes",
                "Content-Length": String(bytes.byteLength),
                "Content-Range": `bytes 0-${bytes.byteLength - 1}/${bytes.byteLength}`,
                "Content-Type": contentType,
              },
            }),
      );

      if (!supported) {
        await expect(
          client.downloadRetainedScreenshot(WORKSPACE_ID, SESSION_ID, FILE_ID),
        ).rejects.toThrow("retained screenshot metadata is invalid");
        expect(requests).toHaveLength(1);
        return;
      }
      const downloaded = await client.downloadRetainedScreenshot(WORKSPACE_ID, SESSION_ID, FILE_ID);
      expect(downloaded.metadata).toEqual(metadata);
      expect(downloaded.bytes).toEqual(bytes);
      expect(requests.map((request) => request.headers.range)).toEqual([undefined, "bytes=0-3"]);
    },
  );

  test("validates a generated-image receipt before minting its zero-copy URL", async () => {
    const reference = {
      available: true as const,
      artifactId: FILE_ID,
      kind: "generated_image" as const,
      contentType: "image/png",
      originalBytes: 1024,
      sha256: "a".repeat(64),
      retainedAt: "2026-08-08T00:00:00.000Z",
      dimensions: { width: 1024, height: 1024 },
      retention: { policy: "workspace_file" as const, expiresAt: null },
      retrieval: {
        method: "GET" as const,
        path: `/v1/workspaces/${WORKSPACE_ID}/artifacts/${FILE_ID}/content`,
        acceptRanges: "bytes" as const,
        maxRangeBytes: RETAINED_OUTPUT_MAX_PAGE_BYTES,
      },
    };
    const { client, requests } = makeClient(() =>
      jsonResponse({
        url: "https://storage.example.test/generated.png?signature=test",
        expiresAt: "2026-08-08T00:15:00.000Z",
      }),
    );
    expect(await client.createRetainedArtifactDownloadUrl(WORKSPACE_ID, reference)).toEqual({
      url: "https://storage.example.test/generated.png?signature=test",
      expiresAt: "2026-08-08T00:15:00.000Z",
    });
    expect(new URL(requests[0]!.url).pathname).toBe(
      `/v1/workspaces/${WORKSPACE_ID}/files/${FILE_ID}/download-url`,
    );

    await expect(
      client.createRetainedArtifactDownloadUrl(WORKSPACE_ID, {
        ...reference,
        retrieval: {
          ...reference.retrieval,
          path: reference.retrieval.path + "/wrong",
        },
      }),
    ).rejects.toThrow("receipt is invalid");
    expect(requests).toHaveLength(1);

    const unsafe = makeClient(() =>
      jsonResponse({
        url: "javascript:alert(1)",
        expiresAt: "2026-08-08T00:15:00.000Z",
      }),
    ).client;
    await expect(unsafe.createRetainedArtifactDownloadUrl(WORKSPACE_ID, reference)).rejects.toThrow(
      "unsafe",
    );
  });
});

describe("OpenGeniClient documents", () => {
  test("omits undefined Knowledge entry query values", async () => {
    const { client, requests } = makeClient(() => jsonResponse({ id: DOCUMENT_ID }));
    // JavaScript callers can still pass explicit undefined values even though
    // exactOptionalPropertyTypes keeps TypeScript callers from doing so.
    await client.getKnowledgeEntry(WORKSPACE_ID, DOCUMENT_ID, {
      revisionId: undefined,
      view: undefined,
    } as never);
    expect(requests).toHaveLength(1);
    expect(requests[0]?.url).toBe(
      `https://api.example.test/v1/workspaces/${WORKSPACE_ID}/knowledge/entries/${DOCUMENT_ID}`,
    );
  });

  test("bases, documents, reindex, and search", async () => {
    const { client, requests } = makeClient((request) =>
      request.url.endsWith("/search")
        ? jsonResponse({ results: [] })
        : jsonResponse({ id: BASE_ID }),
    );
    await client.createDocumentBase(WORKSPACE_ID, { name: "runbooks" });
    await client.listDocumentBases(WORKSPACE_ID);
    await client.getDocumentBase(WORKSPACE_ID, BASE_ID);
    await client.addDocument(WORKSPACE_ID, BASE_ID, { fileId: FILE_ID });
    await client.listDocuments(WORKSPACE_ID, BASE_ID);
    await client.listAccessibleDocuments(WORKSPACE_ID);
    await client.getDocumentOriginalFile(WORKSPACE_ID, DOCUMENT_ID);
    await client.createDocumentOriginalFileDownloadUrl(WORKSPACE_ID, DOCUMENT_ID);
    await client.reindexDocument(WORKSPACE_ID, BASE_ID, DOCUMENT_ID);
    await client.listKnowledgeEntries(WORKSPACE_ID, {
      view: "published",
      query: "azure",
      limit: 5,
    });
    await client.getKnowledgeEntry(WORKSPACE_ID, DOCUMENT_ID);
    await client.saveKnowledgeEntry(WORKSPACE_ID, {
      operationId: FILE_ID,
      entryId: DOCUMENT_ID,
      expectedVersion: 0,
      entry: {
        title: "Renewal decision",
        content: "Retain the renewal decision.",
        kind: "decision",
      },
    });
    await client.reviewKnowledgeEntry(WORKSPACE_ID, {
      operationId: FILE_ID,
      entryId: DOCUMENT_ID,
      revisionId: BASE_ID,
      expectedVersion: 1,
      decision: "approve",
    });
    await client.createKnowledgeDrop(WORKSPACE_ID, {
      text: "meeting notes",
      visibility: "private",
      agentAccess: false,
    });
    await client.moveDocument(WORKSPACE_ID, DOCUMENT_ID);
    await client.reclassifyDocumentAuthority(WORKSPACE_ID, DOCUMENT_ID, {
      operationId: FILE_ID,
      expectedAuthority: {
        kind: "workspace",
        workspaceId: WORKSPACE_ID,
        subjectId: null,
        authorityId: null,
      },
      targetAuthorityKind: "personal",
    });
    await client.listDocumentAuthorityReclassifications(WORKSPACE_ID, DOCUMENT_ID, {
      limit: 1,
      cursor: "opaque-cursor",
    });
    await client.runDocumentDefaultCollectionBackfill(WORKSPACE_ID, {
      runId: BASE_ID,
      operationId: FILE_ID,
      batchSize: 10,
    });
    await client.listDocumentDefaultCollectionBackfillRuns(WORKSPACE_ID, {
      limit: 2,
      cursor: "backfill-run-cursor",
    });
    await client.getDocumentDefaultCollectionBackfillAudit(WORKSPACE_ID, BASE_ID, {
      limit: 3,
      operationCursor: "operation-cursor",
      receiptCursor: "receipt-cursor",
    });
    await client.listOrganizationDocumentAuthorityReclassifications(WORKSPACE_ID, {
      limit: 4,
      cursor: "organization-reclassification-cursor",
    });
    expect(requests.map((request) => `${request.method} ${new URL(request.url).pathname}`)).toEqual(
      [
        `POST /v1/workspaces/${WORKSPACE_ID}/document-bases`,
        `GET /v1/workspaces/${WORKSPACE_ID}/document-bases`,
        `GET /v1/workspaces/${WORKSPACE_ID}/document-bases/${BASE_ID}`,
        `POST /v1/workspaces/${WORKSPACE_ID}/document-bases/${BASE_ID}/documents`,
        `GET /v1/workspaces/${WORKSPACE_ID}/document-bases/${BASE_ID}/documents`,
        `GET /v1/workspaces/${WORKSPACE_ID}/documents`,
        `GET /v1/workspaces/${WORKSPACE_ID}/documents/${DOCUMENT_ID}/original-file`,
        `POST /v1/workspaces/${WORKSPACE_ID}/documents/${DOCUMENT_ID}/original-file/download-url`,
        `POST /v1/workspaces/${WORKSPACE_ID}/document-bases/${BASE_ID}/documents/${DOCUMENT_ID}/reindex`,
        `POST /v1/workspaces/${WORKSPACE_ID}/knowledge/entries/search`,
        `GET /v1/workspaces/${WORKSPACE_ID}/knowledge/entries/${DOCUMENT_ID}`,
        `POST /v1/workspaces/${WORKSPACE_ID}/knowledge/entries`,
        `POST /v1/workspaces/${WORKSPACE_ID}/knowledge/entries/${DOCUMENT_ID}/review`,
        `POST /v1/workspaces/${WORKSPACE_ID}/knowledge/drops`,
        `POST /v1/workspaces/${WORKSPACE_ID}/documents/${DOCUMENT_ID}/move`,
        `POST /v1/workspaces/${WORKSPACE_ID}/documents/${DOCUMENT_ID}/authority-reclassifications`,
        `GET /v1/workspaces/${WORKSPACE_ID}/documents/${DOCUMENT_ID}/authority-reclassifications`,
        `POST /v1/workspaces/${WORKSPACE_ID}/document-default-collection-backfills`,
        `GET /v1/workspaces/${WORKSPACE_ID}/document-default-collection-backfills`,
        `GET /v1/workspaces/${WORKSPACE_ID}/document-default-collection-backfills/${BASE_ID}`,
        `GET /v1/workspaces/${WORKSPACE_ID}/document-authority-reclassifications`,
      ],
    );
    expect(JSON.parse(requests[9]!.body!)).toEqual({
      view: "published",
      query: "azure",
      limit: 5,
    });
    expect(JSON.parse(requests[11]!.body!)).toEqual({
      operationId: FILE_ID,
      entryId: DOCUMENT_ID,
      expectedVersion: 0,
      entry: {
        title: "Renewal decision",
        content: "Retain the renewal decision.",
        kind: "decision",
      },
    });
    expect(JSON.parse(requests[12]!.body!)).toEqual({
      operationId: FILE_ID,
      revisionId: BASE_ID,
      expectedVersion: 1,
      decision: "approve",
    });
    expect(JSON.parse(requests[13]!.body!)).toEqual({
      text: "meeting notes",
      visibility: "private",
      agentAccess: false,
    });
    expect(JSON.parse(requests[14]!.body!)).toEqual({});
    expect(JSON.parse(requests[15]!.body!)).toEqual({
      operationId: FILE_ID,
      expectedAuthority: {
        kind: "workspace",
        workspaceId: WORKSPACE_ID,
        subjectId: null,
        authorityId: null,
      },
      targetAuthorityKind: "personal",
    });
    expect(new URL(requests[16]!.url).searchParams.get("limit")).toBe("1");
    expect(new URL(requests[16]!.url).searchParams.get("cursor")).toBe("opaque-cursor");
    expect(JSON.parse(requests[17]!.body!)).toEqual({
      runId: BASE_ID,
      operationId: FILE_ID,
      batchSize: 10,
    });
    expect(Object.fromEntries(new URL(requests[18]!.url).searchParams)).toEqual({
      limit: "2",
      cursor: "backfill-run-cursor",
    });
    expect(Object.fromEntries(new URL(requests[19]!.url).searchParams)).toEqual({
      limit: "3",
      operationCursor: "operation-cursor",
      receiptCursor: "receipt-cursor",
    });
    expect(Object.fromEntries(new URL(requests[20]!.url).searchParams)).toEqual({
      limit: "4",
      cursor: "organization-reclassification-cursor",
    });
  });

  test("deleteDocument DELETEs the document and resolves on 204", async () => {
    const { client, requests } = makeClient(() => new Response(null, { status: 204 }));
    await client.deleteDocument(WORKSPACE_ID, BASE_ID, DOCUMENT_ID);
    expect(requests.map((request) => `${request.method} ${new URL(request.url).pathname}`)).toEqual(
      [`DELETE /v1/workspaces/${WORKSPACE_ID}/document-bases/${BASE_ID}/documents/${DOCUMENT_ID}`],
    );
    expect(requests[0]!.body).toBeNull();
  });
});

describe("OpenGeniClient capabilities", () => {
  test("list, create, enable, disable, and registry discovery (id is URL-encoded)", async () => {
    const { client, requests } = makeClient(() => jsonResponse({ items: [], installations: [] }));
    await client.listCapabilities(WORKSPACE_ID);
    await client.createCapability(WORKSPACE_ID, {
      kind: "mcp",
      name: "Acme MCP",
      endpointUrl: "https://mcp.example.test",
    });
    await client.enableCapability(WORKSPACE_ID, "mcp:acme/tools", {
      headers: { Authorization: "Bearer t" },
    });
    await client.disableCapability(WORKSPACE_ID, "mcp:acme/tools");
    await client.discoverMcpCapabilities(WORKSPACE_ID, {
      query: "github",
      limit: 10,
    });
    expect(
      requests.map(
        (request) =>
          `${request.method} ${new URL(request.url).pathname}${new URL(request.url).search}`,
      ),
    ).toEqual([
      `GET /v1/workspaces/${WORKSPACE_ID}/capabilities`,
      `POST /v1/workspaces/${WORKSPACE_ID}/capabilities`,
      `POST /v1/workspaces/${WORKSPACE_ID}/capabilities/mcp%3Aacme%2Ftools/enable`,
      `POST /v1/workspaces/${WORKSPACE_ID}/capabilities/mcp%3Aacme%2Ftools/disable`,
      `GET /v1/workspaces/${WORKSPACE_ID}/capabilities/discovery/mcp-registry?query=github&limit=10`,
    ]);
  });

  test("previews, installs, impact-checks, and uninstalls immutable Skills", async () => {
    const { client, requests } = makeClient(() => jsonResponse({}));
    const sourceUrl = "https://skills.sh/acme/skills/release-operator";
    const capabilityId = "skill:release-operator-deadbeef1234";
    await client.previewSkillImport(WORKSPACE_ID, { url: sourceUrl });
    await client.installSkill(WORKSPACE_ID, {
      url: sourceUrl,
      expectedSourceCommit: "a".repeat(40),
      expectedContentSha256: "b".repeat(64),
    });
    await client.previewSkillUninstall(WORKSPACE_ID, capabilityId);
    await client.uninstallSkill(WORKSPACE_ID, capabilityId, {
      expectedInstallationVersion: 3,
    });

    expect(requests.map((request) => `${request.method} ${new URL(request.url).pathname}`)).toEqual(
      [
        `POST /v1/workspaces/${WORKSPACE_ID}/skills/preview`,
        `POST /v1/workspaces/${WORKSPACE_ID}/skills/install`,
        `GET /v1/workspaces/${WORKSPACE_ID}/skills/skill%3Arelease-operator-deadbeef1234/uninstall-preview`,
        `DELETE /v1/workspaces/${WORKSPACE_ID}/skills/skill%3Arelease-operator-deadbeef1234`,
      ],
    );
    expect(JSON.parse(requests[0]!.body!)).toEqual({ url: sourceUrl });
    expect(JSON.parse(requests[1]!.body!)).toEqual({
      url: sourceUrl,
      expectedSourceCommit: "a".repeat(40),
      expectedContentSha256: "b".repeat(64),
    });
    expect(JSON.parse(requests[3]!.body!)).toEqual({
      expectedInstallationVersion: 3,
    });
  });

  test("previews, installs, lists, impact-checks, and uninstalls API Integrations", async () => {
    const { client, requests } = makeClient(() => jsonResponse({ integrations: [] }));
    const source = {
      kind: "openapi" as const,
      url: "https://api.example.test/openapi.json",
    };
    const capabilityId = "api:openapi:example-deadbeef1234";
    await client.listIntegrationDefinitions(WORKSPACE_ID);
    await client.previewApiIntegration(WORKSPACE_ID, { source });
    await client.installApiIntegration(WORKSPACE_ID, {
      source,
      expectedRevisionId: "openapi:aaaaaaaaaaaaaaaaaaaaaaaa",
      expectedContentSha256: "b".repeat(64),
      allowedTools: ["list_items"],
    });
    await client.listApiIntegrations(WORKSPACE_ID);
    await client.previewApiIntegrationUninstall(WORKSPACE_ID, capabilityId, "finance");
    await client.uninstallApiIntegration(WORKSPACE_ID, capabilityId, "finance", {
      expectedInstallationVersion: 4,
      expectedInstanceVersion: 2,
    });
    await client.listIntegrationFacets(WORKSPACE_ID, capabilityId, "finance");
    await client.configureIntegrationFacet(WORKSPACE_ID, capabilityId, "finance", "mail-inbox", {
      displayName: "Finance inbox",
      config: { unreadOnly: true },
      idempotencyKey: "00000000-0000-4000-8000-000000000301",
    });
    await client.browseGoogleDriveFacetSource(
      WORKSPACE_ID,
      capabilityId,
      "finance",
      "drive-content",
      {
        parentId: "folder/a",
        pageToken: "next page",
      },
    );
    await client.saveGoogleDriveFacetSource(
      WORKSPACE_ID,
      capabilityId,
      "finance",
      "drive-content",
      {
        sources: [
          {
            id: "folder/a",
            name: "Finance",
            mimeType: "application/vnd.google-apps.folder",
            driveId: null,
          },
        ],
        destination: { authorityKind: "workspace", collectionId: null },
        syncCadence: "hourly",
        syncEnabled: true,
        readPolicy: "allow",
        expectedVersion: 4,
        idempotencyKey: "00000000-0000-4000-8000-000000000305",
      },
    );
    await client.pauseIntegrationFacet(WORKSPACE_ID, capabilityId, "finance", "mail-inbox", {
      expectedVersion: 1,
      idempotencyKey: "00000000-0000-4000-8000-000000000302",
    });
    await client.resumeIntegrationFacet(WORKSPACE_ID, capabilityId, "finance", "mail-inbox", {
      expectedVersion: 2,
      idempotencyKey: "00000000-0000-4000-8000-000000000303",
    });
    await client.removeIntegrationFacet(WORKSPACE_ID, capabilityId, "finance", "mail-inbox", {
      expectedVersion: 3,
      idempotencyKey: "00000000-0000-4000-8000-000000000304",
    });

    expect(requests.map((request) => `${request.method} ${new URL(request.url).pathname}`)).toEqual(
      [
        `GET /v1/workspaces/${WORKSPACE_ID}/integrations/definitions`,
        `POST /v1/workspaces/${WORKSPACE_ID}/integrations/preview`,
        `POST /v1/workspaces/${WORKSPACE_ID}/integrations/install`,
        `GET /v1/workspaces/${WORKSPACE_ID}/integrations`,
        `GET /v1/workspaces/${WORKSPACE_ID}/integrations/api%3Aopenapi%3Aexample-deadbeef1234/instances/finance/uninstall-preview`,
        `DELETE /v1/workspaces/${WORKSPACE_ID}/integrations/api%3Aopenapi%3Aexample-deadbeef1234/instances/finance`,
        `GET /v1/workspaces/${WORKSPACE_ID}/integrations/api%3Aopenapi%3Aexample-deadbeef1234/instances/finance/facets`,
        `PUT /v1/workspaces/${WORKSPACE_ID}/integrations/api%3Aopenapi%3Aexample-deadbeef1234/instances/finance/facets/mail-inbox`,
        `GET /v1/workspaces/${WORKSPACE_ID}/integrations/api%3Aopenapi%3Aexample-deadbeef1234/instances/finance/facets/drive-content/browse`,
        `PUT /v1/workspaces/${WORKSPACE_ID}/integrations/api%3Aopenapi%3Aexample-deadbeef1234/instances/finance/facets/drive-content/source`,
        `POST /v1/workspaces/${WORKSPACE_ID}/integrations/api%3Aopenapi%3Aexample-deadbeef1234/instances/finance/facets/mail-inbox/pause`,
        `POST /v1/workspaces/${WORKSPACE_ID}/integrations/api%3Aopenapi%3Aexample-deadbeef1234/instances/finance/facets/mail-inbox/resume`,
        `DELETE /v1/workspaces/${WORKSPACE_ID}/integrations/api%3Aopenapi%3Aexample-deadbeef1234/instances/finance/facets/mail-inbox`,
      ],
    );
    expect(JSON.parse(requests[1]!.body!)).toEqual({ source });
    expect(JSON.parse(requests[2]!.body!)).toEqual({
      source,
      expectedRevisionId: "openapi:aaaaaaaaaaaaaaaaaaaaaaaa",
      expectedContentSha256: "b".repeat(64),
      allowedTools: ["list_items"],
    });
    expect(JSON.parse(requests[5]!.body!)).toEqual({
      expectedInstallationVersion: 4,
      expectedInstanceVersion: 2,
    });
    expect(JSON.parse(requests[7]!.body!)).toEqual({
      displayName: "Finance inbox",
      config: { unreadOnly: true },
      idempotencyKey: "00000000-0000-4000-8000-000000000301",
    });
    expect(new URL(requests[8]!.url).searchParams).toEqual(
      new URLSearchParams({ parentId: "folder/a", pageToken: "next page" }),
    );
    expect(JSON.parse(requests[9]!.body!)).toEqual({
      sources: [
        {
          id: "folder/a",
          name: "Finance",
          mimeType: "application/vnd.google-apps.folder",
          driveId: null,
        },
      ],
      destination: { authorityKind: "workspace", collectionId: null },
      syncCadence: "hourly",
      syncEnabled: true,
      readPolicy: "allow",
      expectedVersion: 4,
      idempotencyKey: "00000000-0000-4000-8000-000000000305",
    });
    expect(JSON.parse(requests[10]!.body!)).toEqual({
      expectedVersion: 1,
      idempotencyKey: "00000000-0000-4000-8000-000000000302",
    });
  });

  test("previews, installs, impact-checks, and uninstalls Plugin packages", async () => {
    const { client, requests } = makeClient(() => jsonResponse({}));
    const sourceUrl = "https://plugins.example.test/research.json";
    const pluginKey = "example/research-plugin";
    await client.previewPlugin(WORKSPACE_ID, { url: sourceUrl });
    await client.installPlugin(WORKSPACE_ID, {
      url: sourceUrl,
      expectedManifestDigest: "a".repeat(64),
      expectedComponents: [{ key: "research", digest: "b".repeat(64) }],
      idempotencyKey: "00000000-0000-4000-8000-000000000100",
    });
    await client.previewPluginUninstall(WORKSPACE_ID, pluginKey);
    await client.uninstallPlugin(WORKSPACE_ID, pluginKey, {
      expectedInstallationVersion: 5,
      idempotencyKey: "00000000-0000-4000-8000-000000000101",
    });

    expect(requests.map((request) => `${request.method} ${new URL(request.url).pathname}`)).toEqual(
      [
        `POST /v1/workspaces/${WORKSPACE_ID}/plugins/preview`,
        `POST /v1/workspaces/${WORKSPACE_ID}/plugins/install`,
        `GET /v1/workspaces/${WORKSPACE_ID}/plugins/example%2Fresearch-plugin/uninstall-preview`,
        `DELETE /v1/workspaces/${WORKSPACE_ID}/plugins/example%2Fresearch-plugin`,
      ],
    );
    expect(JSON.parse(requests[0]!.body!)).toEqual({ url: sourceUrl });
    expect(JSON.parse(requests[1]!.body!)).toEqual({
      url: sourceUrl,
      expectedManifestDigest: "a".repeat(64),
      expectedComponents: [{ key: "research", digest: "b".repeat(64) }],
      idempotencyKey: "00000000-0000-4000-8000-000000000100",
    });
    expect(JSON.parse(requests[3]!.body!)).toEqual({
      expectedInstallationVersion: 5,
      idempotencyKey: "00000000-0000-4000-8000-000000000101",
    });
  });
});

describe("OpenGeniClient github", () => {
  test("app info, connect URL, repositories, sync, and app manifest", async () => {
    const { client, requests } = makeClient(() => jsonResponse({ repositories: [] }));
    await client.getGitHubApp(WORKSPACE_ID, {
      returnPath: `/workspaces/${WORKSPACE_ID}/sessions/${SESSION_ID}`,
    });
    await client.listGitHubRepositories(WORKSPACE_ID);
    await client.getGitHubActionPolicies(WORKSPACE_ID);
    await client.updateGitHubActionPolicy(WORKSPACE_ID, {
      actor: { kind: "workspace_app", installationId: 123 },
      group: "routine",
      decision: "allow",
    });
    await client.syncGitHubRepositories(WORKSPACE_ID);
    await client.unlinkGitHubInstallation(WORKSPACE_ID, 123);
    await client.createGitHubAppManifest(WORKSPACE_ID, {
      organization: "acme",
    });
    expect(requests.map((request) => `${request.method} ${new URL(request.url).pathname}`)).toEqual(
      [
        `GET /v1/workspaces/${WORKSPACE_ID}/github/app`,
        `GET /v1/workspaces/${WORKSPACE_ID}/github/repositories`,
        `GET /v1/workspaces/${WORKSPACE_ID}/github/action-policies`,
        `PATCH /v1/workspaces/${WORKSPACE_ID}/github/action-policies`,
        `POST /v1/workspaces/${WORKSPACE_ID}/github/repositories/sync`,
        `DELETE /v1/workspaces/${WORKSPACE_ID}/github/installations/123`,
        `POST /v1/workspaces/${WORKSPACE_ID}/github/app-manifest`,
      ],
    );
    expect(new URL(requests[0]!.url).searchParams.get("returnPath")).toBe(
      `/workspaces/${WORKSPACE_ID}/sessions/${SESSION_ID}`,
    );
    expect(JSON.parse(requests[3]!.body!)).toEqual({
      actor: { kind: "workspace_app", installationId: 123 },
      group: "routine",
      decision: "allow",
    });
    expect(client.githubConnectUrl(WORKSPACE_ID, "signed-state")).toBe(
      `https://api.example.test/v1/workspaces/${WORKSPACE_ID}/github/connect?state=signed-state`,
    );
  });
});

describe("OpenGeniClient api keys", () => {
  test("workspace and organization key lifecycle methods hit the expected endpoints", async () => {
    const apiKey = { id: "key-1", name: "ci" };
    const { client, requests } = makeClient((request) => {
      if (request.method === "GET") {
        return jsonResponse({ apiKeys: [apiKey] });
      }
      if (request.method === "POST") {
        return jsonResponse({ apiKey, token: "ogk_secret" }, 201);
      }
      return jsonResponse(apiKey);
    });
    const keys = await client.listApiKeys(WORKSPACE_ID);
    expect(keys).toEqual([apiKey as never]);
    const created = await client.createApiKey(WORKSPACE_ID, {
      name: "ci",
      description: "Deploys the web application",
      permissions: ["sessions:read"],
    });
    expect(created.token).toBe("ogk_secret");
    expect(JSON.parse(requests[1]!.body!)).toEqual({
      name: "ci",
      description: "Deploys the web application",
      permissions: ["sessions:read"],
    });
    await client.deleteApiKey(WORKSPACE_ID, "key-1");
    const organizationKeys = await client.listOrganizationApiKeys("org-1");
    expect(organizationKeys).toEqual([apiKey as never]);
    const organizationCreated = await client.createOrganizationApiKey("org-1", {
      name: "product backend",
      description: "Provisions external tenant workspaces",
    });
    expect(organizationCreated.token).toBe("ogk_secret");
    expect(JSON.parse(requests[4]!.body!)).toEqual({
      name: "product backend",
      description: "Provisions external tenant workspaces",
    });
    await client.deleteOrganizationApiKey("org-1", "key-1");
    expect(requests.map((request) => `${request.method} ${new URL(request.url).pathname}`)).toEqual(
      [
        `GET /v1/workspaces/${WORKSPACE_ID}/api-keys`,
        `POST /v1/workspaces/${WORKSPACE_ID}/api-keys`,
        `DELETE /v1/workspaces/${WORKSPACE_ID}/api-keys/key-1`,
        "GET /v1/organizations/org-1/api-keys",
        "POST /v1/organizations/org-1/api-keys",
        "DELETE /v1/organizations/org-1/api-keys/key-1",
      ],
    );
  });
});

describe("OpenGeniClient external workspace provisioning", () => {
  test("ensureWorkspace sends the stable external identity and accepts create/replay responses", async () => {
    let invocation = 0;
    const workspace = {
      id: WORKSPACE_ID,
      accountId: "11111111-1111-4111-8111-111111111111",
      kind: "shared",
      name: "Acme tenant",
    };
    const { client, requests } = makeClient(() => {
      invocation += 1;
      return jsonResponse({ workspace, created: invocation === 1 }, invocation === 1 ? 201 : 200);
    });
    const request = {
      accountId: workspace.accountId,
      externalSource: "acme-product",
      externalId: "tenant-42",
      name: workspace.name,
      slug: "acme-tenant",
    };

    expect(await client.ensureWorkspace(request)).toMatchObject({ created: true, workspace });
    expect(await client.ensureWorkspace(request)).toMatchObject({ created: false, workspace });
    expect(requests.map((entry) => `${entry.method} ${new URL(entry.url).pathname}`)).toEqual([
      "PUT /v1/workspaces/external",
      "PUT /v1/workspaces/external",
    ]);
    expect(JSON.parse(requests[0]!.body!)).toEqual(request);
  });
});

describe("OpenGeniClient billing", () => {
  test("organization usage pages have a separate bounded request without rereading the summary", async () => {
    const response = {
      accountId: "acc-1",
      period: "ytd" as const,
      since: "2026-01-01T00:00:00.000Z",
      until: "2026-09-14T12:00:00.000Z",
      granularity: "day" as const,
      totals: [
        {
          eventType: "model.cost",
          unit: "usd_micros",
          quantity: "9007199254740993",
          eventCount: "1",
        },
      ],
      buckets: [],
      workspaces: [],
      nextWorkspaceCursor: null,
      personalWorkspaces: [],
      personalWorkspaceCount: 0,
      privateChats: [],
      privateChatsTruncated: false,
    };
    const { client, requests } = makeClient(() => jsonResponse(response));
    expect(
      await client.getOrganizationUsageSummary({
        accountId: "acc-1",
        period: "ytd",
      }),
    ).toEqual(response);
    expect(requests).toHaveLength(1);
    expect(new URL(requests[0]!.url).pathname).toBe("/v1/billing/usage-summary");
    expect(new URL(requests[0]!.url).searchParams.get("period")).toBe("ytd");
    expect(new URL(requests[0]!.url).searchParams.get("accountId")).toBe("acc-1");
    await client.getOrganizationUsageWorkspacePage({
      accountId: "acc-1",
      period: "ytd",
      until: response.until,
      afterWorkspaceId: WORKSPACE_ID,
    });
    expect(requests).toHaveLength(2);
    expect(new URL(requests[1]!.url).pathname).toBe("/v1/billing/usage-workspaces");
    expect(new URL(requests[1]!.url).searchParams.get("afterWorkspaceId")).toBe(WORKSPACE_ID);
    expect(new URL(requests[1]!.url).searchParams.get("until")).toBe(response.until);
    await client.getOrganizationModelUsage({
      accountId: "acc-1",
      period: "week",
      afterWorkspaceId: WORKSPACE_ID,
    });
    expect(requests).toHaveLength(3);
    expect(new URL(requests[2]!.url).pathname).toBe("/v1/billing/usage-models");
    expect(new URL(requests[2]!.url).searchParams.get("period")).toBe("week");
    expect(new URL(requests[2]!.url).searchParams.get("afterWorkspaceId")).toBe(WORKSPACE_ID);
  });

  test("billing reads pass account/workspace selectors as query params", async () => {
    const { client, requests } = makeClient(() =>
      jsonResponse({
        mode: "stripe",
        balance: null,
        usage: [],
        entitlements: {},
      }),
    );
    await client.getBilling({ accountId: "acc-1" });
    await client.getBillingUsage({
      accountId: "acc-1",
      workspaceId: WORKSPACE_ID,
    });
    await client.getBillingEntitlements();
    await client.createBillingCheckout({ amountUsd: 25 });
    await client.createBillingPortalSession({
      accountId: "acc-1",
      returnUrl: "https://app.opengeni.ai/billing",
    });
    await client.getBillingCheckout("cs_test_1", { accountId: "acc-1" });
    await client.listBillingReceipts({ accountId: "acc-1", cursor: "ch_123", limit: 20 });
    await client.listBillingReceipts();
    expect(
      requests.map(
        (request) =>
          `${request.method} ${new URL(request.url).pathname}${new URL(request.url).search}`,
      ),
    ).toEqual([
      "GET /v1/billing?accountId=acc-1",
      `GET /v1/billing/usage?accountId=acc-1&workspaceId=${WORKSPACE_ID}`,
      "GET /v1/billing/entitlements",
      "POST /v1/billing/checkout",
      "POST /v1/billing/portal",
      "GET /v1/billing/checkout/cs_test_1?accountId=acc-1",
      "GET /v1/billing/receipts?accountId=acc-1&cursor=ch_123&limit=20",
      "GET /v1/billing/receipts",
    ]);
    expect(JSON.parse(requests[3]!.body!)).toEqual({ amountUsd: 25 });
    expect(JSON.parse(requests[4]!.body!)).toEqual({
      accountId: "acc-1",
      returnUrl: "https://app.opengeni.ai/billing",
    });
  });
});

describe("OpenGeniClient connections", () => {
  function fakeConnection(overrides: Partial<ConnectionMetadata> = {}): ConnectionMetadata {
    return {
      id: "conn-1",
      accountId: "acct-1",
      workspaceId: WORKSPACE_ID,
      subjectId: null,
      providerDomain: "api.example.com",
      kind: "api_key",
      status: "active",
      grantedScopes: [],
      expiresAt: null,
      lastRefreshAt: null,
      lastUsedAt: null,
      lastError: null,
      version: 1,
      metadata: {},
      createdBySubjectId: "subject-a",
      updatedBySubjectId: "subject-a",
      createdAt: "2026-06-12T00:00:00.000Z",
      updatedAt: "2026-06-12T00:00:00.000Z",
      ...overrides,
    };
  }

  test("recovers a connection creation result without sending credentials", async () => {
    const connection = fakeConnection({ status: "revoked" });
    const { fetch, requests } = recordingFetch(() => jsonResponse({ connection }));
    const client = new OpenGeniEmbeddingClient({
      baseUrl: "https://api.example.test",
      apiKey: "og_test_key",
      fetch,
    }).asUser("alice");
    const operationId = "d4226368-95d9-4eca-9dd3-1df27dd81891";
    expect(await client.getConnectionCreationResult(WORKSPACE_ID, operationId)).toEqual(connection);
    expect(requests).toHaveLength(1);
    expect(requests[0]!.method).toBe("GET");
    expect(new URL(requests[0]!.url).pathname).toBe(
      `/v1/workspaces/${WORKSPACE_ID}/connections/operations/${operationId}`,
    );
    expect(requests[0]!.body).toBeNull();
    expect(
      JSON.parse(decodeURIComponent(requests[0]!.headers["x-opengeni-external-actor"]!)),
    ).toEqual({ mode: "external", identity: { externalId: "alice", source: "default" } });
  });

  test("list/create/update/delete round-trip through their unwrapped connection shape", async () => {
    const connection = fakeConnection();
    const { client, requests } = makeClient((request) => {
      if (request.method === "GET") return jsonResponse({ connections: [connection] });
      return jsonResponse({ connection });
    });
    const listed = await client.listConnections(WORKSPACE_ID);
    expect(listed).toEqual([connection]);
    const created = await client.createConnection(WORKSPACE_ID, {
      providerDomain: "api.example.com",
      kind: "api_key",
      credential: { headers: { authorization: "Bearer X" } },
    });
    expect(created).toEqual(connection);
    const updated = await client.updateConnection(WORKSPACE_ID, connection.id, {
      status: "active",
      credential: {},
    });
    expect(updated).toEqual(connection);
    const deleted = await client.deleteConnection(WORKSPACE_ID, connection.id);
    expect(deleted).toEqual(connection);
    const disconnected = await client.disconnectGoogleDriveConnection(WORKSPACE_ID, connection.id, {
      expectedVersion: connection.version,
      idempotencyKey: "disconnect-generation-1",
    });
    expect(disconnected).toEqual(connection);
    const paused = await client.transitionGoogleDriveLifecycle(WORKSPACE_ID, connection.id, {
      action: "pause",
      expectedVersion: connection.version,
    });
    expect(paused).toEqual(connection);
    expect(requests.map((request) => `${request.method} ${new URL(request.url).pathname}`)).toEqual(
      [
        `GET /v1/workspaces/${WORKSPACE_ID}/connections`,
        `POST /v1/workspaces/${WORKSPACE_ID}/connections`,
        `PATCH /v1/workspaces/${WORKSPACE_ID}/connections/${connection.id}`,
        `DELETE /v1/workspaces/${WORKSPACE_ID}/connections/${connection.id}`,
        `DELETE /v1/workspaces/${WORKSPACE_ID}/connections/${connection.id}`,
        `PATCH /v1/workspaces/${WORKSPACE_ID}/connections/google-drive/${connection.id}/lifecycle`,
      ],
    );
    expect(JSON.parse(requests[4]!.body!)).toEqual({
      expectedVersion: connection.version,
      idempotencyKey: "disconnect-generation-1",
    });
  });

  test("uses only the dedicated personal GitHub lifecycle routes", async () => {
    const connection = fakeConnection({
      subjectId: "user:owner",
      providerDomain: "github.com",
      kind: "oauth2",
    });
    const oauth = {
      authorizationUrl: "https://github.com/login/oauth/authorize?state=signed",
      expiresAt: "2026-06-12T00:10:00.000Z",
    };
    const { client, requests } = makeClient((request) => {
      if (request.method === "GET") {
        return jsonResponse({
          enabled: true,
          connection,
          reviewUrl: "https://github.com/review",
        });
      }
      if (request.method === "DELETE") return jsonResponse({ connection });
      return jsonResponse(oauth);
    });

    expect(await client.personalGitHubStatus(WORKSPACE_ID)).toMatchObject({
      enabled: true,
      connection,
    });
    expect(await client.startPersonalGitHubOAuth(WORKSPACE_ID)).toEqual(oauth);
    expect(
      await client.reconnectPersonalGitHub(WORKSPACE_ID, connection.id, {
        returnPath: `/workspaces/${WORKSPACE_ID}/capabilities`,
      }),
    ).toEqual(oauth);
    expect(
      await client.disconnectPersonalGitHub(WORKSPACE_ID, connection.id, {
        expectedVersion: 1,
        idempotencyKey: "github-disconnect-1",
      }),
    ).toEqual(connection);
    expect(requests.map((request) => `${request.method} ${new URL(request.url).pathname}`)).toEqual(
      [
        `GET /v1/workspaces/${WORKSPACE_ID}/connections/github`,
        `POST /v1/workspaces/${WORKSPACE_ID}/connections/github/oauth/start`,
        `POST /v1/workspaces/${WORKSPACE_ID}/connections/${connection.id}/github/reconnect`,
        `DELETE /v1/workspaces/${WORKSPACE_ID}/connections/${connection.id}`,
      ],
    );
  });

  test("uses bounded personal GitHub repository authority routes", async () => {
    const connectionId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const repository = {
      repositoryId: "1234567890123456",
      fullName: "Cloudgeni-ai/opengeni",
      canonicalUrl: "https://github.com/Cloudgeni-ai/opengeni",
      defaultBranch: "main",
      visibility: "private" as const,
      private: true,
      archived: false,
      disabled: false,
      permissions: {
        pull: true,
        push: true,
        admin: false,
        maintain: true,
        triage: true,
      },
    };
    const selection = {
      connectionAuthorityGeneration: 4,
      credentialBindingId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
      providerPrincipalId: "123456",
      selectionGeneration: 2,
      repositories: [
        {
          ...repository,
          selectedAccess: "write" as const,
          selectionGeneration: 2,
          selectedAt: "2026-08-21T08:00:00.000Z",
          lastVerifiedAt: "2026-08-21T08:00:00.000Z",
        },
      ],
    };
    const { client, requests } = makeClient((request) =>
      jsonResponse(
        request.method === "GET"
          ? {
              repositories: [{ ...repository, selectedAccess: "write" }],
              nextCursor: 3,
              selection,
            }
          : selection,
      ),
    );

    expect(
      await client.listPersonalGitHubRepositories(WORKSPACE_ID, connectionId, {
        cursor: 2,
        limit: 50,
      }),
    ).toMatchObject({ nextCursor: 3, selection });
    expect(
      await client.replacePersonalGitHubRepositorySelections(WORKSPACE_ID, connectionId, {
        expectedConnectionAuthorityGeneration: 4,
        expectedSelectionGeneration: 1,
        idempotencyKey: "github-repositories-1",
        repositories: [
          {
            repositoryId: repository.repositoryId,
            fullName: repository.fullName,
            access: "write",
          },
        ],
      }),
    ).toEqual(selection);
    expect(
      await client.verifyPersonalGitHubRepositorySelections(WORKSPACE_ID, connectionId, {
        expectedConnectionAuthorityGeneration: 4,
        expectedSelectionGeneration: 2,
        idempotencyKey: "github-repositories-verify-1",
      }),
    ).toEqual(selection);

    expect(requests.map((request) => `${request.method} ${new URL(request.url).pathname}`)).toEqual(
      [
        `GET /v1/workspaces/${WORKSPACE_ID}/connections/${connectionId}/github/repositories`,
        `PUT /v1/workspaces/${WORKSPACE_ID}/connections/${connectionId}/github/repositories`,
        `POST /v1/workspaces/${WORKSPACE_ID}/connections/${connectionId}/github/repositories/verify`,
      ],
    );
    const listUrl = new URL(requests[0]!.url);
    expect(listUrl.searchParams.get("cursor")).toBe("2");
    expect(listUrl.searchParams.get("limit")).toBe("50");
    expect(JSON.parse(requests[1]!.body!)).toMatchObject({
      expectedConnectionAuthorityGeneration: 4,
      expectedSelectionGeneration: 1,
      idempotencyKey: "github-repositories-1",
    });
  });

  test("listSlackInstallationBindings returns the secret-free routing authority", async () => {
    const binding = {
      id: "binding-1",
      accountId: "account-1",
      accountName: "Example account",
      workspaceId: WORKSPACE_ID,
      workspaceName: "Example workspace",
      connectionId: "connection-1",
      connectionStatus: "active" as const,
      connectionVersion: 2,
      slackTeamId: "T_EXAMPLE",
      slackTeamName: "Example Slack",
      botId: "B_EXAMPLE",
      botUserId: "U_EXAMPLE",
      botDisplayName: "Opengeni" as const,
      state: "active" as const,
      quarantineReason: null,
      version: 2,
      createdAt: "2026-06-12T00:00:00.000Z",
      updatedAt: "2026-06-12T00:01:00.000Z",
    };
    const { client, requests } = makeClient(() => jsonResponse({ bindings: [binding] }));

    expect(await client.listSlackInstallationBindings(WORKSPACE_ID)).toEqual([binding]);
    expect(requests).toHaveLength(1);
    expect(requests[0]!.method).toBe("GET");
    expect(requests[0]!.url).toBe(
      `https://api.example.test/v1/workspaces/${WORKSPACE_ID}/connections/slack-bot/bindings`,
    );
  });

  test("startConnectionOAuth POSTs to the oauth/start route and returns the authorization URL", async () => {
    const { client, requests } = makeClient(() =>
      jsonResponse({
        state: "state-token",
        authorizationUrl: "https://as.example.com/authorize",
        expiresAt: "2026-06-12T00:10:00.000Z",
      }),
    );
    const result = await client.startConnectionOAuth(WORKSPACE_ID, {
      mcpUrl: "https://mcp.example.com/mcp",
      returnPath: "/integrations",
    });
    expect(result.authorizationUrl).toBe("https://as.example.com/authorize");
    expect(requests[0]!.method).toBe("POST");
    expect(requests[0]!.url).toBe(
      `https://api.example.test/v1/workspaces/${WORKSPACE_ID}/connections/oauth/start`,
    );
    expect(JSON.parse(requests[0]!.body!)).toEqual({
      mcpUrl: "https://mcp.example.com/mcp",
      returnPath: "/integrations",
    });
  });

  test("startConnectionOAuth forwards caller cancellation to fetch", async () => {
    const { client, requests } = makeClient(() =>
      jsonResponse({
        state: "state-token",
        authorizationUrl: "https://as.example.com/authorize",
        expiresAt: "2026-06-12T00:10:00.000Z",
      }),
    );
    const controller = new AbortController();

    await client.startConnectionOAuth(
      WORKSPACE_ID,
      { mcpUrl: "https://mcp.example.com/mcp" },
      { signal: controller.signal },
    );

    expect(requests[0]!.signal.aborted).toBe(false);
    controller.abort();
    expect(requests[0]!.signal.aborted).toBe(true);
  });

  test("startOpenGeniSlackBotInstall POSTs the optional replacement connection", async () => {
    const { client, requests } = makeClient(() =>
      jsonResponse({
        authorizationUrl: "https://slack.com/oauth/v2/authorize?state=signed",
        expiresAt: "2026-06-12T00:10:00.000Z",
      }),
    );
    const result = await client.startOpenGeniSlackBotInstall(WORKSPACE_ID, {
      connectionId: "conn-1",
    });
    expect(result.authorizationUrl).toStartWith("https://slack.com/oauth/v2/authorize");
    expect(requests[0]!.method).toBe("POST");
    expect(requests[0]!.url).toBe(
      `https://api.example.test/v1/workspaces/${WORKSPACE_ID}/connections/slack-bot/install`,
    );
    expect(JSON.parse(requests[0]!.body!)).toEqual({ connectionId: "conn-1" });
  });

  test("catalogAssetUrl builds a public v1 URL and is null-safe", () => {
    const { client } = makeClient(() => jsonResponse({}));
    expect(
      client.catalogAssetUrl("catalog-assets/integrations-sh/logos/example.com/abc123.png"),
    ).toBe(
      "https://api.example.test/v1/catalog-assets/integrations-sh/logos/example.com/abc123.png",
    );
    expect(client.catalogAssetUrl(null)).toBeNull();
  });
});

describe("OpenGeniClient error handling for new endpoints", () => {
  test("preserves safe structured OAuth failure details", () => {
    const error = new OpenGeniApiError(
      408,
      JSON.stringify({
        error: {
          status: 408,
          code: "upstream_unavailable",
          message: "Connection setup timed out during authorization-server discovery. Try again.",
          retryable: true,
          requestId: "oauth-timeout-test",
          details: {
            oauthStage: "authorization_server_metadata",
            oauthReason: "timeout",
            ignoredNestedValue: { secret: "not projected" },
          },
        },
      }),
      { mutation: true },
    );

    expect(error.details).toEqual({
      oauthStage: "authorization_server_metadata",
      oauthReason: "timeout",
    });
  });

  test("non-2xx responses raise OpenGeniApiError with status and body", async () => {
    const { client } = makeClient(() => new Response("goal not found", { status: 404 }));
    const error = await client.getGoal(WORKSPACE_ID, SESSION_ID).then(
      () => null,
      (caught: unknown) => caught,
    );
    expect(error).toBeInstanceOf(OpenGeniApiError);
    expect((error as OpenGeniApiError).status).toBe(404);
    expect((error as OpenGeniApiError).body).toBe("");
  });
});
