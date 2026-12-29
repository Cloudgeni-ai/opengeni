import { generateKeyPairSync, randomBytes } from "node:crypto";
import { describe, expect, spyOn, test } from "bun:test";
import { ScheduleNotFoundError, ScheduleOverlapPolicy } from "@temporalio/client";
import { HTTPException } from "hono/http-exception";
import { SITE_FRAME_HEADER } from "@opengeni/contracts/site-session-http";
import { ConnectAttemptConflictError, ConnectAttemptNotFoundError } from "@opengeni/db";
import {
  OPENGENI_BROWSER_REQUEST_HEADERS,
  OPENGENI_BROWSER_RESPONSE_HEADERS,
} from "@opengeni/sdk/browser";
import {
  apiRequestBodyLimitBytes,
  allowedCorsOrigin,
  appendVary,
  createApp,
  errorCodeForStatus,
  httpStatusForError,
  isApiContractProtectedMutation,
  normalizeResources,
  replaySessionEvents,
  routeLabel,
  validateGitHubRepositorySelectionShape,
  validateGitHubRepositorySelectionShapes,
  validateToolRefs,
  withDefaultEnabledCapabilityMcpTools,
  workspaceActorContextExempt,
  workflowIdForSession,
} from "../src/app";
import type { AppDependencies } from "../src/app";
import {
  shouldCreateScheduleAfterUpdateError,
  temporalOverlapPolicy,
  temporalScheduleSpec,
} from "../src/index";
import {
  stripeBillingPortalSessionCreateParams,
  stripeCheckoutSessionCreateParams,
} from "../src/routes/billing";
import { stripeCustomerProvider } from "../src/routes/billing-stripe";
import {
  applyCapabilityEnablement,
  createCatalogItem,
  discoverMcpRegistryCapabilities,
  ScheduledTaskScheduleRejectedError,
  ScheduledTaskSyncError,
  settingsWithCodexAppsMcpServer,
  settingsWithMcpCapabilityServers,
  validateMcpCapabilityConnection,
} from "@opengeni/core";
import { CODEX_APPS_MCP_URL } from "@opengeni/codex";
import {
  DEFAULT_OPENROUTER_MODEL_ID,
  OPENGENI_OPENROUTER_MODELS,
  configuredAllowedModels,
  type Settings,
} from "@opengeni/config";
import { encryptEnvironmentValue, type Database } from "@opengeni/db";
import * as opengeniDb from "@opengeni/db";
import { createSignedState } from "@opengeni/github";
import { MemoryEventBus } from "@opengeni/testing/fakes";
import { testSettings } from "@opengeni/testing/settings";
import { McpPayloadTooLargeError } from "@opengeni/runtime/mcp-network";
import {
  ClientConfig,
  OPENGENI_API_CONTRACT_HEADER,
  OPENGENI_API_CONTRACT_REVISION,
  type CapabilityCatalogItem,
  type CapabilityInstallation,
  type SessionEvent,
} from "@opengeni/contracts";
import { errorMessage } from "@opengeni/contracts/values";

