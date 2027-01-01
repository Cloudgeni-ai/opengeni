import { z } from "zod";
import * as primitives from "../primitives";
import { modelLogoUrl } from "../model-display";
import { ClientModelResidencyV1 } from "../model-residency";
import { ReasoningEffort } from "../reasoning-effort";
import {
  ModelBillingAttributionV1,
  ModelCapabilitiesV1,
  ModelCostClassV1,
  ModelCredentialSourceV1,
  defineModelContractSchema,
} from "./capabilities";
import { ModelCompactionPolicy } from "./compaction-thresholds";
import { ModelPricingScheduleV1 } from "./pricing";

/**
 * A single host-exposed model + the provider that serves it, as surfaced to
 * clients (SDK + React composer) by GET /v1/config/client. The wire `api`
 * ("responses" | "chat") lets a client reason about provider capabilities; the
 * provider id/label drive the picker's grouping. This mirrors the runtime's
 * ConfiguredModel (packages/config) projected to the client-safe fields.
 */
export const ClientModel = /* @__PURE__ */ defineModelContractSchema(() =>
  z.object({
    id: primitives.string,
    label: primitives.string,
    /** Optional curated compact label for dense UI (e.g. mobile composer). */
    shortLabel: z.string().min(1).max(64).optional(),
    logoUrl: primitives.string
      .refine((value) => modelLogoUrl({ id: "", logoUrl: value }) !== null)
      .optional(),
    provider: primitives.string, // provider id
    providerLabel: primitives.string,
    api: z.enum(["responses", "chat", "anthropic-messages"]),
    source: z
      .enum([
        "opengeni",
        "codex",
        "supergrok",
        "antigravity",
        "cursor",
        "workspace_gateway",
        "openrouter",
      ])
      .optional(),
    contextWindowTokens: z.number().int().positive().optional(),
    // Additive normalized definition metadata. Optional so older server payloads
    // remain parseable; current servers project the complete V1 set.
    schemaVersion: z.literal(1).optional(),
    aliases: z.array(primitives.string).optional(),
    deployment: z
      .object({
        upstreamModelId: primitives.nonEmptyString,
        wireApi: z.enum(["responses", "chat", "anthropic-messages"]),
      })
      .optional(),
    executionLimits: z
      .object({
        contextWindowTokens: z.number().int().positive().nullable(),
        effectiveContextWindowTokens: z.number().int().positive().nullable(),
        autoCompactTokenLimit: z.number().int().positive().nullable(),
        toolOutputTruncationTokens: z.number().int().positive().nullable(),
      })
      .optional(),
    credentialSource: ModelCredentialSourceV1.optional(),
    billing: ModelBillingAttributionV1.optional(),
    cost: ModelCostClassV1.optional(),
    capabilities: ModelCapabilitiesV1.optional(),
    pricing: ModelPricingScheduleV1.optional(),
    /** Transient health/readiness hint; membership in config models determines admission. */
    availability: z.lazy(() => ModelAvailabilityV1).optional(),
    definitionVersion: primitives.string.regex(/^sha256:[a-f0-9]{64}$/u).optional(),
    /** Where this route processes data, and how that is known. Absent means unknown, never EU. */
    residency: ClientModelResidencyV1.optional(),
  }),
);

export type ClientModel = z.infer<typeof ClientModel>;

export const ModelCredentialReadinessV1 = /* @__PURE__ */ defineModelContractSchema(() =>
  z
    .object({
      status: z.enum(["ready", "not_ready", "error"]),
      reason: z
        .enum([
          "missing_credential",
          "needs_reauth",
          "prerequisites_missing",
          "resolver_error",
          "observation_stale",
        ])
        .nullable(),
      basis: z.enum(["configuration", "connection", "resolver"]),
      checkedAt: z.string().datetime().nullable(),
    })
    .strict()
    .superRefine((readiness, context) => {
      if ((readiness.status === "ready") !== (readiness.reason === null)) {
        context.addIssue({
          code: "custom",
          path: ["reason"],
          message: "ready credential state requires no reason; non-ready state requires a reason",
        });
      }
      if ((readiness.status === "error") !== (readiness.reason === "resolver_error")) {
        context.addIssue({
          code: "custom",
          path: ["reason"],
          message:
            "credential errors require resolver_error and resolver_error requires error status",
        });
      }
      if (
        readiness.basis === "resolver" &&
        readiness.status === "ready" &&
        readiness.checkedAt === null
      ) {
        context.addIssue({
          code: "custom",
          path: ["checkedAt"],
          message: "resolver readiness requires an observation timestamp",
        });
      }
      if (readiness.reason === "observation_stale" && readiness.checkedAt === null) {
        context.addIssue({
          code: "custom",
          path: ["checkedAt"],
          message: "a stale observation requires its observation timestamp",
        });
      }
    }),
);

export type ModelCredentialReadinessV1 = z.infer<typeof ModelCredentialReadinessV1>;

export const ModelAvailabilityV1 = /* @__PURE__ */ defineModelContractSchema(() =>
  z.object({
    status: z.enum(["available", "unavailable", "degraded", "unknown"]),
    selectable: primitives.boolean,
    reason: z
      .enum([
        "missing_credential",
        "needs_reauth",
        "credential_not_ready",
        "not_entitled",
        "provider_unhealthy",
        "policy_blocked",
        "unsupported",
        // The workspace turned Opengeni credits off and this model spends them.
        "credits_disabled",
        // The workspace is EU-only and this model's route is not EU.
        "region_restricted",
      ])
      .nullable(),
    checkedAt: z.string().datetime().nullable(),
  }),
);

