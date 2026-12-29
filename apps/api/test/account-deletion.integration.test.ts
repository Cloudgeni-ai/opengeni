import { afterAll, beforeAll, expect, test } from "bun:test";
import { createHash, randomBytes } from "node:crypto";
import type { ApiRouteDeps, ManagedEmailMessage } from "@opengeni/core";
import { dbSearchPath } from "@opengeni/config";
import { AccountDeletionPreview, StartAccountDeletionResponse } from "@opengeni/contracts";
import {
  acceptOrganizationInvitation,
  accountDeletionWork,
  claimOrganizationRetentionDeletion,
  completeOrganizationRetentionDeletion,
  createConnection,
  createDb,
  createOrganizationInvitation,
  createSession,
  completeSelfServiceOrganizationSetup,
  ensureWorkspaceByExternalIdentity,
  failOrganizationRetentionDeletion,
  finalizeOrganizationRetentionDeletion,
  findEntraSsoPolicyForEmail,
  linkProviderVault,
  listOrganizationRetentionDeletionObjects,
  previewOrganizationRetentionDeletions,
  recordOrganizationRetentionObjectDeleted,
  saveEntraSsoConnection,
  startAccountDeletion,
  updateEntraSsoConnection,
  updateOrganizationMember,
  upsertBillingCustomer,
  withRlsContext,
  type DbClient,
} from "@opengeni/db";
import { enqueueSessionTurnForTest } from "@opengeni/db/session-turn-fixtures";
import {
  getCanonicalHumanIdentityProjection,
  synchronizeCanonicalHumanLoginBindings,
} from "@opengeni/db/canonical-human-identities";
import { MemoryEventBus } from "@opengeni/testing/fakes";
import { testSettings } from "@opengeni/testing/settings";
import {
  acquireRestrictedRuntimeTestDatabase,
  type RestrictedRuntimeTestDatabase,
} from "@opengeni/testing/shared-pg";
import { z } from "zod";
import { sql } from "drizzle-orm";
import { createApp } from "../src/app";
import { createManagedAuth, hashManagedAuthPassword } from "../src/auth/managed-auth";
import { createBetterAuthSessionAdapter } from "../src/auth/managed-auth-session-adapter";
import { dropSiteSqlDatabases } from "../src/site-sql/manage";
import { getOrCreateStripeCustomer } from "../src/routes/billing-stripe";
import { runOrganizationRetentionSweep } from "../src/sweep-organization-retention";

let shared: RestrictedRuntimeTestDatabase;
let client: DbClient;
const origin = "http://opengeni.test";
const path = "/v1/me/account-deletion";

beforeAll(async () => {
  const fixture = await acquireRestrictedRuntimeTestDatabase("account-deletion-api");
  if (!fixture) throw new Error("Account deletion integration requires PostgreSQL");
  shared = fixture;
  client = createDb(shared.appUrl, { rlsStrategy: "force", searchPath: shared.schema });
}, 180_000);

afterAll(async () => {
  await client?.close();
  await shared?.release();
}, 180_000);

function runtime(overrides: Parameters<typeof testSettings>[0] = {}, routeDb = client.db) {
  const sent: ManagedEmailMessage[] = [];
  const deletedKeys: string[] = [];
  let sharedDeleteFailure = true;
  const authDatabaseUrl = new URL(shared.appUrl);
  authDatabaseUrl.searchParams.set(
    "options",
    `-c search_path=${dbSearchPath({ dbSchema: shared.schema })}`,
  );
  const settings = testSettings({
    productAccessMode: "managed",
    managedAuthSessionSetMode: "legacy",
    publicBaseUrl: origin,
    databaseUrl: authDatabaseUrl.toString(),
    dbSchema: shared.schema,
    betterAuthSecret: "account-deletion-test-secret-at-least-32-bytes",
    ...overrides,
  });
  const transport = {
    sender: "auth@example.test",
    idempotency: { scope: "test:account-deletion", retentionSeconds: 86_400 },
    send: async (message: ManagedEmailMessage) => {
      sent.push(message);
      return { status: "sent" as const, providerMessageId: "deleted" };
    },
  };
  const auth = createManagedAuth(settings, client.db, transport)!;
  const adapter = createBetterAuthSessionAdapter(auth, client.db);
  const app = createApp({
    settings,
    db: routeDb,
    managedAuth: auth,
    managedAuthSessionAdapter: adapter,
    managedEmailTransport: transport,
    bus: new MemoryEventBus(),
    workflowClient: { startAccountDeletion: async () => {} } as never,
    objectStorage: {
      bucket: "test-account-deletion",
      deleteObject: async (key: string) => {
        if (key === "shared-key" && sharedDeleteFailure) {
          sharedDeleteFailure = false;
          throw new Error("Simulated object storage outage");
        }
        deletedKeys.push(key);
      },
    } as never,
  });
  return { app, adapter, sent, deletedKeys };
}

async function human(
  rt: ReturnType<typeof runtime>,
  {
    apple = false,
    relay = false,
    provider = "credential",
    domain = "example.test",
    tenantId = null as string | null,
  } = {},
) {
  const userId = crypto.randomUUID();
  const email = `${userId}@${relay ? "privaterelay.appleid.com" : domain}`;
  await shared.admin`insert into auth_users(id,name,email,email_verified,image) values(${userId},'Example Human',${email},true,'https://example.test/avatar')`;
  const org = await completeSelfServiceOrganizationSetup(client.db, {
    authUserId: userId,
    actorSubjectId: `user:${userId}`,
    organizationName: "Example Organization",
    operationId: crypto.randomUUID(),
    requestFingerprint: "a".repeat(64),
  });
  const organizationId = org.organizationId;
  expect(organizationId).toBeTruthy();
  await shared.admin`insert into auth_identities(id,user_id,provider_id,account_id) values(${crypto.randomUUID()},${userId},${provider},${tenantId ? `${tenantId}:${crypto.randomUUID()}` : userId})`;
  if (apple) {
    await shared.admin`insert into auth_identities(id,user_id,provider_id,account_id)
      values(${crypto.randomUUID()},${userId},'apple',${crypto.randomUUID()})`;
  }
  await synchronizeCanonicalHumanLoginBindings(client.db, userId);
  const projection = await getCanonicalHumanIdentityProjection(client.db, userId);
  const binding = projection.loginBindings.find((item) => item.providerId === provider)!;
  async function newSession() {
    const token = randomBytes(24).toString("hex");
    const sessionId = crypto.randomUUID();
    await shared.admin`insert into auth_sessions(id,user_id,token,expires_at,identity_id,identity_revision,auth_revision,login_binding_id,login_binding_revision,microsoft_tenant_id)
      values(${sessionId},${userId},${token},now()+interval '1 hour',${projection.activeIdentity.id},${projection.activeIdentity.identityRevision},${projection.activeIdentity.authRevision},${binding.id},${binding.revision},${tenantId})`;
    return { sessionId, token };
  }
  const browser = await newSession();
  const native = await newSession();
  const cookie = (
    await rt.adapter.createLegacySelectedSessionCookies({ token: browser.token } as never, null)
  )
    .map((value) => value.split(";", 1)[0])
    .join("; ");
  return {
    userId,
    email,
    organizationId,
    personalWorkspaceId: org.personalWorkspaceId,
    cookie,
    native,
    browser,
    newSession,
  };
}

function request(
  rt: ReturnType<typeof runtime>,
  headers: Record<string, string>,
  operationId?: string,
) {
  return rt.app.request(
    path,
    operationId
      ? {
          method: "POST",
          headers: {
            ...headers,
            ...(headers.cookie ? { origin, "sec-fetch-site": "same-origin" } : {}),
            "content-type": "application/json",
          },
          body: JSON.stringify({ confirm: "DELETE", operationId }),
        }
      : { headers },
  );
}