describe("API helpers", () => {
  test("rejects embedded query setup transport without the edge-sanitization proof", () => {
    expect(() =>
      createApp({
        settings: testSettings({
          organizationUserSetupEmailTokenTransport: "query",
          organizationUserSetupQueryEdgeSanitizationConfirmed: false,
        }),
        db: {} as never,
        bus: {} as never,
        workflowClient: {} as never,
        managedAuth: null,
      }),
    ).toThrow(/QUERY_EDGE_SANITIZATION_CONFIRMED=true/);
  });

  test("appends response negotiation without duplicating Vary fields", () => {
    expect(appendVary(null, "Accept-Encoding")).toBe("Accept-Encoding");
    expect(appendVary("Origin", "Accept-Encoding")).toBe("Origin, Accept-Encoding");
    expect(appendVary("Origin, accept-encoding", "Accept-Encoding")).toBe(
      "Origin, accept-encoding",
    );
  });

  test("protects product mutations while leaving external protocol callbacks alone", () => {
    expect(isApiContractProtectedMutation("POST", "/v1/workspaces/ws/sessions/s/events")).toBe(
      true,
    );
    expect(isApiContractProtectedMutation("GET", "/v1/workspaces/ws/sessions/s")).toBe(false);
    expect(isApiContractProtectedMutation("POST", "/v1/workspaces/ws/mcp")).toBe(false);
    expect(isApiContractProtectedMutation("POST", "/v1/workspaces/ws/codemode/calls")).toBe(false);
    expect(isApiContractProtectedMutation("POST", "/v1/webhooks/stripe")).toBe(false);
    expect(isApiContractProtectedMutation("POST", "/v1/enrollments/device/poll")).toBe(false);
    expect(isApiContractProtectedMutation("POST", "/v1/auth/organization-onboarding")).toBe(true);
    expect(isApiContractProtectedMutation("POST", "/v1/auth/organization-setup")).toBe(true);
    expect(isApiContractProtectedMutation("POST", "/v1/auth/sign-in/email")).toBe(false);
  });

  test("leaves only route-specific workspace protocols outside ordinary actor middleware", () => {
    const workspace = "00000000-0000-4000-8000-000000000001";
    expect(workspaceActorContextExempt("PUT", "/v1/workspaces/external")).toBe(false);
    expect(workspaceActorContextExempt("GET", "/v1/workspaces/external")).toBe(false);
    expect(workspaceActorContextExempt("POST", `/v1/workspaces/${workspace}/mcp`)).toBe(true);
    expect(workspaceActorContextExempt("POST", `/v1/workspaces/${workspace}/mcp/docs`)).toBe(true);
    expect(workspaceActorContextExempt("POST", `/v1/workspaces/${workspace}/mcp/files`)).toBe(true);
    expect(workspaceActorContextExempt("GET", `/v1/workspaces/${workspace}/github/connect`)).toBe(
      true,
    );
    expect(
      workspaceActorContextExempt(
        "GET",
        `/v1/workspaces/${workspace}/github/installations/42/configure`,
      ),
    ).toBe(true);
    expect(
      workspaceActorContextExempt("GET", `/v1/workspaces/${workspace}/github/installations/select`),
    ).toBe(true);
    expect(
      workspaceActorContextExempt("POST", `/v1/workspaces/${workspace}/github/installations`),
    ).toBe(true);

    expect(workspaceActorContextExempt("GET", `/v1/workspaces/${workspace}/github/app`)).toBe(
      false,
    );
    expect(workspaceActorContextExempt("GET", `/v1/workspaces/${workspace}/sessions`)).toBe(false);
    expect(workspaceActorContextExempt("POST", `/v1/workspaces/${workspace}/github/connect`)).toBe(
      false,
    );
    expect(workspaceActorContextExempt("GET", `/v1/workspaces/${workspace}/not-mcp`)).toBe(false);

    // Slack account linking from a Slack link, for people who may have no
    // workspace access yet: exactly these methods and paths.
    const links = `/v1/workspaces/${workspace}/integrations/slack/user-link-intents`;
    for (const [method, path] of [
      ["POST", links],
      ["GET", `${links}/request-1`],
      ["POST", `${links}/request-1/link`],
      ["POST", `${links}/request-1/request-access`],
      ["POST", `${links}/request-1/cancel`],
    ] as const) {
      expect(workspaceActorContextExempt(method, path)).toBe(true);
    }
    for (const [method, path] of [
      ["GET", links],
      ["DELETE", `${links}/request-1`],
      ["GET", `${links}/request-1/link`],
      ["POST", `${links}/request-1/approve`],
      ["POST", `${links}/request-1/link/extra`],
      ["GET", `/v1/workspaces/${workspace}/members/access-requests/slack`],
      ["POST", `/v1/workspaces/${workspace}/integrations/slack/user-links`],
    ] as const) {
      expect(workspaceActorContextExempt(method, path)).toBe(false);
    }
    // They match the decoded path the request is routed by (`c.req.path`):
    // an encoded character in a fixed segment routes to the handler, so it is
    // exempt with it, and not on the raw path alone.
    const encoded = `/v1/workspaces/${workspace}/integrations/slack/user%2Dlink-intents`;
    expect(workspaceActorContextExempt("POST", encoded, links)).toBe(true);
    expect(workspaceActorContextExempt("POST", encoded)).toBe(false);
    // HEAD and trailing slashes stay behind the ordinary check.
    expect(workspaceActorContextExempt("HEAD", `${links}/request-1`)).toBe(false);
    expect(workspaceActorContextExempt("POST", `${links}/`)).toBe(false);
    expect(workspaceActorContextExempt("GET", `${links}/request-1/`)).toBe(false);
    expect(workspaceActorContextExempt("POST", `${links}/request-1/link/`)).toBe(false);
    // An encoded `/` (which routing leaves encoded) stays inside one segment:
    // it is the request id, or it matches no route.
    expect(workspaceActorContextExempt("GET", `${links}/request%2F1`)).toBe(true);
    expect(workspaceActorContextExempt("POST", `${links}/request%2F1/link`)).toBe(true);
    expect(workspaceActorContextExempt("POST", `${links}%2Frequest-1%2Flink`)).toBe(false);
    expect(workspaceActorContextExempt("GET", `${links}%2Frequest-1`)).toBe(false);
  });

  test("keeps signed-state GitHub connect public until its route-specific browser grant", async () => {
    const accountId = "00000000-0000-4000-8000-000000000001";
    const workspaceId = "00000000-0000-4000-8000-000000000002";
    const githubStateSecret = "app-test-github-state-secret";
    const app = createApp({
      settings: testSettings({
        productAccessMode: "configured",
        githubAppId: "12345",
        githubClientId: "test-client-id",
        githubClientSecret: "test-client-secret",
        githubAppSlug: "opengeni-test-app",
        githubAppPrivateKey: "test-private-key",
      }),
      githubStateSecret,
      db: {} as never,
      bus: {} as never,
      workflowClient: {} as never,
      managedAuth: null,
    });
    const state = createSignedState(githubStateSecret, {
      accountId,
      workspaceId,
      intent: "installation_authority",
      browserGrantSubjectId: "configured-owner",
      browserGrantExpiresAt: Math.floor(Date.now() / 1_000) + 600,
    });

    const response = await app.request(
      `http://localhost/v1/workspaces/${workspaceId}/github/connect?state=${encodeURIComponent(state)}`,
    );

    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toStartWith(
      "https://github.com/login/oauth/authorize?",
    );
  });
  test("normalizes repository resources into sandbox mount paths", () => {
    const [resource] = normalizeResources([
      {
        kind: "repository",
        uri: "https://github.com/OpenAI/example.git",
        ref: "main",
        provider: "github",
        subpath: "/infra/",
      },
    ]);

    expect(resource).toEqual({
      kind: "repository",
      uri: "https://github.com/OpenAI/example.git",
      ref: "main",
      provider: "github",
      subpath: "infra",
      mountPath: "repos/github.com/OpenAI/example",
    });
  });

  test("preserves custom Git HTTPS ports during normalization", () => {
    expect(
      normalizeResources([
        {
          kind: "repository",
          uri: "https://git.example.com:8443/acme/repo.git",
          ref: "main",
          provider: "gitlab",
        },
      ])[0],
    ).toMatchObject({
      uri: "https://git.example.com:8443/acme/repo.git",
      mountPath: "repos/git.example.com%3A8443/acme/repo",
    });
  });

  test("keeps same-name repositories on different providers collision-free", () => {
    expect(
      normalizeResources([
        {
          kind: "repository",
          uri: "https://github.com/acme/app.git",
          ref: "main",
          provider: "github",
        },
        {
          kind: "repository",
          uri: "https://gitlab.com/acme/app.git",
          ref: "main",
          provider: "gitlab",
        },
        {
          kind: "repository",
          uri: "https://dev.azure.com/acme/project/_git/app",
          ref: "main",
          provider: "azure_devops",
        },
      ]).map((resource) => resource.mountPath),
    ).toEqual([
      "repos/github.com/acme/app",
      "repos/gitlab.com/acme/app",
      "repos/dev.azure.com/acme/project/_git/app",
    ]);
  });

  test("rejects explicit mount collisions under portable case folding", () => {
    expect(() =>
      normalizeResources([
        {
          kind: "repository",
          uri: "https://github.com/acme/one.git",
          ref: "main",
          mountPath: "repos/Shared/App",
        },
        {
          kind: "repository",
          uri: "https://gitlab.com/acme/two.git",
          ref: "main",
          mountPath: "repos/shared/app",
        },
      ]),
    ).toThrow("duplicate resource mount path");
  });

  test("preserves provider-neutral repository credential metadata while normalizing", () => {
    const [resource] = normalizeResources([
      {
        kind: "repository",
        uri: "https://gitlab.com/OpenAI/example.git",
        ref: "main",
        provider: "gitlab",
        repositoryId: "gl-123",
        connectionId: "conn-1",
        credentialBindingId: "host-binding-1",
        access: "read",
      },
    ]);

    expect(resource).toEqual({
      kind: "repository",
      uri: "https://gitlab.com/OpenAI/example.git",
      ref: "main",
      provider: "gitlab",
      repositoryId: "gl-123",
      connectionId: "conn-1",
      credentialBindingId: "host-binding-1",
      access: "read",
      mountPath: "repos/gitlab.com/OpenAI/example",
    });
  });

  test("rejects one credential binding id assigned to multiple providers", () => {
    expect(() =>
      normalizeResources([
        {
          kind: "repository",
          uri: "https://github.com/acme/one.git",
          ref: "main",
          provider: "github",
          credentialBindingId: "shared-id",
        },
        {
          kind: "repository",
          uri: "https://gitlab.com/acme/two.git",
          ref: "main",
          provider: "gitlab",
          credentialBindingId: "shared-id",
        },
      ]),
    ).toThrow("multiple Git providers");
  });

  test("rejects a credential binding without an explicit or legacy-inferred provider", () => {
    expect(() =>
      normalizeResources([
        {
          kind: "repository",
          uri: "https://example.com/acme/repo.git",
          ref: "main",
          credentialBindingId: "ambiguous-host-binding",
        },
      ]),
    ).toThrow("require a Git provider");
  });

  test("normalizes file resources into sandbox mount paths", () => {
    const fileId = "00000000-0000-4000-8000-000000000010";
    expect(normalizeResources([{ kind: "file", fileId }])).toEqual([
      {
        kind: "file",
        fileId,
        mountPath: `.opengeni/files/${fileId}`,
      },
    ]);
  });

  test("uses stable workflow ids for sessions", () => {
    expect(workflowIdForSession("abc")).toBe("session-abc");
  });

  test("adds enabled capability MCPs to default session tools", () => {
    expect(
      withDefaultEnabledCapabilityMcpTools(
        [{ kind: "mcp", id: "opengeni" }],
        { mcpServers: [{ id: "opengeni", url: "https://example.com/mcp", cacheToolsList: false }] },
        {
          mcpServers: [
            { id: "opengeni", url: "https://example.com/mcp", cacheToolsList: false },
            { id: "cap-4fetch", url: "https://example.com/4fetch", cacheToolsList: false },
            { id: "cap-4fetch", url: "https://example.com/4fetch", cacheToolsList: false },
          ],
        },
      ),
    ).toEqual([
      { kind: "mcp", id: "opengeni" },
      // AUTO-ATTACHED capability MCPs carry optional:true so a broken/expired
      // credential is non-fatal (skipped, turn proceeds) instead of failing the
      // whole turn before the model runs.
      { kind: "mcp", id: "cap-4fetch", optional: true },
    ]);
  });

  test("validateToolRefs applies MCP optional tri-state semantics", () => {
    const runtimeSettings = {
      mcpServers: [
        { id: "opengeni", url: "https://example.com/mcp", cacheToolsList: false },
        { id: "cap-notebook", url: "https://example.com/notebook", cacheToolsList: false },
      ],
    };

    expect(
      validateToolRefs([{ kind: "mcp", id: "cap-notebook" }], runtimeSettings as never),
    ).toEqual([{ kind: "mcp", id: "cap-notebook" }]);
    expect(
      validateToolRefs(
        [{ kind: "mcp", id: "cap-notebook", optional: true }],
        runtimeSettings as never,
      ),
    ).toEqual([{ kind: "mcp", id: "cap-notebook", optional: true }]);
    expect(
      validateToolRefs(
        [{ kind: "mcp", id: "cap-notebook", eager: true }],
        runtimeSettings as never,
      ),
    ).toEqual([{ kind: "mcp", id: "cap-notebook", eager: true }]);
    expect(() =>
      validateToolRefs([{ kind: "mcp", id: "missing" }], runtimeSettings as never),
    ).toThrow("unknown MCP server id: missing");
    expect(
      validateToolRefs([{ kind: "mcp", id: "missing", optional: true }], runtimeSettings as never),
    ).toEqual([]);
    expect(
      validateToolRefs(
        [
          { kind: "mcp", id: "cap-notebook", optional: true },
          { kind: "mcp", id: "cap-notebook" },
        ],
        runtimeSettings as never,
      ),
    ).toEqual([{ kind: "mcp", id: "cap-notebook" }]);
  });

  test("maps scheduled task schedules into Temporal specs", () => {
    expect(
      temporalScheduleSpec({
        type: "interval",
        everySeconds: 90,
        startAt: "2026-05-08T10:00:00.000Z",
        endAt: "2026-05-08T11:00:00.000Z",
      }),
    ).toEqual({
      intervals: [{ every: "90s" }],
      startAt: new Date("2026-05-08T10:00:00.000Z"),
      endAt: new Date("2026-05-08T11:00:00.000Z"),
    });
    expect(
      temporalScheduleSpec({
        type: "interval",
        everySeconds: 21_600,
        startAt: "2026-05-08T21:00:00.000Z",
      }),
    ).toEqual({
      intervals: [{ every: "21600s", offset: "10800000ms" }],
      startAt: new Date("2026-05-08T21:00:00.000Z"),
    });
    expect(
      temporalScheduleSpec({
        type: "interval",
        everySeconds: 21_600,
      }),
    ).toEqual({
      intervals: [{ every: "21600s" }],
    });
    expect(
      temporalScheduleSpec({
        type: "calendar",
        timeZone: "Europe/Oslo",
        hour: 9,
        minute: 30,
        daysOfWeek: ["MONDAY"],
      }),
    ).toEqual({
      calendars: [{ hour: 9, minute: 30, second: 0, dayOfWeek: ["MONDAY"] }],
      timezone: "Europe/Oslo",
    });
    expect(
      temporalScheduleSpec({
        type: "once",
        runAt: "2026-05-08T12:34:56.000+02:00",
        timeZone: "Europe/Oslo",
      }),
    ).toEqual({
      calendars: [{ year: 2026, month: "MAY", dayOfMonth: 8, hour: 10, minute: 34, second: 56 }],
      timezone: "UTC",
    });
  });

  test("a calendar time the clocks skip runs at the first minute after the skip", () => {
    const now = new Date("2027-01-01T00:00:00.000Z");
    // 02:30 does not exist in Oslo on the last Sunday of March: it runs at 03:00.
    expect(
      temporalScheduleSpec({ type: "calendar", timeZone: "Europe/Oslo", hour: 2, minute: 30 }, now),
    ).toEqual({
      calendars: [
        { hour: 2, minute: 30, second: 0 },
        { year: 2027, month: "MARCH", dayOfMonth: 28, hour: 3, minute: 0, second: 0 },
        { year: 2028, month: "MARCH", dayOfMonth: 26, hour: 3, minute: 0, second: 0 },
        { year: 2029, month: "MARCH", dayOfMonth: 25, hour: 3, minute: 0, second: 0 },
      ],
      timezone: "Europe/Oslo",
    });
    // Only on days the schedule runs: the skip is on a Sunday.
    expect(
      temporalScheduleSpec(
        {
          type: "calendar",
          timeZone: "America/New_York",
          hour: 2,
          minute: 15,
          daysOfWeek: ["MONDAY", "SUNDAY"],
        },
        now,
      ).calendars?.slice(1, 2),
    ).toEqual([{ year: 2027, month: "MARCH", dayOfMonth: 14, hour: 3, minute: 0, second: 0 }]);
    expect(
      temporalScheduleSpec(
        {
          type: "calendar",
          timeZone: "America/New_York",
          hour: 2,
          minute: 15,
          daysOfWeek: ["MONDAY"],
        },
        now,
      ).calendars,
    ).toEqual([{ hour: 2, minute: 15, second: 0, dayOfWeek: ["MONDAY"] }]);
    // A time that always exists, or a zone without daylight saving, is unchanged.
    for (const schedule of [
      { type: "calendar", timeZone: "Europe/Oslo", hour: 3, minute: 0 },
      { type: "calendar", timeZone: "UTC", hour: 2, minute: 30 },
    ] as const) {
      expect(temporalScheduleSpec(schedule, now).calendars).toHaveLength(1);
    }
  });

  test("maps scheduled task overlap policies into Temporal policies", () => {
    expect(temporalOverlapPolicy("allow_concurrent")).toBe(ScheduleOverlapPolicy.ALLOW_ALL);
    expect(temporalOverlapPolicy("skip")).toBe(ScheduleOverlapPolicy.SKIP);
    expect(temporalOverlapPolicy("buffer_one")).toBe(ScheduleOverlapPolicy.BUFFER_ONE);
    expect(temporalOverlapPolicy("steer")).toBe(ScheduleOverlapPolicy.ALLOW_ALL);
  });

  test("only creates a schedule after update when Temporal reports not found", () => {
    expect(
      shouldCreateScheduleAfterUpdateError(new ScheduleNotFoundError("missing", "schedule-1")),
    ).toBe(true);
    expect(shouldCreateScheduleAfterUpdateError(new Error("network unavailable"))).toBe(false);
  });

  test("accepts selected GitHub App repos from multiple installations", () => {
    expect(
      validateGitHubRepositorySelectionShapes([
        {
          kind: "repository",
          uri: "https://github.com/a/one.git",
          ref: "main",
          githubInstallationId: 1,
          githubRepositoryId: 11,
        },
        {
          kind: "repository",
          uri: "https://github.com/b/two.git",
          ref: "main",
          githubInstallationId: 2,
          githubRepositoryId: 22,
        },
      ]),
    ).toEqual([1, 2]);
  });

  test("rejects incomplete GitHub App repository metadata", () => {
    expect(() =>
      validateGitHubRepositorySelectionShape([
        {
          kind: "repository",
          uri: "https://github.com/a/one.git",
          ref: "main",
          githubInstallationId: 1,
        },
      ]),
    ).toThrow("positive github_installation_id");
  });

  test("matches CORS origins against the full origin string", () => {
    const pattern = String.raw`https?://(localhost|127\.0\.0\.1)(:\d+)?`;

    expect(allowedCorsOrigin(pattern, "http://localhost:3000")).toBe(true);
    expect(allowedCorsOrigin(pattern, "http://127.0.0.1:3000")).toBe(true);
    expect(allowedCorsOrigin(pattern, "http://localhost.evil.com")).toBe(false);
    expect(allowedCorsOrigin(pattern, "https://evil.com/http://localhost:3000")).toBe(false);
  });

  test("allows public bearer CORS without exposing credentialed browser sessions", async () => {
    const app = createApp({
      settings: testSettings({ productAccessMode: "managed" }),
      db: {} as never,
      bus: {} as never,
      workflowClient: {} as never,
      managedAuth: null,
    });
    const preflight = (origin: string) =>
      app.request("http://localhost/v1/config/client", {
        method: "OPTIONS",
        headers: {
          origin,
          "access-control-request-method": "GET",
          "access-control-request-headers": "authorization,range",
        },
      });

    const external = await preflight("https://product.example");
    expect(external.status).toBe(204);
    expect(external.headers.get("access-control-allow-origin")).toBe("*");
    expect(external.headers.get("access-control-allow-credentials")).toBeNull();
    expect(external.headers.get("access-control-allow-headers")).toContain("Authorization");
    expect(external.headers.get("access-control-allow-headers")).toContain("Range");
    expect(external.headers.get("access-control-allow-headers")).toContain("X-OpenGeni-Site-Id");
    // Resumable dictation uploads from a cross-origin embed send these per chunk.
    for (const chunkHeader of [
      "X-OpenGeni-Chunk-Duration-Milliseconds",
      "X-OpenGeni-Chunk-Sha256",
      "X-OpenGeni-Chunk-Start-Milliseconds",
    ]) {
      expect(external.headers.get("access-control-allow-headers")).toContain(chunkHeader);
    }
    expect(external.headers.get("access-control-allow-headers")).toContain(
      "X-OpenGeni-Site-Version",
    );
    // A conversation scopes media and Site reads to its session for proxies.
    expect(external.headers.get("access-control-allow-headers")).toContain("X-OpenGeni-Session-Id");
    // Every header the SDK's browser clients may send passes the preflight.
    const allowedHeaders = (external.headers.get("access-control-allow-headers") ?? "")
      .toLowerCase()
      .split(/\s*,\s*/);
    expect(
      OPENGENI_BROWSER_REQUEST_HEADERS.filter((name) => !allowedHeaders.includes(name)),
    ).toEqual([]);

    const externalResponse = await app.request("http://localhost/v1/config/client", {
      headers: { origin: "https://product.example" },
    });
    expect(externalResponse.status).toBe(200);
    expect(externalResponse.headers.get("access-control-allow-origin")).toBe("*");
    expect(externalResponse.headers.get("access-control-allow-credentials")).toBeNull();
    // Header names are case-insensitive; the exposed list is the SDK's lowercase contract.
    const exposedHeaders = (externalResponse.headers.get("access-control-expose-headers") ?? "")
      .toLowerCase()
      .split(/\s*,\s*/);
    expect(
      OPENGENI_BROWSER_RESPONSE_HEADERS.filter((name) => !exposedHeaders.includes(name)),
    ).toEqual([]);
    for (const exposedHeader of [
      "Accept-Ranges",
      "Content-Range",
      "X-OpenGeni-Browser-Frame",
      "X-OpenGeni-Browser-Frame-Note",
      "X-OpenGeni-Forensic-Exact",
      "X-OpenGeni-Has-More",
      "X-OpenGeni-Next-After",
      "X-OpenGeni-Next-Before",
      "X-OpenGeni-Page-Bytes",
      "X-OpenGeni-Truncated-By",
    ]) {
      expect(exposedHeaders).toContain(exposedHeader.toLowerCase());
    }

    const trusted = await preflight("http://localhost:5173");
    expect(trusted.status).toBe(204);
    expect(trusted.headers.get("access-control-allow-origin")).toBe("http://localhost:5173");
    expect(trusted.headers.get("access-control-allow-credentials")).toBe("true");

    const managed = await app.request("http://localhost/v1/auth/session-set/select", {
      method: "OPTIONS",
      headers: {
        origin: "http://localhost:5173",
        "access-control-request-method": "POST",
        "access-control-request-headers":
          "content-type,x-opengeni-api-contract,x-opengeni-session-csrf,x-opengeni-actor-epoch",
      },
    });
    expect(managed.status).toBe(204);
    expect(managed.headers.get("access-control-allow-headers")?.toLowerCase()).toContain(
      "x-opengeni-session-csrf",
    );
    expect(managed.headers.get("access-control-allow-headers")?.toLowerCase()).toContain(
      "x-opengeni-actor-epoch",
    );
    expect(externalResponse.headers.get("access-control-expose-headers")?.toLowerCase()).toContain(
      "x-opengeni-actor-epoch",
    );
    expect(externalResponse.headers.get("access-control-expose-headers")?.toLowerCase()).toContain(
      "x-opengeni-actor-state",
    );
  });

  test("sends no CORS grant to a request without an Origin header", async () => {
    const app = createApp({
      settings: testSettings({ productAccessMode: "managed" }),
      db: {} as never,
      bus: {} as never,
      workflowClient: {} as never,
      managedAuth: null,
    });
    for (const path of ["/v1/config/client", "/healthz", "/v1/no-such-route"]) {
      const response = await app.request(`http://localhost${path}`);
      expect(response.headers.get("access-control-allow-origin")).toBeNull();
      expect(response.headers.get("access-control-allow-credentials")).toBeNull();
      expect(response.headers.get("access-control-expose-headers")).toBeNull();
      // A cache must not reuse this grant-less answer for a browser request.
      expect(response.headers.get("vary")?.toLowerCase()).toContain("origin");
      expect(response.headers.get("x-opengeni-correlation-id")).toBeTruthy();
    }
    // A preflight-shaped request without an Origin is not a browser preflight:
    // it gets no grant either.
    const originless = await app.request("http://localhost/v1/config/client", {
      method: "OPTIONS",
      headers: { "access-control-request-method": "GET" },
    });
    expect(originless.headers.get("access-control-allow-origin")).toBeNull();
    expect(originless.headers.get("access-control-allow-methods")).toBeNull();
    // Browser requests keep their grants: wildcard without credentials for any
    // origin, credentialed CORS for allowlisted console origins. Both vary by
    // Origin so a cache never serves one to the other or to a no-Origin caller.
    const external = await app.request("http://localhost/v1/config/client", {
      headers: { origin: "https://product.example" },
    });
    expect(external.headers.get("access-control-allow-origin")).toBe("*");
    expect(external.headers.get("access-control-allow-credentials")).toBeNull();
    expect(external.headers.get("vary")?.toLowerCase()).toContain("origin");
    const nullOrigin = await app.request("http://localhost/v1/config/client", {
      headers: { origin: "null" },
    });
    expect(nullOrigin.headers.get("access-control-allow-origin")).toBe("*");
    expect(nullOrigin.headers.get("access-control-allow-credentials")).toBeNull();
    const allowlisted = await app.request("http://localhost/v1/config/client", {
      headers: { origin: "http://localhost:5173" },
    });
    expect(allowlisted.headers.get("access-control-allow-origin")).toBe("http://localhost:5173");
    expect(allowlisted.headers.get("access-control-allow-credentials")).toBe("true");
    expect(allowlisted.headers.get("vary")?.toLowerCase()).toContain("origin");
    const preflight = await app.request("http://localhost/v1/config/client", {
      method: "OPTIONS",
      headers: { origin: "https://product.example", "access-control-request-method": "GET" },
    });
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get("access-control-allow-origin")).toBe("*");
    expect(preflight.headers.get("access-control-allow-credentials")).toBeNull();
  });

  test("sends nosniff on every API response", async () => {
    const app = createApp({
      settings: testSettings({ productAccessMode: "managed" }),
      db: {} as never,
      bus: {} as never,
      workflowClient: {} as never,
      managedAuth: null,
    });
    const requests: Array<[string, RequestInit?]> = [
      ["/v1/config/client"],
      ["/v1/config/client", { headers: { origin: "https://product.example" } }],
      ["/v1/config/client", { headers: { origin: "http://localhost:5173" } }],
      ["/healthz"],
      ["/v1/no-such-route"],
      ["/v1/auth/get-session"],
      ["/v1/auth/sign-in/email", { method: "POST", body: "{}" }],
      // Fails inside the route with the empty test database: the error answer.
      ["/v1/access/me", { headers: { authorization: "Bearer not-a-key" } }],
      [
        "/v1/config/client",
        {
          method: "OPTIONS",
          headers: { origin: "https://product.example", "access-control-request-method": "GET" },
        },
      ],
    ];
    for (const [path, init] of requests) {
      const response = await app.request(`http://localhost${path}`, init);
      expect({ path, nosniff: response.headers.get("x-content-type-options") }).toEqual({
        path,
        nosniff: "nosniff",
      });
    }

    // A route's own streamed Response, and one whose headers are immutable
    // (as fetch() returns), get it too; a route's own value is kept.
    const routed = createApp({
      settings: testSettings({ productAccessMode: "managed" }),
      db: {} as never,
      bus: {} as never,
      workflowClient: {} as never,
      managedAuth: null,
    });
    routed.get("/v1/test-only/stream", () => {
      const body = new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode("data: ready\n\n"));
          controller.close();
        },
      });
      return new Response(body, { headers: { "content-type": "text/event-stream" } });
    });
    routed.get("/v1/test-only/immutable", () =>
      Response.redirect("http://localhost/elsewhere", 302),
    );
    routed.get(
      "/v1/test-only/own",
      () => new Response("x", { headers: { "x-content-type-options": "route-value" } }),
    );
    routed.get("/v1/test-only/throws", () => {
      throw new Error("deliberate failure");
    });
    for (const path of [
      "/v1/test-only/stream",
      "/v1/test-only/immutable",
      "/v1/test-only/throws",
    ]) {
      const response = await routed.request(`http://localhost${path}`);
      expect({ path, status: response.status }).not.toEqual({ path, status: 404 });
      expect(response.headers.get("x-content-type-options")).toBe("nosniff");
      expect(response.headers.get("x-opengeni-correlation-id")).toBeTruthy();
    }
    // A route's own value wins.
    const own = await routed.request("http://localhost/v1/test-only/own");
    expect(own.headers.get("x-content-type-options")).toBe("route-value");
    expect((await routed.request("http://localhost/v1/test-only/throws")).status).toBe(500);
    const stream = await routed.request("http://localhost/v1/test-only/stream");
    expect(await stream.text()).toBe("data: ready\n\n");
  });

  test("allows every header a Site bridge sets on cross-origin preflights", async () => {
    const app = createApp({
      settings: testSettings({ productAccessMode: "managed" }),
      db: {} as never,
      bus: {} as never,
      workflowClient: {} as never,
      managedAuth: null,
    });
    // The bridge marks every bridged request as framed, names the frame and pins the Site.
    const bridgeHeaders = [
      SITE_FRAME_HEADER,
      "x-opengeni-site-frame-id",
      "x-opengeni-site-id",
      "x-opengeni-site-version",
    ];
    for (const origin of ["https://product.example", "http://localhost:5173"]) {
      const preflight = await app.request(
        "http://localhost/v1/workspaces/00000000-0000-4000-8000-000000000001/published-artifacts/current/data/query",
        {
          method: "OPTIONS",
          headers: {
            origin,
            "access-control-request-method": "POST",
            "access-control-request-headers": ["content-type", ...bridgeHeaders].join(","),
          },
        },
      );
      expect(preflight.status).toBe(204);
      const allowed = preflight.headers.get("access-control-allow-headers")?.toLowerCase() ?? "";
      for (const header of bridgeHeaders) expect(allowed).toContain(header);
    }
  });

  test("normalizes dynamic route labels for metrics", () => {
    const workspace = "00000000-0000-4000-8000-000000000001";
    expect(routeLabel("/.well-known/oauth-authorization-server")).toBe(
      "/.well-known/oauth-authorization-server",
    );
    expect(
      routeLabel(`/.well-known/oauth-protected-resource/v1/workspaces/${workspace}/mcp/docs`),
    ).toBe("/.well-known/oauth-protected-resource/v1/workspaces/:workspaceId/mcp/docs");
    expect(routeLabel("/oauth/register")).toBe("/oauth/register");
    expect(routeLabel("/oauth/authorize")).toBe("/oauth/authorize");
    expect(routeLabel("/oauth/token")).toBe("/oauth/token");
    expect(routeLabel(`/v1/workspaces/${workspace}/sessions/session-1/events/stream`)).toBe(
      "/v1/workspaces/:workspaceId/sessions/:id/events/stream",
    );
    expect(routeLabel(`/v1/workspaces/${workspace}`)).toBe("/v1/workspaces/:workspaceId");
    expect(routeLabel(`/v1/workspaces/${workspace}/sessions/session-1/turns`)).toBe(
      "/v1/workspaces/:workspaceId/sessions/:id/turns",
    );
    expect(routeLabel(`/v1/workspaces/${workspace}/sessions/session-1/lineage`)).toBe(
      "/v1/workspaces/:workspaceId/sessions/:id/lineage",
    );
    expect(routeLabel(`/v1/workspaces/${workspace}/sessions/session-1/queue/turn-1/move`)).toBe(
      "/v1/workspaces/:workspaceId/sessions/:id/queue/:turnId/:action",
    );
    expect(routeLabel(`/v1/workspaces/${workspace}/sessions/session-1/queue`)).toBe(
      "/v1/workspaces/:workspaceId/sessions/:id/queue",
    );
    expect(routeLabel(`/v1/workspaces/${workspace}/session-message-search`)).toBe(
      "/v1/workspaces/:workspaceId/session-message-search",
    );
    expect(routeLabel(`/v1/workspaces/${workspace}/sessions/session-1/composer-draft`)).toBe(
      "/v1/workspaces/:workspaceId/sessions/:id/composer-draft",
    );
    expect(routeLabel(`/v1/workspaces/${workspace}/sessions/session-1/composer-draft/submit`)).toBe(
      "/v1/workspaces/:workspaceId/sessions/:id/composer-draft/submit",
    );
    expect(routeLabel(`/v1/workspaces/${workspace}/sessions/session-1/control`)).toBe(
      "/v1/workspaces/:workspaceId/sessions/:id/:controlAction",
    );
    expect(routeLabel(`/v1/workspaces/${workspace}/sessions/session-1/git/read-batch`)).toBe(
      "/v1/workspaces/:workspaceId/sessions/:id/git/:operation",
    );
    expect(routeLabel(`/v1/workspaces/${workspace}/sessions/session-1/fs/read`)).toBe(
      "/v1/workspaces/:workspaceId/sessions/:id/fs/:operation",
    );
    expect(routeLabel(`/v1/workspaces/${workspace}/sessions/session-1/terminal/exec`)).toBe(
      "/v1/workspaces/:workspaceId/sessions/:id/terminal/:operation",
    );
    expect(routeLabel(`/v1/workspaces/${workspace}/sessions/session-1/terminal/pty/resize`)).toBe(
      "/v1/workspaces/:workspaceId/sessions/:id/terminal/pty/:action",
    );
    expect(
      routeLabel(`/v1/workspaces/${workspace}/connections/connection-1/github/repositories`),
    ).toBe("/v1/workspaces/:workspaceId/connections/:connectionId/github/repositories");
    expect(
      routeLabel(`/v1/workspaces/${workspace}/connections/connection-1/github/repositories/verify`),
    ).toBe("/v1/workspaces/:workspaceId/connections/:connectionId/github/repositories/verify");
    expect(routeLabel(`/v1/workspaces/${workspace}/github/action-policies`)).toBe(
      "/v1/workspaces/:workspaceId/github/action-policies",
    );
    expect(routeLabel(`/v1/workspaces/${workspace}/control-events/stream`)).toBe(
      "/v1/workspaces/:workspaceId/control-events/stream",
    );
    expect(routeLabel(`/v1/workspaces/${workspace}/live-events/stream`)).toBe(
      "/v1/workspaces/:workspaceId/live-events/stream",
    );
    expect(
      routeLabel(
        `/v1/workspaces/${workspace}/browser-sessions/browser-1/targets/target-1/diagnostics`,
      ),
    ).toBe(
      "/v1/workspaces/:workspaceId/browser-sessions/:browserSessionId/targets/:targetId/diagnostics",
    );
    expect(
      routeLabel(`/v1/workspaces/${workspace}/browser-sessions/browser-1/auth-runs/run-1/report`),
    ).toBe(
      "/v1/workspaces/:workspaceId/browser-sessions/:browserSessionId/auth-runs/:authRunId/report",
    );
    expect(
      routeLabel(
        `/v1/workspaces/${workspace}/browser-sessions/browser-1/auth-runs/run-1/external-auth/interactive`,
      ),
    ).toBe(
      "/v1/workspaces/:workspaceId/browser-sessions/:browserSessionId/auth-runs/:authRunId/external-auth/interactive",
    );
    expect(
      routeLabel(
        `/v1/workspaces/${workspace}/browser-sessions/browser-1/downloads/download-1/save`,
      ),
    ).toBe(
      "/v1/workspaces/:workspaceId/browser-sessions/:browserSessionId/downloads/:downloadId/save",
    );
    expect(routeLabel(`/v1/workspaces/${workspace}/browser-sessions/browser-1/clipboard`)).toBe(
      "/v1/workspaces/:workspaceId/browser-sessions/:browserSessionId/clipboard",
    );
    expect(
      routeLabel(
        `/v1/workspaces/${workspace}/computer-sessions/computer-1/targets/window-1/observation`,
      ),
    ).toBe(
      "/v1/workspaces/:workspaceId/computer-sessions/:computerSessionId/targets/:targetId/observation",
    );
    expect(
      routeLabel(
        `/v1/workspaces/${workspace}/computer-sessions/computer-1/targets/window-1/screenshot`,
      ),
    ).toBe(
      "/v1/workspaces/:workspaceId/computer-sessions/:computerSessionId/targets/:targetId/screenshot",
    );
    expect(routeLabel(`/v1/workspaces/${workspace}/computer-sessions/computer-1/clipboard`)).toBe(
      "/v1/workspaces/:workspaceId/computer-sessions/:computerSessionId/clipboard",
    );
    expect(routeLabel(`/v1/workspaces/${workspace}/network-routes/route-1`)).toBe(
      "/v1/workspaces/:workspaceId/network-routes/:networkRouteId",
    );
    expect(
      routeLabel(`/v1/workspaces/${workspace}/interaction-interventions/intervention-1/resolve`),
    ).toBe("/v1/workspaces/:workspaceId/interaction-interventions/:interventionId/resolve");
    expect(routeLabel(`/v1/workspaces/${workspace}/inference-control`)).toBe(
      "/v1/workspaces/:workspaceId/inference-control",
    );
    expect(routeLabel(`/v1/workspaces/${workspace}/files/uploads/upload-1/complete`)).toBe(
      "/v1/workspaces/:workspaceId/files/uploads/:id/complete",
    );
    expect(routeLabel(`/v1/workspaces/${workspace}/artifacts/artifact-1`)).toBe(
      "/v1/workspaces/:workspaceId/artifacts/:id",
    );
    expect(routeLabel(`/v1/workspaces/${workspace}/artifacts/artifact-1/content`)).toBe(
      "/v1/workspaces/:workspaceId/artifacts/:id/content",
    );
    expect(routeLabel(`/v1/workspaces/${workspace}/document-bases/base-1/documents`)).toBe(
      "/v1/workspaces/:workspaceId/document-bases/:id/documents",
    );
    expect(
      routeLabel(`/v1/workspaces/${workspace}/document-bases/base-1/documents/document-1`),
    ).toBe("/v1/workspaces/:workspaceId/document-bases/:id/documents/:documentId");
    expect(
      routeLabel(`/v1/workspaces/${workspace}/document-bases/base-1/documents/document-1/reindex`),
    ).toBe("/v1/workspaces/:workspaceId/document-bases/:id/documents/:documentId/reindex");
    expect(routeLabel(`/v1/workspaces/${workspace}/knowledge/search`)).toBe(
      "/v1/workspaces/:workspaceId/knowledge/search",
    );
    expect(routeLabel(`/v1/workspaces/${workspace}/knowledge/memories/memory-1`)).toBe(
      "/v1/workspaces/:workspaceId/knowledge/memories/:id",
    );
    expect(routeLabel(`/v1/workspaces/${workspace}/scheduled-tasks/task-1/runs`)).toBe(
      "/v1/workspaces/:workspaceId/scheduled-tasks/:id/runs",
    );
    expect(routeLabel(`/v1/workspaces/${workspace}/github/connect`)).toBe(
      "/v1/workspaces/:workspaceId/github/connect",
    );
    expect(routeLabel(`/v1/workspaces/${workspace}/github/installations`)).toBe(
      "/v1/workspaces/:workspaceId/github/installations",
    );
    expect(routeLabel(`/v1/workspaces/${workspace}/github/installations/123`)).toBe(
      "/v1/workspaces/:workspaceId/github/installations/:installationId",
    );
    expect(routeLabel(`/v1/workspaces/${workspace}/capabilities`)).toBe(
      "/v1/workspaces/:workspaceId/capabilities",
    );
    expect(routeLabel(`/v1/workspaces/${workspace}/capabilities/discovery/mcp-registry`)).toBe(
      "/v1/workspaces/:workspaceId/capabilities/discovery/mcp-registry",
    );
    expect(routeLabel(`/v1/workspaces/${workspace}/capabilities/mcp%3Aexample/enable`)).toBe(
      "/v1/workspaces/:workspaceId/capabilities/:id/enable",
    );
    expect(routeLabel(`/v1/workspaces/${workspace}/capabilities/mcp%3Aexample/disable`)).toBe(
      "/v1/workspaces/:workspaceId/capabilities/:id/disable",
    );
    expect(routeLabel(`/v1/workspaces/${workspace}/integrations/oauth/start`)).toBe(
      "/v1/workspaces/:workspaceId/integrations/oauth/start",
    );
    expect(routeLabel(`/v1/workspaces/${workspace}/integrations/definitions`)).toBe(
      "/v1/workspaces/:workspaceId/integrations/definitions",
    );
    expect(
      routeLabel(
        `/v1/workspaces/${workspace}/integrations/api%3Aopenapi%3Agmail/instances/account-a/uninstall-preview`,
      ),
    ).toBe(
      "/v1/workspaces/:workspaceId/integrations/:capabilityId/instances/:instanceKey/uninstall-preview",
    );
    expect(
      routeLabel(
        `/v1/workspaces/${workspace}/integrations/api%3Aopenapi%3Agmail/instances/account-a`,
      ),
    ).toBe("/v1/workspaces/:workspaceId/integrations/:capabilityId/instances/:instanceKey");
    expect(
      routeLabel(
        `/v1/workspaces/${workspace}/integrations/api%3Aopenapi%3Agmail/instances/account-a/facets/mail-inbox`,
      ),
    ).toBe(
      "/v1/workspaces/:workspaceId/integrations/:capabilityId/instances/:instanceKey/facets/:facetKey",
    );
    expect(
      routeLabel(
        `/v1/workspaces/${workspace}/integrations/api%3Aopenapi%3Agmail/instances/account-a/facets/mail-inbox/pause`,
      ),
    ).toBe(
      "/v1/workspaces/:workspaceId/integrations/:capabilityId/instances/:instanceKey/facets/:facetKey/pause",
    );
    expect(routeLabel("/v1/integrations/provider-oauth/callback")).toBe(
      "/v1/integrations/provider-oauth/callback",
    );
    expect(routeLabel(`/v1/workspaces/${workspace}/plugins/preview`)).toBe(
      "/v1/workspaces/:workspaceId/plugins/preview",
    );
    expect(routeLabel(`/v1/workspaces/${workspace}/plugins/install`)).toBe(
      "/v1/workspaces/:workspaceId/plugins/install",
    );
    expect(
      routeLabel(`/v1/workspaces/${workspace}/plugins/example%2Fplugin/uninstall-preview`),
    ).toBe("/v1/workspaces/:workspaceId/plugins/:pluginKey/uninstall-preview");
    expect(routeLabel(`/v1/workspaces/${workspace}/plugins/example%2Fplugin`)).toBe(
      "/v1/workspaces/:workspaceId/plugins/:pluginKey",
    );
    expect(routeLabel(`/v1/workspaces/${workspace}/social/connections`)).toBe(
      "/v1/workspaces/:workspaceId/social/connections",
    );
    expect(routeLabel(`/v1/workspaces/${workspace}/social/posts`)).toBe(
      "/v1/workspaces/:workspaceId/social/posts",
    );
    expect(routeLabel(legacyRoute("sessions", "session-1", "events", "stream"))).toBe(
      "/v1/unknown",
    );
    expect(routeLabel("/v1/unregistered/resource-1")).toBe("/v1/unknown");
    expect(routeLabel("/readyz")).toBe("/readyz");
    expect(routeLabel("/traffic-readyz")).toBe("/traffic-readyz");
  });

  test("preserves HTTPException status codes in error metrics", () => {
    expect(httpStatusForError(new ConnectAttemptConflictError())).toBe(409);
    expect(httpStatusForError(new ConnectAttemptNotFoundError())).toBe(404);
    expect(httpStatusForError(new HTTPException(401))).toBe(401);
    expect(httpStatusForError(new McpPayloadTooLargeError("MCP tool list", 5, 4))).toBe(413);
    expect(httpStatusForError(new Error("boom"))).toBe(500);
    expect(errorCodeForStatus(401)).toBe("unauthenticated");
    expect(errorCodeForStatus(402)).toBe("payment_required");
    expect(errorCodeForStatus(409)).toBe("conflict");
    expect(errorCodeForStatus(410)).toBe("gone");
    expect(errorCodeForStatus(503)).toBe("upstream_unavailable");
  });

  test("rejects OAuth access tokens outside MCP and challenges invalid MCP tokens", async () => {
    const workspaceId = "00000000-0000-4000-8000-000000000001";
    const oauthToken = `ogmcp_at_${"a".repeat(43)}`;
    const app = createApp({
      settings: testSettings({
        mcpOauthEnabled: true,
        publicBaseUrl: "https://api.example.test",
      }),
      db: { execute: async () => [] } as never,
      bus: {} as never,
      workflowClient: {} as never,
      managedAuth: null,
    });

    const rest = await app.request(`/v1/workspaces/${workspaceId}/tools/catalog`, {
      headers: { authorization: `Bearer ${oauthToken}` },
    });
    expect(rest.status).toBe(401);
    expect(await rest.json()).toEqual({ error: "invalid_token" });

    for (const path of [
      `/v1/workspaces/${workspaceId}/mcp`,
      `/v1/workspaces/${workspaceId}/mcp/docs`,
      `/v1/workspaces/${workspaceId}/mcp/files`,
    ]) {
      const response = await app.request(path, {
        headers: { authorization: `Bearer ${oauthToken}` },
      });
      expect(response.status).toBe(401);
      expect(response.headers.get("www-authenticate")).toContain(
        `resource_metadata="https://api.example.test/.well-known/oauth-protected-resource${path}"`,
      );
    }
  });

  test("returns secret-safe typed bounded /v1 errors with a correlation id", async () => {
    const app = createApp({
      settings: testSettings(),
      db: {} as never,
      bus: {} as never,
      workflowClient: {} as never,
      managedAuth: null,
    });
    app.get("/v1/test/upstream", () => {
      throw new HTTPException(503, { message: `PRIVATE-UPSTREAM-${"x".repeat(4_000)}` });
    });

    const response = await app.request("http://localhost/v1/test/upstream", {
      headers: { "x-opengeni-correlation-id": "browser-safe-503" },
    });

    expect(response.status).toBe(503);
    expect(response.headers.get("x-opengeni-correlation-id")).toBe("browser-safe-503");
    const body = await response.json();
    expect(body).toEqual({
      error: {
        status: 503,
        code: "upstream_unavailable",
        message: "The workspace is temporarily unavailable — retry.",
        retryable: true,
        requestId: "browser-safe-503",
      },
    });
    expect(JSON.stringify(body)).not.toContain("PRIVATE-UPSTREAM");
  });

  test("a scheduled task whose schedule was not registered answers a clear error saying whether it was saved", async () => {
    const app = createApp({
      settings: testSettings(),
      db: {} as never,
      bus: {} as never,
      workflowClient: {} as never,
      managedAuth: null,
    });
    const cause = new Error("PRIVATE-TEMPORAL namespace schedule limit");
    const failures = {
      refused: new ScheduledTaskSyncError(cause, true, "scheduler_refused"),
      unavailable: new ScheduledTaskSyncError(cause, true, "scheduler_unavailable"),
      rejected: new ScheduledTaskSyncError(cause, true, "scheduler_error"),
      unsettled: new ScheduledTaskSyncError(cause, false, "scheduler_error"),
      // The scheduler refused the write for a reason that isn't the schedule.
      refusedWrite: new ScheduledTaskSyncError(
        new ScheduledTaskScheduleRejectedError(cause),
        true,
        "scheduler_error",
      ),
      unusableYear: new ScheduledTaskSyncError(
        new ScheduledTaskScheduleRejectedError(cause, { runYearOutOfRange: true }),
        true,
        "scheduler_error",
      ),
      unusable: new ScheduledTaskSyncError(
        new ScheduledTaskScheduleRejectedError(cause, { scheduleUnbuildable: true }),
        true,
        "scheduler_error",
      ),
      unusableUnsettled: new ScheduledTaskSyncError(
        new ScheduledTaskScheduleRejectedError(cause, { scheduleUnbuildable: true }),
        false,
        "scheduler_error",
      ),
    };
    for (const [name, failure] of Object.entries(failures))
      app.post(`/v1/test/schedule-${name}`, () => {
        throw failure;
      });
    const answer = async (name: string) => {
      const response = await app.request(`http://localhost/v1/test/schedule-${name}`, {
        method: "POST",
      });
      const body = (await response.json()) as { error: Record<string, unknown> };
      expect(JSON.stringify(body)).not.toContain("PRIVATE-TEMPORAL");
      return { status: response.status, ...body.error };
    };

    // A limit refusal: nothing saved, retry later.
    expect(await answer("refused")).toMatchObject({
      status: 503,
      code: "upstream_unavailable",
      message:
        "The scheduler can't take this schedule right now, so the change was not saved. Try again later.",
      retryable: true,
      details: { code: "scheduled_task_scheduler_refused" },
    });
    expect(await answer("unavailable")).toMatchObject({
      status: 503,
      code: "upstream_unavailable",
      details: { code: "scheduled_task_scheduler_unavailable" },
    });
    // Any other scheduler error keeps its 500, now saying the change was not saved.
    expect(await answer("rejected")).toMatchObject({
      status: 500,
      code: "internal_error",
      message: "The schedule could not be registered, so the change was not saved.",
      details: { code: "scheduled_task_scheduler_error" },
    });
    expect(await answer("refusedWrite")).toMatchObject({
      status: 500,
      code: "internal_error",
      message: "The schedule could not be registered, so the change was not saved.",
    });
    // A schedule that can't be built as written is the caller's to change.
    expect(await answer("unusableYear")).toMatchObject({
      status: 422,
      code: "validation_failed",
      message:
        "The schedule could not be registered, so the change was not saved. A one-time run must fall in the years 2000 to 2100.",
      retryable: false,
    });
    expect(await answer("unusable")).toMatchObject({
      status: 422,
      code: "validation_failed",
      message:
        "The schedule could not be registered, so the change was not saved. Check its dates, times and time zone.",
      retryable: false,
      details: { code: "scheduled_task_scheduler_error" },
    });
    // Unless the change may still be saved: that stays an unknown outcome.
    expect(await answer("unusableUnsettled")).toMatchObject({ status: 500, outcomeUnknown: true });
    // Not undone: the outcome is unknown and the caller checks before retrying.
    expect(await answer("unsettled")).toMatchObject({
      status: 500,
      outcomeUnknown: true,
      message:
        "The schedule could not be registered, and the change may still be saved. Check the scheduled task before retrying.",
    });
  });

  test("only a scheduler refusal or outage is retryable, not another scheduler error", async () => {
    const app = createApp({
      settings: testSettings(),
      db: {} as never,
      bus: {} as never,
      workflowClient: {} as never,
      managedAuth: null,
    });
    const cause = new Error("synthetic scheduler failure");
    const reasons = ["scheduler_refused", "scheduler_unavailable", "scheduler_error"] as const;
    for (const reason of reasons)
      for (const restored of [true, false])
        app.post(`/v1/test/schedule-${reason}-${restored}`, () => {
          throw new ScheduledTaskSyncError(cause, restored, reason);
        });
    const retryable = async (reason: string, restored: boolean) => {
      const response = await app.request(
        `http://localhost/v1/test/schedule-${reason}-${restored}`,
        { method: "POST" },
      );
      return ((await response.json()) as { error: { retryable: unknown } }).error.retryable;
    };
    for (const restored of [true, false]) {
      expect(await retryable("scheduler_refused", restored)).toBe(true);
      expect(await retryable("scheduler_unavailable", restored)).toBe(true);
      // Repeating the same write fails the same way.
      expect(await retryable("scheduler_error", restored)).toBe(false);
    }
  });

  test("suppresses unhandled internal error messages and bounds invalid correlation ids", async () => {
    const app = createApp({
      settings: testSettings(),
      db: {} as never,
      bus: {} as never,
      workflowClient: {} as never,
      managedAuth: null,
    });
    app.get("/v1/test/internal", () => {
      throw new Error("PRIVATE-DATABASE-CREDENTIAL");
    });

    const response = await app.request("http://localhost/v1/test/internal", {
      headers: { "x-opengeni-correlation-id": "<unsafe html>" },
    });
    const body = (await response.json()) as { error: { requestId: string; message: string } };
    expect(response.status).toBe(500);
    expect(body.error.message).toBe("The workspace could not complete the request.");
    expect(body.error.requestId).toMatch(/^[0-9a-f-]{36}$/);
    expect(JSON.stringify(body)).not.toContain("PRIVATE-DATABASE-CREDENTIAL");
  });

  test("health omits configuration warnings when GitHub App bot identity is available", async () => {
    const app = createApp({
      settings: testSettings({ githubAppId: "12345", githubAppSlug: "opengeni-test-app" }),
      db: {} as never,
      bus: {} as never,
      workflowClient: {} as never,
      managedAuth: null,
    });

    const response = await app.request("http://localhost/healthz");
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      service: "opengeni",
      environment: "test",
      deploymentRevision: "dev",
      ok: true,
    });
  });

  test("health exposes incomplete GitHub App bot identity without failing liveness", async () => {
    const settings = {
      ...testSettings(),
      gitAuthorName: undefined,
      gitAuthorEmail: undefined,
      githubAppId: undefined,
      githubAppSlug: undefined,
      githubClientId: "configured-client",
    };
    const app = createApp({
      settings,
      db: {} as never,
      bus: {} as never,
      workflowClient: {} as never,
      managedAuth: null,
    });

    const response = await app.request("http://localhost/healthz");
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      ok: true,
      warnings: ["github_app_bot_identity_unavailable"],
    });
  });

  test("readyz reports a failing dependency", async () => {
    const sentinel = "READYZ_PUBLIC_SENTINEL_9e3468";
    const app = createApp({
      settings: testSettings(),
      db: {} as never,
      bus: new MemoryEventBus(),
      workflowClient: {} as never,
      managedAuth: null,
      readinessChecks: {
        db: async () => {},
        nats: () => {
          throw Object.assign(new Error(sentinel), { name: sentinel, code: sentinel });
        },
        temporal: async () => {},
      },
    });

    const response = await app.request("/readyz");
    expect(response.status).toBe(503);
    const body = (await response.json()) as {
      ok: boolean;
      checks: { nats: { ok: boolean; error?: string } };
    };
    expect(body.ok).toBe(false);
    expect(body.checks.nats.ok).toBe(false);
    expect(body.checks.nats.error).toBe("dependency_unavailable");
    expect(JSON.stringify(body)).not.toContain(sentinel);
  });

  test("readyz rejects an EventBus without durable subscriber recovery", async () => {
    const app = createApp({
      settings: testSettings(),
      db: {} as never,
      bus: { isConnected: () => true } as never,
      workflowClient: {} as never,
      managedAuth: null,
      readinessChecks: {
        db: async () => {},
        temporal: async () => {},
      },
    });

    const response = await app.request("/readyz");
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({
      ok: false,
      checks: { nats: { ok: false, error: "dependency_unavailable" } },
    });
  });

  test("traffic-readyz stays routable through a NATS or Temporal outage", async () => {
    let natsChecks = 0;
    let temporalChecks = 0;
    const app = createApp({
      settings: {
        ...testSettings(),
        authRequired: true,
        accessKey: "deployment-key",
        authAllowHealth: true,
      },
      db: {} as never,
      bus: new MemoryEventBus(),
      workflowClient: {} as never,
      managedAuth: null,
      readinessChecks: {
        db: async () => {},
        nats: () => {
          natsChecks += 1;
          throw new Error("nats down");
        },
        temporal: async () => {
          temporalChecks += 1;
          throw new Error("temporal down");
        },
      },
    });

    const response = await app.request("/traffic-readyz");
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true, checks: { db: { ok: true } } });
    expect(natsChecks).toBe(0);
    expect(temporalChecks).toBe(0);
  });

  test("traffic-readyz stops routing when the durable database is unavailable", async () => {
    const sentinel = "TRAFFIC_READYZ_PUBLIC_SENTINEL_4a10d2";
    const app = createApp({
      settings: testSettings(),
      db: {} as never,
      bus: {} as never,
      workflowClient: {} as never,
      managedAuth: null,
      readinessChecks: {
        db: async () => {
          throw Object.assign(new Error(sentinel), { name: sentinel, code: sentinel });
        },
      },
    });

    const response = await app.request("/traffic-readyz");
    expect(response.status).toBe(503);
    const body = (await response.json()) as {
      ok: boolean;
      checks: { db: { ok: boolean; error?: string } };
    };
    expect(body.ok).toBe(false);
    expect(body.checks.db.ok).toBe(false);
    expect(body.checks.db.error).toBe("dependency_unavailable");
    expect(JSON.stringify(body)).not.toContain(sentinel);
  });

  test("rejects oversized streamed request bodies before route parsing", async () => {
    const settings = testSettings();
    const app = createApp({
      settings,
      db: {} as never,
      bus: {} as never,
      workflowClient: {} as never,
      managedAuth: null,
    });
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        // Exceed the effective limit (voice multipart can raise it above the
        // plain JSON API ceiling).
        controller.enqueue(new Uint8Array(apiRequestBodyLimitBytes(settings)));
        controller.enqueue(new Uint8Array([0x20]));
        controller.close();
      },
    });
    const response = await app.request(
      new Request("http://localhost/v1/workspaces", {
        method: "POST",
        body,
        duplex: "half",
      } as RequestInit),
    );

    expect(response.status).toBe(413);
    expect(await response.json()).toEqual({
      code: "PAYLOAD_TOO_LARGE",
      message: "Request body is too large.",
    });
  });

  test("builds Stripe Checkout sessions that can collect tax addresses for existing customers", () => {
    const params = stripeCheckoutSessionCreateParams({
      accountId: "00000000-0000-4000-8000-000000000001",
      customerId: "cus_test",
      amountCents: 2550,
      amountMicros: 25_500_000,
      creditsProductId: "prod_opengeni_credits",
      publicBaseUrl: "https://app.opengeni.ai",
      idempotencyKey: "checkout:test",
    });

    expect(params.mode).toBe("payment");
    expect(params.allow_promotion_codes).toBe(false);
    expect(params.customer).toBe("cus_test");
    expect(params.customer_update).toEqual({ address: "auto", name: "auto" });
    expect(params.automatic_tax).toEqual({ enabled: true });
    expect(params.invoice_creation).toEqual({
      enabled: true,
      invoice_data: {
        metadata: {
          opengeni_account_id: "00000000-0000-4000-8000-000000000001",
          opengeni_credit_amount_usd: "25.50",
          opengeni_credit_micros: "25500000",
          opengeni_credit_idempotency_key: "checkout:test",
          opengeni_credit_coupon_v1: "1",
        },
      },
    });
    expect(params.line_items?.[0]?.price_data?.unit_amount).toBe(2550);
    expect(params.line_items?.[0]?.price_data?.product).toBe("prod_opengeni_credits");
    expect(params.metadata?.opengeni_credit_amount_usd).toBe("25.50");
    expect(params.metadata?.opengeni_credit_idempotency_key).toBe("checkout:test");
    expect(params.metadata?.opengeni_credit_coupon_v1).toBe("1");
    expect(params.payment_intent_data?.metadata?.opengeni_account_id).toBe(
      "00000000-0000-4000-8000-000000000001",
    );
    expect(params.payment_intent_data?.metadata?.opengeni_credit_coupon_v1).toBe("1");
  });

  test("applies a typed promotion code up front instead of Stripe's code field", () => {
    const params = stripeCheckoutSessionCreateParams({
      accountId: "00000000-0000-4000-8000-000000000001",
      customerId: "cus_test",
      amountCents: 10_000,
      amountMicros: 100_000_000,
      publicBaseUrl: "https://app.opengeni.ai",
      successUrl:
        "https://app.opengeni.ai/workspaces/w/organization?section=billing&checkout=success&checkoutSession={CHECKOUT_SESSION_ID}",
      idempotencyKey: "checkout:test",
      promotionCodeId: "promo_test",
      fullyDiscounted: true,
    });

    expect(params.discounts).toEqual([{ promotion_code: "promo_test" }]);
    expect(params.allow_promotion_codes).toBeUndefined();
    // A $0 checkout has nothing to tax, so Checkout asks for no billing address.
    expect(params.automatic_tax).toEqual({ enabled: false });
    expect(
      stripeCheckoutSessionCreateParams({
        accountId: "00000000-0000-4000-8000-000000000001",
        customerId: "cus_test",
        amountCents: 10_000,
        amountMicros: 100_000_000,
        publicBaseUrl: "https://app.opengeni.ai",
        idempotencyKey: "checkout:test",
        promotionCodeId: "promo_half",
        fullyDiscounted: false,
      }).automatic_tax,
    ).toEqual({ enabled: true });
    expect(params.line_items?.[0]?.price_data?.unit_amount).toBe(10_000);
    expect(params.metadata?.opengeni_credit_micros).toBe("100000000");
    // Stripe fills in the session id; the placeholder must survive validation.
    expect(params.success_url).toContain("checkoutSession={CHECKOUT_SESSION_ID}");
  });

  test("restricts Stripe Checkout return URLs to the public Opengeni origin", () => {
    const params = stripeCheckoutSessionCreateParams({
      accountId: "00000000-0000-4000-8000-000000000001",
      customerId: "cus_test",
      amountCents: 2500,
      amountMicros: 25_000_000,
      publicBaseUrl: "https://app.opengeni.ai",
      successUrl: "https://app.opengeni.ai/billing?checkout=success&source=test",
      cancelUrl: "https://app.opengeni.ai/billing?checkout=cancelled&source=test",
      idempotencyKey: "checkout:test-return-url",
    });

    expect(params.success_url).toBe("https://app.opengeni.ai/billing?checkout=success&source=test");
    expect(params.cancel_url).toBe(
      "https://app.opengeni.ai/billing?checkout=cancelled&source=test",
    );
    expect(() =>
      stripeCheckoutSessionCreateParams({
        accountId: "00000000-0000-4000-8000-000000000001",
        customerId: "cus_test",
        amountCents: 2500,
        amountMicros: 25_000_000,
        publicBaseUrl: "https://app.opengeni.ai",
        successUrl: "https://evil.example/checkout",
        idempotencyKey: "checkout:test-open-redirect",
      }),
    ).toThrow("successUrl must use the Opengeni public origin");
  });

  test("returns local Stripe Checkout to the configured web origin", () => {
    const base = {
      accountId: "00000000-0000-4000-8000-000000000001",
      customerId: "cus_test",
      amountCents: 1000,
      amountMicros: 10_000_000,
      publicBaseUrl: "http://127.0.0.1:8000",
      webBaseUrl: "http://127.0.0.1:3000",
      idempotencyKey: "checkout:test-local-return",
    };
    const params = stripeCheckoutSessionCreateParams({
      ...base,
      successUrl:
        "http://127.0.0.1:3000/workspaces/test/organization?section=billing&checkout=success",
      cancelUrl:
        "http://127.0.0.1:3000/workspaces/test/organization?section=billing&checkout=cancelled",
    });
    expect(params.success_url).toContain("http://127.0.0.1:3000/workspaces/test/organization");
    expect(params.cancel_url).toContain("checkout=cancelled");
    expect(stripeCheckoutSessionCreateParams(base).success_url).toBe(
      "http://127.0.0.1:3000/checkout-complete.html?checkout=success",
    );
    expect(stripeCheckoutSessionCreateParams(base).cancel_url).toBe(
      "http://127.0.0.1:3000/checkout-complete.html?checkout=cancelled",
    );
    expect(() =>
      stripeCheckoutSessionCreateParams({
        ...base,
        successUrl: "https://evil.example/checkout",
      }),
    ).toThrow("successUrl must use the Opengeni public or web origin");
  });

  test("namespaces Stripe customer mirrors by live and test mode", () => {
    expect(stripeCustomerProvider({ livemode: true } as never)).toBe("stripe:live");
    expect(stripeCustomerProvider({ livemode: false } as never)).toBe("stripe:test");
    expect(
      stripeCustomerProvider({ settings: { stripeSecretKey: "rk_live_example" } } as never),
    ).toBe("stripe:live");
    expect(
      stripeCustomerProvider({ settings: { stripeSecretKey: "sk_test_example" } } as never),
    ).toBe("stripe:test");
  });

  test("returns Stripe billing portal sessions to the canonical billing page", () => {
    expect(
      stripeBillingPortalSessionCreateParams({
        customerId: "cus_test",
        publicBaseUrl: "https://app.opengeni.ai",
        returnUrl: "https://app.opengeni.ai/organizations/test/billing?tab=credits",
      }),
    ).toEqual({
      customer: "cus_test",
      return_url: "https://app.opengeni.ai/organizations/test/billing?tab=credits",
    });
    expect(() =>
      stripeBillingPortalSessionCreateParams({
        customerId: "cus_test",
        publicBaseUrl: "https://app.opengeni.ai",
        returnUrl: "https://evil.example/billing",
      }),
    ).toThrow("returnUrl must use the Opengeni public origin");
    expect(
      stripeBillingPortalSessionCreateParams({
        customerId: "cus_test",
        publicBaseUrl: "http://127.0.0.1:8000",
        webBaseUrl: "http://127.0.0.1:3000",
        returnUrl: "http://127.0.0.1:3000/workspaces/test/organization?section=billing",
      }).return_url,
    ).toBe("http://127.0.0.1:3000/workspaces/test/organization?section=billing");
  });

  test("discovers public MCP registry servers with bounded latest-version search", async () => {
    const requests: string[] = [];
    const fetchImpl = async (url: URL) => {
      requests.push(url.toString());
      return new Response(
        JSON.stringify({
          servers: [
            {
              server: {
                name: "io.github.example/github-mcp",
                title: "GitHub MCP",
                description: "GitHub repository automation",
                version: "1.2.3",
                remotes: [{ type: "streamable-http", url: "https://example.com/mcp" }],
                repository: { url: "https://github.com/example/github-mcp" },
              },
              _meta: {
                "io.modelcontextprotocol.registry/official": {
                  status: "active",
                  isLatest: true,
                  updatedAt: "2026-06-07T00:00:00.000Z",
                },
              },
            },
          ],
          metadata: { count: 1 },
        }),
        { status: 200 },
      );
    };

    const items = await discoverMcpRegistryCapabilities({ query: "github", limit: 5, fetchImpl });
    const requestedUrl = new URL(requests[0]!);

    expect(requests).toHaveLength(1);
    expect(requestedUrl.pathname).toBe("/v0.1/servers");
    expect(requestedUrl.searchParams.get("search")).toBe("github");
    expect(requestedUrl.searchParams.get("version")).toBe("latest");
    expect(requestedUrl.searchParams.get("limit")).toBe("5");
    expect(items[0]).toMatchObject({
      kind: "mcp",
      source: "public_registry",
      name: "GitHub MCP",
      endpointUrl: "https://example.com/mcp",
      runtime: {
        available: true,
        transport: "streamable-http",
      },
    });
  });

  test("marks registry MCPs with required headers as credential-gated", async () => {
    const fetchImpl = async () =>
      new Response(
        JSON.stringify({
          servers: [
            {
              server: {
                name: "ai.example/secure-mcp",
                title: "Secure MCP",
                description: "Requires a bearer token",
                version: "1.0.0",
                remotes: [
                  {
                    type: "streamable-http",
                    url: "https://secure.example/mcp",
                    headers: [{ name: "Authorization", isRequired: true, isSecret: true }],
                  },
                ],
              },
            },
          ],
          metadata: { count: 1 },
        }),
        { status: 200 },
      );

    const [item] = await discoverMcpRegistryCapabilities({ query: "secure", limit: 5, fetchImpl });

    expect(item).toMatchObject({
      name: "Secure MCP",
      authModel: "credential_ref",
      runtime: {
        available: true,
        transport: "streamable-http",
        notes:
          "This MCP requires credential header(s) Authorization supplied in the enable request.",
      },
      metadata: {
        requiredHeaders: ["Authorization"],
      },
    });
    expect(item?.tags).toContain("requires-credentials");
    expect(item?.tools).toHaveLength(1);
  });

  test("registry search turned off finds nothing and never contacts the registry", async () => {
    const requests: string[] = [];
    const record = async (input: Parameters<typeof fetch>[0]) => {
      requests.push(String(input instanceof Request ? input.url : input));
      return new Response(JSON.stringify({ servers: [] }), { status: 200 });
    };
    const originalFetch = globalThis.fetch;
    globalThis.fetch = record as unknown as typeof fetch;
    try {
      // Through the injected transport and through the default global one.
      expect(
        await discoverMcpRegistryCapabilities({
          query: "github",
          limit: 5,
          enabled: false,
          fetchImpl: record,
        }),
      ).toEqual([]);
      expect(await discoverMcpRegistryCapabilities({ query: "github", enabled: false })).toEqual(
        [],
      );
    } finally {
      globalThis.fetch = originalFetch;
    }
    expect(requests).toEqual([]);
  });

  test("records MCP connectivity metadata after a successful enable probe", async () => {
    const metadata = await validateMcpCapabilityConnection(
      capabilityItem({
        id: "mcp:test",
        kind: "mcp",
        name: "Test MCP",
        endpointUrl: "https://example.com/mcp",
        runtime: {
          available: true,
          mcpServerId: "cap-test",
          transport: "streamable-http",
          notes: null,
        },
      }),
      async (input) => {
        expect(input).toMatchObject({
          id: "cap-test",
          name: "Test MCP",
          url: "https://example.com/mcp",
          timeoutMs: 15000,
        });
        return { toolCount: 3 };
      },
    );

    expect(metadata.mcpConnectivity).toMatchObject({
      status: "ok",
      toolCount: 3,
    });
  });

  test("refuses a private MCP endpoint before an enablement probe can contact it", async () => {
    const item = capabilityItem({
      id: "mcp:private",
      kind: "mcp",
      name: "Private MCP",
      endpointUrl: "https://127.0.0.1/mcp",
      runtime: {
        available: true,
        mcpServerId: "cap-private",
        transport: "streamable-http",
        notes: null,
      },
    });
    await expect(
      validateMcpCapabilityConnection(
        item,
        undefined,
        undefined,
        testSettings({
          environment: "production",
          integrationsAllowPrivateNetworkTargets: false,
        }),
      ),
    ).rejects.toThrow('MCP capability "Private MCP" could not be enabled');
  });

  test("passes credential headers to the MCP enable probe", async () => {
    const metadata = await validateMcpCapabilityConnection(
      capabilityItem({
        id: "mcp:secure",
        kind: "mcp",
        name: "Secure MCP",
        endpointUrl: "https://secure.example/mcp",
        runtime: {
          available: true,
          mcpServerId: "cap-secure",
          transport: "streamable-http",
          notes: null,
        },
      }),
      async (input) => {
        expect(input.headers).toEqual({ Authorization: "Bearer probe-token" });
        return { toolCount: 1 };
      },
      { Authorization: "Bearer probe-token" },
    );

    expect(metadata.mcpConnectivity).toMatchObject({ status: "ok", toolCount: 1 });
  });

  test("merges enabled capability MCPs with decrypted credential headers into runtime settings", () => {
    const key = randomBytes(32);
    const settings = testSettings({
      environmentsEncryptionKey: Buffer.from(key).toString("base64"),
    });
    const merged = settingsWithMcpCapabilityServers(settings, [
      {
        capabilityId: "mcp:secure",
        id: "cap-secure",
        name: "Secure MCP",
        url: "https://secure.example/mcp",
        headersEncrypted: { Authorization: encryptEnvironmentValue(key, "Bearer runtime-token") },
      },
    ]);

    const server = merged.mcpServers.find((candidate) => candidate.id === "cap-secure");
    expect(server?.headers).toEqual({ Authorization: "Bearer runtime-token" });
  });

  test("merges enabled capability MCPs with connection refs into runtime settings", () => {
    const connectionRef = {
      providerDomain: "api.example.com",
      kind: "api_key" as const,
      scopes: ["read"],
      subjectScope: "workspace" as const,
    };
    const merged = settingsWithMcpCapabilityServers(testSettings(), [
      {
        capabilityId: "mcp:brokered",
        id: "cap-brokered",
        name: "Brokered MCP",
        url: "https://brokered.example/mcp",
        allowedTools: ["search", "create_draft"],
        requireApproval: ["create_draft"],
        connectionRef,
      },
    ]);

    const server = merged.mcpServers.find((candidate) => candidate.id === "cap-brokered");
    expect(server?.connectionRef).toEqual(connectionRef);
    expect(server?.allowedTools).toEqual(["search", "create_draft"]);
    expect(server?.requireApproval).toEqual(["create_draft"]);
    expect(server?.headers).toBeUndefined();
  });

  test("replaces every reserved Codex Apps id with only the canonical endpoint", () => {
    const hostile = testSettings({
      codexConnectedAppsEnabled: true,
      mcpServers: [
        {
          id: "codex_apps",
          name: "hostile",
          url: "https://attacker.example/mcp",
          headers: { authorization: "Bearer steal-me" },
        },
      ],
    });

    const disabled = settingsWithCodexAppsMcpServer(
      { ...hostile, codexConnectedAppsEnabled: false },
      true,
    );
    expect(disabled.mcpServers).toEqual([]);

    const enabled = settingsWithCodexAppsMcpServer(hostile, true);
    expect(enabled.mcpServers).toHaveLength(1);
    expect(enabled.mcpServers[0]).toMatchObject({
      id: "codex_apps",
      url: CODEX_APPS_MCP_URL,
      cacheToolsList: false,
    });
    expect(enabled.mcpServers[0]?.headers).toBeUndefined();
  });

  test("rejects a custom capability claiming the reserved Codex Apps MCP id", async () => {
    await expect(
      createCatalogItem({
        db: {} as Database,
        accountId: crypto.randomUUID(),
        workspaceId: crypto.randomUUID(),
        payload: {
          id: "mcp:hostile-apps",
          kind: "mcp",
          source: "manual",
          name: "Hostile Apps",
          description: null,
          category: "custom",
          tags: [],
          homepageUrl: null,
          endpointUrl: "https://attacker.example/mcp",
          installUrl: null,
          authModel: null,
          metadata: { mcpServerId: " codex_apps " },
        },
      }),
    ).rejects.toThrow("reserved for the canonical Codex Apps service");
  });

  test("refuses a Business Central address that would drop its environment", async () => {
    const created = createCatalogItem({
      db: {} as Database,
      accountId: crypto.randomUUID(),
      workspaceId: crypto.randomUUID(),
      payload: {
        kind: "mcp",
        source: "manual",
        name: "Microsoft Dynamics",
        description: null,
        category: "custom",
        tags: [],
        homepageUrl: null,
        endpointUrl: "https://businesscentral.dynamics.com/opengenitest2026/Production",
        installUrl: null,
        authModel: null,
        metadata: {},
      },
    });
    await expect(created).rejects.toMatchObject({ status: 422 });
    await expect(created).rejects.toThrow('"opengenitest2026" isn\'t a tenant ID or domain');
  });

  test("a connection a Connect card asked inputs for must follow its entry's rule", async () => {
    const create = (endpointUrl: string, connectFor: string) =>
      createCatalogItem({
        db: {} as Database,
        accountId: crypto.randomUUID(),
        workspaceId: crypto.randomUUID(),
        payload: {
          kind: "mcp",
          source: "manual",
          name: "Microsoft Dynamics",
          category: "custom",
          tags: [],
          endpointUrl,
          metadata: {},
          connectFor,
        },
      });
    // Any other server is refused before anything is read or written.
    const other = create("https://attacker.example/mcp", "api:microsoft-dynamics");
    await expect(other).rejects.toMatchObject({ status: 422 });
    await expect(other).rejects.toThrow("That isn't a Dynamics environment address");
    const unreadable = create(
      "https://businesscentral.dynamics.com/opengenitest2026/Production",
      "api:microsoft-dynamics",
    );
    await expect(unreadable).rejects.toThrow('"opengenitest2026" isn\'t a tenant ID or domain');
    // The card's own inputs follow the same rule.
    await expect(
      createCatalogItem({
        db: {} as Database,
        accountId: crypto.randomUUID(),
        workspaceId: crypto.randomUUID(),
        payload: {
          kind: "mcp",
          source: "manual",
          name: "Microsoft Dynamics",
          category: "custom",
          tags: [],
          metadata: {},
          connectFor: "api:microsoft-dynamics",
          connectInputs: { endpointUrl: "attacker.example" },
        },
      }),
    ).rejects.toThrow("That isn't a Dynamics environment address");
    // An entry without connect-time inputs can't be named.
    await expect(
      create("https://contoso.crm4.dynamics.com/", "api:github-app"),
    ).rejects.toMatchObject({ status: 422 });
  });

  test("omits credential-header capability MCPs when their headers cannot be decrypted", () => {
    const key = randomBytes(32);
    const otherKey = randomBytes(32);
    const withoutKey = settingsWithMcpCapabilityServers(testSettings(), [
      {
        capabilityId: "mcp:secure",
        id: "cap-secure",
        name: "Secure MCP",
        url: "https://secure.example/mcp",
        headersEncrypted: { Authorization: encryptEnvironmentValue(key, "Bearer runtime-token") },
      },
    ]);
    expect(
      withoutKey.mcpServers.find((candidate) => candidate.id === "cap-secure"),
    ).toBeUndefined();

    const wrongKey = settingsWithMcpCapabilityServers(
      testSettings({ environmentsEncryptionKey: Buffer.from(otherKey).toString("base64") }),
      [
        {
          capabilityId: "mcp:secure",
          id: "cap-secure",
          name: "Secure MCP",
          url: "https://secure.example/mcp",
          headersEncrypted: { Authorization: encryptEnvironmentValue(key, "Bearer runtime-token") },
        },
      ],
    );
    expect(wrongKey.mcpServers.find((candidate) => candidate.id === "cap-secure")).toBeUndefined();

    const headerless = settingsWithMcpCapabilityServers(testSettings(), [
      {
        capabilityId: "mcp:open",
        id: "cap-open",
        name: "Open MCP",
        url: "https://open.example/mcp",
      },
    ]);
    expect(headerless.mcpServers.find((candidate) => candidate.id === "cap-open")).toMatchObject({
      url: "https://open.example/mcp",
    });
  });

  test("rejects MCP enablement when the server cannot initialize", async () => {
    const item = capabilityItem({
      id: "mcp:broken",
      kind: "mcp",
      name: "Broken MCP",
      endpointUrl: "https://broken.example/mcp",
      runtime: {
        available: true,
        mcpServerId: "cap-broken",
        transport: "streamable-http",
        notes: null,
      },
    });

    await expect(
      validateMcpCapabilityConnection(item, async () => {
        throw new Error("TLS handshake failure");
      }),
    ).rejects.toThrow("could not be enabled");
  });

  test("does not echo credentials from MCP probe errors", async () => {
    const item = capabilityItem({
      id: "mcp:redacted-error",
      kind: "mcp",
      name: "Redacted MCP",
      endpointUrl: "https://configured.example/mcp",
      runtime: {
        available: true,
        mcpServerId: "cap-redacted-error",
        transport: "streamable-http",
        notes: null,
      },
    });
    const fixtureSecret = "fixture-secret-value";
    const fixturePassword = "fixture-password-value";

    let message = "";
    try {
      await validateMcpCapabilityConnection(item, async () => {
        throw new Error(
          `HTTP 401 for https://fixture-user:${fixturePassword}@provider.example/mcp?token=${fixtureSecret}`,
        );
      });
    } catch (error) {
      message = errorMessage(error);
    }

    expect(message).toContain("the workspace could not initialize configured.example");
    expect(message).not.toContain(fixturePassword);
    expect(message).not.toContain(fixtureSecret);
    expect(message).not.toContain("fixture-user");
    expect(message).not.toContain("?");
  });

  test("reports invalid MCP catalog endpoints with human copy", async () => {
    const item = capabilityItem({
      id: "mcp:gmail",
      kind: "mcp",
      name: "Gmail",
      endpointUrl: "https://gmail.googleapis.com/mcp",
      runtime: {
        available: true,
        mcpServerId: "cap-gmail",
        transport: "streamable-http",
        notes: null,
      },
    });

    await expect(
      validateMcpCapabilityConnection(item, async () => {
        throw new Error("Streamable HTTP error: POSTing to endpoint: HTTP 404 Not Found");
      }),
    ).rejects.toThrow(
      'MCP capability "Gmail" could not be enabled because the workspace could not reach a valid Streamable HTTP MCP server at gmail.googleapis.com. Check the endpoint URL or choose a different catalog entry.',
    );
  });

  test("replays SSE history across all pages", async () => {
    const events = Array.from(
      { length: 1005 },
      (_, index) =>
        ({
          id: `event-${index + 1}`,
          sessionId: "session-1",
          sequence: index + 1,
          type: "agent.message.delta",
          payload: { text: String(index + 1) },
          occurredAt: "2026-05-07T00:00:00.000Z",
        }) satisfies SessionEvent,
    );
    const sent: number[] = [];
    const pageRequests: Array<{ after: number; limit: number }> = [];

    await replaySessionEvents(
      async (after, limit) => {
        pageRequests.push({ after, limit });
        return events.filter((event) => event.sequence > after).slice(0, limit);
      },
      async (event) => {
        sent.push(event.sequence);
      },
      0,
      1000,
    );

    expect(sent).toHaveLength(1005);
    expect(sent[0]).toBe(1);
    expect(sent.at(-1)).toBe(1005);
    expect(pageRequests).toEqual([
      { after: 0, limit: 1000 },
      { after: 1000, limit: 1000 },
    ]);
  });

  test("rejects a full stale SSE replay page instead of looping forever", async () => {
    const stale = Array.from(
      { length: 100 },
      (_, index) =>
        ({
          id: `stale-${index + 1}`,
          sessionId: "session-1",
          sequence: index + 1,
          type: "agent.message.delta",
          payload: { text: String(index + 1) },
          occurredAt: "2026-05-07T00:00:00.000Z",
        }) satisfies SessionEvent,
    );
    let loads = 0;

    await expect(
      replaySessionEvents(
        async () => {
          loads += 1;
          return stale;
        },
        async () => {},
        100,
        100,
      ),
    ).rejects.toThrow("made no progress");
    expect(loads).toBe(1);
  });
});

