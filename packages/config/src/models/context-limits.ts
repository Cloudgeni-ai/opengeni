import {
  type ModelCompactionPolicy,
  type OrganizationModelDefaults,
  organizationModelCompactionThreshold,
  workspaceModelCompactionThreshold,
} from "@opengeni/contracts";
import type { Settings } from "../settings/schema";
import type { ModelExecutionLimitsV1 } from "./capabilities";
import type { ConfiguredModel } from "./configured-model";

export function resolvedExecutionLimits(
  settings: Settings,
  model: {
    contextWindowTokens?: number | undefined;
    effectiveContextWindowTokens?: number | undefined;
    autoCompactTokenLimit?: number | undefined;
    toolOutputTruncationTokens?: number | undefined;
  },
): ModelExecutionLimitsV1 {
  return {
    contextWindowTokens: model.contextWindowTokens ?? settings.contextWindowTokens,
    effectiveContextWindowTokens:
      model.effectiveContextWindowTokens ?? settings.contextEffectiveWindowTokens ?? null,
    autoCompactTokenLimit:
      model.autoCompactTokenLimit ?? settings.contextAutoCompactThresholdTokens ?? null,
    toolOutputTruncationTokens:
      model.toolOutputTruncationTokens ?? settings.modelToolOutputTruncationTokens ?? null,
  };
}

/**
 * Usable input-token budget: an explicit model-catalog effective window when
 * available, otherwise the deployment window minus its output reserve.
 */
export function contextInputBudgetTokens(
  settings: Pick<
    Settings,
    "contextWindowTokens" | "contextEffectiveWindowTokens" | "contextReservedOutputTokens"
  >,
): number {
  if (settings.contextEffectiveWindowTokens !== undefined) {
    return Math.min(settings.contextWindowTokens, settings.contextEffectiveWindowTokens);
  }
  return Math.max(0, settings.contextWindowTokens - settings.contextReservedOutputTokens);
}

/**
 * Apply the resolved provider/model's context policy to one turn. Registry
 * metadata is authoritative when present; deployment defaults remain the
 * fallback for models that do not declare their own limits.
 */
export function settingsWithResolvedModelContext(
  settings: Settings,
  model: Pick<
    ConfiguredModel,
    | "contextWindowTokens"
    | "effectiveContextWindowTokens"
    | "autoCompactTokenLimit"
    | "toolOutputTruncationTokens"
  > & { id?: string },
  workspaceSettings?: unknown,
  organizationDefaults?: Pick<OrganizationModelDefaults, "modelCompactionThresholds"> | null,
): Settings {
  const contextWindowTokens = model.contextWindowTokens ?? settings.contextWindowTokens;
  const resolved = {
    ...settings,
    contextWindowTokens,
    ...(model.effectiveContextWindowTokens === undefined
      ? {}
      : {
          contextEffectiveWindowTokens: Math.min(
            contextWindowTokens,
            model.effectiveContextWindowTokens,
          ),
        }),
    ...(model.autoCompactTokenLimit === undefined
      ? {}
      : { contextAutoCompactThresholdTokens: model.autoCompactTokenLimit }),
    ...(model.toolOutputTruncationTokens === undefined
      ? {}
      : { modelToolOutputTruncationTokens: model.toolOutputTruncationTokens }),
  };
  if (workspaceSettings === undefined || !model.id) return resolved;
  return {
    ...resolved,
    contextAutoCompactThresholdTokens: workspaceModelCompactionPolicy(
      settings,
      { ...model, id: model.id },
      workspaceSettings,
      organizationDefaults,
    ).effectiveTokens,
  };
}

/**
 * One policy projection for settings UI and all model-facing worker paths.
 * The workspace's own preference wins, then the organization's default for
 * the model, then the model's own default.
 */
export function workspaceModelCompactionPolicy(
  settings: Settings,
  model: Pick<
    ConfiguredModel,
    "id" | "contextWindowTokens" | "effectiveContextWindowTokens" | "autoCompactTokenLimit"
  >,
  workspaceSettings: unknown,
  organizationDefaults?: Pick<OrganizationModelDefaults, "modelCompactionThresholds"> | null,
): ModelCompactionPolicy {
  const resolved = settingsWithResolvedModelContext(settings, model);
  const maximumTokens = Math.max(
    0,
    Math.floor(Math.min(resolved.contextWindowTokens * 0.9, contextInputBudgetTokens(resolved))),
  );
  const minimumTokens = Math.min(16_000, maximumTokens);
  // Preserve deployment defaults below the UI's custom minimum. A new
  // preference must not silently raise an existing operator-set trigger.
  const clamp = (value: number) => Math.max(0, Math.min(maximumTokens, Math.floor(value)));
  const defaultTokens = clamp(
    resolved.contextAutoCompactThresholdTokens ??
      resolved.contextWindowTokens *
        Math.max(0.3, Math.min(0.9, resolved.contextCompactionThresholdRatio)),
  );
  const overrideTokens = workspaceModelCompactionThreshold(workspaceSettings, model.id);
  const organizationTokens = organizationModelCompactionThreshold(organizationDefaults, model.id);
  return {
    defaultTokens,
    overrideTokens,
    organizationTokens,
    effectiveTokens: clamp(overrideTokens ?? organizationTokens ?? defaultTokens),
    minimumTokens,
    maximumTokens,
  };
}
