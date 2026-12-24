// Decision cards where every role is bound by row security, as in production
// with FORCE RLS: the tables' owner runs the migration and queues phone
// alerts without superuser or BYPASSRLS, and still sees no private chat's card.
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import type { DecisionCardRequestKind, SessionEventType } from "@opengeni/contracts";
import {
  acquireOwnerMigratedTestDatabase,
  type OwnerMigratedTestDatabase,
} from "@opengeni/testing/shared-pg";
import { sql } from "drizzle-orm";
import {
  appendSessionEvents,
  claimNativePushDeliveries,
  createDb,
  type DbClient,
  registerNativePushDevice,
  setStackRequestPriorityInTransaction,
  updateDecisionCardPlace,
  withWorkspaceSubjectRls,
} from "../src";
import {
  ensureCanonicalHumanIdentityForAuthUser,
  getCanonicalHumanExactLoginBindingForAuthUser,
  getCanonicalHumanIdentityProjection,
  synchronizeCanonicalHumanLoginBindings,
} from "../src/canonical-human-identities";
import { rawRows } from "../src/database";
import { migrate } from "../src/migrate";
import { provisionRoles } from "../src/provision-roles";
import { decisionCardDraft, decisionCardFixture } from "./fixtures/decision-cards";

setDefaultTimeout(60_000);

let owned: OwnerMigratedTestDatabase | null = null;
let app: DbClient;
let owner: DbClient;

beforeAll(async () => {
  owned = await acquireOwnerMigratedTestDatabase("decision-cards-owner");
  if (!owned) throw new Error("Real PostgreSQL is required");
  await migrate(owned.ownerUrl);
  await provisionRoles(owned.adminUrl, { appPassword: owned.appPassword, rlsStrategy: "force" });
  const appUrl = new URL(owned.ownerUrl);
  appUrl.username = "opengeni_app";
  appUrl.password = owned.appPassword;
  app = createDb(appUrl.toString(), { max: 4, rlsStrategy: "force" });
  owner = createDb(owned.ownerUrl, { max: 2, rlsStrategy: "force" });
}, 1_800_000);

afterAll(async () => {
  await app?.close();
  await owner?.close();
  await owned?.release();
}, 60_000);

/** Ada, signed in on a phone that wants to hear when something needs her. */
async function signedInOnPhone(): Promise<string> {
  const admin = owned!.admin;
  const userId = crypto.randomUUID();
  await admin`
    insert into auth_users (id, name, email, email_verified)
    values (${userId}, 'Ada', ${`ada-${userId}@example.test`}, true)`;
  await admin`
    insert into auth_identities (id, user_id, account_id, provider_id, created_at, updated_at)
    values (${crypto.randomUUID()}, ${userId}, ${userId}, 'credential', now(), now())`;
  await ensureCanonicalHumanIdentityForAuthUser(app.db, userId);
  await synchronizeCanonicalHumanLoginBindings(app.db, userId);
  const { activeIdentity } = await getCanonicalHumanIdentityProjection(app.db, userId);
  const binding = await getCanonicalHumanExactLoginBindingForAuthUser(app.db, {
    authUserId: userId,
    providerId: "credential",
  });
  const authSessionId = crypto.randomUUID();
  await admin`
    insert into auth_sessions (
      id, user_id, token, expires_at, user_agent,
      identity_id, identity_revision, auth_revision, login_binding_id, login_binding_revision
    ) values (
      ${authSessionId}, ${userId}, ${crypto.randomUUID()}, now() + interval '7 days',
      'OpenGeni app (iOS)', ${activeIdentity.id}, ${activeIdentity.identityRevision},
      ${activeIdentity.authRevision}, ${binding.id}, ${binding.revision}
    )`;
  await registerNativePushDevice(app.db, {
    authSessionId,
    platform: "ios",
    appId: "ai.opengeni.app",
    environment: "development",
    token: "e".repeat(64),
    rules: ["needs_input"],
  });
  return `user:${userId}`;
}

const pushes = async (cardId: string) =>
  (await claimNativePushDeliveries(app.db, { claimId: crypto.randomUUID() }))
    .map((delivery) => delivery.payload)
    .filter((payload) => payload.cardId === cardId);

describe("row security also binds the tables' owner", () => {
  test("a private chat's card, answer and alert are its owner's alone", async () => {
    const { scope, ada, bea, chat, post, settle } = await decisionCardFixture(app.db, owned!.admin);
    const session = await chat("user_private");
    await post(session.id, "waiting", { priority: 4 });
    const answered = await post(session.id, "answered");
    await settle(answered.cardId);
    for (const { db } of [app, owner]) {
      const seen = async (subjectId: string) =>
        await withWorkspaceSubjectRls(db, scope.workspaceId, subjectId, async (tx) => {
          const [row] = await rawRows(
            tx,
            sql`select
              (select count(*)::int from decision_cards) as cards,
              (select count(*)::int from decision_card_answers) as answers,
              (select count(*)::int from decision_card_alerts) as alerts`,
          );
          return row;
        });
      expect(await seen(ada)).toEqual({ cards: 2, answers: 1, alerts: 1 });
      expect(await seen(bea)).toEqual({ cards: 0, answers: 0, alerts: 0 });
      const unscoped = await rawRows<{ cards: number; places: number }>(
        db,
        sql`select (select count(*)::int from decision_cards) as cards,
          (select count(*)::int from decision_card_places) as places`,
      );
      expect(unscoped).toEqual([{ cards: 0, places: 0 }]);
    }
  });
});

