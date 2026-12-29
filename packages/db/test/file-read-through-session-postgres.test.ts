import { afterAll, beforeAll, expect, test } from "bun:test";
import postgres from "postgres";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import {
  bootstrapWorkspace,
  createDb,
  createSession,
  getFile,
  getFiles,
  getFilesForSubject,
  getRetainedFileArtifact,
  listFilesForSubject,
  nestedPostgresSqlState,
  recordSandboxFilePublication,
  requireFileForSubject,
  updateArtifactPin,
  updateFileReach,
  updateFileVisibility,
  withSessionRlsActorContext,
} from "../src";
import { assertReadThroughFilesHiddenFromEarlierReleases } from "../src/file-read-authority";

// A recording excerpt (audio or frames a chat's agent fetched from a call or
// dictation) is read only through its chat: the chat's retained-artifact
// routes check that the caller may read the chat (covered with the routes in
// apps/api/test/slack-private-session-files-postgres.test.ts, including a
// reader who left a shared chat). Every read by file id refuses it, for
// every reader, whatever chats they can read: the person whose call it was,
// working in another chat; another member; a files:read key. An ordinary
// file in the same workspace is read on each path, so no refusal here is
// vacuous. Knowledge sources are covered in unified-knowledge-postgres.test.ts.

let shared: SharedTestDatabase;
let client: ReturnType<typeof createDb>;

beforeAll(async () => {
  const acquired = await acquireSharedTestDatabase("file-read-through-session");
  if (!acquired) throw new Error("PostgreSQL unavailable");
  shared = acquired;
  client = createDb(shared.appUrl);
}, 180_000);

afterAll(async () => {
  await client?.close();
  await shared?.release();
}, 60_000);

async function fixture() {
  const external = crypto.randomUUID();
  const member = async (subjectId: string) =>
    (
      await bootstrapWorkspace(client.db, {
        accountExternalSource: "test",
        accountExternalId: external,
        accountName: "Excerpts",
        workspaceExternalSource: "test",
        workspaceExternalId: external,
        workspaceName: "Excerpts",
        subjectId,
      })
    ).workspaceGrants[0]!;
  const owner = `user:${crypto.randomUUID()}`;
  const colleague = `user:${crypto.randomUUID()}`;
  const grant = await member(owner);
  expect((await member(colleague)).workspaceId).toBe(grant.workspaceId);
  const scope = { accountId: grant.accountId, workspaceId: grant.workspaceId! };
  const chat = () =>
    createSession(client.db, {
      ...scope,
      initialMessage: "A call",
      resources: [],
      createdBy: { kind: "subject", subjectId: owner },
      metadata: {},
      model: "scripted-model",
      reasoningEffort: "low",
      latencyMode: "standard",
      sandboxBackend: "none",
    });
  const chatA = await chat();
  const chatB = await chat();
  const insertFile = async (input: {
    readThroughSessionId?: string;
    privateOwner?: string;
    objectKey?: (id: string) => string;
  }) => {
    const id = crypto.randomUUID();
    const objectKey = input.objectKey?.(id) ?? `workspaces/${scope.workspaceId}/files/${id}/a.mp3`;
    await shared.admin`INSERT INTO files(id,account_id,workspace_id,status,filename,safe_filename,
        content_type,size_bytes,sha256,bucket,object_key,private_owner_subject_ids,owner_subject_id,
        read_through_session_id)
      VALUES(${id},${scope.accountId},${scope.workspaceId},'ready','a.mp3','a.mp3','audio/mpeg',4,
        ${"a".repeat(64)},'test',${objectKey},
        ${input.privateOwner ? [input.privateOwner] : null},${input.privateOwner ?? null},
        ${input.readThroughSessionId ?? null})`;
    return id;
  };
  // As prepareRetainedScreenshotArtifact keeps one: no private owner, read
  // through chat A.
  const excerpt = await insertFile({
    readThroughSessionId: chatA.id,
    objectKey: (id) => `workspaces/${scope.workspaceId}/files/${id}/retained/recording-audio.mp3`,
  });
  const ordinary = await insertFile({});
  const ownersPrivate = await insertFile({ privateOwner: owner });
  return { scope, owner, colleague, chatA, chatB, excerpt, ordinary, ownersPrivate };
}

type Reader = { name: string; subjectId: string | null };

function as<T>(reader: Reader, run: () => Promise<T>): Promise<T> {
  return reader.subjectId
    ? withSessionRlsActorContext(
        { subjectId: reader.subjectId, privateFileOwnerSubjectId: reader.subjectId },
        run,
      )
    : run();
}

async function sqlState(run: () => Promise<unknown>): Promise<string | null> {
  try {
    await run();
    return null;
  } catch (error) {
    return nestedPostgresSqlState(error) ?? "error";
  }
}

