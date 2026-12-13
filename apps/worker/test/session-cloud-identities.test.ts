import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import type { RunCredentialsRequest } from "@opengeni/contracts";
import {
  bootstrapWorkspace,
  createAgent,
  createDb,
  createSession,
  createWorkspaceCloudIdentity,
  deleteWorkspaceCloudIdentity,
  generateOrganizationIdentityKey,
  sessionTurnStartedAfter,
  updateAgent,
  updateWorkspaceCloudIdentity,
  upsertWorkspaceCloudIdentity,
  type DbClient,
} from "@opengeni/db";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { testSettings } from "@opengeni/testing/settings";
import {
  sessionCloudIdentityChoices,
  sessionCloudIdentityResolvers,
} from "../src/activities/session-cloud-identities";

setDefaultTimeout(60_000);

const TENANT = "11111111-2222-3333-4444-555555555555";
const settings = testSettings({
  publicBaseUrl: "https://opengeni.example",
  environmentsEncryptionKey: Buffer.alloc(32, 7).toString("base64"),
});

let shared: SharedTestDatabase | null = null;
let client: DbClient;
let scope: { accountId: string; workspaceId: string };
let subjectId: string;

beforeAll(async () => {
  shared = await acquireSharedTestDatabase("session-cloud-identities");
  if (!shared) throw new Error("Real PostgreSQL is required");
  client = createDb(shared.appUrl);
  // The release after this one drops the one-identity-per-cloud index; until
  // then a second identity of a cloud is refused. Test the state after it.
  await shared.admin`drop index if exists workspace_cloud_identities_workspace_cloud_uq`;
  const access = await bootstrapWorkspace(client.db, {
    accountExternalSource: "test",
    accountExternalId: crypto.randomUUID(),
    accountName: "Clouds",
    workspaceExternalSource: "test",
    workspaceExternalId: crypto.randomUUID(),
    workspaceName: "Clouds",
    subjectId: "user:owner",
  });
  const grant = access.workspaceGrants[0]!;
  scope = { accountId: grant.accountId, workspaceId: grant.workspaceId! };
  subjectId = grant.subjectId;
  const key = generateOrganizationIdentityKey(settings);
  await shared.admin`insert into organization_identity_issuers
    (account_id, key_id, algorithm, public_jwk, private_key_encrypted, created_by_subject_id)
    values (${scope.accountId}::uuid, ${key.keyId}, ${key.algorithm},
      ${shared.admin.json(key.publicJwk as never)}, ${key.privateKeyEncrypted}, 'user:owner')`;
}, 180_000);

afterAll(async () => {
  await client?.close();
  await shared?.release();
}, 60_000);

async function agentChoosing(cloudIdentities: Record<string, string>) {
  const { agent } = await createAgent(client.db, scope, {
    visibility: "workspace",
    ownerSubjectId: null,
    name: `Agent ${crypto.randomUUID().slice(0, 8)}`,
    description: "",
    avatar: { kind: "emoji", emoji: "☁️", hue: 200 },
    instructions: "",
    memoryEnabled: false,
    origin: "app",
    sourceSessionId: null,
    createdBySubjectId: subjectId,
    maxPerWorkspace: 500,
    cloudIdentities,
  });
  return agent.id;
}

async function chat(agentId?: string) {
  return await createSession(client.db, {
    ...scope,
    initialMessage: "Check the cloud",
    resources: [],
    tools: [],
    metadata: {},
    createdBy: { kind: "subject", subjectId },
    subjectId,
    model: testSettings().openaiModel,
    reasoningEffort: "medium",
    latencyMode: "standard",
    sandboxBackend: "none",
    ...(agentId ? { agent: { id: agentId, subjectId } } : {}),
  });
}

/** Makes `sessionId` a chat under `parentId`, as delegation would. */
async function underChat(sessionId: string, parentId: string) {
  // Lineage is immutable once written; the fixture sets it directly.
  await shared!.admin.begin(async (tx) => {
    await tx`set local session_replication_role = replica`;
    await tx`update sessions set parent_session_id = ${parentId}::uuid where id = ${sessionId}::uuid`;
  });
}

