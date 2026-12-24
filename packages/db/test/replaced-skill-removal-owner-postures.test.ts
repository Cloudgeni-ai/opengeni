// A Skill that replaced another one can be deleted. The replaced one stays
// replaced, with who did it, when and why, and only the link is emptied (2223).
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  applySkillLifecycle,
  changePreferenceRegistryScope,
  deleteWorkspaceIfQuiescent,
  supersedePreferenceRegistry,
  type DbClient,
} from "../src";
import {
  acquireOwnerPostureDatabase,
  ownerPostures,
  underOwnerPosture,
  type OwnerPostureDatabase,
} from "./helpers/owner-posture";

let database: OwnerPostureDatabase;
beforeAll(async () => {
  database = await acquireOwnerPostureDatabase("replaced-skill-removal");
}, 300_000);
afterAll(async () => await database?.release(), 180_000);

type Scope = "user" | "workspace" | "organization";
type Move = [actor: string, scope: Scope, from: string];
type Json = Record<string, unknown>;
type Saved = { skillId: string; revisionId: string };
const uuid = () => crypto.randomUUID();

async function organization(client: DbClient) {
  const on = { account: uuid(), shared: uuid(), second: uuid() };
  const [one, other] = [`user:${uuid()}`, `user:${uuid()}`];
  await database.admin`insert into managed_accounts (id, name) values (${on.account}, 'Skills')`;
  for (const workspace of [on.shared, on.second]) {
    await database.admin`insert into workspaces (id, account_id, name)
      values (${workspace}, ${on.account}, 'Shared')`;
    await database.admin`insert into workspace_inference_controls (workspace_id, account_id)
      values (${workspace}, ${on.account})`;
    for (const subject of [one, other])
      await database.admin`insert into workspace_memberships
          (account_id, workspace_id, subject_id, role, permissions)
        values (${on.account}, ${workspace}, ${subject}, 'admin', '["workspace:admin"]'::jsonb)`;
  }
  const context = (subjectId: string, workspaceId: string) => ({
    accountId: on.account,
    workspaceId,
    actor: { kind: "human", principalKind: "human_session", subjectId } as const,
  });
  const save = async (subject: string, workspace: string, scope: Scope) => {
    const skillId = uuid();
    const saved = await applySkillLifecycle(client.db, context(subject, workspace), {
      operation: "save",
      operationId: uuid(),
      skillId,
      stableKey: `skill-${skillId}`,
      expectedRevisionId: null,
      expectedScopeVersion: 1,
      scope,
      reason: "Saved",
      files: [{ path: "SKILL.md", content: "---\nname: how\ndescription: How\n---\nHow." }],
    });
    return { skillId, revisionId: saved.revisionId! };
  };
  const governance = (actorSubjectId: string, workspaceId: string) => ({
    accountId: on.account,
    workspaceId,
    actorSubjectId,
    principalKind: "human_session",
    authorizeScope: () => undefined,
    reason: "A better one",
  });

  return {
    ...on,
    one,
    other,
    /** Two Skills in one place, the second replaces the first, and then it may move. */
    async replaced(subject: string, workspace: string, scope: Scope, moves: Move[] = []) {
      const old = await save(subject, workspace, scope);
      const next = await save(subject, workspace, scope);
      await supersedePreferenceRegistry(client.db, {
        ...governance(subject, workspace),
        preferenceId: old.skillId,
        replacementPreferenceId: next.skillId,
        expectedCurrentRevisionId: old.revisionId,
        expectedScopeVersion: 1,
      });
      for (const [index, [actor, to, from]] of moves.entries())
        await changePreferenceRegistryScope(client.db, {
          ...governance(actor, from),
          preferenceId: next.skillId,
          scope: to,
          expectedScopeVersion: index + 1,
        });
      return { old: old.skillId, next, version: moves.length + 1 };
    },
    remove: async (subject: string, workspace: string, pair: { next: Saved; version: number }) =>
      await applySkillLifecycle(client.db, context(subject, workspace), {
        operation: "remove",
        operationId: uuid(),
        skillId: pair.next.skillId,
        expectedRevisionId: pair.next.revisionId,
        expectedScopeVersion: pair.version,
        reason: "No longer used",
      }),
    deleteShared: async () =>
      await deleteWorkspaceIfQuiescent(client.db, {
        accountId: on.account,
        workspaceId: on.shared,
      }),
  };
}
const read = async (skill: string) => {
  const [head] = await database.admin<{ row: Json }[]>`select to_jsonb(head) as row
    from preference_registry_preferences head where id = ${skill}`;
  const history = await database.admin<{ row: Json }[]>`select to_jsonb(event) as row
    from preference_registry_events event where preference_id = ${skill} order by version`;
  return { head: head?.row, history: history.map((event) => event.row) };
};
/** Exactly as before, except that nothing names the deleted Skill. */
const withoutLink = ({ head, history }: Awaited<ReturnType<typeof read>>) => ({
  head: { ...head, superseded_by_preference_id: null },
  history: history.map((event) => ({ ...event, related_preference_id: null })),
});

