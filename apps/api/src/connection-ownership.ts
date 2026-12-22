import type { ConnectionOwnership } from "@opengeni/contracts";
import {
  externalActorContinuationForAuthorization,
  isVerifiedDelegatedHumanAuthorization,
  type AccessGrantAuthorization,
} from "@opengeni/core";
import { HTTPException } from "hono/http-exception";

/** Signing in to a third-party provider is the person's own step in the
 * browser; an agent acting as them through the organization MCP server is told
 * to finish it there. */
export function requireProviderConsentInBrowser(access: AccessGrantAuthorization): void {
  if (isVerifiedDelegatedHumanAuthorization(access))
    throw new HTTPException(403, {
      message: "Signing in to a provider has to be done by the person in the app in a browser.",
    });
}

/** A verified external actor must not enter a native callback that has no
 * corresponding key/identity reauthorization proof. Remove at an entry point
 * only when that provider's signed continuation and commit fence are wired. */
export function requireLegacyOAuthActor(access: AccessGrantAuthorization): void {
  requireProviderConsentInBrowser(access);
  if (externalActorContinuationForAuthorization(access))
    throw new HTTPException(422, {
      message: "This provider does not yet support external-user OAuth continuation",
    });
}

/**
 * Who may own a *personal* Connection.
 *
 * Connection setup defaults to a workspace-owned Connection; personal ownership
 * is the explicit "Connect only for me" choice (AGENTS.md, "Connection
 * ownership and executable personal authority are separate from turn
 * initiation"). Only a managed human can own one, for two independent reasons:
 * personal authority executes only through the immutable delegation snapshot
 * frozen on a *human's* causal turn or scheduled task, and
 * `bind_connection_authority` (migration 0256) can mint the `user` authority
 * scope only for a subject holding an active organization membership. A
 * machine-owned personal row therefore lands on the `legacy_user` compatibility
 * lane and can never become a real organization-scoped authority.
 *
 * `principalKind` is the trusted, allow-listed signal: exactly `human_session`
 * passes and every other value - including absent/unknown provenance - fails
 * closed. The delegated-token contract forbids a `human_session` claim from
 * carrying `serviceInitiator` or exact agent-attempt authority, so the claim
 * cannot be combined with machine authority.
 */

/**
 * Subject namespaces Opengeni itself mints for machines. This is deliberately
 * NOT an allow-list of human subjects: `docs/embedding.md` states that
 * `subjectId` "remains opaque to Opengeni" and that the kind must not be
 * inferred from a subject-id prefix "because the host owns that namespace", so
 * a trusted embedding host legitimately signs `human_session` over an opaque
 * subject that is not `user:`-prefixed. Restricting personal ownership to
 * `user:`/`dev` would break those hosts and would itself be the prefix-based
 * kind inference the embedding contract forbids.
 *
 * The allow-list that actually decides is `principalKind === "human_session"`.
 * This list is defence-in-depth against exactly one residual threat: a holder
 * of the first-party delegation secret signing a human claim over an
 * Opengeni-minted machine subject.
 *
 * `connection-ownership.test.ts` asserts that every machine subject named in
 * its list is rejected. Note what that does and does not buy: it catches a
 * namespace being *removed* from this constant, and it documents the known
 * machine subjects, but it is a hand-maintained list on both sides, so it
 * cannot fail when a genuinely new machine namespace is introduced elsewhere in
 * the repo. Adding one here is a manual step. That residual gap is acceptable
 * only because this check is not the deciding signal anywhere: a new machine
 * namespace still arrives with a non-`human_session` `principalKind` and is
 * refused on that basis.
 *
 * It is also no longer the sole signal on any OAuth callback: a callback that
 * persists a personal owner requires the HMAC-signed `personalOwnerVerified`
 * state claim minted by a start path that saw the live principal.
 */
const RESERVED_MACHINE_SUBJECT_NAMESPACES = [
  // packages/core/src/access/index.ts
  "api_key",
  "configured",
  // packages/runtime/src/mcp/request-auth.ts (signFirstPartyDelegatedBearer default)
  "worker",
  // packages/runtime/src/sandbox/codemode-authority.ts
  "sandbox",
  // apps/worker/src/activities/scheduled-tasks.ts
  "scheduled_task",
  // packages/db/src/session-queue-commands.ts
  "attempt",
  // Service principals (e.g. governed-learning activation).
  "service",
] as const;

/** True only for an exact authenticated managed human. Unknown provenance fails closed. */
export function isPersonalConnectionOwnerPrincipal(access: AccessGrantAuthorization): boolean {
  const { grant } = access;
  return (
    // Every context grant must agree on the authenticated principal and account.
    access.contextIntegrity &&
    access.authenticatedSubjectId === grant.subjectId &&
    grant.principalKind === "human_session" &&
    !grant.serviceInitiator &&
    !grant.serviceInitiatorContext &&
    isPersonalConnectionOwnerSubject(grant.subjectId)
  );
}

