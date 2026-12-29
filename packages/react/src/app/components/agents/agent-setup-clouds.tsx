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
      className="font-medium text-og-fg underline-offset-2 hover:underline"
      data-setup-cloud-settings=""
    >
      Settings
    </Link>
  );
}

/**
 * The clouds it reads from: each cloud whose default identity is on, and the
 * ones that have none (shown only when there is nothing else to show, or to
 * someone who can add one). Null until the identities are read, or when there
 * is no line to show.
 */
export function agentSetupCloudLines(
  clouds: readonly AgentSetupCloud[],
  state: AgentSetupCloudState,
): {
  available: { cloud: AgentSetupCloud; identity: AgentCloudIdentityChoice }[];
  missing: AgentSetupCloud[];
} | null {
  if (clouds.length === 0 || state.personal || state.identities === null) return null;
  const defaults = agentSetupCloudDefaults(state.identities, clouds);
  const available = defaults.flatMap((entry) =>
    entry.identity ? [{ cloud: entry.cloud, identity: entry.identity }] : [],
  );
  const lacking = defaults.filter((entry) => !entry.identity).map((entry) => entry.cloud);
  const missing = available.length === 0 || state.canManage ? lacking : [];
  return available.length > 0 || missing.length > 0 ? { available, missing } : null;
}

/**
 * The clouds it reads from, as quiet rows of the access list (not choices):
 * each cloud whose default identity is on says it uses that identity,
 * inherited from the workspace; one row says where to add the missing ones.
 * They sit in the same RowList as the tools, so every row is split by the
 * same hairline.
 */
export function AgentSetupCloudRows({
  lines,
  state,
}: {
  lines: NonNullable<ReturnType<typeof agentSetupCloudLines>>;
  state: AgentSetupCloudState;
}) {
  const { available, missing } = lines;
  // The list's one row height, and the same 24px tile and text column as the
  // tool rows: a cloud's own mark for a row about that cloud, a plain cloud
  // for one about several.
  const row =
    "col-span-full flex min-h-16 min-w-0 items-center gap-3 px-3 py-3 text-xs leading-[18px] text-og-fg-muted";
  return (
    <>
      {available.map(({ cloud, identity }) => (
        <li key={cloud} className={row} data-setup-cloud-row="" data-setup-cloud={cloud}>
          <LogoTile size="sm" icon={<CloudMark cloud={cloud} />} />
          <span className="min-w-0 truncate">
            {`${AGENT_SETUP_CLOUD_NAMES[cloud]} through the workspace's default identity, ${identity.name}`}
          </span>
        </li>
      ))}
      {missing.length > 0 ? (
        <li className={row} data-setup-cloud-row="" data-setup-cloud-missing="">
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
        </li>
      ) : null}
    </>
  );
}

function missingNames(clouds: readonly AgentSetupCloud[]): string {
  const names = clouds.map((cloud) => AGENT_SETUP_CLOUD_NAMES[cloud]);
  if (names.length <= 1) return names[0] ?? "";
  return `${names.slice(0, -1).join(", ")} or ${names[names.length - 1]}`;
}
