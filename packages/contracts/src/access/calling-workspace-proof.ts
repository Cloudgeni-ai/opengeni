import { z } from "zod";
import { type VerificationSecrets, verificationSecretList } from "./delegated-tokens";

// --- Calling-workspace proof (EU-only content flow) ---
//
// When an agent in an Opengeni workspace calls Opengeni's own MCP endpoints as
// a remote MCP server, the runtime adds this header naming that workspace, so
// the endpoint can keep EU-only content in EU-only workspaces. The proof is
// opaque: AES-256-GCM under a key derived from the server secret for this use
// only, with its own `ogcw_` prefix as additional data, so a relay that sees
// it learns nothing and it is never accepted as any other token. It grants
// nothing: it only lets the endpoint refuse.
export const OPENGENI_CALLING_WORKSPACE_HEADER = "x-opengeni-calling-workspace" as const;

const callingWorkspaceProofPrefix = "ogcw_";

// Strict on purpose: the worker mints this proof and older API pods verify it
// during a rollout, so a new claim must ship in two releases (verifiers that
// accept it first, minters that send it next) or old pods refuse the call.
const CallingWorkspaceProofPayload = z
  .object({
    accountId: z.string().min(1),
    workspaceId: z.string().min(1),
    exp: z.number().int().positive(),
  })
  .strict();

export type CallingWorkspaceProof = { accountId: string; workspaceId: string };

async function callingWorkspaceProofKey(secret: string): Promise<CryptoKey> {
  const material = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(`opengeni calling-workspace proof v1\u0000${secret}`),
  );
  return await crypto.subtle.importKey("raw", material, "AES-GCM", false, ["encrypt", "decrypt"]);
}

function bytesToBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/u, "");
}

function base64UrlToBytes(value: string): Uint8Array | null {
  if (!/^[A-Za-z0-9_-]+$/u.test(value)) return null;
  try {
    const binary = atob(value.replace(/-/g, "+").replace(/_/g, "/"));
    return Uint8Array.from(binary, (char) => char.charCodeAt(0));
  } catch {
    return null;
  }
}

export async function signCallingWorkspaceProof(
  secret: string,
  input: CallingWorkspaceProof & { expiresInSeconds?: number },
  nowSeconds = Math.floor(Date.now() / 1000),
): Promise<string> {
  const payload = CallingWorkspaceProofPayload.parse({
    accountId: input.accountId,
    workspaceId: input.workspaceId,
    exp: nowSeconds + (input.expiresInSeconds ?? 300),
  });
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const sealed = new Uint8Array(
    await crypto.subtle.encrypt(
      {
        name: "AES-GCM",
        iv,
        additionalData: new TextEncoder().encode(callingWorkspaceProofPrefix),
      },
      await callingWorkspaceProofKey(secret),
      new TextEncoder().encode(JSON.stringify(payload)),
    ),
  );
  const token = new Uint8Array(iv.length + sealed.length);
  token.set(iv);
  token.set(sealed, iv.length);
  return `${callingWorkspaceProofPrefix}${bytesToBase64Url(token)}`;
}

/**
 * What a calling-workspace proof is under `secrets`: `valid`; `expired` or
 * `unreadable` when it opens under one of them but is too old or carries a
 * payload this version doesn't accept (so that secret's holder signed it);
 * `foreign` when it opens under none (malformed, forged or another secret).
 */
export type CallingWorkspaceProofOutcome =
  | { status: "valid"; proof: CallingWorkspaceProof }
  | { status: "expired" | "unreadable" | "foreign" };

export async function openCallingWorkspaceProof(
  secrets: VerificationSecrets,
  proof: string,
  nowSeconds = Math.floor(Date.now() / 1000),
): Promise<CallingWorkspaceProofOutcome> {
  for (const secret of verificationSecretList(secrets)) {
    const outcome = await openCallingWorkspaceProofUnder(secret, proof, nowSeconds);
    if (outcome.status !== "foreign") return outcome;
  }
  return { status: "foreign" };
}

async function openCallingWorkspaceProofUnder(
  secret: string,
  proof: string,
  nowSeconds: number,
): Promise<CallingWorkspaceProofOutcome> {
  const foreign = { status: "foreign" } as const;
  if (!proof.startsWith(callingWorkspaceProofPrefix) || proof.length > 2_048) return foreign;
  const token = base64UrlToBytes(proof.slice(callingWorkspaceProofPrefix.length));
  // A 12-byte nonce and at least the 16-byte authentication tag.
  if (!token || token.length < 12 + 16) return foreign;
  let opened: ArrayBuffer;
  try {
    opened = await crypto.subtle.decrypt(
      {
        name: "AES-GCM",
        iv: token.slice(0, 12),
        additionalData: new TextEncoder().encode(callingWorkspaceProofPrefix),
      },
      await callingWorkspaceProofKey(secret),
      token.slice(12),
    );
  } catch {
    // Forged, altered or under another secret: the tag check failed.
    return foreign;
  }
  let decoded: unknown;
  try {
    decoded = JSON.parse(new TextDecoder().decode(opened));
  } catch {
    return { status: "unreadable" };
  }
  const payload = CallingWorkspaceProofPayload.safeParse(decoded);
  if (!payload.success) return { status: "unreadable" };
  if (payload.data.exp < nowSeconds) return { status: "expired" };
  return {
    status: "valid",
    proof: { accountId: payload.data.accountId, workspaceId: payload.data.workspaceId },
  };
}

/** The calling workspace, or null when the proof is malformed, forged or expired. */
export async function verifyCallingWorkspaceProof(
  secrets: VerificationSecrets,
  proof: string,
  nowSeconds = Math.floor(Date.now() / 1000),
): Promise<CallingWorkspaceProof | null> {
  const outcome = await openCallingWorkspaceProof(secrets, proof, nowSeconds);
  return outcome.status === "valid" ? outcome.proof : null;
}
