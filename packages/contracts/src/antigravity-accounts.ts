import * as primitives from "./primitives";
import { defineSchema } from "./define-schema";
import { z } from "zod";
import { ModelAccountUsageSnapshot } from "./model-account-choice";
import { ReasoningEffort } from "./reasoning-effort";
import { SubscriptionAccountSummary, SubscriptionPoolSettings } from "./subscription-account-pools";

/**
 * One Google Antigravity (Gemini) model the account can use: one model per
 * family, with the thinking levels the account was verified for as its
 * reasoning efforts (as every other reasoning model is chosen).
 */
export const AntigravityAccountModel = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      id: primitives.nonEmptyString,
      label: primitives.nonEmptyString,
      efforts: z.array(ReasoningEffort),
      defaultEffort: ReasoningEffort.nullable(),
    })
    .strict(),
);
export type AntigravityAccountModel = z.infer<typeof AntigravityAccountModel>;

/** A personal Google Antigravity account, with its last usage reading and models. */
export const AntigravityAccount = /* @__PURE__ */ defineSchema(() =>
  SubscriptionAccountSummary.extend({
    /**
     * The Gemini 5-hour and weekly limits from the last quota summary a turn
     * read; null before the first turn. Absent from older servers.
     */
    usage: ModelAccountUsageSnapshot.nullable().optional(),
    /** Absent from older servers. */
    models: z.array(AntigravityAccountModel).optional(),
  }),
);
export type AntigravityAccount = z.infer<typeof AntigravityAccount>;

export const AntigravityAccountsResponse = /* @__PURE__ */ defineSchema(() =>
  z.object({
    accounts: z.array(AntigravityAccount),
    activeAccountId: primitives.nullableUuid,
    source: z.literal("user"),
    organizationId: primitives.uuid,
    settings: SubscriptionPoolSettings,
  }),
);
export type AntigravityAccountsResponse = z.infer<typeof AntigravityAccountsResponse>;
