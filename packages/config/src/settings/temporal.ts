import type { Settings } from "./schema";

export type TemporalTlsConnectionConfig = {
  serverNameOverride?: string;
  serverRootCACertificate?: Uint8Array;
  clientCertPair?: {
    crt: Uint8Array;
    key: Uint8Array;
  };
};

export type TemporalConnectionOptions = {
  address: string;
  tls?: true | TemporalTlsConnectionConfig;
  apiKey?: string;
};

export type OrchestratorBackend = "temporal" | "postgres";

/**
 * Which orchestration engines one process runs. `primary` receives all new
 * work that has no recorded owner and is the migration target. The other
 * engine runs only to drain work it still owns. `postgresDrainNeedsMarker`
 * means the Postgres engine starts only once the durable cutover marker
 * exists (it was used on this database before). Opengeni's worker and API
 * read it at startup and every 30 s while it is absent, and start the
 * Postgres engine in place when it appears. Until then behaviour is exactly
 * the pre-orchestrator code path.
 */
export type OrchestratorEngines = {
  primary: OrchestratorBackend;
  temporal: boolean;
  postgres: boolean;
  postgresDrainNeedsMarker: boolean;
};

export function resolveOrchestratorEngines(
  settings: Pick<Settings, "orchestrator" | "orchestratorDrain" | "temporalHostConfigured">,
): OrchestratorEngines {
  if (settings.orchestrator === "postgres") {
    const temporal =
      settings.orchestratorDrain === "true" ||
      (settings.orchestratorDrain === "auto" && settings.temporalHostConfigured);
    return {
      primary: "postgres",
      temporal,
      postgres: true,
      postgresDrainNeedsMarker: false,
    };
  }
  return {
    primary: "temporal",
    temporal: true,
    postgres: settings.orchestratorDrain === "true",
    postgresDrainNeedsMarker: settings.orchestratorDrain === "auto",
  };
}

/**
 * Build one structurally compatible connection policy for both
 * `@temporalio/client` and `@temporalio/worker`. An API key or any custom TLS
 * material enables TLS automatically; the explicit flag covers server-auth TLS
 * without credentials. Secret values are never included in validation errors.
 */
export function temporalConnectionOptions(settings: Settings): TemporalConnectionOptions {
  const apiKey = settings.temporalApiKey?.trim() || undefined;
  const serverNameOverride = settings.temporalTlsServerName?.trim() || undefined;
  const rootCa = decodeTemporalTlsMaterial(
    settings.temporalTlsRootCaCertificateBase64,
    "OPENGENI_TEMPORAL_TLS_ROOT_CA_CERTIFICATE_BASE64",
  );
  const clientCertificate = decodeTemporalTlsMaterial(
    settings.temporalTlsClientCertificateBase64,
    "OPENGENI_TEMPORAL_TLS_CLIENT_CERTIFICATE_BASE64",
  );
  const clientPrivateKey = decodeTemporalTlsMaterial(
    settings.temporalTlsClientPrivateKeyBase64,
    "OPENGENI_TEMPORAL_TLS_CLIENT_PRIVATE_KEY_BASE64",
  );

  if (Boolean(clientCertificate) !== Boolean(clientPrivateKey)) {
    throw new Error(
      "OPENGENI_TEMPORAL_TLS_CLIENT_CERTIFICATE_BASE64 and " +
        "OPENGENI_TEMPORAL_TLS_CLIENT_PRIVATE_KEY_BASE64 must both be set or both omitted",
    );
  }

  const tls: TemporalTlsConnectionConfig = {};
  if (serverNameOverride) {
    tls.serverNameOverride = serverNameOverride;
  }
  if (rootCa) {
    tls.serverRootCACertificate = rootCa;
  }
  if (clientCertificate && clientPrivateKey) {
    tls.clientCertPair = { crt: clientCertificate, key: clientPrivateKey };
  }
  const hasCustomTls = Object.keys(tls).length > 0;
  const tlsEnabled = settings.temporalTlsEnabled || Boolean(apiKey) || hasCustomTls;

  return {
    address: settings.temporalHost,
    ...(tlsEnabled ? { tls: hasCustomTls ? tls : true } : {}),
    ...(apiKey ? { apiKey } : {}),
  };
}

function decodeTemporalTlsMaterial(
  value: string | undefined,
  settingName: string,
): Uint8Array | undefined {
  // RFC 2045 base64 commonly arrives wrapped at 76 columns. Kubernetes
  // stringData and external secret stores preserve those line breaks, so
  // normalize whitespace before applying the strict alphabet/canonical check.
  const encoded = value?.replace(/\s/g, "");
  if (!encoded) {
    return undefined;
  }
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(encoded) || encoded.length % 4 === 1) {
    throw new Error(`${settingName} must contain valid base64`);
  }
  const decoded = Buffer.from(encoded, "base64");
  const canonical = decoded.toString("base64").replace(/=+$/, "");
  if (decoded.length === 0 || canonical !== encoded.replace(/=+$/, "")) {
    throw new Error(`${settingName} must contain valid base64`);
  }
  return new Uint8Array(decoded);
}
