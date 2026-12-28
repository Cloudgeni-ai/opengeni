import { expect, test } from "bun:test";
import { ArtifactCatalogListQuery } from "@opengeni/contracts";
import { PgDialect } from "drizzle-orm/pg-core";
import type { SQL } from "drizzle-orm";
import {
  listArtifactCatalogCandidates,
  recordSandboxFilePublication,
  updateArtifactPin,
} from "../src/artifact-catalog";
import type { Database } from "../src/database";

const scope = {
  accountId: "10000000-0000-4000-8000-000000000001",
  workspaceId: "20000000-0000-4000-8000-000000000002",
};
const sessionId = "30000000-0000-4000-8000-000000000003";
const snapshotAt = "2026-08-01T00:00:00.000Z";

function databaseFixture() {
  const queries: Array<{ sql: string; params: unknown[] }> = [];
  const db = {
    transaction: async (fn: (tx: unknown) => Promise<unknown>) => fn(db),
    execute: async (sql: SQL) => {
      const query = new PgDialect().sqlToQuery(sql);
      queries.push(query);
      if (query.sql.includes("current_setting('opengeni.account_id'"))
        return { rows: [{ account_id: scope.accountId, workspace_id: scope.workspaceId }] };
      return { rows: [] };
    },
  };
  return { db: db as unknown as Database, queries };
}

test("catalog query adapts only existing output domains and parameterizes literal title search", async () => {
  const { db, queries } = databaseFixture();
  const query = ArtifactCatalogListQuery.parse({
    q: "%_'; DROP TABLE files;--",
    sourceSessionId: sessionId,
    kind: "site",
    sort: "title",
  });
  expect(
    await listArtifactCatalogCandidates(db, scope, {
      query,
      kinds: ["site", "document", "image", "file"],
      siteViewer: { privateSubject: null },
      snapshotAt,
      limit: 101,
    }),
  ).toEqual([]);
  const statement = queries.at(-1)!;
  for (const domain of [
    "workspace_artifacts",
    "editable_artifacts",
    "generated_image_artifacts",
    "list_sandbox_file_publications",
  ])
    expect(statement.sql).toContain(domain);
  for (const absent of [
    "session_events",
    "session_history_items",
    "retained_screenshot_artifacts",
    "file_uploads",
    "object_key",
    "bucket",
    "sandbox_path",
  ])
    expect(statement.sql).not.toContain(absent);
  expect(statement.sql).toContain("strpos(lower(title), lower(");
  expect(statement.sql).not.toContain("DROP TABLE");
  expect(statement.params).toContain(query.q);
  expect(statement.params).toContain(scope.accountId);
  expect(statement.params).toContain(scope.workspaceId);
  expect(statement.params).toContain(`{${sessionId}}`);
});

test("a chat and its sub-sessions are one candidate query over an authorized session list", async () => {
  const { db, queries } = databaseFixture();
  const child = "30000000-0000-4000-8000-000000000004";
  await listArtifactCatalogCandidates(db, scope, {
    // The explicit list replaces the single source filter.
    query: ArtifactCatalogListQuery.parse({
      sourceSessionId: sessionId,
      includeSubSessions: "true",
    }),
    kinds: ["site", "document", "image", "file"],
    siteViewer: { privateSubject: null },
    snapshotAt,
    limit: 101,
    sourceSessionIds: [sessionId, child],
  });
  const statement = queries.at(-1)!;
  expect(queries.filter((query) => query.sql.includes("WITH candidates"))).toHaveLength(1);
  expect(statement.params).toContain(`{${sessionId},${child}}`);
  expect(statement.sql).toContain("sv.source_session_id = ANY(");
  expect(statement.sql).toContain("l.session_id = ANY(");
  expect(statement.sql).toContain("g.session_id = ANY(");
  const published = statement.params.find(
    (param) => typeof param === "string" && param.includes('"kinds"'),
  ) as string;
  expect(JSON.parse(published)).toMatchObject({ sourceSessionIds: [sessionId, child] });
  expect(JSON.parse(published)).not.toHaveProperty("sourceSessionId");

  for (const sourceSessionIds of [
    [],
    ["not-a-uuid"],
    [`${sessionId}}`],
    Array.from({ length: 202 }, () => sessionId),
  ])
    await expect(
      listArtifactCatalogCandidates(db, scope, {
        query: ArtifactCatalogListQuery.parse({}),
        kinds: ["file"],
        siteViewer: { privateSubject: null },
        snapshotAt,
        limit: 10,
        sourceSessionIds,
      }),
    ).rejects.toThrow("Invalid catalog source sessions");
});

