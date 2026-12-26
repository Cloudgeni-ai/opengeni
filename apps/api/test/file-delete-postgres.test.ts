import { afterAll, beforeAll, expect, test } from "bun:test";
import {
  organizationAccessPresetPermissions,
  signDelegatedAccessToken,
  type AccessGrant,
} from "@opengeni/contracts";
import type { ObjectStorageDependency, SessionWorkflowClient } from "@opengeni/core";
import {
  claimSessionWorkForAttempt,
  createDb,
  createSession,
  initializeSessionStartAtomically,
  type DbClient,
} from "@opengeni/db";
import { MemoryEventBus } from "@opengeni/testing/fakes";
import {
  acquireRestrictedRuntimeTestDatabase,
  type RestrictedRuntimeTestDatabase,
} from "@opengeni/testing/shared-pg";
import { testSettings } from "@opengeni/testing/settings";
import { createApp, type AppDependencies } from "../src/app";
import type { OrganizationActionContext } from "../src/organization-mcp/caller";
import { callOrganizationAction } from "../src/organization-mcp/run";
import { drainWorkspaceDeletionCleanups } from "../src/workspace-deletion-cleanup";

// Delete in Artifacts, through the real routes and as the restricted role: who
// may, what the others are told, and that the stored bytes really go.
let shared: RestrictedRuntimeTestDatabase;
let client: DbClient;
const BUCKET = "artifact-files";
const SECRET = "file-delete-test-secret";
const noop = async () => undefined;

beforeAll(async () => {
  const acquired = await acquireRestrictedRuntimeTestDatabase("file-delete", "public");
  if (!acquired) throw new Error("File deletion tests require real PostgreSQL");
  shared = acquired;
  await allow(true);
  client = createDb(shared.appUrl);
}, 180_000);
afterAll(async () => {
  await client?.close();
  await shared?.release();
}, 180_000);

/** Withheld until a later release grants it; every test but one runs with the grant. */
const allow = async (granted: boolean) =>
  await shared.admin.unsafe(
    `${granted ? "grant" : "revoke"} execute on function
      opengeni_private.delete_published_file_v1(uuid, uuid, uuid)
      ${granted ? "to" : "from"} opengeni_app`,
  );

const everything: AccessGrant["permissions"] = [
  "workspace:read",
  "files:read",
  "files:upload",
  "artifacts:read",
  "artifacts:publish",
  "sessions:read",
];