test("the first release refuses account deletion before execution grants", async () => {
  const rt = runtime();
  const person = await human(rt);
  const browser = { cookie: person.cookie };
  await shared.admin`REVOKE EXECUTE ON FUNCTION opengeni_private.account_deletion_user_v1(text,jsonb), opengeni_private.account_deletion_work_v1(text,jsonb) FROM opengeni_app`;
  try {
    for (const response of [
      await request(rt, browser),
      await request(rt, browser, crypto.randomUUID()),
    ]) {
      expect(response.status).toBe(503);
      expect(await response.json()).toMatchObject({
        error: { details: { code: "ACCOUNT_DELETION_UNAVAILABLE" } },
      });
    }
    expect(
      await shared.admin`select id from account_deletion_requests where auth_user_id=${person.userId}`,
    ).toHaveLength(0);
    expect(
      await shared.admin`select id from auth_sessions where user_id=${person.userId}`,
    ).toHaveLength(2);
  } finally {
    await shared.admin`GRANT EXECUTE ON FUNCTION opengeni_private.account_deletion_user_v1(text,jsonb), opengeni_private.account_deletion_work_v1(text,jsonb) TO opengeni_app`;
  }
});

test("normal file CRUD still works under FORCE RLS and the runtime cannot forge a private inventory scope", async () => {
  const person = await human(runtime());
  const scope = { accountId: person.organizationId, workspaceId: person.personalWorkspaceId };
  const [hidden] =
    await shared.admin`insert into files(account_id,workspace_id,filename,safe_filename,status,content_type,size_bytes,bucket,object_key,private_owner_subject_ids)
    values(${scope.accountId},${scope.workspaceId},'private.txt','private.txt','available','text/plain',1,'test-account-deletion','private-key',ARRAY[${`user:${person.userId}`}]) returning id`;
  await withRlsContext(client.db, scope, async (tx) => {
    const [posture] = await tx.execute(
      sql`select current_user as role, row_security_active('files') as forced`,
    );
    expect(posture).toMatchObject({ role: "opengeni_app", forced: true });
    const [file] =
      await tx.execute(sql`insert into files(account_id,workspace_id,filename,safe_filename,status,content_type,size_bytes,bucket,object_key)
      values(${scope.accountId},${scope.workspaceId},'ordinary.txt','ordinary.txt','available','text/plain',1,'test-account-deletion','ordinary-key') returning id`);
    expect(file?.id).toBeTruthy();
    const objectId = String(file!.id);
    expect(await tx.execute(sql`select id from files where id=${objectId}`)).toMatchObject([
      { id: objectId },
    ]);
    expect(
      await tx.execute(sql`update files set size_bytes=2 where id=${objectId} returning id`),
    ).toMatchObject([{ id: objectId }]);
    await tx.execute(
      sql`select set_config('opengeni.account_deletion_file_inventory', ${scope.workspaceId}, true)`,
    );
    expect(await tx.execute(sql`select id from files where id=${String(hidden!.id)}`)).toHaveLength(
      0,
    );
    expect(
      await tx.execute(sql`delete from files where id=${objectId} returning id`),
    ).toMatchObject([{ id: objectId }]);
  });
});

test("cookie and native preview; admission is idempotent, revokes all sessions and erases a sole-member organization", async () => {
  const rt = runtime();
  const person = await human(rt);
  const ownedVerification = crypto.randomUUID();
  const legacyVerification = crypto.randomUUID();
  await shared.admin`insert into auth_verifications(id,identifier,value,expires_at) values
    (${ownedVerification},'managed-sign-in:test',${JSON.stringify({ authUserId: person.userId })},now()+interval '1 hour'),
    (${legacyVerification},'managed-sign-in:old',${String.raw`{"value":"\u0000"}`},now()+interval '1 hour')`;
  const [catalog] =
    await shared.admin`select to_regclass('ai_processing_consents') is not null as consent`;
  if (catalog?.consent) {
    await shared.admin`insert into ai_processing_consents(auth_user_id,disclosure_version,disclosure,platform,withdrawn_at)
      values (${person.userId},${"a".repeat(64)},'{}','ios',null),
        (${person.userId},${"b".repeat(64)},'{}','ios',clock_timestamp() + interval '1 second')`;
  }
  const { workspace } = await ensureWorkspaceByExternalIdentity(client.db, {
    accountId: person.organizationId,
    name: "Shared",
    externalSource: "test:account-closure",
    externalId: crypto.randomUUID(),
  });
  const serviceSession = await createSession(client.db, {
    accountId: person.organizationId,
    workspaceId: workspace.id,
    initialMessage: "Pending service work",
    resources: [],
    model: "test-model",
    reasoningEffort: "medium",
    latencyMode: "standard",
    sandboxBackend: "none",
  });
  await enqueueSessionTurnForTest(client.db, {
    accountId: person.organizationId,
    workspaceId: workspace.id,
    sessionId: serviceSession.id,
    triggerEventId: crypto.randomUUID(),
    temporalWorkflowId: `session-${serviceSession.id}`,
    source: "user",
    prompt: "Pending service work",
    resources: [],
    tools: [],
    model: "test-model",
    reasoningEffort: "medium",
    latencyMode: "standard",
    sandboxBackend: "none",
    metadata: {},
    initiator: { kind: "service", subjectId: "service:account-deletion-test" },
  });
  expect(
    (await shared.admin`select status from sessions where id=${serviceSession.id}`)[0]?.status,
  ).toBe("queued");
  const [schedule] =
    await shared.admin`insert into scheduled_tasks (account_id,workspace_id,name,schedule,temporal_schedule_id,agent_config)
    values (${person.organizationId},${workspace.id},'Test schedule','{"type":"interval","everySeconds":60}',${crypto.randomUUID()},'{}') returning id`;
  const [source] =
    await shared.admin`insert into event_sources (account_id,workspace_id,name,kind,visibility,external_key,created_by_subject_id)
    values (${person.organizationId},${workspace.id},'Test source','github','workspace','test-account-deletion','service:account-deletion-test') returning id`;
  const [trigger] =
    await shared.admin`insert into event_triggers (account_id,workspace_id,task_id,source_id,position,event_types)
    values (${person.organizationId},${workspace.id},${schedule!.id},${source!.id},0,ARRAY['opened']) returning id`;
  for (const [workspaceId, key] of [
    [person.personalWorkspaceId, "personal-key"],
    [workspace.id, "shared-key"],
  ] as const) {
    await shared.admin`insert into files (account_id,workspace_id,filename,safe_filename,status,content_type,size_bytes,bucket,object_key)
      values (${person.organizationId},${workspaceId},'sample.txt','sample.txt','available','text/plain',10,'test-account-deletion',${key})`;
    const [site] =
      await shared.admin`insert into workspace_artifacts (account_id,workspace_id,slug,title,created_by_subject_id)
      values (${person.organizationId},${workspaceId},'delete-test','Test site',${`user:${person.userId}`}) returning id`;
    await shared.admin`insert into site_data_files (account_id,workspace_id,site_id,name,content_type,size_bytes,sha256,object_key,scope,owner_principal,created_by)
      values (${person.organizationId},${workspaceId},${site!.id},'sample.txt','text/plain',10,${"a".repeat(64)},${`site-${key}`},'shared','test','test')`;
    const recordingId = crypto.randomUUID();
    await shared.admin`insert into recordings (id,account_id,workspace_id,owner_subject_id,title)
      values (${recordingId},${person.organizationId},${workspaceId},${`user:${person.userId}`},'A meeting')`;
    await shared.admin`insert into recording_images (account_id,workspace_id,recording_id,id,position_milliseconds,captured_at,source,mime_type,byte_length,sha256,object_key,state,uploaded_at,created_by_subject_id)
      values (${person.organizationId},${workspaceId},${recordingId},${crypto.randomUUID()},1000,now(),'camera','image/jpeg',10,${"a".repeat(64)},${`image-${key}`},'uploaded',now(),${`user:${person.userId}`})`;
    const artifactId = randomBytes(16).toString("hex");
    const stateHash = `sha256:${"a".repeat(64)}`;
    await shared.admin.begin(async (tx) => {
      // Fixture only: create small representative rows without invoking the
      // native document kernel. Erasure uses the real gates and constraints.
      await tx`set local session_replication_role = replica`;
      await tx`insert into editable_artifacts (account_id, workspace_id, id, modality, title, authorization_revision, state_hash, created_by_subject_id)
        values (${person.organizationId},${workspaceId},${artifactId},'document','An editable document',1,${stateHash},${`user:${person.userId}`})`;
      await tx`insert into editable_artifact_sequence_checkpoints (account_id, workspace_id, artifact_id, modality, head_sequence, native_revision, state_hash)
        values (${person.organizationId},${workspaceId},${artifactId},'document',0,0,${stateHash})`;
    });
  }
  const browser = { cookie: person.cookie };
  const native = { authorization: `Bearer ogapp_${person.native.token}` };
  const preview = await request(rt, browser);
  expect(preview.status).toBe(200);
  expect(AccountDeletionPreview.parse(await preview.json()).closeOrganizations).toMatchObject([
    { organizationId: person.organizationId },
  ]);
  expect((await request(rt, native)).status).toBe(200);
  expect((await request(rt, { authorization: "Bearer personal-api-key" })).status).toBe(401);
  expect(
    (
      await rt.app.request(path, {
        method: "POST",
        headers: {
          ...browser,
          origin: "https://other.example.test",
          "sec-fetch-site": "cross-site",
          "content-type": "application/json",
        },
        body: JSON.stringify({ confirm: "DELETE", operationId: crypto.randomUUID() }),
      })
    ).status,
  ).toBe(403);
  const operationId = crypto.randomUUID();
  const started = await request(rt, native, operationId);
  expect(started.status).toBe(202);
  const { request: receipt } = StartAccountDeletionResponse.parse(await started.json());
  expect(
    (await shared.admin`select status from scheduled_tasks where id=${schedule!.id}`)[0]?.status,
  ).toBe("paused");
  expect(
    (await shared.admin`select status from event_triggers where id=${trigger!.id}`)[0]?.status,
  ).toBe("disabled");
  const replay = await startAccountDeletion(client.db, {
    authUserId: person.userId,
    authSessionId: person.native.sessionId,
    operationId,
  });
  expect(replay.request).toEqual(receipt);
  expect((await request(rt, native, operationId)).status).toBe(401);
  expect((await request(rt, browser)).status).toBe(401);
  await expect(person.newSession()).rejects.toThrow("account is being deleted");
  const ticket = await accountDeletionWork(
    client.db,
    "ticket",
    { requestId: receipt.id },
    z.uuid(),
  );
  let retriedStorage = false;
  for (let i = 0; i < 24; i++) {
    const response = await rt.app.request(`/_og/internal/account-deletion/${receipt.id}`, {
      method: "POST",
      headers: { authorization: `Bearer ${ticket}` },
    });
    expect(response.status).toBe(200);
    const step = z
      .object({ done: z.boolean(), waitMs: z.number().optional() })
      .parse(await response.json());
    if (step.done) break;
    if (step.waitMs) {
      const [state] =
        await shared.admin`select status,blocked_step,progress from account_deletion_requests where id = ${receipt.id}`;
      if (!retriedStorage && state?.blocked_step === `workspace_cleanup:${workspace.id}`) {
        retriedStorage = true;
        expect(state.status).toBe("blocked");
        expect(rt.sent).toHaveLength(0);
        continue;
      }
      throw new Error(`Deletion did not advance: ${JSON.stringify(state)}`);
    }
  }
  const [erased] =
    await shared.admin`select u.name,u.email,u.image,r.status,r.email as receipt_email,
    (select count(*)::int from auth_identities where user_id=u.id) as login_methods,
    (select count(*)::int from workspaces where account_id=${person.organizationId}) as workspaces
    from auth_users u join account_deletion_requests r on r.auth_user_id=u.id where u.id=${person.userId}`;
  expect(erased).toEqual({
    name: "Deleted account",
    email: `deleted-${receipt.id}@account.invalid`,
    image: null,
    status: "completed",
    receipt_email: null,
    login_methods: 0,
    workspaces: 0,
  });
  expect(rt.sent).toMatchObject([{ kind: "account_deletion_completed", to: person.email }]);
  expect(
    await shared.admin`select id from auth_verifications where id in (${ownedVerification},${legacyVerification})`,
  ).toEqual([{ id: legacyVerification }]);
  if (catalog?.consent) {
    expect(
      await shared.admin`select id from ai_processing_consents where auth_user_id = ${person.userId}`,
    ).toHaveLength(0);
  }
  expect(rt.deletedKeys.sort()).toEqual([
    "image-personal-key",
    "image-shared-key",
    "personal-key",
    "shared-key",
    "site-personal-key",
    "site-shared-key",
  ]);
  expect(retriedStorage).toBe(true);
}, 90_000);

