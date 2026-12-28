import type { AccessGrant } from "@opengeni/contracts";
import { grantFromLimitedCredential } from "@opengeni/core";
import { type Database, turnHasLimitedCredential } from "@opengeni/db";

/**
 * Whether setting or resuming a goal with this grant limits what the goal's
 * own turns may use. A chat's agent can add the limit of the turn it acts in,
 * never lift the goal's, so it answers true or undefined (leave as it is).
 */
export async function goalLimitedByCaller(
  db: Database,
  grant: AccessGrant,
): Promise<boolean | undefined> {
  if (grantFromLimitedCredential(grant)) return true;
  if (grant.principalKind !== "agent_attempt") return false;
  const turnId = grant.metadata?.["turnId"];
  return typeof turnId === "string" &&
    (await turnHasLimitedCredential(db, grant.workspaceId, turnId))
    ? true
    : undefined;
}
