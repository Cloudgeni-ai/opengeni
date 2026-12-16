import {
  AGENT_CLOUD_IDENTITY_CLOUDS,
  type AgentCloudIdentities,
  type AgentCloudIdentityChoice,
} from "@opengeni/contracts";
import { listWorkspaceAwsRoles, listWorkspaceCloudIdentities, type Database } from "@opengeni/db";

const CLOUD_LABELS = { aws: "AWS", azure: "Azure", gcp: "Google Cloud" } as const;

/**
 * The agent's cloud identity choices as saved: each must be an identity of
 * that cloud in the agent's workspace. A choice the agent already had stays
 * even if its identity is gone (its chats then use the default), so a save
 * that changes something else never fails on it. Returns the problem when a
 * new choice names no such identity.
 */
export async function agentCloudIdentitiesForSave(
  db: Database,
  home: { accountId: string; workspaceId: string },
  requested: AgentCloudIdentities,
  current: AgentCloudIdentities,
): Promise<{ cloudIdentities: AgentCloudIdentities } | { problem: string }> {
  const changed = AGENT_CLOUD_IDENTITY_CLOUDS.filter(
    (cloud) => requested[cloud] && requested[cloud] !== current[cloud],
  );
  if (changed.length === 0) return { cloudIdentities: requested };
  const [roles, identities] = await Promise.all([
    changed.includes("aws") ? listWorkspaceAwsRoles(db, home) : Promise.resolve([]),
    changed.some((cloud) => cloud !== "aws")
      ? listWorkspaceCloudIdentities(db, home)
      : Promise.resolve([]),
  ]);
  for (const cloud of changed) {
    const id = requested[cloud];
    const exists =
      cloud === "aws"
        ? roles.some((role) => role.id === id)
        : identities.some((identity) => identity.cloud === cloud && identity.id === id);
    if (!exists) {
      return {
        problem: `The workspace has no ${CLOUD_LABELS[cloud]} identity ${id}. Choose one in Settings > Advanced > Cloud identities.`,
      };
    }
  }
  return { cloudIdentities: requested };
}

/** The workspace's cloud identities by name: per cloud, the default first. */
export async function agentCloudIdentityChoices(
  db: Database,
  home: { accountId: string; workspaceId: string },
): Promise<AgentCloudIdentityChoice[]> {
  const [roles, identities] = await Promise.all([
    listWorkspaceAwsRoles(db, home),
    listWorkspaceCloudIdentities(db, home),
  ]);
  const choice = (
    cloud: AgentCloudIdentityChoice["cloud"],
    row: { id: string; name: string | null; isDefault: boolean; enabled: boolean },
  ): AgentCloudIdentityChoice => ({
    id: row.id,
    cloud,
    name: row.name?.trim() || CLOUD_LABELS[cloud],
    default: row.isDefault,
    enabled: row.enabled,
  });
  return [
    ...roles.map((row) => choice("aws", row)),
    ...identities.filter((row) => row.cloud === "azure").map((row) => choice("azure", row)),
    ...identities.filter((row) => row.cloud === "gcp").map((row) => choice("gcp", row)),
  ];
}
