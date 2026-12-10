import type { ConnectionMetadata } from "@opengeni/contracts";
import { connectionSignedInAccountLabel } from "@opengeni/contracts/connection-account-label";
import { connectionAccountIdentityKey } from "@opengeni/db";
import {
  accountIdentityKeysFor,
  accountMcpUrlGroup,
  builtInOAuthProfileFor,
} from "./oauth-profiles";

export type AccountFailure =
  | "account_mismatch"
  | "account_already_connected"
  | "account_identity_unavailable"
  | "account_limit_one"
  | "account_reconnect_required";

export const ACCOUNT_FAILURES: readonly AccountFailure[] = [
  "account_mismatch",
  "account_already_connected",
  "account_identity_unavailable",
  "account_limit_one",
  "account_reconnect_required",
];

export function oauthAccountFailureMessage(reason: AccountFailure): string {
  switch (reason) {
    case "account_mismatch":
      return "Sign in to the same account to reconnect. Use Add account for a different account.";
    case "account_already_connected":
      return "This account is already connected. Reconnect the existing account in connection settings.";
    case "account_identity_unavailable":
      return "We couldn't confirm which account this is, so another connection can't be added safely. Reconnect the existing connection in settings, then try again.";
    case "account_limit_one":
      return "This service doesn't tell us which account you signed in with, so you can connect one account. Disconnect it to use a different one.";
    case "account_reconnect_required":
      return "Reconnect your existing account once, then add another.";
  }
}

/** Identity fields are declared by a trusted verification adapter. Neither
 * presentation labels, unverified JWTs nor undeclared token fields are identity
 * proof. A tenant-scoped identity must include its tenant in the tuple. */
function verifiedIdentity(metadata: Record<string, unknown>, keys: readonly string[] | undefined) {
  if (!keys?.length) return null;
  const values = keys.map((key) => metadata[key]);
  return values.every((value) => typeof value === "string" && value.length > 0)
    ? JSON.stringify(values)
    : null;
}

/** Same accounts behind the URL (see accountMcpUrlGroup). */
function sameResource(connection: ConnectionMetadata, mcpUrl: string): boolean {
  const url = connection.metadata.mcpUrl;
  return typeof url === "string" && accountMcpUrlGroup(url) === accountMcpUrlGroup(mcpUrl);
}

const text = (value: unknown) => (typeof value === "string" && value ? value : null);

/**
 * Whether a stored login is the account that just signed in (which has a
 * verified identity). A stable account ID (see stableAccountSubjectKeyFor)
 * decides alone once both have one, so a changed email is still the same
 * account and a reused email is not. Otherwise the identity tuple decides: a
 * login saved before its account ID was recorded is matched by its email, and
 * reconnecting it records the ID.
 */
function sameVerifiedAccount(
  stored: Record<string, unknown>,
  incoming: Record<string, unknown>,
  keys: readonly string[] | undefined,
  subjectKey: string | undefined,
): boolean {
  const storedSubject = subjectKey ? text(stored[subjectKey]) : null;
  const incomingSubject = subjectKey ? text(incoming[subjectKey]) : null;
  if (storedSubject && incomingSubject) return storedSubject === incomingSubject;
  const expected = verifiedIdentity(stored, keys);
  return !!expected && expected === verifiedIdentity(incoming, keys);
}

/**
 * The stored key of a verified OAuth MCP account (see
 * connectionAccountIdentityKey): its provider, account namespace (issuer) and
 * resource group, then its stable account ID when the service has one, else
 * its identity tuple. Null when the account is not verified, so nothing is
 * deduplicated on a guess.
 */
export function oauthAccountIdentityKey(input: {
  providerDomain: string;
  mcpUrl: string;
  metadata: Record<string, unknown>;
  identityKeys?: readonly string[] | undefined;
  subjectKey?: string | undefined;
}): string | null {
  const identity = verifiedIdentity(input.metadata, input.identityKeys);
  if (!identity) return null;
  const subject = input.subjectKey ? text(input.metadata[input.subjectKey]) : null;
  return connectionAccountIdentityKey([
    "oauth2",
    input.providerDomain.toLowerCase(),
    text(input.metadata.authorizationServerIssuer) ?? "-",
    accountMcpUrlGroup(input.mcpUrl),
    subject ? `subject:${subject}` : `identity:${identity}`,
  ]);
}

