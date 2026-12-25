// A person can delete a file that was published to Artifacts, for good. These
// tests keep every way something else can still need the file, and run under a
// database owner that bypasses row security and one that does not: the check
// reads rows the person deleting the file may not see.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { sql } from "drizzle-orm";
import type postgres from "postgres";
import {
  createSession,
  deletePublishedFile,
  withSessionRlsActorContext,
  type Database,
} from "../src";
import type { DbClient } from "../src";
import {
  attachment,
  bucket,
  fileNames,
  fileUses,
  insertFile,
  uuid,
} from "./helpers/file-references";
import { provisionMemberOrganization } from "./helpers/member-organization";
import {
  acquireOwnerPostureDatabase,
  ownerPostures,
  underOwnerPosture,
  type OwnerPostureDatabase,
} from "./helpers/owner-posture";

let database: OwnerPostureDatabase;
beforeAll(async () => {
  database = await acquireOwnerPostureDatabase("published-file-deletion");
  await allow(true);
}, 180_000);
afterAll(async () => await database?.release(), 180_000);

/** Withheld until a later release grants it; every test but one runs with the grant. */
const allow = async (granted: boolean) =>
  await database.admin.unsafe(
    `${granted ? "grant" : "revoke"} execute on function
      opengeni_private.delete_published_file_v1(uuid, uuid, uuid)
      ${granted ? "to" : "from"} opengeni_app`,
  );

type Fixture = Awaited<ReturnType<typeof provision>>;

async function provision(client: DbClient) {
  const org = await provisionMemberOrganization(client, database.admin);
  const [membership] = await database.admin<{ personal: string }[]>`
    select personal_workspace_id as personal from organization_memberships where id = ${org.member.id}`;
  return {
    client,
    account: org.organizationId,
    shared: org.workspaceId,
    personal: membership!.personal,
    member: org.targetSubject,
    colleague: org.ownerSubject,
  };
}

/** Seed as the superuser without triggers: only the rows matter here. */
const seed = async <T>(body: (tx: postgres.TransactionSql) => Promise<T>): Promise<T> => {
  let result!: T;
  await database.admin.begin(async (tx) => {
    await tx`set local session_replication_role = replica`;
    result = await body(tx);
  });
  return result;
};

/** A finished file somebody published to the shared workspace's Artifacts, pinned there. */
async function published(
  tx: postgres.TransactionSql,
  on: Fixture,
  input: Parameters<typeof insertFile>[3] = {},
) {
  const file = await insertFile(tx, on, on.shared, input);
  await fileUses["published from a sandbox"]!(tx, on, "", file.id);
  await tx`insert into opengeni_private.artifact_catalog_pins (account_id, workspace_id, kind, artifact_id)
    values (${on.account}, ${on.shared}, 'file', ${file.id})`;
  await tx`insert into file_uploads (file_id, status, expires_at, account_id, workspace_id)
    values (${file.id}, 'completed', now(), ${on.account}, ${on.shared})`;
  return file;
}

const remove = async (
  on: Fixture,
  fileId: string,
  person = on.member,
  db: Database = on.client.db,
) =>
  await withSessionRlsActorContext(
    { subjectId: person, privateFileOwnerSubjectId: person },
    async () =>
      await deletePublishedFile(db, {
        accountId: on.account,
        workspaceId: on.shared,
        fileId,
        actorSubjectId: person,
        auditSubjectId: person,
      }),
  );

/** What is left of a file: its rows by table, and what waits to leave storage. */
async function remains(fileId: string, key: string) {
  const [row] = await database.admin`select
    (select count(*)::int from files where id = ${fileId}) as file,
    (select count(*)::int from file_uploads where file_id = ${fileId}) as upload,
    (select count(*)::int from opengeni_private.sandbox_file_publications where file_id = ${fileId}) as publication,
    (select count(*)::int from opengeni_private.artifact_catalog_pins where artifact_id = ${fileId}) as pin,
    (select count(*)::int from audit_events where action = 'file.deleted' and target_id = ${fileId}) as audit,
    (select count(*)::int from workspace_deletion_cleanup_outbox where kind = 'object'
      and target_key = ${key} and bucket = ${bucket} and claim_id is null) as waiting`;
  return { ...row };
}
const whole = { file: 1, upload: 1, publication: 1, pin: 1, audit: 0, waiting: 0 };
const gone = { file: 0, upload: 0, publication: 0, pin: 0, audit: 1, waiting: 1 };