export type ModelAvailabilityV1 = z.infer<typeof ModelAvailabilityV1>;

/**
 * The plan an organization needs before its own subscriptions (Codex, Claude,
 * SuperGrok) run, read from the plan catalog: its key, name and monthly price
 * in USD micros (null when custom-priced).
 */
export const OwnSubscriptionPlanV1 = /* @__PURE__ */ defineModelContractSchema(() =>
  z.object({
    key: primitives.nonEmptyString,
    label: primitives.nonEmptyString,
    monthlyPriceMicros: z.number().int().nonnegative().nullable(),
  }),
);

export type OwnSubscriptionPlanV1 = z.infer<typeof OwnSubscriptionPlanV1>;

export const WorkspaceModelCatalogModel = /* @__PURE__ */ defineModelContractSchema(() =>
  ClientModel.extend({
    credentialReadiness: ModelCredentialReadinessV1,
    /** Current funding status, without exposing the organization's balance. */
    creditFunding: z.enum(["promotional", "general", "unavailable"]).optional(),
    /**
     * Set on the person's own subscription models while the organization's
     * plan doesn't include them: the plan they need. Sends with the model
     * are refused until then; omitted when it can run.
     */
    requiredPlan: OwnSubscriptionPlanV1.optional(),
    /**
     * Exact verdict of the policy the workspace runs with (its own lists
     * within its organization's, and its credit switch), without exposing
     * provider identity.
     */
    policyAllowed: primitives.optionalBoolean,
    /**
     * False when the organization's allowlist, the ceiling a workspace's own
     * list can't widen, excludes the model. Omitted when the organization
     * allows every model. Ignores the workspace's credit switch.
     */
    organizationAllowed: primitives.optionalBoolean,
    /**
     * The older models on the same route that this model is a newer version
     * of, nearest first, as the catalog declares them. A model list that
     * includes newer models and lists one of them allows this model too
     * (`modelAllowlistAllows`). Omitted when none.
     */
    newerVersionOf: z.array(primitives.string).optional(),
    /** Workspace preference, separate from immutable model execution limits. */
    compactionPolicy: ModelCompactionPolicy.optional(),
    availability: ModelAvailabilityV1,
  }),
);

export type WorkspaceModelCatalogModel = z.infer<typeof WorkspaceModelCatalogModel>;

/**
 * Why a new chat or scheduled task without an explicit model gets its default:
 * a saved workspace default, the organization's default the workspace follows,
 * the first usable connected subscription model, the configured Opengeni
 * credits model while the organization holds a credit balance, or the
 * deployment default.
 */
export const DefaultModelSelectionSource = /* @__PURE__ */ defineModelContractSchema(() =>
  z.enum(["workspace", "organization", "subscription", "credits", "deployment"]),
);

export type DefaultModelSelectionSource = z.infer<typeof DefaultModelSelectionSource>;

export const DefaultModelSelection = /* @__PURE__ */ defineModelContractSchema(() =>
  z.object({
    model: primitives.nonEmptyString,
    reasoningEffort: ReasoningEffort,
    source: DefaultModelSelectionSource,
  }),
);

export type DefaultModelSelection = z.infer<typeof DefaultModelSelection>;

export const WorkspaceModelCatalogResponse = /* @__PURE__ */ defineModelContractSchema(() =>
  z.object({
    models: z.array(WorkspaceModelCatalogModel),
    /** Default for new chats and scheduled tasks that name no model. */
    defaultSelection: DefaultModelSelection.optional(),
    /**
     * The default this workspace would use once its organization holds an
     * Opengeni credit balance. Null when this deployment does not bill
     * credits.
     */
    creditsSelection: DefaultModelSelection.nullable().optional(),
    /**
     * Present while the organization's plan doesn't include its own
     * subscriptions: the plan that does. Connecting one still works; using
     * it waits for that plan. Omitted when they can run or no plan is sold.
     */
    ownSubscriptionPlan: OwnSubscriptionPlanV1.optional(),
    /**
     * Whether model pickers show only the newest version of each model for
     * the caller: their own choice, else their organization's default.
     * Pickers then leave out a model while a newer version of it
     * (`newerVersionOf`) can be chosen, keeping the current choice.
     * Visibility only. Omitted by older servers, which read as false.
     */
    newestModelVersionsOnly: primitives.optionalBoolean,
  }),
);

export type WorkspaceModelCatalogResponse = z.infer<typeof WorkspaceModelCatalogResponse>;

/**
 * The signed-in person's own model picker choice, the same in every
 * organization: `newestModelVersionsOnly` true or false, or null to follow
 * their organization's default.
 */
export const ModelPickerPreferences = /* @__PURE__ */ defineModelContractSchema(() =>
  z.object({ newestModelVersionsOnly: z.boolean().nullable() }),
);

export type ModelPickerPreferences = z.infer<typeof ModelPickerPreferences>;

export const UpdateModelPickerPreferencesRequest = /* @__PURE__ */ defineModelContractSchema(() =>
  z.object({ newestModelVersionsOnly: z.boolean().nullable() }).strict(),
);

export type UpdateModelPickerPreferencesRequest = z.infer<
  typeof UpdateModelPickerPreferencesRequest
>;
