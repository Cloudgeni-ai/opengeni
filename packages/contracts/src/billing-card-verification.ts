import { z } from "zod";
import * as primitives from "./primitives";

/** Turn failure and API refusal code: starting a sandbox needs a verified card. */
export const SANDBOX_CARD_REQUIRED_CODE = "sandbox_card_required";

/**
 * What the agent reads when one of its tools is refused for a missing card.
 * The chat shows the person an Add a card prompt at that step, the card is
 * verified when they return from adding it, and the chat then continues by
 * itself, so the agent only points to the prompt: it neither starts card setup
 * nor sends the person to billing settings, where a saved card does not count.
 */
export const SANDBOX_CARD_REQUIRED_AGENT_MESSAGE =
  "Sandboxes and browsers on the Free plan need a card that the organization's owner has verified, and none is verified yet. " +
  "Nothing is charged for it. This chat now shows the person an Add a card prompt at this step. " +
  "Tell them in one short, plain sentence to add a card there, then stop. " +
  "Do not start card setup yourself, do not send them to billing or payment settings (a card saved there does not count), and do not retry: " +
  "once the card is added it is verified automatically and this chat continues by itself. " +
  "Only if they say they see no prompt, tell them the organization's owner can verify a card on the Billing page.";

/**
 * The query Stripe Checkout returns to the app with after a card verification:
 * the outcome (`success` or `cancelled`), the organization and, on success,
 * the checkout session the page then confirms. `attempt` names the press that
 * started it, so the app continues only what that press asked for. The app reads it on whichever
 * page Checkout returns to; the API writes it when a caller names no return
 * page.
 */
export const CARD_VERIFICATION_RETURN_QUERY = {
  outcome: "cardVerification",
  account: "cardAccount",
  session: "cardSession",
  /** The app's own id for one Add a card press, when it set one. */
  attempt: "cardAttempt",
} as const;

/**
 * An organization's card verification (docs/signup-abuse-protection.md, "Card
 * verification"). `required`: the gate is on and this unpaid organization
 * needs a verified card before it starts a sandbox or gets Free credit.
 * `canVerify`: the caller is the organization's owner, who alone adds its card.
 * `ownCardMissing`: nothing is required of the caller only because they verified
 * a card in another organization; other members' work, and work with no acting
 * person (an API key's), still needs this organization's own. Absent from an
 * earlier API.
 */
export const BillingCardVerificationStatus = z.object({
  accountId: primitives.uuid,
  required: z.boolean(),
  verified: z.boolean(),
  canVerify: z.boolean(),
  ownCardMissing: z.boolean().optional(),
  card: z.object({ brand: z.string(), last4: z.string().regex(/^[0-9]{4}$/u) }).nullable(),
});
export type BillingCardVerificationStatus = z.infer<typeof BillingCardVerificationStatus>;

export const CreateBillingCardVerificationSessionRequest = z.strictObject({
  accountId: primitives.optionalUuid,
  idempotencyKey: primitives.uuid,
  /** Stripe replaces `{CHECKOUT_SESSION_ID}` in it with the session id. */
  successUrl: z.string().url().optional(),
  cancelUrl: z.string().url().optional(),
});
export type CreateBillingCardVerificationSessionRequest = z.infer<
  typeof CreateBillingCardVerificationSessionRequest
>;
export const CreateBillingCardVerificationSessionResponse = z.object({ url: z.string().url() });
export type CreateBillingCardVerificationSessionResponse = z.infer<
  typeof CreateBillingCardVerificationSessionResponse
>;

export const ConfirmBillingCardVerificationRequest = z.strictObject({
  accountId: primitives.optionalUuid,
  checkoutSessionId: z.string().regex(/^cs_[A-Za-z0-9_]{1,250}$/u),
});
export type ConfirmBillingCardVerificationRequest = z.infer<
  typeof ConfirmBillingCardVerificationRequest
>;

/**
 * Whether the HTTP answer to a confirmation settles that checkout. An
 * answered 2xx does, and so does a refusal another try cannot change: the
 * card was rejected (409), or the request was wrong or not allowed (another
 * 4xx). No answer at all, a timeout (408), a rate limit (429) and a server
 * failure (5xx) settle nothing: the same checkout is confirmed again. The
 * confirm route and the page that calls it both follow this rule.
 */
export function cardVerificationConfirmationSettled(status: number | undefined): boolean {
  if (status === undefined) return false;
  if (status >= 200 && status < 300) return true;
  return status >= 400 && status < 500 && status !== 408 && status !== 429;
}
