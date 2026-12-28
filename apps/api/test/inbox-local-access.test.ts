import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { createHash } from "node:crypto";
import { signDelegatedAccessToken, type Permission } from "@opengeni/contracts";
import type { ApiRouteDeps, SessionWorkflowClient } from "@opengeni/core";
import {
  appendSessionEvents,
  bootstrapWorkspace,
  createApiKey,
  createDb,
  createSession,
  type DbClient,
} from "@opengeni/db";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { MemoryEventBus } from "@opengeni/testing/fakes";
import { testSettings } from "@opengeni/testing/settings";
import { Hono } from "hono";
import type postgres from "postgres";
import { createApp } from "../src/app";
import { registerInboxRoutes } from "../src/routes/inbox";

const SECRET = "inbox-local-access-test-secret";
const requireRealDatabase = process.env.OPENGENI_REQUIRE_REAL_DB === "1";

setDefaultTimeout(60_000);

let shared: SharedTestDatabase | null = null;
let client: DbClient | null = null;
let local: { accountId: string; workspaceId: string } | null = null;

function inboxApp(productAccessMode: "local" | "configured"): Hono {
  const app = new Hono();
  registerInboxRoutes(app, {
    db: client!.db,
    settings: testSettings({ productAccessMode, delegationSecret: SECRET }),
    managedAuth: null,
  } as ApiRouteDeps);
  return app;
}

async function delegated(input: {
  accountId: string;
  workspaceId: string;
  subjectId: string;
  principalKind: "human_session" | "service";
}): Promise<Record<string, string>> {
  const permissions: Permission[] = ["sessions:read", "sessions:control"];
  return {
    authorization: `Bearer ${await signDelegatedAccessToken(SECRET, {
      ...input,
      permissions,
      exp: Math.floor(Date.now() / 1000) + 3_600,
    })}`,
  };
}

beforeAll(async () => {
  shared = await acquireSharedTestDatabase("api-inbox-local-access");
  if (!shared) {
    if (requireRealDatabase) throw new Error("inbox local access tests require PostgreSQL");
    return;
  }
  client = createDb(shared.appUrl);
  // What the local access bootstrap creates on first request.
  const access = await bootstrapWorkspace(client.db, {
    accountExternalSource: "opengeni:local",
    accountExternalId: "default",
    accountName: "Local",
    workspaceExternalSource: "opengeni:local",
    workspaceExternalId: "default",
    workspaceName: "Local",
    subjectId: "dev",
    subjectLabel: "Local dev",
  });
  local = { accountId: access.defaultAccountId!, workspaceId: access.defaultWorkspaceId! };
}, 180_000);

afterAll(async () => {
  await client?.close().catch(() => undefined);
  await shared?.release();
}, 60_000);

