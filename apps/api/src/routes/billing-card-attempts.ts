import { createHmac } from "node:crypto";
import type { ApiRouteDeps } from "@opengeni/core";
import type { Database } from "@opengeni/db";
import { sql } from "drizzle-orm";
import type { Context } from "hono";
import type Stripe from "stripe";
import { consumeManagedAuthEmailThrottle } from "../auth/managed-auth-rate-limits";
import { ApiHttpError } from "../http/api-error";
import {
  trustedRequestSourceRateLimitKey,
  UNKNOWN_REQUEST_SOURCE_ADDRESS,
} from "../http/request-source";
import { stripeId } from "../billing-receipts";

/**
 * Card verification must not tell someone whether a stolen card works
 * (docs/signup-abuse-protection.md, "Card verification"). Within a day an
 * organization, and a person across all their organizations, may start or fail
 * this many times together, and all of a network's failures are bounded.
 * A network only counts failures, so people who share an address never stop
 * each other by adding working cards.
 */
export const CARD_ATTEMPT_LIMITS = {
  windowSeconds: 24 * 60 * 60,
  organization: 15,
  person: 15,
  networkFailures: 60,
} as const;

export const CARD_VERIFICATION_METADATA = "opengeni_card_verification";
/** Keyed hash of the network that started the checkout, on its SetupIntent:
 * Stripe reports a failed card without the person's request. */
export const CARD_ATTEMPT_NETWORK_METADATA = "opengeni_setup_network";
const networkHash = /^[0-9a-f]{64}$/u;

const attemptKey = (kind: "organization" | "person" | "network", id: string) =>
  `opengeni:card-attempts:v1:${kind}:${id}`;

/** Null when the source is unknown (an agent acting for the person, or a
 * deployment without a transport address) or no secret can key the hash. */
export function cardAttemptNetwork(c: Context, deps: ApiRouteDeps): string | null {
  const secret = deps.settings.betterAuthSecret;
  const source = trustedRequestSourceRateLimitKey(c, deps.settings);
  if (!secret || source === UNKNOWN_REQUEST_SOURCE_ADDRESS) return null;
  return createHmac("sha256", secret)
    .update(`opengeni:card-attempts:network:v1\n${source}`)
    .digest("hex");
}

async function count(deps: ApiRouteDeps, key: string, max: number) {
  return await consumeManagedAuthEmailThrottle(deps.db, {
    key,
    windowSeconds: CARD_ATTEMPT_LIMITS.windowSeconds,
    max,
  });
}

/** Seconds until the network may try again, or null while it may. */
async function networkRefusedFor(
  db: Pick<Database, "execute">,
  network: string,
): Promise<number | null> {
  const result = await db.execute(sql`
    select ceil((last_request - extract(epoch from clock_timestamp()) * 1000) / 1000.0)::integer
        as seconds
      from auth_rate_limits
      where key = ${attemptKey("network", network)} and count >= ${CARD_ATTEMPT_LIMITS.networkFailures}
        and last_request > extract(epoch from clock_timestamp()) * 1000`);
  const rows = (Array.isArray(result) ? result : (result as { rows?: unknown[] }).rows) as
    | Array<{ seconds: number | string }>
    | undefined;
  return rows?.[0] ? Math.max(1, Number(rows[0].seconds)) : null;
}

/** Counts one started card checkout, or refuses it with a 429. */
export async function admitCardAttempt(
  deps: ApiRouteDeps,
  input: { accountId: string; subjectId: string; network: string | null },
): Promise<void> {
  const refusals = input.network ? [await networkRefusedFor(deps.db, input.network)] : [];
  if (refusals[0] == null) {
    for (const [kind, id] of [
      ["organization", input.accountId],
      ["person", input.subjectId],
    ] as const) {
      const used = await count(deps, attemptKey(kind, id), CARD_ATTEMPT_LIMITS[kind]);
      if (!used.allowed) refusals.push(used.retryAfterSeconds);
    }
  }
  const wait = Math.max(0, ...refusals.map((seconds) => seconds ?? 0));
  if (wait === 0) return;
  throw new ApiHttpError(429, {
    code: "limit_exceeded",
    message:
      "Too many attempts to add a card today. Try again tomorrow, or contact support if your card should work.",
    retryable: true,
    details: { retryAfterSeconds: wait },
  });
}

/**
 * A card failed in a card verification checkout (`setup_intent.setup_failed`).
 * Once a limit is spent, the customer's open card checkouts are closed: the
 * page would otherwise keep accepting other cards. Returns false for a
 * SetupIntent of anything else.
 */
export async function handleFailedCardAttempt(
  deps: ApiRouteDeps,
  stripe: Stripe,
  setup: Stripe.SetupIntent,
): Promise<boolean> {
  if (setup.metadata?.[CARD_VERIFICATION_METADATA] !== "1") return false;
  const accountId = setup.metadata.opengeni_account_id;
  const subjectId = setup.metadata.opengeni_setup_subject;
  const network = setup.metadata[CARD_ATTEMPT_NETWORK_METADATA];
  const spent: boolean[] = [];
  // At the limit, not above it: the failure that reaches it is the last one.
  const failed = async (kind: "organization" | "person" | "network", id: string, max: number) => {
    spent.push(!(await count(deps, attemptKey(kind, id), max - 1)).allowed);
  };
  if (accountId) await failed("organization", accountId, CARD_ATTEMPT_LIMITS.organization);
  if (subjectId) await failed("person", subjectId, CARD_ATTEMPT_LIMITS.person);
  if (network && networkHash.test(network))
    await failed("network", network, CARD_ATTEMPT_LIMITS.networkFailures);
  const customer = stripeId(setup.customer);
  if (!spent.includes(true) || !customer) return true;
  const open = await stripe.checkout.sessions.list({ customer, status: "open", limit: 100 });
  for (const session of open.data) {
    if (session.metadata?.[CARD_VERIFICATION_METADATA] !== "1") continue;
    await stripe.checkout.sessions.expire(session.id);
  }
  return true;
}
