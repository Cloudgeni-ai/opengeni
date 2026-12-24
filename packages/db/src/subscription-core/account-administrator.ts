import { AsyncLocalStorage } from "node:async_hooks";
import { sql } from "drizzle-orm";
import { rawRows, setSubjectRlsContext, type Database } from "../database";

/**
 * The request-local account:admin proof the API's access resolver mints for an
 * authenticated account administrator (the core access layer's
 * `AccountAdminAuthorizationStamp`). The database checks it against the
 * transaction's own account and subject before it records anything (1103).
 */
export type SubscriptionAccountAdministratorStamp = Readonly<{
  authorizationId: string;
  accountId: string;
  actorSubjectId: string;
  permission: "account:admin";
}>;

/**
 * Resolves the current request's account:admin proof for one account and
 * subject, or null when the request holds none. Installed per request by the
 * API; background work runs without one.
 */
export type SubscriptionAccountAdministratorResolver = (input: {
  accountId: string;
  subjectId: string;
}) => Promise<SubscriptionAccountAdministratorStamp | null>;

const accountAdministratorResolver =
  new AsyncLocalStorage<SubscriptionAccountAdministratorResolver>();

/** Run `fn` with this request's account-administrator resolver. */
export function withSubscriptionAccountAdministrators<T>(
  resolver: SubscriptionAccountAdministratorResolver,
  fn: () => Promise<T>,
): Promise<T> {
  return accountAdministratorResolver.run(resolver, fn);
}

declare const resolvedBeforeTransaction: unique symbol;

/** Who administers, with the request's account:admin proof for them, if any. */
export type SubscriptionAdministration = Readonly<{
  accountId: string;
  subjectId: string;
  stamp: SubscriptionAccountAdministratorStamp | null;
  /** Only `resolveSubscriptionAdministration` makes one. */
  [resolvedBeforeTransaction]: true;
}>;

/**
 * Ask the request for its account:admin proof. Call it before opening the
 * administration transaction: the resolver may read the caller's access on
 * the pool, and a transaction that waits for a second connection can leave
 * every connection waiting for another one.
 */
export async function resolveSubscriptionAdministration(input: {
  accountId: string;
  subjectId: string;
}): Promise<SubscriptionAdministration> {
  const { accountId, subjectId } = input;
  const stamp = (await accountAdministratorResolver.getStore()?.({ accountId, subjectId })) ?? null;
  return Object.freeze({ accountId, subjectId, stamp }) as SubscriptionAdministration;
}

/**
 * What a function uses that may run inside its caller's transaction: the
 * administration that caller resolved before opening it, else its own answer.
 */
export async function subscriptionAdministrationFor(
  resolved: SubscriptionAdministration | undefined,
  input: { accountId: string; subjectId: string },
): Promise<SubscriptionAdministration> {
  if (!resolved) return await resolveSubscriptionAdministration(input);
  if (resolved.accountId !== input.accountId || resolved.subjectId !== input.subjectId)
    throw new Error("subscription administration was resolved for another account or person");
  return resolved;
}

/**
 * Set the acting subject of a subscription administration transaction and,
 * when the request proves account:admin for exactly this account and subject,
 * record that authority for the transaction so subscription_organization_admin()
 * and the subscription write policies recognise it. Organization membership
 * administrators need no record. Returns whether this transaction now holds
 * account administration from the request's proof (not from a membership).
 */
export async function setSubscriptionAdministrationSubject(
  tx: Database,
  administration: SubscriptionAdministration,
): Promise<boolean> {
  await setSubjectRlsContext(tx, administration.subjectId);
  return await recordSubscriptionAccountAdministrator(tx, administration);
}

/**
 * `setSubscriptionAdministrationSubject` for a transaction whose subject is
 * already set (for example by `withWorkspaceSubjectRls`).
 */
export async function recordSubscriptionAccountAdministrator(
  tx: Database,
  { accountId, subjectId, stamp }: SubscriptionAdministration,
): Promise<boolean> {
  if (
    !stamp ||
    stamp.permission !== "account:admin" ||
    stamp.accountId !== accountId ||
    stamp.actorSubjectId !== subjectId
  ) {
    return false;
  }
  const [row] = await rawRows<{ granted: boolean }>(
    tx,
    sql`select opengeni_private.grant_subscription_account_administrator(${JSON.stringify(stamp)}::jsonb) as granted`,
  );
  return row?.granted === true;
}
