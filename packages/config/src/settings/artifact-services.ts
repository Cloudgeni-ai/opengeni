import { z } from "zod";
import { optionalEnvironmentValue } from "./env-values";
import { dbSearchPath } from "./environment-access";
import { ObjectStorageSettingsSchema, validateObjectStorageSettings } from "./object-storage";
import { SettingsSchema } from "./schema";

// Independently supervised artifact services are not API/agent runtimes. Parse
// only their actual capabilities, using the same field schemas as getSettings.
const ArtifactServiceSettingsSchema = SettingsSchema.pick({
  serviceName: true,
  environment: true,
  deploymentRevision: true,
  dbSchema: true,
  rlsStrategy: true,
  databasePreparedStatements: true,
  databasePoolIdleTimeoutSeconds: true,
  databasePoolMaxLifetimeSeconds: true,
  observabilityStructuredLogs: true,
  observabilityMetricsEnabled: true,
  observabilityOtlpEndpoint: true,
  observabilityOtlpHeaders: true,
});

const ArtifactOutboxSettingsSchema = ArtifactServiceSettingsSchema.extend({
  natsUrl: SettingsSchema.shape.natsUrl,
  selfhostedNatsControlUser: SettingsSchema.shape.selfhostedNatsControlUser,
  selfhostedNatsControlPassword: SettingsSchema.shape.selfhostedNatsControlPassword,
  natsArtifactOutboxUser: z.string().optional(),
  natsArtifactOutboxPassword: z.string().optional(),
});

const ArtifactMaterializerSettingsSchema = ArtifactServiceSettingsSchema.extend(
  ObjectStorageSettingsSchema.shape,
);

export type ArtifactOutboxSettings = z.infer<typeof ArtifactOutboxSettingsSchema>;

export type ArtifactMaterializerSettings = z.infer<typeof ArtifactMaterializerSettingsSchema>;

function artifactServiceEnvironment(source: NodeJS.ProcessEnv) {
  const optional = (name: string) => optionalEnvironmentValue(name, source);
  return {
    serviceName: optional("OPENGENI_SERVICE_NAME"),
    environment: optional("OPENGENI_ENVIRONMENT"),
    deploymentRevision:
      optional("OPENGENI_DEPLOYMENT_REVISION") ??
      optional("SOURCE_VERSION") ??
      optional("GITHUB_SHA"),
    dbSchema: optional("OPENGENI_DB_SCHEMA"),
    rlsStrategy: optional("OPENGENI_RLS_STRATEGY"),
    databasePreparedStatements: optional("OPENGENI_DATABASE_PREPARED_STATEMENTS"),
    databasePoolIdleTimeoutSeconds: optional("OPENGENI_DATABASE_POOL_IDLE_TIMEOUT_SECONDS"),
    databasePoolMaxLifetimeSeconds: optional("OPENGENI_DATABASE_POOL_MAX_LIFETIME_SECONDS"),
    observabilityStructuredLogs: optional("OPENGENI_OBSERVABILITY_STRUCTURED_LOGS"),
    observabilityMetricsEnabled: optional("OPENGENI_OBSERVABILITY_METRICS_ENABLED"),
    observabilityOtlpEndpoint:
      optional("OPENGENI_OTEL_EXPORTER_OTLP_ENDPOINT") ?? optional("OTEL_EXPORTER_OTLP_ENDPOINT"),
    observabilityOtlpHeaders:
      optional("OPENGENI_OTEL_EXPORTER_OTLP_HEADERS") ?? optional("OTEL_EXPORTER_OTLP_HEADERS"),
  };
}

