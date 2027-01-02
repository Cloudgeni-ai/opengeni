import { z } from "zod";
import * as primitives from "../primitives";
import { defineSchema } from "../define-schema";
import { Permission } from "../permissions";
import { NestedAgentDepthValue } from "../session-topology-primitives";
import { FirstPartyMcpToolName } from "../tools/first-party-tools";
import {
  DelegatedAccessPrincipalKind,
  ServiceTurnInitiator,
  ServiceTurnInitiatorContext,
} from "./principals";
import {
  base64UrlDecode,
  base64UrlEncode,
  constantTimeEqual,
  hmacSha256Base64Url,
} from "./signed-payload-encoding";

export const DelegatedAccessTokenPayload = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      accountId: primitives.uuid,
      workspaceId: primitives.uuid,
      subjectId: primitives.nonEmptyString,
      subjectLabel: z.string().optional(),
      permissions: z.array(Permission).min(1),
      // Required and covered by the token HMAC. Authorization must positively
      // select a principal kind instead of inferring "human" from absent machine
      // markers.
      principalKind: DelegatedAccessPrincipalKind,
      /** Trusted frozen setup-key ceiling, covered by the token HMAC. */
      credentialRestriction: z.literal("developer_setup").optional(),
      // Trusted embedding hosts can sign a causal service principal separately
      // from the grant subject that authorizes the request. The claim is consumed
      // only when a command creates a new session/turn.
      serviceInitiator: ServiceTurnInitiator.optional(),
      serviceInitiatorContext: ServiceTurnInitiatorContext.optional(),
      // Worker-asserted session scope for first-party MCP calls (HMAC-signed, not
      // agent-controlled); enables session-scoped tools such as goal management.
      sessionId: primitives.optionalUuid,
      // Model-visible first-party tool selection for a worker-bound session.
      // This is visibility only; permissions remain the authorization boundary.
      firstPartyMcpTools: z.array(FirstPartyMcpToolName).optional(),
      // Trusted root-relative depth facts frozen when the worker prepares this
      // attempt. They shape only the model-visible tool catalog; the database
      // remains authoritative for admission and concurrent policy changes.
      nestedAgentDepth: NestedAgentDepthValue.optional(),
      effectiveMaxNestedAgentDepth: NestedAgentDepthValue.optional(),
      // The turn making the call (the caller's identity), HMAC-signed by the worker
      // at turn setup. Lets a tool classify WHO is calling from the token itself,
      // instead of racily re-reading the session's live active_turn_id — e.g. the
      // sacred-pause guard must know if the CALLER is a machine child-notification
      // turn, and the active pointer can flip to another turn mid-check.
      turnId: primitives.optionalUuid,
      // Exact execution owner. Agent control commands are accepted only while this
      // attempt still owns the signed turn.
      attemptId: primitives.optionalUuid,
      executionGeneration: z.number().int().positive().optional(),
      // The machine whose process holds this token, when it is not the
      // session's active sandbox: a `run_on` exec on another enrolled machine.
      // Tools that take a path in "this" workspace resolve it there. Older
      // verifiers ignore it and fall back to the active sandbox.
      executionSandboxId: primitives.optionalUuid,
      exp: primitives.positiveInteger,
    })
    .superRefine((payload, ctx) => {
      const exactAttemptClaims = [
        payload.sessionId,
        payload.turnId,
        payload.attemptId,
        payload.executionGeneration,
      ];
      const exactAttemptClaimCount = exactAttemptClaims.filter(
        (value) => value !== undefined,
      ).length;
      const depthClaimCount = [
        payload.nestedAgentDepth,
        payload.effectiveMaxNestedAgentDepth,
      ].filter((value) => value !== undefined).length;
      if (depthClaimCount !== 0 && depthClaimCount !== 2) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["nestedAgentDepth"],
          message: "nested-agent depth claims must be supplied together",
        });
      }
      if (depthClaimCount > 0 && payload.principalKind !== "agent_attempt") {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["principalKind"],
          message: "nested-agent depth claims require an agent_attempt principal",
        });
      }
      if (payload.executionSandboxId !== undefined && payload.principalKind !== "agent_attempt") {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["executionSandboxId"],
          message: "executionSandboxId requires an agent_attempt principal",
        });
      }
      if (
        payload.principalKind === "human_session" &&
        (exactAttemptClaimCount !== 0 || payload.serviceInitiator !== undefined)
      ) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["principalKind"],
          message: "human_session principal cannot carry machine authority claims",
        });
      }
      if (
        payload.principalKind === "agent_attempt" &&
        (exactAttemptClaimCount !== exactAttemptClaims.length ||
          payload.serviceInitiator !== undefined)
      ) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["principalKind"],
          message: "agent_attempt principal requires one exact signed attempt authority",
        });
      }
      if (
        payload.principalKind === "service" &&
        (payload.turnId !== undefined ||
          payload.attemptId !== undefined ||
          payload.executionGeneration !== undefined)
      ) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["principalKind"],
          message: "service principal cannot carry exact agent-attempt authority",
        });
      }
      if (payload.serviceInitiator && payload.principalKind !== "service") {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["principalKind"],
          message: "serviceInitiator requires a service principal",
        });
      }
      if (payload.serviceInitiatorContext && !payload.serviceInitiator) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["serviceInitiatorContext"],
          message: "serviceInitiatorContext requires serviceInitiator",
        });
      }
      if (
        payload.serviceInitiator &&
        (payload.turnId !== undefined ||
          payload.attemptId !== undefined ||
          payload.executionGeneration !== undefined)
      ) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["serviceInitiator"],
          message: "serviceInitiator cannot replace an exact agent-attempt initiator",
        });
      }
    }),
);

