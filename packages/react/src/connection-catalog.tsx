import type { ReactNode } from "react";
import {
  CapabilityCatalogIndicator,
  CapabilityCatalogRow,
  type CapabilityCatalogStatus,
} from "./capability-catalog-row";
import { useOpenGeniText } from "./messages/runtime";

/** Status comes from the host/controller, never inferred from a display label. */
export type ConnectionCatalogOption = {
  id: string;
  name: string;
  description?: string | undefined;
  status: string;
  connected: boolean;
  /** Explicit health/availability. Omit to retain visible legacy status text. */
  state?: CapabilityCatalogStatus;
  onOpen: () => void;
  action?: ReactNode;
  /**
   * Which account or address this entry is, such as "opengeni-sales-demo". The
   * installed list (ConnectionInstalled) shows it beside the status; the
   * catalog of connectors to add does not.
   */
  detail?: string | undefined;
};
export type ConnectionCatalogService = {
  id: string;
  name: string;
  logo?: ReactNode;
  options: ConnectionCatalogOption[];
};
export type ConnectionCatalogProps = {
  services: ConnectionCatalogService[];
  query?: string;
  columns?: 1 | 2;
  resultLimit?: number;
  onShowMore?: () => void;
  /** Group capabilities by service, or show every capability independently. */
  grouped?: boolean;
  className?: string;
  emptyMessage?: string;
};

/**
 * Whether a connection needs the person to fix it: it reports attention
 * (reconnect, failed health check). An unavailable entry is a limit the
 * person can't act on here, such as restricted access, so it is not one.
 */
export function connectionOptionNeedsAttention(option: ConnectionCatalogOption): boolean {
  return option.state === "attention";
}

/**
 * Connections that need attention first, everything else in its given order.
 * The sort is stable, so a short preview never hides a problem behind
 * "View all" and the rest of the list keeps the host's ordering.
 */
export function attentionFirst<T extends { options: readonly ConnectionCatalogOption[] }>(
  services: readonly T[],
): T[] {
  const attention = services.filter((service) =>
    service.options.some(connectionOptionNeedsAttention),
  );
  if (!attention.length) return [...services];
  return [...attention, ...services.filter((service) => !attention.includes(service))];
}

export function ConnectionOptionRow({ option }: { option: ConnectionCatalogOption }) {
  return (
    <div className="og-connection-catalog-action-row og-connection-option">
      <CapabilityCatalogRow
        name={option.name}
        description={option.description}
        status={option.state ?? (option.connected ? "added" : "available")}
        statusLabel={option.status}
        showStatusLabel={option.state === undefined}
        onOpen={option.onOpen}
      />
      {option.action ? <span className="og-connection-option-action">{option.action}</span> : null}
    </div>
  );
}

export function ConnectionServiceRow({ service }: { service: ConnectionCatalogService }) {
  const t = useOpenGeniText();
  if (!service.options.length) return null;
  const connected = service.options.filter((option) => option.connected).length;
  const attention = service.options.find(
    (option) => option.state === "attention" || option.state === "unavailable",
  );
  const groupState =
    attention?.state ??
    (service.options.some((option) => option.state === "loading")
      ? "loading"
      : connected === service.options.length
        ? "added"
        : "available");
  const identity = (
    <>
      <span className="og-capability-catalog-icon">{service.logo}</span>
      <span className="og-capability-catalog-copy">
        <strong>{service.name}</strong>
        <span>
          {service.options.length === 1
            ? service.options[0]?.description
            : service.options.map((option) => option.name).join(" · ")}
        </span>
      </span>
      <CapabilityCatalogIndicator
        status={groupState}
        label={
          attention?.status ??
          t("connectionCatalog.connectedOfLengthAdded", {
            connected,
            length: service.options.length,
          })
        }
      />
    </>
  );
  return service.options.length === 1 ? (
    <div className="og-connection-catalog-action-row">
      <CapabilityCatalogRow
        name={service.name}
        description={service.options[0]!.description}
        icon={service.logo}
        status={service.options[0]!.state ?? (connected ? "added" : "available")}
        statusLabel={service.options[0]!.status}
        showStatusLabel={service.options[0]!.state === undefined}
        onOpen={service.options[0]!.onOpen}
      />
      {service.options[0]?.action}
    </div>
  ) : (
    <details className="og-connection-catalog-service">
      <summary className="og-capability-catalog-row">
        {identity}
        <span aria-hidden className="og-connection-group-chevron">
          ⌄
        </span>
      </summary>
      <div className="og-connection-catalog-options">
        {[
          ...service.options.filter(connectionOptionNeedsAttention),
          ...service.options.filter((option) => !connectionOptionNeedsAttention(option)),
        ].map((option) => (
          <ConnectionOptionRow key={option.id} option={option} />
        ))}
      </div>
    </details>
  );
}

export function ConnectionCatalog({
  services,
  query = "",
  columns = 1,
  grouped = true,
  resultLimit,
  onShowMore,
  className = "",
  emptyMessage: emptyMessageProp,
}: ConnectionCatalogProps) {
  const t = useOpenGeniText();
  const emptyMessage =
    emptyMessageProp === undefined
      ? t("connectionCatalog.noConnectionsMatchYourSearch")
      : emptyMessageProp;
  const search = query.trim().toLowerCase();
  const entries = grouped
    ? services
    : services.flatMap((service) =>
        service.options.map((option) => ({
          ...service,
          id: `${service.id}/${option.id}`,
          name:
            service.options.length > 1 && option.name !== service.name
              ? `${service.name} · ${option.name}`
              : service.name,
          options: [option],
        })),
      );
  const visible = attentionFirst(
    entries.filter((service) =>
      [
        service.name,
        ...service.options.flatMap((option) => [option.name, option.description ?? ""]),
      ]
        .join(" ")
        .toLowerCase()
        .includes(search),
    ),
  );
  return (
    <>
      <div className={`og-connection-catalog ${className}`} data-columns={columns}>
        {visible.length ? (
          visible
            .slice(0, resultLimit)
            .map((service) => <ConnectionServiceRow key={service.id} service={service} />)
        ) : (
          <p role="status">{emptyMessage}</p>
        )}
      </div>
      {resultLimit && visible.length > resultLimit ? (
        <button className="og-catalog-more" type="button" onClick={onShowMore}>
          {t("connectionCatalog.viewAllConnections")}
        </button>
      ) : null}
    </>
  );
}