for (const posture of ownerPostures)
  describe(`owner with ${posture}`, () => {
    const inOrganization = (run: (on: Awaited<ReturnType<typeof organization>>) => Promise<void>) =>
      underOwnerPosture(database, posture, async (client) => run(await organization(client)));

    test("removes the Skill for good, wherever the replaced one is", async () => {
      await inOrganization(async (on) => {
        const pairs = {
          "in the same workspace": await on.replaced(on.one, on.shared, "workspace"),
          "a person's own, and the new one is shared now": await on.replaced(
            on.one,
            on.shared,
            "user",
            [[on.one, "workspace", on.shared]],
          ),
          "the organization's, and the new one is a workspace's now": await on.replaced(
            on.one,
            on.shared,
            "organization",
            [[on.other, "workspace", on.shared]],
          ),
          "another workspace's, and the new one moved twice": await on.replaced(
            on.one,
            on.second,
            "workspace",
            [
              [on.one, "organization", on.second],
              [on.other, "workspace", on.shared],
            ],
          ),
        };
        for (const [label, pair] of Object.entries(pairs)) {
          const before = await read(pair.old);
          expect(before.head).toMatchObject({
            status: "superseded",
            superseded_by_preference_id: pair.next.skillId,
          });
          expect(before.history.at(-1)).toMatchObject({
            type: "superseded",
            related_preference_id: pair.next.skillId,
            reason: "A better one",
          });
          const removed = await on.remove(on.other, on.shared, pair);
          expect([label, removed.removed]).toEqual([label, true]);
          expect((await read(pair.next.skillId)).head).toBeUndefined();
          expect([label, await read(pair.old)]).toEqual([label, withoutLink(before)]);
        }
      });
    }, 180_000);

    test("deletes the workspace the new Skill is in", async () => {
      await inOrganization(async (on) => {
        const inside = await on.replaced(on.one, on.shared, "workspace");
        const own = await on.replaced(on.one, on.shared, "user", [
          [on.one, "workspace", on.shared],
        ]);
        const elsewhere = await on.replaced(on.one, on.second, "workspace");
        const [before, untouched] = [await read(own.old), await read(elsewhere.old)];
        expect(await on.deleteShared()).toMatchObject({ status: "deleted" });
        expect(await read(inside.old)).toEqual({ head: undefined, history: [] });
        expect(await read(own.old)).toEqual(withoutLink(before));
        expect(await read(elsewhere.old)).toEqual(untouched);
      });
    }, 180_000);

    test("lets nobody empty the link while the new Skill is there", async () => {
      await inOrganization(async (on) => {
        const { old, next } = await on.replaced(on.one, on.shared, "workspace");
        const before = await read(old);
        const [session] = await database.admin<{ name: string }[]>`select session_user as name`;
        const refused = {
          [database.ownerRole]: "",
          [session!.name]: "",
          [new URL(database.appUrl).username]: "permission denied",
        };
        for (const [statement, message] of [
          [
            `update preference_registry_preferences set superseded_by_preference_id = null
              where id = '${old}'`,
            "preference registry heads change only through the lifecycle function",
          ],
          [
            `update preference_registry_events set related_preference_id = null
              where type = 'superseded' and preference_id = '${old}'`,
            "preference registry history is immutable",
          ],
        ] as const)
          for (const [role, other] of Object.entries(refused))
            await expect(
              database.admin.begin(async (tx) => {
                await tx.unsafe(`set local role "${role}"`);
                // The setting that names a Skill being removed doesn't open it either.
                await tx`select set_config('opengeni.account_id', ${on.account}, true),
                  set_config('opengeni.workspace_id', ${on.shared}, true),
                  set_config('opengeni.skill_remove_head', ${next.skillId}, true)`;
                await tx.unsafe(statement);
              }),
            ).rejects.toThrow(other || message);
        expect(await read(old)).toEqual(before);
      });
    }, 180_000);
  });
