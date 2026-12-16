import type { ReactNode } from "react";
import { registrableHostDomain } from "@opengeni/contracts/service-domains";
import type { CapabilityCatalogStatus } from "@opengeni/react/connect";
import {
  catalogStatusForChip,
  type IntegrationChip,
} from "@opengeni/react/app/components/capabilities/integration-view-model";
import type { ConnectAction } from "@opengeni/react/app/components/capabilities/capability-detail-sheet";
import {
  capabilityReconnectPlan,
  connectionAttentionLabel,
  connectionRepair,
  connectionRepairLabel,
  type ConnectionHealth,
} from "@opengeni/react/app/lib/capabilities";
import type { CapabilityCatalogItem } from "@opengeni/react/app/types";
import { Button } from "@opengeni/react/ui/button";
import { capabilityTitle } from "./capability-copy";

/**
 * A connector row's status from the same health as its page: an item that
 * needs attention names the reason and offers that page's one repair.
 * `repairable` is false when the viewer can't act on the connection here.
 */
export function connectorRowHealth({
  item,
  health,
  chip,
  repairable,
  busy,
  onRepair,
}: {
  item: CapabilityCatalogItem;
  health: ConnectionHealth;
  chip: IntegrationChip;
  repairable: boolean;
  busy: boolean;
  onRepair: () => void;
}): { status: string; state: CapabilityCatalogStatus; action?: ReactNode } {
  const repair = repairable ? connectionRepair(health) : null;
  if (!repair || health.state !== "attention")
    return { status: chip.label, state: catalogStatusForChip(chip) };
  return {
    status: connectionAttentionLabel(health.reason),
    state: "attention",
    action: (
      <Button
        type="button"
        size="sm"
        variant="outline"
        disabled={busy}
        onClick={onRepair}
        // The row already names it: the button says only what it does.
        aria-label={connectionRepairLabel(repair, capabilityTitle(item))}
      >
        {repair === "connect" ? "Connect" : connectionRepairLabel(repair, capabilityTitle(item))}
      </Button>
    ),
  };
}

/**
 * The one repair a list row runs for an item that needs attention, or null to
 * open the item's page instead. Turning an own account on here is management
 * of an existing account, so it stays available when new setup is blocked; an
 * OAuth sign-in runs from the row only when setup is available; anything that
 * needs a form (an API key) opens the page, which offers the same repair.
 */
export function connectorRowRepairAction(
  item: CapabilityCatalogItem,
  health: ConnectionHealth,
  options: { setupUnavailable: boolean },
): ConnectAction | null {
  const repair = connectionRepair(health);
  if (!repair || health.state !== "attention") return null;
  if (repair === "turn_on_here")
    return health.connection ? { type: "turn_on_here", item, connection: health.connection } : null;
  const plan = capabilityReconnectPlan(item, health);
  if (plan?.kind !== "oauth" || options.setupUnavailable) return null;
  return {
    type: "reconnect_oauth",
    item,
    connectionId: plan.connectionId,
    ownership: plan.ownership,
    ...(plan.connectionWorkspaceId ? { connectionWorkspaceId: plan.connectionWorkspaceId } : {}),
  };
}

/**
 * Which account a connector row is about: a signed-out account by the name it
 * signed in with, else the connection's address. An address the name already
 * says ("sentry" under Sentry) is left out; one that tells it apart
 * ("opengeni-sales-demo" under Microsoft Dynamics) stays.
 */
export function connectorRowDetail(
  item: Pick<CapabilityCatalogItem, "name" | "providerDomain">,
  health: ConnectionHealth,
): string | undefined {
  const accountLabel = health.state === "attention" ? health.connection?.accountLabel : null;
  if (accountLabel) return accountLabel;
  if (!item.providerDomain) return undefined;
  const address = connectionAddressLabel(item.providerDomain);
  if (!address) return undefined;
  const plain = (text: string) => text.toLowerCase().replace(/[^a-z0-9]/gu, "");
  return plain(item.name).includes(plain(address)) ? undefined : address;
}

/** Host words that name no tenant: "mcp.linear.app" says nothing beyond Linear. */
const GENERIC_HOST_LABELS = new Set(["api", "app", "auth", "login", "mcp", "www"]);

/**
 * The tenant part of an address, or undefined when there is none:
 * "opengeni-sales-demo.crm17.dynamics.com" reads "opengeni-sales-demo";
 * "mcp.linear.app", "api.atlassian.com" and "sentry.io" have none.
 */
export function connectionAddressLabel(domain: string): string | undefined {
  const host = domain.trim().toLowerCase();
  const registrable = registrableHostDomain(host);
  if (!registrable || host === registrable) return undefined;
  const label = host.slice(0, -registrable.length - 1).split(".")[0];
  return label && !GENERIC_HOST_LABELS.has(label) ? label : undefined;
}
