import { sandboxPlanLimits, type Settings } from "@opengeni/config";
import { readCardVerification, resolveSandboxComputeStanding, type Database } from "@opengeni/db";
import { errorMessage } from "@opengeni/contracts/values";

/**
 * Who may run app server code at all (docs/app-server-code.md, "Who pays"):
 * the same paid or card-verified standing sandbox compute uses, read for the
 * app's organization (whoever the run serves, a guest included).
 *
 * - An organization outside the unpaid bounds runs it: a paid plan, bought
 *   credit or a past payment, or any organization on a deployment without
 *   subscription plans.
 * - An unpaid organization (Free, not yet enrolled) runs it once it has a
 *   verified card, whether or not the card verification gate for sandboxes
 *   is on.
 * - A restricted organization never does.
 *
 * A process trusts an answer for `APP_SERVER_ADMITTED_CACHE_MS` (admitted)
 * or `APP_SERVER_REFUSED_CACHE_MS` (refused, so a card added a moment ago
 * counts soon). A failed read refuses: server code runs cost the operator,
 * and the visitor gets a retryable answer.
 */

export const APP_SERVER_ADMITTED_CACHE_MS = 30_000;
export const APP_SERVER_REFUSED_CACHE_MS = 10_000;
const CACHE_MAX_ENTRIES = 5_000;

export type AppServerStanding = "admitted" | "standing_required" | "restricted";

type AdmissionDeps = {
  db: Database;
  settings: Pick<Settings, "sandboxPlanLimitsJson" | "subscriptionPlansEnabled">;
};

const cache = new Map<string, { at: number; standing: AppServerStanding }>();

/** Forget cached answers (tests). */
export function resetAppServerStandingCache(): void {
  cache.clear();
}

/** Read an organization's standing for server code runs, uncached. */
export async function readAppServerStanding(
  deps: AdmissionDeps,
  accountId: string,
): Promise<AppServerStanding> {
  const standing = await resolveSandboxComputeStanding(deps.db, {
    accountId,
    limits: sandboxPlanLimits(deps.settings),
    actingSubjectId: null,
    subscriptionPlansEnabled: deps.settings.subscriptionPlansEnabled,
  });
  if (standing.tier === "restricted") return "restricted";
  if (!standing.bounded) return "admitted";
  return (await readCardVerification(deps.db, accountId)) ? "admitted" : "standing_required";
}

/** An organization's standing for server code runs, cached per process; "unavailable" when it can't be read. */
export async function appServerStanding(
  deps: AdmissionDeps,
  accountId: string,
  now: number = Date.now(),
): Promise<AppServerStanding | "unavailable"> {
  const cached = cache.get(accountId);
  if (cached) {
    const ttl =
      cached.standing === "admitted" ? APP_SERVER_ADMITTED_CACHE_MS : APP_SERVER_REFUSED_CACHE_MS;
    if (now - cached.at < ttl) return cached.standing;
    cache.delete(accountId);
  }
  let standing: AppServerStanding;
  try {
    standing = await readAppServerStanding(deps, accountId);
  } catch (error) {
    console.warn("[app-server] could not read an organization's standing", {
      accountId,
      error: errorMessage(error),
    });
    return "unavailable";
  }
  if (cache.size >= CACHE_MAX_ENTRIES) cache.clear();
  cache.set(accountId, { at: now, standing });
  return standing;
}
