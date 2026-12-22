import type { DeploymentContract } from "./contract";
import type { PlatformDependencyPlan } from "./plan-types";

export function platformDependencyPlans(contract: DeploymentContract): PlatformDependencyPlan[] {
  if (contract.runtime.platform !== "kubernetes") {
    return [];
  }
  const managesOfficialCoreDependencies = [
    "azure-managed",
    "aws-managed",
    "gcp-managed",
    "self-contained-kubernetes",
  ].includes(contract.profile);
  const namespace = "opengeni-platform";
  const out: PlatformDependencyPlan[] = [];
  if (managesOfficialCoreDependencies && contract.nats.mode === "external") {
    out.push({
      id: "nats",
      lifecycle: "officialChart",
      namespace,
      releaseName: "opengeni-nats",
      chartRepoName: "nats",
      chartRepoUrl: "https://nats-io.github.io/k8s/helm/charts",
      chartName: "nats/nats",
      valuesFile: "deploy/stacks/official-nats.values.yaml",
      runtimeEnv: {
        OPENGENI_NATS_URL: "nats://opengeni-nats.opengeni-platform.svc.cluster.local:4222",
      },
      requiredEnvVars: [],
      requiredSecretKeys: [],
      installCommands: [
        "helm repo add nats https://nats-io.github.io/k8s/helm/charts",
        "helm repo update nats",
        "kubectl create namespace opengeni-platform --dry-run=client -o yaml | kubectl apply -f -",
        "helm upgrade --install opengeni-nats nats/nats --version 2.14.0 --namespace opengeni-platform --values deploy/stacks/official-nats.values.yaml",
        "kubectl apply -f deploy/stacks/opengeni-platform-networkpolicies.yaml",
      ],
      verifyCommands: [
        "kubectl -n opengeni-platform rollout status statefulset/opengeni-nats --timeout=180s",
        "kubectl -n opengeni-platform get svc opengeni-nats",
        "helm test opengeni-nats --namespace opengeni-platform --timeout 180s",
      ],
      destroyCommands: [
        "helm uninstall opengeni-nats --namespace opengeni-platform --ignore-not-found",
      ],
      notes: [
        "The official NATS chart is lifecycle-managed by the stack wrapper, not by the Opengeni app chart.",
        "The service is ClusterIP-only; do not expose NATS with LoadBalancer or public ingress for the default stack.",
      ],
    });
  }
  if (managesOfficialCoreDependencies && contract.temporal.mode === "external") {
    const temporalTlsEnv =
      contract.runtime.cloud === "aws"
        ? `TEMPORAL_POSTGRES_TLS_ENABLED="\${TEMPORAL_POSTGRES_TLS_ENABLED:-true}" TEMPORAL_POSTGRES_TLS_CA_FILE="\${TEMPORAL_POSTGRES_TLS_CA_FILE:-/etc/opengeni/postgres-ca/ca.pem}" TEMPORAL_POSTGRES_TLS_CA_CONFIG_MAP_NAME="\${TEMPORAL_POSTGRES_TLS_CA_CONFIG_MAP_NAME:-opengeni-postgres-ca}"`
        : ["azure", "gcp"].includes(contract.runtime.cloud)
          ? `TEMPORAL_POSTGRES_TLS_ENABLED="\${TEMPORAL_POSTGRES_TLS_ENABLED:-true}"`
          : "";
    const temporalValuesCommand = `${temporalTlsEnv ? `${temporalTlsEnv} ` : ""}bun run deployment:temporal-values -- --out .agent/generated/${contract.profile}/official-temporal-postgres.values.yaml`;
    const temporalTlsPrepCommands =
      contract.runtime.cloud === "aws"
        ? [
            `curl -fsSL https://truststore.pki.rds.amazonaws.com/global/global-bundle.pem -o .agent/generated/${contract.profile}/rds-global-bundle.pem`,
            `kubectl -n opengeni-platform create configmap opengeni-postgres-ca --from-file=ca.pem=.agent/generated/${contract.profile}/rds-global-bundle.pem --dry-run=client -o yaml | kubectl apply -f -`,
          ]
        : [];
    out.push({
      id: "temporal",
      lifecycle: "officialChart",
      namespace,
      releaseName: "opengeni-temporal",
      chartRepoName: "temporal",
      chartRepoUrl: "https://go.temporal.io/helm-charts",
      chartName: "temporal/temporal",
      valuesFile: "deploy/stacks/official-temporal-postgres.values.example.yaml",
      runtimeEnv: {
        OPENGENI_TEMPORAL_HOST:
          "opengeni-temporal-frontend.opengeni-platform.svc.cluster.local:7233",
      },
      requiredEnvVars: ["TEMPORAL_POSTGRES_HOST", "TEMPORAL_POSTGRES_PASSWORD"],
      requiredSecretKeys: ["opengeni-temporal-postgres/password"],
      installCommands: [
        "helm repo add temporal https://go.temporal.io/helm-charts",
        "helm repo update temporal",
        "kubectl create namespace opengeni-platform --dry-run=client -o yaml | kubectl apply -f -",
        `mkdir -p .agent/generated/${contract.profile}`,
        ...temporalTlsPrepCommands,
        temporalValuesCommand,
        'kubectl -n opengeni-platform create secret generic opengeni-temporal-postgres --from-literal=password="$TEMPORAL_POSTGRES_PASSWORD" --dry-run=client -o yaml | kubectl apply -f -',
        `helm upgrade --install opengeni-temporal temporal/temporal --version 1.2.0 --namespace opengeni-platform --values .agent/generated/${contract.profile}/official-temporal-postgres.values.yaml`,
        "kubectl -n opengeni-platform delete job opengeni-temporal-register-default-namespace --ignore-not-found",
        "kubectl apply -f deploy/stacks/official-temporal-namespace-job.yaml",
        "kubectl -n opengeni-platform wait --for=condition=complete job/opengeni-temporal-register-default-namespace --timeout=180s",
        "kubectl apply -f deploy/stacks/opengeni-platform-networkpolicies.yaml",
      ],
      verifyCommands: [
        "kubectl -n opengeni-platform rollout status deployment/opengeni-temporal-frontend --timeout=300s",
        "kubectl -n opengeni-platform exec deploy/opengeni-temporal-admintools -- temporal operator namespace describe default --address opengeni-temporal-frontend:7233",
        "kubectl -n opengeni-platform get svc opengeni-temporal-frontend",
        "helm test opengeni-temporal --namespace opengeni-platform --timeout 300s",
      ],
      destroyCommands: [
        "helm uninstall opengeni-temporal --namespace opengeni-platform --ignore-not-found",
      ],
      notes: [
        "The official Temporal chart is lifecycle-managed by the stack wrapper, not by the Opengeni app chart.",
        "The example values require an existing Postgres database/schema pair for Temporal persistence; use managed cloud Postgres or a customer database, not the Opengeni chart's disposable Postgres fixture.",
      ],
    });
  }
  return out;
}

export function usesOfficialPlatformChart(
  contract: DeploymentContract,
  id: PlatformDependencyPlan["id"],
): boolean {
  return platformDependencyPlans(contract).some(
    (dependency) => dependency.id === id && dependency.lifecycle === "officialChart",
  );
}