async function fixture() {
  const admin = shared.admin;
  const [accountId, workspaceId, personalId] = [
    crypto.randomUUID(),
    crypto.randomUUID(),
    crypto.randomUUID(),
  ];
  const [owner, member, administrator] = [
    `user:${crypto.randomUUID()}`,
    `user:${crypto.randomUUID()}`,
    `user:${crypto.randomUUID()}`,
  ];
  await admin.begin(async (tx) => {
    await tx`insert into managed_accounts (id, name) values (${accountId}, 'File deletion')`;
    await tx`insert into workspaces (id, account_id, name) values
      (${workspaceId}, ${accountId}, 'Team'), (${personalId}, ${accountId}, 'Personal')`;
    await tx`insert into workspace_inference_controls (workspace_id, account_id) values
      (${workspaceId}, ${accountId}), (${personalId}, ${accountId})`;
    // An agent acts only for a real, verified account.
    for (const subject of [owner, member]) {
      const id = subject.slice("user:".length);
      await tx`insert into auth_users (id, name, email, email_verified)
        values (${id}, 'Person', ${`${id}@example.test`}, true)`;
    }
    await tx`set local session_replication_role = replica`;
    await tx`insert into organization_memberships (account_id, subject_id, role, status, personal_workspace_id)
      values (${accountId}, ${owner}, 'member', 'active', ${personalId}),
        (${accountId}, ${member}, 'member', 'active', ${crypto.randomUUID()})`;
    for (const [subject, role] of [
      [owner, "member"],
      [member, "member"],
      [administrator, "admin"],
    ] as const)
      await tx`insert into workspace_memberships (account_id, workspace_id, subject_id, role, permissions)
        values (${accountId}, ${workspaceId}, ${subject}, ${role}, ${tx.json([...everything])})`;
  });
  const stored = new Set<string>();
  const objectStorage = {
    bucket: BUCKET,
    deleteObject: async (key: string) => {
      stored.delete(key);
    },
  } as unknown as ObjectStorageDependency;
  const settings = testSettings({
    productAccessMode: "managed",
    delegationSecret: SECRET,
    sandboxBackend: "none",
  });
  const app = createApp({
    db: client.db,
    bus: new MemoryEventBus(),
    settings,
    objectStorage,
    workflowClient: {
      signalUserMessage: noop,
      wakeSessionWorkflow: noop,
      requestSessionWorkflowWakeDispatch: noop,
      signalApprovalDecision: noop,
      signalSessionControl: noop,
    } as unknown as SessionWorkflowClient,
    managedAuth: null,
  } as unknown as AppDependencies);
  const grantOf = (
    subjectId: string,
    permissions: AccessGrant["permissions"] = everything,
  ): AccessGrant => ({
    accountId,
    workspaceId,
    subjectId,
    principalKind: "human_session",
    permissions,
  });
  const call = async (grant: AccessGrant, method: string, path: string) =>
    await app.request(`/v1/workspaces/${workspaceId}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${await signDelegatedAccessToken(SECRET, {
          ...grant,
          // An agent's token names its turn itself.
          ...(grant.principalKind === "agent_attempt" ? grant.metadata : {}),
          exp: Math.floor(Date.now() / 1000) + 3600,
        } as Parameters<typeof signDelegatedAccessToken>[1])}`,
      },
    });
  /** The app action, as an agent runs it for a person: from their chat, or over a connection. */
  const asAgentOf = async (
    subjectId: string,
    fileId: string,
    from: Partial<OrganizationActionContext>,
  ) => {
    const result = await callOrganizationAction(
      {
        caller: {
          kind: "person",
          accountId,
          subjectId,
          access: {
            preset: "full",
            permissions: organizationAccessPresetPermissions("full"),
            workspaceScope: { kind: "all" },
          },
        },
        origin: "http://opengeni.test",
        dispatch: async (request) => await app.fetch(request),
        ...from,
      },
      { id: "deleteFile", pathParameters: { workspaceId, fileId }, query: {} },
    );
    return (result.content[0] as { text: string }).text;
  };
  /** A finished file, published to Artifacts, whose bytes are in storage. */
  const file = async (privateTo: string | null = null) => {
    const id = crypto.randomUUID();
    const key = `workspaces/${workspaceId}/files/${id}/original/report.pdf`;
    await admin`insert into files (id, account_id, workspace_id, status, filename, safe_filename,
        content_type, size_bytes, sha256, bucket, object_key, private_owner_subject_ids, owner_subject_id)
      values (${id}, ${accountId}, ${workspaceId}, 'ready', 'report.pdf', 'report.pdf',
        'application/pdf', 4, ${"a".repeat(64)}, ${BUCKET}, ${key}, ${privateTo ? [privateTo] : null},
        ${privateTo})`;
    await admin`insert into opengeni_private.sandbox_file_publications (account_id, workspace_id, file_id)
      values (${accountId}, ${workspaceId}, ${id})`;
    stored.add(key);
    return { id, key };
  };
  /** A live agent turn in a shared chat the owner started. */
  const agent = async (): Promise<AccessGrant> => {
    const session = await createSession(client.db, {
      accountId,
      workspaceId,
      initialMessage: "Tidy up",
      model: "test-model",
      resources: [],
      metadata: {},
      reasoningEffort: "medium",
      latencyMode: "standard",
      sandboxBackend: "none",
      createdBy: { kind: "subject", subjectId: owner },
      createdByContext: {},
    });
    const started = await initializeSessionStartAtomically(client.db, {
      accountId,
      workspaceId,
      sessionId: session.id,
      reasoningEffortFallback: "low",
      createdEventPayload: {},
      goal: null,
    });
    if (!started.turn) throw new Error("no initial turn");
    const attemptId = crypto.randomUUID();
    const claimed = await claimSessionWorkForAttempt(client.db, workspaceId, {
      sessionId: session.id,
      workflowId: `session-${session.id}`,
      workflowRunId: crypto.randomUUID(),
      attemptId,
      dispatchId: crypto.randomUUID(),
      trigger: { kind: "next" },
    });
    if (claimed.action !== "claimed") throw new Error("turn not claimed");
    return {
      accountId,
      workspaceId,
      subjectId: "worker:file-delete",
      principalKind: "agent_attempt",
      permissions: everything,
      metadata: {
        sessionId: session.id,
        turnId: claimed.turn.id,
        attemptId,
        executionGeneration: claimed.turn.executionGeneration,
      },
    } as AccessGrant;
  };
  const exists = async (id: string) =>
    (await admin`select 1 from files where id = ${id}`).length === 1;
  const deletable = async (grant: AccessGrant) => {
    const response = await call(grant, "GET", "/artifact-catalog?limit=100");
    expect(response.status, await response.clone().text()).toBe(200);
    const { items } = (await response.json()) as {
      items: { id: string; deletable?: boolean }[];
    };
    return Object.fromEntries(items.map((item) => [item.id, item.deletable ?? null]));
  };
  const drain = () =>
    drainWorkspaceDeletionCleanups({ db: client.db, settings, objectStorage } as Parameters<
      typeof drainWorkspaceDeletionCleanups
    >[0]);
  return {
    owner,
    member,
    administrator,
    call,
    asAgentOf,
    grantOf,
    file,
    agent,
    exists,
    deletable,
    drain,
    stored,
  };
}

