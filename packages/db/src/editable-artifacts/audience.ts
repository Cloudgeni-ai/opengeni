import { sql } from "drizzle-orm";
import { type Database, rawRows, withRlsContext } from "../database";
import { transactionallyAuthorizeEditableArtifactActor, validateScope } from "./actors";
import { EditableArtifactPersistenceError } from "./errors";
import { safeInteger, validateIdentity, validateStableId } from "./field-validation";
import type { PersistedEditableArtifactActor, PersistedEditableArtifactScope } from "./types";

/**
 * Who can open an artifact: the whole workspace, or only its owner ("Only
 * me"). The owner is the person who may change it; workspace artifacts made
 * before audiences existed have none and stay shared.
 */
export type PersistedEditableArtifactAudience = Readonly<{
  visibility: "workspace_shared" | "user_private";
  ownerSubjectId: string | null;
}>;

/** The audience change was refused because the caller does not own it. */
export class EditableArtifactAudienceOwnerRequiredError extends Error {
  constructor() {
    super("Only the person who owns this artifact can change who can open it");
    this.name = "EditableArtifactAudienceOwnerRequiredError";
  }
}

/**
 * The stored audience of artifacts the caller already opened through
 * `authorize_editable_artifact_actor`. Metadata only; it grants nothing.
 */
export async function readEditableArtifactAudiences(
  db: Database,
  scopeInput: PersistedEditableArtifactScope,
  artifactIdsInput: readonly string[],
): Promise<ReadonlyMap<string, PersistedEditableArtifactAudience>> {
  const scope = validateScope(scopeInput);
  const artifactIds = [...new Set(artifactIdsInput)].map((id) =>
    validateStableId(id, "artifact id"),
  );
  if (!artifactIds.length) return new Map();
  if (artifactIds.length > 256) throw new TypeError("Too many artifacts to read audiences for");
  return await withRlsContext(
    db,
    scope,
    async (tx) => {
      const rows = await rawRows<{
        id: string;
        visibility: string;
        owner_subject_id: string | null;
      }>(
        tx,
        sql`select id, visibility, owner_subject_id
          from editable_artifacts
          where account_id = ${scope.accountId}::uuid
            and workspace_id = ${scope.workspaceId}::uuid
            and id in (${sql.join(
              artifactIds.map((id) => sql`${id}`),
              sql`, `,
            )})`,
      );
      return new Map(rows.map((row) => [row.id, audienceFromRow(row)]));
    },
    { isolationLevel: "repeatable read", accessMode: "read only" },
  );
}

/**
 * Change who can open an artifact. Only its owner can; anyone else gets the
 * same answer as for an artifact that does not exist when it is Only me, or
 * an owner-required refusal when it is shared with them. The change advances
 * the artifact's authorization revision in the same transaction, so every
 * open live session is re-decided. Whether the owner may make anything Only me
 * is decided by the caller first.
 */
export async function setEditableArtifactAudience(
  db: Database,
  scopeInput: PersistedEditableArtifactScope,
  input: {
    artifactId: string;
    callerSubjectId: string;
    visibility: "workspace_shared" | "user_private";
  },
): Promise<PersistedEditableArtifactAudience> {
  const scope = validateScope(scopeInput);
  const artifactId = validateStableId(input.artifactId, "artifact id");
  const caller = validateIdentity(input.callerSubjectId, "audience owner subject id");
  if (input.visibility !== "workspace_shared" && input.visibility !== "user_private")
    throw new TypeError("Unsupported editable artifact visibility");
  const visibility = input.visibility;
  return await withRlsContext(db, scope, async (tx) => {
    const [row] = await rawRows<{
      visibility: string;
      owner_subject_id: string | null;
      authorization_revision: string | number | bigint;
    }>(
      tx,
      sql`select visibility, owner_subject_id, authorization_revision
        from editable_artifacts
        where account_id = ${scope.accountId}::uuid
          and workspace_id = ${scope.workspaceId}::uuid
          and id = ${artifactId}
        for update`,
    );
    if (!row || (row.visibility === "user_private" && row.owner_subject_id !== caller))
      throw new EditableArtifactPersistenceError("not_found", "Editable artifact was not found");
    if (row.owner_subject_id !== caller) throw new EditableArtifactAudienceOwnerRequiredError();
    if (row.visibility === visibility) return audienceFromRow(row);
    await tx.execute(sql`update editable_artifacts
      set visibility = ${visibility}
      where account_id = ${scope.accountId}::uuid
        and workspace_id = ${scope.workspaceId}::uuid
        and id = ${artifactId}`);
    const revision = safeInteger(row.authorization_revision, "artifact authorization revision", 1);
    const [advanced] = await rawRows<{ applied: boolean }>(
      tx,
      sql`select applied
        from opengeni_private.advance_editable_artifact_authorization_revision(
          ${scope.accountId}::uuid,
          ${scope.workspaceId}::uuid,
          ${artifactId},
          ${revision},
          ${revision + 1},
          current_schema()
        )`,
    );
    if (advanced?.applied !== true)
      throw new EditableArtifactPersistenceError(
        "conflict",
        "Editable artifact authorization changed while its audience was changing",
      );
    return Object.freeze({ visibility, ownerSubjectId: caller });
  });
}

