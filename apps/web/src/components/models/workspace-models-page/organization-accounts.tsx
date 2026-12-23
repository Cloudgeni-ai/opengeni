import {
  type ProviderConnection,
  ProviderConnectionPage,
  ProviderConnectionRow,
} from "@/components/ai-gateway-connection";
import { useConnectionAccess } from "@/components/connection-access-settings";
import type { ConnectAudience } from "@/components/models/connect-audience";
import { reachesWorkspace } from "@/components/models/organization-codex-models";
import { useOrganizationCompatibleEndpoints } from "@/components/models/organization-compatible-endpoints";
import { useOrganizationCodexSubscriptions } from "@/components/organization-codex-subscriptions";
import { useOrganizationProviderConnection } from "@/components/organization-model-provider-connection";
import { useSuperGrokSubscriptions } from "@/components/supergrok-connection";
import { useAppContext } from "@opengeni/react/app/app-context";
import {
  type ModelsScopeLabels,
  organizationReachLabel,
} from "@opengeni/react/app/components/models/models-ui";
import type { GatewayId } from "@opengeni/react/app/lib/models-route";
import type { OrganizationModelCatalogProviderKind } from "@opengeni/sdk";
import { type ReactNode, useState } from "react";
import { useClaudeSubscriptions } from "../use-claude-subscriptions";

/* ----------------------------------------------------------------------------
   Organization settings > Models: every model setting in one place. This
   component owns the provider data and routes between the page's views:

   - the organization's list (organization-models-list.tsx): accounts,
     workspaces, organization-wide provider settings;
   - one workspace's model page (`?workspace=`): its Default model, Allowed
     models, the accounts it uses and its Codex and SuperGrok settings;
   - an account's page, Connect account and each form, opened from either.

   It is rendered for one workspace: the one whose page is open, or the one
   the settings URL goes through. Organization owners and admins connect
   organization accounts and choose which workspaces use them; accounts owned
   by one workspace stay where they are genuinely needed (Codex Apps, usage
   limit resets, a key in a Personal workspace, workspace admins who can't
   connect for everyone). All provider data lives here so moving between
   these pages never re-reads a provider or drops a sign-in that is still going.
   -------------------------------------------------------------------------- */

/** The organization connection kind behind each API-key provider. */
export const ORGANIZATION_KIND: Record<GatewayId, OrganizationModelCatalogProviderKind> = {
  vercel: "vercel_gateway",
  openrouter: "openrouter",
  opper: "opper",
  openai: "openai",
  azure_openai: "azure_openai",
  anthropic: "anthropic",
  claude_subscription: "claude_subscription",
};

/**
 * The organization's own accounts and the connect choices in progress. They
 * outlive moving between the list and a workspace's page, so a sign-in that
 * is still going (and its "which workspaces" choice) is never dropped.
 * Read only for owners and admins.
 */
export function useOrganizationModelAccounts({
  organizationId,
  enabled,
  gatewaysEnabled = enabled,
}: {
  organizationId: string | undefined;
  enabled: boolean;
  /**
   * The organization's keys (gateways and direct providers) are read through
   * an owner's or admin's membership; an account administrator without one
   * (a key or service) manages only the subscription accounts.
   */
  gatewaysEnabled?: boolean;
}) {
  const { client, clientConfig } = useAppContext();
  const claudeEnabled = clientConfig.claudeSubscriptionEnabled === true;
  const orgId = organizationId ?? "";
  const orgCodex = useOrganizationCodexSubscriptions({
    client,
    organizationId: orgId,
    enabled,
  });
  const orgGrok = useSuperGrokSubscriptions({
    client,
    organizationId: orgId,
    canManage: true,
    enabled,
  });
  const orgClaude = useClaudeSubscriptions({
    client,
    organizationId: orgId,
    canManage: true,
    enabled: enabled && claudeEnabled,
  });
  const organizationGateway = (id: GatewayId, on = true) => ({
    client,
    organizationId: orgId,
    providerKind: ORGANIZATION_KIND[id],
    enabled: gatewaysEnabled && on,
    azureDeploymentIdentity: clientConfig.azureOpenAIDeploymentIdentity === true,
  });
  const orgGateways: Record<GatewayId, ProviderConnection> = {
    vercel: useOrganizationProviderConnection(organizationGateway("vercel")),
    openrouter: useOrganizationProviderConnection(organizationGateway("openrouter")),
    opper: useOrganizationProviderConnection(organizationGateway("opper")),
    openai: useOrganizationProviderConnection(organizationGateway("openai")),
    azure_openai: useOrganizationProviderConnection(organizationGateway("azure_openai")),
    anthropic: useOrganizationProviderConnection(organizationGateway("anthropic")),
    claude_subscription: useOrganizationProviderConnection({
      ...organizationGateway("claude_subscription", claudeEnabled),
      catalogConnection: {
        connected: orgClaude.accounts.some((account) => account.status === "active"),
        loaded: !orgClaude.loading,
        error: orgClaude.loadError ? new Error(orgClaude.loadError) : null,
      },
    }),
  };
  // The organization's OpenAI-compatible endpoints: it can connect several.
  const orgCompatible = useOrganizationCompatibleEndpoints({
    client,
    organizationId: orgId,
    enabled: gatewaysEnabled,
  });
  // Which workspaces can use what is being connected, per provider.
  const [audiences, setAudiences] = useState<Partial<Record<string, ConnectAudience>>>({});
  return { orgCodex, orgGrok, orgClaude, orgGateways, orgCompatible, audiences, setAudiences };
}

export type OrganizationModelAccounts = ReturnType<typeof useOrganizationModelAccounts>;

/**
 * An organization API key on this workspace's list, for people who manage
 * it. "Not available here" when its "Available in" leaves this workspace
 * out, a Personal workspace included.
 */
export function OrganizationGatewayRow({
  state,
  labels,
  workspace,
  onOpen,
}: {
  state: ProviderConnection;
  labels: ModelsScopeLabels;
  workspace: { id: string; personal: boolean };
  onOpen: () => void;
}) {
  const access = useConnectionAccess({
    ...state.accessTarget,
    enabled: state.connected,
  });
  const reaches = state.connected ? reachesWorkspace(access.data, workspace) : null;
  return (
    <ProviderConnectionRow
      state={state}
      scope={organizationReachLabel(labels, access.data)}
      setAside={reaches === false ? "Not available here" : null}
      onOpen={onOpen}
    />
  );
}

/** An organization key's page, tagged with where it's available. */
export function OrganizationGatewayPage({
  state,
  labels,
  keys,
  footnote,
  onBack,
  onConnect,
  onEditAccess,
}: {
  state: ProviderConnection;
  labels: ModelsScopeLabels;
  /** The organization Anthropic API connection's several API keys. */
  keys?: ReactNode;
  footnote?: ReactNode;
  onBack: () => void;
  onConnect: () => void;
  onEditAccess: () => void;
}) {
  const access = useConnectionAccess({
    ...state.accessTarget,
    enabled: state.connected,
  });
  return (
    <ProviderConnectionPage
      state={state}
      scopeName={organizationReachLabel(labels, access.data)}
      onBack={onBack}
      onConnect={onConnect}
      onEditAccess={onEditAccess}
      keys={state.connected ? keys : null}
      footnote={state.connected ? footnote : null}
    />
  );
}