test("closing an organization erases every stored object, and none another organization still uses", async () => {
  const rt = runtime();
  const person = await human(rt);
  const other = await human(rt);
  // Its Personal workspaces go the way of the retention deletion instead.
  const { workspace } = await ensureWorkspaceByExternalIdentity(client.db, {
    accountId: person.organizationId,
    name: "Shared",
    externalSource: "test:account-closure",
    externalId: crypto.randomUUID(),
  });
  const scope = { accountId: person.organizationId, workspaceId: workspace.id };
  const otherScope = { accountId: other.organizationId, workspaceId: other.personalWorkspaceId };
  const prefix = `workspaces/${scope.workspaceId}`;
  const [asset, server] = ["b".repeat(64), "c".repeat(64)];
  const feedbackKey = `feedback/${scope.accountId}/${scope.workspaceId}/${crypto.randomUUID()}`;
  const stateHash = `sha256:${"a".repeat(64)}`;
  // Named by content alone, so two organizations can read one stored object.
  const editable = (key: string, on: typeof scope) =>
    shared.admin.begin(async (tx) => {
      const id = randomBytes(16).toString("hex");
      await tx`set local session_replication_role = replica`;
      await tx`insert into editable_artifacts (account_id,workspace_id,id,modality,title,authorization_revision,state_hash,created_by_subject_id)
        values (${on.accountId},${on.workspaceId},${id},'document','Draft',1,${stateHash},'test')`;
      await tx`insert into editable_artifact_sequence_checkpoints (account_id,workspace_id,artifact_id,modality,head_sequence,native_revision,state_hash)
        values (${on.accountId},${on.workspaceId},${id},'document',0,0,${stateHash})`;
      await tx`insert into editable_artifact_blob_refs (account_id,workspace_id,artifact_id,id,kind,object_reference,byte_size,content_hash,mime_type)
        values (${on.accountId},${on.workspaceId},${id},${randomBytes(16).toString("hex")},'snapshot',${key},1,${stateHash},'application/json')`;
    });
  await editable("editable-own", scope);
  await editable("editable-shared", scope);
  await editable("editable-shared", otherScope);
  await editable("editable-again", scope);
  await shared.admin.begin(async (tx) => {
    await tx`set local session_replication_role = replica`;
    const app = crypto.randomUUID();
    await tx`insert into workspace_artifacts (id,account_id,workspace_id,slug,title,created_by_subject_id)
      values (${app},${scope.accountId},${scope.workspaceId},'app','App','test')`;
    await tx`insert into workspace_artifact_versions (account_id,workspace_id,artifact_id,revision,content_key,size_bytes,source_key,source_size_bytes,operation_key,created_by_subject_id,asset_manifest,server_manifest)
      values (${scope.accountId},${scope.workspaceId},${app},1,'app-page',1,'app-source',1,${crypto.randomUUID()},'test',${tx.json({ files: [{ path: "a.js", sha256: asset }] })},${tx.json({ files: [{ path: "s.js", sha256: server }] })})`;
  });
  const chat = await createSession(client.db, {
    accountId: scope.accountId,
    workspaceId: scope.workspaceId,
    initialMessage: "Private work",
    resources: [],
    model: "test-model",
    reasoningEffort: "medium",
    latencyMode: "standard",
    sandboxBackend: "none",
  });
  await shared.admin.begin(async (tx) => {
    await tx`set local session_replication_role = replica`;
    await tx`update sessions set visibility='user_private', owner_subject_id=${`user:${person.userId}`},
      owner_organization_membership_id=(select id from organization_memberships where account_id=${scope.accountId} and subject_id=${`user:${person.userId}`}) where id=${chat.id}`;
    await tx`insert into workspace_captures (account_id,workspace_id,session_id,revision,lease_epoch,manifest_key,tree_index_key,blob_keys)
      values (${scope.accountId},${scope.workspaceId},${chat.id},1,1,'private-manifest','private-tree',${tx.json(["private-blob"])})`;
    await tx`insert into feedback_submissions (account_id,workspace_id,subject_id,idempotency_key,session_id,sentiment,screenshots)
      values (${scope.accountId},${scope.workspaceId},'user:somebody-else',${crypto.randomUUID()},${chat.id},'negative',${tx.json([{ objectKey: feedbackKey }])})`;
  });
  const started = await request(rt, { cookie: person.cookie }, crypto.randomUUID());
  expect(started.status).toBe(202);
  const { request: receipt } = StartAccountDeletionResponse.parse(await started.json());
  const ticket = await accountDeletionWork(
    client.db,
    "ticket",
    { requestId: receipt.id },
    z.uuid(),
  );
  let storedAgain = false;
  for (let index = 0; index < 24; index++) {
    const [state] =
      await shared.admin`select status, workspace_cleanup::text as cleanup from account_deletion_requests where id=${receipt.id}`;
    if (state?.status === "completed") break;
    // The other organization stores the same document between the moment the
    // list was frozen and the moment its objects are deleted.
    if (!storedAgain && state?.cleanup.includes("editable-again")) {
      storedAgain = true;
      expect(state.cleanup).not.toContain("editable-shared");
      await editable("editable-again", otherScope);
    }
    const step = await rt.app.request(`/_og/internal/account-deletion/${receipt.id}`, {
      method: "POST",
      headers: { authorization: `Bearer ${ticket}` },
    });
    expect(step.status).toBe(200);
  }
  expect(storedAgain).toBe(true);
  expect(
    (await shared.admin`select status from account_deletion_requests where id=${receipt.id}`)[0]
      ?.status,
  ).toBe("completed");
  expect(rt.deletedKeys.sort()).toEqual(
    [
      "app-page",
      "app-source",
      "editable-own",
      feedbackKey,
      "private-blob",
      "private-manifest",
      "private-tree",
      `${prefix}/app-server-files/${server}`,
      `${prefix}/workspace-artifacts/assets/${asset}`,
    ].sort(),
  );
}, 90_000);

