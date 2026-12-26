import type { WorkspaceAccessRecord } from "@opengeni/contracts/app-action-workspace-access";
import { type SQL, sql } from "drizzle-orm";

import { type Database, rawRows, setSubjectRlsContext, withRlsContext } from "./database";
import { getKnowledgeEntryReach } from "./knowledge-entries";
import { getVault } from "./vaults";

type Person = { accountId: string; workspaceId: string; subjectId: string };

const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

/** One row of a table the person's own database role reads directly. */
const row =
  (keptHere: (workspaceId: string) => SQL) =>
  async (db: Database, person: Person, id: string): Promise<boolean> =>
    await withRlsContext(db, person, async (scopedDb) => {
      await setSubjectRlsContext(scopedDb, person.subjectId);
      const rows = await rawRows<{ id: string }>(
        scopedDb,
        sql`select id::text as id from ${keptHere(person.workspaceId)}
          and account_id = ${person.accountId}::uuid and id = ${id}::uuid`,
      );
      return rows.length === 1;
    });

const KEPT_HERE: Readonly<
  Record<
    WorkspaceAccessRecord["kind"],
    (db: Database, person: Person, id: string) => Promise<boolean>
  >
> = {
  rig: row(
    (workspaceId) =>
      sql`rigs where workspace_id = ${workspaceId}::uuid and authority_scope = 'workspace'`,
  ),
  agent: row(
    (workspaceId) =>
      sql`agents where workspace_id = ${workspaceId}::uuid and organization_access is not true`,
  ),
  document: row(
    (workspaceId) =>
      sql`documents where workspace_id = ${workspaceId}::uuid and authority_kind = 'workspace'`,
  ),
  skill: row(
    (workspaceId) =>
      sql`preference_registry_preferences
        where scope_workspace_id = ${workspaceId}::uuid and scope = 'workspace'`,
  ),
  // These two are read only through their own routines.
  knowledge: async (db, person, id) => {
    const entry = await getKnowledgeEntryReach(
      db,
      {
        accountId: person.accountId,
        workspaceId: person.workspaceId,
        actor: {
          kind: "human",
          principalKind: "human_session",
          subjectId: person.subjectId,
          writeScopes: [],
          settingsScopes: [],
          review: false,
        },
      },
      id,
    );
    return entry?.scope === "workspace" && entry.originWorkspaceId === person.workspaceId;
  },
  vault: async (db, person, id) => {
    const vault = await getVault(db, { kind: "subject", ...person }, { vaultId: id });
    return vault.ownerKind === "workspace" && vault.workspaceId === person.workspaceId;
  },
};

/**
 * Whether a change to this record stays in the workspace: it is the
 * workspace's own, not the organization's and not a person's. A record this
 * person can't see doesn't, and a read that fails throws: both ask. For a
 * session with full access in its workspace, which asks before anything that
 * reaches further.
 */
export async function workspaceKeepsRecord(
  db: Database,
  person: Person,
  record: WorkspaceAccessRecord,
): Promise<boolean> {
  return UUID.test(record.id) && (await KEPT_HERE[record.kind](db, person, record.id));
}