describe("a priority chosen for a request", () => {
  test("ends with the request, so the next one of the same name starts afresh", async () => {
    const { scope, ada, chat } = await decisionCardFixture(app.db, owned!.admin);
    await owned!.admin`insert into opengeni_private.inbox_settings
      (account_id, subject_id, paused_goals) values (${scope.accountId}, ${ada}, true)`;
    for (const visibility of ["workspace_shared", "user_private"] as const) {
      const { id: sessionId } = await chat(visibility);
      const happens = async (type: SessionEventType, payload: Record<string, unknown> = {}) =>
        void (await appendSessionEvents(app.db, scope.workspaceId, sessionId, [{ type, payload }]));
      const choose = async (kind: DecisionCardRequestKind, sourceKey: string) => {
        for (const subjectId of [null, ada]) {
          await withWorkspaceSubjectRls(app.db, scope.workspaceId, ada, (tx) =>
            setStackRequestPriorityInTransaction(
              tx,
              { ...scope, sessionId, kind, sourceKey },
              { subjectId, priority: 1, byPerson: subjectId !== null, reason: null },
            ),
          );
        }
      };
      const chosen = async () =>
        (
          await owned!.admin<{ key: string }[]>`
            select distinct source_key as key from decision_request_priorities
            where session_id = ${sessionId} order by 1`
        ).map((row) => row.key);
      const pause = { actor: "agent", rationale: "Which font?" };
      const access = {
        key: "connection-card:1",
        title: "Connect Gmail",
        body: "",
        urgency: "normal",
      };

      await happens("goal.paused", pause);
      await happens("session.requiresAction", { approvals: [{ id: "call_0", name: "send" }] });
      await happens("session.notification.posted", access);
      await choose("goal_paused", "goal");
      await choose("approval", "call_0");
      await choose("access", access.key);
      expect(await chosen()).toEqual(["call_0", access.key, "goal"]);

      await happens("user.approvalDecision", { approvalId: "call_0", decision: "approve" });
      expect(await chosen()).toEqual([access.key, "goal"]);
      await happens("goal.resumed");
      await happens("goal.paused", pause);
      expect(await chosen()).toEqual([access.key]);

      // A new turn takes the card back and posts it again: it is the same request.
      await happens("turn.started");
      await happens("session.notification.posted", access);
      expect(await chosen()).toEqual([access.key]);
      await happens("session.notification.withdrawn", { key: access.key });
      expect(await chosen()).toEqual([]);
    }
  });
});

test("the idle archive leaves a chat alone while a card in it waits, a private one too", async () => {
  const { scope, chat, post, settle } = await decisionCardFixture(app.db, owned!.admin);
  const [asks, quiet] = [await chat("user_private"), await chat("user_private")];
  const { cardId } = await post(asks.id, "Ship 2.4 now?");
  await owned!.admin.begin(async (tx) => {
    await tx`set local session_replication_role = replica`;
    await tx`update sessions set created_at = now() - interval '40 days', status = 'idle'
      where workspace_id = ${scope.workspaceId}`;
    await tx`update session_turns set created_at = now() - interval '40 days',
        updated_at = now() - interval '40 days', status = 'completed'
      where workspace_id = ${scope.workspaceId}`;
  });
  const candidates = async () => {
    const listed = await rawRows<{ session_id: string }>(
      app.db,
      sql`select session_id from opengeni_private.session_archive_candidates(3600, 100)
        where workspace_id = ${scope.workspaceId}`,
    );
    // The archiver checks each chat once more under its lock.
    const [again] = await rawRows<{ listed: boolean }>(
      app.db,
      sql`select exists (
        select 1 from opengeni_private.session_archive_candidates(3600, 1, ${asks.id})) as listed`,
    );
    return { all: new Set(listed.map((row) => row.session_id)), asks: again!.listed };
  };
  expect(await candidates()).toEqual({ all: new Set([quiet.id]), asks: false });
  await settle(cardId);
  expect(await candidates()).toEqual({ all: new Set([quiet.id, asks.id]), asks: true });
});

const SYNC = "opengeni_private.sync_decision_card_pushes_v1(uuid)";

