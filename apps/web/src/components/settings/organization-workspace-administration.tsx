import { organizationAdministrationAccountIds } from "@opengeni/react/app/lib/permissions";
import type { ChatClient } from "@opengeni/sdk";
export { organizationAdministrationAccountIds } from "@opengeni/react/app/lib/permissions";
import type { OpenGeniBrowserClient } from "@opengeni/sdk/browser";
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from "react";

import { LoadingPanel } from "@opengeni/react/app/components/common";
import { apiErrorFacts } from "@opengeni/react/ui/api-error";
import type {
  AccessContext,
  OrganizationAdministrationOverview,
  OrganizationWorkspaceAccess,
} from "@opengeni/react/app/types";

export type OrganizationWorkspaceAdministration = {
  organizationId: string;
  overview: OrganizationAdministrationOverview;
  workspace: OrganizationWorkspaceAccess;
  refresh: () => void;
};

const OrganizationWorkspaceAdministrationContext =
  createContext<OrganizationWorkspaceAdministration | null>(null);

export function useOrganizationWorkspaceAdministration(): OrganizationWorkspaceAdministration | null {
  return useContext(OrganizationWorkspaceAdministrationContext);
}

/**
 * A shared workspace of the organization with every access row, read a
 * bounded page at a time; null when it isn't one of the organization's.
 */
async function readWholeWorkspace(
  client: ChatClient<OpenGeniBrowserClient>,
  organizationId: string,
  workspaceId: string,
): Promise<OrganizationWorkspaceAccess | null> {
  let workspace: OrganizationWorkspaceAccess;
  try {
    workspace = await client.getOrganizationWorkspace(organizationId, workspaceId, {
      memberLimit: 200,
    });
  } catch (error) {
    if (apiErrorFacts(error).status === 404) return null;
    throw error;
  }
  while (workspace.membersNextCursor) {
    const page = await client.getOrganizationWorkspace(organizationId, workspaceId, {
      memberCursor: workspace.membersNextCursor,
      memberLimit: 200,
    });
    workspace = { ...page, members: [...workspace.members, ...page.members] };
  }
  return workspace;
}

export function OrganizationWorkspaceAdministrationBoundary(props: {
  client: ChatClient<OpenGeniBrowserClient>;
  accessContext: AccessContext;
  accessKeyVersion: number;
  workspaceId: string;
  unavailable: ReactNode;
  children: (administration: OrganizationWorkspaceAdministration) => ReactNode;
}) {
  const organizationIds = useMemo(
    () => organizationAdministrationAccountIds(props.accessContext),
    [props.accessContext],
  );
  const authorityKey = `${props.accessKeyVersion}:${props.workspaceId}:${organizationIds.join(",")}`;
  const [revision, setRevision] = useState(0);
  const [state, setState] = useState<{
    key: string;
    value: Omit<OrganizationWorkspaceAdministration, "refresh"> | null;
    loading: boolean;
  }>({ key: "", value: null, loading: true });
  const refresh = useCallback(() => setRevision((value) => value + 1), []);

  useEffect(() => {
    let disposed = false;
    setState({ key: authorityKey, value: null, loading: true });
    void Promise.allSettled(
      organizationIds.map(async (organizationId) => {
        const workspace = await readWholeWorkspace(props.client, organizationId, props.workspaceId);
        if (!workspace) return null;
        // The organization and its roles; the workspace was read on its own.
        const overview = await props.client.getOrganizationAdministrationOverview(organizationId, {
          limit: 0,
          memberLimit: 0,
        });
        return { organizationId, overview, workspace };
      }),
    ).then((outcomes) => {
      if (disposed) return;
      const match = outcomes.find(
        (outcome) => outcome.status === "fulfilled" && outcome.value !== null,
      );
      setState({
        key: authorityKey,
        value: match?.status === "fulfilled" ? match.value : null,
        loading: false,
      });
    });
    return () => {
      disposed = true;
    };
  }, [authorityKey, organizationIds, props.client, props.workspaceId, revision]);

  const visible = state.key === authorityKey ? state : { ...state, value: null, loading: true };
  const administration = useMemo(
    () => (visible.value ? { ...visible.value, refresh } : null),
    [refresh, visible.value],
  );
  if (visible.loading) return <LoadingPanel label="Checking workspace administration" />;
  if (!administration) return props.unavailable;
  return (
    <OrganizationWorkspaceAdministrationContext.Provider value={administration}>
      {props.children(administration)}
    </OrganizationWorkspaceAdministrationContext.Provider>
  );
}
