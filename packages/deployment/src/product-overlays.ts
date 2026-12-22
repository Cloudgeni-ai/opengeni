import {
  type DeploymentContract,
  type DeploymentProfileId,
  OrchestratorBackend,
  OrchestratorDrain,
  type ProductOverlayId,
  parseDeploymentContract,
  temporalDisabled,
} from "./contract";
import type { TerraformOutputs } from "./plan-types";
import { deploymentProfiles } from "./profiles";
import { firstNonEmpty } from "./runtime-env-entries";
import { terraformOutputObject, terraformOutputString } from "./terraform-outputs";

export function contractForProfile(
  profile: DeploymentProfileId,
  overlay: ProductOverlayId = "none",
  env: Record<string, string | undefined> = process.env,
): DeploymentContract {
  return applyOrchestratorEnv(applyProductOverlay(deploymentProfiles[profile], overlay, env), env);
}

/**
 * Applies OPENGENI_ORCHESTRATOR and OPENGENI_ORCHESTRATOR_DRAIN to a contract.
 * Unset (or temporal with drain auto) returns the contract unchanged. With the
 * Postgres orchestrator, Temporal stays in the plan only while the processes
 * would still run it to drain old work: drain true, or drain auto with
 * OPENGENI_TEMPORAL_HOST set (the same rule the runtime applies). Otherwise
 * the plan has no Temporal dependency, checks or settings.
 */
export function applyOrchestratorEnv(
  contract: DeploymentContract,
  env: Record<string, string | undefined> = process.env,
): DeploymentContract {
  const backendInput = env.OPENGENI_ORCHESTRATOR?.trim() || undefined;
  const drainInput = env.OPENGENI_ORCHESTRATOR_DRAIN?.trim().toLowerCase() || undefined;
  if (!backendInput && !drainInput) return contract;
  const backend = OrchestratorBackend.safeParse(backendInput ?? "temporal");
  if (!backend.success) {
    throw new Error(
      `OPENGENI_ORCHESTRATOR must be temporal or postgres, got ${JSON.stringify(backendInput)}`,
    );
  }
  const drain = OrchestratorDrain.safeParse(drainInput ?? "auto");
  if (!drain.success) {
    throw new Error(
      `OPENGENI_ORCHESTRATOR_DRAIN must be auto, true or false, got ${JSON.stringify(drainInput)}`,
    );
  }
  if (backend.data === "temporal" && drain.data === "auto") return contract;
  const keepsTemporal =
    backend.data === "temporal" ||
    drain.data === "true" ||
    (drain.data === "auto" && Boolean(env.OPENGENI_TEMPORAL_HOST?.trim()));
  return parseDeploymentContract({
    ...contract,
    orchestrator: { backend: backend.data, drain: drain.data },
    temporal: keepsTemporal
      ? contract.temporal
      : {
          mode: "disabled",
          namespace: contract.temporal.namespace,
          taskQueue: contract.temporal.taskQueue,
        },
  });
}

/**
 * Fills OPENGENI_ORCHESTRATOR, OPENGENI_ORCHESTRATOR_DRAIN and
 * OPENGENI_TEMPORAL_HOST from Terraform outputs when the environment does not
 * set them, so runtime artifacts follow the orchestrator chosen in tfvars.
 */
export function deploymentEnvWithTerraformOrchestrator(
  env: Record<string, string | undefined>,
  terraformOutputs: TerraformOutputs,
): Record<string, string | undefined> {
  const helmSetValues = terraformOutputObject(terraformOutputs, "helm_set_values");
  const out = { ...env };
  const defaults: Record<string, string | undefined> = {
    OPENGENI_ORCHESTRATOR: helmSetValues["orchestrator.backend"],
    OPENGENI_ORCHESTRATOR_DRAIN: helmSetValues["orchestrator.drain"],
    OPENGENI_TEMPORAL_HOST: terraformOutputString(terraformOutputs, "temporal_host"),
  };
  for (const [key, value] of Object.entries(defaults)) {
    if (!out[key]?.trim() && value) out[key] = value;
  }
  return out;
}

export function postgresOrchestratorValuesFile(contract: DeploymentContract): string | null {
  if (!temporalDisabled(contract) || contract.runtime.platform !== "kubernetes") return null;
  return contract.profile === "single-node-kubernetes"
    ? "deploy/helm/opengeni/values.postgres-orchestrator.single-node.example.yaml"
    : "deploy/helm/opengeni/values.postgres-orchestrator.multi-node.example.yaml";
}

export function applyProductOverlay(
  contract: DeploymentContract,
  overlay: ProductOverlayId,
  env: Record<string, string | undefined> = process.env,
): DeploymentContract {
  if (overlay === "none") {
    return parseDeploymentContract(contract);
  }
  const publicBaseUrl =
    overlay === "managed-saas-staging"
      ? (firstNonEmpty(
          env.OPENGENI_STAGING_PUBLIC_BASE_URL,
          env.OPENGENI_STAGING_FINAL_BASE_URL,
          env.OPENGENI_PUBLIC_BASE_URL,
        ) ?? "https://staging.app.opengeni.ai")
      : (firstNonEmpty(env.OPENGENI_PRODUCTION_FINAL_BASE_URL, env.OPENGENI_PUBLIC_BASE_URL) ??
        "https://app.opengeni.ai");
  return parseDeploymentContract({
    ...contract,
    access: {
      mode: "externalGateway",
      allowUnauthenticatedHealth: true,
      allowUnauthenticatedMetrics: false,
    },
    product: {
      accessMode: "managed",
      billingMode: "stripe",
      entitlementsMode: "managed",
      usageLimitsMode: "managed",
      publicBaseUrl,
    },
    sandbox: { backend: "modal", preparationProfiles: ["none"], envAllowlist: [] },
  });
}
