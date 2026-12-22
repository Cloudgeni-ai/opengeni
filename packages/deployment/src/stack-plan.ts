import { type DeploymentContract, type ProductOverlayId, temporalDisabled } from "./contract";
import type { DeploymentStackPlan } from "./plan-types";
import { platformDependencyPlans, usesOfficialPlatformChart } from "./platform-dependencies";
import { profileRequiredSecretKeys, requiredRuntimeEnvVars } from "./required-environment";
import { secretLikeRuntimeEnv } from "./runtime-artifacts";
import { deployCommands, destroyCommands, verifyCommands } from "./stack-commands";

export function stackPlanFor(
  contract: DeploymentContract,
  productOverlay: ProductOverlayId = "none",
  env: Record<string, string | undefined> = process.env,
): DeploymentStackPlan {
  const terraformRoot = terraformRootFor(contract);
  const helmValuesFile = helmValuesFileFor(contract);
  // Only Terraform-backed stacks generate runtime.env and Helm config from
  // these inputs. Other Kubernetes profiles intentionally deploy reviewed
  // values files. Refuse an apparent paid activation that their plan would
  // otherwise silently drop and leave at the free chart defaults.
  if (
    !terraformRoot &&
    contract.runtime.platform === "kubernetes" &&
    ((env.OPENGENI_SANDBOX_WARM_BILLING_MODE !== undefined &&
      env.OPENGENI_SANDBOX_WARM_BILLING_MODE !== "usage_only") ||
      (env.OPENGENI_SANDBOX_WARM_RATE_MICROS_PER_SECOND_JSON !== undefined &&
        env.OPENGENI_SANDBOX_WARM_RATE_MICROS_PER_SECOND_JSON !== "{}"))
  ) {
    throw new Error(
      "Non-Terraform Kubernetes stack plans do not render sandbox warm billing environment settings; set and review both config.OPENGENI_SANDBOX_WARM_BILLING_MODE and config.OPENGENI_SANDBOX_WARM_RATE_MICROS_PER_SECOND_JSON in the Helm values file",
    );
  }
  const platformDependencies = platformDependencyPlans(contract);
  const requiredSecretKeys = [
    ...requiredRuntimeEnvVars(contract, env).filter((name) => secretLikeRuntimeEnv(name)),
    ...platformDependencies.flatMap((dependency) => dependency.requiredSecretKeys),
    ...profileRequiredSecretKeys(contract),
  ];
  return {
    profile: contract.profile,
    terraformRoot,
    helmValuesFile,
    platformDependencies,
    creates: createdResourceClasses(contract),
    externalDependencies: externalDependencies(contract),
    requiredSecretKeys,
    deployCommands: deployCommands(
      contract,
      terraformRoot,
      helmValuesFile,
      platformDependencies,
      productOverlay,
      env,
    ),
    verifyCommands: verifyCommands(contract, platformDependencies, productOverlay),
    destroyCommands: destroyCommands(contract, terraformRoot, platformDependencies),
    notes: planNotes(contract),
  };
}

function terraformRootFor(contract: DeploymentContract): string | null {
  if (
    contract.profile.endsWith("existing-services") ||
    !["azure", "aws", "gcp"].includes(contract.runtime.cloud)
  ) {
    return null;
  }
  return `deploy/terraform/${contract.runtime.cloud}`;
}

function helmValuesFileFor(contract: DeploymentContract): string | null {
  if (contract.profile === "local-kubernetes")
    return "deploy/helm/opengeni/values.local-kubernetes.example.yaml";
  if (contract.profile === "single-node-kubernetes")
    return "deploy/helm/opengeni/values.single-node.example.yaml";
  if (contract.profile === "preview-pr" || contract.profile === "preview-branch")
    return "deploy/helm/opengeni/values.preview-managed.example.yaml";
  if (contract.profile === "azure-managed")
    return "deploy/helm/opengeni/values.azure-managed.example.yaml";
  if (contract.profile === "azure-existing-services")
    return "deploy/helm/opengeni/values.azure-existing-services.example.yaml";
  if (contract.profile === "aws-managed")
    return "deploy/helm/opengeni/values.aws-managed.example.yaml";
  if (contract.profile === "gcp-managed")
    return "deploy/helm/opengeni/values.gcp-managed.example.yaml";
  return null;
}

