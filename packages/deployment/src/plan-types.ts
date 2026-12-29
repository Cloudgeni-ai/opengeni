import type { DeploymentProfileId } from "./contract";

export type PreflightCheckId =
  | "kubernetes-context"
  | "container-registry"
  | "postgres-connectivity"
  | "postgres-pgvector"
  | "postgres-migrations"
  | "temporal-connectivity"
  | "temporal-worker-task-queue"
  | "nats-pubsub"
  | "object-storage-read-write"
  | "secret-delivery"
  | "access-boundary"
  | "product-access-resolver"
  | "managed-auth-email"
  | "billing-stripe-webhook"
  | "usage-limits"
  | "ingress-sse"
  | "otel-export"
  | "sandbox-readiness"
  | "backup-policy"
  | "conformance-session";

export interface PreflightCheck {
  id: PreflightCheckId;
  required: boolean;
  description: string;
}

export interface DeploymentStackPlan {
  profile: DeploymentProfileId;
  terraformRoot: string | null;
  helmValuesFile: string | null;
  platformDependencies: PlatformDependencyPlan[];
  creates: string[];
  externalDependencies: string[];
  requiredSecretKeys: string[];
  deployCommands: string[];
  verifyCommands: string[];
  destroyCommands: string[];
  notes: string[];
}

export interface PlatformDependencyPlan {
  id: "nats" | "temporal";
  lifecycle: "officialChart" | "external";
  namespace: string;
  releaseName: string;
  chartRepoName: string | null;
  chartRepoUrl: string | null;
  chartName: string | null;
  valuesFile: string | null;
  runtimeEnv: Record<string, string>;
  requiredEnvVars: string[];
  requiredSecretKeys: string[];
  installCommands: string[];
  verifyCommands: string[];
  destroyCommands: string[];
  notes: string[];
}

export interface TerraformOutputValue {
  sensitive?: boolean;
  type?: unknown;
  value: unknown;
}

export type TerraformOutputs = Record<string, TerraformOutputValue>;

export interface DeploymentRuntimeArtifacts {
  profile: DeploymentProfileId;
  helmValuesYaml: string;
  runtimeEnv: string;
  requiredEnvVars: string[];
  missingEnvVars: string[];
  sensitiveTerraformOutputsUsed: string[];
  summary: {
    helmValueKeys: string[];
    runtimeEnvKeys: string[];
    secretNames: string[];
  };
}