test("closing an organization takes the vaults linked through each of its workspaces", async () => {
  const rt = runtime();
  const person = await human(rt);
  const subjectId = `user:${person.userId}`;
  const accountId = person.organizationId;
  // The links live in the personal workspace. One team workspace has a lower id
  // than that one and the other a higher id, so either may be deleted first.
  for (const start of ["00000000", "ffffffff"]) {
    const workspaceId = `${start}${crypto.randomUUID().slice(8)}`;
    await shared.admin`insert into workspaces (id,account_id,name) values (${workspaceId},${accountId},'Team')`;
    await shared.admin`insert into workspace_inference_controls (workspace_id,account_id) values (${workspaceId},${accountId})`;
    await shared.admin`insert into workspace_memberships (account_id,workspace_id,subject_id,role,permissions)
      values (${accountId},${workspaceId},${subjectId},'owner','["workspace:admin"]'::jsonb)`;
    const connection = await createConnection(client.db, {
      accountId,
      workspaceId,
      subjectId,
      providerDomain: "1password.com",
      kind: "api_key",
      credentialEncrypted: "sealed",
      grantedScopes: [],
      expiresAt: null,
      metadata: { credentialRole: "onepassword_service_account" },
      createdBySubjectId: subjectId,
    });
    await linkProviderVault(
      client.db,
      { kind: "subject", accountId, workspaceId, subjectId },
      {
        ownerKind: "user",
        name: `Mine ${start}`,
        source: "onepassword",
        providerConnectionId: connection.id,
        providerVaultRef: "ref",
        mode: "read_only",
      },
    );
  }
  const linked = async () =>
    (
      await shared.admin`select workspace_id from vaults
        where account_id=${accountId} and provider_connection_id is not null`
    ).map((row) => row.workspace_id);
  expect(await linked()).toEqual([person.personalWorkspaceId, person.personalWorkspaceId]);
  const started = await request(rt, { cookie: person.cookie }, crypto.randomUUID());
  expect(started.status).toBe(202);
  const { request: receipt } = StartAccountDeletionResponse.parse(await started.json());
  const ticket = await accountDeletionWork(
    client.db,
    "ticket",
    { requestId: receipt.id },
    z.uuid(),
  );
  const status = async () =>
    (await shared.admin`select status from account_deletion_requests where id=${receipt.id}`)[0]
      ?.status;
  for (let index = 0; index < 24 && (await status()) !== "completed"; index++) {
    const step = await rt.app.request(`/_og/internal/account-deletion/${receipt.id}`, {
      method: "POST",
      headers: { authorization: `Bearer ${ticket}` },
    });
    expect(step.status).toBe(200);
  }
  expect(await status()).toBe("completed");
  expect(await linked()).toEqual([]);
  expect(await shared.admin`select id from connections where account_id=${accountId}`).toHaveLength(
    0,
  );
}, 90_000);

test("linked Apple credentials stay intact if revocation cannot run", async () => {
  const rt = runtime();
  const person = await human(rt, { apple: true, relay: true });
  const started = await request(rt, { cookie: person.cookie }, crypto.randomUUID());
  expect(started.status).toBe(202);
  const { request: receipt } = StartAccountDeletionResponse.parse(await started.json());
  const ticket = await accountDeletionWork(
    client.db,
    "ticket",
    { requestId: receipt.id },
    z.uuid(),
  );
  let paused = false;
  for (let step = 0; step < 12 && !paused; step++) {
    const response = await rt.app.request(`/_og/internal/account-deletion/${receipt.id}`, {
      method: "POST",
      headers: { authorization: `Bearer ${ticket}` },
    });
    paused = ((await response.json()) as { waitMs?: number }).waitMs === 300_000;
  }
  expect(paused).toBe(true);
  const [state] =
    await shared.admin`select status,blocked_step from account_deletion_requests where id = ${receipt.id}`;
  expect(state).toEqual({ status: "blocked", blocked_step: "apple" });
  const [identity] =
    await shared.admin`select provider_id from auth_identities where user_id = ${person.userId} and provider_id = 'apple'`;
  expect(identity).toEqual({ provider_id: "apple" });
  expect(
    await shared.admin`select id from workspaces where account_id=${person.organizationId}`,
  ).toHaveLength(0);
  expect(rt.sent).toMatchObject([{ to: person.email, subject: "Your Opengeni account deletion" }]);
  expect(rt.sent[0]?.text).toContain("We’re now removing your sign-in information");
}, 90_000);

