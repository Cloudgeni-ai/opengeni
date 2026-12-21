import { afterAll, beforeAll, describe, expect, test } from "bun:test";

import {
  OPENGENI_SLACK_BOT_CREDENTIAL_LABEL,
  OPENGENI_SLACK_BOT_CREDENTIAL_ROLE,
} from "@opengeni/contracts";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import {
  createConnection,
  createDb,
  createSession,
  getOrCreateSlackInteraction,
  grantWorkspaceAccess,
  saveSlackSharedTaskOrigin,
  SlackTaskPolicyInvalidOperationError,
  type DbClient,
  type SlackSharedTaskOrigin,
} from "../src/index";

const requireRealDatabase = process.env.OPENGENI_REQUIRE_REAL_DB === "1";

let available = true;
let shared: SharedTestDatabase | null = null;
let client: DbClient;

beforeAll(async () => {
  shared = await acquireSharedTestDatabase("slack-shared-task-origins");
  if (!shared) {
    if (requireRealDatabase) {
      throw new Error(
        "[slack-shared-task-origins] OPENGENI_REQUIRE_REAL_DB=1 but PostgreSQL is unavailable",
      );
    }
    available = false;
    return;
  }
  client = createDb(shared.appUrl);
}, 180_000);

afterAll(async () => {
  await client?.close();
  await shared?.release();
}, 180_000);

type Scope = {
  accountId: string;
  workspaceId: string;
  connectionId: string;
  owner: string;
  slackTeamId: string;
};

async function fixture(): Promise<Scope> {
  const admin = shared!.admin;
  const [account] = await admin<{ id: string }[]>`
    insert into managed_accounts (name) values ('Slack shared-task origins') returning id`;
  const [workspace] = await admin<{ id: string }[]>`
    insert into workspaces (account_id, name)
    values (${account!.id}, 'Slack shared-task origins') returning id`;
  await admin`
    insert into workspace_inference_controls (workspace_id, account_id)
    values (${workspace!.id}, ${account!.id})`;
  const target = { accountId: account!.id, workspaceId: workspace!.id };
  const owner = `user:${crypto.randomUUID()}`;
  const slackTeamId = `T_${crypto.randomUUID().slice(0, 8).toUpperCase()}`;
  await grantWorkspaceAccess(client.db, {
    ...target,
    subjectId: owner,
    permissions: ["sessions:create", "sessions:read", "sessions:control"],
  });
  const connection = await createConnection(client.db, {
    ...target,
    subjectId: null,
    providerDomain: "slack.com",
    kind: "app_install",
    credentialEncrypted: ["fixture", "ciphertext"].join("-"),
    grantedScopes: ["app_mentions:read", "chat:write"],
    verifiedInstallAt: new Date(),
    verifiedInstallVersion: 1,
    metadata: {
      credentialRole: OPENGENI_SLACK_BOT_CREDENTIAL_ROLE,
      credentialLabel: OPENGENI_SLACK_BOT_CREDENTIAL_LABEL,
      slackTeamId,
      slackTeamName: "Slack shared-task origin test",
      botId: "B_ORIGIN",
      botUserId: "U_ORIGIN_BOT",
      botDisplayName: "Opengeni",
      verifiedAt: new Date().toISOString(),
    },
  });
  return { ...target, connectionId: connection.id, owner, slackTeamId };
}

/** A Slack interaction and the session reserved for it. */
async function interactionWithSession(scope: Scope) {
  const threadTs = `1710000000.${String(Math.floor(Math.random() * 1e6)).padStart(6, "0")}`;
  const { interaction } = await getOrCreateSlackInteraction(client.db, {
    accountId: scope.accountId,
    workspaceId: scope.workspaceId,
    connectionId: scope.connectionId,
    slackTeamId: scope.slackTeamId,
    slackChannelId: "C_ORIGIN",
    slackThreadTs: threadTs,
    routeKey: `C_ORIGIN:${threadTs}`,
    triggeringProviderEventId: `E_${crypto.randomUUID()}`,
    owningSubjectId: scope.owner,
    visibility: "workspace",
  });
  const session = await createSession(client.db, {
    accountId: scope.accountId,
    workspaceId: scope.workspaceId,
    requestedSessionId: interaction.sessionReservationId,
    initialMessage: "shared task",
    resources: [],
    metadata: {},
    createdBy: { kind: "subject", subjectId: scope.owner },
    model: "test-model",
    reasoningEffort: "medium",
    latencyMode: "standard",
    sandboxBackend: "none",
  });
  return { interactionId: interaction.id, sessionId: session.id };
}

function originInput(
  scope: Scope,
  ids: { interactionId: string; sessionId: string },
): Omit<SlackSharedTaskOrigin, "createdAt"> {
  return {
    accountId: scope.accountId,
    workspaceId: scope.workspaceId,
    connectionId: scope.connectionId,
    interactionId: ids.interactionId,
    sessionId: ids.sessionId,
    slackTeamId: scope.slackTeamId,
    sourceChannelId: "C_ORIGIN",
    sourceThreadTs: "1710000000.000001",
    initiatingSlackUserId: "U_ORIGIN",
    // Rows written before Slack workspace routing carry no policy tenancy,
    // which also leaves the frozen revision reference unconstrained here.
    policyAccountId: null,
    policyWorkspaceId: null,
    policyRevisionId: crypto.randomUUID(),
    policyHash: "a".repeat(64),
    policyActivationVersion: 1,
    publicationMode: "approval_required",
  };
}