describe("inbox access on a local install", () => {
  test("the local install's human reads its inbox, with its sessions' questions", async () => {
    if (!client || !local) return;
    const session = await createSession(client.db, {
      ...local,
      initialMessage: "Ask me something",
      resources: [],
      metadata: {},
      model: "scripted-model",
      reasoningEffort: "medium" as const,
      latencyMode: "standard" as const,
      sandboxBackend: "none",
      createdBy: { kind: "subject", subjectId: "dev", label: "Local dev" },
      createdByContext: { label: "Local dev" },
    });
    await appendSessionEvents(client.db, local.workspaceId, session.id, [
      {
        type: "session.humanInput.requested",
        payload: {
          request: { id: crypto.randomUUID(), questions: [{ prompt: "Which color?" }] },
        },
      },
    ]);

    const response = await inboxApp("local").request("http://x/v1/inbox");
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      items: Array<{ sessionId: string; kind: string; title: string }>;
      needsYouCount: number;
    };
    expect(body.items.filter((item) => item.sessionId === session.id)).toMatchObject([
      { kind: "question", title: "Which color?" },
    ]);
    expect(body.needsYouCount).toBeGreaterThanOrEqual(1);

    const settings = await inboxApp("local").request("http://x/v1/inbox/settings");
    expect(settings.status).toBe(200);
  });

  test("the local human mutes one session's replies through the session seam", async () => {
    if (!client || !local) return;
    const session = await createSession(client.db, {
      ...local,
      initialMessage: "Mute me",
      resources: [],
      metadata: {},
      model: "scripted-model",
      reasoningEffort: "medium" as const,
      latencyMode: "standard" as const,
      sandboxBackend: "none",
      createdBy: { kind: "subject", subjectId: "dev", label: "Local dev" },
      createdByContext: { label: "Local dev" },
    });
    const app = inboxApp("local");
    const url = `http://example.test/v1/workspaces/${local.workspaceId}/sessions/${session.id}/inbox-mute`;
    const muted = await app.request(url, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ repliesMuted: true }),
    });
    expect(muted.status).toBe(200);
    expect(await muted.json()).toEqual({ repliesMuted: true, scope: "session" });
    const read = await app.request(url);
    expect(read.status).toBe(200);
    expect(await read.json()).toEqual({ repliesMuted: true, scope: "session" });

    const missing = await app.request(
      `http://example.test/v1/workspaces/${local.workspaceId}/sessions/${crypto.randomUUID()}/inbox-mute`,
    );
    expect(missing.status).toBe(404);
  });

  test("a delegated bearer naming `dev` is not the local human", async () => {
    if (!client || !local) return;
    const app = inboxApp("local");
    for (const principalKind of ["human_session", "service"] as const) {
      const response = await app.request("http://x/v1/inbox", {
        headers: await delegated({ ...local, subjectId: "dev", principalKind }),
      });
      expect(response.status).toBe(403);
    }
  });

  test("session mute passes the full API visibility gate and remains personal", async () => {
    if (!client || !local) return;
    const session = await createSession(client.db, {
      ...local,
      initialMessage: "A session with personal reply preferences",
      resources: [],
      metadata: {},
      model: "scripted-model",
      reasoningEffort: "medium",
      latencyMode: "standard",
      sandboxBackend: "none",
      createdBy: { kind: "subject", subjectId: "dev", label: "Local dev" },
      createdByContext: { label: "Local dev" },
    });
    let allowSession = true;
    const operations: string[] = [];
    const app = createApp({
      db: client.db,
      settings: testSettings({ productAccessMode: "local", delegationSecret: SECRET }),
      bus: new MemoryEventBus(),
      workflowClient: {} as SessionWorkflowClient,
      sessionAuthorization: {
        authorizeSession: async ({ operation }) => {
          operations.push(operation);
          return allowSession ? { allowed: true } : { allowed: false, reason: "not_found" };
        },
        resolveListScope: async () => ({ kind: "all" }),
      },
    });
    const path = `/v1/workspaces/${local.workspaceId}/sessions/${session.id}/inbox-mute`;
    const write = (repliesMuted: boolean, headers: Record<string, string> = {}) =>
      app.request(path, {
        method: "PUT",
        headers: { "content-type": "application/json", ...headers },
        body: JSON.stringify({ repliesMuted }),
      });
    const initial = await app.request(path);
    expect(initial.status).toBe(200);
    expect(await initial.json()).toEqual({ repliesMuted: false, scope: "session" });
    const muted = await write(true);
    expect(muted.status).toBe(200);
    expect(await muted.json()).toEqual({ repliesMuted: true, scope: "session" });
    expect(await (await app.request(path)).json()).toEqual({
      repliesMuted: true,
      scope: "session",
    });
    expect(operations).toEqual(["session.read", "session.attention.write", "session.read"]);

    const delegatedUser = `user:${crypto.randomUUID()}`;
    await bootstrapWorkspace(client.db, {
      accountExternalSource: "opengeni:local",
      accountExternalId: "default",
      accountName: "Local",
      workspaceExternalSource: "opengeni:local",
      workspaceExternalId: "default",
      workspaceName: "Local",
      subjectId: delegatedUser,
    });
    for (const subjectId of ["dev", delegatedUser]) {
      for (const principalKind of ["human_session", "service"] as const) {
        const headers = await delegated({ ...local, subjectId, principalKind });
        expect((await app.request(path, { headers })).status).toBe(403);
        expect((await write(false, headers)).status).toBe(403);
        expect((await app.request("/v1/inbox", { headers })).status).toBe(403);
      }
    }
    allowSession = false;
    expect((await app.request(path)).status).toBe(404);
    expect((await write(false)).status).toBe(404);
    allowSession = true;
    // Refused callers and revoked visibility cannot change the person's preference.
    expect(await (await app.request(path)).json()).toEqual({
      repliesMuted: true,
      scope: "session",
    });
    expect((await write(false)).status).toBe(200);
    expect(await (await app.request(path)).json()).toEqual({
      repliesMuted: false,
      scope: "session",
    });
    expect((await app.request(path.replace(session.id, crypto.randomUUID()))).status).toBe(404);
  });

  test("API keys and configured `dev` subjects have no inbox", async () => {
    if (!client) return;
    const configured = await bootstrapWorkspace(client.db, {
      accountExternalSource: "opengeni:configured",
      accountExternalId: `inbox-${crypto.randomUUID()}`,
      accountName: "Configured",
      workspaceExternalSource: "opengeni:configured",
      workspaceExternalId: `inbox-${crypto.randomUUID()}`,
      workspaceName: "Configured",
      subjectId: "dev",
    });
    const scope = {
      accountId: configured.defaultAccountId!,
      workspaceId: configured.defaultWorkspaceId!,
    };
    const token = `og_${crypto.randomUUID()}`;
    await createApiKey(client.db, {
      ...scope,
      name: "Inbox key",
      prefix: "og_test",
      keyHash: createHash("sha256").update(token).digest("hex"),
      permissions: ["sessions:read"],
    });
    const app = inboxApp("configured");
    const keyed = await app.request("http://x/v1/inbox", {
      headers: { authorization: `Bearer ${token}` },
    });
    expect(keyed.status).toBe(403);
    const configuredDev = await app.request("http://x/v1/inbox", {
      headers: await delegated({ ...scope, subjectId: "dev", principalKind: "human_session" }),
    });
    expect(configuredDev.status).toBe(403);
  });

  test("items other members' agents sent are checked in one read and hide what cannot be opened", async () => {
    if (!client || !local || !shared) return;
    const { admin } = shared;
    const { accountId, workspaceId } = local;
    const ada = `user:${crypto.randomUUID()}`;
    const sessionId = async () =>
      (
        await createSession(client!.db, {
          accountId,
          workspaceId,
          initialMessage: "Report",
          resources: [],
          metadata: {},
          model: "scripted-model",
          reasoningEffort: "medium" as const,
          latencyMode: "standard" as const,
          sandboxBackend: "none",
          createdBy: { kind: "subject", subjectId: ada, label: "Ada" },
          createdByContext: { label: "Ada" },
        })
      ).id;
    const sessions = {
      own: await sessionId(),
      open: await sessionId(),
      alsoOpen: await sessionId(),
      private: await sessionId(),
      refusedByHost: await sessionId(),
      hostFails: await sessionId(),
    };
    // Fixture rows skip their foreign keys.
    await admin.begin(async (tx) => {
      await tx`set local session_replication_role = replica`;
      await tx`update sessions set visibility = 'user_private', owner_subject_id = ${ada},
        owner_organization_membership_id = ${crypto.randomUUID()} where id = ${sessions.private}`;
    });
    for (const [key, id] of Object.entries(sessions)) {
      const sender = key === "own" ? null : ada;
      await admin`insert into opengeni_private.inbox_items
        (account_id, workspace_id, session_id, recipient_subject_id, kind, source_key, title,
         sender_subject_id, sender_label)
        values (${accountId}, ${workspaceId}, ${id}, 'dev', 'notification', ${`sent-${key}`},
          ${key}, ${sender}, ${sender && "Ada"})`;
    }
    const asked: string[] = [];
    const app = createApp({
      db: client.db,
      settings: testSettings({ productAccessMode: "local", delegationSecret: SECRET }),
      bus: new MemoryEventBus(),
      workflowClient: {} as SessionWorkflowClient,
      sessionAuthorization: {
        authorizeSession: async ({ target }) => {
          asked.push(target.sessionId);
          if (target.sessionId === sessions.hostFails) throw new Error("host is down");
          return target.sessionId === sessions.refusedByHost
            ? { allowed: false, reason: "not_found" }
            : { allowed: true };
        },
        resolveListScope: async () => ({ kind: "all" }),
      },
    });
    const available = async () => {
      const response = await app.request("/v1/inbox");
      expect(response.status).toBe(200);
      const { items } = (await response.json()) as {
        items: { title: string; sessionTitle: string | null; sessionAvailable: boolean }[];
      };
      return Object.fromEntries(
        items
          .filter((item) => item.title in sessions)
          .map((item) => [item.title, item.sessionAvailable]),
      );
    };
    const driver = (client.db as unknown as { $client: postgres.Sql }).$client;
    const statements: string[] = [];
    driver.options.debug = (_connection, query) => statements.push(query);
    try {
      expect(await available()).toEqual({
        own: true,
        open: true,
        alsoOpen: true,
        private: false,
        refusedByHost: false,
        hostFails: false,
      });
      expect(statements.filter((query) => query.includes("requested_session_index"))).toHaveLength(
        1,
      );
      // The host decides about each session once; never about the person's own
      // item, nor about one that is not there for them.
      expect(asked.sort()).toEqual(
        [sessions.open, sessions.alsoOpen, sessions.refusedByHost, sessions.hostFails].sort(),
      );

      // A read that fails hides the sent sessions, and only those.
      await admin`alter table external_link_turn_authorities rename to external_link_turn_authorities_gone`;
      try {
        expect(await available()).toEqual({
          own: true,
          open: false,
          alsoOpen: false,
          private: false,
          refusedByHost: false,
          hostFails: false,
        });
      } finally {
        await admin`alter table external_link_turn_authorities_gone rename to external_link_turn_authorities`;
      }
    } finally {
      driver.options.debug = false;
    }
  });
});