test("a file read only through its chat is refused on every read by its id", async () => {
  const f = await fixture();
  const readers: Reader[] = [
    { name: "the person whose call it was, from another chat", subjectId: f.owner },
    { name: "another member", subjectId: f.colleague },
    { name: "a files:read key", subjectId: null },
  ];
  const seen = async (reader: Reader, fileId: string) =>
    await as(reader, async () => {
      const subject = { ...f.scope, subjectId: reader.subjectId };
      const listed: string[] = [];
      for (let cursor: string | undefined, page = 0; page < 20; page += 1) {
        const result = await listFilesForSubject(client.db, { ...subject, limit: 50, cursor });
        listed.push(...result.files.map((file) => file.id));
        if (!result.nextCursor) break;
        cursor = result.nextCursor;
      }
      return {
        getFile: (await getFile(client.db, f.scope.workspaceId, fileId))?.id ?? null,
        getFiles: (await getFiles(client.db, f.scope.workspaceId, [fileId])).map((x) => x.id),
        retainedArtifact:
          (await getRetainedFileArtifact(client.db, f.scope.workspaceId, fileId))?.file.id ?? null,
        forSubject: (await getFilesForSubject(client.db, { ...subject, fileIds: [fileId] })).map(
          (x) => x.id,
        ),
        required: await requireFileForSubject(client.db, { ...subject, fileId }).then(
          (file) => file.id,
          (error: Error) => error.message,
        ),
        listed: listed.includes(fileId),
      };
    });
  for (const reader of readers) {
    expect({ reader: reader.name, ...(await seen(reader, f.ordinary)) }).toEqual({
      reader: reader.name,
      getFile: f.ordinary,
      getFiles: [f.ordinary],
      retainedArtifact: f.ordinary,
      forSubject: [f.ordinary],
      required: f.ordinary,
      listed: true,
    });
    expect({ reader: reader.name, ...(await seen(reader, f.excerpt)) }).toEqual({
      reader: reader.name,
      getFile: null,
      getFiles: [],
      retainedArtifact: null,
      forSubject: [],
      required: `File not found: ${f.excerpt}`,
      listed: false,
    });
  }
});

test("a file read only through its chat cannot be shared, published or pinned", async () => {
  const f = await fixture();
  const owner: Reader = { name: "owner", subjectId: f.owner };
  const change = { ...f.scope, actorSubjectId: f.owner, auditSubjectId: f.owner };
  await as(owner, async () => {
    // Visibility and reach: an ordinary Only me file changes; the excerpt is not found.
    expect(
      (
        await updateFileReach(client.db, {
          ...change,
          fileId: f.ownersPrivate,
          reachWorkspaceIds: null,
        })
      ).kind,
    ).toBe("changed");
    expect(
      (
        await updateFileVisibility(client.db, {
          ...change,
          fileId: f.ownersPrivate,
          visibility: "workspace",
        })
      ).kind,
    ).toBe("changed");
    for (const visibility of ["workspace", "private"] as const) {
      expect(
        await updateFileVisibility(client.db, { ...change, fileId: f.excerpt, visibility }),
      ).toEqual({ kind: "not_found" });
    }
    expect(
      await updateFileReach(client.db, { ...change, fileId: f.excerpt, reachWorkspaceIds: null }),
    ).toEqual({ kind: "not_found" });

    // Publication to the workspace's Artifacts, from its own chat or another,
    // and so no pin either.
    expect(
      await sqlState(() =>
        recordSandboxFilePublication(client.db, {
          ...f.scope,
          fileId: f.ordinary,
          sourceSessionId: f.chatB.id,
        }),
      ),
    ).toBeNull();
    expect(
      await sqlState(() =>
        updateArtifactPin(client.db, f.scope, {
          kind: "file",
          artifactId: f.ordinary,
          pinned: true,
        }),
      ),
    ).toBeNull();
    for (const session of [f.chatA, f.chatB]) {
      expect(
        await sqlState(() =>
          recordSandboxFilePublication(client.db, {
            ...f.scope,
            fileId: f.excerpt,
            sourceSessionId: session.id,
          }),
        ),
      ).toBe("42501");
    }
    expect(
      await sqlState(() =>
        updateArtifactPin(client.db, f.scope, {
          kind: "file",
          artifactId: f.excerpt,
          pinned: true,
        }),
      ),
    ).toBe("42501");
  });
  const published = await shared.admin`
    SELECT file_id FROM opengeni_private.sandbox_file_publications
    WHERE workspace_id = ${f.scope.workspaceId}`;
  expect(published.map((row) => row.file_id)).toEqual([f.ordinary]);
});

