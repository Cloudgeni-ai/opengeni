import { z } from "zod";
import * as primitives from "../primitives";
import {
  base64UrlDecode,
  base64UrlEncode,
  constantTimeEqual,
  hmacSha256Base64Url,
} from "../access/signed-payload-encoding";
import { defineSchema } from "../define-schema";

// --- Token kind ---
//
// Every scoped token names its kind INSIDE the signed payload. The prefix sits
// outside the signature, so it only selects a verifier; the signed `kind` is what
// proves which token this is. The Rust relay enforces the same rule
// (agent/crates/opengeni-relay/src/token.rs).
//
// `kind` belongs to the envelope, not to the claim schemas: the signer always
// writes it and the verifiers check it before parsing the claims.
const STREAM_TOKEN_KIND = "stream-viewer";
const RELAY_TOKEN_KIND = "relay-producer";

async function signScopedToken(
  secret: string,
  prefix: string,
  kind: string,
  claims: Record<string, unknown>,
): Promise<string> {
  const encodedPayload = base64UrlEncode(JSON.stringify({ ...claims, kind }));
  const signature = await hmacSha256Base64Url(secret, encodedPayload);
  return `${prefix}${encodedPayload}.${signature}`;
}

/** The authentic payload object of a scoped token, or null. Kind, claims and
 *  expiry are the caller's to check. */
