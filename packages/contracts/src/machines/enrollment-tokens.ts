import { z } from "zod";
import * as primitives from "../primitives";
import {
  base64UrlDecode,
  base64UrlEncode,
  constantTimeEqual,
  hmacSha256Base64Url,
} from "../access/signed-payload-encoding";
import { defineSchema } from "../define-schema";

// --- Enrollment bearer credential (bring-your-own-compute M5) ---
//
// The signed bearer the agent presents to the control plane after enrollment (the
// EnrollmentCredentials.bearer the poll returns). REUSES the SAME HMAC envelope as
// the delegated/stream tokens (base64Url payload + hmacSha256Base64Url) with a
// distinct `oge_` prefix so it can never be confused with an `ogd_` access token or
// an `ogs_` stream token. It binds (workspaceId, agentId, enrollmentId) so the
// control plane can verify the agent owns the subject `agent.<ws>.<id>` it
// subscribes to. Signed with resolveEnrollmentSigningSecret; the secret value is
// NEVER logged. The real per-workspace NATS Account creds binding is infra-deferred
// (M4/relay) — this bearer is the application-tier identity proof.
export const EnrollmentBearerPayload = /* @__PURE__ */ defineSchema(() =>
  z.object({
    workspaceId: primitives.uuid,
    agentId: primitives.uuid,
    enrollmentId: primitives.uuid,
    // Backward-compatible credential-family fence. Generationless bearers minted
    // before migration 0061 parse ONLY as generation 1, matching the migration's
    // default for existing rows. signEnrollmentBearer serializes the parsed output,
    // so every newly signed bearer carries this claim explicitly.
    credentialGeneration: primitives.positiveInteger.default(1),
    // The Account-scoped control-plane subject prefix the agent subscribes to.
    subjectPrefix: primitives.nonEmptyString,
    exp: primitives.positiveInteger,
  }),
);

export type EnrollmentBearerPayload = z.infer<typeof EnrollmentBearerPayload>;

export async function signEnrollmentBearer(
  secret: string,
  payload: EnrollmentBearerPayload,
): Promise<string> {
  const encodedPayload = base64UrlEncode(JSON.stringify(EnrollmentBearerPayload.parse(payload)));
  const signature = await hmacSha256Base64Url(secret, encodedPayload);
  return `oge_${encodedPayload}.${signature}`;
}

export async function verifyEnrollmentBearer(
  secret: string,
  token: string,
  nowSeconds = Math.floor(Date.now() / 1000),
): Promise<EnrollmentBearerPayload | null> {
  if (!token.startsWith("oge_")) {
    return null;
  }
  const withoutPrefix = token.slice("oge_".length);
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
  const payload = EnrollmentBearerPayload.safeParse(decoded);
  if (!payload.success || payload.data.exp < nowSeconds) {
    return null;
  }
  return payload.data;
}