describe("Slack shared-task origins", () => {
  test("replays the same evidence and rejects changed evidence", async () => {
    if (!available) return;
    const scope = await fixture();
    const input = originInput(scope, await interactionWithSession(scope));
    const created = await saveSlackSharedTaskOrigin(client.db, input);
    expect(created).toMatchObject(input);
    expect(await saveSlackSharedTaskOrigin(client.db, input)).toEqual(created);
    await expect(
      saveSlackSharedTaskOrigin(client.db, { ...input, publicationMode: "allow" }),
    ).rejects.toBeInstanceOf(SlackTaskPolicyInvalidOperationError);
  });

  test("replays racing saves of the same interaction that both passed its key check", async () => {
    if (!available) return;
    const scope = await fixture();
    const ids = await interactionWithSession(scope);
    const input = originInput(scope, ids);
    const decoy = await interactionWithSession(scope);
    // An open transaction holds an origin for another interaction on the
    // same session. Two saves of this interaction then both get past the
    // interaction key, wait on the held session, and are released together
    // by its rollback, so they meet on the session index: the loser must
    // replay the winner's row rather than fail on it.
    const held = Promise.withResolvers<number>();
    const release = Promise.withResolvers<void>();
    const rollback = new Error("release held session");
    const holder = shared!.admin
      .begin(async (tx) => {
        const [backend] = await tx<{ pid: number }[]>`select pg_backend_pid() as pid`;
        await tx`
          insert into slack_shared_task_origins
            (interaction_id, account_id, workspace_id, connection_id, session_id,
             slack_team_id, source_channel_id, source_thread_ts, initiating_slack_user_id,
             policy_revision_id, policy_hash, policy_activation_version, publication_mode)
          values
            (${decoy.interactionId}, ${scope.accountId}, ${scope.workspaceId},
             ${scope.connectionId}, ${ids.sessionId}, ${scope.slackTeamId}, 'C_ORIGIN',
             '1710000000.000001', 'U_ORIGIN', ${crypto.randomUUID()}, ${"b".repeat(64)}, 1,
             'approval_required')`;
        held.resolve(backend!.pid);
        await release.promise;
        throw rollback;
      })
      .catch((error: unknown) => {
        if (error !== rollback) throw error;
      });
    const holderEnded = holder.then(() => -1);
    holderEnded.catch(() => undefined);
    const holderPid = await Promise.race([held.promise, holderEnded]);
    const settled = Promise.allSettled([
      saveSlackSharedTaskOrigin(client.db, input),
      saveSlackSharedTaskOrigin(client.db, input),
    ]);
    try {
      for (let attempt = 0; ; attempt++) {
        const [waiting] = await shared!.admin<{ count: number }[]>`
          select count(*)::int as count from pg_stat_activity
          where ${holderPid}::int = any(pg_blocking_pids(pid))`;
        if (waiting!.count === 2) break;
        if (attempt >= 500) throw new Error("saves never lined up on the held session");
        await Bun.sleep(10);
      }
    } finally {
      release.resolve();
      await holder;
    }
    const attempts = await settled;
    expect(attempts.filter((attempt) => attempt.status === "rejected")).toEqual([]);
    const [first, second] = attempts.map((attempt) => {
      if (attempt.status !== "fulfilled") throw attempt.reason;
      return attempt.value;
    });
    expect(first).toMatchObject(input);
    expect(second).toEqual(first!);
  });

  test("rejects a second interaction claiming a session that already has an origin", async () => {
    if (!available) return;
    const scope = await fixture();
    const ids = await interactionWithSession(scope);
    const other = await interactionWithSession(scope);
    await saveSlackSharedTaskOrigin(client.db, originInput(scope, ids));
    const claim = saveSlackSharedTaskOrigin(client.db, {
      ...originInput(scope, other),
      sessionId: ids.sessionId,
    });
    await expect(claim).rejects.toBeInstanceOf(SlackTaskPolicyInvalidOperationError);
    await expect(claim).rejects.toThrow(
      "Slack shared-task origin session already has an origin from another interaction",
    );
  });

  test("arbitrates origin inserts only on the unique indexes replay can explain", async () => {
    if (!available) return;
    // saveSlackSharedTaskOrigin lets every unique index stop the insert, then
    // reads a missing row for the interaction as another interaction holding
    // the session. A new unique or exclusion index, or a deferrable one (not
    // allowed as an arbiter), must revisit it.
    // Indexes are checked in creation order. The staged race above catches
    // an interaction-only arbiter because the session index comes first; if
    // it is ever rebuilt after the key, restage that test.
    const indexes = await shared!.admin<{ name: string; immediate: boolean }[]>`
      select c.relname as name, i.indimmediate as immediate
      from pg_index i join pg_class c on c.oid = i.indexrelid
      where i.indrelid = 'slack_shared_task_origins'::regclass
        and (i.indisunique or i.indisexclusion)
      order by i.indexrelid`;
    expect([...indexes]).toEqual([
      { name: "slack_shared_task_origins_identity_uq", immediate: true },
      { name: "slack_shared_task_origins_pkey", immediate: true },
    ]);
  });
});
