import { z } from "zod";

export const DeploymentProfileId = z.enum([
  "local-compose",
  "local-kubernetes",
  "single-node-kubernetes",
  "kubernetes-external",
  "azure-managed",
  "azure-existing-services",
  "aws-managed",
  "aws-existing-services",
  "gcp-managed",
  "gcp-existing-services",
  "preview-pr",
  "preview-branch",
  "self-contained-kubernetes",
]);

export type DeploymentProfileId = z.infer<typeof DeploymentProfileId>;

export const ProductOverlayId = z.enum(["none", "managed-saas-staging", "managed-saas-production"]);

export type ProductOverlayId = z.infer<typeof ProductOverlayId>;

export const CloudProvider = z.enum(["local", "generic", "azure", "aws", "gcp"]);

export type CloudProvider = z.infer<typeof CloudProvider>;

export const RuntimePlatform = z.enum(["docker-compose", "kubernetes"]);

export type RuntimePlatform = z.infer<typeof RuntimePlatform>;

export const DependencyMode = z.enum(["managed", "external", "inCluster", "disabled"]);

export type DependencyMode = z.infer<typeof DependencyMode>;

export const StorageApi = z.enum(["s3-compatible", "aws-s3", "azure-blob", "gcs"]);

export type StorageApi = z.infer<typeof StorageApi>;

// Mirror of `@opengeni/contracts` SandboxBackend (13 values; every member is
// additive at the end). 3-way enum parity is pinned by the SDK contract-parity
// test.
export const SandboxBackend = z.enum([
  "docker",
  "modal",
  "local",
  "none",
  "daytona",
  "runloop",
  "e2b",
  "blaxel",
  "cloudflare",
  "vercel",
  "selfhosted",
  "opensandbox",
  "compute",
]);

export type SandboxBackend = z.infer<typeof SandboxBackend>;

export const SecretDeliveryMode = z.enum([
  "envFile",
  "kubernetesSecret",
  "externalSecrets",
  "vault",
  "azureKeyVault",
  "awsSecretsManager",
  "gcpSecretManager",
]);

export type SecretDeliveryMode = z.infer<typeof SecretDeliveryMode>;

export const ObservabilityBackend = z.enum([
  "none",
  "otel",
  "grafanaLgtm",
  "azureMonitor",
  "awsManaged",
  "gcpManaged",
  "prometheusGrafana",
  "datadog",
  "honeycomb",
  "customerProvided",
]);

export type ObservabilityBackend = z.infer<typeof ObservabilityBackend>;

export const AccessMode = z.enum(["disabled", "sharedKey", "externalGateway"]);

export type AccessMode = z.infer<typeof AccessMode>;

export const ProductAccessMode = z.enum(["local", "configured", "managed"]);

export type ProductAccessMode = z.infer<typeof ProductAccessMode>;

export const ProductBillingMode = z.enum(["disabled", "stripe"]);

export type ProductBillingMode = z.infer<typeof ProductBillingMode>;

export const ProductEntitlementsMode = z.enum(["none", "static", "managed"]);

export type ProductEntitlementsMode = z.infer<typeof ProductEntitlementsMode>;

export const ProductUsageLimitsMode = z.enum(["none", "static", "managed"]);

export type ProductUsageLimitsMode = z.infer<typeof ProductUsageLimitsMode>;

export const SecretRef = z.object({
  name: z.string().min(1),
  key: z.string().min(1).optional(),
});

export type SecretRef = z.infer<typeof SecretRef>;

export const ExternalServiceRef = z.object({
  endpoint: z.string().min(1).optional(),
  secretRef: SecretRef.optional(),
  tlsSecretRef: SecretRef.optional(),
  notes: z.string().min(1).optional(),
});

export type ExternalServiceRef = z.infer<typeof ExternalServiceRef>;

export const ManagedServiceRef = z.object({
  provider: CloudProvider.exclude(["local"]),
  resourceGroup: z.string().min(1).optional(),
  resourceName: z.string().min(1).optional(),
  sku: z.string().min(1).optional(),
  notes: z.string().min(1).optional(),
});

export type ManagedServiceRef = z.infer<typeof ManagedServiceRef>;

export const RuntimeSpec = z.object({
  platform: RuntimePlatform,
  cloud: CloudProvider,
  namespace: z.string().min(1).optional(),
  region: z.string().min(1).optional(),
  imageRegistry: z.string().min(1).optional(),
  releaseName: z.string().min(1).default("opengeni"),
});

export type RuntimeSpec = z.infer<typeof RuntimeSpec>;

export const DatabaseSpec = z.object({
  mode: DependencyMode.exclude(["disabled"]),
  engine: z.literal("postgres"),
  pgvectorRequired: z.boolean().default(true),
  external: ExternalServiceRef.optional(),
  managed: ManagedServiceRef.optional(),
});

export type DatabaseSpec = z.infer<typeof DatabaseSpec>;

