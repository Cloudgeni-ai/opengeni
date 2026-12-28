import { z } from "zod";
import * as primitives from "../primitives";
import {
  base64UrlDecode,
  base64UrlEncode,
  constantTimeEqual,
  hmacSha256Base64Url,
} from "../access/signed-payload-encoding";
import { defineSchema } from "../define-schema";

/**
 * Who can use a machine connected with an enroll token. `user` makes it the
 * minting person's own machine (it follows them across same-organization
 * workspaces they can access; nobody else can use it). `workspace` shares it
 * with the minting workspace's members.
 */
export const EnrollTokenScope = /* @__PURE__ */ defineSchema(() => z.enum(["user", "workspace"]));

export type EnrollTokenScope = z.infer<typeof EnrollTokenScope>;

const enrollTokenId = /* @__PURE__ */ defineSchema(() =>
  primitives.string.regex(/^[A-Za-z0-9_-]{16,128}$/),
);

const enrollTokenClaims = {
  workspaceId: primitives.uuid,
  accountId: primitives.uuid,
  // The screen-control consent baked into the token at mint (the minting user's
  // decision); the exchange records it as consentedScreenControl on the enrollment.
  allowScreenControl: primitives.boolean,
  iat: primitives.nonnegativeInteger,
  exp: primitives.positiveInteger,
  // Unique token id. The exchange records it so one token connects one machine;
  // the same machine (same public key) may retry. Optional only for tokens minted
  // before single-use redemption shipped; those still expire after one hour.
  jti: enrollTokenId.optional(),
};

// Two token kinds, separated by their domain claim. `enroll` is the original
// workspace-shared token. `enroll_user` binds the authenticated human who
// minted it as the machine's owner. A distinct typ (rather than an optional
// claim) makes an API replica that predates personal tokens reject one as
// invalid instead of stripping the owner and connecting a workspace machine.
export const EnrollTokenPayload = /* @__PURE__ */ defineSchema(() =>
  z.discriminatedUnion("typ", [
    z.object({
      // Domain-separation claim — fixed "enroll" so an `oge_`/`ogd_`/`ogs_` payload (no
      // typ, or a different typ) can never satisfy verifyEnrollToken even past the prefix.
      typ: z.literal("enroll"),
      ...enrollTokenClaims,
    }),
    z.object({
      typ: z.literal("enroll_user"),
      // The minting human's subject. Only the server signs it; the exchange
      // rechecks this person's live organization membership and workspace access.
      // Same bound as an organization member's subject.
      ownerSubjectId: z.string().min(1).max(1024),
      ...enrollTokenClaims,
      // Personal tokens were single-use from the start, so the id is required.
      jti: enrollTokenId,
    }),
  ]),
);

export type EnrollTokenPayload = z.infer<typeof EnrollTokenPayload>;

/** Who can use the machine a verified enroll token connects. */
export function enrollTokenScope(payload: EnrollTokenPayload): EnrollTokenScope {
  return payload.typ === "enroll_user" ? "user" : "workspace";
}

export async function signEnrollToken(
  secret: string,
  payload: EnrollTokenPayload,
): Promise<string> {
  const encodedPayload = base64UrlEncode(JSON.stringify(EnrollTokenPayload.parse(payload)));
  const signature = await hmacSha256Base64Url(secret, encodedPayload);
  return `oget_${encodedPayload}.${signature}`;
}

/**
 * Verify an enroll token: rejects (returns null) on a bad prefix (NOT `oget_`),
 * a malformed envelope, a bad HMAC signature (constant-time), schema-invalid
 * claims (which includes a `typ` other than `enroll` / `enroll_user`, and a
 * personal token without its owner or id), or an expired token (`exp < now`).
 * Mirrors verifyEnrollmentBearer exactly. An `oge_`
 * bearer fails the prefix gate; a same-secret token that lacks the typ claim fails
 * the schema gate — both halves of the domain separation are enforced here.
 */
export async function verifyEnrollToken(
  secret: string,
  token: string,
  nowSeconds = Math.floor(Date.now() / 1000),
): Promise<EnrollTokenPayload | null> {
  if (!token.startsWith("oget_")) {
    return null;
  }
  const withoutPrefix = token.slice("oget_".length);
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
  let decoded: unknown;
  try {
    decoded = JSON.parse(base64UrlDecode(encodedPayload));
  } catch {
    return null;
  }
  const payload = EnrollTokenPayload.safeParse(decoded);
  if (!payload.success || payload.data.exp < nowSeconds) {
    return null;
  }
  return payload.data;
}