test("a file's chat mark never changes once it is written", async () => {
  const f = await fixture();
  // As the runtime role, which may update files: clearing the mark would
  // make an excerpt readable by id.
  const app = postgres(shared.appUrl, { max: 1 });
  try {
    const update = (run: (tx: postgres.TransactionSql) => Promise<unknown>) =>
      sqlState(() =>
        app.begin(async (tx) => {
          // As this release's scope statement does (an earlier release does
          // not see the excerpt at all; see the next test).
          await tx`SELECT set_config('opengeni.account_id',${f.scope.accountId},true),
            set_config('opengeni.workspace_id',${f.scope.workspaceId},true),
            set_config('opengeni.subject_id',${f.owner},true),
            set_config('opengeni.file_read_through_session_v1','1',true)`;
          const rows = await run(tx);
          if (!Array.isArray(rows) || rows.length !== 1) throw new Error("no row updated");
        }),
      );
    expect(
      await update(
        (tx) =>
          tx`UPDATE files SET read_through_session_id = NULL WHERE id = ${f.excerpt} RETURNING id`,
      ),
    ).toBe("55000");
    expect(
      await update(
        (tx) =>
          tx`UPDATE files SET read_through_session_id = ${f.chatB.id} WHERE id = ${f.excerpt} RETURNING id`,
      ),
    ).toBe("55000");
    expect(
      await update(
        (tx) =>
          tx`UPDATE files SET read_through_session_id = ${f.chatA.id} WHERE id = ${f.ordinary} RETURNING id`,
      ),
    ).toBe("55000");
    // Other updates still go through, on the excerpt and on an ordinary file.
    expect(
      await update(
        (tx) =>
          tx`UPDATE files SET filename = 'b.mp3', updated_at = now() WHERE id = ${f.excerpt} RETURNING id`,
      ),
    ).toBeNull();
    expect(
      await update(
        (tx) =>
          tx`UPDATE files SET filename = 'b.mp3', updated_at = now() WHERE id = ${f.ordinary} RETURNING id`,
      ),
    ).toBeNull();
  } finally {
    await app.end();
  }
  // Not even the database owner clears it.
  expect(
    await sqlState(
      () => shared.admin`UPDATE files SET read_through_session_id = NULL WHERE id = ${f.excerpt}`,
    ),
  ).toBe("55000");
  const [row] = await shared.admin`
    SELECT read_through_session_id, filename FROM files WHERE id = ${f.excerpt}`;
  expect(row).toEqual({ read_through_session_id: f.chatA.id, filename: "b.mp3" });
});

test("a transaction of a release that predates the rule sees no file read only through its chat", async () => {
  const f = await fixture();
  // As the runtime role, with the tenant settings every release sets but
  // without opengeni.file_read_through_session_v1, which only releases that
  // apply the rule set: what an earlier API or worker does during a rollout,
  // after a rollback or in a rolling self-hosted upgrade.
  const app = postgres(shared.appUrl, { max: 1 });
  try {
    const asRelease = (appliesRule: boolean) =>
      app.begin(async (tx) => {
        await tx`SELECT set_config('opengeni.account_id',${f.scope.accountId},true),
          set_config('opengeni.workspace_id',${f.scope.workspaceId},true),
          set_config('opengeni.subject_id',${f.colleague},true)`;
        if (appliesRule) {
          await tx`SELECT set_config('opengeni.file_read_through_session_v1','1',true)`;
        }
        const listed = await tx<{ id: string }[]>`
          SELECT id FROM files WHERE workspace_id = ${f.scope.workspaceId}`;
        const byId = await tx`SELECT id FROM files WHERE id = ${f.excerpt}`;
        const updated = await tx`
          UPDATE files SET updated_at = now() WHERE id = ${f.excerpt} RETURNING id`;
        return {
          listsOrdinary: listed.some((row) => row.id === f.ordinary),
          listsExcerpt: listed.some((row) => row.id === f.excerpt),
          readsExcerptById: byId.length === 1,
          updatesExcerpt: updated.length === 1,
        };
      });
    expect(await asRelease(false)).toEqual({
      listsOrdinary: true,
      listsExcerpt: false,
      readsExcerptById: false,
      updatesExcerpt: false,
    });
    // This release sees the row; its own reads by id refuse it (first test)
    // and only the chat's routes serve it.
    expect(await asRelease(true)).toEqual({
      listsOrdinary: true,
      listsExcerpt: true,
      readsExcerptById: true,
      updatesExcerpt: true,
    });
    // The setting is transaction-local: the next transaction on the same
    // connection, as a pooled connection would hand to an earlier release,
    // does not inherit it.
    expect((await asRelease(false)).listsExcerpt).toBe(false);
  } finally {
    await app.end();
  }
});

test("no excerpt is kept while the database would not hide it from earlier releases", async () => {
  await assertReadThroughFilesHiddenFromEarlierReleases(client.db);
  await shared.admin.unsafe(
    "ALTER POLICY files_read_through_session ON files RENAME TO files_read_through_session_off",
  );
  try {
    await expect(assertReadThroughFilesHiddenFromEarlierReleases(client.db)).rejects.toThrow(
      "Recording excerpts are not kept until migration 2073_file_read_through_session_earlier_releases is applied",
    );
  } finally {
    await shared.admin.unsafe(
      "ALTER POLICY files_read_through_session_off ON files RENAME TO files_read_through_session",
    );
  }
  await assertReadThroughFilesHiddenFromEarlierReleases(client.db);
});