/** Call under the shared owner/resource transaction lock. Unknown identity is
 * not evidence of equality OR inequality: it cannot justify another account or
 * silently replacing an existing credential. This rule applies to every MCP.
 *
 * Without a verified identity, each person sees at most one connection to the
 * resource: a second one in the same owner bucket is refused, and so is a
 * personal one while a shared one exists, or a shared one while the requester
 * has a personal one. Other people's personal connections are invisible to the
 * requester, so they never block. Reconnecting an existing connection is
 * unaffected. */
export function decideOAuthAccountConnection(input: {
  accounts: readonly ConnectionMetadata[];
  ownerSubjectId: string | null;
  /** Who is connecting; defaults to the owner. Matters for a shared connection. */
  requesterSubjectId?: string | null | undefined;
  providerDomain: string;
  mcpUrl: string;
  metadata: Record<string, unknown>;
  grantedScopes: readonly string[];
  /** Absent when the service cannot identify accounts at all. */
  identityKeys?: readonly string[] | undefined;
  /** The metadata key of the service's stable account ID, when it has one. */
  subjectKey?: string | undefined;
  requestedConnectionId?: string | undefined;
}):
  | { kind: "write" }
  | { kind: "reuse"; connection: ConnectionMetadata }
  | { kind: "reject"; reason: AccountFailure } {
  const matching = input.accounts.filter(
    (connection) =>
      connection.subjectId === input.ownerSubjectId &&
      connection.kind === "oauth2" &&
      sameResource(connection, input.mcpUrl),
  );
  const identity = verifiedIdentity(input.metadata, input.identityKeys);
  const sameAccountAs = (connection: ConnectionMetadata) =>
    !!identity &&
    sameVerifiedAccount(connection.metadata, input.metadata, input.identityKeys, input.subjectKey);
  // One account is the same provider account wherever it was signed in from:
  // the issuer names the account namespace, not the OAuth client. A deployment
  // that replaces its registered client (Google, for example) must still see a
  // login made with the earlier client as this account, or connecting again
  // saves a duplicate and reconnecting it reads as a different account.
  const sameIssuer = (connection: ConnectionMetadata) =>
    connection.providerDomain === input.providerDomain &&
    connection.metadata.authorizationServerIssuer === input.metadata.authorizationServerIssuer;
  if (input.requestedConnectionId) {
    const requested = matching.find((connection) => connection.id === input.requestedConnectionId);
    if (!requested) return { kind: "reject", reason: "account_mismatch" };
    const expected = verifiedIdentity(requested.metadata, input.identityKeys);
    // A failed identity read is not evidence of a different account.
    if (expected && !identity) return { kind: "reject", reason: "account_identity_unavailable" };
    // Nor is a failed account-ID read: once a login has its account ID, its
    // email alone can't prove the sign-in is that account (an address can move
    // to another account), so reconnecting it waits for a read that works.
    if (
      input.subjectKey &&
      text(requested.metadata[input.subjectKey]) &&
      !text(input.metadata[input.subjectKey])
    )
      return { kind: "reject", reason: "account_identity_unavailable" };
    if (expected && (!sameIssuer(requested) || !sameAccountAs(requested))) {
      return { kind: "reject", reason: "account_mismatch" };
    }
    if (
      requested.status === "revoked" &&
      matching.some(
        (connection) =>
          connection.id !== requested.id &&
          connection.status !== "revoked" &&
          (!identity ||
            !sameIssuer(connection) ||
            !verifiedIdentity(connection.metadata, input.identityKeys) ||
            sameAccountAs(connection)),
      )
    )
      return { kind: "reject", reason: "account_already_connected" };
    if (
      !expected &&
      identity &&
      matching.some(
        (connection) =>
          connection.id !== requested.id &&
          connection.status !== "revoked" &&
          sameIssuer(connection) &&
          sameAccountAs(connection),
      )
    )
      return { kind: "reject", reason: "account_already_connected" };
    return { kind: "write" };
  }
  const live = matching.filter((connection) => connection.status !== "revoked");
  if (!identity) {
    // A service that can't identify accounts at all gets the one-account rule;
    // one whose identity read failed this time says so instead.
    const reason = input.identityKeys?.length
      ? "account_identity_unavailable"
      : "account_limit_one";
    if (live.length) return { kind: "reject", reason };
    const requester =
      input.requesterSubjectId === undefined ? input.ownerSubjectId : input.requesterSubjectId;
    const otherBucket = input.accounts.some(
      (connection) =>
        connection.kind === "oauth2" &&
        connection.status !== "revoked" &&
        sameResource(connection, input.mcpUrl) &&
        (input.ownerSubjectId === null
          ? requester !== null && connection.subjectId === requester
          : connection.subjectId === null),
    );
    return otherBucket ? { kind: "reject", reason } : { kind: "write" };
  }
  if (!live.length) return { kind: "write" };
  const sameAccount = live.filter(
    (connection) => sameIssuer(connection) && sameAccountAs(connection),
  );
  // Legacy duplicate records remain intact: keep a deterministic existing ID,
  // never rewrite accepted session/schedule bindings or union approval policies.
  const active = sameAccount
    .filter(
      (connection) =>
        connection.status === "active" &&
        input.grantedScopes.every((scope) => connection.grantedScopes.includes(scope)),
    )
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
  if (active[0]) return { kind: "reuse", connection: active[0] };
  if (sameAccount.length) return { kind: "reject", reason: "account_already_connected" };
  // A connection made before its account could be identified must be signed in
  // again once; until then it cannot be told apart from the new account.
  if (
    live.some(
      (connection) =>
        !sameIssuer(connection) || !verifiedIdentity(connection.metadata, input.identityKeys),
    )
  ) {
    return { kind: "reject", reason: "account_reconnect_required" };
  }
  return { kind: "write" };
}