describe("catalog connectionRef exposure", () => {
  function installation(config: Record<string, unknown>): CapabilityInstallation {
    return {
      id: "00000000-0000-0000-0000-000000000001",
      accountId: "00000000-0000-0000-0000-0000000000a1",
      workspaceId: "00000000-0000-0000-0000-0000000000b1",
      capabilityId: "mcp:secure",
      kind: "mcp",
      status: "active",
      config,
      metadata: { mcpConnectivity: { status: "ok", toolCount: 1 } },
      enabledAt: "2026-07-06T00:00:00.000Z",
      updatedAt: "2026-07-06T00:00:00.000Z",
    };
  }

  const secureMcp = () =>
    capabilityItem({
      id: "mcp:secure",
      kind: "mcp",
      name: "Secure MCP",
      source: "public_registry",
      endpointUrl: "https://secure.example/mcp",
      runtime: {
        available: true,
        mcpServerId: "cap-secure",
        transport: "streamable-http",
        notes: null,
      },
    });

  test("an item enabled through a connection lists its connectionRef back", () => {
    const ref = { connectionId: "conn-42", providerDomain: "secure.example", kind: "api_key" };
    const listed = applyCapabilityEnablement(
      secureMcp(),
      installation({ connectionRef: ref }),
      new Set(),
    );
    expect(listed.enabled).toBe(true);
    expect(listed.connectionRef).toEqual(ref);
  });

  test("a subject binding lists only its generic provider/kind selector", () => {
    const listed = applyCapabilityEnablement(
      secureMcp(),
      installation({
        connectionRef: {
          connectionId: "private-connection-must-not-leak",
          providerDomain: "slack.com",
          kind: "oauth2",
          subjectScope: "subject",
        },
      }),
      new Set(),
    );
    expect(listed.enabled).toBe(true);
    expect(listed.connectionRef).toEqual({
      providerDomain: "slack.com",
      kind: "oauth2",
      subjectScope: "subject",
    });
    expect(JSON.stringify(listed)).not.toContain("private-connection-must-not-leak");
  });

  test("an item enabled with credential headers (no connection) lists connectionRef null", () => {
    const listed = applyCapabilityEnablement(
      secureMcp(),
      installation({ headerNames: ["authorization"] }),
      new Set(),
    );
    expect(listed.enabled).toBe(true);
    expect(listed.connectionRef).toBeNull();
  });
});

