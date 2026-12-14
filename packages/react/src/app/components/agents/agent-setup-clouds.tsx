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
import { CloudIcon } from "lucide-react";
import type { AgentCloudIdentityChoice, AgentTemplate } from "@opengeni/contracts";

import { CloudMark } from "../../../ui/cloud-marks";
import { LogoTile } from "../../../ui/logo-tile";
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
    <Link
      to="/workspaces/$workspaceId/settings"
      params={{ workspaceId }}
      search={{ section: "cloud" }}
      className="font-medium text-fg underline-offset-2 hover:underline"
      data-setup-cloud-settings=""
    >
      Settings
    </Link>
  );
}

/**
 * The clouds it reads from, as quiet lines (not choices): each cloud whose
 * default identity is on says it uses that identity, inherited from the
 * workspace; when one it reads from has none, one line says where to add it.
 * Nothing until the identities are read.
 */
export function AgentSetupCloudNotes({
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
  // Each line has the same 24px tile as the tool rows above it: a cloud's own
  // mark for a line about that cloud, a plain cloud for one about several.
  const line = "m-0 flex min-w-0 items-center gap-3 py-1 text-xs leading-[18px] text-fg-muted";
  return (
    <div className="flex flex-col pt-1" data-setup-clouds="">
      {available.map(({ cloud, identity }) => (
        <p key={cloud} className={line} data-setup-cloud={cloud}>
          <LogoTile size="sm" icon={<CloudMark cloud={cloud} />} />
          <span className="min-w-0 truncate">
            {`${AGENT_SETUP_CLOUD_NAMES[cloud]} through the workspace's default identity, ${identity.name}`}
          </span>
        </p>
      ))}
      {missing.length > 0 && (available.length === 0 || state.canManage) ? (
        <p className={line} data-setup-cloud-missing="">
          <LogoTile
            size="sm"
            icon={
              missing.length === 1 ? (
                <CloudMark cloud={missing[0]!} />
              ) : (
                <CloudIcon data-setup-cloud-generic="" />
              )
            }
          />
          <span className="min-w-0">
            {`No ${missingNames(missing)} identity yet. `}
            {state.canManage ? (
              <>
                Add one in <SettingsLink workspaceId={state.workspaceId} />.
              </>
            ) : (
              "An admin adds one in Settings."
            )}
          </span>
        </p>
      ) : null}
    </div>
  );
}

function missingNames(clouds: readonly AgentSetupCloud[]): string {
  const names = clouds.map((cloud) => AGENT_SETUP_CLOUD_NAMES[cloud]);
  if (names.length <= 1) return names[0] ?? "";
  return `${names.slice(0, -1).join(", ")} or ${names[names.length - 1]}`;
}
