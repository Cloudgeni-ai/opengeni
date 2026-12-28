import { ClaudeUsageReadout } from "@/components/models/claude-usage";
import { NOT_IN_USE, ProviderTile } from "@opengeni/react/app/components/models/models-ui";
import { ListRow, ListRowSkeleton } from "@opengeni/react/ui/list-row";
import type { ReactNode } from "react";
import type { ProviderConnection } from "./providers";

/** Status of the provider, in words, for the row and the page header. */
export function providerStatus(state: ProviderConnection): {
  status: "connected" | "not_connected" | "unavailable" | "loading";
  label: string;
} {
  if (!state.settled) return { status: "loading", label: "Loading…" };
  if (state.claudeUsage?.value?.refreshStatus === "reconnect")
    return { status: "unavailable", label: "Replace token" };
  if (state.error || state.customModelsError)
    return { status: "unavailable", label: "Unavailable" };
  return state.connected
    ? { status: "connected", label: "Connected" }
    : { status: "not_connected", label: "Not connected" };
}

/* ----------------------------------------------------------------------------
   The list row.
   -------------------------------------------------------------------------- */

/**
 * Whether the provider has a row in the Accounts list: a connected key, custom
 * models waiting for one, or a read failure worth showing. Unconnected
 * providers are choices on the Connect account page, not rows.
 */
export function providerListed(state: ProviderConnection): boolean {
  if (state.hidden) return false;
  const status = providerStatus(state).status;
  return (
    status === "loading" ||
    status === "connected" ||
    status === "unavailable" ||
    state.customModels.length > 0
  );
}

export function ProviderConnectionRow({
  state,
  onOpen,
  scope,
  setAside,
}: {
  state: ProviderConnection;
  /** Opens the provider's page; omitted for a read-only row. */
  onOpen?: (() => void) | undefined;
  /** Who the key is for: "Everyone in Acme", "This workspace only". */
  scope?: ReactNode;
  /** Why new work here doesn't use this key; the row then reads "Not in use". */
  setAside?: string | null | undefined;
}) {
  const { config } = state;
  const status = providerStatus(state);
  const models = state.customModels.length;
  const modelsLabel =
    models === 0 ? "Choose models" : models === 1 ? "1 model" : `${models} models`;
  if (status.status === "loading") return <ListRowSkeleton count={1} />;
  return (
    <ListRow
      leading={<ProviderTile provider={config.mark ?? config.provider} size="lg" />}
      title={config.title}
      meta={[
        scope,
        status.status === "connected"
          ? config.provider === "claude_subscription"
            ? "Claude plan"
            : "API key"
          : status.label,
        setAside ?? modelsLabel,
      ]}
      cells={
        setAside
          ? { usage: NOT_IN_USE }
          : state.claudeUsage && state.connected
            ? { usage: <ClaudeUsageReadout state={state.claudeUsage} /> }
            : {}
      }
      {...(onOpen
        ? {
            onOpen,
            indicator:
              status.status === "unavailable"
                ? {
                    kind: "unavailable" as const,
                    label: status.label === "Replace token" ? "Replace token" : "Couldn't load",
                  }
                : ("open" as const),
          }
        : {})}
    />
  );
}

/* ----------------------------------------------------------------------------
   The provider's page.
   -------------------------------------------------------------------------- */

export type ReadOnlyProviderCatalog = {
  models: readonly { id: string; label: string }[];
  loading: boolean;
  error: string | null;
};