function createdResourceClasses(contract: DeploymentContract): string[] {
  const out = [
    "Opengeni Kubernetes namespace",
    "Opengeni Helm release",
    "runtime secret or external secret reference",
  ];
  if (contract.runtime.cloud === "azure" && contract.profile === "azure-managed") {
    out.unshift(
      "Azure resource group",
      "AKS cluster",
      "Azure Container Registry",
      "Azure Key Vault",
      "Azure Blob container",
      "optional Azure Database for PostgreSQL",
      "optional virtual network, private endpoints, and private DNS zones",
    );
  } else if (contract.runtime.cloud === "aws" && contract.profile === "aws-managed") {
    out.unshift(
      "EKS cluster",
      "ECR repositories",
      "S3 bucket",
      "AWS Secrets Manager secret",
      "IAM roles and policies",
      "optional RDS PostgreSQL",
    );
  } else if (contract.runtime.cloud === "gcp" && contract.profile === "gcp-managed") {
    out.unshift(
      "GKE cluster",
      "Artifact Registry repository",
      "GCS bucket",
      "Secret Manager secret",
      "IAM service accounts and bindings",
      "optional Cloud SQL PostgreSQL",
    );
  } else if (contract.profile === "single-node-kubernetes") {
    out.push(
      temporalDisabled(contract)
        ? "persistent single-node Postgres/NATS/Garage services and local volumes"
        : "persistent single-node Postgres/Temporal/NATS/Garage services and local volumes",
    );
  } else if (
    contract.database.mode === "inCluster" ||
    contract.temporal.mode === "inCluster" ||
    contract.nats.mode === "inCluster" ||
    contract.objectStorage.mode === "inCluster"
  ) {
    out.push(
      temporalDisabled(contract)
        ? "disposable in-cluster Postgres/NATS/Garage fixtures"
        : "disposable in-cluster Postgres/Temporal/NATS/Garage fixtures",
    );
  }
  if (usesOfficialPlatformChart(contract, "nats")) {
    out.push("official NATS Helm release in opengeni-platform namespace");
  }
  if (usesOfficialPlatformChart(contract, "temporal")) {
    out.push("official Temporal Helm release in opengeni-platform namespace");
  }
  return out;
}

function externalDependencies(contract: DeploymentContract): string[] {
  const out: string[] = [];
  if (contract.database.mode === "external")
    out.push("Postgres with pgvector reachable through OPENGENI_DATABASE_URL");
  if (contract.temporal.mode === "external" && !usesOfficialPlatformChart(contract, "temporal")) {
    out.push("Temporal Cloud, existing Temporal, or official Temporal Helm chart endpoint");
  }
  if (contract.nats.mode === "external" && !usesOfficialPlatformChart(contract, "nats")) {
    out.push("Existing NATS endpoint or official NATS Helm chart endpoint");
  }
  if (contract.objectStorage.mode === "external")
    out.push(`${contract.objectStorage.api} object storage credentials and bucket/container`);
  if (contract.ingress.enabled)
    out.push("Ingress/TLS stack with SSE buffering disabled and 3600s timeouts");
  if (contract.access.mode === "externalGateway")
    out.push("Gateway-managed authentication and authorization");
  return out;
}

function planNotes(contract: DeploymentContract): string[] {
  const notes = [
    "Keep provider resource names, generated credentials, kubeconfigs, Terraform state, and filled tfvars in private operator-controlled storage outside the repository.",
    "Use the generated destroy commands as the baseline cleanup path for environments created from this plan.",
  ];
  if (contract.access.mode === "sharedKey") {
    notes.push(
      "Generate OPENGENI_ACCESS_KEY outside source control and provide it through the runtime secret path.",
    );
  }
  if (contract.nats.mode === "external") {
    notes.push(
      "NATS is intentionally outside the Opengeni app chart; use an existing endpoint or the official NATS Helm chart.",
    );
  }
  if (contract.temporal.mode === "external") {
    notes.push(
      "Temporal is intentionally outside the Opengeni app chart; use Temporal Cloud, an existing endpoint, or the official Temporal Helm chart.",
    );
  }
  if (temporalDisabled(contract)) {
    notes.push(
      "The Postgres orchestrator runs without Temporal: the plan installs no Temporal server and sets no Temporal settings. Moving an existing release off Temporal follows the Postgres orchestrator section of docs/deployment.md.",
    );
  } else if (contract.orchestrator?.backend === "postgres") {
    notes.push(
      "The Postgres orchestrator starts new work while the processes keep running Temporal to drain the work it still owns. Remove Temporal only after it owns nothing (docs/deployment.md).",
    );
  }
  if (contract.profile === "single-node-kubernetes") {
    notes.push(
      "This profile is one persistent machine with no service redundancy; Kubernetes owns restart, volume, and upgrade sequencing only.",
      "Bind NodePorts to loopback and expose only the documented edge ports through the private network boundary.",
      "Create the runtime, migration, Postgres, and Garage Secrets (env keys plus garage.toml) before the two-phase Helm bootstrap.",
    );
  }
  return notes;
}
