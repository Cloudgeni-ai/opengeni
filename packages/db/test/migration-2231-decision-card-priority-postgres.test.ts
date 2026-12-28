import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtemp, readdir, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  acquireOwnerMigratedTestDatabase,
  type OwnerMigratedTestDatabase,
} from "@opengeni/testing/shared-pg";
import { migrate } from "../src/migrate";
import { provisionRoles } from "../src/provision-roles";

// Migration 2231: cards that already wait take their place by priority, and a
// release from before it can still write its cards. Migration 2233, which lets
// a card close with its agent's own assumption, leaves every one as it was, and
// 2234 adds the table that holds the priority of a request.

const MIGRATION = "2231_decision_card_priority.sql";

setDefaultTimeout(180_000);

let owned: OwnerMigratedTestDatabase | null = null;
let migrations: string | null = null;

beforeAll(async () => {
  owned = await acquireOwnerMigratedTestDatabase("decision-card-priority");
  if (!owned) {
    if (process.env.OPENGENI_REQUIRE_REAL_DB === "1") throw new Error("PostgreSQL required");
    return;
  }
  const shipped = new URL("../drizzle/", import.meta.url).pathname;
  migrations = await mkdtemp(join(tmpdir(), "decision-card-priority-"));
  for (const file of await readdir(shipped)) {
    if (file.endsWith(".sql") && file < MIGRATION) {
      await symlink(join(shipped, file), join(migrations, file));
    }
  }
  await migrate(owned.ownerUrl, undefined, { migrationsDirectory: migrations });
  await provisionRoles(owned.adminUrl, { appPassword: owned.appPassword, rlsStrategy: "force" });
}, 900_000);

afterAll(async () => {
  await owned?.release();
  if (migrations) await rm(migrations, { recursive: true, force: true });
}, 180_000);

test("waiting cards get their kind's priority, their deadline and their age", async () => {
  if (!owned) return;
  const { admin } = owned;
  const scope = {
    account: crypto.randomUUID(),
    workspace: crypto.randomUUID(),
    session: crypto.randomUUID(),
  };
  await admin`insert into managed_accounts (id, name) values (${scope.account}, 'Cards')`;
  await admin`
    insert into workspaces (id, account_id, name)
    values (${scope.workspace}, ${scope.account}, 'Cards')`;
  await admin.begin(async (tx) => {
    // Only a chat for the cards to belong to: the rules for starting one don't matter here.
    await tx`set local session_replication_role = replica`;
    await tx`
      insert into sessions (
        id, account_id, workspace_id, initial_message, model, reasoning_effort, latency_mode,
        sandbox_backend, sandbox_group_id, tool_policy, root_session_id, nested_agent_depth,
        effective_max_nested_agent_depth, nested_agent_depth_policy_source)
      values (${scope.session}, ${scope.account}, ${scope.workspace}, 'Work', 'scripted-model',
        'low', 'standard', 'none', ${scope.session},
        jsonb_build_object('mode', 'workspace_default', 'inheritedFromSessionId', null),
        ${scope.session}, 0, 1, 'default')`;
  });
  const createdAt = new Date("2026-12-01T08:00:00Z");
  const decideBy = new Date("2026-12-02T08:00:00Z");
  /** As the release before the migration writes a card. */
  const card = async (key: string, kind: string, due: Date | null) => {
    const id = crypto.randomUUID();
    await admin`
      insert into decision_cards (
        id, account_id, workspace_id, session_id, card_key, kind, title, content, decide_by,
        created_at)
      values (${id}, ${scope.account}, ${scope.workspace}, ${scope.session}, ${key}, ${kind},
        ${key}, '{}'::jsonb, ${due}, ${createdAt})`;
    await admin`
      insert into decision_card_places (
        account_id, workspace_id, card_id, subject_id, kind, place)
      values (${scope.account}, ${scope.workspace}, ${id}, 'user:ada', ${kind}, 7)`;
    return id;
  };
  const places = async (ids: string[]) => [
    ...(await admin`
      select place.priority, place.priority_by_person as theirs, place.decide_by as due,
        place.created_at as since, card.priority as given
      from decision_card_places place join decision_cards card on card.id = place.card_id
      where card.id = any(${ids}::uuid[]) order by card.kind`),
  ];
  const before = [await card("ship", "decision", decideBy), await card("note", "fyi", null)];
  const settled = [await card("answered", "decision", null), await card("back", "decision", null)];
  await admin`
    update decision_cards set state = 'answered', answer_id = ${crypto.randomUUID()},
      settled_at = now() where id = ${settled[0]!}`;
  await admin`
    update decision_cards set state = 'withdrawn', settled_at = now() where id = ${settled[1]!}`;
  await migrate(owned.ownerUrl);
  expect(await places(before)).toEqual([
    { priority: 2, theirs: false, due: decideBy, since: createdAt, given: 2 },
    { priority: 1, theirs: false, due: null, since: createdAt, given: 1 },
  ]);
  expect([
    ...(await admin`
      select card_key, state, assume_at, assumed, withdrawn_because from decision_cards
      where id = any(${[...before, ...settled]}::uuid[]) order by card_key`),
  ]).toEqual(
    [
      ["answered", "answered"],
      ["back", "withdrawn"],
      ["note", "waiting"],
      ["ship", "waiting"],
    ].map(([card_key, state]) => ({
      card_key,
      state,
      assume_at: null,
      assumed: null,
      withdrawn_because: null,
    })),
  );
  const assumed = admin.json({ pick: "A", choiceId: null, at: "", early: false });
  await expect(
    admin`update decision_cards set assumed = ${assumed} where id = ${before[0]!}`,
  ).rejects.toThrow("decision_cards_assumed_check");
  await expect(
    admin`update decision_cards set state = 'assumed', settled_at = now()
      where id = ${before[0]!}`,
  ).rejects.toThrow("decision_cards_assumed_check");
  const after = await card("from the old release", "decision", decideBy);
  expect(await places([after])).toMatchObject([{ priority: 2, theirs: false, given: 2 }]);
  /** A question's number, the agent's for everyone or one person's own. */
  const rate = async (change: Record<string, unknown> = {}) =>
    await admin`insert into decision_request_priorities ${admin({
      account_id: scope.account,
      workspace_id: scope.workspace,
      session_id: scope.session,
      request_kind: "question",
      source_key: crypto.randomUUID(),
      subject_id: "",
      priority: 4,
      ...change,
    })}`;
  const because = { because: "The site is down", agent_session_id: scope.session };
  await rate(because);
  await rate({ subject_id: "user:ada", by_person: true });
  for (const refused of [
    { priority: 6 },
    { request_kind: "reply" },
    { because: "No agent said it" },
    { by_person: true },
    { ...because, subject_id: "user:ada", by_person: true },
  ]) {
    await expect(rate(refused)).rejects.toThrow("decision_request_priorities_values_check");
  }
  const forced = await admin`
    select relname, relforcerowsecurity as forced from pg_class
    where relname in ('decision_cards', 'decision_card_places', 'decision_request_priorities')
    order by relname`;
  expect([...forced]).toEqual([
    { relname: "decision_card_places", forced: true },
    { relname: "decision_cards", forced: true },
    { relname: "decision_request_priorities", forced: true },
  ]);
  await admin`delete from sessions where id = ${scope.session}`;
  expect([...(await admin`select 1 from decision_request_priorities`)]).toEqual([]);
});
