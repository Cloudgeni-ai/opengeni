import { z } from "zod";
import * as primitives from "../primitives";
import { claudeSubscriptionModelIdForms } from "../claude-subscription-model-ids";
import { defineSchema } from "../define-schema";

export const ModelCompactionTokenThreshold = /* @__PURE__ */ defineSchema(() =>
  z.number().int().min(16_000).max(2_147_483_647),
);

/** Independent exact product-model patches. Null resets just that model. */
export const WorkspaceModelCompactionThresholdsPatch = /* @__PURE__ */ defineSchema(() =>
  z
    .unknown()
    .refine(
      (value) =>
        !value ||
        typeof value !== "object" ||
        !Object.keys(value).some((key) => ["__proto__", "constructor", "prototype"].includes(key)),
      "Invalid model ID",
    )
    .pipe(
      z
        .record(
          z
            .string()
            .min(1)
            .max(512)
            .refine((key) => !["__proto__", "constructor", "prototype"].includes(key)),
          ModelCompactionTokenThreshold.nullable(),
        )
        .refine(
          (value) => Object.keys(value).length <= 256,
          "At most 256 model preferences per patch",
        ),
    ),
);

export const ModelCompactionPolicy = /* @__PURE__ */ defineSchema(() =>
  z.object({
    defaultTokens: primitives.nonnegativeInteger,
    /** This scope's own preference; null follows the inherited value or the model default. */
    overrideTokens: ModelCompactionTokenThreshold.nullable(),
    /**
     * The organization's preference a workspace follows while it sets none of
     * its own. Absent or null on an organization-scope projection.
     */
    organizationTokens: ModelCompactionTokenThreshold.nullable().optional(),
    effectiveTokens: primitives.nonnegativeInteger,
    minimumTokens: primitives.nonnegativeInteger,
    maximumTokens: primitives.nonnegativeInteger,
  }),
);

export type ModelCompactionPolicy = z.infer<typeof ModelCompactionPolicy>;

/** Read one preference leniently; bad/newer fields cannot reset unrelated settings. */
export function workspaceModelCompactionThreshold(
  settings: unknown,
  modelId: string,
): number | null {
  if (!settings || typeof settings !== "object" || Array.isArray(settings)) return null;
  const values = (settings as Record<string, unknown>).modelCompactionThresholds;
  if (!values || typeof values !== "object" || Array.isArray(values)) return null;
  return modelCompactionThresholdForAnyIdForm(values as Record<string, unknown>, modelId);
}

/**
 * The preference stored for a model under any of its ids. A Claude
 * subscription model has three id forms (`claudeSubscriptionModelIdForms`):
 * the catalog may list it under one while a turn resolves it under another,
 * and the preference must apply to both. If more than one form has a value,
 * the lower one wins, so the model compacts no later than either asked.
 * Every other model has exactly one id.
 */
export function modelCompactionThresholdForAnyIdForm(
  values: Record<string, unknown>,
  modelId: string,
): number | null {
  let lowest: number | null = null;
  for (const id of claudeSubscriptionModelIdForms(modelId)) {
    if (!Object.hasOwn(values, id)) continue;
    const parsed = ModelCompactionTokenThreshold.safeParse(values[id]);
    if (parsed.success && (lowest === null || parsed.data < lowest)) lowest = parsed.data;
  }
  return lowest;
}

/**
 * A parsed compaction-preference patch that keeps one stored key per model:
 * setting or resetting a model also removes the value stored under its other
 * id forms, so a reset cannot leave an older form's value in force. Keys the
 * patch names itself keep their own value.
 */
export function modelCompactionThresholdsPatchForEveryIdForm(
  patch: Record<string, number | null>,
): Record<string, number | null> {
  const expanded: Record<string, number | null> = { ...patch };
  for (const modelId of Object.keys(patch)) {
    for (const form of claudeSubscriptionModelIdForms(modelId)) {
      if (!Object.hasOwn(patch, form)) expanded[form] = null;
    }
  }
  return expanded;
}
