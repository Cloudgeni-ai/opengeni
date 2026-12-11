import { afterAll, beforeAll, expect, test } from "bun:test";
import type { AccessGrant } from "@opengeni/contracts";
import type { ApiRouteDeps } from "@opengeni/core";
import {
  bootstrapWorkspace,
  claimSessionWorkForAttempt,
  createDb,
  createSession,
  grantWorkspaceAccess,
  initializeSessionStartAtomically,
} from "@opengeni/db";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { MemoryEventBus } from "@opengeni/testing/fakes";
import { testSettings } from "@opengeni/testing/settings";
import { buildOpenGeniMcpServer } from "../src/mcp/server";

let shared: SharedTestDatabase;
let client: ReturnType<typeof createDb>;
beforeAll(async () => {
  const acquired = await acquireSharedTestDatabase("sessions-list-mine-agent");
  if (!acquired) throw new Error("PostgreSQL test database unavailable");
  shared = acquired;
  client = createDb(shared.appUrl);
}, 180_000);
afterAll(async () => {
  await client?.close();
  await shared?.release();
}, 60_000);

function mcpFor(grant: AccessGrant) {
  const noop = async () => undefined;
  const mcp = buildOpenGeniMcpServer(
    {
      db: client.db,
      settings: testSettings({ databaseUrl: shared.appUrl }),
      bus: new MemoryEventBus(),
      workflowClient: {},
      objectStorage: null,
      githubStateSecret: "test",
      documentIndexer: { indexDocument: noop },
      getDocumentServices: () => ({}),
    } as unknown as ApiRouteDeps,
    grant,
  );
  return async (args: Record<string, unknown>): Promise<Set<string>> => {
    const tools = (
      mcp as unknown as {
        _registeredTools: Record<
          string,
          { handler: (args: Record<string, unknown>, extra: unknown) => Promise<unknown> }
        >;
      }
    )._registeredTools;
    const result = await tools["sessions_list"]!.handler(args, {});
    const page = JSON.parse((result as { content: { text: string }[] }).content[0]!.text) as {
      sessions: { id: string }[];
    };
    return new Set(page.sessions.map((session) => session.id));
  };
}

test("mineOnly from an agent turn keeps the chats of the person the turn acts for", async () => {
  // An embedded host's person: the organization client acts as this external user.
  const person = `external_user:${crypto.randomUUID()}`;
  const access = await bootstrapWorkspace(client.db, {
    accountExternalSource: "test",
    accountExternalId: crypto.randomUUID(),
    accountName: "Mine from an agent",
    workspaceExternalSource: "test",
    workspaceExternalId: crypto.randomUUID(),
    workspaceName: "Mine from an agent",
    subjectId: person,
  });
  const { accountId, workspaceId } = access.workspaceGrants[0]!;
  const colleague = `user:${crypto.randomUUID()}`;
  await grantWorkspaceAccess(client.db, {
    accountId,
    workspaceId,
    subjectId: colleague,
    permissions: ["sessions:read"],
  });
  const chat = async (subjectId: string) =>
    await createSession(client.db, {
      accountId,
      workspaceId,
      initialMessage: "work",
      resources: [],
      metadata: {},
      createdBy: { kind: "subject", subjectId },
      visibility: "workspace_shared",
      model: "test-model",
      reasoningEffort: "medium",
      latencyMode: "standard",
      sandboxBackend: "none",
    });
  const caller = await chat(person);
  await initializeSessionStartAtomically(client.db, {
    accountId,
    workspaceId,
    sessionId: caller.id,
    clientEventId: `initial:${caller.id}`,
    reasoningEffortFallback: "low",
    createdEventPayload: {},
    goal: null,
  });
  const attemptId = crypto.randomUUID();
  const claimed = await claimSessionWorkForAttempt(client.db, workspaceId, {
    sessionId: caller.id,
    workflowId: `session-${caller.id}`,
    workflowRunId: crypto.randomUUID(),
    attemptId,
    dispatchId: crypto.randomUUID(),
    trigger: { kind: "next" },
  });
  if (claimed.action !== "claimed") throw new Error("caller turn was not claimed");
  expect(claimed.turn.initiatingHumanSubjectId).toBe(person);
  const earlier = await chat(person);
  const colleagues = await chat(colleague);

  // The worker signs the agent's calls under its own subject, never the person's.
  const agent = mcpFor({
    accountId,
    workspaceId,
    subjectId: "worker:first-party-mcp",
    principalKind: "agent_attempt",
    permissions: ["sessions:read"],
    metadata: {
      sessionId: caller.id,
      turnId: claimed.turn.id,
      attemptId,
      executionGeneration: claimed.turn.executionGeneration,
      firstPartyMcpTools: ["sessions_list"],
    },
  });
  const everything = await agent({});
  expect(everything.has(earlier.id)).toBe(true);
  expect(everything.has(colleagues.id)).toBe(true);
  const mine = await agent({ mineOnly: true });
  expect(mine.has(earlier.id)).toBe(true);
  expect(mine.has(caller.id)).toBe(everything.has(caller.id));
  expect(mine.has(colleagues.id)).toBe(false);

  // A person's own call keeps meaning that person.
  const colleagueView = mcpFor({
    accountId,
    workspaceId,
    subjectId: colleague,
    permissions: ["sessions:read"],
    metadata: { firstPartyMcpTools: ["sessions_list"] },
  });
  expect(await colleagueView({ mineOnly: true })).toEqual(new Set([colleagues.id]));
}, 60_000);