describe("the phone alert", () => {
  test("stays silent, and says so, while the runtime may not queue it", async () => {
    const ada = await signedInOnPhone();
    const { chat, post } = await decisionCardFixture(app.db, owned!.admin, { ada });
    const session = await chat();
    await owned!.admin.unsafe(`revoke execute on function ${SYNC} from opengeni_app`);
    try {
      const { cardId, alerted } = await post(session.id, "Ship 2.4 now?", { priority: 4 });
      expect(alerted).toEqual([]);
      expect(await pushes(cardId)).toEqual([]);
    } finally {
      await owned!.admin.unsafe(`grant execute on function ${SYNC} to opengeni_app`);
    }
  });

  test("is never queued or dropped by someone who can't see the chat", async () => {
    const ada = await signedInOnPhone();
    const { scope, bea, chat, post } = await decisionCardFixture(app.db, owned!.admin, { ada });
    const session = await chat("user_private");
    const { cardId } = await post(session.id, "private", { priority: 4 });
    await withWorkspaceSubjectRls(app.db, scope.workspaceId, bea, (tx) =>
      rawRows(tx, sql`select opengeni_private.sync_decision_card_pushes_v1(${cardId}::uuid)`),
    );
    expect(await pushes(cardId)).toHaveLength(1);
  });

  test("goes out once with the card's id and what waiting costs", async () => {
    const ada = await signedInOnPhone();
    const { chat, post } = await decisionCardFixture(app.db, owned!.admin, { ada });
    const session = await chat("user_private");
    const { cardId } = await post(session.id, "Ship 2.4 now?", { priority: 4 });
    expect(await pushes(cardId)).toEqual([
      expect.objectContaining({
        rule: "needs_input",
        cardId,
        sessionId: session.id,
        title: "Ship 2.4 now?",
        body: "If you wait: Nothing ships",
        collapseKey: `card:${cardId}`,
      }),
    ]);
    expect(await pushes(cardId)).toEqual([]);
  });

  test("is told of only when a phone of theirs has it coming", async () => {
    const ada = await signedInOnPhone();
    const { scope, bea, chat, post } = await decisionCardFixture(app.db, owned!.admin, { ada });
    const session = await chat();
    const asksBoth = await post(session.id, "both", { deciders: [ada, bea], priority: 4 });
    // Bea has no phone set up.
    expect(asksBoth).toMatchObject({ alerted: [ada] });
    // One that can wait alerts nobody.
    expect((await post(session.id, "waits", { priority: 3 })).alerted).toEqual([]);
    // One that returns later isn't on its way now.
    await updateDecisionCardPlace(app.db, {
      ...scope,
      cardId: asksBoth.cardId,
      subjectId: ada,
      awayUntil: new Date(Date.now() + 3_600_000),
    });
    const again = await post(session.id, "both", {
      cardId: asksBoth.cardId,
      replaces: asksBoth.revision,
      deciders: [ada, bea],
    });
    expect(again.alerted).toEqual([]);
  });

  test("says what the card says now when it was corrected before it left", async () => {
    const ada = await signedInOnPhone();
    const { chat, post } = await decisionCardFixture(app.db, owned!.admin, { ada });
    const session = await chat();
    const { cardId, revision } = await post(session.id, "Ship 2.3 now?", { priority: 4 });
    const corrected = await post(session.id, "Ship 2.3 now?", {
      cardId,
      replaces: revision,
      draft: decisionCardDraft("Ship 2.4 now?"),
    });
    expect(corrected.alerted).toEqual([ada]);
    expect((await pushes(cardId)).map((payload) => payload.title)).toEqual(["Ship 2.4 now?"]);
    // Once it left, a later correction stays quiet.
    await post(session.id, "Ship 2.3 now?", {
      cardId,
      replaces: revision + 1,
      draft: decisionCardDraft("Ship 2.5 now?"),
    });
    expect(await pushes(cardId)).toEqual([]);
  });

  test("is dropped for someone the card no longer asks", async () => {
    const ada = await signedInOnPhone();
    const { bea, chat, post } = await decisionCardFixture(app.db, owned!.admin, { ada });
    const session = await chat();
    const { cardId, revision } = await post(session.id, "Who decides?", { priority: 4 });
    await post(session.id, "Who decides?", { cardId, replaces: revision, deciders: [bea] });
    expect(await pushes(cardId)).toEqual([]);
  });

  test("is dropped when the card is answered or put away before it leaves", async () => {
    const ada = await signedInOnPhone();
    const { db, scope, chat, post, settle } = await decisionCardFixture(app.db, owned!.admin, {
      ada,
    });
    const session = await chat();
    const answered = await post(session.id, "answered", { priority: 4 });
    await settle(answered.cardId);
    expect(await pushes(answered.cardId)).toEqual([]);
    const away = await post(session.id, "away", {
      draft: decisionCardDraft("away"),
      priority: 4,
    });
    await updateDecisionCardPlace(db, {
      ...scope,
      cardId: away.cardId,
      subjectId: ada,
      awayUntil: new Date(Date.now() + 1_500),
    });
    expect(await pushes(away.cardId)).toEqual([]);
    await Bun.sleep(2_000);
    expect(await pushes(away.cardId)).toHaveLength(1);
  });
});
