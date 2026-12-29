import type { VerificationSecrets } from "@opengeni/contracts";
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";

export const stateMaxAgeSeconds = 60 * 60;

export type GitHubSignedStatePayload = {
  nonce: string;
  iat: number;
  accountId?: string;
  workspaceId?: string;
  [key: string]: unknown;
};

/** One secret, or a ring: the first signs, any verifies (the rest are being retired). */
type SignedStateSecrets = VerificationSecrets;

function signedStateSecretList(secrets: SignedStateSecrets): readonly string[] {
  return typeof secrets === "string" ? [secrets] : secrets;
}

export function createSignedState(
  secrets: SignedStateSecrets,
  payloadOrNow: Record<string, unknown> | number = {},
  nowArg = Math.floor(Date.now() / 1000),
): string {
  const payloadInput = typeof payloadOrNow === "number" ? {} : payloadOrNow;
  const now = typeof payloadOrNow === "number" ? payloadOrNow : nowArg;
  const payload = {
    ...payloadInput,
    nonce: randomBytes(16).toString("base64url"),
    iat: now,
  };
  const encoded = Buffer.from(JSON.stringify(payload)).toString("base64url");
  const secret = signedStateSecretList(secrets)[0];
  if (!secret) throw new Error("signed state secret is missing");
  return `${encoded}.${signStatePayload(encoded, secret)}`;
}

export function readSignedState(
  state: string,
  secrets: SignedStateSecrets,
  now = Math.floor(Date.now() / 1000),
): GitHubSignedStatePayload | null {
  const payload = inspectSignedState(state, secrets);
  if (!payload) return null;
  const age = now - payload.iat;
  return age >= 0 && age <= stateMaxAgeSeconds ? payload : null;
}

/**
 * Verifies a signed state's signature and shape without its age limit.
 *
 * Only for explaining a failed callback (for example "this link expired" and
 * which workspace page to return to). An aged payload is never authority: every
 * authorizing read uses {@link readSignedState} or its own stricter lifetime.
 */
export function inspectSignedState(
  state: string,
  secrets: SignedStateSecrets,
): GitHubSignedStatePayload | null {
  const [encoded, signature] = state.split(".", 2);
  if (!encoded || !signature) {
    return null;
  }
  if (
    !signedStateSecretList(secrets).some((secret) =>
      safeEqual(signature, signStatePayload(encoded, secret)),
    )
  ) {
    return null;
  }
  let payload: unknown;
  try {
    payload = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8"));
  } catch {
    return null;
  }
  if (
    !payload ||
    typeof payload !== "object" ||
    typeof (payload as { iat?: unknown }).iat !== "number" ||
    typeof (payload as { nonce?: unknown }).nonce !== "string"
  ) {
    return null;
  }
  return payload as GitHubSignedStatePayload;
}

export function verifySignedState(
  state: string,
  secrets: SignedStateSecrets,
  now = Math.floor(Date.now() / 1000),
): boolean {
  return readSignedState(state, secrets, now) !== null;
}

function signStatePayload(encoded: string, secret: string): string {
  return createHmac("sha256", secret).update(encoded).digest("base64url");
}

function safeEqual(left: string, right: string): boolean {
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  return a.length === b.length && timingSafeEqual(a, b);
}
