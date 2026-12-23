// Capabilities has one overview and dedicated Connections, Skills, and Plugins
// tabs. Connections group provider accounts and use the normal connection
// authorization flow. Imported Skills and Plugins retain their own lifecycle
// controls; they are not projected into the connector catalog.
import "@opengeni/react/connect.css";
import { CapabilitiesLegacyRedirect } from "@/routes/capabilities-legacy-redirect";
import { CapabilitiesBody, type CapabilitiesRouteProps } from "./capabilities/body";

// Served from this chunk so `/integrations` adds no route chunk of its own.
export { IntegrationsReturnRoute } from "@/routes/capabilities-legacy-redirect";
export { apiIntegrationAccess } from "./capabilities/catalog-access";
export { fetchOAuthReturnRows } from "./capabilities/oauth-return";
export { integrationRowBusy, integrationQuickConnect } from "./capabilities/service-list";

export function CapabilitiesRoute(props: CapabilitiesRouteProps) {
  return props.legacyRedirect ? (
    <CapabilitiesLegacyRedirect workspaceId={props.workspaceId} section={props.initialSection} />
  ) : (
    <CapabilitiesBody {...props} />
  );
}
