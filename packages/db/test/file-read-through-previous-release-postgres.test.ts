import { afterAll, beforeAll, expect, test } from "bun:test";
import { join, resolve } from "node:path";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import {
  claimSessionWorkForAttempt,
  createDb,
  createSession,
  initializeSessionStartAtomically,
  prepareRetainedScreenshotArtifact,
  settleRetainedScreenshotArtifactReady,
  withSessionRlsActorContext,
  type DbClient,
} from "../src";
import {
  materializeRuntimePostureBaseline,
  readRuntimePostureBaseline,
} from "../../../scripts/runtime-posture-baseline";

// Run both the rolling production baseline and the last pinned API that
// relied on workspace membership alone. Newer APIs enforce the chat rule
// themselves, so only the historical API can prove the effect of the
// database policy in isolation. This commit is in main's full history.
const BEFORE_EXCERPT_RULE = "9153b7106c3fa06de6cd0c3447dcd97c7aa86da4";

const enabled = process.env.OPENGENI_REQUIRE_REAL_DB === "1";
const SECRET = "previous-release-excerpt-secret";

let shared: SharedTestDatabase | null = null;
let client: DbClient | null = null;

beforeAll(async () => {
  // Explicit opt-in, like the previous-binary readiness test: the isolated
  // unit runner may discover and skip this suite.
  if (!enabled) return;
  shared = await acquireSharedTestDatabase("previous-release-excerpts");
  if (!shared) throw new Error("PostgreSQL unavailable");
  client = createDb(shared.appUrl, { max: 4 });
}, 600_000);

afterAll(async () => {
  await client?.close();
  await shared?.release();
}, 120_000);

async function fixture() {
  const db = client!.db;
  const admin = shared!.admin;
  // An organization workspace with two members, each with a personal
  // workspace, so either may keep an "Only me" chat in it.
  const accountId = crypto.randomUUID();
  const workspaceId = crypto.randomUUID();
  const owner = `user:${crypto.randomUUID()}`;
  const colleague = `user:${crypto.randomUUID()}`;
  const personal = [crypto.randomUUID(), crypto.randomUUID()] as const;
  await admin`insert into managed_accounts(id,name) values(${accountId},'Excerpts')`;
  for (const id of [workspaceId, ...personal])
    await admin`insert into workspaces(id,account_id,name) values(${id},${accountId},'Excerpts')`;
  await admin`insert into organization_memberships(account_id,subject_id,role,status,personal_workspace_id)
    values(${accountId},${owner},'member','active',${personal[0]}),
      (${accountId},${colleague},'member','active',${personal[1]})`;
  await admin`insert into workspace_memberships(account_id,workspace_id,subject_id,role,permissions)
    values(${accountId},${workspaceId},${owner},'member',
        opengeni_private.workspace_member_role_permissions('member')),
      (${accountId},${workspaceId},${colleague},'member',
        opengeni_private.workspace_member_role_permissions('member'))`;
  await admin`insert into workspace_inference_controls (account_id, workspace_id)
    values (${accountId}, ${workspaceId}) on conflict (workspace_id) do nothing`;
  const scope = { accountId, workspaceId };
  const actor = { subjectId: owner, privateFileOwnerSubjectId: owner };
  // The owner's own chat, which the colleague cannot read.
  const chat = await withSessionRlsActorContext(actor, () =>
    createSession(db, {
      ...scope,
      subjectId: owner,
      visibility: "user_private",
      initialMessage: "A call",
      resources: [],
      createdBy: { kind: "subject", subjectId: owner },
      metadata: {},
      model: "scripted-model",
      reasoningEffort: "low",
      latencyMode: "standard",
      sandboxBackend: "none",
    }),
  );
  await withSessionRlsActorContext(actor, () =>
    initializeSessionStartAtomically(db, {
      ...scope,
      sessionId: chat.id,
      reasoningEffortFallback: "low",
      createdEventPayload: {},
    }),
  );
  const attemptId = crypto.randomUUID();
  const claim = await withSessionRlsActorContext(actor, () =>
    claimSessionWorkForAttempt(db, scope.workspaceId, {
      sessionId: chat.id,
      workflowId: `session-${chat.id}`,
      workflowRunId: crypto.randomUUID(),
      attemptId,
      dispatchId: `previous-release-${crypto.randomUUID()}`,
      trigger: { kind: "next" },
    }),
  );
  if (claim.action !== "claimed") throw new Error("fixture attempt was not claimed");
  // An excerpt the chat's agent fetched, kept exactly as this release keeps one.
  const excerpt = crypto.randomUUID();
  const settlementKey = `previous-release:${excerpt}`;
  await withSessionRlsActorContext(actor, async () => {
    await prepareRetainedScreenshotArtifact(db, {
      artifactId: excerpt,
      ...scope,
      sessionId: chat.id,
      turnId: claim.turn.id,
      attemptId,
      settlementKey,
      toolCallId: `call-${excerpt}`,
      toolOutputId: `output-${excerpt}`,
      mediaType: "audio/mpeg",
      sizeBytes: 4,
      sha256: "c".repeat(64),
      width: null,
      height: null,
      retentionExpiresAt: null,
      bucket: "previous-release-test-bucket",
      objectKey: `workspaces/${scope.workspaceId}/files/${excerpt}/retained/recording-audio.mp3`,
      filename: `recording-audio-${excerpt}.mp3`,
      followsChatVisibility: true,
      workspaceQuotaBytes: 100 * 1024 * 1024,
    });
    await settleRetainedScreenshotArtifactReady(db, {
      ...scope,
      artifactId: excerpt,
      settlementKey,
    });
  });
  const ordinary = crypto.randomUUID();
  await admin`INSERT INTO files(id,account_id,workspace_id,status,filename,safe_filename,
      content_type,size_bytes,sha256,bucket,object_key)
    VALUES(${ordinary},${scope.accountId},${scope.workspaceId},'ready','notes.mp3','notes.mp3',
      'audio/mpeg',4,${"a".repeat(64)},'previous-release-test-bucket',
      ${`workspaces/${scope.workspaceId}/files/${ordinary}/original/notes.mp3`})`;
  return { scope, owner, colleague, chat, excerpt, ordinary };
}