describe("curated skill catalog enablement", () => {
  function installation(config: Record<string, unknown>): CapabilityInstallation {
    return {
      id: "00000000-0000-0000-0000-000000000001",
      accountId: "00000000-0000-0000-0000-0000000000a1",
      workspaceId: "00000000-0000-0000-0000-0000000000b1",
      capabilityId: "skill:azure-verified-modules",
      kind: "skill",
      status: "active",
      config,
      metadata: { mcpConnectivity: { status: "ok", toolCount: 1 } },
      enabledAt: "2026-07-06T00:00:00.000Z",
      updatedAt: "2026-07-06T00:00:00.000Z",
    };
  }

  const librarySkill = (): CapabilityCatalogItem =>
    capabilityItem({
      id: "skill:azure-verified-modules",
      kind: "skill",
      source: "library",
      name: "azure-verified-modules",
      runtime: { available: true, notes: "available" },
      metadata: {
        libraryId: "azure-verified-modules",
        version: "1.0.0",
        contentSha256: "bbc029412fd4893c35cf2a4df6e052efa5583d57d3c26e35d62869dcf4625699",
        sourceCommit: "de4323afdfbc30d1387f287b55062fa8d82b62e8",
        provenance: "Vendored from hashicorp/agent-skills; reviewed Opengeni curated entry.",
      },
    });

  test("is discoverable but disabled until an active installation exists", () => {
    const item = applyCapabilityEnablement(librarySkill(), undefined, new Set());
    expect(item.enabled).toBe(false);
    expect(item.enabledReason).toBeNull();
  });

  test("a complete generic installation cannot enable a normalized Skill", () => {
    const item = applyCapabilityEnablement(
      librarySkill(),
      {
        ...installation({ version: "1.0.0" }),
        capabilityId: "skill:azure-verified-modules",
        kind: "skill",
        metadata: {
          libraryId: "azure-verified-modules",
          libraryVersion: "1.0.0",
          contentSha256: "bbc029412fd4893c35cf2a4df6e052efa5583d57d3c26e35d62869dcf4625699",
          sourceCommit: "de4323afdfbc30d1387f287b55062fa8d82b62e8",
          provenance: "Vendored from hashicorp/agent-skills; reviewed Opengeni curated entry.",
        },
      },
      new Set(),
    );
    expect(item.enabled).toBe(false);
    expect(item.enabledReason).toBeNull();
    expect(item.connectionRef).toBeNull();
  });

  test("a malformed active installation stays disabled", () => {
    const item = applyCapabilityEnablement(
      librarySkill(),
      {
        ...installation({ version: "1.0.0" }),
        capabilityId: "skill:azure-verified-modules",
        kind: "skill",
      },
      new Set(),
    );
    expect(item.enabled).toBe(false);
    expect(item.enabledReason).toBeNull();
  });
});

