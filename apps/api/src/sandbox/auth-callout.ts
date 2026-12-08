// apps/api/src/sandbox/auth-callout.ts — the NATS AUTH-CALLOUT responder (the
// bring-your-own-compute M-AUTH tenancy boundary; NATS Accounts per
// workspace + §17 the isolation smoke + §19 the NATS-Accounts-misconfig leak risk).
//
// THE BOUNDARY THIS CLOSES: an external agent connects to NATS presenting its
// `oge_` enrollment bearer as the connect auth-token. nats-server (configured with
// `auth_callout`) issues an authorization request on $SYS.REQ.USER.AUTH. THIS
// responder:
//   1. decodes the authorization request (the `user_nkey` the response must scope
//      to, the `server_id` for the response `aud`, and the presented `auth_token`);
//   2. VALIDATES the bearer with verifyEnrollmentBearer (HMAC, via
//      resolveEnrollmentSigningSecret) — an invalid/expired/forged bearer is denied;
//   3. confirms the enrollment is still ACTIVE in the DB at the exact credential
//      generation (a revoked or re-enrolled machine denies an old bearer);
//   4. atomically claims the daemon instance named in CONNECT;
//   5. signs a NATS user JWT granting pub/sub ONLY that exact process subtree +
//      a one-reply response permission (deny-all-else by an allow-list) and
//      returns it inside a signed authorization-response JWT.
//
// When nats-server runs the callout with an `xkey`, each request arrives sealed
// to the responder's curve key (the `Nats-Server-Xkey` header names the server's
// one-time key) and the response is sealed back to the server, so the bearers
// in authorization requests are readable only by this responder.
//
// That exact scope is both the tenancy boundary and routing fence: workspace A
// cannot reach B, and an old/duplicate process cannot subscribe to its successor's
// work. nats-server enforces the signed permission set; the boundary does not rely
// on naming alone.
//
// SECURITY (§18): the bearer value + the account signing seed are NEVER logged. A
// validation failure → a DENIAL response (the server refuses the connection); a
// responder error → the request is left UNANSWERED (fail-closed; the server denies
// on its callout timeout). The bearer's `exp` caps the minted credential's life so a
// revoked/expired enrollment cannot outlive its bearer.

import { createHash } from "node:crypto";
import { createLogThrottle, type LogThrottle } from "@opengeni/observability";
import {
  resolveEnrollmentSigningSecret,
  type NatsCalloutConfig,
  type Settings,
} from "@opengeni/config";
import { verifyEnrollmentBearer } from "@opengeni/contracts";
import {
  claimEnrollmentConnection,
  getEnrollment,
  recordEnrollmentExpiredCredentials,
  type Database,
} from "@opengeni/db";
import {
  agentResponseTtlMs,
  createResponderConnection,
  decodeAuthRequest,
  mintAuthResponse,
  mintUserJwt,
  nkeys,
  parseAgentConnectionName,
  workspaceAgentPermissions,
  type ResponderConnection,
} from "@opengeni/events";
import type { Observability } from "@opengeni/observability";
import { observabilityEventBusOptions } from "../observability";
import { AGENT_CONNECTION_LEASE_MS } from "./connection-authority";

/** The NATS subject nats-server publishes authorization requests on (ADR-26). */
export const AUTH_CALLOUT_SUBJECT = "$SYS.REQ.USER.AUTH";
/** Keep live NATS credentials short-lived while never outliving the bearer. */
export const NATS_USER_JWT_TTL_SECONDS = 5 * 60;
export interface AuthCalloutDeps {
  db: Database;
  settings: Settings;
  callout: NatsCalloutConfig;
  observability?: Observability;
  /** Bounds repeated denial warnings; defaults to one process-wide throttle. */
  denialWarningThrottle?: LogThrottle;
}

/** A stale or revoked machine re-dials on its reconnect backoff forever, so an
 * unthrottled denial warning repeats every few seconds per machine. Log each
 * distinct machine's first denial, then at most once per interval with the
 * count of denials it hid. The denial decision itself is never throttled. */
export const AUTH_CALLOUT_DENIAL_WARNING_INTERVAL_MS = 60_000;
const processDenialWarningThrottle = createLogThrottle({
  intervalMs: AUTH_CALLOUT_DENIAL_WARNING_INTERVAL_MS,
  maxKeys: 1_024,
});