test("closure inventories mode-specific Stripe customers and refuses to recreate their mappings", async () => {
  const rt = runtime({ stripeSecretKey: "sk_live_no_network_should_be_used" });
  const person = await human(rt);
  await upsertBillingCustomer(client.db, {
    accountId: person.organizationId,
    provider: "stripe:test",
    providerCustomerId: "cus_test_original",
  });
  const started = await request(rt, { cookie: person.cookie }, crypto.randomUUID());
  expect(started.status).toBe(202);
  const { request: receipt } = StartAccountDeletionResponse.parse(await started.json());
  const ticket = await accountDeletionWork(
    client.db,
    "ticket",
    { requestId: receipt.id },
    z.uuid(),
  );
  await upsertBillingCustomer(client.db, {
    accountId: person.organizationId,
    provider: "stripe:test",
    providerCustomerId: "cus_test_unexpected",
  });
  expect(
    await accountDeletionWork(
      client.db,
      "close_inventory",
      {
        requestId: receipt.id,
        ticket,
        organizationId: person.organizationId,
      },
      z.object({ stripeCustomers: z.array(z.object({ provider: z.string(), id: z.string() })) }),
    ),
  ).toEqual({
    stripeCustomers: [{ provider: "stripe:test", id: "cus_test_original" }],
  });
  let blocked = false;
  for (let step = 0; step < 12 && !blocked; step++) {
    const response = await rt.app.request(`/_og/internal/account-deletion/${receipt.id}`, {
      method: "POST",
      headers: { authorization: `Bearer ${ticket}` },
    });
    expect(response.status).toBe(200);
    blocked = ((await response.json()) as { done: boolean }).done;
  }
  expect(blocked).toBe(true);
  const [state] =
    await shared.admin`select status,blocked_reason,terminal_failure from account_deletion_requests where id = ${receipt.id}`;
  expect(state).toEqual({
    status: "blocked",
    blocked_reason: "stripe_mode_credentials_missing",
    terminal_failure: true,
  });
  const metrics = z.object({ blocked: z.number(), terminal: z.number(), overdue: z.number() });
  expect(
    (await shared.admin`select email from auth_users where id=${person.userId}`)[0]?.email,
  ).toBe(`deleted-${receipt.id}@account.invalid`);
  expect(rt.sent).toHaveLength(0);
  expect((await accountDeletionWork(client.db, "metrics", {}, metrics)).terminal).toBeGreaterThan(
    0,
  );
  const before = await accountDeletionWork(client.db, "due", {}, z.array(z.uuid()));
  expect(before).not.toContain(receipt.id);
  expect(
    await accountDeletionWork(
      client.db,
      "resume_blocked",
      { requestId: receipt.id, ticket },
      z.boolean(),
    ),
  ).toBe(true);
  expect(await accountDeletionWork(client.db, "due", {}, z.array(z.uuid()))).toContain(receipt.id);
}, 90_000);

test("sign-ins share the admission fence; the dispatcher rechecks even previously dispatched work", async () => {
  const rt = runtime();
  const person = await human(rt);
  await shared.admin.begin(async (tx) => {
    await tx`select pg_advisory_xact_lock_shared(hashtextextended(${`canonical-human-user:${person.userId}`}, 0))`;
    const signedIn = await person.newSession();
    expect(signedIn.sessionId).toBeTruthy();
  });
  const response = await request(rt, { cookie: person.cookie }, crypto.randomUUID());
  expect(response.status).toBe(202);
  const { request: receipt } = StartAccountDeletionResponse.parse(await response.json());
  await accountDeletionWork(client.db, "dispatched", { requestId: receipt.id }, z.null());
  await shared.admin`update account_deletion_requests set next_dispatch_check_at = now() - interval '1 second' where id = ${receipt.id}`;
  expect(await accountDeletionWork(client.db, "due", {}, z.array(z.uuid()))).toContain(receipt.id);
  expect(await accountDeletionWork(client.db, "due", {}, z.array(z.uuid()))).not.toContain(
    receipt.id,
  );
  const ticket = await accountDeletionWork(
    client.db,
    "ticket",
    { requestId: receipt.id },
    z.uuid(),
  );
  const [member] =
    await shared.admin`select id, personal_retention_until from organization_memberships
    where account_id=${person.organizationId} and subject_id=${`user:${person.userId}`}`;
  await shared.admin`insert into organization_user_retention_deletions(account_id,membership_id,retention_until,state,claim_operation_id,claim_expires_at)
    values(${person.organizationId},${member!.id},${member!.personal_retention_until},'claimed',${crypto.randomUUID()},now() + interval '10 minute')`;
  const advance = async () =>
    (
      await rt.app.request(`/_og/internal/account-deletion/${receipt.id}`, {
        method: "POST",
        headers: { authorization: `Bearer ${ticket}` },
      })
    ).json();
  const metrics = z.object({ terminal: z.number(), stalled: z.number() });
  const baseline = await accountDeletionWork(client.db, "metrics", {}, metrics);
  await shared.admin`update account_deletion_requests set last_progress_at=now()-interval '25 hours' where id=${receipt.id}`;
  expect((await accountDeletionWork(client.db, "metrics", {}, metrics)).stalled).toBe(
    baseline.stalled + 1,
  );
  expect(await advance()).toEqual({ done: false, waitMs: 0 });
  expect((await accountDeletionWork(client.db, "metrics", {}, metrics)).stalled).toBe(
    baseline.stalled,
  );
  expect(await advance()).toEqual({ done: false, waitMs: 0 });
  expect(await advance()).toEqual({ done: false, waitMs: 60_000 });
  const [status] =
    await shared.admin`select status,blocked_reason from account_deletion_requests where id = ${receipt.id}`;
  expect(status).toEqual({ status: "blocked", blocked_reason: "retention_claim_unavailable" });
  await shared.admin`update account_deletion_requests set blocked_since=now()-interval '25 hours' where id=${receipt.id}`;
  expect(await advance()).toEqual({ done: true, waitMs: 0 });
  expect((await accountDeletionWork(client.db, "metrics", {}, metrics)).terminal).toBe(
    baseline.terminal + 1,
  );
}, 90_000);

test("provisioning cannot create a seat during or after deletion, and a closed org cannot gain a Stripe customer", async () => {
  const rt = runtime();
  const person = await human(rt);
  const other = await human(rt);
  const newSeat =
    () => shared.admin`insert into organization_memberships(account_id,subject_id,status)
    values(${other.organizationId},${`user:${person.userId}`},'provisioning')`;
  await shared.admin.begin(async (tx) => {
    await tx`select pg_advisory_xact_lock(hashtextextended(${`canonical-human-user:${person.userId}`},0))`;
    await expect(newSeat()).rejects.toThrow("person account is busy");
  });
  expect((await request(rt, { cookie: person.cookie }, crypto.randomUUID())).status).toBe(202);
  await expect(newSeat()).rejects.toThrow("organization or account is being deleted");
  for (const accountId of [person.organizationId, other.organizationId]) {
    await upsertBillingCustomer(client.db, {
      accountId,
      provider: "stripe:test",
      providerCustomerId: `cus_${accountId}`,
    });
  }
  expect(
    await shared.admin`select account_id from billing_customers where account_id in (${person.organizationId},${other.organizationId})`,
  ).toEqual([{ account_id: other.organizationId }]);
  const billingDeps = {
    db: client.db,
    settings: testSettings({ stripeSecretKey: "sk_test_fixture" }),
  } as ApiRouteDeps;
  const attemptedCustomerCreation = { count: 0 };
  const stripe = {
    customers: {
      create: async () => {
        attemptedCustomerCreation.count++;
        throw new Error("unexpected Stripe call");
      },
    },
  } as unknown as Parameters<typeof getOrCreateStripeCustomer>[1];
  const access = { subjectLabel: person.email } as Parameters<typeof getOrCreateStripeCustomer>[2];
  await expect(
    getOrCreateStripeCustomer(billingDeps, stripe, access, person.organizationId),
  ).rejects.toMatchObject({ status: 404 });
  expect(attemptedCustomerCreation.count).toBe(0);
  expect(await getOrCreateStripeCustomer(billingDeps, stripe, access, other.organizationId)).toBe(
    `cus_${other.organizationId}`,
  );
});

