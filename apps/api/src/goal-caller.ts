import type { AccessGrant } from "@opengeni/contracts";
import { callerHasLimitedCredential } from "@opengeni/core";
import type { Database } from "@opengeni/db";

/**
 * Whether resuming a goal with this grant limits what the goal's own turns may
 * use. An agent resuming a goal continues work somebody else asked for, so it
 * can add the limit of the turn it acts in but never lift the goal's: it
 * answers true or undefined (leave as it is).
 */
export async function goalLimitedByCaller(
  db: Database,
  grant: AccessGrant,
): Promise<boolean | undefined> {
  if (await callerHasLimitedCredential(db, grant)) return true;
  return grant.principalKind === "agent_attempt" ? undefined : false;
}