const chatOf = async (on: Fixture, subject: string, workspaceId: string = on.shared) =>
  (
    await createSession(on.client.db, {
      accountId: on.account,
      workspaceId,
      initialMessage: "Hello",
      resources: [],
      metadata: {},
      createdBy: { kind: "subject", subjectId: subject },
      subjectId: subject,
      model: "m",
      reasoningEffort: "medium",
      latencyMode: "standard",
      sandboxBackend: "none",
      visibility: "user_private",
    } as Parameters<typeof createSession>[1])
  ).id;

/** A decision card in a chat; its pictures are files by id. */
const insertCard = async (
  tx: postgres.TransactionSql,
  on: Fixture,
  chat: string,
  content: postgres.JSONValue,
  state: "waiting" | "assumed" | "answered" | "withdrawn" = "waiting",
) =>
  await tx`insert into decision_cards (id, account_id, workspace_id, session_id, card_key, kind,
      state, title, content, settled_at, answer_id, assumed)
    values (${uuid()}, ${on.account}, ${on.shared}, ${chat}, ${uuid()}, 'decision', ${state},
      'Which logo?', ${tx.json(content)}, ${state === "waiting" ? null : new Date()},
      ${state === "answered" ? uuid() : null},
      ${state === "assumed" ? tx.json({ pick: "A", early: false }) : null})`;

async function insertDocument(tx: postgres.TransactionSql, on: Fixture, file: string) {
  const [id, base] = [uuid(), uuid()];
  await tx`insert into document_bases (id, name, account_id, workspace_id)
    values (${base}, 'Documents', ${on.account}, ${on.shared})`;
  await tx`insert into documents (id, base_id, file_id, title, account_id, workspace_id,
      origin_workspace_id, authority_kind, authority_workspace_id, authority_subject_id, created_by,
      visibility)
    values (${id}, ${base}, ${file}, 'Notes', ${on.account}, ${on.shared}, ${on.shared}, 'personal',
      ${on.shared}, ${on.colleague}, ${on.colleague}, 'private')`;
}

/** These belong to the chat that made them, so they are never deleted alone. */
const chatsOwn = ["generated image", "generated video", "retained screenshot"];