export type DelegatedAccessTokenPayload = z.infer<typeof DelegatedAccessTokenPayload>;

const delegatedAccessTokenPrefix = "ogd_";

const delegatedServiceAccessTokenPrefix = "ogd2_";

const delegatedRestrictedAccessTokenPrefix = "ogd3_";

/**
 * The longest a delegated access token (`ogd_`, `ogd2_`, `ogd3_`) may stay
 * valid: 24 hours (ADA CASA / OWASP ASVS 2.2.3). Tokens carry no issue time,
 * so the verifier refuses any token whose expiry is further than this from
 * now. Every Opengeni minter issues tokens of an hour or less.
 */
export const DELEGATED_ACCESS_TOKEN_MAX_LIFETIME_SECONDS = 24 * 60 * 60;

/**
 * The secrets a signed value may verify under: one secret, or a ring whose
 * first entry is the signing secret and whose later entries are being retired.
 * Verification accepts any of them; signing always uses a single secret.
 */
export type VerificationSecrets = string | readonly string[];

export function verificationSecretList(secrets: VerificationSecrets): readonly string[] {
  return typeof secrets === "string" ? [secrets] : secrets;
}

export async function signDelegatedAccessToken(
  secret: string,
  payload: DelegatedAccessTokenPayload,
): Promise<string> {
  const parsed = DelegatedAccessTokenPayload.parse(payload);
  const prefix =
    parsed.credentialRestriction === "developer_setup"
      ? delegatedRestrictedAccessTokenPrefix
      : parsed.serviceInitiator
        ? delegatedServiceAccessTokenPrefix
        : delegatedAccessTokenPrefix;
  const encodedPayload = base64UrlEncode(JSON.stringify(parsed));
  // Critical provenance uses a versioned, prefix-bound envelope. Older
  // verifiers reject it; downgrading its prefix cannot discard the ceiling.
  const signature = await hmacSha256Base64Url(
    secret,
    prefix !== delegatedAccessTokenPrefix ? `${prefix}${encodedPayload}` : encodedPayload,
  );
  return `${prefix}${encodedPayload}.${signature}`;
}

export async function verifyDelegatedAccessToken(
  secrets: VerificationSecrets,
  token: string,
  nowSeconds = Math.floor(Date.now() / 1000),
): Promise<DelegatedAccessTokenPayload | null> {
  const payload = await signedDelegatedAccessTokenClaims(secrets, token);
  if (
    !payload ||
    payload.exp < nowSeconds ||
    payload.exp - nowSeconds > DELEGATED_ACCESS_TOKEN_MAX_LIFETIME_SECONDS
  ) {
    return null;
  }
  return payload;
}

/**
 * The claims of a delegated access token whose signature, prefix and shape
 * verify (after dropping tool and permission names this build doesn't know),
 * whatever its expiry. It names who sent a refused token (request telemetry)
 * and is never authority: only `verifyDelegatedAccessToken` admits a token.
 */
export async function signedDelegatedAccessTokenClaims(
  secrets: VerificationSecrets,
  token: string,
): Promise<DelegatedAccessTokenPayload | null> {
  return (await signedDelegatedAccessTokenClaimsWithKey(secrets, token))?.payload ?? null;
}

/**
 * {@link signedDelegatedAccessTokenClaims}, also saying which secret verified
 * the signature: the current one, or one being retired during a rotation.
 * For request telemetry only; never authority.
 */
export async function signedDelegatedAccessTokenClaimsWithKey(
  secrets: VerificationSecrets,
  token: string,
): Promise<{ payload: DelegatedAccessTokenPayload; key: "current" | "previous" } | null> {
  const list = verificationSecretList(secrets);
  for (const [index, secret] of list.entries()) {
    const payload = await signedDelegatedAccessTokenPayload(secret, token);
    if (payload) return { payload, key: index === 0 ? "current" : "previous" };
  }
  return null;
}