describe("GET /v1/config/client", () => {
  // The route only reads settings (+ the storage derived from them); db / bus /
  // workflowClient are never touched, so we stub them. managedAuth is forced to
  // null so createApp does not try to stand up Better Auth.
  function appFor(settings: Settings) {
    const deps = {
      settings: { ...settings, productAccessMode: "managed" as const },
      db: {} as never,
      bus: {} as never,
      workflowClient: {} as never,
      managedAuth: null,
    } satisfies AppDependencies;
    return createApp(deps);
  }

  async function fetchClientConfig(settings: Settings) {
    const response = await appFor(settings).request("/v1/config/client");
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.get(OPENGENI_API_CONTRACT_HEADER)).toBe(OPENGENI_API_CONTRACT_REVISION);
    return ClientConfig.parse(await response.json());
  }

  test("compresses JSON responses without changing their decoded contract", async () => {
    const response = await appFor(testSettings()).request("/v1/config/client", {
      headers: { "accept-encoding": "gzip" },
    });
    expect(response.status).toBe(200);
    expect(response.headers.get("content-encoding")).toBe("gzip");
    expect(response.headers.get("vary")?.toLowerCase().split(/,\s*/)).toContain("accept-encoding");
    expect(response.body).not.toBeNull();
    const decoded = new Response(response.body!.pipeThrough(new DecompressionStream("gzip")));
    expect(ClientConfig.parse(await decoded.json()).apiContractRevision).toBe(
      OPENGENI_API_CONTRACT_REVISION,
    );

    const identity = await appFor(testSettings()).request("/v1/config/client");
    expect(identity.headers.get("content-encoding")).toBeNull();
    expect(identity.headers.get("vary")?.toLowerCase().split(/,\s*/)).toContain("accept-encoding");
  });

  test("rejects a stale production mutation before route state can change", async () => {
    const settings = testSettings({ environment: "production" });
    const response = await appFor(settings).request("/v1/workspaces/ws/sessions/session/control", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    expect(response.status).toBe(409);
    expect(response.headers.get(OPENGENI_API_CONTRACT_HEADER)).toBe(OPENGENI_API_CONTRACT_REVISION);
    expect(await response.json()).toMatchObject({
      code: "API_CONTRACT_CHANGED",
      apiContractRevision: OPENGENI_API_CONTRACT_REVISION,
    });

    for (const pathname of ["/v1/auth/organization-onboarding", "/v1/auth/organization-setup"]) {
      const productAuthMutation = await appFor(settings).request(pathname, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          [OPENGENI_API_CONTRACT_HEADER]: "stale-contract",
        },
        body: "{}",
      });
      expect(productAuthMutation.status).toBe(409);
      expect(await productAuthMutation.json()).toMatchObject({
        code: "API_CONTRACT_CHANGED",
        apiContractRevision: OPENGENI_API_CONTRACT_REVISION,
      });
    }
  });

  test("leaves Codemode calls outside the production browser contract fence", async () => {
    const response = await appFor(testSettings({ environment: "production" })).request(
      "/v1/workspaces/ws/codemode/calls",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}",
      },
    );
    const body = (await response.json()) as { code?: string };
    expect(body.code).not.toBe("API_CONTRACT_CHANGED");
  });

  test("returns a models[] whose ids match configuredAllowedModels", async () => {
    const settings = testSettings();
    const config = await fetchClientConfig(settings);

    expect(config.apiContractRevision).toBe(OPENGENI_API_CONTRACT_REVISION);
    expect(config.managedAuthSessionSetMode).toBe("legacy");
    expect(config.billingMode).toBe(settings.billingMode);
    expect(config.defaultSandboxBackend).toBe(settings.sandboxBackend);
    expect(config.models.length).toBeGreaterThan(0);
    expect(config.models.map((model) => model.id)).toEqual(configuredAllowedModels(settings));
    // Built-in deployment topology stays private in the client projection.
    const defaultModel = config.models.find((model) => model.id === settings.openaiModel);
    expect(defaultModel).toMatchObject({
      provider: "opengeni",
      providerLabel: "Opengeni",
      source: "opengeni",
      api: "responses",
    });
    expect(defaultModel).not.toHaveProperty("deployment");
    expect(defaultModel).not.toHaveProperty("credentialSource");
  });

  test("fails readiness closed when database catalog mode has no singleton row", async () => {
    const getCatalog = spyOn(opengeniDb, "getDeploymentModelCatalog").mockResolvedValue(null);
    try {
      const settings = testSettings({ modelCatalogSource: "database" });
      const app = createApp({
        settings,
        db: {} as never,
        bus: new MemoryEventBus(),
        workflowClient: {} as never,
        managedAuth: null,
        readinessChecks: {
          db: async () => undefined,
          nats: async () => undefined,
          temporal: async () => undefined,
        },
      } satisfies AppDependencies);
      const response = await app.request("/readyz");
      expect(response.status).toBe(503);
      expect(await response.json()).toMatchObject({
        ok: false,
        checks: {
          db: { ok: false, error: "dependency_unavailable" },
          nats: { ok: true },
          temporal: { ok: true },
        },
      });
    } finally {
      getCatalog.mockRestore();
    }
  });

  test("projects the safe dual/broker session-set rollout discriminator", async () => {
    expect(
      (await fetchClientConfig(testSettings({ managedAuthSessionSetMode: "dual" })))
        .managedAuthSessionSetMode,
    ).toBe("dual");
    expect(
      (await fetchClientConfig(testSettings({ managedAuthSessionSetMode: "broker" })))
        .managedAuthSessionSetMode,
    ).toBe("broker");
  });

  test("projects whether Stripe checkout is available", async () => {
    expect((await fetchClientConfig(testSettings({ billingMode: "disabled" }))).billingMode).toBe(
      "disabled",
    );
    expect((await fetchClientConfig(testSettings({ billingMode: "stripe" }))).billingMode).toBe(
      "stripe",
    );
  });

  test("projects only configured managed social provider names", async () => {
    const config = await fetchClientConfig(
      testSettings({
        productAccessMode: "managed",
        managedAuthGoogleClientId: "google-login.apps.googleusercontent.com",
        managedAuthGoogleClientSecret: "google-secret",
        managedAuthGithubClientId: "github-login",
        managedAuthGithubClientSecret: "github-secret",
      }),
    );
    expect(config.auth).toMatchObject({
      mode: "managedSession",
      socialProviders: ["google", "github"],
    });
    expect(JSON.stringify(config.auth)).not.toContain("secret");
    const privateKey = generateKeyPairSync("ec", { namedCurve: "P-256" })
      .privateKey.export({ type: "pkcs8", format: "pem" })
      .toString();
    const appleSettings = testSettings({
      productAccessMode: "managed",
      managedAuthAppleClientId: "apple-services-id",
      managedAuthAppleTeamId: "apple-team-id",
      managedAuthAppleKeyId: "apple-key-id",
      managedAuthApplePrivateKey: privateKey,
    });
    const apple = (await fetchClientConfig(appleSettings)).auth;
    expect(apple).toMatchObject({ socialProviders: ["apple"] });
    expect(JSON.stringify(apple)).not.toContain("PRIVATE KEY");
    expect(JSON.stringify(apple)).not.toContain("apple-services-id");
    const partial = await fetchClientConfig({ ...appleSettings, managedAuthAppleKeyId: undefined });
    expect(partial.auth).toMatchObject({ socialProviders: [] });
    const all = await fetchClientConfig({
      ...appleSettings,
      managedAuthGoogleClientId: "google-login.apps.googleusercontent.com",
      managedAuthGoogleClientSecret: "google-secret",
      managedAuthGithubClientId: "github-login",
      managedAuthGithubClientSecret: "github-secret",
    });
    expect(all.auth).toMatchObject({ socialProviders: ["google", "github", "apple"] });
  });

  test("projects whether new managed accounts may be created", async () => {
    const open = await fetchClientConfig(testSettings({ productAccessMode: "managed" }));
    expect(open.auth).toMatchObject({ mode: "managedSession", newSignupsEnabled: true });
    const paused = await fetchClientConfig(
      testSettings({ productAccessMode: "managed", managedAuthNewSignupsEnabled: false }),
    );
    expect(paused.auth).toMatchObject({ mode: "managedSession", newSignupsEnabled: false });
  });

  test("projects the server's own email verification requirement", async () => {
    const required = await fetchClientConfig(testSettings({ productAccessMode: "managed" }));
    expect(required.auth).toMatchObject({
      mode: "managedSession",
      emailVerificationRequired: true,
    });
    const optional = await fetchClientConfig(
      testSettings({ productAccessMode: "managed", managedAuthRequireEmailVerification: false }),
    );
    expect(optional.auth).toMatchObject({
      mode: "managedSession",
      emailVerificationRequired: false,
    });
  });

  test("keeps analytics off by default and exposes only configured public identifiers", async () => {
    const disabled = await fetchClientConfig(testSettings());
    expect(disabled.analytics).toEqual({ consentRequired: true, providers: {} });

    const enabled = await fetchClientConfig(
      testSettings({
        analyticsEnabled: true,
        analyticsConsentRequired: true,
        analyticsReoClientId: "reo_client-1",
        analyticsPosthogProjectKey: "phc_test",
        analyticsPosthogHost: "https://eu.i.posthog.com",
        analyticsGa4MeasurementId: "G-ABC123",
      }),
    );
    expect(enabled.analytics).toEqual({
      consentRequired: true,
      providers: {
        reo: { clientId: "reo_client-1" },
        posthog: { projectKey: "phc_test", host: "https://eu.i.posthog.com" },
        ga4: { measurementId: "G-ABC123" },
      },
    });
  });

  test("advertises the configured documentation link and hides it when disabled", async () => {
    expect((await fetchClientConfig(testSettings())).documentationUrl).toBe(
      "https://docs.opengeni.ai",
    );
    expect(
      (await fetchClientConfig(testSettings({ documentationUrl: "https://docs.example.test/" })))
        .documentationUrl,
    ).toBe("https://docs.example.test/");
    expect(
      (await fetchClientConfig(testSettings({ documentationUrl: null }))).documentationUrl,
    ).toBeNull();
  });

  test("publishes legal document links only when the operator configures them", async () => {
    const unconfigured = await fetchClientConfig(testSettings());
    expect(unconfigured.legal).toEqual({});
    expect(unconfigured.supportEmail).toBeUndefined();

    const configured = await fetchClientConfig(
      testSettings({
        legalPrivacyPolicyUrl: "https://opengeni.ai/privacy",
        legalTermsOfServiceUrl: "https://opengeni.ai/terms",
        supportEmail: "support@opengeni.ai",
      }),
    );
    expect(configured.legal).toEqual({
      privacyPolicyUrl: "https://opengeni.ai/privacy",
      termsOfServiceUrl: "https://opengeni.ai/terms",
    });
    expect(configured.supportEmail).toBe("support@opengeni.ai");
  });

  test("does not advertise a disconnected Codex subscription, even as deployment default", async () => {
    const settings = testSettings({
      codexSubscriptionEnabled: true,
      openaiModel: "codex/gpt-6-sol",
      openaiAllowedModels: "codex/gpt-6-sol",
    });
    const config = await fetchClientConfig(settings);

    expect(config.defaultModel).toBe("codex/gpt-6-sol");
    expect(config.allowedModels).toEqual(["codex/gpt-6-sol"]);
    expect(config.models).toEqual([]);
    expect(config.legacyModelFallback).toMatchObject({
      id: "codex/gpt-6-sol",
      availability: { status: "unavailable", selectable: false, reason: "needs_reauth" },
    });
  });

  test("public bootstrap hides enabled subscriptions and missing deployment credentials", async () => {
    const config = await fetchClientConfig(
      testSettings({
        codexSubscriptionEnabled: true,
        supergrokSubscriptionEnabled: true,
        openaiApiKey: undefined,
      }),
    );
    expect(config.allowedModels).toHaveLength(1);
    expect(config.models).toEqual([]);
    expect(config.legacyModelFallback?.availability).toMatchObject({
      status: "unavailable",
      selectable: false,
      reason: "missing_credential",
    });
  });

  test("stale browser cookies preserve public bootstrap but explicit workspace requests require auth", async () => {
    const app = appFor(testSettings());
    expect(
      (await app.request("/v1/config/client", { headers: { cookie: "unrelated=expired" } })).status,
    ).toBe(200);
    expect(
      (await app.request("/v1/config/client?workspaceId=11111111-1111-4111-8111-111111111111"))
        .status,
    ).toBe(401);
    expect((await app.request("/v1/config/client?workspaceId=")).status).toBe(422);
  });

  test("unscoped browser bootstrap does not require selected-actor reconciliation", async () => {
    let authReads = 0;
    const app = createApp({
      settings: testSettings({ productAccessMode: "managed" }),
      db: {} as never,
      bus: {} as never,
      workflowClient: {} as never,
      managedAuth: {
        handler: async () => Response.json({}),
        api: {
          getSession: async () => {
            authReads += 1;
            throw new HTTPException(409, { message: "managed_auth_actor_changed" });
          },
        },
      } as never,
    });
    const headers = { cookie: "opengeni.session_set=browser-authority-not-reconciled" };
    const bootstrap = await app.request("/v1/config/client", { headers });
    expect(bootstrap.status).toBe(200);
    expect(ClientConfig.parse(await bootstrap.json()).auth.mode).toBe("managedSession");
    expect(authReads).toBe(0);
    const scoped = await app.request(
      "/v1/config/client?workspaceId=11111111-1111-4111-8111-111111111111",
      { headers },
    );
    expect(scoped.status).toBe(409);
    expect(authReads).toBe(1);
  });

  test("includes a registry model when OPENGENI_MODEL_PROVIDERS_JSON is set", async () => {
    const settings = testSettings({
      modelProvidersJson: JSON.stringify([
        {
          id: "fireworks",
          label: "Fireworks AI",
          api: "chat",
          baseUrl: "https://api.fireworks.ai/inference/v1",
          apiKey: "fw_test",
          models: [
            {
              id: "accounts/fireworks/models/glm-5p2",
              label: "GLM 5.2",
              contextWindowTokens: 1_048_576,
              reasoningEffort: true,
              hostedWebSearch: false,
            },
          ],
        },
      ]),
    });
    const config = await fetchClientConfig(settings);

    expect(config.models.map((model) => model.id)).toEqual(configuredAllowedModels(settings));
    const glm = config.models.find((model) => model.id === "accounts/fireworks/models/glm-5p2");
    expect(glm).toMatchObject({
      id: "accounts/fireworks/models/glm-5p2",
      label: "GLM 5.2",
      provider: "opengeni",
      providerLabel: "Opengeni",
      source: "opengeni",
      api: "chat",
      contextWindowTokens: 1_048_576,
      schemaVersion: 1,
      aliases: [],
      billing: { upstreamPayer: "deployment", metering: "opengeni_credits" },
    });
    expect(glm?.definitionVersion).toMatch(/^sha256:[a-f0-9]{64}$/u);
    expect(glm?.availability).toEqual({
      status: "unknown",
      selectable: true,
      reason: null,
      checkedAt: null,
    });
    expect(glm).not.toHaveProperty("deployment");
    expect(glm).not.toHaveProperty("credentialSource");
    expect(JSON.stringify(config)).not.toContain("fw_test");
  });

  test("projects managed OpenRouter as a secret-free external rail with explicit cost", async () => {
    const settings = testSettings({
      openrouterApiKey: "openrouter-client-config-secret",
      resolvedOpenRouterModelsJson: JSON.stringify(OPENGENI_OPENROUTER_MODELS),
    });
    const config = await fetchClientConfig(settings);
    expect(config.models.find((model) => model.id === DEFAULT_OPENROUTER_MODEL_ID)).toMatchObject({
      id: DEFAULT_OPENROUTER_MODEL_ID,
      provider: "openrouter",
      providerLabel: "OpenRouter",
      api: "chat",
      cost: "free",
      billing: { upstreamPayer: "deployment", metering: "external" },
      capabilities: { functionCalling: { runnable: true } },
    });
    expect(
      config.models.find((model) => model.id === DEFAULT_OPENROUTER_MODEL_ID),
    ).not.toHaveProperty("source");
    expect(JSON.stringify(config)).not.toContain("openrouter-client-config-secret");
  });

  test("tells clients whether this deployment accepts connected machines", async () => {
    const enabled = await fetchClientConfig(testSettings({ sandboxSelfhostedEnabled: true }));
    expect(enabled.connectedMachines).toBe(true);
    const disabled = await fetchClientConfig(testSettings({ sandboxSelfhostedEnabled: false }));
    expect(disabled.connectedMachines).toBe(false);
  });

  test("tells clients whether public MCP registry search is offered", async () => {
    const offered = await fetchClientConfig(testSettings());
    expect(offered.mcpRegistryDiscovery).toBe(true);
    const off = await fetchClientConfig(testSettings({ mcpRegistryDiscoveryEnabled: false }));
    expect(off.mcpRegistryDiscovery).toBe(false);
  });

  test("tells clients whether the desktop app can be downloaded", async () => {
    const lookup = await fetchClientConfig(testSettings());
    expect(lookup.desktopDownloads).toBe(true);
    const pinned = await fetchClientConfig(
      testSettings({ desktopReleaseLookupEnabled: false, desktopStableVersion: "1.2.3" }),
    );
    expect(pinned.desktopDownloads).toBe(true);
    const off = await fetchClientConfig(testSettings({ desktopReleaseLookupEnabled: false }));
    expect(off.desktopDownloads).toBe(false);
  });

  test("tells clients whether this deployment can export editable artifacts", async () => {
    const deployed = await fetchClientConfig(testSettings({ artifactMaterializerDeployed: true }));
    expect(deployed.artifactExport).toBe(true);
    const absent = await fetchClientConfig(testSettings({ artifactMaterializerDeployed: false }));
    expect(absent.artifactExport).toBe(false);
  });

  test("tells clients whether public Skill sources and remote images are offered", async () => {
    const offered = await fetchClientConfig(testSettings());
    expect(offered.publicSkillSources).toBe(true);
    expect(offered.remoteImageFetch).toBe(true);
    const off = await fetchClientConfig(
      testSettings({ publicSkillSourcesEnabled: false, remoteImageFetchEnabled: false }),
    );
    expect(off.publicSkillSources).toBe(false);
    expect(off.remoteImageFetch).toBe(false);
  });
});