/** The Azure app a session's run signs in as. */
async function azureClientOf(sessionId: string): Promise<string | undefined> {
  const fetch = (async () =>
    Response.json({
      access_token: "azure",
      expires_in: 3600,
    })) as unknown as typeof globalThis.fetch;
  const resolvers = await sessionCloudIdentityResolvers(
    client.db,
    settings,
    { ...scope, sessionId },
    { fetch },
  );
  const azure = resolvers.filter((found) => found.providerDomain === "azure.microsoft.com");
  expect(azure).toHaveLength(1);
  const result = await azure[0]!.resolver({
    ...scope,
    sessionId,
    purpose: "provision",
    forceRefresh: false,
  } as unknown as RunCredentialsRequest);
  if (result.status !== "ok") throw new Error(`expected a token: ${JSON.stringify(result)}`);
  return result.environment?.AZURE_CLIENT_ID;
}

describe("a session's cloud identity", () => {
  let readOnly: string;
  let admin: string;

  test("the workspace's existing identity stays the default", async () => {
    const existing = await upsertWorkspaceCloudIdentity(client.db, {
      ...scope,
      cloud: "azure",
      settings: { tenantId: TENANT, clientId: "read-only-app" },
      enabled: true,
      createdBySubjectId: "user:owner",
    });
    readOnly = existing.id;
    expect(existing.isDefault).toBe(true);
    const second = await createWorkspaceCloudIdentity(client.db, {
      ...scope,
      cloud: "azure",
      name: "Azure admin",
      settings: { tenantId: TENANT, clientId: "admin-app" },
      createdBySubjectId: "user:owner",
    });
    admin = second.id;
    expect(second.isDefault).toBe(false);
    // The legacy write still changes the default only.
    const again = await upsertWorkspaceCloudIdentity(client.db, {
      ...scope,
      cloud: "azure",
      settings: { tenantId: TENANT, clientId: "read-only-app" },
      createdBySubjectId: "user:owner",
    });
    expect(again.id).toBe(readOnly);
  });

  test("a chat without an agent uses the default without reading agents", async () => {
    const session = await chat();
    expect(
      await sessionCloudIdentityChoices(client.db, { ...scope, sessionId: session.id, session }),
    ).toEqual({});
    expect(await azureClientOf(session.id)).toBe("read-only-app");
  });

  test("an agent's chat uses the identity its agent chose", async () => {
    const agentId = await agentChoosing({ azure: admin });
    const session = await chat(agentId);
    expect(
      await sessionCloudIdentityChoices(client.db, { ...scope, sessionId: session.id }),
    ).toEqual({ azure: admin });
    expect(await azureClientOf(session.id)).toBe("admin-app");
  });

  test("an agent left at the workspace default gets it, even under a chat that chose another", async () => {
    const parent = await chat(await agentChoosing({ azure: admin }));
    const child = await chat(await agentChoosing({}));
    await underChat(child.id, parent.id);
    expect(await sessionCloudIdentityChoices(client.db, { ...scope, sessionId: child.id })).toEqual(
      {},
    );
    expect(await azureClientOf(child.id)).toBe("read-only-app");
    // A worker without an agent of its own uses its parent's agent's choice.
    const worker = await chat();
    await underChat(worker.id, parent.id);
    expect(
      await sessionCloudIdentityChoices(client.db, { ...scope, sessionId: worker.id }),
    ).toEqual({ azure: admin });
  });

  test("an unreadable agent choice gives no cloud identities, never the default", async () => {
    const unreadable = {} as never;
    expect(
      await sessionCloudIdentityResolvers(unreadable, settings, {
        ...scope,
        sessionId: crypto.randomUUID(),
      }),
    ).toEqual([]);
  });

  test("a choice whose identity was removed falls back to the default", async () => {
    const gone = await createWorkspaceCloudIdentity(client.db, {
      ...scope,
      cloud: "azure",
      name: "Temporary",
      settings: { tenantId: TENANT, clientId: "temporary-app" },
      createdBySubjectId: "user:owner",
    });
    const agentId = await agentChoosing({ azure: gone.id });
    expect(
      await deleteWorkspaceCloudIdentity(client.db, scope, "azure", undefined, {
        identityId: gone.id,
      }),
    ).toBe(true);
    const session = await chat(agentId);
    expect(await azureClientOf(session.id)).toBe("read-only-app");
  });

  test("an edit to an identity's principal is a new binding; other edits are not", async () => {
    const temporary = await createWorkspaceCloudIdentity(client.db, {
      ...scope,
      cloud: "azure",
      name: "Edited",
      settings: { tenantId: TENANT, clientId: "edited-app" },
      createdBySubjectId: "user:owner",
    });
    const fetch = (async () =>
      Response.json({
        access_token: "azure",
        expires_in: 3600,
      })) as unknown as typeof globalThis.fetch;
    const session = await chat(await agentChoosing({ azure: temporary.id }));
    const renew = async (bound: string | null | undefined) =>
      await sessionCloudIdentityResolvers(
        client.db,
        settings,
        { ...scope, sessionId: session.id },
        { fetch },
        { azure: bound ?? undefined },
      );
    const [turn] = await sessionCloudIdentityResolvers(
      client.db,
      settings,
      { ...scope, sessionId: session.id },
      { fetch },
    );
    const first = await updateWorkspaceCloudIdentity(client.db, {
      ...scope,
      cloud: "azure",
      identityId: temporary.id,
      settingsPatch: { subscriptionId: "sub-x" },
    });
    // A subscription is not the principal: renewal keeps the files.
    const original = turn!.binding();
    const [renewal] = await renew(original);
    expect(renewal).toBeDefined();
    const request = {
      ...scope,
      sessionId: session.id,
      purpose: "renewal",
      forceRefresh: true,
    } as unknown as RunCredentialsRequest;
    await updateWorkspaceCloudIdentity(client.db, {
      ...scope,
      cloud: "azure",
      identityId: first.id,
      settingsPatch: { clientId: "another-app" },
    });
    // Another app on the same identity withdraws the files commands hold, in
    // a renewal already under way too.
    expect(await renew(original)).toEqual([]);
    expect((await renewal!.resolver(request)).status).not.toBe("ok");
    // The turn's own next renewal issues the new app's files under its new
    // binding, which is what background commands then keep.
    const reissued = await turn!.resolver(request);
    expect(reissued.status === "ok" && reissued.environment?.AZURE_CLIENT_ID).toBe("another-app");
    expect(turn!.binding()).not.toBe(original);
    expect(await renew(turn!.binding())).toHaveLength(1);
    expect(
      await deleteWorkspaceCloudIdentity(client.db, scope, "azure", undefined, {
        identityId: temporary.id,
      }),
    ).toBe(true);
  });

  test("the default can't be removed while the cloud has other identities", async () => {
    await expect(
      deleteWorkspaceCloudIdentity(client.db, scope, "azure", undefined, { identityId: readOnly }),
    ).rejects.toThrow();
  });

  test("a later turn counts once it has started, not while it waits", async () => {
    const session = await chat();
    const turnAt = async (position: number, status: string) => {
      const id = crypto.randomUUID();
      await shared!.admin`
        insert into session_turns (id, account_id, workspace_id, session_id, trigger_event_id,
          temporal_workflow_id, status, position, prompt, model, reasoning_effort, sandbox_backend)
        values (${id}, ${scope.accountId}, ${scope.workspaceId}, ${session.id},
          ${crypto.randomUUID()}, ${`wf-${id}`}, ${status}, ${position}, 'go', 'gpt', 'medium',
          'modal')`;
      return id;
    };
    const first = await turnAt(1, "completed");
    const turn = { workspaceId: scope.workspaceId, sessionId: session.id, turnId: first };
    expect(await sessionTurnStartedAfter(client.db, turn)).toBe(false);
    const later = await turnAt(2, "queued");
    expect(await sessionTurnStartedAfter(client.db, turn)).toBe(false);
    // A worker's claim starts it; the fixture sets the state directly.
    await shared!.admin.begin(async (tx) => {
      await tx`set local session_replication_role = replica`;
      await tx`update session_turns set status = 'running' where id = ${later}::uuid`;
    });
    expect(await sessionTurnStartedAfter(client.db, turn)).toBe(true);
    // The later turn itself has none after it.
    expect(await sessionTurnStartedAfter(client.db, { ...turn, turnId: later })).toBe(false);
  });

  test("after a later turn, switching to a paused identity withdraws the old one's files", async () => {
    const paused = await createWorkspaceCloudIdentity(client.db, {
      ...scope,
      cloud: "azure",
      name: "Paused",
      settings: { tenantId: TENANT, clientId: "paused-app" },
      createdBySubjectId: "user:owner",
    });
    await updateWorkspaceCloudIdentity(client.db, {
      ...scope,
      cloud: "azure",
      identityId: paused.id,
      enabled: false,
    });
    const agentId = await agentChoosing({ azure: admin });
    const session = await chat(agentId);
    const fetch = (async () =>
      Response.json({
        access_token: "azure",
        expires_in: 3600,
      })) as unknown as typeof globalThis.fetch;
    const input = { ...scope, sessionId: session.id };
    const [turn] = await sessionCloudIdentityResolvers(client.db, settings, input, { fetch });
    const binding = turn!.binding()!;
    const switched = await updateAgent(client.db, scope, {
      agentId,
      expectedVersion: null,
      patch: { cloudIdentities: { azure: paused.id } },
      actorSubjectId: subjectId,
    });
    expect(switched.kind).toBe("updated");
    // The next turn gets no Azure identity, so it writes nothing.
    expect(await sessionCloudIdentityResolvers(client.db, settings, input, { fetch })).toEqual([]);
    // Until a later turn starts, the running command keeps its identity...
    expect(
      await sessionCloudIdentityResolvers(
        client.db,
        settings,
        input,
        { fetch },
        { azure: binding },
      ),
    ).toHaveLength(1);
    // ...and once one has, the switch withdraws it.
    expect(
      await sessionCloudIdentityResolvers(
        client.db,
        settings,
        input,
        { fetch },
        { azure: binding, followSelection: true },
      ),
    ).toEqual([]);
    // Switched back, it renews again.
    await updateAgent(client.db, scope, {
      agentId,
      expectedVersion: null,
      patch: { cloudIdentities: { azure: admin } },
      actorSubjectId: subjectId,
    });
    expect(
      await sessionCloudIdentityResolvers(
        client.db,
        settings,
        input,
        { fetch },
        { azure: binding, followSelection: true },
      ),
    ).toHaveLength(1);
    expect(
      await deleteWorkspaceCloudIdentity(client.db, scope, "azure", undefined, {
        identityId: paused.id,
      }),
    ).toBe(true);
  });

  test("a new default applies from the next turn; a running one stays on its identity", async () => {
    const running = await chat();
    const fetch = (async () =>
      Response.json({
        access_token: "azure",
        expires_in: 3600,
      })) as unknown as typeof globalThis.fetch;
    const request = {
      ...scope,
      sessionId: running.id,
      purpose: "renewal",
      forceRefresh: true,
    } as unknown as RunCredentialsRequest;
    const clientOf = async (
      found: Awaited<ReturnType<typeof sessionCloudIdentityResolvers>>,
    ): Promise<string | undefined> => {
      const azure = found.find((entry) => entry.cloud === "azure");
      const result = await azure!.resolver(request);
      return result.status === "ok" ? result.environment?.AZURE_CLIENT_ID : undefined;
    };
    const turn = await sessionCloudIdentityResolvers(
      client.db,
      settings,
      { ...scope, sessionId: running.id },
      { fetch },
    );
    const binding = turn.find((entry) => entry.cloud === "azure")?.binding();
    expect(binding?.startsWith(`${readOnly}-`)).toBe(true);

    const updated = await updateWorkspaceCloudIdentity(client.db, {
      ...scope,
      cloud: "azure",
      identityId: admin,
      makeDefault: true,
    });
    expect(updated.isDefault).toBe(true);
    // The next turn uses the new default...
    expect(await azureClientOf((await chat()).id)).toBe("admin-app");
    // ...while the running turn and its background commands keep theirs.
    expect(await clientOf(turn)).toBe("read-only-app");
    const renewal = await sessionCloudIdentityResolvers(
      client.db,
      settings,
      { ...scope, sessionId: running.id },
      { fetch },
      { azure: binding },
    );
    expect(await clientOf(renewal)).toBe("read-only-app");

    // The previous default is now an ordinary identity, so it can go, and
    // removing it withdraws it from the commands that held it.
    expect(
      await deleteWorkspaceCloudIdentity(client.db, scope, "azure", undefined, {
        identityId: readOnly,
      }),
    ).toBe(true);
    expect(
      await sessionCloudIdentityResolvers(
        client.db,
        settings,
        { ...scope, sessionId: running.id },
        { fetch },
        { azure: binding },
      ),
    ).toEqual([]);
    const withdrawn = await turn.find((entry) => entry.cloud === "azure")!.resolver(request);
    expect(withdrawn.status).not.toBe("ok");
  });
});
