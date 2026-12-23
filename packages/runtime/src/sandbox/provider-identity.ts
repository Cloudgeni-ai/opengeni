import {
  OPENGENI_SANDBOX_PROVIDER_INSTANCE_ID_FIELD,
  type SandboxBackend,
} from "@opengeni/contracts";
import { SandboxResumeIdentityMismatchError } from "./errors";
import { PROVIDER_REGISTRY } from "./providers";
import { sandboxBackendForSdkBackendId } from "./select";

/**
 * Per-provider NotFound discriminator. The @openai/agents-extensions
 * `isProviderSandboxNotFoundError` / `assertResumeRecreateAllowed` helpers live
 * under `@openai/agents-extensions/sandbox/shared`, which is NOT an exported
 * subpath (the package `exports` map only exposes `./sandbox/<provider>`), so we
 * re-implement the discrimination here by inspecting the thrown error shape.
 *
 * "Box no longer running" (the box was reaped / idled out / 24h-ceiling) is the
 * ONLY error that licenses a cold-restore via create(). Every other resume
 * failure (transient provider error, auth, network) must propagate so the caller
 * backs off — never spawns a rival box. We err on the side of NOT recreating:
 * an unrecognized error is treated as "not NotFound" (propagate), because a
 * false-positive recreate is the dangerous direction (double-spawn).
 */
export function liveProviderInstanceIdFromState(
  backend: SandboxBackend | string,
  state: unknown,
): string | null {
  if (!state || typeof state !== "object" || Array.isArray(state)) return null;
  const registration = PROVIDER_REGISTRY[backend as SandboxBackend];
  if (!registration || registration.backend !== backend) return null;
  const record = state as Record<string, unknown>;
  for (const field of registration.instanceIdFields) {
    const value = record[field];
    if (typeof value === "string" && value.length > 0) return value;
  }
  return null;
}

function legacySandboxProviderInstanceIdFromEnvelope(
  envelope: Record<string, unknown> | null | undefined,
  backend?: SandboxBackend | string,
): string | null {
  const sessionState =
    envelope?.sessionState && typeof envelope.sessionState === "object"
      ? (envelope.sessionState as Record<string, unknown>)
      : null;
  const providerState =
    sessionState?.providerState && typeof sessionState.providerState === "object"
      ? sessionState.providerState
      : envelope?.providerState;
  const envelopeBackendId =
    typeof envelope?.backendId === "string" && envelope.backendId.length > 0
      ? envelope.backendId
      : null;
  const resolvedBackend =
    backend ??
    (envelopeBackendId
      ? (sandboxBackendForSdkBackendId(envelopeBackendId) ?? envelopeBackendId)
      : null);
  return resolvedBackend ? liveProviderInstanceIdFromState(resolvedBackend, providerState) : null;
}

/** Resolve the stable Opengeni identity first, then legacy SDK provider keys.
 * The fallback is compatibility-only: new envelopes always persist the stable
 * top-level identity, so downstream lease/reaper code remains provider-neutral. */
export function sandboxProviderInstanceIdFromEnvelope(
  envelope: Record<string, unknown> | null | undefined,
  backend?: SandboxBackend | string,
): string | null {
  const declared = envelope?.[OPENGENI_SANDBOX_PROVIDER_INSTANCE_ID_FIELD];
  if (typeof declared === "string" && declared.length > 0) return declared;
  return legacySandboxProviderInstanceIdFromEnvelope(envelope, backend);
}

/** Validate rolling-format envelopes before addressing a provider. The stable
 * Opengeni identity is authoritative, but a disagreeing legacy SDK address is
 * corruption/staleness—not evidence that the provider disappeared. */
export function assertConsistentSandboxProviderIdentity(
  backend: SandboxBackend | string,
  envelope: Record<string, unknown> | null | undefined,
): string | null {
  const declared = envelope?.[OPENGENI_SANDBOX_PROVIDER_INSTANCE_ID_FIELD];
  const stable = typeof declared === "string" && declared.length > 0 ? declared : null;
  const legacy = legacySandboxProviderInstanceIdFromEnvelope(envelope, backend);
  if (stable && legacy && stable !== legacy) {
    throw new SandboxResumeIdentityMismatchError(backend, stable, legacy);
  }
  return stable ?? legacy;
}

/** Remove every live-provider address while retaining backend-independent
 * archive/config state for a safe cold rematerialization. */
export function withoutSandboxProviderIdentity(
  envelope: Record<string, unknown> | null,
): Record<string, unknown> | null {
  if (!envelope) return null;
  const providerIndependentEnvelope = { ...envelope };
  delete providerIndependentEnvelope[OPENGENI_SANDBOX_PROVIDER_INSTANCE_ID_FIELD];
  // Some rolling/legacy envelopes contain both a top-level providerState and
  // the newer nested sessionState. Strip both representations; retaining the
  // top-level fallback would make the compatibility reader rediscover a dead
  // provider after we deliberately converted the envelope to archive-only.
  delete providerIndependentEnvelope.providerState;
  const sessionState =
    envelope.sessionState && typeof envelope.sessionState === "object"
      ? (envelope.sessionState as Record<string, unknown>)
      : null;
  if (!sessionState) {
    return providerIndependentEnvelope;
  }
  const { providerState: _providerState, ...providerIndependentState } = sessionState;
  return {
    ...providerIndependentEnvelope,
    sessionState: providerIndependentState,
  };
}

export function readInstanceId(backend: SandboxBackend | string, session: unknown): string {
  return liveProviderInstanceIdFromState(backend, (session as { state?: unknown }).state) ?? "";
}

/**
 * Whether a replacement envelope contains a provider-resumable identity. An
 * archive-only envelope is intentionally valid recovery metadata, but it is
 * never proof that the newly-created provider box can be resumed or attached.
 */
export function hasPersistableSandboxProviderIdentity(
  envelope: Record<string, unknown> | null | undefined,
  backend?: SandboxBackend | string,
): envelope is Record<string, unknown> {
  try {
    const resolvedBackend =
      backend ??
      (typeof envelope?.backendId === "string"
        ? (sandboxBackendForSdkBackendId(envelope.backendId) ?? envelope.backendId)
        : undefined);
    return resolvedBackend
      ? assertConsistentSandboxProviderIdentity(resolvedBackend, envelope) !== null
      : sandboxProviderInstanceIdFromEnvelope(envelope) !== null;
  } catch {
    return false;
  }
}
