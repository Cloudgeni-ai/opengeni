import { DecisionCardDraft } from "@opengeni/contracts";
import type { Sql } from "postgres";
import {
  createSession,
  type Database,
  listDecisionCardPlaces,
  postDecisionCardInTransaction,
  readPlacedDecisionCards,
  settleDecisionCardInTransaction,
  withWorkspaceSubjectRls,
} from "../../src";

export const decisionCardDraft = (title: string, change: Record<string, unknown> = {}) =>
  DecisionCardDraft.parse({
    kind: "decision",
    title,
    body: "",
    suggestion: { pick: "Yes", why: "It is ready" },
    ifYouWait: "Nothing ships",
    ...change,
  });

/** A workspace with Ada and Bea in it, and Ada's chats and cards. */
export async function decisionCardFixture(
  db: Database,
  admin: Sql,
  people: { ada?: string } = {},
) {
  const suffix = crypto.randomUUID();
  const ada = people.ada ?? `user:ada-${suffix}`;
  const bea = `user:bea-${suffix}`;
  const [account] = await admin<{ id: string }[]>`
    insert into managed_accounts (name) values ('Cards') returning id`;
  const workspace = async (name: string) => {
    const [row] = await admin<{ id: string }[]>`
      insert into workspaces (account_id, name, settings)
      values (${account!.id}, ${name}, ${admin.json({ decisionCardsEnabled: true })})
      returning id`;
    await admin`
      insert into workspace_inference_controls (workspace_id, account_id)
      values (${row!.id}, ${account!.id})`;
    return row!.id;
  };
  const scope = { accountId: account!.id, workspaceId: await workspace("Cards") };
  await admin`
    insert into session_tenancy_activations (
      account_id, activation_version, inventory_digest, parity_digest, activated_by
    ) values (${scope.accountId}, 1, ${"3".repeat(64)}, ${"4".repeat(64)}, 'decision-cards-test')
    on conflict do nothing`;
  for (const subjectId of [ada, bea]) {
    const personal = await workspace(`Personal ${subjectId}`);
    await admin`
      insert into organization_memberships (account_id, subject_id, status, personal_workspace_id)
      values (${scope.accountId}, ${subjectId}, 'active', ${personal})`;
    await admin`
      insert into workspace_memberships (account_id, workspace_id, subject_id)
      values (${scope.accountId}, ${scope.workspaceId}, ${subjectId})`;
  }
  const chat = async (visibility: "workspace_shared" | "user_private" = "workspace_shared") =>
    await createSession(db, {
      ...scope,
      metadata: {},
      subjectId: ada,
      visibility,
      model: "scripted-model",
      reasoningEffort: "low" as const,
      latencyMode: "standard" as const,
      sandboxBackend: "none" as const,
      initialMessage: "",
      createdBy: { kind: "subject" as const, subjectId: ada },
      resources: [],
    });
  const post = async (
    sessionId: string,
    title: string,
    options: Partial<Parameters<typeof postDecisionCardInTransaction>[1]> = {},
  ) => {
    const cardId = options.cardId ?? crypto.randomUUID();
    const result = await withWorkspaceSubjectRls(db, scope.workspaceId, ada, (tx) =>
      postDecisionCardInTransaction(tx, {
        ...scope,
        sessionId,
        key: title,
        draft: decisionCardDraft(title),
        deciders: [ada],
        replaces: null,
        eventSequence: 1,
        ...options,
        cardId,
      }),
    );
    return { cardId, ...result };
  };
  const titles = async (subjectId = ada) => {
    const places = await listDecisionCardPlaces(db, { accountId: scope.accountId, subjectId });
    const cards = await readPlacedDecisionCards(
      db,
      subjectId,
      places.filter((place) => place.open),
    );
    return cards.map((card) => card.title);
  };
  const settle = async (cardId: string, change: Record<string, unknown> = {}) =>
    await withWorkspaceSubjectRls(db, scope.workspaceId, ada, (tx) =>
      settleDecisionCardInTransaction(tx, {
        ...scope,
        cardId,
        revision: 1,
        answerId: crypto.randomUUID(),
        subjectId: ada,
        answer: "yes",
        said: "Yes",
        ...change,
      }),
    );
  const alerts = async (cardId: string) =>
    [
      ...(await admin<{ alert_key: string; due_at: Date }[]>`
        select alert_key, due_at from decision_card_alerts
        where card_id = ${cardId} order by due_at`),
    ].map((row) => ({ key: row.alert_key, due: row.due_at }));
  return { db, scope, ada, bea, chat, post, titles, settle, alerts };
}