export const TemporalSpec = z.object({
  // "disabled" is valid only with orchestrator.backend=postgres (a Postgres-only
  // install); the contract refinement enforces that.
  mode: DependencyMode,
  namespace: z.string().min(1).default("default"),
  taskQueue: z.string().min(1).default("opengeni-runs-ts"),
  external: ExternalServiceRef.optional(),
  managed: ManagedServiceRef.optional(),
});

export type TemporalSpec = z.infer<typeof TemporalSpec>;

export const OrchestratorBackend = z.enum(["temporal", "postgres"]);

export type OrchestratorBackend = z.infer<typeof OrchestratorBackend>;

export const OrchestratorDrain = z.enum(["auto", "true", "false"]);

export type OrchestratorDrain = z.infer<typeof OrchestratorDrain>;

// OPENGENI_ORCHESTRATOR / OPENGENI_ORCHESTRATOR_DRAIN (docs/postgres-orchestrator.md).
// Absent means the Temporal orchestrator with drain auto, exactly as before.
export const OrchestratorSpec = z.object({
  backend: OrchestratorBackend.default("temporal"),
  drain: OrchestratorDrain.default("auto"),
});

export type OrchestratorSpec = z.infer<typeof OrchestratorSpec>;

export const NatsSpec = z.object({
  mode: DependencyMode.exclude(["managed", "disabled"]),
  external: ExternalServiceRef.optional(),
});

export type NatsSpec = z.infer<typeof NatsSpec>;

export const ObjectStorageSpec = z.object({
  mode: DependencyMode.exclude(["disabled"]),
  api: StorageApi,
  bucket: z.string().min(1),
  external: ExternalServiceRef.optional(),
  managed: ManagedServiceRef.optional(),
});

export type ObjectStorageSpec = z.infer<typeof ObjectStorageSpec>;

export const SecretsSpec = z.object({
  mode: SecretDeliveryMode,
  external: ExternalServiceRef.optional(),
});

export type SecretsSpec = z.infer<typeof SecretsSpec>;

export const IngressSpec = z.object({
  enabled: z.boolean().default(true),
  tls: z.boolean().default(true),
  sseTimeoutSeconds: z.number().int().positive().default(3600),
  external: ExternalServiceRef.optional(),
});

export type IngressSpec = z.infer<typeof IngressSpec>;

export const ObservabilitySpec = z.object({
  backend: ObservabilityBackend,
  requireTraces: z.boolean().default(true),
  requireMetrics: z.boolean().default(true),
  requireStructuredLogs: z.boolean().default(true),
  external: ExternalServiceRef.optional(),
});

export type ObservabilitySpec = z.infer<typeof ObservabilitySpec>;

export const AccessSpec = z.object({
  mode: AccessMode,
  allowUnauthenticatedHealth: z.boolean().default(true),
  allowUnauthenticatedMetrics: z.boolean().default(false),
  external: ExternalServiceRef.optional(),
});

export type AccessSpec = z.infer<typeof AccessSpec>;

export const ProductPostureSpec = z.object({
  accessMode: ProductAccessMode,
  billingMode: ProductBillingMode.default("disabled"),
  entitlementsMode: ProductEntitlementsMode.default("none"),
  usageLimitsMode: ProductUsageLimitsMode.default("none"),
  publicBaseUrl: z.string().url().optional(),
});

export type ProductPostureSpec = z.infer<typeof ProductPostureSpec>;

export const SandboxSpec = z.object({
  backend: SandboxBackend,
  preparationProfiles: z.array(z.enum(["none", "azure", "github"])).default(["none"]),
  envAllowlist: z.array(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/)).default([]),
});

export type SandboxSpec = z.infer<typeof SandboxSpec>;

export const BackupSpec = z.object({
  postgresRequired: z.boolean().default(true),
  objectStorageRequired: z.boolean().default(true),
  restoreDrillRequired: z.boolean().default(true),
});

export type BackupSpec = z.infer<typeof BackupSpec>;

