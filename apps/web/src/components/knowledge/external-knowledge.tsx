import { useEffect } from "react";
import { useNavigate } from "@tanstack/react-router";
import { ArrowRightIcon } from "lucide-react";
import { useAppContext } from "@opengeni/react/app/app-context";
import { capabilityLogoSource } from "@opengeni/react/app/components/capabilities/capability-logo-source";
import { connectionAccessChip } from "@opengeni/react/app/components/capabilities/integration-view-model";
import { nativeCatalogItemVisible } from "@opengeni/react/app/components/capabilities/native-connect-readiness";
import {
  useCapabilitiesCatalog,
  type CapabilitiesCatalog,
} from "@opengeni/react/app/components/capabilities/use-capabilities-catalog";
import { capabilityStateChip, connectionHealth } from "@opengeni/react/app/lib/capabilities";
import { Button } from "@opengeni/react/ui/button";
import { CapabilityMark } from "@opengeni/react/ui/capability-page";
import { catalogConnectHref } from "../get-started/guided-setups";

// Match the curated endpoints, never a similarly named user-defined connection.
// Keep an existing Atlassian v1 account reachable, but prefer v2 for new setups.
const sources = [
  {
    name: "Confluence",
    detail: "Pages and spaces through Atlassian",
    urls: ["https://mcp.atlassian.com/v2/mcp?tools=all", "https://mcp.atlassian.com/v1/mcp/authv2"],
  },
  {
    name: "Google Drive",
    detail: "Documents, spreadsheets and files",
    urls: ["https://drivemcp.googleapis.com/mcp/v1"],
  },
  { name: "Notion", detail: "Pages and databases", urls: ["https://mcp.notion.com/mcp"] },
  {
    name: "Dropbox",
    detail: "Files and folders",
    urls: ["https://mcp.dropbox.com/chatgpt_app_mcp"],
  },
];

export function externalSources(
  catalog: Pick<
    CapabilitiesCatalog,
    | "items"
    | "nativeConnectCatalog"
    | "connections"
    | "socialConnections"
    | "accounts"
    | "connectionsAccessDenied"
  >,
) {
  return sources.flatMap((source) => {
    const matches = source.urls.flatMap((url) =>
      catalog.items.filter(
        (item) =>
          item.kind === "mcp" &&
          (item.mcpUrl ?? item.endpointUrl) === url &&
          nativeCatalogItemVisible(item, catalog.nativeConnectCatalog, catalog),
      ),
    );
    const item = matches.find((candidate) => candidate.enabled) ?? matches[0];
    if (!item) return [];
    const health = connectionHealth(item, catalog.accounts ?? [], catalog.accounts !== null);
    const chip = connectionAccessChip(
      capabilityStateChip(item, health),
      catalog.connectionsAccessDenied,
    );
    // The list is only shown after both reads settle. An unavailable account
    // inventory can leave health unverified even when connections loaded.
    const status = chip.label === "Loading" ? "Status unavailable" : chip.label;
    return [{ ...source, item, status }];
  });
}

export function ExternalKnowledge({ workspaceId }: { workspaceId: string }) {
  const { client } = useAppContext();
  const navigate = useNavigate();
  const catalog = useCapabilitiesCatalog(workspaceId);
  const { refresh, authorityKey } = catalog;
  useEffect(() => {
    void refresh();
    // The hook creates a fresh callback each render. Reload only for a new read scope.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [client, workspaceId, authorityKey]);
  const rows = externalSources(catalog);
  const open = (id: string | null) =>
    void navigate({
      href: catalogConnectHref(workspaceId, id, {
        path: `/workspaces/${encodeURIComponent(workspaceId)}/state?view=external`,
        label: "External knowledge",
      }),
    });
  return (
    <section className="space-y-4 py-5" aria-label="External sources">
      <p className="max-w-2xl text-sm text-fg-muted">
        Connect an account in Capabilities, then ask your agent to search it by name. Agents can
        only use sources allowed in the chat. Connecting an account doesn’t copy its contents into
        the Library.
      </p>
      {catalog.loadError ? (
        <div role="alert">
          Couldn’t load sources.{" "}
          <Button variant="outline" onClick={() => void catalog.refresh()}>
            Try again
          </Button>
        </div>
      ) : catalog.loading ? (
        <p role="status">Loading sources…</p>
      ) : rows.length ? (
        <ul className="divide-y divide-border">
          {rows.map(({ name, detail, item, status }) => (
            <li key={item.id} className="flex items-center gap-3 py-4">
              <CapabilityMark
                name={name}
                src={capabilityLogoSource(item, (path) => client.catalogAssetUrl(path))}
              />
              <div className="min-w-0 flex-1 text-sm">
                <div className="font-medium">{name}</div>
                <div className="text-fg-muted">{detail}</div>
                <div className="mt-1 text-xs text-fg-muted" role="status">
                  {status}
                </div>
              </div>
              <Button variant="outline" onClick={() => open(item.id)}>
                {item.enabled ? "Manage" : "Connect"}
                <span className="sr-only"> {name}</span>
              </Button>
            </li>
          ))}
        </ul>
      ) : (
        <p className="text-sm">No featured sources are available in this workspace.</p>
      )}
      <Button variant="ghost" onClick={() => open(null)}>
        Browse all capabilities <ArrowRightIcon aria-hidden="true" />
      </Button>
    </section>
  );
}
