/**
 * The clouds a ready-made agent's job reads from (its template's
 * `setup.sources[].clouds`), as guided setup shows them: an agent with no
 * cloud identity of its own uses the workspace's default identity for each
 * cloud (Settings > Cloud identities), so a cloud whose default identity is
 * on is available, and one without is not. Nothing here is chosen: the
 * identity is the workspace's. A Personal workspace has no cloud identities,
 * so it shows none.
 */
import { useEffect, useState } from "react";
import type { AgentCloudIdentityChoice, AgentTemplate } from "@opengeni/contracts";

import { Button } from "../../../ui/button";
import { CloudMark } from "../../../ui/cloud-marks";
import { ListRow } from "../../../ui/list-row";
import { LogoTile } from "../../../ui/logo-tile";
import { StatusBadge } from "../../../ui/status-badge";
import { useAppContext } from "../../app-context";
import { isPersonalWorkspace } from "../../lib/managed-self-context";
import { Link } from "../../lib/navigation";
import { canManageWorkspaceSettings } from "../../lib/permissions";

export type AgentSetupCloud = AgentCloudIdentityChoice["cloud"];

export const AGENT_SETUP_CLOUD_NAMES: Record<AgentSetupCloud, string> = {
  aws: "AWS",
  azure: "Azure",
  gcp: "Google Cloud",
};

/** The clouds its job reads from, once each, in the order its sources name them. */
export function agentSetupClouds(
  template: Pick<AgentTemplate, "setup"> | null | undefined,
): AgentSetupCloud[] {
  return [...new Set((template?.setup?.sources ?? []).flatMap((source) => source.clouds ?? []))];
}

/** For each cloud, the workspace default identity an agent uses there, when it is on. */
export function agentSetupCloudDefaults(
  identities: readonly AgentCloudIdentityChoice[],
  clouds: readonly AgentSetupCloud[],
): { cloud: AgentSetupCloud; identity: AgentCloudIdentityChoice | null }[] {
  return clouds.map((cloud) => ({
    cloud,
    identity:
      identities.find(
        (identity) => identity.cloud === cloud && identity.default && identity.enabled,
      ) ?? null,
  }));
}

export interface AgentSetupCloudState {
  workspaceId: string;
  /** The workspace's cloud identities; null until read (or when they can't be). */
  identities: AgentCloudIdentityChoice[] | null;
  /** The viewer can add one in Settings. */
  canManage: boolean;
  /** A Personal workspace: no cloud identities at all. */
  personal: boolean;
}

/** The workspace's cloud identities, read only when its job reads from a cloud. */
export function useAgentSetupClouds(workspaceId: string, wanted: boolean): AgentSetupCloudState {
  const context = useAppContext();
  const { client } = context;
  const workspace = context.workspaces?.find((row) => row.id === workspaceId) ?? null;
  const personal = isPersonalWorkspace(workspace, context.managedSelfContext);
  const [identities, setIdentities] = useState<AgentCloudIdentityChoice[] | null>(null);
  useEffect(() => {
    if (!wanted || personal) return;
    let live = true;
    // An older server, or none readable: no cloud rows, never a wrong one.
    Promise.resolve()
      .then(() => client.listAgentCloudIdentities(workspaceId))
      .then(
        (next) => live && setIdentities(next),
        () => live && setIdentities(null),
      );
    return () => {
      live = false;
    };
  }, [client, personal, wanted, workspaceId]);
  return {
    workspaceId,
    identities,
    canManage: canManageWorkspaceSettings(
      context.accessContext,
      workspace,
      context.managedSelfContext,
    ),
    personal,
  };
}

function SettingsLink({ workspaceId }: { workspaceId: string }) {
  return (
    <Button asChild type="button" variant="ghost" size="sm" className="pointer-coarse:h-11">
      <Link
        to="/workspaces/$workspaceId/settings"
        params={{ workspaceId }}
        search={{ section: "cloud" }}
        data-setup-cloud-settings=""
      >
        Settings
      </Link>
    </Button>
  );
}

/**
 * The rows for the clouds it reads from, inside a `RowList`: one per cloud
 * whose default identity is on, and, when one it reads from has none, one
 * row saying where to add it. Nothing until the identities are read.
 */
export function AgentSetupCloudRows({
  clouds,
  state,
}: {
  clouds: readonly AgentSetupCloud[];
  state: AgentSetupCloudState;
}) {
  if (clouds.length === 0 || state.personal || state.identities === null) return null;
  const defaults = agentSetupCloudDefaults(state.identities, clouds);
  const available = defaults.flatMap((entry) =>
    entry.identity ? [{ cloud: entry.cloud, identity: entry.identity }] : [],
  );
  const missing = defaults.filter((entry) => !entry.identity).map((entry) => entry.cloud);
  return (
    <>
      {available.map(({ cloud, identity }) => (
        <ListRow
          key={cloud}
          leading={<LogoTile size="sm" icon={<CloudMark cloud={cloud} />} />}
          title={<span data-setup-cloud={cloud}>{AGENT_SETUP_CLOUD_NAMES[cloud]}</span>}
          description={`Through the workspace identity ${identity.name}`}
          status={
            <StatusBadge variant="dot" tone="success">
              Connected
            </StatusBadge>
          }
        />
      ))}
      {missing.length > 0 && (available.length === 0 || state.canManage) ? (
        <ListRow
          leading={<LogoTile size="sm" icon={<CloudMark cloud={missing[0]!} />} />}
          title={<span data-setup-cloud-missing="">{missingNames(missing)}</span>}
          description={
            state.canManage
              ? "No cloud identity yet. Add one in Settings."
              : "No cloud identity yet. An admin adds one in Settings."
          }
          control={state.canManage ? <SettingsLink workspaceId={state.workspaceId} /> : undefined}
        />
      ) : null}
    </>
  );
}

function missingNames(clouds: readonly AgentSetupCloud[]): string {
  const names = clouds.map((cloud) => AGENT_SETUP_CLOUD_NAMES[cloud]);
  if (names.length <= 1) return names[0] ?? "";
  return `${names.slice(0, -1).join(", ")} or ${names[names.length - 1]}`;
}