test("ordinary Postgres retention records Site SQL only after a confirmed gateway deletion", async () => {
  const rt = runtime();
  const owner = await human(rt);
  const member = await human(rt);
  const invitation = await createOrganizationInvitation(client.db, {
    organizationId: owner.organizationId,
    actorSubjectId: `user:${owner.userId}`,
    operationId: crypto.randomUUID(),
    targetSubjectId: `user:${member.userId}`,
    targetEmail: member.email,
    role: "member",
    expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
  });
  await acceptOrganizationInvitation(client.db, {
    organizationId: owner.organizationId,
    invitationId: invitation.id,
    actorSubjectId: `user:${member.userId}`,
    operationId: crypto.randomUUID(),
    expectedRevision: invitation.revision,
  });
  const [seat] =
    await shared.admin`select id,personal_workspace_id,authorization_revision from organization_memberships
    where account_id=${owner.organizationId} and subject_id=${`user:${member.userId}`}`;
  const [site] =
    await shared.admin`insert into workspace_artifacts(account_id,workspace_id,slug,title,created_by_subject_id)
    values(${owner.organizationId},${seat!.personal_workspace_id},'retention-site','Retained site',${`user:${member.userId}`}) returning id`;
  await shared.admin`insert into site_sql_databases(account_id,workspace_id,site_id,enabled,created_by,updated_by)
    values(${owner.organizationId},${seat!.personal_workspace_id},${site!.id},true,'test','test')`;
  const meetingId = crypto.randomUUID();
  await shared.admin`insert into recordings (id,account_id,workspace_id,owner_subject_id,title)
    values (${meetingId},${owner.organizationId},${seat!.personal_workspace_id},${`user:${member.userId}`},'A meeting')`;
  await shared.admin`insert into recording_images (account_id,workspace_id,recording_id,id,position_milliseconds,captured_at,source,mime_type,byte_length,sha256,object_key,state,uploaded_at,created_by_subject_id)
    values (${owner.organizationId},${seat!.personal_workspace_id},${meetingId},${crypto.randomUUID()},1000,now(),'screenshot','image/png',10,${"a".repeat(64)},'retained-image-key','uploaded',now(),${`user:${member.userId}`})`;
  const deletedImages: string[] = [];
  await updateOrganizationMember(client.db, {
    organizationId: owner.organizationId,
    actorSubjectId: `user:${owner.userId}`,
    operationId: crypto.randomUUID(),
    membershipId: seat!.id,
    transition: { kind: "offboard", expectedAuthorizationRevision: seat!.authorization_revision },
  });
  await shared.admin`update organization_memberships set personal_retention_until=now()-interval '2 days' where id=${seat!.id}`;
  async function addDueMember(inviter: typeof owner, person: typeof member) {
    const additionalInvitation = await createOrganizationInvitation(client.db, {
      organizationId: inviter.organizationId,
      actorSubjectId: `user:${inviter.userId}`,
      operationId: crypto.randomUUID(),
      targetSubjectId: `user:${person.userId}`,
      targetEmail: person.email,
      role: "member",
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    });
    await acceptOrganizationInvitation(client.db, {
      organizationId: inviter.organizationId,
      invitationId: additionalInvitation.id,
      actorSubjectId: `user:${person.userId}`,
      operationId: crypto.randomUUID(),
      expectedRevision: additionalInvitation.revision,
    });
    const [membership] =
      await shared.admin`select id,authorization_revision from organization_memberships
      where account_id=${inviter.organizationId} and subject_id=${`user:${person.userId}`}`;
    await updateOrganizationMember(client.db, {
      organizationId: inviter.organizationId,
      actorSubjectId: `user:${inviter.userId}`,
      operationId: crypto.randomUUID(),
      membershipId: membership!.id,
      transition: {
        kind: "offboard",
        expectedAuthorizationRevision: membership!.authorization_revision,
      },
    });
    await shared.admin`update organization_memberships set personal_retention_until=now()-interval '1 day' where id=${membership!.id}`;
    return membership!.id;
  }
  const otherOwner = await human(rt);
  const noSitesMember = await human(rt);
  const sameOrgSeat = await addDueMember(owner, noSitesMember);
  const otherOrgSeat = await addDueMember(otherOwner, noSitesMember);
  const sweep = (gatewayConfigured: boolean, organizationId = owner.organizationId) =>
    runOrganizationRetentionSweep(
      {
        organizationId,
        dryRun: false,
        limit: 2,
        objectBucket: "test-account-deletion",
      },
      {
        preview: (input) => previewOrganizationRetentionDeletions(client.db, input),
        claim: (input) => claimOrganizationRetentionDeletion(client.db, input),
        finalizeDatabase: (input) => finalizeOrganizationRetentionDeletion(client.db, input),
        listObjects: (input) => listOrganizationRetentionDeletionObjects(client.db, input),
        deleteObject: async ({ objectKey }) => {
          expect(objectKey).toBe("retained-image-key");
          deletedImages.push(objectKey);
        },
        deleteSiteSql: async (id) => {
          expect(id).toBe(site!.id);
          if (gatewayConfigured) return "dropped";
          const result = await dropSiteSqlDatabases({}, [id]);
          expect(result.status).toBe("not_configured");
          return "not_configured";
        },
        recordObjectDeleted: async (input) => {
          if (input.objectKind === "recording_image") {
            return recordOrganizationRetentionObjectDeleted(client.db, input);
          }
          expect(input.objectKind).toBe("site_sql");
          await expect(
            recordOrganizationRetentionObjectDeleted(client.db, {
              ...input,
              siteSqlHandled: false,
            }),
          ).rejects.toThrow();
          return recordOrganizationRetentionObjectDeleted(client.db, input);
        },
        complete: (input) => completeOrganizationRetentionDeletion(client.db, input),
        fail: (input) => failOrganizationRetentionDeletion(client.db, input),
        newOperationId: () => crypto.randomUUID(),
      },
    );
  expect(await sweep(false)).toMatchObject({
    dryRun: false,
    completed: [{ membershipId: sameOrgSeat }],
    failed: [{ membershipId: seat!.id, reasonCode: "site_sql_gateway_not_configured" }],
  });
  expect(await sweep(false, otherOwner.organizationId)).toMatchObject({
    dryRun: false,
    completed: [{ membershipId: otherOrgSeat }],
    failed: [],
  });
  const result = await sweep(true);
  expect(result).toMatchObject({
    dryRun: false,
    completed: [{ membershipId: seat!.id }],
    failed: [],
  });
  expect(
    await shared.admin`select site_id from site_sql_databases where site_id=${site!.id}`,
  ).toHaveLength(0);
  expect(deletedImages).toContain("retained-image-key");
  expect(
    await shared.admin`select id from recording_images where recording_id=${meetingId}`,
  ).toHaveLength(0);
}, 90_000);

test("both erasers cover every workspace-owned external object column", async () => {
  const sources = await shared.admin<
    { table_name: string; column_name: string }[]
  >`select table_name,column_name
    from information_schema.columns keys where keys.table_schema = ${shared.schema}
    and keys.column_name in ('object_key','object_reference','storage_key','manifest_key','tree_index_key','staging_object_key','prepared_object_key','content_key','asset_manifest','server_manifest','blob_keys')
    and exists (select from information_schema.columns workspace where workspace.table_schema = keys.table_schema
      and workspace.table_name = keys.table_name and workspace.column_name = 'workspace_id')`;
  expect(sources.length).toBeGreaterThan(10);
  const [functions] = await shared.admin`select
      pg_get_functiondef('opengeni_private.workspace_stored_objects_v1(uuid,uuid)'::regprocedure) as stored,
      pg_get_functiondef('opengeni_private.organization_retention_file_candidates(uuid,uuid)'::regprocedure) as files,
      pg_get_functiondef('opengeni_private.account_deletion_work_v1(text,jsonb)'::regprocedure) as closure,
      pg_get_functiondef('opengeni_private.organization_retention_object_candidates(uuid,uuid)'::regprocedure) as retention`;
  for (const storage of sources) {
    // Its rows go with the workspace, and a trigger then queues each object for
    // deletion, as for a chat's archive files. So no eraser has to list them.
    if (
      [
        "session_codemode_answer_files",
        "session_event_files",
        "session_history_files",
        "session_tool_call_files",
        "session_command_output_files",
      ].includes(storage.table_name)
    ) {
      const [queues] = await shared.admin`select pg_get_triggerdef(oid) as definition
        from pg_trigger where tgname = ${`${storage.table_name}_object_deletion`}
          and tgrelid = ${`${shared.schema}.${storage.table_name}`}::regclass
          and tgenabled = 'O'`;
      expect(queues?.definition).toContain("AFTER DELETE OR UPDATE OF object_key");
      expect(queues?.definition).toContain("enqueue_session_archive_object_deletion()");
      continue;
    }
    const definition = storage.table_name === "files" ? functions?.files : functions?.stored;
    expect(definition).toContain(storage.table_name);
    expect(definition).toContain(storage.column_name);
  }
  // Files have rows of their own to choose from; everything else is one list.
  expect(functions?.closure).toContain("FROM files WHERE workspace_id = workspace_value");
  expect(functions?.retention).toContain("organization_retention_file_candidates(");
  // `source_key` is no object key in other tables, so it is named here.
  expect(functions?.stored).toContain("version.source_key");
  expect(functions?.stored).toContain("site_sql_databases");
  for (const eraser of [functions?.closure, functions?.retention]) {
    expect(eraser).toContain("workspace_stored_objects_v1(");
  }
});