async function signedDelegatedAccessTokenPayload(
  secret: string,
  token: string,
): Promise<DelegatedAccessTokenPayload | null> {
  const prefix = token.startsWith(delegatedRestrictedAccessTokenPrefix)
    ? delegatedRestrictedAccessTokenPrefix
    : token.startsWith(delegatedServiceAccessTokenPrefix)
      ? delegatedServiceAccessTokenPrefix
      : token.startsWith(delegatedAccessTokenPrefix)
        ? delegatedAccessTokenPrefix
        : null;
  if (!prefix) {
    return null;
  }
  const withoutPrefix = token.slice(prefix.length);
  const dot = withoutPrefix.lastIndexOf(".");
  if (dot <= 0) {
    return null;
  }
  const encodedPayload = withoutPrefix.slice(0, dot);
  const signature = withoutPrefix.slice(dot + 1);
  const expected = await hmacSha256Base64Url(
    secret,
    prefix !== delegatedAccessTokenPrefix ? `${prefix}${encodedPayload}` : encodedPayload,
  );
  if (!constantTimeEqual(signature, expected)) {
    return null;
  }
  return claimsOfSignedPayload(prefix, encodedPayload);
}

/**
 * Claims already read from a payload, by prefix and exact encoded text.
 *
 * An agent sends one token, a few kB of tool names, with every request of its
 * turn, and a request checks it more than once. What the text says never
 * changes, so it is read once. Who may use it is decided on every check: the
 * signature before this is consulted, the expiry after it. A payload gets in
 * only once its signature has verified.
 */
const signedClaims = new Map<string, DelegatedAccessTokenPayload>();
const SIGNED_CLAIMS_MAX = 512;

function claimsOfSignedPayload(
  prefix: string,
  encodedPayload: string,
): DelegatedAccessTokenPayload | null {
  const text = `${prefix}${encodedPayload}`;
  let claims = signedClaims.get(text);
  if (!claims) {
    const read = readSignedClaims(prefix, encodedPayload);
    if (!read) return null;
    claims = read;
    if (signedClaims.size >= SIGNED_CLAIMS_MAX) {
      signedClaims.delete(signedClaims.keys().next().value!);
    }
  } else {
    signedClaims.delete(text);
  }
  signedClaims.set(text, claims);
  // Callers build grants from the claims and may change them.
  return structuredClone(claims);
}

function readSignedClaims(
  prefix: string,
  encodedPayload: string,
): DelegatedAccessTokenPayload | null {
  let decoded: unknown;
  try {
    decoded = JSON.parse(base64UrlDecode(encodedPayload));
  } catch {
    return null;
  }
  const payload = DelegatedAccessTokenPayload.safeParse(withoutUnknownSignedVocabulary(decoded));
  if (!payload.success) {
    return null;
  }
  if (
    (prefix === delegatedRestrictedAccessTokenPrefix) !==
    (payload.data.credentialRestriction === "developer_setup")
  ) {
    return null;
  }
  if (
    prefix !== delegatedRestrictedAccessTokenPrefix &&
    (prefix === delegatedServiceAccessTokenPrefix) !== (payload.data.serviceInitiator !== undefined)
  ) {
    return null;
  }
  return payload.data;
}

/**
 * Rolling deploys run a newer minter (turn worker) beside older verifiers (API
 * pods). A release that adds a first-party tool name or permission otherwise
 * makes every older verifier reject the newer worker's whole token, so turns
 * fail their first-party MCP connect until the rollout ends. Both lists only
 * narrow authority here: a permission this build does not know grants nothing
 * in it, and a tool it does not know is not served by it. After the HMAC check,
 * drop just those unknown string values. A present tool list stays present (an
 * absent list must never widen to the default catalog), a token left with no
 * known permission is still refused, and every other claim parses strictly.
 * Minting and the shared schema keep rejecting unknown values.
 */
function withoutUnknownSignedVocabulary(decoded: unknown): unknown {
  if (typeof decoded !== "object" || decoded === null || Array.isArray(decoded)) return decoded;
  const claims = decoded as Record<string, unknown>;
  const knownStrings = (value: unknown, known: (entry: string) => boolean): unknown =>
    Array.isArray(value)
      ? value.filter((entry) => typeof entry !== "string" || known(entry))
      : value;
  return {
    ...claims,
    ...("permissions" in claims
      ? {
          permissions: knownStrings(
            claims["permissions"],
            (entry) => Permission.safeParse(entry).success,
          ),
        }
      : {}),
    ...("firstPartyMcpTools" in claims
      ? {
          firstPartyMcpTools: knownStrings(
            claims["firstPartyMcpTools"],
            (entry) => FirstPartyMcpToolName.safeParse(entry).success,
          ),
        }
      : {}),
  };
}
