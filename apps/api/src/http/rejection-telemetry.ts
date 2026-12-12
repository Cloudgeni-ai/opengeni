import { createHash } from "node:crypto";
import {
  ErrorCode,
  Permission,
  signedDelegatedAccessTokenClaims,
  signedDelegatedAccessTokenClaimsWithKey,
  type DelegatedAccessTokenPayload,
  type VerificationSecrets,
} from "@opengeni/contracts";
import {
  messageFingerprint,
  normalizeFingerprintMessage,
  turnExecutionTelemetryKey,
} from "@opengeni/observability";
import { SITE_GATEWAY_REFUSAL_REASONS } from "../site-publishing/gateway-signature";

/**
 * Bounded, content-free classification of a rejected (4xx/5xx) API response,
 * so a refused request can be diagnosed from logs and counted per route without
 * copying the response message, identifiers, or user content into telemetry.
 *
 * - `code` is the public `ErrorEnvelope.code` (a closed enum).
 * - `reason` is `permission:<name>` when the refusal names a missing permission
 *   from the closed permission catalog (as `details.permission`, or in a
 *   legacy "missing permission: <name>" message), else the envelope's typed
 *   `details.code` when it is a short identifier, else `control:<code>` for a
 *   Connected Machine control failure, else (for a route's own top-level
 *   `{ code, message, details }` body, such as session create) its
 *   UPPER_SNAKE route code. A response body that names none of these is
 *   classified out of band, without changing what the client receives: the
 *   reason a route declared for the request ({@link declareRejectionReason}),
 *   else the typed reason of the error it threw or that error's `cause` (a
 *   `ClassifiedRefusal`'s `rejectionReason`, a missing permission, a typed
 *   `details.code`, or a domain error's own `code`), else a message that is
 *   itself a code-authored snake_case identifier, else what the status alone
 *   says (405, 413, 415, 429), else `unclassified`.
 * - `fingerprint` is a one-way hash of the message with identifiers and
 *   numbers normalized away. It groups identical refusals in logs; resolve it
 *   back to source text with `bun run scripts/resolve-rejection-fingerprint.ts`.
 *   It never becomes a metric label.
 * - `detail` is the closed sub-reason of a refusal whose reason has one (a
 *   site-runtime gateway signature refusal: `missing_headers`, `skew`, ...).
 *   Logged only, never a metric label.
 */
export type HttpRejectionFacts = {
  code: string;
  reason: string;
  fingerprint?: string;
  detail?: string;
};

const ERROR_CODES: ReadonlySet<string> = new Set(ErrorCode.options);
const PERMISSIONS: ReadonlySet<string> = new Set(Permission.options);
const DETAIL_CODE = /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/;
const MISSING_PERMISSION = /^missing (?:literal )?permission: ([a-z][a-z0-9-]*:[a-z][a-z0-9-]*)/;
const CONTROL_CODE = /^[a-z][a-z0-9_]{0,31}$/;
/** A route's own authored top-level code, such as `SESSION_CREATE_REJECTED`. */
const ROUTE_CODE = /^[A-Z][A-Z0-9_]{2,63}$/;
/** A refusal message that is itself a code-authored identifier, such as
 * `site_tool_not_authorized`: snake_case with at least one underscore, so a
 * one-word sentence ("forbidden") never becomes a reason. */
const IDENTIFIER_MESSAGE = /^[a-z][a-z0-9]*(?:_[a-z0-9]+){1,7}$/;
/** A reason a route declares or a typed refusal carries; the metric's grammar. */
const DECLARED_REASON =
  /^(?:permission:[a-z][a-z0-9-]*:[a-z][a-z0-9-]*|[A-Za-z][A-Za-z0-9_.-]{0,63})$/;
/** Statuses whose meaning alone names the refusal, for a body that says nothing more. */
const STATUS_REASONS: ReadonlyMap<number, string> = new Map([
  [405, "method_not_allowed"],
  [413, "payload_too_large"],
  [415, "unsupported_media_type"],
  [429, "rate_limited"],
]);
/** How far a thrown error's `cause` chain is followed for a typed reason. */
const MAX_CAUSE_DEPTH = 4;
/** A code-authored domain error class name, such as `BrowserSessionStateError`. */
const DOMAIN_ERROR_NAME = /^[A-Z][A-Za-z0-9]{2,60}(?:Error|Refusal)$/;
/** Error names that say nothing about which rule refused. */
const GENERIC_ERROR_NAMES: ReadonlySet<string> = new Set([
  "AggregateError",
  "ApiHttpError",
  "DOMException",
  "EvalError",
  "RangeError",
  "ReferenceError",
  "SyntaxError",
  "TypeError",
  "URIError",
]);
const MAX_ENVELOPE_BYTES = 32 * 1024;
/** Reasons whose `details.reason` is a closed, content-free sub-reason. */
const CLOSED_DETAIL_REASONS: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  ["site_gateway_signature_invalid", new Set<string>(SITE_GATEWAY_REFUSAL_REASONS)],
]);
/**
 * Envelope codes that already name the refusal precisely. A browser tab that
 * crashed or stopped answering, or an action that outlived its deadline, is
 * refused with that code and no `details.code`; without this its reason would
 * read "unclassified" and alerts could not tell the cause apart.
 */
