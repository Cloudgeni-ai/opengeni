import { and, eq, sql } from "drizzle-orm";
import * as schema from "../schema";
import { type Database, rawRows, withRlsContext } from "../database";
import {
  listSubscriptionCoreCodexPersonalAccountsInTransaction,
  projectSubscriptionCoreCodexWorkspace,
} from "../subscription-core-codex-compat";
import { readSubscriptionSessionBinding as readCoreSessionBinding } from "../subscription-core-repository";

/**
 * The session Codex projection (`GET .../sessions/:id/codex-accounts`) for an
 * organization whose Codex cutover is enabled: the same shape as
 * `getSessionCodexAccounts`, projected from the session's core binding, the
 * active turn's core lease and the workspace's core account pool. The
 * "Running on" account of a running turn is its live core lease; a waiting
 * turn shows only an explicit choice. Never reads a legacy Codex table.
 *
 * A turn running on a personal connection shows it only to that connection's
 * owner (`viewerSubjectId`), read through the owner-only reader (M3 PR 3b);
 * anyone else sees the id with a null account, as before.
 */
export async function getSubscriptionCoreSessionCodexAccounts(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    sessionId: string;
    viewerSubjectId?: string | null;
  },
) {
  return await withRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    async (tx) => {
      const [session] = await tx
        .select({
          id: schema.sessions.id,
          activeTurnId: schema.sessions.activeTurnId,
        })
        .from(schema.sessions)
        .where(
          and(
            eq(schema.sessions.workspaceId, input.workspaceId),
            eq(schema.sessions.id, input.sessionId),
          ),
        )
        .limit(1);
      if (!session) return null;
      const projection = await projectSubscriptionCoreCodexWorkspace(tx, input);
      const codexBinding = await readCoreSessionBinding(tx, {
        workspaceId: input.workspaceId,
        sessionId: input.sessionId,
        provider: "codex",
      });
      const [turn] = session.activeTurnId
        ? await rawRows<{ id: string; status: string; connection_id: string | null }>(
            tx,
            sql`select turn.id::text as id, turn.status, lease.connection_id::text as connection_id
              from session_turns turn
              left join subscription_leases lease
                on lease.account_id = turn.account_id and lease.workspace_id = turn.workspace_id
                  and lease.turn_id = turn.id and lease.provider = 'codex'
                  and lease.leased_until > clock_timestamp()
              where turn.account_id = ${input.accountId}::uuid
                and turn.workspace_id = ${input.workspaceId}::uuid
                and turn.session_id = ${input.sessionId}::uuid
                and turn.id = ${session.activeTurnId}::uuid
                and turn.status in ('running', 'recovering', 'waiting_capacity', 'requires_action')
                and turn.model like 'codex/%'
              limit 1`,
          )
        : [];
      const waiting = turn?.status === "waiting_capacity";
      const pinnedAccountId =
        codexBinding?.choice === "explicit" ? codexBinding.connectionId : null;
      const currentSelection = turn
        ? { waiting, credentialId: waiting ? pinnedAccountId : turn.connection_id }
        : null;
      let currentAccount =
        projection.accounts.find((account) => account.id === currentSelection?.credentialId) ??
        null;
      if (!currentAccount && currentSelection?.credentialId && input.viewerSubjectId) {
        const personal = await listSubscriptionCoreCodexPersonalAccountsInTransaction(tx, {
          accountId: input.accountId,
          workspaceId: input.workspaceId,
          subjectId: input.viewerSubjectId,
        });
        currentAccount =
          personal.find((account) => account.id === currentSelection.credentialId) ?? null;
      }
      return {
        accounts: projection.accounts,
        rotation: projection.rotation,
        currentSelection,
        currentAccount,
        pinnedAccountId,
        lastAccountId: codexBinding?.connectionId ?? null,
      };
    },
  );
}

/**
 * The legacy session pointers (`codexPinnedCredentialId`,
 * `codexLastCredentialId`) of core sessions, projected from their bindings.
 * A core session without a Codex binding projects nulls: the legacy columns
 * are never written with core ids and are not shown after the cutover.
 */