const answer = async (response: Response) => {
  const { error } = (await response.json()) as {
    error: { code: string; message: string; details?: Record<string, unknown> };
  };
  // The request's own reference is left out: it differs every time.
  const { code, message, details } = error;
  return { status: response.status, code, message, details };
};

test("a deleted file leaves the list, its link and object storage", async () => {
  const f = await fixture();
  const [gone, kept] = [await f.file(), await f.file()];
  const response = await f.call(f.grantOf(f.member), "DELETE", `/files/${gone.id}`);
  expect(response.status, await response.clone().text()).toBe(200);
  expect(await response.json()).toEqual({ deleted: true });

  // The bytes go after the commit, with the pass that retries what fails.
  expect(f.stored).toEqual(new Set([gone.key, kept.key]));
  await f.drain();
  expect(f.stored).toEqual(new Set([kept.key]));

  expect(await f.deletable(f.grantOf(f.member))).toEqual({ [kept.id]: true });
  // A chat that links to it is told that it was deleted.
  for (const suffix of ["", "/content"]) {
    const link = await f.call(f.grantOf(f.member), "GET", `/artifacts/${gone.id}${suffix}`);
    expect(link.status).toBe(404);
    expect(await link.json()).toEqual({ artifactId: gone.id, available: false, reason: "deleted" });
  }
  const again = await f.call(f.grantOf(f.member), "DELETE", `/files/${gone.id}`);
  expect(again.status).toBe(404);
}, 180_000);

test("nobody is offered it while the database withholds it", async () => {
  const f = await fixture();
  const file = await f.file();
  await allow(false);
  try {
    expect(await f.deletable(f.grantOf(f.member))).toEqual({ [file.id]: null });
    expect(
      await answer(await f.call(f.grantOf(f.member), "DELETE", `/files/${file.id}`)),
    ).toMatchObject({ status: 409, details: { code: "file_deletion_not_available" } });
    expect(await f.exists(file.id)).toBe(true);
  } finally {
    await allow(true);
  }
}, 180_000);

