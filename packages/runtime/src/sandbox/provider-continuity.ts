import type { SandboxBackend, SandboxProviderContinuityRecovery } from "@opengeni/contracts";
import { PROVIDER_REGISTRY } from "./providers";

export function providerContinuityRegistration(backend: SandboxBackend | string) {
  const registration = PROVIDER_REGISTRY[backend as SandboxBackend];
  return registration?.backend === backend ? registration.continuity : undefined;
}

export function sandboxProviderContinuityForState(
  backend: SandboxBackend | string,
  state: unknown,
  sourceInstanceId: string,
): SandboxProviderContinuityRecovery | null {
  const continuity = providerContinuityRegistration(backend);
  const continuityKey = continuity?.keyFromState(state) ?? null;
  if (!continuity || !continuityKey || sourceInstanceId.length === 0) return null;
  return {
    version: 1,
    backend: backend as SandboxBackend,
    kind: continuity.kind,
    sourceInstanceId,
    continuityKey,
  };
}

export function parsedEnvelopeContinuity(
  backend: SandboxBackend | string,
  envelope: Record<string, unknown> | null,
  state: unknown,
  expectedInstanceId: string,
): SandboxProviderContinuityRecovery | null {
  const recovery =
    envelope?.opengeniRecovery && typeof envelope.opengeniRecovery === "object"
      ? (envelope.opengeniRecovery as { continuity?: unknown })
      : null;
  const value = recovery?.continuity;
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const candidate = value as Partial<SandboxProviderContinuityRecovery>;
  const derived = sandboxProviderContinuityForState(backend, state, expectedInstanceId);
  return derived &&
    candidate.version === derived.version &&
    candidate.backend === derived.backend &&
    candidate.kind === derived.kind &&
    candidate.sourceInstanceId === derived.sourceInstanceId &&
    candidate.continuityKey === derived.continuityKey
    ? derived
    : null;
}

export function continuityMatchesState(
  receipt: SandboxProviderContinuityRecovery,
  state: unknown,
): boolean {
  const continuity = providerContinuityRegistration(receipt.backend);
  return (
    continuity?.kind === receipt.kind && continuity.keyFromState(state) === receipt.continuityKey
  );
}

export function preserveContinuityWorkspaceForDiscard(
  backend: SandboxBackend | string,
  requestedState: unknown,
  session: unknown,
  sessionState: unknown,
): boolean {
  const continuity = providerContinuityRegistration(backend);
  if (!continuity) return false;
  const requestedKey = continuity.keyFromState(requestedState);
  const replacementKey = continuity.keyFromState(sessionState);
  if (!requestedKey || requestedKey !== replacementKey) return false;
  continuity.preserveWorkspaceForDiscard(session, sessionState);
  return true;
}
