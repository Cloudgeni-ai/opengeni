import { CODEX_PROVIDER_ID } from "@opengeni/codex";
import { type Settings, getSettings } from "@opengeni/config";
import type { CodexAccountStatus } from "@opengeni/db";
import { codexCatalogModels } from "../codex-connect-models";

/**
 * Derive the two distinct cached worker-readiness meanings exposed by the
 * status route. `poolReady` means at least one effective-pool account passes
 * the worker's cached admission predicate. `workerRoutable` additionally
 * honors rotation-off's active-pointer-only rule; it says nothing about a
 * session-specific manual pin.
 */
export function codexWorkerReadiness(input: {
  effectiveSource: "workspace" | "organization" | "disabled";
  rotationEnabled: boolean;
  activeCredentialId: string | null;
  accounts: ReadonlyArray<
    Pick<
      CodexAccountStatus,
      | "id"
      | "status"
      | "allocatorEnabled"
      | "primaryUsedPercent"
      | "primaryResetAt"
      | "secondaryUsedPercent"
      | "secondaryResetAt"
      | "exhaustedUntil"
    >
  >;
  now: Date;
}): { poolReady: boolean; workerRoutable: boolean } {
  if (input.effectiveSource === "disabled") {
    return { poolReady: false, workerRoutable: false };
  }
  const windowUsed = (used: number | null, resetAt: Date | null): number =>
    resetAt !== null && resetAt.getTime() <= input.now.getTime() ? 0 : (used ?? 0);
  const eligible = (account: (typeof input.accounts)[number]): boolean =>
    account.status === "active" &&
    account.allocatorEnabled &&
    (account.exhaustedUntil === null || account.exhaustedUntil.getTime() <= input.now.getTime()) &&
    Math.max(
      windowUsed(account.primaryUsedPercent, account.primaryResetAt),
      windowUsed(account.secondaryUsedPercent, account.secondaryResetAt),
    ) < 100;
  const poolReady = input.accounts.some(eligible);
  const activePointerReady = input.accounts.some(
    (account) => account.id === input.activeCredentialId && eligible(account),
  );
  return {
    poolReady,
    workerRoutable: input.rotationEnabled ? poolReady : activePointerReady,
  };
}

export function codexModelsForPicker(
  settings: Settings = getSettings(),
  supportedSlugs?: readonly string[],
): Array<{
  id: string;
  label: string;
  provider: string;
  providerLabel: string;
  api: "responses";
}> {
  return codexCatalogModels(settings, supportedSlugs).map((model) => ({
    id: model.id,
    label: model.label,
    provider: CODEX_PROVIDER_ID,
    providerLabel: CODEX_PROVIDER_LABEL,
    api: "responses" as const,
  }));
}

// The picker surfaces codex models under their own "no credits" provider group so
// they read distinctly from the platform provider's same-named model.
export const CODEX_PROVIDER_LABEL = "Codex subscription · no credits";