test("account deletion records that Site SQL cannot be erased without a gateway", async () => {
  const rt = runtime({ sitesGatewaySecret: undefined });
  const person = await human(rt);
  const [site] =
    await shared.admin`insert into workspace_artifacts(account_id,workspace_id,slug,title,created_by_subject_id)
    values(${person.organizationId},${person.personalWorkspaceId},'unconfigured-site','Test Site',${`user:${person.userId}`}) returning id`;
  await shared.admin`insert into site_sql_databases(account_id,workspace_id,site_id,enabled,created_by,updated_by)
    values(${person.organizationId},${person.personalWorkspaceId},${site!.id},true,'test','test')`;
  const response = await request(rt, { cookie: person.cookie }, crypto.randomUUID());
  expect(response.status).toBe(202);
  const { request: receipt } = StartAccountDeletionResponse.parse(await response.json());
  const ticket = await accountDeletionWork(
    client.db,
    "ticket",
    { requestId: receipt.id },
    z.uuid(),
  );
  let done = false;
  for (let index = 0; index < 8 && !done; index++) {
    const step = await rt.app.request(`/_og/internal/account-deletion/${receipt.id}`, {
      method: "POST",
      headers: { authorization: `Bearer ${ticket}` },
    });
    done = ((await step.json()) as { done: boolean }).done;
  }
  expect(done).toBe(true);
  const [state] =
    await shared.admin`select status,blocked_reason,terminal_failure from account_deletion_requests where id=${receipt.id}`;
  expect(state).toEqual({
    status: "blocked",
    blocked_reason: "site_sql_gateway_not_configured",
    terminal_failure: true,
  });
  expect(rt.sent).toHaveLength(0);
});

test("last owner must transfer ownership; an ordinary member can leave without closing the organization", async () => {
  const rt = runtime();
  const owner = await human(rt);
  const member = await human(rt);
  const invitation = await createOrganizationInvitation(client.db, {
    organizationId: owner.organizationId,
    actorSubjectId: `user:${owner.userId}`,
    operationId: crypto.randomUUID(),
    targetSubjectId: `user:${member.userId}`,
    targetEmail: member.email,
    targetName: "Example Human",
    role: "member",
    expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
  });
  await acceptOrganizationInvitation(client.db, {
    organizationId: owner.organizationId,
    invitationId: invitation.id,
    actorSubjectId: `user:${member.userId}`,
    operationId: crypto.randomUUID(),
    expectedRevision: invitation.revision,
  });
  const denied = await request(rt, { cookie: owner.cookie }, crypto.randomUUID());
  expect(denied.status).toBe(409);
  expect(await denied.json()).toMatchObject({
    error: {
      details: {
        code: "LAST_ORGANIZATION_OWNER",
        blockers: [{ organizationId: owner.organizationId }],
      },
    },
  });
  expect((await request(rt, { cookie: owner.cookie })).status).toBe(200);
  const partner = await request(rt, { cookie: member.cookie });
  expect(partner.status).toBe(200);
  expect(AccountDeletionPreview.parse(await partner.json()).leaveOrganizations).toMatchObject([
    { organizationId: owner.organizationId },
  ]);
  const pending = await createOrganizationInvitation(client.db, {
    organizationId: owner.organizationId,
    actorSubjectId: `user:${owner.userId}`,
    operationId: crypto.randomUUID(),
    targetEmail: member.email,
    targetName: "Example Human",
    role: "member",
    expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
  });
  const untouched = await createOrganizationInvitation(client.db, {
    organizationId: owner.organizationId,
    actorSubjectId: `user:${owner.userId}`,
    operationId: crypto.randomUUID(),
    targetEmail: "other@example.test",
    targetName: "Other Invitee",
    role: "member",
    expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
  });
  const started = await request(rt, { cookie: member.cookie }, crypto.randomUUID());
  expect(started.status).toBe(202);
  const { request: receipt } = StartAccountDeletionResponse.parse(await started.json());
  const [retained] =
    await shared.admin`select status,personal_retention_until from organization_memberships where account_id=${owner.organizationId} and subject_id=${`user:${member.userId}`}`;
  expect(retained).toMatchObject({ status: "revoked", personal_retention_until: null });
  const ticket = await accountDeletionWork(
    client.db,
    "ticket",
    { requestId: receipt.id },
    z.uuid(),
  );
  let done = false;
  for (let step = 0; step < 16 && !done; step++) {
    const response = await rt.app.request(`/_og/internal/account-deletion/${receipt.id}`, {
      method: "POST",
      headers: { authorization: `Bearer ${ticket}` },
    });
    expect(response.status).toBe(200);
    done = ((await response.json()) as { done: boolean }).done;
  }
  expect(done).toBe(true);
  const [redacted] =
    await shared.admin`select target_name, target_email, target_subject_id from organization_membership_invitations where id=${invitation.id}`;
  expect(redacted).toEqual({
    target_name: null,
    target_email: `deleted-${receipt.id}@account.invalid`,
    target_subject_id: null,
  });
  expect(
    await shared.admin`select id from organization_membership_invitations where id=${pending.id} and status='pending'`,
  ).toHaveLength(0);
  expect(
    (
      await shared.admin`select target_name from organization_membership_invitations where id=${untouched.id}`
    )[0]?.target_name,
  ).toBe("Other Invitee");
  expect(
    await shared.admin`select 1 from organization_membership_operation_receipts where result->>'targetEmail'=${member.email}`,
  ).toHaveLength(0);
}, 90_000);

const signInAgain = {
  error: {
    code: "forbidden",
    message: "Sign in again to delete your account.",
    retryable: false,
    details: { code: "SIGN_IN_METHOD_REAUTHENTICATION_REQUIRED" },
  },
};

async function ageSessions(userId: string) {
  await shared.admin`update auth_sessions set created_at=now()-interval '10 minutes' where user_id=${userId}`;
}

async function signInAgainRequired(
  rt: ReturnType<typeof runtime>,
  headers: Record<string, string>,
) {
  const response = await request(rt, headers);
  expect(response.status).toBe(200);
  return AccountDeletionPreview.parse(await response.json()).signInAgainRequired;
}

test("on the web, deletion needs a sign-in from the last five minutes", async () => {
  const rt = runtime();
  const person = await human(rt);
  const web = { cookie: person.cookie };
  expect(await signInAgainRequired(rt, web)).toBe(false);
  await ageSessions(person.userId);
  expect(await signInAgainRequired(rt, web)).toBe(true);
  const refused = await request(rt, web, crypto.randomUUID());
  expect(refused.status).toBe(403);
  expect(await refused.json()).toMatchObject(signInAgain);
  // Nothing was requested and nobody was signed out.
  expect(
    await shared.admin`select id from account_deletion_requests where auth_user_id=${person.userId}`,
  ).toHaveLength(0);
  expect(
    await shared.admin`select id from auth_sessions where user_id=${person.userId}`,
  ).toHaveLength(2);
  // Signing in again, on the same device, is all it takes.
  await shared.admin`update auth_sessions set created_at=now() where id=${person.browser.sessionId}`;
  expect(await signInAgainRequired(rt, web)).toBe(false);
  expect((await request(rt, web, crypto.randomUUID())).status).toBe(202);
});