export function getArtifactOutboxSettings(
  source: NodeJS.ProcessEnv = process.env,
): ArtifactOutboxSettings {
  const settings = ArtifactOutboxSettingsSchema.parse({
    ...artifactServiceEnvironment(source),
    natsUrl: optionalEnvironmentValue("OPENGENI_NATS_URL", source),
    selfhostedNatsControlUser: optionalEnvironmentValue(
      "OPENGENI_SELFHOSTED_NATS_CONTROL_USER",
      source,
    ),
    selfhostedNatsControlPassword: optionalEnvironmentValue(
      "OPENGENI_SELFHOSTED_NATS_CONTROL_PASSWORD",
      source,
    ),
    natsArtifactOutboxUser: optionalEnvironmentValue("OPENGENI_NATS_ARTIFACT_OUTBOX_USER", source),
    natsArtifactOutboxPassword: optionalEnvironmentValue(
      "OPENGENI_NATS_ARTIFACT_OUTBOX_PASSWORD",
      source,
    ),
  });
  dbSearchPath(settings);
  if (
    Boolean(settings.selfhostedNatsControlUser) !== Boolean(settings.selfhostedNatsControlPassword)
  ) {
    throw new Error("Artifact outbox NATS control user and password must be configured together");
  }
  if (Boolean(settings.natsArtifactOutboxUser) !== Boolean(settings.natsArtifactOutboxPassword)) {
    throw new Error(
      "OPENGENI_NATS_ARTIFACT_OUTBOX_USER and OPENGENI_NATS_ARTIFACT_OUTBOX_PASSWORD must be configured together",
    );
  }
  return settings;
}

export function getArtifactMaterializerSettings(
  source: NodeJS.ProcessEnv = process.env,
): ArtifactMaterializerSettings {
  const optional = (name: string) => optionalEnvironmentValue(name, source);
  const settings = ArtifactMaterializerSettingsSchema.parse({
    ...artifactServiceEnvironment(source),
    objectStorageEndpoint: optional("OPENGENI_OBJECT_STORAGE_ENDPOINT"),
    objectStorageInternalEndpoint: optional("OPENGENI_OBJECT_STORAGE_INTERNAL_ENDPOINT"),
    objectStorageSandboxEndpoint: optional("OPENGENI_OBJECT_STORAGE_SANDBOX_ENDPOINT"),
    objectStorageBackend: optional("OPENGENI_OBJECT_STORAGE_BACKEND"),
    objectStorageBucket: optional("OPENGENI_OBJECT_STORAGE_BUCKET"),
    objectStorageRegion: optional("OPENGENI_OBJECT_STORAGE_REGION"),
    objectStorageAccessKeyId: optional("OPENGENI_OBJECT_STORAGE_ACCESS_KEY_ID"),
    objectStorageSecretAccessKey: optional("OPENGENI_OBJECT_STORAGE_SECRET_ACCESS_KEY"),
    objectStorageForcePathStyle: optional("OPENGENI_OBJECT_STORAGE_FORCE_PATH_STYLE"),
    objectStorageAzureConnectionString: optional("OPENGENI_OBJECT_STORAGE_AZURE_CONNECTION_STRING"),
    objectStorageAzureAccountName: optional("OPENGENI_OBJECT_STORAGE_AZURE_ACCOUNT_NAME"),
    objectStorageAzureAccountKey: optional("OPENGENI_OBJECT_STORAGE_AZURE_ACCOUNT_KEY"),
    objectStorageAzureEndpoint: optional("OPENGENI_OBJECT_STORAGE_AZURE_ENDPOINT"),
    objectStorageAzureAuth: optional("OPENGENI_OBJECT_STORAGE_AZURE_AUTH"),
    azureTenantId: optional("AZURE_TENANT_ID"),
    azureClientId: optional("AZURE_CLIENT_ID"),
    azureFederatedTokenFile: optional("AZURE_FEDERATED_TOKEN_FILE"),
    azureClientSecret: optional("AZURE_CLIENT_SECRET"),
    azureAuthorityHost: optional("AZURE_AUTHORITY_HOST"),
    objectStorageGcsProjectId: optional("OPENGENI_OBJECT_STORAGE_GCS_PROJECT_ID"),
    objectStorageGcsCredentialsJson: optional("OPENGENI_OBJECT_STORAGE_GCS_CREDENTIALS_JSON"),
    objectStorageGcsKeyFilename: optional("OPENGENI_OBJECT_STORAGE_GCS_KEY_FILENAME"),
    objectStorageGcsApiEndpoint: optional("OPENGENI_OBJECT_STORAGE_GCS_API_ENDPOINT"),
  });
  dbSearchPath(settings);
  validateObjectStorageSettings(settings);
  return settings;
}