/** Closed denial vocabulary. The public log projection drops identifiers, so
 * `reason` is what tells an operator which throttle key a count belongs to. */
type AuthCalloutDenialReason = "invalid_bearer" | "inactive_enrollment" | "duplicate_runner";

function warnDenial(
  deps: AuthCalloutDeps,
  key: string,
  reason: AuthCalloutDenialReason,
  message: string,
  attributes: Record<string, string | number> = {},
): void {
  const admission = (deps.denialWarningThrottle ?? processDenialWarningThrottle).admit(key);
  if (!admission) return;
  deps.observability?.warn?.(message, {
    ...attributes,
    reason,
    ...(admission.suppressedCount > 0 ? { suppressedCount: admission.suppressedCount } : {}),
  });
}

/** Closed reasons a Connected Machine agent's NATS connect is refused. */
type MachineConnectDenialReason =
  | "undecodable"
  | "missing_bearer"
  | "plane_disabled"
  | "invalid_bearer"
  | "inactive_enrollment"
  | "identity_mismatch"
  | "generation_mismatch"
  | "invalid_instance"
  | "duplicate_runner";

/** Count every machine connect decision; identifiers never become labels. */
function recordMachineConnect(
  deps: AuthCalloutDeps,
  outcome: "granted" | "denied",
  reason: MachineConnectDenialReason | "none",
): void {
  try {
    deps.observability?.incrementCounter({
      name: "opengeni_machine_connect_total",
      help: "Connected Machine agent NATS connect decisions (auth callout) by outcome and closed denial reason.",
      labels: { outcome, reason },
    });
  } catch {
    // Telemetry never changes the signed connect decision.
  }
}

/** A process-local dedupe key for a rejected bearer. The digest is never
 * logged, and the bearer value never leaves this function. */
function rejectedBearerKey(bearer: string): string {
  return `invalid-bearer:${createHash("sha256").update(bearer).digest("hex").slice(0, 32)}`;
}

/**
 * The pure validate→scoped-JWT decision, isolated from the NATS transport so it is
 * unit-testable. Given the raw authorization-request JWT bytes, returns the signed
 * authorization-response JWT bytes to reply with — a GRANT (embedding a scoped user
 * JWT) on success, a DENIAL (carrying `nats.error`, no user JWT) otherwise. NEVER
 * throws on a bad/invalid request: every failure becomes a signed denial (the
 * server then refuses the connection cleanly).
 */