export async function getSubscriptionCoreCodexSessionPointers(
  db: Database,
  input: { accountId: string; workspaceId: string; sessionIds: readonly string[] },
): Promise<Map<string, { pinnedCredentialId: string | null; lastCredentialId: string | null }>> {
  const pointers = new Map<
    string,
    { pinnedCredentialId: string | null; lastCredentialId: string | null }
  >();
  const ids = [...new Set(input.sessionIds)];
  for (const id of ids) pointers.set(id, { pinnedCredentialId: null, lastCredentialId: null });
  if (ids.length === 0) return pointers;
  const rows = await withRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    async (tx) =>
      await rawRows<{ session_id: string; connection_id: string | null; choice: string }>(
        tx,
        sql`select session_id::text as session_id, connection_id::text as connection_id, choice
          from subscription_session_bindings
          where account_id = ${input.accountId}::uuid
            and workspace_id = ${input.workspaceId}::uuid and provider = 'codex'
            and session_id in (${sql.join(
              ids.map((id) => sql`${id}::uuid`),
              sql`, `,
            )})`,
      ),
  );
  for (const row of rows) {
    pointers.set(row.session_id, {
      pinnedCredentialId: row.choice === "explicit" ? row.connection_id : null,
      lastCredentialId: row.connection_id,
    });
  }
  return pointers;
}

/**
 * The legacy `codexCurrentSelection` of core sessions (M3 PR 3): for an
 * active Codex turn, the live core lease of a running turn, or the session's
 * explicit core choice while it waits for capacity; null otherwise. The same
 * rule as `getSubscriptionCoreSessionCodexAccounts`. Never reads a legacy
 * Codex table (the legacy lease and pin columns are frozen after 0680).
 */
export async function getSubscriptionCoreCodexCurrentSelections(
  db: Database,
  input: { accountId: string; workspaceId: string; sessionIds: readonly string[] },
): Promise<Map<string, CodexCurrentSelection>> {
  if (input.sessionIds.length === 0) return new Map();
  return await withRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    (tx) => readSubscriptionCoreCodexCurrentSelectionsInTransaction(tx, input),
  );
}

type CodexCurrentSelection = { credentialId: string | null; waiting: boolean };

/** The same, in a transaction that is already scoped to the sessions' workspace. */
export async function readSubscriptionCoreCodexCurrentSelectionsInTransaction(
  tx: Database,
  input: { accountId: string; workspaceId: string; sessionIds: readonly string[] },
): Promise<Map<string, CodexCurrentSelection>> {
  const selections = new Map<string, CodexCurrentSelection>();
  const ids = [...new Set(input.sessionIds)];
  if (ids.length === 0) return selections;
  const rows = await rawRows<{
    session_id: string;
    status: string;
    lease_connection_id: string | null;
    binding_connection_id: string | null;
    binding_choice: string | null;
  }>(
    tx,
    sql`select session.id::text as session_id, turn.status,
            lease.connection_id::text as lease_connection_id,
            binding.connection_id::text as binding_connection_id,
            binding.choice as binding_choice
          from sessions session
          join session_turns turn on turn.account_id = session.account_id
            and turn.workspace_id = session.workspace_id and turn.session_id = session.id
            and turn.id = session.active_turn_id
          left join subscription_leases lease
            on lease.account_id = turn.account_id and lease.workspace_id = turn.workspace_id
              and lease.turn_id = turn.id and lease.provider = 'codex'
              and lease.leased_until > clock_timestamp()
          left join subscription_session_bindings binding
            on binding.account_id = session.account_id
              and binding.workspace_id = session.workspace_id
              and binding.session_id = session.id and binding.provider = 'codex'
          where session.account_id = ${input.accountId}::uuid
            and session.workspace_id = ${input.workspaceId}::uuid
            and session.id in (${sql.join(
              ids.map((id) => sql`${id}::uuid`),
              sql`, `,
            )})
            and turn.status in ('running', 'recovering', 'waiting_capacity', 'requires_action')
            and turn.model like 'codex/%'`,
  );
  for (const row of rows) {
    const waiting = row.status === "waiting_capacity";
    selections.set(row.session_id, {
      waiting,
      credentialId: waiting
        ? row.binding_choice === "explicit"
          ? row.binding_connection_id
          : null
        : row.lease_connection_id,
    });
  }
  return selections;
}
