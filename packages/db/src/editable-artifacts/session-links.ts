import { sql } from "drizzle-orm";
import { type Database, rawRows, withRlsContext } from "../database";
import { validateScope } from "./actors";
import { validateInteger, validateStableId, validateUuid } from "./field-validation";
import type { PersistedEditableArtifactScope } from "./types";

/** Record that one session used an artifact; repeated calls only advance recency. */
export async function touchEditableArtifactSessionLink(
  db: Database,
  scopeInput: PersistedEditableArtifactScope,
  sessionIdInput: string,
  artifactIdInput: string,
): Promise<void> {
  const scope = validateScope(scopeInput);
  const sessionId = validateUuid(sessionIdInput, "session id");
  const artifactId = validateStableId(artifactIdInput, "artifact id");
  await withRlsContext(db, scope, async (tx) => {
    await tx.execute(sql`insert into editable_artifact_session_links (
        account_id, workspace_id, session_id, artifact_id
      ) values (
        ${scope.accountId}::uuid, ${scope.workspaceId}::uuid, ${sessionId}::uuid, ${artifactId}
      )
      on conflict (account_id, workspace_id, session_id, artifact_id)
      do update set last_used_at = greatest(
        editable_artifact_session_links.last_used_at,
        now()
      )`);
  });
}

/** Exact association lookup; never depends on the bounded recent-artifact list. */
export async function hasEditableArtifactSessionLink(
  db: Database,
  scopeInput: PersistedEditableArtifactScope,
  sessionIdInput: string,
  artifactIdInput: string,
  options: { lockForCommit?: boolean } = {},
): Promise<boolean> {
  const scope = validateScope(scopeInput);
  const sessionId = validateUuid(sessionIdInput, "session id");
  const artifactId = validateStableId(artifactIdInput, "artifact id");
  return await withRlsContext(db, scope, async (tx) => {
    if (options.lockForCommit) {
      const rows = await rawRows<{ linked: boolean }>(
        tx,
        sql`select true as linked
          from editable_artifact_session_links link
          join sessions session
            on session.account_id = link.account_id
            and session.workspace_id = link.workspace_id
            and session.id = link.session_id
          where link.account_id = ${scope.accountId}::uuid
            and link.workspace_id = ${scope.workspaceId}::uuid
            and link.session_id = ${sessionId}::uuid
            and link.artifact_id = ${artifactId}
          for share of session, link`,
      );
      return rows[0]?.linked === true;
    }
    const rows = await rawRows<{ linked: boolean }>(
      tx,
      sql`select exists (
        select 1 from editable_artifact_session_links
        where account_id = ${scope.accountId}::uuid
          and workspace_id = ${scope.workspaceId}::uuid
          and session_id = ${sessionId}::uuid
          and artifact_id = ${artifactId}
      ) as linked`,
    );
    return rows[0]?.linked === true;
  });
}

/** List the exact artifacts most recently used by one session. */
export async function listEditableArtifactIdsForSession(
  db: Database,
  scopeInput: PersistedEditableArtifactScope,
  sessionIdInput: string,
  limitInput = 64,
): Promise<readonly string[]> {
  const scope = validateScope(scopeInput);
  const sessionId = validateUuid(sessionIdInput, "session id");
  const limit = validateInteger(limitInput, "editable artifact list limit", 1, 64);
  return await withRlsContext(
    db,
    scope,
    async (tx) => {
      const rows = await rawRows<{ artifact_id: string }>(
        tx,
        sql`select l.artifact_id
          from editable_artifact_session_links l
          where l.account_id = ${scope.accountId}::uuid
            and l.workspace_id = ${scope.workspaceId}::uuid
            and l.session_id = ${sessionId}::uuid
            -- An archived artifact is removed: it no longer opens.
            and exists (
              select 1 from editable_artifacts a
              where a.account_id = l.account_id and a.workspace_id = l.workspace_id
                and a.id = l.artifact_id and a.lifecycle_state = 'active'
            )
          order by l.last_used_at desc, l.artifact_id
          limit ${limit}`,
      );
      return Object.freeze(rows.map((row) => validateStableId(row.artifact_id, "artifact id")));
    },
    { isolationLevel: "repeatable read", accessMode: "read only" },
  );
}
