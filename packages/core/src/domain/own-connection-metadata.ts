import type { ConnectionMetadata } from "@opengeni/contracts";
import {
  getConnectionMetadata,
  listOwnedConnectionAccounts,
  listOwnLoginsTurnedOn,
  issueSelfUserResourceGrant,
  isSubjectOwnPersonalWorkspace,
  type Database,
} from "@opengeni/db";
import { releaseAdmissionBlocksAfterAccessChange } from "../application/admission-release";
import type { ConnectionAccountReads } from "./connection-account-reads";

/** The subject's own personal connections in this organization, whichever of
 * their workspaces each was created in. A personal account follows its owner,
 * so connecting it again or using it elsewhere reuses this same connection.
 *
 * It works for the owner's messages only where it is turned on (D-54): their
 * Personal workspace, and each shared workspace with a standing
 * `connection.use` grant. `reach: "turned_on_here"` returns only those, for
 * anything that binds or routes a login; `reach: "anywhere"` returns all of
 * them, for inventories, setup and reuse. Either way each one says whether it
 * is turned on in `workspaceId`. */
export async function listOwnConnectionMetadata(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    subjectId: string;
    reach: "turned_on_here" | "anywhere";
    includeInactive?: boolean;
    /** Read only these owned accounts (a live target fence); omit for all. */
    connectionIds?: ReadonlySet<string>;
    /** One resolution's shared reads (see `ConnectionAccountReads`). */
    reads?: ConnectionAccountReads;
  },
): Promise<ConnectionMetadata[]> {
  if (input.reads) return await listOwnConnectionMetadataFromReads(input.reads, input);
  const accounts = (await listOwnedConnectionAccounts(db, input)).filter(
    (account) => !input.connectionIds || input.connectionIds.has(account.connectionId),
  );
  if (accounts.length === 0) return [];
  // `db` may be one bounded transaction: these reads must not overlap.
  const personalWorkspace = await isSubjectOwnPersonalWorkspace(db, input);
  const turnedOn = personalWorkspace
    ? new Map<string, string>()
    : await listOwnLoginsTurnedOn(db, input);
  const connections: ConnectionMetadata[] = [];
  // The caller may supply a transaction handle (for example, credential
  // rotation). Each metadata read opens a nested RLS savepoint on that same
  // connection, so these reads must not overlap.
  for (const account of accounts) {
    const turnedOnHere = personalWorkspace || turnedOn.has(account.connectionId);
    if (input.reach === "turned_on_here" && !turnedOnHere) continue;
    const connection = await getConnectionMetadata(
      db,
      account.originWorkspaceId,
      account.connectionId,
      input.subjectId,
    );
    if (
      connection?.accountId === input.accountId &&
      connection.subjectId === input.subjectId &&
      connection.authorityId != null &&
      (input.includeInactive === true || connection.status === "active")
    )
      connections.push({
        ...connection,
        turnedOnHere,
        turnedOnHereGrantId: turnedOn.get(account.connectionId) ?? null,
      });
  }
  return connections;
}

/**
 * `listOwnConnectionMetadata` from one resolution's shared reads: the same
 * accounts, Personal-workspace check, turned-on logins and per-connection
 * metadata, filtered and ordered the same way. Metadata is read by ids, one
 * scope per origin workspace, in the order the accounts first name it.
 */
export async function listOwnConnectionMetadataFromReads(
  reads: ConnectionAccountReads,
  input: {
    accountId: string;
    workspaceId: string;
    subjectId: string;
    reach: "turned_on_here" | "anywhere";
    includeInactive?: boolean;
    connectionIds?: ReadonlySet<string>;
  },
): Promise<ConnectionMetadata[]> {
  const own = await reads.ownConnectionAccounts(ownerOf(input));
  const accounts = own.accounts.filter(
    (account) => !input.connectionIds || input.connectionIds.has(account.connectionId),
  );
  if (accounts.length === 0) return [];
  const { personalWorkspace, turnedOn } = own;
  const turnedOnHere = (connectionId: string) => personalWorkspace || turnedOn.has(connectionId);
  const used = accounts.filter(
    (account) => input.reach !== "turned_on_here" || turnedOnHere(account.connectionId),
  );
  const idsByOrigin = new Map<string, string[]>();
  for (const account of used) {
    idsByOrigin.set(account.originWorkspaceId, [
      ...(idsByOrigin.get(account.originWorkspaceId) ?? []),
      account.connectionId,
    ]);
  }
  const metadata = new Map<string, ConnectionMetadata | null>();
  for (const [originWorkspaceId, connectionIds] of idsByOrigin) {
    const read = await reads.connectionMetadata(originWorkspaceId, connectionIds, input.subjectId);
    for (const [connectionId, connection] of read) {
      metadata.set(`${originWorkspaceId}\u0000${connectionId}`, connection);
    }
  }
  const connections: ConnectionMetadata[] = [];
  for (const account of used) {
    const connection = metadata.get(`${account.originWorkspaceId}\u0000${account.connectionId}`);
    if (
      connection?.accountId === input.accountId &&
      connection.subjectId === input.subjectId &&
      connection.authorityId != null &&
      (input.includeInactive === true || connection.status === "active")
    )
      connections.push({
        ...connection,
        turnedOnHere: turnedOnHere(account.connectionId),
        turnedOnHereGrantId: turnedOn.get(account.connectionId) ?? null,
      });
  }
  return connections;
}

/**
 * Turn the owner's own login on for their messages in this workspace (D-54):
 * their standing `connection.use` grant here. A login starts on where it is
 * added; this covers connecting it again, or reconnecting it, from another
 * shared workspace. Their Personal workspace needs no grant. The caller must
 * have established `subjectId` as the authenticated owner.
 */
export async function turnOnOwnLoginHere(
  db: Database,
  input: { accountId: string; workspaceId: string; subjectId: string; authorityId: string },
): Promise<void> {
  if (await isSubjectOwnPersonalWorkspace(db, input)) return;
  await issueSelfUserResourceGrant(db, {
    ...input,
    resourceKind: "connection",
    mode: "always",
    context: "workspace_shared",
    workspaceSharedAcknowledged: true,
  });
  // A saved message may have been waiting for this login.
  await releaseAdmissionBlocksAfterAccessChange(
    { db },
    { accountId: input.accountId, workspaceId: input.workspaceId, change: "personal_resource" },
  );
}

export function ownerOf(input: { accountId: string; workspaceId: string; subjectId: string }) {
  return { accountId: input.accountId, workspaceId: input.workspaceId, subjectId: input.subjectId };
}
