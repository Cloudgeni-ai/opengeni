import type { IntegrationViewModel } from "@opengeni/react/app/components/capabilities/integration-view-model";
import {
  type IntegrationClass,
  useIntegrationConnectJourney,
} from "@opengeni/react/app/lib/integration-connect-analytics";
import {
  type ConnectionCatalogService,
  ConnectionInstalled,
  McpConnectionCard,
} from "@opengeni/react/connect";
import { LogoTile } from "@opengeni/react/ui/logo-tile";
import type { ComponentProps } from "react";

/**
 * True while this integration has a real mutation in flight, from the adapter's
 * own footer state - never inferred from a chip label.
 */
export function integrationRowBusy(model: Pick<IntegrationViewModel, "footer">): boolean {
  return model.footer.kind !== "locked" && model.footer.busy === true;
}

/**
 * The row-icon quick-connect action for an integration: only when it is
 * genuinely not connected, its adapter offers a one-click setup, and that
 * setup is neither disabled nor already running. Guarding on `busy` here is
 * what stops a double click from starting two OAuth redirects with two
 * different minted instance keys.
 */
export function integrationQuickConnect(
  model: Pick<IntegrationViewModel, "chip" | "footer">,
): (() => void) | undefined {
  const { chip, footer } = model;
  if (chip.tone !== "idle" || footer.kind !== "setup") return undefined;
  if (footer.disabled === true || footer.busy === true) return undefined;
  return footer.onSetup;
}

/**
 * Connections you have, in the same rows as the catalog under them: logo,
 * name and one status line ("Connected"), and what needs you first.
 */
export function ConnectedServiceList({ services }: { services: ConnectionCatalogService[] }) {
  const rows = services.flatMap((service) =>
    service.options.map((option) => ({
      service,
      option,
      name:
        service.options.length > 1 && option.name !== service.name
          ? `${service.name} · ${option.name}`
          : service.name,
    })),
  );
  // Two connections with one name read the same; their address tells them apart.
  const shared = new Set(
    rows.map((row) => row.name).filter((name, index, names) => names.indexOf(name) !== index),
  );
  return (
    <ConnectionInstalled
      // Not "Connected": a signed-out connection is listed here too, and its
      // row says so. The heading names whose they are, not their state.
      title="Your connections"
      items={rows.map(({ service, option, name }) => {
        const needsAttention = option.state === "attention" || option.state === "unavailable";
        return {
          id: `${service.id}/${option.id}`,
          name,
          icon: service.logo ?? <LogoTile name={name} />,
          status: option.status,
          // The account or address that needs signing in again, or that tells
          // two connections with one name apart.
          detail: needsAttention || shared.has(name) ? option.detail : undefined,
          needsAttention,
          // The row's one fix sits on the row: no second trip to its page.
          action: needsAttention ? option.action : undefined,
          onOpen: option.onOpen,
        };
      })}
    />
  );
}

/** The Plugins page MCP OAuth dialog with its consent-gated connect journey. */
export function TrackedMcpConnectionCard({
  integrationClass,
  onConfigured,
  ...props
}: ComponentProps<typeof McpConnectionCard> & { integrationClass: IntegrationClass }) {
  const finish = useIntegrationConnectJourney(integrationClass, "oauth");
  return (
    <McpConnectionCard
      {...props}
      onConfigured={async () => {
        finish("connected");
        await onConfigured?.();
      }}
    />
  );
}