type DriverResult = {
  statuses: Record<string, Record<string, number>>;
  listed: Record<string, string[]>;
  signed: string[];
};

/** Run the previous release's own API file routes against this database. */
async function previousReleaseFileRoutes(
  tree: string,
  input: {
    accountId: string;
    workspaceId: string;
    readers: { name: string; subjectId: string; principalKind: "human_session" | "service" }[];
    requests: { method: "GET" | "POST"; path: string }[];
  },
): Promise<DriverResult> {
  const driver = Bun.spawn(
    ["bun", join(import.meta.dir, "previous-release/file-routes-driver.ts")],
    {
      cwd: join(tree, "apps/api"),
      env: {
        ...process.env,
        PREVIOUS_RELEASE_INPUT: JSON.stringify({
          ...input,
          tree,
          databaseUrl: shared!.appUrl,
          secret: SECRET,
        }),
      },
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(driver.stdout).text(),
    new Response(driver.stderr).text(),
    driver.exited,
  ]);
  if (exitCode !== 0) throw new Error(`previous release driver failed (${exitCode}): ${stderr}`);
  const line = stdout.trim().split("\n").at(-1) ?? "";
  return JSON.parse(line) as DriverResult;
}

async function checkFileAccess(tree: string, f: Awaited<ReturnType<typeof fixture>>) {
  const base = `/v1/workspaces/${f.scope.workspaceId}`;
  const byId = (fileId: string) =>
    [
      { method: "GET", path: `${base}/files/${fileId}` },
      { method: "POST", path: `${base}/files/${fileId}/download-url` },
      { method: "GET", path: `${base}/artifacts/${fileId}` },
      { method: "GET", path: `${base}/artifacts/${fileId}/content` },
      { method: "POST", path: `${base}/artifacts/${fileId}/playback-source` },
    ] as const;
  const throughChat = [
    { method: "GET", path: `${base}/sessions/${f.chat.id}/artifacts/${f.excerpt}` },
    { method: "GET", path: `${base}/sessions/${f.chat.id}/artifacts/${f.excerpt}/content` },
  ] as const;
  const result = await previousReleaseFileRoutes(tree, {
    ...f.scope,
    readers: [
      { name: "colleague", subjectId: f.colleague, principalKind: "human_session" },
      { name: "owner", subjectId: f.owner, principalKind: "human_session" },
      {
        name: "files:read key",
        subjectId: `apikey:${crypto.randomUUID()}`,
        principalKind: "service",
      },
    ],
    requests: [...byId(f.ordinary), ...byId(f.excerpt), ...throughChat],
  });

  // The previous release's routes work: the colleague lists and opens the
  // ordinary file.
  expect(result.listed.colleague).toContain(f.ordinary);
  expect(result.statuses.colleague![`GET ${base}/files/${f.ordinary}`]).toBe(200);
  expect(result.statuses.colleague![`POST ${base}/files/${f.ordinary}/download-url`]).toBe(200);

  // The excerpt: a member who cannot read the chat neither lists it nor
  // reaches it by id or through the chat; neither does anyone else by id.
  for (const reader of ["colleague", "owner", "files:read key"]) {
    expect({ reader, listed: result.listed[reader]!.includes(f.excerpt) }).toEqual({
      reader,
      listed: false,
    });
    for (const { method, path } of byId(f.excerpt)) {
      const status = result.statuses[reader]![`${method} ${path}`];
      expect(`${reader} ${method} ${path}: ${status}`).toBe(`${reader} ${method} ${path}: 404`);
    }
  }
  for (const { method, path } of throughChat) {
    const status = result.statuses.colleague![`${method} ${path}`];
    expect(`colleague ${method} ${path}: ${status}`).toBe(`colleague ${method} ${path}: 404`);
  }
  expect(result.signed.filter((key) => key.includes(f.excerpt))).toEqual([]);
}

