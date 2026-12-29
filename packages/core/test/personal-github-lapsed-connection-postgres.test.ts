import { afterAll, beforeAll, expect, test } from "bun:test";
import type { McpPersonalConnectionDelegation } from "@opengeni/contracts";
import {
  claimSessionWorkForAttempt,
  createDb,
  createSession,
  sendAgentMessageInTransaction,
  submitHumanPromptInTransaction,
  withWorkspaceSubjectSessionActivityRls,
  type DbClient,
} from "@opengeni/db";
import { testSettings } from "@opengeni/testing/settings";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import {
  buildPersonalGitHubGitCredentials,
  PersonalGitHubUnavailableError,
} from "../src/git-credentials";

// A turn inherits the person's accepted GitHub selection even when their
// connection lapsed first; it then carries no authority. That is missing
// access, so the mint must say so in the way that keeps the turn running.

let shared: SharedTestDatabase | null = null;
let client: DbClient | null = null;
beforeAll(async () => {
  shared = await acquireSharedTestDatabase("personal-github-lapsed-connection");
  if (!shared && process.env.OPENGENI_REQUIRE_REAL_DB === "1") {
    throw new Error("real PostgreSQL is required for the lapsed connection proof");
  }
  if (shared) client = createDb(shared.appUrl, { max: 2 });
}, 180_000);
afterAll(async () => {
  await client?.close();
  await shared?.release();
}, 180_000);

const BINDING = crypto.randomUUID();
const REPOSITORY = "https://github.com/octocat/private";