test("catalog keysets retain microseconds and stable domain/native-ID ties for every sort", async () => {
  for (const sort of ["title", "newest", "updated"] as const) {
    const { db, queries } = databaseFixture();
    const after = {
      key: sort === "title" ? "report" : "2026-08-01T00:00:00.000001",
      kind: "site" as const,
      id: "40000000-0000-4000-8000-000000000004",
    };
    await listArtifactCatalogCandidates(db, scope, {
      query: ArtifactCatalogListQuery.parse({ sort }),
      kinds: ["site"],
      siteViewer: { privateSubject: null },
      snapshotAt,
      after,
      limit: 100,
    });
    const statement = queries.at(-1)!;
    expect(statement.params).toContain(after.key);
    expect(statement.params).toContain(after.id);
    expect(statement.sql).toContain('kind COLLATE "C", id COLLATE "C"');
    expect(statement.sql).toContain("ORDER BY pinned DESC");
    expect(statement.sql).toContain("pinned <");
    expect(statement.params).toContain(false);
    expect(statement.sql).toContain(sort === "title" ? "ASC" : "DESC");
    if (sort !== "title") expect(statement.sql).toContain("HH24:MI:SS.US");
  }
});

test("pins use a scoped capability and both candidate limits carry the pin frontier", async () => {
  const { db, queries } = databaseFixture();
  await updateArtifactPin(db, scope, { kind: "file", artifactId: "native", pinned: true });
  expect(queries.at(-1)!.sql).toContain("opengeni_private.update_artifact_pin(");
  expect(queries.at(-1)!.params).toContain("file");
  const after = { kind: "image" as const, id: "native", key: "report", pinned: true };
  await listArtifactCatalogCandidates(db, scope, {
    query: ArtifactCatalogListQuery.parse({ sort: "title" }),
    kinds: ["file", "image", "site"],
    siteViewer: { privateSubject: null },
    snapshotAt,
    after,
    limit: 100,
  });
  const statement = queries.at(-1)!;
  expect(statement.sql).toContain("list_sandbox_file_publications_pinned");
  expect(statement.sql).toContain(
    "pins.kind = candidates.kind AND pins.artifact_id = candidates.id",
  );
  expect(statement.sql).toContain("ORDER BY pinned DESC");
  const input = statement.params.find(
    (param) => typeof param === "string" && param.startsWith("{"),
  );
  expect(JSON.parse(input as string).after).toEqual(after);
  expect(statement.params).toContain(true);
});

test("Images filter includes explicit sandbox publications with origin independent from public kind", async () => {
  const { db, queries } = databaseFixture();
  await listArtifactCatalogCandidates(db, scope, {
    query: ArtifactCatalogListQuery.parse({ kind: "image" }),
    kinds: ["image"],
    siteViewer: { privateSubject: null },
    snapshotAt,
    limit: 100,
  });
  const statement = queries.at(-1)!;
  expect(statement.sql).toContain("generated_image_artifacts");
  expect(statement.sql).toContain("list_sandbox_file_publications");
  expect(statement.sql).toContain("'sandbox_file'::text AS origin");
  expect(statement.sql).toContain("'generated_image'::text AS origin");
  const input = statement.params.find(
    (param) => typeof param === "string" && param.startsWith("{"),
  );
  expect(JSON.parse(input as string).kinds).toEqual(["image"]);
});

test("empty authority does not query and publication records only via the scoped capability", async () => {
  const { db, queries } = databaseFixture();
  expect(
    await listArtifactCatalogCandidates(db, scope, {
      query: ArtifactCatalogListQuery.parse({}),
      kinds: [],
      siteViewer: { privateSubject: null },
      snapshotAt,
      limit: 1,
    }),
  ).toEqual([]);
  expect(queries).toHaveLength(0);
  await recordSandboxFilePublication(db, {
    ...scope,
    fileId: "40000000-0000-4000-8000-000000000004",
    sourceSessionId: sessionId,
  });
  expect(queries.at(-1)!.sql).toContain("select opengeni_private.record_sandbox_file_publication(");
  expect(queries.every(({ sql }) => !/\b(insert|update|delete)\b/i.test(sql))).toBe(true);
});
