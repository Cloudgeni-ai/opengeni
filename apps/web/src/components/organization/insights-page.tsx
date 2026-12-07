import { useNavigate } from "@tanstack/react-router";
import { useMemo } from "react";

import { useSettingsPlaceLabel, useSettingsPlaceTabs } from "@/components/settings/settings-places";
import { UsageDashboard } from "@/components/insights/usage-dashboard";
import { parseUsageSearch, type UsageSearch } from "@/components/insights/usage-search";
import { CreditsView } from "@/components/insights/credits-view";
import { parseCreditsSearch, creditsSearchParams } from "@/components/insights/credits-summary";
import { ContentPage } from "@opengeni/react/ui/content-layout";
import { PageHeader } from "@opengeni/react/ui/page-header";
import { workspaceSessionPath } from "@opengeni/react/app/lib/routes";
import { useWorkspaceModelCatalog } from "@opengeni/react/app/lib/use-workspace-model-catalog";

/**
 * Organization settings > Billing > Usage: the workspace Insights dashboard across
 * every workspace in the organization, with a workspace filter and group-by.
 * Other people's private chats and Personal workspaces count as amounts only.
 * `view=credits` is the short answer to "where did the credits go", which
 * spending notices and Billing open.
 */
export function OrganizationInsightsPage(props: {
  organizationId: string;
  organizationName: string;
  /** The workspace the URL is anchored on; its catalog names the models. */
  anchorWorkspaceId: string;
  canRead: boolean;
  search: Record<string, string>;
  onSearchChange: (next: UsageSearch | Record<string, string | undefined>) => void;
}) {
  const navigate = useNavigate();
  // Usage is a tab of Billing in the settings rail.
  const placeTabs = useSettingsPlaceTabs();
  const placeLabel = useSettingsPlaceLabel();
  const credits = props.search.view === "credits";
  const search = useMemo(() => parseUsageSearch(props.search), [props.search]);
  const creditsSearch = useMemo(() => parseCreditsSearch(props.search), [props.search]);
  const catalog = useWorkspaceModelCatalog(props.canRead ? props.anchorWorkspaceId : null);
  const deniedMessage =
    "Only organization owners and billing admins can see usage. Ask an owner for access.";
  const openSession = (sessionId: string, workspaceId: string) =>
    void navigate({ href: workspaceSessionPath(workspaceId, sessionId) });
  return (
    <ContentPage width="wide" data-insights className="gap-6">
      <PageHeader
        title={placeLabel ?? "Usage"}
        description={
          credits
            ? `Where ${props.organizationName}'s credits went.`
            : `Spend, tokens and model calls across ${props.organizationName}.`
        }
        tabs={placeTabs}
      />
      {props.canRead && credits ? (
        <CreditsView
          accountId={props.organizationId}
          search={creditsSearch}
          onSearchChange={(next) => props.onSearchChange(creditsSearchParams(next))}
          modelLabels={catalog.models}
          onOpenSession={openSession}
          onOpenDetails={({ from, to }) =>
            props.onSearchChange({
              ...creditsSearchParams(creditsSearch),
              view: undefined,
              at: undefined,
              group: creditsSearch.group,
              range: "custom",
              start: from,
              end: to,
              payer: "opengeni_credits",
            })
          }
          deniedMessage={deniedMessage}
        />
      ) : props.canRead ? (
        <UsageDashboard
          scope={{ kind: "organization", accountId: props.organizationId, workspaceId: null }}
          search={search}
          onSearchChange={props.onSearchChange}
          modelLabels={catalog.models}
          onOpenSession={(sessionId, workspaceId) =>
            workspaceId
              ? void navigate({ href: workspaceSessionPath(workspaceId, sessionId) })
              : undefined
          }
          deniedMessage={deniedMessage}
        />
      ) : (
        <p role="alert" className="text-sm text-fg-muted">
          {deniedMessage}
        </p>
      )}
    </ContentPage>
  );
}
