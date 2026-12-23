import { z } from "zod";
import * as primitives from "../primitives";
import { defineSchema } from "../define-schema";
import {
  RealtimeVoiceSettings,
  SessionRealtimeModel,
  WorkspaceRealtimeVoicePatch,
} from "../voice/realtime-settings";
import { WorkspaceSessionDefaults } from "../workspaces/session-defaults";
import {
  ModelCompactionTokenThreshold,
  WorkspaceModelCompactionThresholdsPatch,
  modelCompactionThresholdForAnyIdForm,
} from "./compaction-thresholds";

/** The organization's compaction preference for one model (any of its ids), or null. */
export function organizationModelCompactionThreshold(
  defaults: Pick<OrganizationModelDefaults, "modelCompactionThresholds"> | null | undefined,
  modelId: string,
): number | null {
  const values = defaults?.modelCompactionThresholds;
  if (!values) return null;
  return modelCompactionThresholdForAnyIdForm(values, modelId);
}

/**
 * Model defaults an organization owner or admin sets once for every workspace
 * in the organization. Each workspace follows them until it sets its own
 * value; a workspace value always wins, field by field and model by model,
 * except the allowlists: those are a ceiling a workspace can only narrow.
 * Subscriptions and keys are not defaults: they stay organization resources
 * that are shared with workspaces.
 */
export const OrganizationModelDefaults = /* @__PURE__ */ defineSchema(() =>
  z.object({
    /** Model and reasoning for new chats and schedules; null leaves it automatic. */
    sessionDefaults: WorkspaceSessionDefaults.nullable(),
    /**
     * Provider allowlist for every workspace; a workspace's own policy can
     * only narrow it. Null allows every provider.
     */
    allowedProviders: z.array(z.string().min(1).max(128)).max(64).nullable(),
    /**
     * Exact model allowlist for every workspace; a workspace's own policy can
     * only narrow it. Null allows every model.
     */
    allowedModels: z.array(z.string().min(1).max(256)).max(256).nullable(),
    /**
     * True: a listed model also allows its newer versions on the same route,
     * as the catalog declares them (`modelAllowlistAllows`). Omitted by older
     * servers, which read as false.
     */
    includeNewerModels: primitives.optionalBoolean,
    /** Automatic compaction trigger by exact model id. */
    modelCompactionThresholds: z.record(z.string().min(1).max(512), ModelCompactionTokenThreshold),
    /**
     * Voice settings by realtime model id. A workspace uses its own settings
     * for a model when it has saved some, and these otherwise.
     */
    realtimeVoice: z.record(z.string().min(1).max(128), RealtimeVoiceSettings),
    /**
     * The realtime voice model new voice conversations start with in workspaces
     * without their own choice, while the person hasn't picked one; null
     * leaves it automatic.
     */
    realtimeDefaultModel: z.string().min(1).max(128).nullable(),
    /**
     * True: model pickers show only the newest version of each model for
     * people who haven't chosen for themselves. Visibility only. Omitted by
     * older servers, which read as false.
     */
    newestModelVersionsOnly: primitives.optionalBoolean,
    updatedAt: primitives.nullableString,
  }),
);

export type OrganizationModelDefaults = z.infer<typeof OrganizationModelDefaults>;

export const EMPTY_ORGANIZATION_MODEL_DEFAULTS: OrganizationModelDefaults = Object.freeze({
  sessionDefaults: null,
  allowedProviders: null,
  allowedModels: null,
  modelCompactionThresholds: Object.freeze({}) as Record<string, number>,
  realtimeVoice: Object.freeze({}) as Record<string, RealtimeVoiceSettings>,
  realtimeDefaultModel: null,
  updatedAt: null,
});

/**
 * PATCH body for organization model defaults. Each field is independent:
 * omitted keeps it, `sessionDefaults: null` makes it automatic again,
 * `modelPolicy` replaces both allowlists at once (null allows everything;
 * an omitted `includeNewerModels` keeps the saved choice),
 * compaction and voice settings merge by exact model id (null resets just
 * that model), and `realtimeDefaultModel: null` makes the voice model
 * automatic again. `newestModelVersionsOnly` sets the pickers' default.
 */
export const UpdateOrganizationModelDefaultsRequest = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      sessionDefaults: WorkspaceSessionDefaults.nullable().optional(),
      modelPolicy: z
        .object({
          allowedProviders: z.array(z.string().min(1).max(128)).max(64).nullable().optional(),
          allowedModels: z.array(z.string().min(1).max(256)).max(256).nullable().optional(),
          includeNewerModels: z.boolean().optional(),
        })
        .nullable()
        .optional(),
      modelCompactionThresholds: WorkspaceModelCompactionThresholdsPatch.optional(),
      realtimeVoice: WorkspaceRealtimeVoicePatch.optional(),
      realtimeDefaultModel: SessionRealtimeModel.nullable().optional(),
      newestModelVersionsOnly: z.boolean().optional(),
    })
    .strict(),
);

export type UpdateOrganizationModelDefaultsRequest = z.infer<
  typeof UpdateOrganizationModelDefaultsRequest
>;

/**
 * The workspace's saved voice settings for one realtime model, or null when
 * none are saved. Read leniently: a malformed entry reads as unset.
 */
export function resolveWorkspaceRealtimeVoiceSettings(
  settings: unknown,
  model: string,
): RealtimeVoiceSettings | null {
  const byModel =
    settings !== null && typeof settings === "object"
      ? (settings as { realtimeVoice?: unknown }).realtimeVoice
      : undefined;
  if (byModel === null || typeof byModel !== "object" || !Object.hasOwn(byModel, model)) {
    return null;
  }
  const parsed = RealtimeVoiceSettings.safeParse((byModel as Record<string, unknown>)[model]);
  return parsed.success && Object.keys(parsed.data).length > 0 ? parsed.data : null;
}

/**
 * The voice settings a realtime model uses in a workspace: the workspace's
 * own saved settings for it, else its organization's default for it, else
 * null (the provider's defaults).
 */
export function resolveRealtimeVoiceSettings(
  workspaceSettings: unknown,
  organizationDefaults: Pick<OrganizationModelDefaults, "realtimeVoice"> | null | undefined,
  model: string,
): RealtimeVoiceSettings | null {
  const own = resolveWorkspaceRealtimeVoiceSettings(workspaceSettings, model);
  if (own) return own;
  const byModel = organizationDefaults?.realtimeVoice;
  if (!byModel || !Object.hasOwn(byModel, model)) return null;
  const inherited = byModel[model];
  return inherited && Object.keys(inherited).length > 0 ? inherited : null;
}

/**
 * The workspace's own default realtime voice model, or null when it follows
 * its organization. Read leniently: a malformed value reads as unset.
 */
export function resolveWorkspaceRealtimeDefaultModel(settings: unknown): string | null {
  const value =
    settings !== null && typeof settings === "object"
      ? (settings as { realtimeDefaultModel?: unknown }).realtimeDefaultModel
      : undefined;
  return typeof value === "string" && value.length > 0 && value.length <= 128 ? value : null;
}
