/**
 * Audit entries for changes to a subscription account that decide whose work
 * it may pay for: who may use it (`subscription_connection.access_changed`)
 * and whether it takes new work at all (`subscription_connection.enabled_changed`).
 *
 * The change's own writer calls these inside its transaction, so a change and
 * its entry commit together. Entries hold identifiers only: workspaces, model
 * ids and organization membership ids, never a credential, an account's label
 * or anyone's email. Personal workspaces are covered by one flag and never
 * listed. An entry for a workspace's own route belongs to that workspace; one
 * for the organization's route has no workspace.
 */
import type { Database } from "../database";
import {
  insertDisconnectAuditEventInScope,
  SUBSCRIPTION_CONNECTION_ACCESS_CHANGED_AUDIT_ACTION,
  SUBSCRIPTION_CONNECTION_ENABLED_CHANGED_AUDIT_ACTION,
  type AuditDetail,
  type DisconnectAuditActor,
} from "../disconnect-audit";
import type { SubscriptionCoreAccess } from "./access";
import {
  subscriptionCoreConnectionKind,
  subscriptionCoreProviderId,
  type SubscriptionCoreProvider,
} from "./provider";

/** A person's own account just before they share it with the organization. */
type PersonalAccount = {
  personalAccount: true;
  allowedModels: string[] | null;
  version: number;
};

type AuditScope = { accountId: string; workspaceId: string | null; connectionId: string };

/** "all" stands for every one, including any added later; a list is exactly those. */
function choice(ids: readonly string[] | null): "all" | string[] {
  return ids === null ? "all" : [...ids].sort();
}

/** What an account serves, as the entry's comparable facts. */
function facts(access: SubscriptionCoreAccess | PersonalAccount): Record<string, AuditDetail> {
  if ("personalAccount" in access)
    return {
      Ownership: "personal",
      Workspaces: [],
      PersonalWorkspaces: false,
      Models: choice(access.allowedModels),
    };
  const { policy } = access;
  return {
    Ownership: access.managedByWorkspaceId === null ? "organization" : "workspace",
    ...(access.managedByWorkspaceId === null
      ? {}
      : { ManagingWorkspace: access.managedByWorkspaceId }),
    Workspaces: choice(policy.allowedWorkspaces),
    PersonalWorkspaces: policy.allowPersonalWorkspaces,
    ...(policy.allowedPeople === null ? {} : { People: choice(policy.allowedPeople) }),
    Models: choice(policy.allowedModels),
  };
}

function prefixed(prefix: "before" | "after", values: Record<string, AuditDetail>) {
  return Object.fromEntries(
    Object.entries(values).map(([name, value]) => [`${prefix}${name}`, value]),
  );
}

function target(provider: SubscriptionCoreProvider, connectionId: string) {
  return {
    type: "subscription_connection",
    id: connectionId,
    provider: subscriptionCoreProviderId(provider),
  };
}

/** Records what an account served before and after a save; nothing when they are the same. */
export async function auditSubscriptionCoreAccessChange(
  tx: Database,
  provider: SubscriptionCoreProvider,
  actor: DisconnectAuditActor,
  input: AuditScope & {
    before: SubscriptionCoreAccess | PersonalAccount;
    after: SubscriptionCoreAccess;
  },
): Promise<void> {
  const before = facts(input.before);
  const after = facts(input.after);
  if (JSON.stringify(before) === JSON.stringify(after)) return;
  await insertDisconnectAuditEventInScope(tx, {
    accountId: input.accountId,
    workspaceId: input.workspaceId,
    action: SUBSCRIPTION_CONNECTION_ACCESS_CHANGED_AUDIT_ACTION,
    actor,
    target: target(provider, input.connectionId),
    details: {
      connectionKind: subscriptionCoreConnectionKind(provider),
      ...prefixed("before", before),
      ...prefixed("after", after),
      accessVersion: input.after.policy.version,
    },
  });
}

/**
 * Records that a workspace stopped using another workspace's account. The
 * entry belongs to the workspace that stopped, and names only that workspace
 * and the managing one: it can't see which others the account serves.
 */
export async function auditSubscriptionCoreWorkspaceRemoval(
  tx: Database,
  provider: SubscriptionCoreProvider,
  actor: DisconnectAuditActor,
  input: AuditScope & { workspaceId: string; managedByWorkspaceId: string },
): Promise<void> {
  await insertDisconnectAuditEventInScope(tx, {
    accountId: input.accountId,
    workspaceId: input.workspaceId,
    action: SUBSCRIPTION_CONNECTION_ACCESS_CHANGED_AUDIT_ACTION,
    actor,
    target: target(provider, input.connectionId),
    details: {
      connectionKind: subscriptionCoreConnectionKind(provider),
      removedWorkspace: input.workspaceId,
      managingWorkspace: input.managedByWorkspaceId,
    },
  });
}

/** Records that an account was turned on or off for new work. */
export async function auditSubscriptionCoreEnabledChange(
  tx: Database,
  provider: SubscriptionCoreProvider,
  actor: DisconnectAuditActor,
  input: AuditScope & { ownership: "personal" | "shared"; enabled: boolean; version: number },
): Promise<void> {
  await insertDisconnectAuditEventInScope(tx, {
    accountId: input.accountId,
    workspaceId: input.workspaceId,
    action: SUBSCRIPTION_CONNECTION_ENABLED_CHANGED_AUDIT_ACTION,
    actor,
    target: target(provider, input.connectionId),
    details: {
      connectionKind: subscriptionCoreConnectionKind(provider),
      ownership: input.ownership,
      beforeEnabled: !input.enabled,
      afterEnabled: input.enabled,
      allocatorVersion: input.version,
    },
  });
}
