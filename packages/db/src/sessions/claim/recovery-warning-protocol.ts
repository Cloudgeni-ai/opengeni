import { sql } from "drizzle-orm";
import { type Database, rawRows } from "../../database";

/**
 * Scope the worker-build declarations (filesystem discontinuity and agent
 * instructions protocols) to registration, including nested claims. One
 * statement reads the prior values, one sets them and one restores them.
 */
export async function withSandboxRecoveryWarningClaimProtocol<T>(
  tx: Database,
  version: 1 | 2 | 3 | 4 | undefined,
  agentInstructionsVersion: 1 | undefined,
  register: () => Promise<T>,
  orgAgentVersion?: 1,
): Promise<T> {
  const [prior] = await rawRows<{
    consent_protocol: string;
    automatic_protocol: string;
    fresh_protocol: string;
    explicit_protocol: string;
    agent_instructions_protocol: string;
    org_agent_protocol: string;
  }>(
    tx,
    sql`select
      coalesce(current_setting('opengeni.filesystem_discontinuity_protocol_v1', true), '') as consent_protocol,
      coalesce(current_setting('opengeni.filesystem_discontinuity_protocol_v2', true), '') as automatic_protocol,
      coalesce(current_setting('opengeni.filesystem_discontinuity_protocol_v3', true), '') as fresh_protocol,
      coalesce(current_setting('opengeni.filesystem_discontinuity_protocol_v4', true), '') as explicit_protocol,
      coalesce(current_setting('opengeni.agent_instructions_protocol_v1', true), '') as agent_instructions_protocol,
      coalesce(current_setting('opengeni.org_agent_protocol_v1', true), '') as org_agent_protocol`,
  );
  // Each protocol version reconstructs every earlier warning kind as well.
  await tx.execute(
    sql`select
      set_config('opengeni.filesystem_discontinuity_protocol_v1', ${version === 1 || version === 2 || version === 3 || version === 4 ? "1" : ""}, true),
      set_config('opengeni.filesystem_discontinuity_protocol_v2', ${version === 2 || version === 3 || version === 4 ? "2" : ""}, true),
      set_config('opengeni.filesystem_discontinuity_protocol_v3', ${version === 3 || version === 4 ? "3" : ""}, true),
      set_config('opengeni.filesystem_discontinuity_protocol_v4', ${version === 4 ? "4" : ""}, true),
      set_config('opengeni.agent_instructions_protocol_v1', ${agentInstructionsVersion === 1 ? "1" : ""}, true),
      set_config('opengeni.org_agent_protocol_v1', ${orgAgentVersion === 1 ? "1" : ""}, true)`,
  );
  let completed = false;
  try {
    const result = await register();
    completed = true;
    return result;
  } finally {
    const restore = tx.execute(
      sql`select
        set_config('opengeni.filesystem_discontinuity_protocol_v1', ${prior?.consent_protocol ?? ""}, true),
        set_config('opengeni.filesystem_discontinuity_protocol_v2', ${prior?.automatic_protocol ?? ""}, true),
        set_config('opengeni.filesystem_discontinuity_protocol_v3', ${prior?.fresh_protocol ?? ""}, true),
        set_config('opengeni.filesystem_discontinuity_protocol_v4', ${prior?.explicit_protocol ?? ""}, true),
        set_config('opengeni.agent_instructions_protocol_v1', ${prior?.agent_instructions_protocol ?? ""}, true),
        set_config('opengeni.org_agent_protocol_v1', ${prior?.org_agent_protocol ?? ""}, true)`,
    );
    if (completed) await restore;
    else await restore.catch(() => undefined); // Claim savepoint rolls back a rejected INSERT.
  }
}