const SELF_DESCRIBING_CODES: ReadonlySet<string> = new Set([
  "tab_crashed",
  "tab_not_responding",
  "action_timeout",
]);

export const UNCLASSIFIED_REJECTION_REASON = "unclassified";

/**
 * Reasons routes declared for requests they refused with a body of their own
 * (`c.json({ code, message }, 409)`), keyed by the raw request. Nothing a
 * client sees changes; only refusal telemetry reads it.
 */
const declaredRejectionReasons = new WeakMap<Request, string>();

/**
 * Name why a route refused this request, for a refusal it answers with its
 * own body rather than a typed error. Ignored unless it is a bounded
 * identifier, so free text can never become a metric label.
 */
export function declareRejectionReason(request: Request, reason: string): void {
  if (DECLARED_REASON.test(reason)) declaredRejectionReasons.set(request, reason);
}

export function declaredRejectionReason(request: Request): string | null {
  return declaredRejectionReasons.get(request) ?? null;
}

/**
 * Which target a refused request named, without logging an identifier, so a
 * bulk script (many targets) can be told from a retry loop (one target):
 *
 * - `rejectionTargetKey`: a domain-separated one-way hash of the request path,
 *   such as `/v1/workspaces/<id>/sessions/<id>/archive`.
 * - `rejectionWorkspaceKey`: the same kind of hash of the workspace id in a
 *   `/v1/workspaces/<id>/...` path, so refusals in one workspace group.
 *
 * Resolve a known id or path to its key with
 * `bun run scripts/rejection-target-key.ts`. Log only, never a metric label.
 */
export type RejectedTargetAttributes = {
  rejectionTargetKey: string;
  rejectionWorkspaceKey?: string;
};

const WORKSPACE_PATH = /^\/v1\/workspaces\/([^/]{1,128})(?:\/|$)/;

export function rejectedTargetLogAttributes(pathname: string): RejectedTargetAttributes {
  const workspaceId = WORKSPACE_PATH.exec(pathname)?.[1];
  return {
    rejectionTargetKey: rejectedTargetTelemetryKey(pathname),
    ...(workspaceId ? { rejectionWorkspaceKey: rejectedWorkspaceTelemetryKey(workspaceId) } : {}),
  };
}

export function rejectedTargetTelemetryKey(pathname: string): string {
  return `tgt_${createHash("sha256")
    .update("opengeni:rejected-target-telemetry:v1\0")
    .update(pathname)
    .digest("hex")
    .slice(0, 32)}`;
}

export function rejectedWorkspaceTelemetryKey(workspaceId: string): string {
  return `wsk_${createHash("sha256")
    .update("opengeni:rejected-workspace-telemetry:v1\0")
    .update(decodePathSegment(workspaceId).toLowerCase())
    .digest("hex")
    .slice(0, 32)}`;
}