test("the apps delete without signing in again, whichever way their stored session names them", async () => {
  const rt = runtime();
  for (const [platform, userAgent] of [
    ["ios", "Opengeni app (iOS)"],
    ["android", "Opengeni app (Android; Pixel)"],
    ["macos", "Opengeni app (macOS)"],
    ["office", "Opengeni app (Office add-in)"],
    // Sessions from before the platform was stored carry only the label.
    [null, "Opengeni app (iOS; Example phone)"],
    [null, "Opengeni app (Windows)"],
    [null, "OpenGeni app (iOS)"],
    [null, "OpenGeni app (Android; Pixel)"],
  ] as const) {
    const person = await human(rt);
    await shared.admin`update auth_sessions set native_app_platform=${platform},user_agent=${userAgent}
      where id=${person.native.sessionId}`;
    await ageSessions(person.userId);
    const app = { authorization: `Bearer ogapp_${person.native.token}` };
    expect(await signInAgainRequired(rt, app)).toBe(false);
    // The desktop app's window is signed in with the app's own session.
    const signedIn = await rt.app.request("/v1/native-app/web-session", {
      method: "POST",
      headers: app,
    });
    expect(signedIn.status).toBe(200);
    const window = {
      cookie: signedIn.headers
        .getSetCookie()
        .map((value) => value.split(";", 1)[0])
        .join("; "),
    };
    expect(await signInAgainRequired(rt, window)).toBe(false);
    const accepted = await request(rt, platform === "macos" ? window : app, crypto.randomUUID());
    expect(accepted.status).toBe(202);
  }
});

test("a session that names no app counts as the web, whatever the request claims", async () => {
  const rt = runtime();
  for (const userAgent of [null, "Mozilla/5.0", "Opengeni app", "Opengeni app (Toaster)"]) {
    const person = await human(rt);
    await shared.admin`update auth_sessions set user_agent=${userAgent} where user_id=${person.userId}`;
    await ageSessions(person.userId);
    for (const headers of [
      { cookie: person.cookie, "user-agent": "Opengeni app (iOS)" },
      { authorization: `Bearer ogapp_${person.native.token}` },
    ]) {
      expect(await signInAgainRequired(rt, headers)).toBe(true);
      const refused = await request(rt, headers, crypto.randomUUID());
      expect(refused.status).toBe(403);
      expect(await refused.json()).toMatchObject(signInAgain);
    }
  }
});

test("a browser that calls itself an app still signs in as the web", async () => {
  const rt = runtime();
  const person = await human(rt);
  await shared.admin`update auth_identities
    set password=${await hashManagedAuthPassword("fixture-password-123")}
    where user_id=${person.userId} and provider_id='credential'`;
  for (const userAgent of ["Opengeni app (iOS)", "OpenGeni app (Android; Pixel)"]) {
    const signedIn = await rt.app.request("/v1/auth/sign-in/email", {
      method: "POST",
      headers: { origin, "content-type": "application/json", "user-agent": userAgent },
      body: JSON.stringify({ email: person.email, password: "fixture-password-123" }),
    });
    expect(signedIn.status).toBe(200);
    const cookie = signedIn.headers
      .getSetCookie()
      .map((value) => value.split(";", 1)[0])
      .join("; ");
    await ageSessions(person.userId);
    expect(await signInAgainRequired(rt, { cookie })).toBe(true);
    expect((await request(rt, { cookie }, crypto.randomUUID())).status).toBe(403);
  }
});

test("a session that ends while deletion is being checked is signed out, not asked to sign in again", async () => {
  let ending: string | null = null;
  const routeDb = new Proxy(client.db, {
    get(target, key) {
      const value = Reflect.get(target, key, target);
      if (key !== "execute") return typeof value === "function" ? value.bind(target) : value;
      return async (query: Parameters<typeof target.execute>[0]) => {
        const text = JSON.stringify((query as { queryChunks?: unknown }).queryChunks);
        if (ending && text?.includes("native_app_platform as")) {
          await shared.admin`delete from auth_sessions where id=${ending}`;
          ending = null;
        }
        return await target.execute(query);
      };
    },
  });
  const rt = runtime({}, routeDb);
  const person = await human(rt);
  await ageSessions(person.userId);
  ending = person.browser.sessionId;
  const refused = await request(rt, { cookie: person.cookie }, crypto.randomUUID());
  expect(ending).toBeNull();
  expect(refused.status).toBe(401);
  expect(
    await shared.admin`select id from account_deletion_requests where auth_user_id=${person.userId}`,
  ).toHaveLength(0);
});

test("a server the released apps can't sign in to keeps deleting without a new sign-in", async () => {
  const rt = runtime({ nativeAppSchemes: ["example"] });
  const person = await human(rt);
  await ageSessions(person.userId);
  const web = { cookie: person.cookie };
  expect(await signInAgainRequired(rt, web)).toBe(false);
  expect((await request(rt, web, crypto.randomUUID())).status).toBe(202);
});

for (const managedAuthSessionSetMode of ["dual", "broker"] as const) {
  test(`${managedAuthSessionSetMode} mode, where the browser can't approve an app, keeps deleting without a new sign-in`, async () => {
    const rt = runtime({ managedAuthSessionSetMode });
    const person = await human(rt);
    await ageSessions(person.userId);
    // A session that names no app, so it would count as the web.
    const session = { authorization: `Bearer ogapp_${person.native.token}` };
    expect(await signInAgainRequired(rt, session)).toBe(false);
    expect((await request(rt, session, crypto.randomUUID())).status).toBe(202);
  });
}

/** Approves an app from this browser session and returns the app's credential. */
async function approveApp(rt: ReturnType<typeof runtime>, cookie: string) {
  const redirectUri = "opengeni://auth/callback";
  const codeVerifier = randomBytes(32).toString("base64url");
  const approved = await rt.app.request("/v1/native-app/authorize", {
    method: "POST",
    headers: {
      cookie,
      origin,
      "sec-fetch-site": "same-origin",
      "content-type": "application/json",
    },
    body: JSON.stringify({
      redirectUri,
      codeChallenge: createHash("sha256").update(codeVerifier).digest("base64url"),
      codeChallengeMethod: "S256",
      platform: "ios",
    }),
  });
  expect(approved.status).toBe(200);
  const { redirectUrl } = z.object({ redirectUrl: z.string() }).parse(await approved.json());
  const exchanged = await rt.app.request("/v1/native-app/token", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      code: new URL(redirectUrl).searchParams.get("code"),
      codeVerifier,
      redirectUri,
    }),
  });
  expect(exchanged.status).toBe(200);
  return z.object({ accessToken: z.string() }).parse(await exchanged.json()).accessToken;
}

// Someone who can no longer use their sign-in method can't sign in again on
// the web. Approving the app needs only the browser they are still signed in
// to, so it is their way to delete: it must stay open for every method.
async function expectDeletionInTheApp(
  rt: ReturnType<typeof runtime>,
  person: Awaited<ReturnType<typeof human>>,
) {
  await ageSessions(person.userId);
  expect((await request(rt, { cookie: person.cookie }, crypto.randomUUID())).status).toBe(403);
  const app = { authorization: `Bearer ${await approveApp(rt, person.cookie)}` };
  // Even when the person takes longer than five minutes in the app.
  await ageSessions(person.userId);
  expect(await signInAgainRequired(rt, app)).toBe(false);
  expect((await request(rt, app, crypto.randomUUID())).status).toBe(202);
}

for (const provider of ["credential", "google", "github", "apple", "microsoft", "passkey"]) {
  test(`someone who can't sign in with ${provider} again can still delete in the app`, async () => {
    const rt = runtime();
    await expectDeletionInTheApp(rt, await human(rt, { provider }));
  });
}

test("someone whose company requires its own sign-in can still delete in the app", async () => {
  const rt = runtime();
  const domain = `${crypto.randomUUID().slice(0, 8)}.example`;
  const tenantId = crypto.randomUUID();
  const owner = await human(rt, { domain });
  await saveEntraSsoConnection(client.db, {
    accountId: owner.organizationId!,
    tenantId,
    tenantName: null,
    verifiedDomains: [domain],
    connectedBySubjectId: `user:${owner.userId}`,
    connectedByLabel: null,
  });
  await updateEntraSsoConnection(client.db, owner.organizationId!, {
    expectedRevision: 1,
    domains: [domain],
    enabled: true,
    requireSso: true,
    emergencyOwnerSubjectId: `user:${owner.userId}`,
  });
  const person = await human(rt, { provider: "microsoft", domain, tenantId });
  expect(await findEntraSsoPolicyForEmail(client.db, person.email)).toMatchObject({
    tenantId,
    requireSso: true,
  });
  await expectDeletionInTheApp(rt, person);
});
