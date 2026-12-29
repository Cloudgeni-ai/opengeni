import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import postgres from "postgres";
import type { Permission } from "@opengeni/contracts";
import {
  appendSessionEvents,
  createDb,
  createOrganizationApiKey,
  createSession,
  createWorkspace,
  type DbClient,
} from "@opengeni/db";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { MemoryEventBus } from "@opengeni/testing/fakes";
import { testSettings } from "@opengeni/testing/settings";
import { createApp } from "../../../apps/api/src/app";
import {
  artifactViewerCapability,
  createSessionProxyHandler,
  OpenGeniClient,
  type ClientConfig,
} from "../src/index";
import { getSessionProxyWorkspaceGrant } from "../src/session-proxy";
import { createTextChoiceFetch } from "../src/browser";
import { textChoiceFeatures } from "../src/text-choice-features";
import { parseSseStream } from "../src/sse";

// Explicit native opt-in runs the same full-migration/FORCE-RLS fixture as CI.
// REQUIRE_REAL_DB must fail, not silently pass, when no real fixture is available.
const requireRealDatabase =
  process.env.REQUIRE_REAL_DB === "1" || process.env.OPENGENI_REQUIRE_REAL_DB === "1";
const postgresTests =
  requireRealDatabase || process.env.CI || process.env.OPENGENI_TEST_PG_URL || Bun.which("docker")
    ? describe
    : describe.skip;
const SOURCE = "proxy-postgres:host";

/** The artifact-viewer capability a proxy with `artifacts` enabled reports. */
function viewerCapability(config: ClientConfig) {
  if (!config.artifacts) throw new Error("artifacts capability missing");
  return config.artifacts;
}
const PRODUCT = "https://product.example.test/api/opengeni";
const API = "http://127.0.0.1:8000";
const VIEWER_PERMISSIONS: Permission[] = [
  "workspace:read",
  "sessions:read",
  "artifacts:read",
  "artifacts:publish",
];