function decodePathSegment(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/**
 * Who sent a refused request, without publishing an identifier or a credential,
 * so a client that keeps calling with a dead credential can be found:
 *
 * - `callerCorrelationId`: for a signed agent-attempt bearer (also an expired
 *   one), the same hashed attempt key the worker logs as `correlationId`
 *   (`turnExecutionTelemetryKey`), naming the turn attempt whose process is
 *   still calling.
 * - `callerCredentialKey`: for any other bearer, a domain-separated one-way
 *   hash that groups requests sent with the same credential.
 * - `callerAgent`: the first User-Agent product token, such as
 *   `opengeni-agent/1.2.3`.
 *
 * Log only, never a metric label.
 */
export type RejectedCallerAttributes = {
  callerCorrelationId?: string;
  callerCredentialKey?: string;
  callerAgent?: string;
};

export type DelegatedRequestAttributes = {
  /** Failed interactions only: verified session and worker attempt lookup keys. */
  callerSessionKey?: string;
  callerCorrelationId?: string;
  /** The token's signed principal kind. */
  delegatedPrincipalKind?: DelegatedAccessTokenPayload["principalKind"];
  /** Who minted the token, from its subject's prefix (a closed set; never the id). */
  delegatedMintedBy?: DelegatedTokenMinter;
  /** `service_initiator` (`ogd2_`), `developer_setup` (`ogd3_`) or `standard` (`ogd_`). */
  delegatedEnvelope?: "standard" | "service_initiator" | "developer_setup";
  /** Which delegation secret verified the signature; `none` when none did. */
  delegatedKey: "current" | "previous" | "none";
};

const DELEGATED_TOKEN_MINTERS = ["worker", "sandbox", "site", "service", "user"] as const;
export type DelegatedTokenMinter = (typeof DELEGATED_TOKEN_MINTERS)[number] | "other";

/**
 * Log facts for a request carrying a delegated bearer (`ogd_`, `ogd2_`,
 * `ogd3_`), accepted or not: its principal kind, who minted it and which
 * delegation secret verified it. During a rotation, `delegatedKey: previous`
 * shows who still sends tokens signed with the retired secret, and when the
 * retired secret can be dropped. Content-free: no subject, workspace or token
 * value. Undefined for any other request.
 */
export async function delegatedRequestLogAttributes(
  headers: Headers,
  delegationSecrets: VerificationSecrets | undefined,
  options?: { interactionFailed: boolean },
): Promise<DelegatedRequestAttributes | undefined> {
  const bearer = BEARER.exec(headers.get("authorization")?.trim() ?? "")?.[1];
  if (!bearer?.startsWith("ogd")) return undefined;
  const verified =
    delegationSecrets && delegationSecrets.length > 0
      ? await signedDelegatedAccessTokenClaimsWithKey(delegationSecrets, bearer).catch(() => null)
      : null;
  if (!verified) return { delegatedKey: "none" };
  const { payload } = verified;
  const attributes: DelegatedRequestAttributes = {
    delegatedPrincipalKind: payload.principalKind,
    delegatedMintedBy: delegatedTokenMinter(payload.subjectId),
    delegatedEnvelope: bearer.startsWith("ogd3_")
      ? "developer_setup"
      : bearer.startsWith("ogd2_")
        ? "service_initiator"
        : "standard",
    delegatedKey: verified.key,
  };
  if (
    options?.interactionFailed &&
    payload.principalKind === "agent_attempt" &&
    payload.sessionId
  ) {
    attributes.callerSessionKey = rejectedTargetTelemetryKey(
      `/v1/workspaces/${payload.workspaceId}/sessions/${payload.sessionId}`,
    );
    if (payload.attemptId)
      attributes.callerCorrelationId = turnExecutionTelemetryKey(
        payload.workspaceId,
        payload.sessionId,
        payload.attemptId,
      );
  }
  return attributes;
}

/** Opengeni's own minters name their subject `<minter>:...`; anything else is `other`. */
export function delegatedTokenMinter(subjectId: string): DelegatedTokenMinter {
  const prefix = subjectId.split(":", 1)[0];
  return (DELEGATED_TOKEN_MINTERS as readonly string[]).includes(prefix ?? "")
    ? (prefix as DelegatedTokenMinter)
    : "other";
}

const BEARER = /^Bearer ([^\s]{1,16384})$/;
const USER_AGENT_PRODUCT =
  /^([A-Za-z][A-Za-z0-9._-]{0,47})(?:\/([0-9A-Za-z][0-9A-Za-z.+_-]{0,31}))?(?=[\s;(]|$)/;

export async function rejectedCallerLogAttributes(
  headers: Headers,
  delegationSecrets: VerificationSecrets | undefined,
): Promise<RejectedCallerAttributes> {
  const attributes: RejectedCallerAttributes = {};
  const product = USER_AGENT_PRODUCT.exec(headers.get("user-agent")?.trim() ?? "");
  if (product) attributes.callerAgent = product[2] ? `${product[1]}/${product[2]}` : product[1]!;
  const bearer = BEARER.exec(headers.get("authorization")?.trim() ?? "")?.[1];
  if (!bearer) return attributes;
  const claims =
    delegationSecrets && delegationSecrets.length > 0
      ? await signedDelegatedAccessTokenClaims(delegationSecrets, bearer).catch(() => null)
      : null;
  if (claims?.principalKind === "agent_attempt" && claims.sessionId && claims.attemptId) {
    attributes.callerCorrelationId = turnExecutionTelemetryKey(
      claims.workspaceId,
      claims.sessionId,
      claims.attemptId,
    );
  } else {
    attributes.callerCredentialKey = rejectedCredentialTelemetryKey(bearer);
  }
  return attributes;
}

/** Groups requests sent with one credential; the domain separator keeps it
 * from matching any stored credential digest. */
export function rejectedCredentialTelemetryKey(credential: string): string {
  return `cred_${createHash("sha256")
    .update("opengeni:rejected-credential-telemetry:v1\0")
    .update(credential)
    .digest("hex")
    .slice(0, 32)}`;
}

export function rejectionFingerprint(message: string): string {
  return messageFingerprint(message);
}

/** Identifiers, quoted values, and numbers never distinguish two fingerprints. */
export function normalizeRejectionMessage(message: string): string {
  return normalizeFingerprintMessage(message);
}

export function rejectionReasonFromMessage(message: string | undefined): string | null {
  if (!message) return null;
  return permissionReason(MISSING_PERMISSION.exec(message)?.[1]);
}

/** `permission:<name>` for a permission from the closed catalog, else null. */
function permissionReason(permission: unknown): string | null {
  return typeof permission === "string" && PERMISSIONS.has(permission)
    ? `permission:${permission}`
    : null;
}

/** The closed sub-reason for `reason`, from `details.reason`; never free text. */
function closedDetail(reason: string, details: Record<string, unknown> | undefined) {
  const value = details?.reason;
  return typeof value === "string" && CLOSED_DETAIL_REASONS.get(reason)?.has(value)
    ? { detail: value }
    : {};
}

/**
 * The typed reason a thrown refusal carries, on itself or along its `cause`
 * chain: a `ClassifiedRefusal`'s `rejectionReason`, a missing permission, a
 * typed `details.code`, or a domain error's own `code`. A route that rethrows
 * a domain refusal as `new HTTPException(403, { message, cause })` is named
 * by that domain error. Public envelope codes (`forbidden`, ...) and
 * non-identifier codes (a database SQLSTATE) never count. With `byName`, a
 * domain error with no code is named by its class (`BrowserSessionStateError`
 * reads `browser_session_state`), after any typed code in the chain.
 */
export function rejectionReasonFromThrown(
  error: unknown,
  options: { byName?: boolean } = {},
): string | null {
  let current: unknown = error;
  let named: string | null = null;
  for (let depth = 0; depth < MAX_CAUSE_DEPTH; depth += 1) {
    if (!current || typeof current !== "object") break;
    const record = current as Record<string, unknown>;
    const details =
      record.details && typeof record.details === "object"
        ? (record.details as Record<string, unknown>)
        : undefined;
    const reason =
      (typeof record.rejectionReason === "string" && DECLARED_REASON.test(record.rejectionReason)
        ? record.rejectionReason
        : null) ??
      permissionReason(record.permission) ??
      (typeof details?.code === "string" && DETAIL_CODE.test(details.code) ? details.code : null) ??
      domainCode(record.code);
    if (reason) return reason;
    if (options.byName && named === null) named = domainErrorNameReason(record.name);
    current = record.cause;
  }
  return named;
}

function domainErrorNameReason(name: unknown): string | null {
  if (typeof name !== "string" || !DOMAIN_ERROR_NAME.test(name)) return null;
  if (GENERIC_ERROR_NAMES.has(name)) return null;
  const stem = name.replace(/(?:Error|Refusal)$/, "");
  return stem
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1_$2")
    .toLowerCase();
}

/** A domain error's own `code`; the public envelope codes an `ApiHttpError` also has never count. */
function domainCode(value: unknown): string | null {
  return typeof value === "string" && DETAIL_CODE.test(value) && !ERROR_CODES.has(value)
    ? value
    : null;
}

/** A refusal (4xx), where a domain error's class may name the rule; a 5xx is
 * a failure, whose class names stay in the failure logs. */
function refusalStatus(status: number | undefined): boolean {
  return status !== undefined && status >= 400 && status < 500;
}

/**
 * What is left when neither the body nor the thrown error names a reason. A
 * snake_case message counts only when our own code threw it, so a
 * passed-through upstream body can never add reason values.
 */
function lastResortReason(
  message: string | undefined,
  status: number | undefined,
  messageIsOurs: boolean,
): string {
  if (messageIsOurs && message && IDENTIFIER_MESSAGE.test(message)) return message;
  return (
    (status !== undefined ? STATUS_REASONS.get(status) : undefined) ?? UNCLASSIFIED_REJECTION_REASON
  );
}

/**
 * Classify a parsed `ErrorEnvelope`-shaped body. Unknown shapes still get a code.
 * A route that answers with its own top-level `{ code, message, details }`
 * (session create) is read the same way, so its refusals are not all
 * "unclassified": the reason is its typed `details.code`, else its own route
 * code, and the message is fingerprinted. Only a body whose top-level code is
 * one of our authored UPPER_SNAKE route codes counts, so a passed-through
 * upstream body can never add reason values.
 *
 * `request` supplies what the body does not say: the status, a reason the
 * route declared, and the error the route threw (`c.error`). They are read
 * only when the body itself is unclassified, so a reason the body already
 * names never changes.
 */
export function httpRejectionFactsFromEnvelope(
  envelope: unknown,
  fallbackCode: string,
  request: { status?: number; declared?: string | null; thrown?: unknown } = {},
): HttpRejectionFacts {
  const body = envelope && typeof envelope === "object" ? envelope : undefined;
  const routeShaped =
    body !== undefined &&
    !("error" in body) &&
    typeof (body as { code?: unknown }).code === "string" &&
    ROUTE_CODE.test((body as { code: string }).code);
  const error = routeShaped ? body : (body as { error?: unknown } | undefined)?.error;
  const record = error && typeof error === "object" ? (error as Record<string, unknown>) : {};
  const code =
    typeof record.code === "string" && ERROR_CODES.has(record.code) ? record.code : fallbackCode;
  const message = typeof record.message === "string" ? record.message : undefined;
  const details =
    record.details && typeof record.details === "object"
      ? (record.details as Record<string, unknown>)
      : undefined;
  const detailCode =
    typeof details?.code === "string" && DETAIL_CODE.test(details.code) ? details.code : null;
  const controlCode =
    typeof details?.controlFailureCode === "string" && CONTROL_CODE.test(details.controlFailureCode)
      ? `control:${details.controlFailureCode}`
      : null;
  const routeCode =
    routeShaped && typeof record.code === "string" && !ERROR_CODES.has(record.code)
      ? record.code
      : null;
  const selfDescribing = SELF_DESCRIBING_CODES.has(code) ? code : null;
  const reason =
    permissionReason(details?.permission) ??
    rejectionReasonFromMessage(message) ??
    detailCode ??
    controlCode ??
    routeCode ??
    selfDescribing ??
    request.declared ??
    rejectionReasonFromThrown(request.thrown, { byName: refusalStatus(request.status) }) ??
    lastResortReason(message, request.status, request.thrown instanceof Error);
  return {
    code,
    reason,
    ...(message ? { fingerprint: rejectionFingerprint(message) } : {}),
    ...closedDetail(reason, details),
  };
}

/** Classify a thrown error that escaped the central error handler. */
export function httpRejectionFactsFromError(
  error: unknown,
  fallbackCode: string,
  status?: number,
): HttpRejectionFacts {
  const message = error instanceof Error ? error.message : undefined;
  // No `detail` here: this path logs through the failure logger, which does
  // not carry rejection attributes; refusals reach the envelope path first.
  // A typed refusal (an API error, a missing sign-in) carries the same
  // `details.code` its envelope would; a rethrown domain refusal is named by
  // its `cause`.
  return {
    code: fallbackCode,
    reason:
      permissionReason(
        error && typeof error === "object"
          ? (error as { permission?: unknown }).permission
          : undefined,
      ) ??
      rejectionReasonFromMessage(message) ??
      rejectionReasonFromThrown(error, { byName: refusalStatus(status) }) ??
      lastResortReason(message, status, error instanceof Error),
    ...(message ? { fingerprint: rejectionFingerprint(message) } : {}),
  };
}

/**
 * Read a small JSON error body without consuming the response that is sent to
 * the client. Streams, non-JSON bodies, and large bodies are never read.
 */
export async function readRejectionEnvelope(response: Response): Promise<unknown> {
  if (!response.body) return undefined;
  if (!/^application\/json(?:;|$)/i.test(response.headers.get("content-type") ?? "")) {
    return undefined;
  }
  const length = Number(response.headers.get("content-length") ?? "0");
  if (Number.isFinite(length) && length > MAX_ENVELOPE_BYTES) return undefined;
  try {
    const text = await response.clone().text();
    if (text.length > MAX_ENVELOPE_BYTES) return undefined;
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}
