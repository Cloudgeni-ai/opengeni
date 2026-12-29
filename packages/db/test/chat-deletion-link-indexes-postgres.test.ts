// Deleting a chat removes its turns, attempts and everything else that belongs
// to them. For every such row PostgreSQL looks for rows that still refer to it.
// Without an index each of those looks reads a whole table, so deleting one
// chat gets slower the more chats everybody else has.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import postgres from "postgres";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";

const realDatabase = process.env.OPENGENI_REQUIRE_REAL_DB === "1";
let database: SharedTestDatabase | null = null;
let admin: ReturnType<typeof postgres> | null = null;

beforeAll(async () => {
  if (!realDatabase) return;
  database = await acquireSharedTestDatabase("chat-deletion-link-indexes");
  if (!database) throw new Error("Real PostgreSQL is required for the chat deletion indexes");
  admin = postgres(database.adminUrl, { max: 1 });
}, 600_000);

afterAll(async () => {
  await admin?.end();
  await database?.release();
}, 180_000);

// The links that are looked up for every turn, attempt or chat, on the tables
// that grow with every turn, command, screenshot or tool call.
const links = [
  "company_brain_context_selection_attempt_fk",
  "company_brain_context_selection_turn_context_snapshot_fk",
  "retained_screenshot_artifacts_attempt_fk",
  "sandbox_workspace_mutation_admissions_workspace_turn_fk",
  "session_attempt_codemode_calls_approval_request_id_fkey",
  "session_command_receipts_actor_attempt_fk",
  "session_command_receipts_target_turn_fk",
  "session_turn_attempts_workspace_turn_fk",
  "session_turns_workspace_active_attempt_fk",
  "sessions_forked_from_session_account_fk",
  "sessions_workspace_policy_session_fk",
];

describe.skipIf(!realDatabase)("links checked when a chat is deleted", () => {
  test("can each be looked up in an index", async () => {
    // An index counts when its first columns are exactly those of the key and
    // it covers every row where the key is set.
    const rows = await admin!<{ link: string; indexes: string[] }[]>`
      select link.conname as link, array(
        select candidate.indexrelid::regclass::text from pg_index candidate
        where candidate.indrelid = link.conrelid and candidate.indisvalid
          and candidate.indnkeyatts >= cardinality(link.conkey)
          and not exists (
            select 1 from generate_series(0, cardinality(link.conkey) - 1) position
            where candidate.indkey[position] <> all (link.conkey)
          )
          and (
            candidate.indpred is null
            or pg_get_expr(candidate.indpred, candidate.indrelid) in (
              select format('(%I IS NOT NULL)', attribute.attname) from pg_attribute attribute
              where attribute.attrelid = link.conrelid and attribute.attnum = any (link.conkey)
            )
          )
      ) as indexes
      from pg_constraint link
      where link.contype = 'f' and link.conname = any (${links})
      order by 1`;
    expect(rows.map((row) => row.link)).toEqual(links);
    expect(rows.filter((row) => row.indexes.length === 0)).toEqual([]);
  }, 60_000);
});