describe("session proxy real PostgreSQL", () => {
  let shared: SharedTestDatabase;
  let db: DbClient;

  postgresTests("external-user effective authority", () => {
    beforeAll(async () => {
      const acquired = await acquireSharedTestDatabase("sdk-session-proxy");
      if (!acquired) throw new Error("Session proxy regression requires real PostgreSQL");
      shared = acquired;
      db = createDb(shared.appUrl, { max: 4, rlsStrategy: "force" });
    }, 180_000);

    afterAll(async () => {
      await db?.close();
      await shared?.release();
    });

    async function fixture() {
      const [account] = await shared.admin`
        insert into managed_accounts (name) values ('Session proxy PostgreSQL') returning id`;
      const accountId = String(account!.id);
      const workspace = await createWorkspace(db.db, { accountId, name: "Host customer" });
      const token = crypto.randomUUID();
      const key = await createOrganizationApiKey(db.db, {
        accountId,
        name: "Host service",
        prefix: "test",
        keyHash: createHash("sha256").update(token).digest("hex"),
        permissions: [...VIEWER_PERMISSIONS, "members:manage", "account:admin"],
      });
      const app = createApp({
        settings: testSettings({
          productAccessMode: "managed",
          databaseUrl: shared.appUrl,
          sandboxBackend: "none",
          observabilityMetricsEnabled: false,
        }),
        db: db.db,
        bus: new MemoryEventBus(),
        workflowClient: {} as never,
        managedAuth: null,
        objectStorage: null,
      });
      const requests: Request[] = [];
      const service = new OpenGeniClient({
        baseUrl: API,
        apiKey: token,
        fetch: async (input, init) => {
          const request = new Request(input, init);
          requests.push(request);
          return app.request(request);
        },
      });
      const user = crypto.randomUUID();
      const identity = await service.addExternalWorkspaceMember(workspace.id, {
        identity: { externalId: user, source: SOURCE },
        permissions: VIEWER_PERMISSIONS,
        operationId: crypto.randomUUID(),
      });
      const actor = service.asUser(user, { source: SOURCE });
      const handler = createSessionProxyHandler(service, {
        resolve: () => ({ workspaceId: workspace.id, user, source: SOURCE }),
      });
      const browser = new OpenGeniClient({
        baseUrl: PRODUCT,
        fetch: (input, init) => handler(new Request(input, init)),
      });
      return { accountId, workspace, key, requests, service, identity, actor, browser };
    }

    test("empty external access inventory still yields real proxy config and viewer capability", async () => {
      const f = await fixture();
      const appProbe = postgres(shared.appUrl, { max: 1 });
      try {
        const [posture] = await appProbe`
          select current_user, rolsuper, rolbypassrls
          from pg_roles where rolname = current_user`;
        expect(posture).toMatchObject({
          current_user: "opengeni_app",
          rolsuper: false,
          rolbypassrls: false,
        });
      } finally {
        await appProbe.end();
      }
      const [rls] = await shared.admin`
        select relrowsecurity, relforcerowsecurity
        from pg_class where oid = 'sessions'::regclass`;
      expect(rls).toMatchObject({ relrowsecurity: true, relforcerowsecurity: true });

      const context = await f.actor.getAccessContext();
      expect(context.subjectId).toBe(f.identity.subjectId);
      expect(context.workspaceGrants).toEqual([]);
      const grant = await getSessionProxyWorkspaceGrant(f.actor, f.workspace.id);
      expect(grant).toMatchObject({
        workspaceId: f.workspace.id,
        accountId: f.accountId,
        subjectId: f.identity.subjectId,
      });
      expect([...grant.permissions].sort()).toEqual([...VIEWER_PERMISSIONS].sort());
      expect(grant.permissions).not.toContain("account:admin");
      expect(grant.permissions).not.toContain("members:manage");

      const capability = await artifactViewerCapability({
        client: f.actor,
        workspaceId: f.workspace.id,
        source: SOURCE,
      });
      const config = await f.browser.getClientConfig();
      expect(config.artifacts).toEqual(capability);
      expect(capability.cachePartition).toMatchObject({
        accountId: f.accountId,
        principalId: f.identity.subjectId,
      });
      expect(capability.cachePartition.authorizationEpoch).toMatch(/^sha256:[a-f0-9]{64}$/u);
      expect(capability.editableLiveUrl).toStartWith("ws://127.0.0.1:8000/");
      const grantRequests = f.requests.filter((request) =>
        new URL(request.url).pathname.endsWith("/access/grant"),
      );
      expect(grantRequests).toHaveLength(3);
      for (const request of grantRequests) {
        expect(
          JSON.parse(decodeURIComponent(request.headers.get("x-opengeni-external-actor")!)),
        ).toMatchObject({
          mode: "external",
          identity: { externalId: f.identity.externalId, source: SOURCE },
        });
      }
    }, 180_000);

    test("the same proxy refreshes permission epochs and refuses a revoked workspace grant", async () => {
      const f = await fixture();
      const initial = viewerCapability(await f.browser.getClientConfig());
      expect((await f.browser.getClientConfig()).artifacts).toEqual(initial);
      const reducedPermissions = VIEWER_PERMISSIONS.filter(
        (permission) => permission !== "artifacts:publish",
      );
      const update = await f.service.updateExternalWorkspaceMember(
        f.accountId,
        f.workspace.id,
        f.identity.organizationMembershipId,
        { permissions: reducedPermissions, operationId: crypto.randomUUID() },
      );
      expect(update).toMatchObject({ narrowed: true, replay: false });
      const refreshed = viewerCapability(await f.browser.getClientConfig());
      expect(refreshed.cachePartition.principalId).toBe(initial.cachePartition.principalId);
      expect(refreshed.cachePartition.authorizationEpoch).not.toBe(
        initial.cachePartition.authorizationEpoch,
      );
      expect(refreshed).toEqual(
        await artifactViewerCapability({
          client: f.actor,
          workspaceId: f.workspace.id,
          source: SOURCE,
        }),
      );
      expect(
        (await getSessionProxyWorkspaceGrant(f.actor, f.workspace.id)).permissions,
      ).not.toContain("artifacts:publish");
      // Membership removal is the native teardown, not an asUser reprovision.
      await f.service.removeWorkspaceMember(f.workspace.id, f.identity.subjectId);
      await expect(f.browser.getClientConfig()).rejects.toMatchObject({ status: 403 });
      await expect(
        artifactViewerCapability({
          client: f.actor,
          workspaceId: f.workspace.id,
          source: SOURCE,
        }),
      ).rejects.toMatchObject({ status: 403 });
      await expect(getSessionProxyWorkspaceGrant(f.actor, f.workspace.id)).rejects.toMatchObject({
        status: 403,
      });
      // Organization admission remains active: inventory is not authorization.
      expect((await f.actor.getAccessContext()).workspaceGrants).toEqual([]);
    }, 180_000);

    test("live organization-key ceiling changes and revocation invalidate a warmed proxy", async () => {
      const f = await fixture();
      const initial = viewerCapability(await f.browser.getClientConfig());
      // Key administration is fixture-only SQL; every asserted read still
      // authenticates the real hashed key and resolves the external membership.
      await shared.admin`
        update api_keys set permissions = ${JSON.stringify([
          "workspace:read",
          "sessions:read",
          "artifacts:read",
        ])}::jsonb where id = ${f.key.id}`;
      const reducedGrant = await getSessionProxyWorkspaceGrant(f.actor, f.workspace.id);
      expect(reducedGrant.permissions).not.toContain("artifacts:publish");
      const reduced = viewerCapability(await f.browser.getClientConfig());
      expect(reduced.cachePartition.authorizationEpoch).not.toBe(
        initial.cachePartition.authorizationEpoch,
      );
      await shared.admin`update api_keys set revoked_at = now() where id = ${f.key.id}`;
      await expect(f.browser.getClientConfig()).rejects.toMatchObject({ status: 401 });
      await expect(
        artifactViewerCapability({
          client: f.actor,
          workspaceId: f.workspace.id,
          source: SOURCE,
        }),
      ).rejects.toMatchObject({ status: 401 });
    }, 180_000);

    test("an external user's inbox reaches them through the relay, pinned to its workspace", async () => {
      const f = await fixture();
      const other = await createWorkspace(db.db, {
        accountId: f.accountId,
        name: "Other customer",
      });
      await f.service.addExternalWorkspaceMember(other.id, {
        identity: { externalId: f.identity.externalId, source: SOURCE },
        permissions: VIEWER_PERMISSIONS,
        operationId: crypto.randomUUID(),
      });
      /** A chat the user started whose agent sent them a notification. */
      const notified = async (workspaceId: string, title: string) => {
        const session = await createSession(db.db, {
          accountId: f.accountId,
          workspaceId,
          initialMessage: title,
          resources: [],
          metadata: {},
          model: "scripted-model",
          reasoningEffort: "medium" as const,
          latencyMode: "standard" as const,
          sandboxBackend: "none",
          createdBy: { kind: "subject", subjectId: f.identity.subjectId, label: "Product user" },
          createdByContext: {},
        });
        await appendSessionEvents(db.db, workspaceId, session.id, [
          {
            type: "session.notification.posted",
            payload: { key: "report", title, body: "", urgency: "normal" },
          },
        ]);
        return session.id;
      };
      const here = await notified(f.workspace.id, "Report ready");
      const elsewhere = await notified(other.id, "Other report ready");

      // As the user, the inbox holds both workspaces' items.
      const own = await f.actor.listInbox();
      expect(own.items.map((item) => item.sessionId).sort()).toEqual([here, elsewhere].sort());
      // The organization key's own authority has no inbox.
      await expect(f.service.listInbox()).rejects.toMatchObject({ status: 403 });

      // Through the relay, only the resolved workspace's items.
      const relayed = await f.browser.listInbox();
      expect(relayed.items).toHaveLength(1);
      expect(relayed.items[0]).toMatchObject({
        sessionId: here,
        kind: "notification",
        title: "Report ready",
        unread: true,
      });
      expect(relayed.unreadCount).toBe(1);
      const otherItem = own.items.find((item) => item.sessionId === elsewhere)!;
      await expect(f.browser.updateInboxItem(otherItem.id, { seen: true })).rejects.toMatchObject({
        status: 404,
      });
      await f.browser.updateInboxItem(relayed.items[0]!.id, { seen: true });
      expect((await f.browser.listInbox()).items[0]).toMatchObject({ unread: false });
      expect(
        (await f.actor.listInbox()).items.find((item) => item.id === otherItem.id),
      ).toMatchObject({ unread: true });
      expect(await f.browser.getInboxSettings()).toMatchObject({ tidyPolicy: "own_sessions" });
      // Every relayed list and item update named the resolved workspace.
      const scoped = f.requests
        .map((request) => new URL(request.url))
        .filter(
          (url) => url.pathname.startsWith("/v1/inbox") && url.searchParams.has("workspaceId"),
        );
      expect(scoped).toHaveLength(4);
      expect(new Set(scoped.map((url) => url.searchParams.get("workspaceId")))).toEqual(
        new Set([f.workspace.id]),
      );
    }, 180_000);

    test("a relayed browser never sees what a turn cost; the product server does", async () => {
      const f = await fixture();
      const session = await createSession(db.db, {
        accountId: f.accountId,
        workspaceId: f.workspace.id,
        initialMessage: "What did this cost?",
        resources: [],
        metadata: {},
        model: "scripted-model",
        reasoningEffort: "medium" as const,
        latencyMode: "standard" as const,
        sandboxBackend: "none",
        createdBy: { kind: "subject", subjectId: f.identity.subjectId, label: "Product user" },
        createdByContext: {},
      });
      const turnId = crypto.randomUUID();
      await shared.admin`
        insert into session_turns (
          id, account_id, workspace_id, session_id, trigger_event_id,
          temporal_workflow_id, status, position, prompt, model,
          reasoning_effort, sandbox_backend, resources, tools, metadata, started_at, finished_at
        ) values (
          ${turnId}, ${f.accountId}, ${f.workspace.id}, ${session.id}, ${crypto.randomUUID()},
          ${`session-${session.id}`}, 'completed', 1, 'What did this cost?', 'scripted-model',
          'medium', 'none', '[]'::jsonb, '[]'::jsonb, '{}'::jsonb, now(), now()
        )`;
      await appendSessionEvents(db.db, f.workspace.id, session.id, [
        { type: "turn.completed", turnId, payload: { maintenance: "none" } },
      ]);
      const usageOf = (events: Array<{ type: string; payload: unknown }>) =>
        (
          events.find((event) => event.type === "turn.completed")?.payload as
            | { usage?: { creditsMicros: number | null } }
            | undefined
        )?.usage;
      const turnUsage = (turns: Array<{ id: string; usage?: unknown }>) =>
        turns.find((turn) => turn.id === turnId)?.usage;

      // The product server, as itself or as the user, reads the full projection.
      for (const server of [f.service, f.actor]) {
        expect(usageOf(await server.listEvents(f.workspace.id, session.id))).toMatchObject({
          creditsMicros: 0,
        });
        expect(turnUsage(await server.listTurns(f.workspace.id, session.id))).toMatchObject({
          creditsMicros: 0,
        });
      }
      // The browser's reads go through the proxy as the user.
      expect(usageOf(await f.browser.listEvents(f.workspace.id, session.id))).toBeUndefined();
      expect(turnUsage(await f.browser.listTurns(f.workspace.id, session.id)) ?? null).toBeNull();
      const relayed = await f.browser
        .withSessionResponse("chat")
        .listTurns(f.workspace.id, session.id);
      expect(turnUsage(relayed) ?? null).toBeNull();
    }, 180_000);

    test("text choices project the same durable conversation over HTTP and SSE", async () => {
      const f = await fixture();
      const workspaceId = f.workspace.id;
      const session = await createSession(db.db, {
        accountId: f.accountId,
        workspaceId,
        initialMessage: "Hello",
        resources: [],
        metadata: { private: "example-internal" },
        model: "scripted-model",
        reasoningEffort: "medium",
        latencyMode: "standard",
        sandboxBackend: "none",
        createdBy: { kind: "subject", subjectId: f.identity.subjectId },
        createdByContext: {},
      });
      await appendSessionEvents(db.db, workspaceId, session.id, [
        { type: "agent.message.delta", payload: { text: "Hi " } },
        { type: "agent.message.delta", payload: { text: "there" } },
        { type: "agent.reasoning.delta", payload: { text: "example-internal" } },
        { type: "agent.message.completed", payload: { text: "Hi there", model: "scripted-model" } },
      ]);
      const handler = createSessionProxyHandler(f.service, {
        resolve: () => ({ workspaceId, user: f.identity.externalId, source: SOURCE }),
        textChoices: {
          existingSessionsOnly: true,
          features: textChoiceFeatures("sharing"),
          catalog: () => ({
            choices: [
              { id: "quick", label: "Quick", available: true },
              { id: "express", label: "Express", available: true },
            ],
            defaultChoiceId: "quick",
          }),
          // Public speed is a host choice, not the native route's latency.
          identify: ({ policy, sessionId }) =>
            policy.model === "scripted-model" && sessionId === session.id ? "express" : null,
          resolve: () => null,
        },
      });
      const browser = new OpenGeniClient({
        baseUrl: PRODUCT,
        fetch: createTextChoiceFetch({
          baseUrl: PRODUCT,
          speedChoices: [{ levelId: "quick", choiceId: "express", speed: "ultrafast" }],
          fetch: async (input, init) => {
            const response = await handler(new Request(input, init));
            if (!response.headers.get("content-type")?.includes("event-stream")) {
              expect(await response.clone().text()).not.toMatch(
                /scripted-model|example-internal|ultrafast|"(?:model|reasoningEffort|latencyMode|accountId|usage)":/,
              );
            }
            return response;
          },
        }),
      });
      const native = await f.actor.getSession(workspaceId, session.id);
      expect(native.tenancy?.ownedByCurrentUser).toBe(true);
      expect(await browser.getSession(workspaceId, session.id)).toMatchObject({
        tenancy: native.tenancy,
        model: "quick",
        latencyMode: "ultrafast",
        reasoningEffort: "low",
      });
      expect(native).toMatchObject({
        model: "scripted-model",
        latencyMode: "standard",
        reasoningEffort: "medium",
      });
      await expect(
        browser.createSession(workspaceId, { initialMessage: "Not here" }),
      ).rejects.toMatchObject({ status: 404 });
      const page = await browser.listEventPage(workspaceId, session.id, {
        after: 0,
        compact: true,
      });
      expect(page.events.find((e) => e.type === "agent.message.delta")?.payload).toMatchObject({
        text: "Hi there",
      });
      expect(page.events.at(-1)?.payload).toEqual({ text: "Hi there" });
      const abort = new AbortController();
      const frames = [];
      try {
        const stream = await browser.openEventStream(workspaceId, session.id, {
          signal: abort.signal,
        });
        for await (const frame of parseSseStream(stream)) {
          frames.push(JSON.parse(frame.data));
          if (Number(frame.id) === page.coveredSequence?.last) break;
        }
      } finally {
        abort.abort();
      }
      expect(frames).toEqual(page.events);
      const bindingPath = `/v1/workspaces/${workspaceId}/sessions/${session.id}/tool-event-bindings`;
      const reviewPath = `/v1/workspaces/${workspaceId}/sessions/${session.id}/tool-reviews/missing`;
      await expect(
        f.actor.requestJson("GET", reviewPath, undefined, { expectedTurnId: "invalid" }),
      ).rejects.toMatchObject({ status: 400 });
      // Only server-side presentation reads interpret this precondition.
      await expect(
        f.actor.withSessionResponse("chat").requestJson("GET", reviewPath, undefined, {
          expectedTurnId: "invalid",
        }),
      ).rejects.toMatchObject({ status: 404 });
      await expect(
        f.actor.requestJson("GET", reviewPath, undefined, { expectedTurnId: crypto.randomUUID() }),
      ).rejects.toMatchObject({ status: 404 });
      const lookup = {
        eventIds: [page.events[0]!.id],
        connections: [{ serverId: "records", connectionId: crypto.randomUUID() }],
      };
      // Only the authenticated product server acting as this member can
      // request a match. Existing chat relays cannot expose this path.
      expect(await f.actor.requestJson("POST", bindingPath, lookup)).toEqual([]);
      await expect(
        f.actor.withSessionResponse("chat").requestJson("POST", bindingPath, lookup),
      ).rejects.toMatchObject({ status: 404 });
      await expect(f.browser.requestJson("POST", bindingPath, lookup)).rejects.toMatchObject({
        status: 404,
      });
      await f.service.removeWorkspaceMember(workspaceId, f.identity.subjectId);
      await expect(browser.getSession(workspaceId, session.id)).rejects.toMatchObject({
        status: 403,
      });
      await expect(f.actor.requestJson("POST", bindingPath, lookup)).rejects.toMatchObject({
        status: 403,
      });
      await expect(browser.listEvents(workspaceId, session.id)).rejects.toMatchObject({
        status: 403,
      });
    }, 30_000);
  });
});
