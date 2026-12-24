// Values PostgreSQL can't store or compare are the caller's mistake: they are
// refused as validation errors that name the problem, never as internal errors.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import {
  createDb,
  createPostgresSiteDataStore,
  createWorkspace,
  createWorkspaceArtifact,
  SiteDataError,
  type DbClient,
  type SiteDataCaller,
  type SiteDataFilter,
  type SiteDataLimits,
  type SiteDataWriteOp,
} from "../src/index";

const limits: SiteDataLimits = {
  recordBytesPerSite: 1_000_000,
  maxRecordBytes: 10_000,
  maxCollectionsPerSite: 5,
  fileBytesPerSite: 1_000_000,
  maxFileBytes: 100_000,
  workspaceBytes: 10_000_000,
  maxRecordsPerCollection: 1_000,
  viewerWritesPerMinute: 1_000,
  siteWritesPerMinute: 1_000,
  viewerReadsPerMinute: 1_000,
  managerWritesPerMinute: 1_000,
  siteValidationMsPerMinute: 5_000,
  workspaceValidationMsPerMinute: 20_000,
};

let shared: SharedTestDatabase;
let client: DbClient;
let caller: SiteDataCaller;

beforeAll(async () => {
  const acquired = await acquireSharedTestDatabase("site-data-bad-values");
  if (!acquired) throw new Error("PostgreSQL test database unavailable");
  shared = acquired;
  client = createDb(shared.appUrl, { max: 2 });
  const [account] =
    await shared.admin`insert into managed_accounts (name) values ('Bad values') returning id`;
  const accountId = String(account!.id);
  const workspaceId = (await createWorkspace(client.db, { accountId, name: "Bad values" })).id;
  const created = await createWorkspaceArtifact(client.db, {
    accountId,
    workspaceId,
    artifactId: crypto.randomUUID(),
    slug: `bad-values-${crypto.randomUUID().slice(0, 8)}`,
    title: "Bad values",
    description: null,
    visibility: "workspace_shared",
    ownerSubjectId: null,
    contentKey: `bad-values/${crypto.randomUUID()}.html`,
    contentSha256: "a".repeat(64),
    sizeBytes: 16,
    sourceKey: null,
    sourceSha256: null,
    sourceSizeBytes: null,
    operationKey: crypto.randomUUID(),
    actorSubjectId: "user:owner",
    sourceSessionId: null,
    sourceTurnId: null,
    sourceAttemptId: null,
    sourceExecutionGeneration: null,
    sourceToolName: null,
    persistContent: async () => undefined,
    discardContent: async () => undefined,
  });
  caller = {
    accountId,
    workspaceId,
    siteId: created.artifact.id,
    role: "manager",
    principal: "user:owner",
    actor: "user:owner",
    framed: false,
  };
  const store = createPostgresSiteDataStore(client.db);
  await store.defineCollection(caller, { name: "notes", accessMode: "shared" }, limits);
  await store.write(
    caller,
    [{ op: "insert", collection: "notes", key: "one", data: { text: "a", n: 1 } }],
    { limits },
  );
}, 180_000);

afterAll(async () => {
  await client?.close().catch(() => undefined);
  await shared?.release();
}, 180_000);

const failure = (run: Promise<unknown>) =>
  run.then(
    () => "resolved",
    (error: unknown) =>
      error instanceof SiteDataError ? `${error.code}: ${error.message}` : `INTERNAL: ${error}`,
  );

const badText: Array<[string, string]> = [
  ["NUL", "a\u0000b"],
  ["an unpaired surrogate", "a\ud800b"],
];

for (const [label, text] of badText) {
  const writes: Array<[string, SiteDataWriteOp]> = [
    ["data", { op: "insert", collection: "notes", data: { text } }],
    ["a field name", { op: "insert", collection: "notes", data: { [text]: 1 } }],
    ["a put", { op: "put", collection: "notes", key: "up", data: { text } }],
    ["a patch", { op: "patch", collection: "notes", key: "one", data: { text } }],
  ];
  for (const [place, op] of writes)
    test(`a write with ${label} in ${place} is a validation error`, async () => {
      const store = createPostgresSiteDataStore(client.db);
      const good: SiteDataWriteOp = { op: "insert", collection: "notes", data: { text: "ok" } };
      const error = await store.write(caller, [good, op], { limits }).catch((caught) => caught);
      expect(error).toBeInstanceOf(SiteDataError);
      expect(error).toMatchObject({ code: "validation", details: { index: 1 } });
      expect(error.message).toStartWith("Text can't contain");
    });

  test(`a query filtering on ${label} is a validation error`, async () => {
    const store = createPostgresSiteDataStore(client.db);
    for (const field of label === "NUL" ? ["text", "$key"] : ["text"])
      expect({
        field,
        result: await failure(
          store.query(caller, {
            collection: "notes",
            where: [{ field, op: "eq", value: text }],
          }),
        ),
      }).toEqual({ field, result: expect.stringMatching(/^validation:/u) });
  });
}

const badFilters: SiteDataFilter[] = [
  { field: "$createdAt", op: "gt", value: "2026-02-30T00:00:00Z" },
  { field: "$updatedAt", op: "lt", value: "2026-13-01T00:00:00Z" },
  { field: "$version", op: "gt", value: 2 ** 40 },
];
for (const filter of badFilters)
  test(`${filter.field} ${filter.op} ${filter.value} is a validation error`, async () => {
    const store = createPostgresSiteDataStore(client.db);
    expect(
      await failure(store.query(caller, { collection: "notes", where: [filter] })),
    ).toStartWith("validation:");
  });

test("a record key or file name holding NUL is a validation error", async () => {
  const store = createPostgresSiteDataStore(client.db);
  const key = "a\u0000b";
  const op: SiteDataWriteOp = { op: "insert", collection: "notes", key, data: { text: "ok" } };
  expect(await failure(store.write(caller, [op], { limits }))).toStartWith("validation:");
  expect(await failure(store.get(caller, "notes", { key }))).toStartWith("validation:");
  const file = {
    id: crypto.randomUUID(),
    name: key,
    contentType: "text/plain",
    sizeBytes: 1,
    sha256: "a".repeat(64),
    objectKey: "bad-values/file",
    scope: "shared" as const,
  };
  expect(await failure(store.insertFile(caller, file, { limits }))).toStartWith("validation:");
});

test("text that only spells the escapes is stored as written", async () => {
  const store = createPostgresSiteDataStore(client.db);
  const text = "\\u0000 \\ud800 \ud83d\ude00";
  const { results } = await store.write(
    caller,
    [{ op: "insert", collection: "notes", data: { text } }],
    { limits },
  );
  expect(results[0]).toMatchObject({ record: { data: { text } } });
});