/**
 * Whether a connected account can be told apart from another of its service,
 * for the connect affordances: "verified" (its account is known), "reconnect"
 * (the service identifies accounts, but this one was connected before that or
 * its check failed: sign in again once), or "single" (the service doesn't say
 * which account it is, so each person gets one). Undefined for connections
 * that are not OAuth MCP accounts.
 */
export function connectionAccountIdentityState(
  connection: Pick<ConnectionMetadata, "kind" | "providerDomain" | "metadata">,
): "verified" | "reconnect" | "single" | undefined {
  const mcpUrl = connection.metadata.mcpUrl;
  if (connection.kind !== "oauth2" || typeof mcpUrl !== "string" || !mcpUrl) return undefined;
  const keys = accountIdentityKeysFor(
    builtInOAuthProfileFor({ mcpUrl, providerDomain: connection.providerDomain }),
    mcpUrl,
    connection.metadata.accountIdentityMethod === "oidc",
  );
  if (!keys?.length) return "single";
  return verifiedIdentity(connection.metadata, keys) ? "verified" : "reconnect";
}

/** Connections as listed to people: each says who it is signed in as
 * (`accountLabel`, from metadata its readers already receive), and each OAuth
 * MCP account says whether it can be told apart from another (see
 * connectionAccountIdentityState). */
export function withAccountIdentityState<T extends ConnectionMetadata>(
  connections: readonly T[],
): T[] {
  return connections.map((connection) => {
    const accountIdentity = connectionAccountIdentityState(connection);
    const accountLabel = connectionSignedInAccountLabel(connection.metadata);
    return accountIdentity
      ? { ...connection, accountLabel, accountIdentity }
      : { ...connection, accountLabel };
  });
}

/**
 * The person's own logins that alone make a new, verified account read as
 * account_reconnect_required: live, active logins of the same service and
 * account namespace whose account was never confirmed (connected before it
 * could be, or its check failed). Confirming them could let the new account
 * through, so they are worth checking again. Empty when the decision is not
 * that refusal, or when something else would still refuse it (a login from
 * another account namespace, or one that can't be used to check again).
 */
export function unverifiedLoginsBlockingNewAccount(
  input: Parameters<typeof decideOAuthAccountConnection>[0],
): ConnectionMetadata[] {
  if (input.requestedConnectionId) return [];
  const decision = decideOAuthAccountConnection(input);
  if (decision.kind !== "reject" || decision.reason !== "account_reconnect_required") return [];
  const live = input.accounts.filter(
    (connection) =>
      connection.subjectId === input.ownerSubjectId &&
      connection.kind === "oauth2" &&
      connection.status !== "revoked" &&
      sameResource(connection, input.mcpUrl),
  );
  const unverified = live.filter(
    (connection) => !verifiedIdentity(connection.metadata, input.identityKeys),
  );
  const otherNamespace = live.some(
    (connection) =>
      connection.providerDomain !== input.providerDomain ||
      connection.metadata.authorizationServerIssuer !== input.metadata.authorizationServerIssuer,
  );
  if (otherNamespace || unverified.some((connection) => connection.status !== "active")) return [];
  return unverified;
}

/** Whether `identity` names an account on its own for these identity keys. */
export function identityConfirmsAccount(
  identity: Record<string, unknown>,
  identityKeys: readonly string[] | undefined,
): boolean {
  return verifiedIdentity(identity, identityKeys) !== null;
}
