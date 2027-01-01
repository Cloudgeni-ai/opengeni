import * as primitives from "./primitives";
import { defineSchema } from "./define-schema";
import { z } from "zod";
import { ModelAccountUsageSnapshot } from "./model-account-choice";
import { SubscriptionAccountSummary, SubscriptionPoolSettings } from "./subscription-account-pools";

/** A personal Cursor account. Its sign-in ends at `expiresAt` and never renews by itself. */
export const CursorAccount = /* @__PURE__ */ defineSchema(() =>
  SubscriptionAccountSummary.extend({
    /**
     * What is used of the month, from an undocumented address that can stop
     * answering, and the limit Cursor reported when it refused work.
     */
    usage: ModelAccountUsageSnapshot.nullable(),
    models: z.array(
      z
        .object({
          id: primitives.nonEmptyString,
          label: primitives.nonEmptyString,
          /** When this model can be used again after its allowance ran out. */
          limitedUntil: z.string().datetime().optional(),
        })
        .strict(),
    ),
  }),
);
export type CursorAccount = z.infer<typeof CursorAccount>;

export const CursorAccountsResponse = /* @__PURE__ */ defineSchema(() =>
  z.object({
    accounts: z.array(CursorAccount),
    activeAccountId: primitives.nullableUuid,
    source: z.literal("user"),
    organizationId: primitives.uuid,
    settings: SubscriptionPoolSettings,
  }),
);
export type CursorAccountsResponse = z.infer<typeof CursorAccountsResponse>;
