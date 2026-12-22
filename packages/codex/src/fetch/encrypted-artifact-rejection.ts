import {
  ENCRYPTED_CONTENT_REJECTION_CODE,
  isEncryptedReasoningRefusalText,
} from "@opengeni/contracts/encrypted-reasoning-refusal";
import { isCodexTransportError } from "./transport-headers";

export type CodexEncryptedArtifactRejection = {
  status: 400;
  kind: "encrypted_content_rejected";
};

/** Exact Codex `error.code` for an opaque artifact the backend can no longer use. */
export const CODEX_ENCRYPTED_CONTENT_REJECTION_CODE = ENCRYPTED_CONTENT_REJECTION_CODE;

/**
 * Classify only the provider's definitive request rejection for an opaque
 * reasoning artifact that it can no longer decrypt/parse. A Codex transport
 * marker plus HTTP 400 proves this request was rejected before inference; the
 * semantic match prevents unrelated malformed prompts from entering recovery.
 */
export function classifyCodexEncryptedArtifactRejection(
  error: unknown,
): CodexEncryptedArtifactRejection | null {
  if (!isCodexTransportError(error)) return null;
  return classifyEncryptedArtifactRejection(error);
}

/**
 * The same definitive HTTP 400 rejection of an opaque artifact from any
 * Responses provider, such as one that cannot read ciphertext another provider
 * issued ("Could not decrypt the provided encrypted_content"). Callers that
 * need proof of the Codex transport use
 * {@link classifyCodexEncryptedArtifactRejection}.
 */
export function classifyEncryptedArtifactRejection(
  error: unknown,
): CodexEncryptedArtifactRejection | null {
  let current: unknown = error;
  for (let depth = 0; depth < 6 && current && typeof current === "object"; depth += 1) {
    const value = current as Record<string, unknown>;
    const body =
      value.error && typeof value.error === "object"
        ? (value.error as Record<string, unknown>)
        : null;
    const status = Number(value.status ?? body?.status);
    // The exact provider error code names this family without a message
    // match: production compaction requests have been rejected with it while
    // the human-readable text varied. It is never a generic 400.
    const exactCode =
      typeof body?.code === "string" ? body.code : typeof value.code === "string" ? value.code : "";
    if (status === 400 && exactCode === CODEX_ENCRYPTED_CONTENT_REJECTION_CODE) {
      return { status: 400, kind: "encrypted_content_rejected" };
    }
    const message = [
      typeof value.message === "string" ? value.message : "",
      typeof body?.message === "string" ? body.message : "",
      typeof value.code === "string" ? value.code : "",
      typeof body?.code === "string" ? body.code : "",
      typeof value.type === "string" ? value.type : "",
      typeof body?.type === "string" ? body.type : "",
    ].join(" ");
    if (status === 400 && isEncryptedReasoningRefusalText(message)) {
      return { status: 400, kind: "encrypted_content_rejected" };
    }
    current = value.cause;
  }
  return null;
}