async function checkHistoricalControl(tree: string, f: Awaited<ReturnType<typeof fixture>>) {
  // Only on the suite's own clone, remove the database rule and prove the
  // same historical reader now lists and serves the very same excerpt.
  const base = `/v1/workspaces/${f.scope.workspaceId}`;
  const [policy] = await shared!.admin<{ qual: string }[]>`
      select qual from pg_policies
      where tablename = 'files' and policyname = 'files_read_through_session'`;
  expect(policy?.qual).toBeTruthy();
  await shared!.admin.unsafe("ALTER POLICY files_read_through_session ON files USING (true)");
  try {
    const without = await previousReleaseFileRoutes(tree, {
      ...f.scope,
      readers: [{ name: "colleague", subjectId: f.colleague, principalKind: "human_session" }],
      requests: [{ method: "GET", path: `${base}/files/${f.excerpt}` }],
    });
    expect(without.listed.colleague).toContain(f.excerpt);
    expect(without.statuses.colleague![`GET ${base}/files/${f.excerpt}`]).toBe(200);
  } finally {
    await shared!.admin.unsafe(
      `ALTER POLICY files_read_through_session ON files USING (${policy!.qual})`,
    );
  }
}

test.skipIf(!enabled)(
  "the pinned and pre-rule APIs keep excerpts out of workspace file access",
  async () => {
    const root = resolve(import.meta.dir, "../../..");
    const pin = await readRuntimePostureBaseline(root);
    const f = await fixture();
    for (const source of new Set([pin.sourceCommit, BEFORE_EXCERPT_RULE])) {
      console.log(`Testing file routes from ${source}`);
      const reader = await materializeRuntimePostureBaseline(root, source);
      try {
        await checkFileAccess(reader.root, f);
        if (source === BEFORE_EXCERPT_RULE) await checkHistoricalControl(reader.root, f);
      } finally {
        await reader.cleanup();
      }
    }
  },
  300_000,
);
