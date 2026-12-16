export type BootstrapErrorContext = "client_configuration" | "workspace_access";

export type BootstrapErrorPresentation = Readonly<{
  title: string;
  description: string;
  /**
   * Startup is still retrying by itself (an update or a dropped connection):
   * show a calm waiting state with retry as a secondary action.
   */
  recovering?: true | undefined;
}>;

type ErrorMetadata = {
  status: number | null;
  code: string | null;
  body: string | null;
};

const maintenancePresentation: BootstrapErrorPresentation = {
  title: "Under maintenance",
  description: "We'll be back shortly. Try again in a moment.",
};

const temporaryUnavailablePresentation: BootstrapErrorPresentation = {
  title: "Temporarily unavailable",
  description: "The service could not finish loading. Try again shortly.",
};

const networkUnavailablePresentation: BootstrapErrorPresentation = {
  title: "Can't connect",
  description: "The app could not reach its server. Check your connection and try again.",
};

const invalidConfigurationResponsePresentation: BootstrapErrorPresentation = {
  title: "Couldn't start",
  description:
    "The API returned an invalid configuration response. Check the deployment or proxy configuration, then try again.",
};

const clientConfigurationPresentation: BootstrapErrorPresentation = {
  title: "Couldn't start",
  description:
    "The client configuration could not be loaded. Check the deployment settings and server logs, then try again.",
};

const workspaceAccessPresentation: BootstrapErrorPresentation = {
  title: "Workspace access unavailable",
  description: "Your workspace access couldn't be loaded. Try again.",
};

function normalizedErrorCode(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const normalized = value
    .trim()
    .toLowerCase()
    .replace(/[\s-]+/gu, "_");
  return normalized || null;
}

function isMaintenanceCode(value: unknown): boolean {
  const normalized = normalizedErrorCode(value);
  return normalized === "maintenance" || normalized === "maintenance_mode";
}

function payloadIndicatesMaintenance(value: unknown, depth = 0): boolean {
  if (depth > 2) return false;
  if (typeof value === "string") return isMaintenanceCode(value);
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return (
    isMaintenanceCode(record.code) ||
    isMaintenanceCode(record.type) ||
    payloadIndicatesMaintenance(record.error, depth + 1)
  );
}

function bodyIndicatesMaintenance(body: string | null): boolean {
  if (!body || body.length > 4_096) return false;
  if (isMaintenanceCode(body)) return true;
  try {
    return payloadIndicatesMaintenance(JSON.parse(body));
  } catch {
    return false;
  }
}

function errorMetadata(error: unknown): ErrorMetadata {
  if (!error || typeof error !== "object") {
    return { status: null, code: null, body: null };
  }
  const candidate = error as Record<string, unknown>;
  return {
    status: typeof candidate.status === "number" ? candidate.status : null,
    code: typeof candidate.code === "string" ? candidate.code : null,
    body: typeof candidate.body === "string" ? candidate.body : null,
  };
}

/**
 * Only transient bootstrap reads qualify; presentation copy is not retry
 * authority. The maintenance marker is transient: the deployment is updating
 * and answers again on its own.
 */
export function isTransientBootstrapError(error: unknown, context: BootstrapErrorContext): boolean {
  const metadata = errorMetadata(error);
  if (isMaintenanceCode(metadata.code) || bodyIndicatesMaintenance(metadata.body)) {
    return metadata.status === null || metadata.status >= 500 || metadata.status === 0;
  }
  if (metadata.status !== null) {
    return (
      [0, 502, 503, 504].includes(metadata.status) ||
      (context === "workspace_access" && metadata.status === 500)
    );
  }
  // Do not retry arbitrary TypeErrors from invalid config or application code.
  return (
    error instanceof TypeError &&
    /^(Failed to fetch|fetch failed|Load failed|NetworkError when attempting to fetch resource\.)$/u.test(
      error.message,
    )
  );
}

/** Startup is waiting for the API and will continue by itself. */
export type BootstrapWaitingPresentation = BootstrapErrorPresentation &
  Readonly<{ recovering: true }>;

/**
 * How long an ordinary transient failure reads as "reconnecting" before
 * startup names the problem (it still reconnects by itself after that).
 */
export const BOOTSTRAP_CALM_WINDOW_MS = 120_000;

const updatingPresentation: BootstrapWaitingPresentation = {
  title: "Updating",
  description: "This page continues by itself when the update finishes.",
  recovering: true,
};

const reconnectingPresentation: BootstrapWaitingPresentation = {
  title: "Reconnecting",
  description: "This page continues by itself when the connection is back.",
  recovering: true,
};

const offlinePresentation: BootstrapWaitingPresentation = {
  title: "You're offline",
  description: "This page continues by itself when you're back online.",
  recovering: true,
};

/**
 * The calm state shown while startup keeps retrying a transient failure: an
 * offline device for as long as it says so, an update (the maintenance
 * marker) for as long as it lasts, any other transient failure as a neutral
 * reconnect for the calm window, then the named problem, still retrying.
 */
export function bootstrapWaitingPresentation(
  error: unknown,
  context: BootstrapErrorContext,
  elapsedMs: number,
  online = true,
): BootstrapWaitingPresentation {
  if (!online) return offlinePresentation;
  const metadata = errorMetadata(error);
  if (isMaintenanceCode(metadata.code) || bodyIndicatesMaintenance(metadata.body)) {
    return updatingPresentation;
  }
  if (elapsedMs < BOOTSTRAP_CALM_WINDOW_MS) return reconnectingPresentation;
  return { ...bootstrapErrorPresentation(error, context), recovering: true };
}

/**
 * Bootstrap failures replace the whole application surface, so they should
 * explain the recovery path without exposing API JSON, proxy HTML, or internal
 * configuration details as page copy.
 */
export function bootstrapErrorPresentation(
  error: unknown,
  context: BootstrapErrorContext,
): BootstrapErrorPresentation {
  const metadata = errorMetadata(error);
  if (isMaintenanceCode(metadata.code) || bodyIndicatesMaintenance(metadata.body)) {
    return maintenancePresentation;
  }
  if (
    metadata.status === 0 ||
    normalizedErrorCode(metadata.code) === "network_error" ||
    error instanceof TypeError
  ) {
    return networkUnavailablePresentation;
  }
  if (error instanceof SyntaxError) {
    return context === "client_configuration"
      ? invalidConfigurationResponsePresentation
      : workspaceAccessPresentation;
  }
  if (metadata.status !== null && metadata.status >= 502 && metadata.status <= 504) {
    return temporaryUnavailablePresentation;
  }
  if (context === "client_configuration") {
    return clientConfigurationPresentation;
  }
  if (metadata.status !== null && metadata.status >= 500) {
    return temporaryUnavailablePresentation;
  }
  return workspaceAccessPresentation;
}