test("only its owner deletes an Only me file, and to others it is missing", async () => {
  const f = await fixture();
  const file = await f.file(f.owner);
  const admin = f.grantOf(f.administrator, [...everything, "workspace:admin", "members:manage"]);
  for (const other of [f.grantOf(f.member), admin]) {
    const hidden = await answer(await f.call(other, "DELETE", `/files/${file.id}`));
    const missing = await answer(await f.call(other, "DELETE", `/files/${crypto.randomUUID()}`));
    expect(hidden.status).toBe(404);
    expect(hidden).toEqual(missing);
    expect(await f.deletable(other)).toEqual({});
  }
  expect(await f.exists(file.id)).toBe(true);
  expect(await f.deletable(f.grantOf(f.owner))).toEqual({ [file.id]: true });
  expect((await f.call(f.grantOf(f.owner), "DELETE", `/files/${file.id}`)).status).toBe(200);
  expect(await f.exists(file.id)).toBe(false);
}, 180_000);

test("a shared file needs the permission Delete on a document needs", async () => {
  const f = await fixture();
  const file = await f.file();
  const reader = f.grantOf(f.member, ["workspace:read", "files:read", "files:upload"]);
  expect((await f.call(reader, "DELETE", `/files/${file.id}`)).status).toBe(403);
  expect(await f.deletable(reader)).toEqual({ [file.id]: null });
  expect(await f.exists(file.id)).toBe(true);
}, 180_000);

test("an agent acting as a person deletes what that person can, and nothing else", async () => {
  const f = await fixture();
  const inChat = { personInChat: true };
  const connected = {
    outsideAgent: { connectionId: crypto.randomUUID(), appData: "manager" as const },
  };
  for (const from of [inChat, connected]) {
    const [everyones, own, used] = [await f.file(), await f.file(f.owner), await f.file()];
    const chat = await f.agent();
    await shared.admin`update sessions set resources = ${shared.admin.json([
      { kind: "file", fileId: used.id },
    ])} where id = ${String(chat.metadata!.sessionId)}`;

    // Someone else's Only me file answers like a missing one.
    const hidden = await f.asAgentOf(f.member, own.id, from);
    expect(JSON.parse(hidden)).toMatchObject({ status: 404 });
    expect(await f.exists(own.id)).toBe(true);
    const inUse = await f.asAgentOf(f.owner, used.id, from);
    expect(JSON.parse(inUse)).toMatchObject({ status: 409 });
    expect(inUse).toContain("Something still uses this file");
    expect(await f.exists(used.id)).toBe(true);

    for (const file of [everyones, own]) {
      expect(JSON.parse(await f.asAgentOf(f.owner, file.id, from))).toEqual({
        status: 200,
        body: { deleted: true },
      });
      expect(await f.exists(file.id)).toBe(false);
    }
  }
}, 180_000);

test("an agent can't delete a file on its own", async () => {
  const f = await fixture();
  const file = await f.file();
  const agent = await f.agent();
  // The agent can read the file, so the refusal isn't about its turn.
  expect(await f.deletable(agent)).toEqual({ [file.id]: null });
  const refused = await answer(await f.call(agent, "DELETE", `/files/${file.id}`));
  expect(refused).toMatchObject({ status: 403 });
  expect(await f.exists(file.id)).toBe(true);
}, 180_000);

test("a file in use is kept, and the person is told why", async () => {
  const f = await fixture();
  const [used, upload] = [await f.file(), await f.file()];
  const chat = await f.agent();
  await shared.admin`update sessions set resources = ${shared.admin.json([
    { kind: "file", fileId: used.id },
  ])} where id = ${String(chat.metadata!.sessionId)}`;
  await shared.admin`delete from opengeni_private.sandbox_file_publications where file_id = ${upload.id}`;
  expect(
    await answer(await f.call(f.grantOf(f.member), "DELETE", `/files/${used.id}`)),
  ).toMatchObject({ status: 409, details: { code: "file_in_use" } });
  expect(
    await answer(await f.call(f.grantOf(f.member), "DELETE", `/files/${upload.id}`)),
  ).toMatchObject({ status: 409, details: { code: "file_not_deletable" } });
  await f.drain();
  expect(f.stored).toEqual(new Set([used.key, upload.key]));
}, 180_000);
