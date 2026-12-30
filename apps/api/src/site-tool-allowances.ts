import { firstPartyMcpToolAliasesOf, type AccessGrant } from "@opengeni/contracts";
import { otherBackendConnectionsOf } from "@opengeni/core";
import {
  hasSiteToolAllowance,
  isAnotherSiteToolAccount,
  listSiteToolAllowances,
  readSiteToolConnectionAccounts,
  type Database,
  type SiteToolAllowance,
  type SiteToolAllowanceAccount,
  type SiteToolAllowanceKey,
} from "@opengeni/db";
import type { SiteToolAccount } from "./site-tool-routing";

/**
 * "Always allow" for an app belongs to the provider account the person chose
 * it for. It keeps working when that account's sign-in is renewed or moves to
 * the other integration backend, and asks once more when the connection is
 * signed in to a verifiably different account.
 */

type ChoiceAccount = Pick<
  SiteToolAccount,
  "canonicalServerId" | "connectionId" | "choicesWorkspaceId" | "hasOtherBackend"
>;

type ChoiceGrant = Pick<AccessGrant, "accountId" | "workspaceId" | "subjectId">;

type AllowanceReads = {
  hasAllowance?: typeof hasSiteToolAllowance;
  listAllowances?: typeof listSiteToolAllowances;
  readAllowanceAccounts?: typeof readSiteToolConnectionAccounts;
  readOtherBackend?: typeof otherBackendConnectionsOf;
};

const connectionWorkspace = (grant: ChoiceGrant, account: ChoiceAccount) =>
  account.choicesWorkspaceId ?? grant.workspaceId;

async function otherBackendConnections(
  db: Database,
  grant: ChoiceGrant,
  account: ChoiceAccount,
  options: AllowanceReads,
) {
  if (!account.hasOtherBackend) return [];
  return await (options.readOtherBackend ?? otherBackendConnectionsOf)(db, {
    accountId: grant.accountId,
    workspaceId: connectionWorkspace(grant, account),
    subjectId: grant.subjectId,
    connectionId: account.connectionId,
  });
}

/** The verified account a choice made now is for, or null when it has none. */
export async function siteToolAllowanceAccount(
  db: Database,
  grant: ChoiceGrant,
  account: ChoiceAccount | undefined,
  options: AllowanceReads,
): Promise<SiteToolAllowanceAccount | null> {
  if (!account) return null;
  const accounts = await (options.readAllowanceAccounts ?? readSiteToolConnectionAccounts)(db, {
    workspaceId: connectionWorkspace(grant, account),
    subjectId: grant.subjectId,
    connectionIds: [account.connectionId],
  });
  return accounts.get(account.connectionId) ?? null;
}

/** Whether a saved choice covers this call on the account it would run on. */
export async function siteToolAllowanceCovers(
  db: Database,
  key: SiteToolAllowanceKey,
  account: ChoiceAccount | undefined,
  options: AllowanceReads,
): Promise<boolean> {
  const has = options.hasAllowance ?? hasSiteToolAllowance;
  // A choice saved before a first-party rename names the former tool.
  const names =
    key.serverId === "opengeni"
      ? [key.toolName, ...firstPartyMcpToolAliasesOf(key.toolName)]
      : [key.toolName];
  for (const toolName of names)
    if (
      await has(db, {
        ...key,
        toolName,
        ...(account ? { connectionWorkspaceId: connectionWorkspace(key, account) } : {}),
      })
    )
      return true;
  if (!account) return false;
  const others = await otherBackendConnections(db, key, account, options);
  if (others.length === 0) return false;
  const runsOn = await siteToolAllowanceAccount(db, key, account, options);
  for (const other of others)
    if (
      await has(db, {
        ...key,
        connectionId: other.id,
        connectionWorkspaceId: other.workspaceId,
        runsOn,
      })
    )
      return true;
  return false;
}

/**
 * The person's saved choices for an app that still cover the accounts they
 * have now, each on the connection its account uses now.
 */
export async function currentSiteToolAllowances(
  db: Database,
  grant: ChoiceGrant,
  siteId: string,
  accounts: readonly ChoiceAccount[],
  options: AllowanceReads,
): Promise<SiteToolAllowance[]> {
  const saved = await (options.listAllowances ?? listSiteToolAllowances)(db, {
    workspaceId: grant.workspaceId,
    subjectId: grant.subjectId,
    siteId,
  });
  if (saved.length === 0) return saved;
  const byConnection = new Map(accounts.map((account) => [account.connectionId, account]));

  // Only a choice that names its account can be for another one.
  const toRead = new Map<string, Set<string>>();
  for (const { connectionId, account: chosen } of saved) {
    const account = chosen && connectionId ? byConnection.get(connectionId) : undefined;
    if (!account) continue;
    const workspaceId = connectionWorkspace(grant, account);
    toRead.set(workspaceId, (toRead.get(workspaceId) ?? new Set()).add(account.connectionId));
  }
  const now = new Map<string, SiteToolAllowanceAccount>();
  for (const [workspaceId, connectionIds] of toRead)
    for (const [id, account] of await (
      options.readAllowanceAccounts ?? readSiteToolConnectionAccounts
    )(db, { workspaceId, subjectId: grant.subjectId, connectionIds: [...connectionIds] }))
      now.set(id, account);
  const current = saved.filter(
    ({ connectionId, account }) =>
      !connectionId || !isAnotherSiteToolAccount(account, now.get(connectionId)),
  );

  // The same account's choices made while it ran on the other backend.
  for (const account of accounts) {
    const elsewhere = saved.filter(
      ({ serverId, connectionId }) =>
        serverId === account.canonicalServerId &&
        connectionId &&
        connectionId !== account.connectionId,
    );
    if (!account.hasOtherBackend || elsewhere.length === 0) continue;
    const others = await otherBackendConnections(db, grant, account, options);
    if (others.length === 0) continue;
    const runsOn = await siteToolAllowanceAccount(db, grant, account, options);
    for (const choice of elsewhere) {
      const other = others.find(({ id }) => id === choice.connectionId);
      if (!other) continue;
      const holds = (
        await (options.readAllowanceAccounts ?? readSiteToolConnectionAccounts)(db, {
          workspaceId: other.workspaceId,
          subjectId: grant.subjectId,
          connectionIds: [other.id],
        })
      ).get(other.id);
      if (!isAnotherSiteToolAccount(choice.account, holds ?? runsOn))
        current.push({ ...choice, connectionId: account.connectionId });
    }
  }
  return current;
}
