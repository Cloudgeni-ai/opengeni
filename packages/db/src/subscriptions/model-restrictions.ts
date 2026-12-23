import type {
  ClaudeProviderAccountAuthoritySnapshotV1,
  ConnectionMetadata,
  SubscriptionPersonalAuthorityV2,
} from "@opengeni/contracts";
import { sql } from "drizzle-orm";
import { type Database, rawRows, rlsContextForWorkspace, setSubjectRlsContext } from "../database";
import {
  type ModelConnectionAccess,
  type ModelConnectionTarget,
  writeModelConnectionAccess,
} from "../model-connection-access";
import {
  listSubscriptionCoreCodexServingConnections,
  subscriptionCoreCodexConnectionAllowlist,
} from "../subscription-core-codex-catalog";
import {
  type ClaudeCoreModelRestrictions,
  getWorkspaceConnectionModelRestrictions as resolveWorkspaceConnectionModelRestrictions,
} from "../workspace-model-connection-access";
import { withOrganizationCodexAdministrator } from "./codex-administration";

// ---------------------------------------------------------------------------
// Durable scoped-subscription (legacy Claude) capacity wait / wake state
// machine. SuperGrok's legacy instance was deleted with its runtime (M4 X4):
// SuperGrok waits park on the shared core waiter.
// ---------------------------------------------------------------------------

export async function withTemporarySubjectRls<T>(
  tx: Database,
  subjectId: string,
  fn: () => Promise<T>,
): Promise<T> {
  const [prior] = await rawRows<{ subject_id: string | null }>(
    tx,
    sql`select current_setting('opengeni.subject_id', true) as subject_id`,
  );
  await setSubjectRlsContext(tx, subjectId);
  const restoreSubjectScope = async () =>
    await tx.execute(
      sql`select set_config('opengeni.subject_id', ${prior?.subject_id ?? ""}, true)`,
    );
  let result: T;
  try {
    result = await fn();
  } catch (error) {
    // Restoring the scope inside an already-aborted transaction raises 25P02,
    // which would replace the real error with a useless one. Callers on the
    // claim path classify the original SQLSTATE (40P01/40001) for the
    // idempotent-persistence retry, so that substitution is not cosmetic: it
    // silently disables the retry. The transaction is unwinding here and the
    // scope dies with it, so a failed restore is moot.
    await restoreSubjectScope().catch(() => undefined);
    throw error;
  }
  // `fn` succeeded, so the transaction is still usable and the caller keeps
  // running inside it: a restore failure here is real and must surface.
  await restoreSubjectScope();
  return result;
}

/**
 * Writes who may use a model connection. An organization's Codex and SuperGrok
 * policies live on the shared core: for those this only checks that the actor
 * administers them, and returns null.
 */
export async function updateModelConnectionAccess(
  db: Database,
  target: ModelConnectionTarget,
  policy: ModelConnectionAccess,
): Promise<ModelConnectionAccess | null> {
  // A Claude policy has no legacy pool to write (C4): the relation refuses it.
  if (target.workspaceId !== null || (target.kind !== "codex" && target.kind !== "supergrok")) {
    return await writeModelConnectionAccess(db, target, policy);
  }
  const actor = { organizationId: target.accountId, actorSubjectId: target.subjectId };
  return await withOrganizationCodexAdministrator(db, actor, async (_tx) => {
    // Subscription access policies live on the shared core.
    return null;
  });
}

/** Compose existing pool metadata without a leaf-to-root database import cycle. */
export async function getWorkspaceConnectionModelRestrictions(
  db: Database,
  workspaceId: string,
  subjectId: string,
  claudeAuthoritySnapshot?: ClaudeProviderAccountAuthoritySnapshotV1,
  claudeCoreRestrictions?: ClaudeCoreModelRestrictions,
  workspaceConnections?: Promise<readonly ConnectionMetadata[] | undefined>,
  acceptedPersonalAuthority?: SubscriptionPersonalAuthorityV2,
) {
  const sharedMetadata = workspaceConnections?.catch(() => undefined);
  return await resolveWorkspaceConnectionModelRestrictions(
    db,
    workspaceId,
    subjectId,
    await codexAccountsForModelRestrictions(db, workspaceId, subjectId, acceptedPersonalAuthority),
    claudeAuthoritySnapshot,
    claudeCoreRestrictions,
    sharedMetadata,
  );
}

/**
 * The Codex accounts whose model allowlists bound the `codex/` restriction:
 * the core connections that can serve this subject's new work.
 */
async function codexAccountsForModelRestrictions(
  db: Database,
  workspaceId: string,
  subjectId: string,
  acceptedPersonalAuthority: SubscriptionPersonalAuthorityV2 | undefined,
): Promise<
  Array<{ status: string; allocatorEnabled: boolean; allowedModelIds?: string[] | null }>
> {
  const { accountId } = await rlsContextForWorkspace(db, workspaceId);
  const serving = await listSubscriptionCoreCodexServingConnections(db, {
    accountId,
    workspaceId,
    subjectId,
    acceptedPersonalAuthority,
  });
  return serving.map((connection) => ({
    status: "active",
    allocatorEnabled: true,
    allowedModelIds: subscriptionCoreCodexConnectionAllowlist(connection),
  }));
}
