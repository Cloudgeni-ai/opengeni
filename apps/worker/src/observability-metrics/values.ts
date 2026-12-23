import { SandboxBackend } from "@opengeni/contracts";
import type { Observability } from "@opengeni/observability";
import { createHash } from "node:crypto";

export function safeSandboxBackend(backend: string): string {
  return SandboxBackend.safeParse(backend).success ? backend : "unknown";
}

/** Completed measurements become siblings under the scoped physical attempt.
 * They never establish ambient ancestry for work which has already finished. */
export function completedOperationSpan(
  observability: Observability,
  name: string,
  durationSeconds: number,
  attributes: {
    outcome: string;
    provider?: string;
    backend?: string;
    tool?: string;
    op?: string;
    purpose?: string;
    correlationId?: string | undefined;
  },
): void {
  if (!Number.isFinite(durationSeconds) || durationSeconds < 0) return;
  try {
    const failed = [
      "failed",
      "error",
      "provider_declared_error",
      "auth_needed",
      "outcome_uncertain",
      "timeout",
      "thrown_transport_error",
      "thrown_protocol_error",
    ].includes(attributes.outcome);
    observability
      .startSpan(name, attributes, { startTimeMs: Date.now() - durationSeconds * 1_000 })
      .end({
        ...(failed ? { error: true } : {}),
      });
  } catch {
    // Observers cannot change the completed model/tool/phase outcome.
  }
}

export function nonnegativeFinite(value: number): number {
  return Number.isFinite(value) && value > 0 ? value : 0;
}

export function requiredTemporalNumber(
  value: unknown,
  field: string,
  options: { integer?: boolean } = {},
): number {
  if (value === null || value === undefined) {
    throw new Error(`Temporal stats omitted required ${field}`);
  }
  // protobuf Long is supported through its string representation. Refuse JS
  // coercions (booleans, arrays, blanks) and hostile toString implementations.
  let raw: unknown = value;
  try {
    if (typeof raw === "object" && raw !== null && !Array.isArray(raw)) raw = raw.toString();
  } catch {
    throw new Error(`Temporal stats returned invalid ${field}`);
  }
  const parsed =
    typeof raw === "number"
      ? raw
      : typeof raw === "string" && /^\d+(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(raw)
        ? Number(raw)
        : Number.NaN;
  if (
    !Number.isFinite(parsed) ||
    parsed < 0 ||
    (options.integer && !Number.isSafeInteger(parsed))
  ) {
    throw new Error(`Temporal stats returned invalid ${field}`);
  }
  return parsed;
}

export function optionalTemporalNumber(
  value: unknown,
  field: string,
  options: { integer?: boolean } = {},
): number {
  return value === null || value === undefined ? 0 : requiredTemporalNumber(value, field, options);
}

/**
 * An opaque, stable, non-reversible tag for a codex credential (account) — the
 * per-call log dimension the account-switch hypothesis correlates against. It is
 * a hash of the NON-SECRET credential ROW id (never a token/bearer), truncated so
 * it is short in logs while still distinguishing a handful of accounts without
 * collision. A null/absent credential (non-codex turn, no active account) tags as
 * "none" so the field is always present and never leaks an id verbatim.
 */
export function stableAccountHash(credentialId: string | null | undefined): string {
  if (!credentialId) {
    return "none";
  }
  return createHash("sha256").update(credentialId).digest("hex").slice(0, 12);
}
