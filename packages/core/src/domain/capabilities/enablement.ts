import type {
  CapabilityAction,
  CapabilityCatalogItem,
  CapabilityInstallation,
} from "@opengeni/contracts";
import { isSocialProviderIntegration, socialProviderConnectionCounts } from "./built-in-items";
import { installationConnectionRef, storedConnectionRef } from "./catalog-values";
import { requiredCapabilityHeaders } from "./mcp-credentials";

export function applyCapabilityEnablement(
  item: CapabilityCatalogItem,
  installation: CapabilityInstallation | undefined,
): CapabilityCatalogItem {
  if (item.surfaceType === "first_party_fiken" || item.surfaceType === "first_party_onepassword") {
    // Fiken and 1Password are API items with connection-derived state, not
    // generic API installations. Preserve that state before the non-MCP fallback below.
    return { ...item, connectionRef: null };
  }
  if (item.kind === "skill" || item.kind === "api" || item.kind === "plugin") {
    return { ...item, enabled: false, enabledReason: null, connectionRef: null };
  }
  if (isSocialProviderIntegration(item)) {
    // Provider-integration state is derived from every authoritative visible
    // social Connection while the catalog is built. The catalog summary never
    // publishes a personal connection UUID or collapses many accounts to one.
    return { ...item, connectionRef: null };
  }
  if (item.surfaceType === "codex_apps") {
    // Unlike ordinary built-ins, Apps availability is derived from the exact
    // active workspace designation above. Do not overwrite it with the
    // generic source-based "built in" enablement rule.
    return { ...item, connectionRef: null };
  }
  if (item.source === "configured") {
    return {
      ...item,
      enabled: true,
      enabledReason: "managed by deployment",
      connectionRef: item.connectionRef,
    };
  }
  if (item.source === "built_in") {
    // "Built in" describes provenance, not lifecycle. Native product
    // surfaces and first-party connectors must project their authoritative
    // state explicitly above rather than becoming enabled by taxonomy.
    return { ...item, connectionRef: null };
  }
  const activeInstallation = installation?.status === "active";
  const enabled = !!activeInstallation && capabilityInstallationRuntimeReady(item, installation);
  const connectionRef =
    enabled && installation ? installationConnectionRef(installation.config) : null;
  return {
    ...item,
    // Older custom entries recorded the native credential kind on the
    // installation only. Project it without guessing from a URL or overwriting
    // an explicit catalog authentication contract.
    authKind: item.authKind ?? (connectionRef?.kind === "oauth2" ? "oauth2" : null),
    enabled,
    enabledReason: enabled ? "enabled" : null,
    connectionRef,
  };
}

export function applyCapabilityLifecycle(item: CapabilityCatalogItem): CapabilityCatalogItem {
  if (item.source === "configured") {
    return {
      ...item,
      lifecycle: {
        status: "managed",
        readiness: item.runtime.available ? "ready" : "unavailable",
        detail: item.runtime.notes,
        managedBy: "deployment",
      },
      actions: ["inspect"],
    };
  }

  if (!item.runtime.available) {
    return {
      ...item,
      lifecycle: {
        status: "unavailable",
        readiness: "unavailable",
        detail: item.runtime.notes,
        managedBy: item.source === "built_in" ? "platform" : null,
      },
      actions:
        item.enabled && item.kind === "mcp" && item.source !== "built_in"
          ? ["disconnect", "inspect"]
          : ["inspect"],
    };
  }

  if (isSocialProviderIntegration(item)) {
    const counts = socialProviderConnectionCounts(item);
    const needsAttention = counts.needsReauth > 0;
    const connected = counts.connected > 0;
    return {
      ...item,
      lifecycle: {
        status: needsAttention ? "needs_attention" : connected ? "connected" : "available",
        readiness: needsAttention ? "attention" : connected ? "ready" : "setup_required",
        detail: item.enabledReason,
        managedBy: null,
      },
      actions: needsAttention
        ? ["repair", "connect", "disconnect", "inspect"]
        : connected
          ? ["connect", "configure", "disconnect", "inspect"]
          : ["connect", "inspect"],
    };
  }

  if (item.surfaceType === "codex_apps") {
    return {
      ...item,
      lifecycle: {
        status: item.enabled ? "connected" : "available",
        readiness: item.enabled ? "ready" : "setup_required",
        detail: item.enabledReason,
        managedBy: "platform",
      },
      actions: item.enabled ? ["configure", "disconnect", "inspect"] : ["connect", "inspect"],
    };
  }

  const installed = item.enabled;
  const actions: CapabilityAction[] = installed
    ? item.kind === "skill" || item.kind === "plugin"
      ? ["configure", "update", "uninstall", "inspect"]
      : ["configure", "disconnect", "inspect"]
    : item.kind === "mcp" || item.kind === "api"
      ? ["connect", "inspect"]
      : ["install", "inspect"];
  return {
    ...item,
    lifecycle: {
      status: installed
        ? item.kind === "mcp" || item.kind === "api"
          ? "ready"
          : "installed"
        : "available",
      readiness: installed ? "ready" : "setup_required",
      detail: item.enabledReason,
      managedBy: item.source === "built_in" ? "platform" : "workspace",
    },
    actions,
  };
}

function capabilityInstallationRuntimeReady(
  item: CapabilityCatalogItem,
  installation: CapabilityInstallation | undefined,
): boolean {
  if (!installation || item.kind !== "mcp") {
    return !!installation;
  }
  if (!item.runtime.available) {
    return false;
  }
  if (!storedCredentialHeadersSatisfy(item, installation)) {
    return false;
  }
  const connectivity = installation.metadata.mcpConnectivity;
  return (
    !!connectivity &&
    typeof connectivity === "object" &&
    "status" in connectivity &&
    (connectivity.status === "ok" || connectivity.status === "auth_deferred")
  );
}

/**
 * Checks the generic installation projection (header names only) against the
 * capability's declared credential requirements.
 */
function storedCredentialHeadersSatisfy(
  item: CapabilityCatalogItem,
  installation: CapabilityInstallation,
): boolean {
  if (storedConnectionRef(installation.config)) {
    return true;
  }
  const storedNames = new Set(
    (Array.isArray(installation.config.headerNames) ? installation.config.headerNames : [])
      .filter((name): name is string => typeof name === "string")
      .map((name) => name.toLowerCase()),
  );
  const required = requiredCapabilityHeaders(item.metadata);
  if (required.some((name) => !storedNames.has(name.toLowerCase()))) {
    return false;
  }
  return !item.authModel || storedNames.size > 0;
}