/**
 * Archive an artifact (the app's Delete): it leaves the Artifacts list, no
 * longer opens and never accepts another edit. Archiving is one-way (the update guard refuses
 * reactivation). The row lock serializes it with commits, which re-check the
 * lifecycle under the same lock. Someone else's Only me artifact reads as
 * missing. Archiving an archived artifact is a no-op.
 */
export async function archiveEditableArtifact(
  db: Database,
  scopeInput: PersistedEditableArtifactScope,
  input: Readonly<{ artifactId: string; actor: PersistedEditableArtifactActor }>,
): Promise<Readonly<{ lifecycle: "archived"; changed: boolean }>> {
  const scope = validateScope(scopeInput);
  const artifactId = validateStableId(input.artifactId, "artifact id");
  const actor = input.actor;
  validateIdentity(actor.subjectId, "archiving subject id");
  return await withRlsContext(db, scope, async (tx) => {
    const [row] = await rawRows<{
      visibility: string;
      owner_subject_id: string | null;
      lifecycle_state: string;
    }>(
      tx,
      sql`select visibility, owner_subject_id, lifecycle_state
        from editable_artifacts
        where account_id = ${scope.accountId}::uuid
          and workspace_id = ${scope.workspaceId}::uuid
          and id = ${artifactId}
        for update`,
    );
    if (!row || (row.visibility === "user_private" && row.owner_subject_id !== actor.subjectId))
      throw new EditableArtifactPersistenceError("not_found", "Editable artifact was not found");
    const decision = await transactionallyAuthorizeEditableArtifactActor(tx, {
      scope,
      artifactId,
      actor,
      permission: "manage",
    });
    if (!decision.allowed) throw new EditableArtifactArchiveForbiddenError();
    if (row.lifecycle_state === "archived")
      return Object.freeze({ lifecycle: "archived" as const, changed: false });
    await tx.execute(sql`update editable_artifacts
      set lifecycle_state = 'archived', updated_at = greatest(now(), updated_at)
      where account_id = ${scope.accountId}::uuid
        and workspace_id = ${scope.workspaceId}::uuid
        and id = ${artifactId}`);
    return Object.freeze({ lifecycle: "archived" as const, changed: true });
  });
}

export class EditableArtifactArchiveForbiddenError extends Error {
  constructor() {
    super("You do not have permission to archive this artifact");
    this.name = "EditableArtifactArchiveForbiddenError";
  }
}

function audienceFromRow(row: {
  visibility: string;
  owner_subject_id: string | null;
}): PersistedEditableArtifactAudience {
  return Object.freeze({
    visibility: row.visibility === "user_private" ? "user_private" : "workspace_shared",
    ownerSubjectId: row.owner_subject_id,
  });
}

export function validateAudience(
  input: PersistedEditableArtifactAudience | undefined,
): PersistedEditableArtifactAudience {
  if (input === undefined)
    return Object.freeze({ visibility: "workspace_shared", ownerSubjectId: null });
  if (input.visibility !== "workspace_shared" && input.visibility !== "user_private")
    throw new TypeError("Unsupported editable artifact visibility");
  const ownerSubjectId =
    input.ownerSubjectId === null
      ? null
      : validateIdentity(input.ownerSubjectId, "artifact owner subject id");
  if (input.visibility === "user_private" && ownerSubjectId === null)
    throw new TypeError("An Only me artifact needs an owner");
  return Object.freeze({ visibility: input.visibility, ownerSubjectId });
}