export const DeploymentContract = z
  .object({
    profile: DeploymentProfileId,
    runtime: RuntimeSpec,
    database: DatabaseSpec,
    temporal: TemporalSpec,
    orchestrator: OrchestratorSpec.optional(),
    nats: NatsSpec,
    objectStorage: ObjectStorageSpec,
    secrets: SecretsSpec,
    ingress: IngressSpec,
    access: AccessSpec,
    product: ProductPostureSpec,
    observability: ObservabilitySpec,
    sandbox: SandboxSpec,
    backups: BackupSpec.default({
      postgresRequired: true,
      objectStorageRequired: true,
      restoreDrillRequired: true,
    }),
  })
  .superRefine((contract, ctx) => {
    if (contract.runtime.platform === "kubernetes" && !contract.runtime.namespace) {
      ctx.addIssue({
        code: "custom",
        path: ["runtime", "namespace"],
        message: "Kubernetes deployments require runtime.namespace",
      });
    }
    if (contract.runtime.platform === "docker-compose" && contract.runtime.cloud !== "local") {
      ctx.addIssue({
        code: "custom",
        path: ["runtime", "cloud"],
        message: "docker-compose deployments must use the local cloud target",
      });
    }
    if (contract.profile.startsWith("azure") && contract.runtime.cloud !== "azure") {
      ctx.addIssue({
        code: "custom",
        path: ["runtime", "cloud"],
        message: "Azure profiles require runtime.cloud=azure",
      });
    }
    if (contract.profile.startsWith("aws") && contract.runtime.cloud !== "aws") {
      ctx.addIssue({
        code: "custom",
        path: ["runtime", "cloud"],
        message: "AWS profiles require runtime.cloud=aws",
      });
    }
    if (contract.profile.startsWith("gcp") && contract.runtime.cloud !== "gcp") {
      ctx.addIssue({
        code: "custom",
        path: ["runtime", "cloud"],
        message: "GCP profiles require runtime.cloud=gcp",
      });
    }
    if (contract.profile.startsWith("preview") && contract.runtime.platform !== "kubernetes") {
      ctx.addIssue({
        code: "custom",
        path: ["runtime", "platform"],
        message: "Preview profiles require Kubernetes runtime",
      });
    }
    if (contract.ingress.enabled && contract.access.mode === "disabled") {
      ctx.addIssue({
        code: "custom",
        path: ["access", "mode"],
        message: "ingress-enabled deployments require shared-key auth or an external gateway",
      });
    }
    if (contract.product.billingMode === "stripe" && contract.product.accessMode !== "managed") {
      ctx.addIssue({
        code: "custom",
        path: ["product", "billingMode"],
        message: "Stripe billing requires product.accessMode=managed",
      });
    }
    if (contract.product.accessMode === "managed" && !contract.product.publicBaseUrl) {
      ctx.addIssue({
        code: "custom",
        path: ["product", "publicBaseUrl"],
        message: "managed product access requires product.publicBaseUrl",
      });
    }
    requireModeReference(
      ctx,
      ["database"],
      contract.database.mode,
      contract.database.external,
      contract.database.managed,
    );
    requireModeReference(
      ctx,
      ["temporal"],
      contract.temporal.mode,
      contract.temporal.external,
      contract.temporal.managed,
    );
    if (contract.temporal.mode === "disabled" && contract.orchestrator?.backend !== "postgres") {
      ctx.addIssue({
        code: "custom",
        path: ["temporal", "mode"],
        message:
          "temporal.mode=disabled requires orchestrator.backend=postgres; the Temporal orchestrator needs a Temporal endpoint",
      });
    }
    requireModeReference(
      ctx,
      ["objectStorage"],
      contract.objectStorage.mode,
      contract.objectStorage.external,
      contract.objectStorage.managed,
    );
    if (contract.nats.mode === "external" && !contract.nats.external) {
      ctx.addIssue({
        code: "custom",
        path: ["nats", "external"],
        message: "external NATS requires an external service reference",
      });
    }
    if (
      contract.objectStorage.api === "azure-blob" &&
      contract.objectStorage.mode !== "managed" &&
      contract.runtime.cloud !== "azure"
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["objectStorage", "api"],
        message: "azure-blob storage is only valid for Azure managed/reference deployments",
      });
    }
    if (
      contract.objectStorage.api === "aws-s3" &&
      !["aws", "generic"].includes(contract.runtime.cloud)
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["objectStorage", "api"],
        message: "aws-s3 storage is only valid for AWS or generic Kubernetes deployments",
      });
    }
    if (
      contract.objectStorage.api === "gcs" &&
      !["gcp", "generic"].includes(contract.runtime.cloud)
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["objectStorage", "api"],
        message: "gcs storage is only valid for GCP or generic Kubernetes deployments",
      });
    }
  });

export type DeploymentContract = z.infer<typeof DeploymentContract>;

export function temporalDisabled(contract: DeploymentContract): boolean {
  return contract.temporal.mode === "disabled";
}

/** Why a contract that still selects the removed OpenSandbox backend is refused. */
export const RETIRED_OPENSANDBOX_CONTRACT_MESSAGE =
  "sandbox.backend=opensandbox: OpenSandbox was removed from Opengeni. Set sandbox.backend to compute " +
  "(Opengeni compute; its hosts need /dev/kvm) or selfhosted (Connected Machines). See the release " +
  "notes for removing the leftover OpenSandbox components.";

export function parseDeploymentContract(input: unknown): DeploymentContract {
  const contract = DeploymentContract.parse(input);
  if (contract.sandbox.backend === "opensandbox") {
    throw new Error(RETIRED_OPENSANDBOX_CONTRACT_MESSAGE);
  }
  return contract;
}

function requireModeReference(
  ctx: z.RefinementCtx,
  path: Array<string | number>,
  mode: DependencyMode,
  external: ExternalServiceRef | undefined,
  managed: ManagedServiceRef | undefined,
): void {
  if (mode === "external" && !external) {
    ctx.addIssue({
      code: "custom",
      path: [...path, "external"],
      message: "external mode requires an external service reference",
    });
  }
  if (mode === "managed" && !managed) {
    ctx.addIssue({
      code: "custom",
      path: [...path, "managed"],
      message: "managed mode requires a managed service reference",
    });
  }
}