test.each([
  ["needs_reauth", "without", undefined],
  ["needs_reauth", "with", []],
  ["revoked", "without", undefined],
  ["revoked", "with", []],
] as const)(
  "a connection that became %s before the turn (%s account bindings) is unavailable",
  async (status, _label, bindings) => {
    if (!shared || !client) return;
    const db = client.db;
    const sql = shared.admin;
    const [account] =
      await sql`insert into managed_accounts (name) values ('lapsed github') returning id`;
    const accountId = account!.id as string;
    const workspace = async (name: string) => {
      const [row] =
        await sql`insert into workspaces (account_id, name) values (${accountId}, ${name}) returning id`;
      return row!.id as string;
    };
    const workspaceId = await workspace("shared");
    const human = `user:${crypto.randomUUID()}`;
    await sql`insert into organization_memberships (account_id, subject_id, status, personal_workspace_id)
      values (${accountId}, ${human}, 'active', ${await workspace("personal")})`;
    await sql`insert into workspace_memberships (account_id, workspace_id, subject_id)
      values (${accountId}, ${workspaceId}, ${human})`;
    await sql`insert into workspace_inference_controls (workspace_id, account_id)
      values (${workspaceId}, ${accountId})`;
    const connectionId = crypto.randomUUID();
    await sql.begin(async (tx) => {
      await tx`select set_config('opengeni.account_id', ${accountId}, true),
        set_config('opengeni.workspace_id', ${workspaceId}, true),
        set_config('opengeni.subject_id', ${human}, true)`;
      await tx`insert into connections
        (id, account_id, workspace_id, subject_id, provider_domain, kind, credential_encrypted)
        values (${connectionId}, ${accountId}, ${workspaceId}, ${human}, 'github.com', 'oauth2', 'test-only')`;
    });
    const delegation: McpPersonalConnectionDelegation = {
      serverId: "github:personal",
      connectionId,
      originWorkspaceId: workspaceId,
      ownerSubjectId: human,
      providerDomain: "github.com",
      kind: "oauth2",
      connectionType: "github_personal",
      personalGitHubRepositorySelection: {
        credentialBindingId: BINDING,
        connectionAuthorityGeneration: 1,
        selectionGeneration: 1,
        repositories: [
          {
            repositoryId: "101",
            fullName: "octocat/private",
            canonicalUrl: REPOSITORY,
            ref: "main",
            access: "read",
            selectionGeneration: 1,
          },
        ],
      },
    };
    const scope = { accountId, workspaceId };
    const base = {
      ...scope,
      initialMessage: "",
      resources: [],
      tools: [],
      metadata: {},
      model: "test-model",
      reasoningEffort: "low" as const,
      latencyMode: "standard" as const,
      sandboxBackend: "none" as const,
    };
    const claim = async (sessionId: string) => {
      const attemptId = crypto.randomUUID();
      const claimed = await claimSessionWorkForAttempt(db, workspaceId, {
        sessionId,
        workflowId: `session-${sessionId}`,
        workflowRunId: crypto.randomUUID(),
        attemptId,
        dispatchId: crypto.randomUUID(),
        trigger: { kind: "next" },
      });
      if (claimed.action !== "claimed") throw new Error(`Not claimed: ${claimed.action}`);
      return { turn: claimed.turn, attemptId };
    };
    const source = await createSession(db, {
      ...base,
      subjectId: human,
      createdBy: { kind: "subject", subjectId: human },
    });
    await withWorkspaceSubjectSessionActivityRls(db, workspaceId, human, (tx) =>
      submitHumanPromptInTransaction(tx, {
        ...scope,
        sessionId: source.id,
        subjectId: human,
        actor: { type: "human", subjectId: human },
        operationKey: crypto.randomUUID(),
        delivery: "send",
        text: "Use my GitHub",
        resources: [],
        model: "test-model",
        reasoningEffort: "low",
        reasoningEffortFallback: "low",
        source: "user",
        personalConnectionDelegations: [delegation],
        ...(bindings ? { mcpAccountBindings: [...bindings] } : {}),
      }),
    );
    const sender = await claim(source.id);
    const child = await createSession(db, { ...base, parentSessionId: source.id });
    const repository = {
      kind: "repository",
      provider: "github",
      connectionType: "github_personal",
      uri: REPOSITORY,
      ref: "main",
      access: "read",
      repositoryId: "101",
      credentialBindingId: BINDING,
    };
    await sql`update sessions set resources = ${sql.json([repository])} where id = ${child.id}`;
    await sql`update connections set status = ${status} where id = ${connectionId}`;
    await withWorkspaceSubjectSessionActivityRls(db, workspaceId, human, (tx) =>
      sendAgentMessageInTransaction(tx, {
        ...scope,
        targetSessionId: child.id,
        operationKey: crypto.randomUUID(),
        text: "Continue",
        actor: {
          type: "agent_attempt",
          sessionId: source.id,
          turnId: sender.turn.id,
          attemptId: sender.attemptId,
          executionGeneration: sender.turn.executionGeneration,
        },
      }),
    );
    const { turn, attemptId } = await claim(child.id);
    expect(turn.personalConnectionDelegations).toEqual([delegation]);
    const [stored] = await sql`select mcp_account_bindings as bindings from session_turns
      where id = ${turn.id}`;
    expect(stored!.bindings).toEqual(bindings ? [...bindings] : null);

    const mint = buildPersonalGitHubGitCredentials(
      db,
      testSettings({
        publicBaseUrl: "https://api.example.test",
        githubPersonalOauthEnabled: true,
        integrationsStateSecret: "broker-secret",
      }),
    )!;
    const request: Parameters<typeof mint>[0] = {
      ...scope,
      sessionId: child.id,
      rootSessionId: source.id,
      turnId: turn.id,
      attemptId,
      executionGeneration: turn.executionGeneration,
      initiator: turn.initiator,
      initiatorContext: turn.initiatorContext,
      provider: "github",
      credentialBindingId: BINDING,
      repositoryRefs: [
        {
          uri: REPOSITORY,
          ref: "main",
          access: "read",
          provider: "github",
          credentialBindingId: BINDING,
          repositoryId: "101",
        },
      ],
    };
    const refusal = async () =>
      await mint(request).then(
        () => null,
        (reason: unknown) => reason,
      );
    const lapsed = await refusal();
    expect(lapsed).toBeInstanceOf(PersonalGitHubUnavailableError);
    expect((lapsed as Error).message).toContain("connection authority is no longer current");

    // A limited credential answering the turn leaves its accounts as they were.
    await sql`update session_turns
      set initiator_context = initiator_context || '{"opengeniLimitedCredential":true}'::jsonb
      where id = ${turn.id}`;
    expect(await refusal()).toBeInstanceOf(PersonalGitHubUnavailableError);
    request.initiatorContext = { ...turn.initiatorContext, requestId: "another" };
    expect(((await refusal()) as Error).message).toContain(
      "Git credential authority is no longer current",
    );
  },
  180_000,
);