async function openScopedToken(
  secret: string,
  token: string,
  prefix: string,
): Promise<Record<string, unknown> | null> {
  if (!token.startsWith(prefix)) {
    return null;
  }
  const withoutPrefix = token.slice(prefix.length);
  const dot = withoutPrefix.lastIndexOf(".");
  if (dot <= 0) {
    return null;
  }
  const encodedPayload = withoutPrefix.slice(0, dot);
  const signature = withoutPrefix.slice(dot + 1);
  const expected = await hmacSha256Base64Url(secret, encodedPayload);
  if (!constantTimeEqual(signature, expected)) {
    return null;
  }
  try {
    const decoded: unknown = JSON.parse(base64UrlDecode(encodedPayload));
    return typeof decoded === "object" && decoded !== null && !Array.isArray(decoded)
      ? (decoded as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

// --- Scoped data-plane stream token (sandbox contract §C.3 / crosscut PART 1.3) ---
//
// REUSES the existing HMAC envelope (sign/verifyDelegatedAccessToken's
// base64Url + hmacSha256Base64Url) — NOT a second crypto — but with a distinct
// `ogs_` prefix and a HARD-NARROW claim set. The token is a CLAIM the Opengeni
// control plane mints; it is NOT the provider's tunnel secret. The browser
// receives { providerUrl, streamToken }; the provider tunnel URL is the
// transport, the streamToken is what the in-box edge validates (websockify
// TokenFile is later-hardening; in v1 the URL's short TTL + the acknowledged
// stream:view gate are the real boundary). The token is minted + recorded
// against the holder from day one. It is NEVER appended to the URL as a query
// param (the provider's own scoped token already lives in the URL).
//
// `leaseEpoch` is the fence: when the box is re-elected (warming→warm bumps the
// epoch) the URL is re-minted with epoch+1 and the old tunnel is torn down, so a
// stale token points at a dead tunnel. Epoch mismatch is enforced at USE (by the
// caller comparing the claim against the live lease), not inside verify.
export const StreamTokenPayload = /* @__PURE__ */ defineSchema(() =>
  z.object({
    workspaceId: primitives.uuid,
    sessionId: primitives.uuid,
    // Identifies the sandbox_lease_holders row (the viewer holder).
    viewerId: primitives.uuid,
    // Fence: the token logically dies when the box is re-elected (epoch++).
    leaseEpoch: primitives.nonnegativeInteger,
    // "view" only watches; "control" lets the relay forward the viewer's input.
    mode: z.enum(["view", "control"]),
    // 6080 (noVNC); pins the token to ONE exposed port.
    port: primitives.positiveInteger,
    // Short TTL (120s default); rotation is event-driven under the epoch fence,
    // not on a keepalive clock.
    exp: primitives.positiveInteger,
    // The authenticated subject the token was minted for (0281). Optional for
    // rolling compatibility: old verifiers strip it, old mints omit it.
    subjectId: z.string().min(1).max(512).optional(),
    // The session authority epoch observed at mint (0281). The relay tracks the
    // highest value presented per LIVE channel and rejects tokens below that
    // floor. The floor is defense-in-depth, not the revocation authority: it
    // lives only as long as the channel does (both sides detached, the
    // half-open reaper, or a relay restart reset it), so a stale in-TTL token
    // can still attach to a fresh channel. Real revocation is the mint refusing
    // to issue new tokens plus the 120 s TTL bounding the old ones.
    authorityEpoch: z.number().int().positive().optional(),
    // A Connected Machine relay stream binds the token to its exact channel:
    // the machine (agent) and the stream instance. `workspaceId` is then the
    // workspace the machine is enrolled in, which is the relay's routing
    // namespace and can differ from the chat's workspace. Optional for rolling
    // compatibility: older relays ignore them, provider tunnels omit them.
    agentId: z.string().min(1).max(256).optional(),
    channelId: z.string().min(1).max(512).optional(),
    // The client presents a new token on the open connection before this one
    // expires, so the relay ends the connection at `exp`. Set only for a client
    // that asked for it (`AttachViewerRequest.renewsStreamTokens`); the connection
    // of any other client outlives its token. Earlier relays ignore it.
    renews: z.boolean().optional(),
  }),
);

export type StreamTokenPayload = z.infer<typeof StreamTokenPayload>;

export async function signStreamToken(
  secret: string,
  payload: StreamTokenPayload,
): Promise<string> {
  return await signScopedToken(
    secret,
    "ogs_",
    STREAM_TOKEN_KIND,
    StreamTokenPayload.parse(payload),
  );
}

/**
 * Verify a stream token: rejects (returns null) on a bad prefix, malformed
 * envelope, bad HMAC signature (constant-time), schema-invalid claims, a
 * payload signed as another kind, or an expired token (`exp < now`).
 *
 * The epoch fence (claim.leaseEpoch vs the LIVE lease epoch) and the
 * workspace/session scope are checked by the CALLER at use against the live
 * lease + route params — verify proves the token is authentic + unexpired, the
 * caller proves it is for THIS box's current epoch and THIS workspace+session.
 */
export async function verifyStreamToken(
  secret: string,
  token: string,
  nowSeconds = Math.floor(Date.now() / 1000),
): Promise<StreamTokenPayload | null> {
  const decoded = await openScopedToken(secret, token, "ogs_");
  // A token signed before kinds were added has no `kind`; its viewer claims, all
  // required by the schema below, identify it.
  if (!decoded || (decoded.kind !== undefined && decoded.kind !== STREAM_TOKEN_KIND)) {
    return null;
  }
  const payload = StreamTokenPayload.safeParse(decoded);
  if (!payload.success || payload.data.exp < nowSeconds) {
    return null;
  }
  return payload.data;
}

// --- Relay PRODUCER token (bring-your-own-compute M8b) ---
//
// The token the AGENT presents to the relay edge when it registers a pty/desktop
// stream channel (role=AGENT) — distinct from the viewer's `ogs_` token. It is
// minted by the control plane at enrollment and threaded into EnrollmentCredentials
// (proto field `relay_token`); the relay verifies it on its own merits, then pairs
// the producer with the consumer by the shared channel key.
//
// REUSES the EXACT SAME HMAC envelope as the `ogs_`/`ogd_`/`oge_` tokens
// (base64Url JSON payload + hmacSha256Base64Url) — NOT a second crypto — with a
// distinct `ogr_` prefix and its own signed `kind`. The claim
// set binds (workspaceId, agentId): the relay reads the channel-key's ws+agent
// from the StreamOpen and asserts the producer token claims the SAME pair, so a
// producer token for workspace A can never register a channel for workspace B.
// Signed with resolveRelayTokenSecret (the relay-token HMAC secret); the value is
// NEVER logged. Long-lived by design (it is enrollment-scoped, not per-stream —
// the agent presents it on every channel registration for the life of the
// enrollment); the relay additionally validates the channel key + (for the
// viewer's `ogs_`) the lease/active-epoch fence.
//
// The Rust relay re-implements this verify (the same base64url(JSON) + HMAC-SHA256
// + prefix split) so TS-mint and Rust-verify provably agree — see the cross-stack
// fixture in agent/crates/opengeni-relay/tests and the relay's `token` module doc.
export const RelayTokenPayload = /* @__PURE__ */ defineSchema(() =>
  z.object({
    // The workspace the agent (and its channels) belong to — the relay asserts this
    // equals the channel-key's ws so a producer can only register its own channels.
    workspaceId: primitives.uuid,
    // The agent (machine) id — the relay asserts this equals the channel-key's agent.
    agentId: primitives.uuid,
    // Expiry (unix seconds). Enrollment-scoped horizon (re-minted on re-enroll).
    exp: primitives.positiveInteger,
  }),
);

export type RelayTokenPayload = z.infer<typeof RelayTokenPayload>;

export async function signRelayToken(secret: string, payload: RelayTokenPayload): Promise<string> {
  return await signScopedToken(secret, "ogr_", RELAY_TOKEN_KIND, RelayTokenPayload.parse(payload));
}

/** Producer tokens signed before kinds were added stay valid until they expire
 *  (up to 30 days). They carried exactly these claims, and no other token does,
 *  so an unlabelled payload is a producer token only when its claims are exactly
 *  this set. */
const UNLABELLED_RELAY_TOKEN_CLAIMS = ["agentId", "exp", "workspaceId"];

function isRelayTokenKind(payload: Record<string, unknown>): boolean {
  if (payload.kind !== undefined) {
    return payload.kind === RELAY_TOKEN_KIND;
  }
  const names = Object.keys(payload).sort();
  return (
    names.length === UNLABELLED_RELAY_TOKEN_CLAIMS.length &&
    names.every((name, index) => name === UNLABELLED_RELAY_TOKEN_CLAIMS[index])
  );
}

/**
 * Verify a relay producer token: rejects (returns null) on a bad prefix, malformed
 * envelope, bad HMAC signature (constant-time), schema-invalid claims,
 * a payload not signed as a producer token, or expiry.
 * Mirrors verifyStreamToken exactly. The relay (Rust) re-implements this verify;
 * the TS verify here proves the format for the cross-stack fixture + any TS caller.
 *
 * The channel-key scope (claim.workspaceId/agentId vs the StreamOpen channel key)
 * is enforced by the relay at USE — verify proves authenticity + freshness only.
 */
export async function verifyRelayToken(
  secret: string,
  token: string,
  nowSeconds = Math.floor(Date.now() / 1000),
): Promise<RelayTokenPayload | null> {
  const decoded = await openScopedToken(secret, token, "ogr_");
  if (!decoded || !isRelayTokenKind(decoded)) {
    return null;
  }
  const payload = RelayTokenPayload.safeParse(decoded);
  if (!payload.success || payload.data.exp < nowSeconds) {
    return null;
  }
  return payload.data;
}
