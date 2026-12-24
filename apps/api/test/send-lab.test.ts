// A measurement, not a test: one person's Send through the API on real PostgreSQL.
// ZPROXY=1 counts the waits per Send, DELAY adds milliseconds to each one, HR is the number of
// Sends and HK the number of fresh connections. Without ZPROXY every statement is logged by PostgreSQL.
// Not meant to be merged. The figures and the plan are in the note on #9667.
import { afterAll, beforeAll, test } from "bun:test";
import { randomBytes } from "node:crypto";
import {
  createDb,
  createOrganizationWorkspace,
  createSession,
  ensureManagedAccessForUserWithOrganizationMemberships,
  connectSubscriptionCoreClaudeConnection,
  seedOrganizationClaudeDefaultModels,
  type DbClient,
} from "@opengeni/db";
import {
  getCanonicalHumanIdentityProjection,
  synchronizeCanonicalHumanLoginBindings,
} from "@opengeni/db/canonical-human-identities";
import { MemoryEventBus } from "@opengeni/testing/fakes";
import { testSettings } from "@opengeni/testing/settings";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { startPgWireProxy } from "@opengeni/testing/pg-wire-proxy";
import { createApp } from "../src/app";
import {
  databaseCatalogDocument,
  databaseCatalogSettings,
} from "./fixtures/database-model-catalog";
import { createManagedAuth } from "../src/auth/managed-auth";
import { createBetterAuthSessionAdapter } from "../src/auth/managed-auth-session-adapter";
const ORIGIN = "http://opengeni.test";
const MODEL = process.env.ZM ?? "organization-claude-subscription/claude-opus-5-6";
let shared: SharedTestDatabase, db: DbClient;
beforeAll(async () => {
  shared = (await acquireSharedTestDatabase("send-lab"))!;
  db = createDb(shared.appUrl, { max: 4 });
}, 900_000);
afterAll(async () => {
  await db?.close();
  await shared?.release();
});
test("send", async () => {
  const settings = testSettings({
    databaseUrl: shared.appUrl,
    productAccessMode: "managed",
    publicBaseUrl: ORIGIN,
    betterAuthSecret: "native-ai-consent-test-secret-at-least-32-bytes",
    environmentsEncryptionKey: Buffer.alloc(32, 63).toString("base64"),
    claudeSubscriptionEnabled: true,
    sandboxBackend: "none",
    ...(process.env.ZCAT === "code" ? {} : databaseCatalogSettings),
  } as never);
  if (process.env.ZCAT !== "code")
    await shared.admin`insert into deployment_model_catalog (singleton, document) values (true, ${shared.admin.json(databaseCatalogDocument as never)}) on conflict (singleton) do update set document = excluded.document`;
  const build = (conn: DbClient) => {
    const auth = createManagedAuth(settings, conn.db, {
      sender: "a@example.test",
      idempotency: { scope: "t", retentionSeconds: 86400 },
      send: async () => ({ status: "sent" as const, providerMessageId: null }),
    })!;
    const adapter = createBetterAuthSessionAdapter(auth, conn.db);
    return {
      adapter,
      app: createApp({
        settings,
        db: conn.db,
        managedAuth: auth,
        managedAuthSessionAdapter: adapter,
        bus: new MemoryEventBus(),
        workflowClient: { wakeSessionWorkflow: async () => undefined } as never,
      }),
    };
  };
  const userId = crypto.randomUUID(),
    email = `${userId}@example.test`;
  await shared.admin`insert into auth_users(id,name,email,email_verified) values(${userId},'Test Human',${email},true)`;
  await shared.admin`insert into auth_identities(id,user_id,provider_id,account_id,created_at,updated_at) values(${crypto.randomUUID()},${userId},'credential',${userId},now(),now())`;
  const { accessContext } = await ensureManagedAccessForUserWithOrganizationMemberships(db.db, {
    userId,
    email,
    name: "Test Human",
    emailVerified: true,
  });
  await synchronizeCanonicalHumanLoginBindings(db.db, userId);
  const { activeIdentity, loginBindings } = await getCanonicalHumanIdentityProjection(
    db.db,
    userId,
  );
  const binding = loginBindings.find((item) => item.providerId === "credential")!;
  const token = randomBytes(24).toString("hex");
  await shared.admin`insert into auth_sessions(id,user_id,token,expires_at,identity_id,identity_revision,auth_revision,login_binding_id,login_binding_revision)
    values(${crypto.randomUUID()},${userId},${token},now()+interval '1 hour',${activeIdentity.id},${activeIdentity.identityRevision},${activeIdentity.authRevision},${binding.id},${binding.revision})`;
  const first = build(db);
  const cookie = (await first.adapter.createLegacySelectedSessionCookies({ token } as never))
    .map((value) => value.split(";", 1)[0])
    .join("; ");
  const accountId = accessContext.defaultAccountId!,
    subjectId = `user:${userId}`;
  const made = await createOrganizationWorkspace(db.db, {
    organizationId: accountId,
    actorSubjectId: subjectId,
    name: "Shared",
    operationId: crypto.randomUUID(),
  });
  const workspaceId = (made as any).workspaceId ?? (made as any).id ?? (made as any).workspace?.id;
  if (!workspaceId) throw new Error(JSON.stringify(made).slice(0, 400));
  const u = crypto.randomUUID();
  await connectSubscriptionCoreClaudeConnection(db.db, {
    accountId,
    workspaceId: null,
    subjectId,
    encryptionKey: Buffer.alloc(32, 63),
    credential: {
      version: 1,
      token: `sk-ant-oat01-${u}`,
      identity: { accountUuid: u, deviceId: "d".repeat(64) },
      oauth: {
        refreshToken: `refresh-${u}`,
        expiresAt: new Date(Date.now() + 24 * 3_600_000).toISOString(),
        scopes: ["user:inference", "user:profile"],
      },
    },
    providerAccountId: u,
    accountEmail: "person@example.test",
    planType: "claude_max",
    label: "Claude",
    connectedBySubjectId: subjectId,
  } as any);
  await seedOrganizationClaudeDefaultModels(db.db, {
    organizationId: accountId,
    actorSubjectId: subjectId,
    providerKind: "claude_subscription",
  });
  const headers = {
    cookie,
    origin: ORIGIN,
    "sec-fetch-site": "same-origin",
    "content-type": "application/json",
  };
  const rounds = Number(process.env.HR ?? 12),
    ids: string[] = [],
    drafts: number[] = [];
  const lives = Number(process.env.HK ?? 2);
  for (let i = 0; i < rounds * lives; i++) {
    const s = await createSession(db.db, {
      accountId,
      workspaceId,
      initialMessage: "x",
      resources: [],
      tools: [],
      metadata: {},
      model: MODEL,
      reasoningEffort: "high",
      latencyMode: "standard",
      sandboxBackend: "none",
      createdBySubjectId: subjectId,
    } as never);
    ids.push(s.id);
    const r = await first.app.request(
      new Request(`${ORIGIN}/v1/workspaces/${workspaceId}/sessions/${s.id}/composer-draft`, {
        method: "PUT",
        headers,
        body: JSON.stringify({
          expectedRevision: 0,
          text: "Please go on with the next item.",
          annotations: [],
          resources: [],
          policyFollowsSession: true,
          model: MODEL,
          reasoningEffort: "high",
          latencyMode: "standard",
          sourceTurnId: null,
          sourceTurnVersion: null,
        }),
      }),
    );
    if (r.status !== 200) throw new Error(`draft ${r.status} ${(await r.text()).slice(0, 500)}`);
    drafts.push(((await r.json()) as any).revision ?? 1);
  }
  const [d] = await shared.admin`select current_database() as n`;
  if (process.env.ZLOG !== "0") {
    await shared.admin.unsafe(`alter database "${d!.n}" set log_min_duration_statement = 0`);
    await shared.admin.unsafe(`alter database "${d!.n}" set log_parameter_max_length = 0`);
  }
  const delay = Number(process.env.DELAY ?? 0);
  for (let k = 0; k < lives; k++) {
    const proxy = process.env.ZPROXY
      ? await startPgWireProxy(shared.appUrl, {
          trace: true,
          ...(delay ? { delayMs: delay } : {}),
        } as never)
      : null;
    const conn = createDb(proxy ? proxy.url : shared.appUrl, { max: 1 });
    const { app } = build(conn);
    const times: number[] = [],
      flights: number[] = [];
    for (let i = 0; i < rounds; i++) {
      if (!proxy) await conn.db.execute(`select 'MARK ${k} ${i + 1}'`);
      else {
        await Bun.sleep(30);
        (proxy as any).reset?.();
      }
      const t = performance.now();
      const r = await app.request(
        new Request(
          `${ORIGIN}/v1/workspaces/${workspaceId}/sessions/${ids[k * rounds + i]}/composer-draft/submit`,
          {
            method: "POST",
            headers,
            body: JSON.stringify({
              text: "Please go on with the next item.",
              annotations: [],
              resources: [],
              expectedDraftRevision: drafts[k * rounds + i],
              clientEventId: crypto.randomUUID(),
              delivery: "steer_or_send",
              timeZone: "Europe/Oslo",
            }),
          },
        ),
      );
      const ms = performance.now() - t;
      if (r.status !== 202) throw new Error(`${r.status} ${(await r.text()).slice(0, 600)}`);
      times.push(ms);
      if (proxy) flights.push((proxy as any).flights?.() ?? 0);
      if (!proxy) await conn.db.execute(`select 'MARK end ${ms.toFixed(1)}'`);
      await Bun.sleep(20);
    }
    const s = [...times].slice(2).sort((a, b) => a - b);
    console.log(
      `RESULT life ${k} first ${times[0]!.toFixed(0)} second ${times[1]!.toFixed(0)} median ${s[s.length >> 1]!.toFixed(1)} min ${s[0]!.toFixed(1)}${proxy ? ` flights ${flights.join(",")}` : ""}`,
    );
    await conn.close();
    await proxy?.close();
  }
}, 900_000);