for (const posture of ownerPostures)
  describe(`owner with ${posture}`, () => {
    test("deletes the rows and records the stored object in one transaction", async () => {
      await underOwnerPosture(database, posture, async (client) => {
        const on = await provision(client);
        const [shared, own, next] = await seed(async (tx) => [
          await published(tx, on, { owner: on.colleague }),
          await published(tx, on, { owner: on.member, private: true }),
          await published(tx, on),
        ]);
        // Shared: whoever may delete here. Only me: its owner.
        expect(await remove(on, shared!.id)).toEqual({ kind: "deleted" });
        expect(await remains(shared!.id, shared!.key)).toEqual(gone);
        expect(await remove(on, own!.id)).toEqual({ kind: "deleted" });
        expect(await remains(own!.id, own!.key)).toEqual(gone);
        expect(await remove(on, own!.id)).toEqual({ kind: "not_found" });

        // If anything after it fails, neither the row nor the object goes.
        const failed = client.db.transaction(async (tx) => {
          expect(await remove(on, next!.id, on.member, tx as unknown as Database)).toEqual({
            kind: "deleted",
          });
          throw new Error("rolled back");
        });
        expect(await failed.catch((error: Error) => error.message)).toBe("rolled back");
        expect(await remains(next!.id, next!.key)).toEqual(whole);
      });
    }, 180_000);

    test("deletes nothing while the database withholds it", async () => {
      await underOwnerPosture(database, posture, async (client) => {
        const on = await provision(client);
        const file = await seed(async (tx) => await published(tx, on));
        await allow(false);
        try {
          expect(await remove(on, file.id)).toEqual({ kind: "not_available" });
          expect(await remains(file.id, file.key)).toEqual(whole);
        } finally {
          await allow(true);
        }
      });
    }, 180_000);

    test("the routine works only in the workspace the request is in", async () => {
      await underOwnerPosture(database, posture, async (client) => {
        const on = await provision(client);
        const file = await seed(async (tx) => await published(tx, on));
        const outside = client.db.transaction(async (tx) => {
          await tx.execute(sql`select set_config('opengeni.account_id', ${on.account}, true),
            set_config('opengeni.workspace_id', ${on.personal}, true)`);
          await tx.execute(sql`select opengeni_private.delete_published_file_v1(
            ${on.account}::uuid, ${on.shared}::uuid, ${file.id}::uuid)`);
        });
        const refusal = await outside.catch(
          (error: { cause?: { message?: string } }) => error.cause,
        );
        expect(refusal).toMatchObject({ message: "file deletion scope is invalid" });
        expect(await remains(file.id, file.key)).toEqual(whole);
      });
    }, 180_000);

    test("nobody else can delete an Only me file, or learn that it exists", async () => {
      await underOwnerPosture(database, posture, async (client) => {
        const on = await provision(client);
        const file = await seed(
          async (tx) => await published(tx, on, { owner: on.member, private: true }),
        );
        // The colleague owns the organization and administers the workspace.
        const hidden = await remove(on, file.id, on.colleague);
        expect(hidden).toEqual(await remove(on, uuid(), on.colleague));
        expect(hidden).toEqual({ kind: "not_found" });
        expect(await remains(file.id, file.key)).toEqual(whole);
      });
    }, 180_000);

    test("refuses a file that something still uses", async () => {
      await underOwnerPosture(database, posture, async (client) => {
        const on = await provision(client);
        const chat = await chatOf(on, on.colleague);
        const uses: typeof fileUses = {
          ...fileUses,
          ...fileNames,
          "a colleague's private document": (tx, _on, _chat, file) => insertDocument(tx, on, file),
          "a document's search chunk": (tx, _on, _chat, file) =>
            tx`insert into document_chunks (document_id, base_id, file_id, chunk_index, text,
                embedding, embedding_model, account_id, workspace_id, authority_workspace_id)
              values (${uuid()}, ${uuid()}, ${file}, 0, 'Notes', array_fill(0, array[3072])::vector,
                'm', ${on.account}, ${on.shared}, ${on.shared})`,
          "a picture on a card that waits": (tx, _on, _chat, file) =>
            insertCard(tx, on, chat, { pictures: [{ fileId: file, alt: "Logo" }] }),
          "a picture of a choice on a card that waits": (tx, _on, _chat, file) =>
            insertCard(tx, on, chat, {
              choices: [{ id: "a", label: "A", picture: { fileId: file.toUpperCase(), alt: "A" } }],
            }),
          "a picture on a card its agent went on without": (tx, _on, _chat, file) =>
            insertCard(tx, on, chat, { pictures: [{ fileId: file, alt: "Logo" }] }, "assumed"),
        };
        delete uses["published from a sandbox"];
        const outcome: Record<string, unknown> = {};
        const expected: Record<string, unknown> = {};
        for (const [label, use] of Object.entries(uses)) {
          const file = await seed(async (tx) => {
            const made = await published(tx, on);
            await use(tx, on, chat, made.id);
            return made;
          });
          expected[label] = {
            kind: chatsOwn.includes(label) ? "not_deletable" : "in_use",
            ...whole,
          };
          outcome[label] = {
            ...(await remove(on, file.id)),
            ...(await remains(file.id, file.key)),
          };
        }
        expect(outcome).toEqual(expected);
      });
    }, 180_000);

    test("an Only me file can be in use in another workspace of its owner", async () => {
      await underOwnerPosture(database, posture, async (client) => {
        const on = await provision(client);
        const elsewhere = uuid();
        await database.admin`insert into workspaces (id, account_id, name, external_source, external_id)
          values (${elsewhere}, ${on.account}, 'Second', 'test', ${uuid()})`;
        await database.admin`insert into workspace_inference_controls (account_id, workspace_id)
          values (${on.account}, ${elsewhere})`;
        await database.admin`insert into workspace_memberships (account_id, workspace_id, subject_id, role, permissions)
          values (${on.account}, ${elsewhere}, ${on.member}, 'member', '["sessions:read"]'::jsonb)`;
        const usedIn = async (workspaceId: string, reach: string[] | null) => {
          const chat = await chatOf(on, on.member, workspaceId);
          const file = await seed(async (tx) => {
            const made = await published(tx, on, { owner: on.member, private: true });
            await tx`update files set reach_workspace_ids = ${reach} where id = ${made.id}`;
            await tx`update sessions set resources = ${tx.json(attachment(made.id))} where id = ${chat}`;
            return made;
          });
          return (await remove(on, file.id)).kind;
        };
        expect(await usedIn(on.personal, [])).toBe("in_use");
        expect(await usedIn(elsewhere, [elsewhere])).toBe("in_use");
        expect(await usedIn(elsewhere, null)).toBe("in_use");
        // It doesn't work there, so that chat can't read it anyway.
        expect(await usedIn(elsewhere, [])).toBe("deleted");
      });
    }, 180_000);

    test("only a published file, and only a deletion that asks for it", async () => {
      await underOwnerPosture(database, posture, async (client) => {
        const on = await provision(client);
        const chat = await chatOf(on, on.colleague);
        for (const settled of ["answered", "withdrawn"] as const) {
          const file = await seed(async (tx) => {
            const made = await published(tx, on);
            await insertCard(
              tx,
              on,
              chat,
              { pictures: [{ fileId: made.id, alt: "Logo" }] },
              settled,
            );
            return made;
          });
          expect(await remove(on, file.id)).toEqual({ kind: "deleted" });
        }
        const [upload, output, excerpt, sent, other] = await seed(async (tx) => {
          const saved = await published(tx, on);
          await tx`update files set object_key = ${`workspaces/${on.shared}/files/${saved.id}/tool-results/a`}
            where id = ${saved.id}`;
          const slackCopy = await published(tx, on);
          await fileUses["sent to a colleague's private Slack thread"]!(tx, on, chat, slackCopy.id);
          await tx`update opengeni_private.slack_file_upload_operations
            set phase = 'completed', slack_file_id = 'F1' where file_id = ${slackCopy.id}`;
          return [
            await insertFile(tx, on, on.shared),
            saved,
            await published(tx, on, { throughChat: chat }),
            slackCopy,
            await published(tx, on),
          ];
        });
        expect(await remove(on, upload!.id)).toEqual({ kind: "not_deletable" });
        expect(await remove(on, output!.id)).toEqual({ kind: "not_deletable" });
        // A recording excerpt is read through its chat alone, never by its id.
        expect(await remove(on, excerpt!.id)).toEqual({ kind: "not_found" });
        // Slack already has its own copy.
        expect(await remove(on, sent!.id)).toEqual({ kind: "deleted" });

        // Other deletions of a file go on as before, also after one of these.
        await client.db.transaction(async (tx) => {
          const scope = sql`select set_config('opengeni.account_id', ${on.account}, true),
            set_config('opengeni.workspace_id', ${on.shared}, true)`;
          await tx.execute(scope);
          await tx.execute(sql`delete from files where id = ${other!.id}`);
        });
        expect(await remains(other!.id, other!.key)).toEqual({
          ...gone,
          pin: 1,
          audit: 0,
          waiting: 0,
        });
      });
    }, 180_000);
  });