export async function handleAuthorizationRequest(
  deps: AuthCalloutDeps,
  requestBytes: Uint8Array,
): Promise<Uint8Array> {
  const requestJwt = Buffer.from(requestBytes).toString("utf8");
  const decoded = decodeAuthRequest(requestJwt);
  if (!decoded) {
    // A malformed request we cannot even read the user_nkey/server_id from — there
    // is nothing to scope a response to. Leave it for the server's timeout by
    // throwing (the transport leaves it unanswered, fail-closed).
    deps.observability?.warn?.("auth-callout: undecodable authorization request", {});
    recordMachineConnect(deps, "denied", "undecodable");
    throw new Error("undecodable authorization request");
  }

  const deny = (code: MachineConnectDenialReason, reason: string): Uint8Array => {
    recordMachineConnect(deps, "denied", code);
    // A SIGNED denial: the server reads `nats.error` and refuses the connection.
    const response = mintAuthResponse({
      userPublicKey: decoded.userNkey,
      serverId: decoded.serverId,
      accountSeed: deps.callout.accountSeed,
      error: reason,
    });
    return Buffer.from(response, "utf8");
  };

  const bearer = decoded.authToken;
  if (!bearer) {
    return deny("missing_bearer", "missing enrollment bearer");
  }

  const secret = resolveEnrollmentSigningSecret(deps.settings);
  if (!secret) {
    // The credential plane is off for this deployment — deny rather than mint an
    // unscoped credential. (The responder should not even be running in this case,
    // but fail-closed regardless.)
    return deny("plane_disabled", "enrollment credential plane disabled");
  }

  const claims = await verifyEnrollmentBearer(secret, bearer);
  if (!claims) {
    // Only a signature-verified expired bearer may identify a machine for the
    // dashboard. Never trust identifiers from an invalid token's payload.
    const expired = await verifyEnrollmentBearer(secret, bearer, 0);
    if (
      expired &&
      expired.exp <= Math.floor(Date.now() / 1000) &&
      expired.agentId === expired.enrollmentId
    ) {
      const enrollment = await getEnrollment(deps.db, expired.workspaceId, expired.enrollmentId);
      if (
        enrollment?.status === "active" &&
        enrollment.credentialGeneration === expired.credentialGeneration
      ) {
        await recordEnrollmentExpiredCredentials(deps.db, {
          accountId: enrollment.accountId,
          workspaceId: expired.workspaceId,
          enrollmentId: expired.enrollmentId,
          credentialGeneration: expired.credentialGeneration,
        });
      }
    }
    // Invalid signature / malformed / expired bearer. NEVER log the bearer value.
    warnDenial(
      deps,
      rejectedBearerKey(bearer),
      "invalid_bearer",
      "auth-callout: rejected an invalid enrollment bearer",
    );
    return deny("invalid_bearer", "invalid or expired enrollment bearer");
  }

  // Confirm the enrollment is still ACTIVE — a revoked machine is denied even with a
  // still-unexpired bearer (the revoke path flips status; this re-checks at connect).
  const enrollment = await getEnrollment(deps.db, claims.workspaceId, claims.enrollmentId);
  if (!enrollment || enrollment.status !== "active") {
    warnDenial(
      deps,
      `inactive:${claims.workspaceId}:${claims.agentId}`,
      "inactive_enrollment",
      "auth-callout: denied a revoked or unknown enrollment",
      { workspaceId: claims.workspaceId, agentId: claims.agentId },
    );
    return deny("inactive_enrollment", "enrollment is not active");
  }

  // Belt-and-braces: the bearer's agentId/enrollmentId must match the row we found.
  // (verifyEnrollmentBearer already binds them; this guards a future schema where
  // agentId != enrollmentId.)
  if (
    enrollment.workspaceId !== claims.workspaceId ||
    enrollment.id !== claims.enrollmentId ||
    enrollment.id !== claims.agentId ||
    claims.agentId !== claims.enrollmentId ||
    claims.subjectPrefix !== `agent.${claims.workspaceId}.${claims.agentId}`
  ) {
    return deny("identity_mismatch", "enrollment identity mismatch");
  }
  if (enrollment.credentialGeneration !== claims.credentialGeneration) {
    return deny("generation_mismatch", "enrollment credential generation mismatch");
  }

  const connectionInstanceId = parseAgentConnectionName(decoded.name);
  if (!connectionInstanceId) {
    return deny("invalid_instance", "missing or invalid agent connection instance");
  }
  const claim = await claimEnrollmentConnection(deps.db, {
    workspaceId: claims.workspaceId,
    enrollmentId: claims.enrollmentId,
    credentialGeneration: claims.credentialGeneration,
    connectionInstanceId,
    leaseMs: AGENT_CONNECTION_LEASE_MS,
  });
  // The takeover point. A second live process is refused (and counted) while
  // the holder's lease lasts, so two processes of one enrollment running at
  // once is a rare edge: a partitioned holder whose lease lapsed. Its requesters
  // were answered and its commands settled lost when the new process claimed,
  // but it keeps running what it ran. If it holds the connection again later,
  // its operation inventory on that connection is answered with the operations
  // Opengeni no longer recognises, and it stops them (operation-inventory.ts).
  if (!claim.claimed) {
    warnDenial(
      deps,
      `duplicate:${claims.workspaceId}:${claims.agentId}`,
      "duplicate_runner",
      "auth-callout: denied a duplicate live runner",
      { workspaceId: claims.workspaceId, agentId: claims.agentId },
    );
    return deny("duplicate_runner", "another runner instance currently owns this enrollment");
  }

  // GRANT: the operational subject includes the exact claimed process instance.
  // A previous socket may remain open until its short JWT expires, but no control
  // request is routed to its old subject after a successor claims authority.
  const permissions = workspaceAgentPermissions(
    claims.workspaceId,
    claims.agentId,
    connectionInstanceId,
    agentResponseTtlMs(deps.settings.sandboxSelfhostedControlTimeoutMs),
  );
  // Only the broker's own per-client information, not account/system monitoring.
  // Its answer inbox lives below the agent's existing exact process scope.
  permissions.pub.allow = [...(permissions.pub.allow ?? []), "$SYS.REQ.USER.INFO"];
  const nowSeconds = Math.floor(Date.now() / 1000);
  const userJwt = mintUserJwt({
    userPublicKey: decoded.userNkey,
    accountSeed: deps.callout.accountSeed,
    name: claims.agentId,
    permissions,
    // Server-config-mode placement: the embedded user JWT's `aud` is the account
    // the user binds to (the configured `auth_callout.account`). All agents +
    // the component logins share this account so subjects route; the
    // per-workspace isolation is carried by the subject permissions above.
    audienceAccount: deps.callout.accountName,
    // Tie the credential's life to the bearer's remaining life: a revoked/expired
    // enrollment cannot outlive its bearer at the NATS layer either.
    expiresAtSeconds: Math.min(claims.exp, nowSeconds + NATS_USER_JWT_TTL_SECONDS),
  });
  const response = mintAuthResponse({
    userPublicKey: decoded.userNkey,
    serverId: decoded.serverId,
    accountSeed: deps.callout.accountSeed,
    userJwt,
  });
  recordMachineConnect(deps, "granted", "none");
  deps.observability?.info?.("auth-callout: granted a workspace-scoped NATS credential", {
    workspaceId: claims.workspaceId,
    agentId: claims.agentId,
    connectionGeneration: claim.connectionGeneration,
  });
  return Buffer.from(response, "utf8");
}

