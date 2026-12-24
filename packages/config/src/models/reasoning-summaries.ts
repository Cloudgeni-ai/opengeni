import type { LatencyMode } from "@opengeni/contracts";
import { z } from "zod";
import { DEFAULT_REASONING_SUMMARIES } from "../defaults";

/**
 * The Responses `reasoning.summary` Opengeni requests on a route it has
 * verified. `none` omits the field, so the provider writes no summary.
 */
export const ReasoningSummaryRequest = z.enum(["auto", "detailed", "none"]);

export type ReasoningSummaryRequest = z.infer<typeof ReasoningSummaryRequest>;

/**
 * Routes whose summary Opengeni chooses: the Codex subscription for every model,
 * and direct OpenAI and the Azure OpenAI wire for GPT-5 and later reasoning models.
 * Every other route and model keeps the runtime default (`detailed`).
 */
export type ReasoningSummaryRoute = "codex" | "openai" | "azure";

export type ReasoningSummaries = Record<
  ReasoningSummaryRoute,
  Record<LatencyMode, ReasoningSummaryRequest>
>;

function reasoningSummaryTiers(defaults: Record<LatencyMode, ReasoningSummaryRequest>) {
  return z
    .object({
      standard: ReasoningSummaryRequest.default(defaults.standard),
      priority: ReasoningSummaryRequest.default(defaults.priority),
      fast: ReasoningSummaryRequest.default(defaults.fast),
      ultrafast: ReasoningSummaryRequest.default(defaults.ultrafast),
    })
    .strict()
    .prefault({});
}

/**
 * OPENGENI_REASONING_SUMMARY_JSON: `{"<route>": {"<latency mode>": "auto" |
 * "detailed" | "none"}}`. Each given cell replaces its default; unknown routes
 * or modes are rejected.
 */
export const EnvReasoningSummaries = z.preprocess(
  (value) => {
    if (typeof value !== "string") return value;
    const source = value.trim();
    if (!source) return undefined;
    try {
      return JSON.parse(source);
    } catch {
      return value;
    }
  },
  z
    .object({
      codex: reasoningSummaryTiers(DEFAULT_REASONING_SUMMARIES.codex),
      openai: reasoningSummaryTiers(DEFAULT_REASONING_SUMMARIES.openai),
      azure: reasoningSummaryTiers(DEFAULT_REASONING_SUMMARIES.azure),
    })
    .strict()
    .prefault({}),
);