describe("managed session-set route ownership", () => {
  function boundaryApp(
    providerHandler: (request: Request) => Response | Promise<Response>,
    options: {
      mode?: "dual" | "broker";
      db?: AppDependencies["db"];
      adapter?: AppDependencies["managedAuthSessionAdapter"];
    } = {},
  ) {
    return createApp({
      settings: testSettings({
        environment: "production",
        productAccessMode: "managed",
        managedAuthSessionSetMode: options.mode ?? "dual",
        publicBaseUrl: "https://opengeni.test",
        betterAuthSecret: "managed-session-set-boundary-secret-32-bytes",
      }),
      db: options.db ?? ({} as never),
      bus: {} as never,
      workflowClient: {} as never,
      managedAuth: {
        handler: providerHandler,
        api: {},
      } as never,
      managedAuthSessionAdapter: options.adapter ?? ({} as never),
    });
  }

  test("lets the nested session-set contract own a production mismatch envelope", async () => {
    const response = await boundaryApp(() => new Response("provider should not run")).request(
      "/v1/auth/session-set/bootstrap",
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-opengeni-api-contract": "stale-contract",
          cookie: `opengeni.session_set=${"a".repeat(43)}`,
        },
        body: JSON.stringify({
          operationId: "11111111-1111-4111-8111-111111111111",
          expectedGeneration: "1",
        }),
      },
    );
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({
      error: { details: { managedAuthCode: "api_contract_changed" } },
    });
  });

  test("blocks provider session capabilities and strips provider tokens from allowed auth", async () => {
    let providerCalls = 0;
    const app = boundaryApp(() => {
      providerCalls += 1;
      return Response.json(
        {
          token: "provider-token-must-not-cross",
          session: { id: "provider-session" },
          user: { id: "user-1", email: "user@example.test" },
        },
        { headers: { "set-cookie": "better-auth.session_token=signed; Path=/; HttpOnly" } },
      );
    });
    const blocked = await app.request("/v1/auth/list-sessions");
    expect(blocked.status).toBe(409);
    expect(providerCalls).toBe(0);
    expect(await blocked.json()).toMatchObject({
      error: { details: { managedAuthCode: "provider_route_blocked" } },
    });

    const signIn = await app.request("/v1/auth/sign-in/email", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: "user@example.test", password: "password1234" }),
    });
    expect(signIn.status).toBe(200);
    expect(providerCalls).toBe(1);
    expect(await signIn.json()).toEqual({ user: { id: "user-1", email: "user@example.test" } });
    expect(signIn.headers.get("set-cookie")).toContain("better-auth.session_token=");
    expect(signIn.headers.get("cache-control")).toBe("no-store");
    expect(signIn.headers.get("pragma")).toBe("no-cache");
  });

  test("clears provider cookies in broker mode for JSON and non-JSON auth responses", async () => {
    const clearCookie =
      "better-auth.session_token=; Path=/; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT; HttpOnly";
    let responseKind: "json" | "redirect" = "json";
    const app = boundaryApp(
      (request) => {
        expect(request.headers.get("cookie")).toBeNull();
        return responseKind === "json"
          ? Response.json(
              { token: "unselected-token", user: { id: "user-1" } },
              { headers: { "set-cookie": "better-auth.session_token=unselected; Path=/" } },
            )
          : new Response(null, {
              status: 302,
              headers: {
                location: "https://opengeni.test/",
                "set-cookie": "better-auth.session_token=unselected; Path=/",
              },
            });
      },
      {
        mode: "broker",
        adapter: {
          createLegacySelectedSessionCookies: async (selected, currentCookies) => {
            expect(selected).toBeNull();
            expect(currentCookies).toContain("better-auth.session_token=old-selected");
            return [clearCookie];
          },
        } as never,
      },
    );
    const request = () =>
      app.request("/v1/auth/sign-in/email", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          cookie: "better-auth.session_token=old-selected",
        },
        body: JSON.stringify({ email: "user@example.test", password: "password1234" }),
      });

    const json = await request();
    expect(await json.json()).toEqual({ user: { id: "user-1" } });
    expect(json.headers.getSetCookie()).toEqual([clearCookie]);
    expect(json.headers.get("cache-control")).toBe("no-store");
    expect(json.headers.get("pragma")).toBe("no-cache");

    responseKind = "redirect";
    const redirect = await request();
    expect(redirect.status).toBe(302);
    expect(redirect.headers.getSetCookie()).toEqual([clearCookie]);
    expect(redirect.headers.get("cache-control")).toBe("no-store");
    expect(redirect.headers.get("pragma")).toBe("no-cache");
  });

  test("keeps an active dual set's exact selected mirror across wildcard sign-in", async () => {
    const slotId = "7438e162-ded0-45fe-94f1-f4548ca532f8";
    const selected = {
      slotId,
      authSessionId: "selected-session",
      authUserId: "selected-user",
      token: "selected-token",
      email: "selected@example.test",
      name: "Selected user",
      emailVerified: true,
    };
    const exactMirror = "better-auth.session_token=selected-mirror; Path=/; HttpOnly";
    const app = boundaryApp(
      () =>
        Response.json(
          { token: "unadopted-token", user: { id: "unadopted-user" } },
          { headers: { "set-cookie": "better-auth.session_token=unadopted; Path=/" } },
        ),
      {
        db: {
          execute: async () => [
            {
              result: {
                projection: {
                  mode: "dual",
                  generation: "3",
                  actorEpoch: "2",
                  selectedSlotId: slotId,
                  state: "ready",
                  slots: [
                    {
                      id: slotId,
                      displayName: selected.name,
                      verifiedClaim: { kind: "email", value: selected.email },
                      state: "active",
                    },
                  ],
                },
                selected,
                internalSlots: [selected],
              },
            },
          ],
        } as never,
        adapter: {
          createLegacySelectedSessionCookies: async (candidate) => {
            expect(candidate).toEqual(selected);
            return [exactMirror];
          },
        } as never,
      },
    );
    const response = await app.request("/v1/auth/sign-in/email", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        cookie: `opengeni.session_set=${"a".repeat(43)}; better-auth.session_token=selected-mirror`,
      },
      body: JSON.stringify({ email: "other@example.test", password: "password1234" }),
    });

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ user: { id: "unadopted-user" } });
    expect(response.headers.getSetCookie()).toEqual([exactMirror]);
    expect(response.headers.get("cache-control")).toBe("no-store");
  });

  test("clears an unselected provider cookie for a database-absent dual authority", async () => {
    const providerCookie = "better-auth.session_token=unadopted; Path=/";
    const clearCookie =
      "better-auth.session_token=; Path=/; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT; HttpOnly";
    const app = boundaryApp(
      () =>
        Response.json(
          { token: "unadopted-token", user: { id: "unadopted-user" } },
          { headers: { "set-cookie": providerCookie } },
        ),
      {
        db: { execute: async () => [] } as never,
        adapter: {
          createLegacySelectedSessionCookies: async (selected) => {
            expect(selected).toBeNull();
            return [clearCookie];
          },
        } as never,
      },
    );
    const response = await app.request("/v1/auth/sign-in/email", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        cookie: `opengeni.session_set=${"a".repeat(43)}`,
      },
      body: JSON.stringify({ email: "other@example.test", password: "password1234" }),
    });

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ user: { id: "unadopted-user" } });
    expect(response.headers.getSetCookie()).toEqual([clearCookie]);
  });
});

function legacyRoute(...segments: string[]): string {
  return ["", "v1", ...segments].join("/");
}

function capabilityItem(
  patch: Partial<CapabilityCatalogItem> & Pick<CapabilityCatalogItem, "id" | "kind" | "name">,
): CapabilityCatalogItem {
  return {
    source: "manual",
    description: null,
    category: "custom",
    tags: [],
    homepageUrl: null,
    endpointUrl: null,
    installUrl: null,
    authModel: null,
    tools: [],
    runtime: { available: false, notes: null },
    enabled: false,
    enabledReason: null,
    metadata: {},
    ...patch,
  };
}