/** Rejects an Opengeni-minted machine subject; see the namespace list's rationale. */
export function isPersonalConnectionOwnerSubject(subjectId: string): boolean {
  const separator = subjectId.indexOf(":");
  if (separator < 0) {
    return true;
  }
  const namespace = subjectId.slice(0, separator);
  return !RESERVED_MACHINE_SUBJECT_NAMESPACES.some((reserved) => reserved === namespace);
}

export const PERSONAL_CONNECTION_PRINCIPAL_MESSAGE =
  "personal Connection ownership requires an authenticated human; API keys, configured keys, " +
  "services, and agent attempts can create only workspace-owned Connections";

/** Personal-only connectors cannot degrade to workspace ownership, so they say so exactly. */
export function personalOnlyConnectionPrincipalMessage(label: string): string {
  return (
    `${label} connects only as a personal Connection, which requires an authenticated human; ` +
    "API keys, configured keys, services, and agent attempts cannot own one"
  );
}

/**
 * Rejects a non-human principal before a personal Connection is created.
 * `label` names a personal-only connector, whose message must not suggest a
 * workspace-owned alternative that its provider profile forbids.
 *
 * This shares that helper's core caller-integrity checks, then additionally
 * rejects every reserved machine-subject namespace as defence-in-depth. The
 * sibling guards a self-service authority surface where the caller claims to
 * *be* the owner (403 "not you"), while this one rejects an ownership *value*
 * that is unavailable to the caller (422).
 */
export function assertPersonalConnectionOwnerPrincipal(
  access: AccessGrantAuthorization,
  label?: string,
): void {
  if (isPersonalConnectionOwnerPrincipal(access)) {
    return;
  }
  throw new HTTPException(422, {
    message: label
      ? personalOnlyConnectionPrincipalMessage(label)
      : PERSONAL_CONNECTION_PRINCIPAL_MESSAGE,
  });
}

/** The same fence expressed for a flow that resolves ownership after admission. */
export function assertConnectionOwnershipAllowedForPrincipal(
  ownership: ConnectionOwnership,
  personalOwnershipAllowed: boolean,
): void {
  if (ownership === "personal" && !personalOwnershipAllowed) {
    throw new HTTPException(422, { message: PERSONAL_CONNECTION_PRINCIPAL_MESSAGE });
  }
}

/**
 * The claim a start path mints into its HMAC-signed OAuth state when it has
 * verified the live principal may own a personal Connection.
 *
 * An OAuth callback carries signed state, not a live principal, so it cannot
 * re-evaluate `principalKind`. Requiring this claim makes the callback enforce
 * exactly what the start path decided with the full signal, instead of guessing
 * from the subject's shape. A state minted before this claim existed simply
 * lacks it and fails closed for personal ownership - which is precisely the
 * in-flight rolling-deploy window these fences exist to close.
 */
export const PERSONAL_OWNER_VERIFIED_STATE_CLAIM = "personalOwnerVerified" as const;

/** True only for an explicit boolean `true` claim; absent or malformed fails closed. */
export function personalOwnerVerifiedInState(payload: Record<string, unknown>): boolean {
  return payload[PERSONAL_OWNER_VERIFIED_STATE_CLAIM] === true;
}

/**
 * The owner fields every owner-bound OAuth/install state signs. Its callback
 * re-checks this owner through `requireConnectOwnerAuthority`, and the claim is
 * also what finds a managed human's authority in their own Personal workspace
 * (no membership row). The claim is a required argument so a start path cannot
 * leave it out; `connect-owner-state-surface.test.ts` keeps every owner-bound
 * state on this helper.
 */
export function connectOwnerStateFields(
  owner: { accountId: string; workspaceId: string; subjectId: string },
  personalOwnerVerified: boolean,
): {
  accountId: string;
  workspaceId: string;
  subjectId: string;
  [PERSONAL_OWNER_VERIFIED_STATE_CLAIM]: boolean;
} {
  return {
    accountId: owner.accountId,
    workspaceId: owner.workspaceId,
    subjectId: owner.subjectId,
    [PERSONAL_OWNER_VERIFIED_STATE_CLAIM]: personalOwnerVerified,
  };
}

/**
 * Callback-side fence for every path that persists a personal owner. Requires
 * both the signed start-time verification and a non-machine subject.
 */
export function personalOwnerStateAccepted(state: {
  ownership: ConnectionOwnership;
  subjectId: string;
  personalOwnerVerified: boolean;
}): boolean {
  if (state.ownership !== "personal") {
    return true;
  }
  return state.personalOwnerVerified && isPersonalConnectionOwnerSubject(state.subjectId);
}