/** The header nats-server sets on a sealed authorization request. */
export const AUTH_CALLOUT_SERVER_XKEY_HEADER = "Nats-Server-Xkey";

/**
 * Answer one authorization request as it arrived on the wire: open a sealed
 * request with the responder's curve seed, answer it, and seal the response to
 * the server's key. A sealed request without a configured seed, or one that
 * does not open, is left unanswered (the server denies on its timeout).
 */
export async function handleAuthorizationMessage(
  deps: AuthCalloutDeps,
  requestBytes: Uint8Array,
  headers?: { get(name: string): string },
): Promise<Uint8Array> {
  const serverXkey = headers?.get(AUTH_CALLOUT_SERVER_XKEY_HEADER) ?? "";
  if (!serverXkey) {
    return handleAuthorizationRequest(deps, requestBytes);
  }
  const curve = calloutCurve(deps.callout.xkeySeed);
  if (!curve) {
    deps.observability?.warn?.(
      "auth-callout: the server sealed an authorization request but no callout xkey seed is configured",
      {},
    );
    throw new Error("sealed authorization request without a configured xkey seed");
  }
  const opened = curve.open(requestBytes, serverXkey);
  if (!opened) {
    deps.observability?.warn?.("auth-callout: a sealed authorization request did not open", {});
    throw new Error("sealed authorization request did not open");
  }
  return curve.seal(await handleAuthorizationRequest(deps, opened), serverXkey);
}

let cachedCurve: { seed: string; pair: ReturnType<typeof nkeys.fromCurveSeed> } | undefined;

function calloutCurve(seed: string | undefined) {
  if (!seed) return null;
  if (cachedCurve?.seed !== seed) {
    cachedCurve = { seed, pair: nkeys.fromCurveSeed(new TextEncoder().encode(seed)) };
  }
  return cachedCurve.pair;
}

/**
 * Start the auth-callout responder: open a SEPARATE NATS connection authenticated
 * as the callout `auth_users` user, subscribe $SYS.REQ.USER.AUTH, and answer every
 * authorization request via {@link handleAuthorizationRequest}. Returns a handle
 * whose `close()` drains the connection. Gated by the caller (sandboxSelfhostedEnabled
 * + a resolvable callout config); a deployment without the callout plane never starts
 * it.
 */
export async function startAuthCalloutResponder(
  deps: AuthCalloutDeps,
  natsUrl: string,
): Promise<ResponderConnection> {
  // An unreadable seed fails here, at start, rather than on the first request.
  calloutCurve(deps.callout.xkeySeed);
  const connection = await createResponderConnection(
    natsUrl,
    { kind: "user-password", user: deps.callout.user, pass: deps.callout.password },
    AUTH_CALLOUT_SUBJECT,
    (bytes, _subject, headers) => handleAuthorizationMessage(deps, bytes, headers),
    {
      name: "opengeni-auth-callout",
      ...(deps.observability ? observabilityEventBusOptions(deps.observability) : {}),
    },
  );
  deps.observability?.info?.("Opengeni NATS auth-callout responder started", {
    subject: AUTH_CALLOUT_SUBJECT,
  });
  return connection;
}
