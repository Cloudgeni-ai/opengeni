import type { DeploymentContract, ProductOverlayId } from "./contract";
import { outboundFetchHelmValueArgs } from "./environment-names";
import type { PlatformDependencyPlan } from "./plan-types";
import { postgresOrchestratorValuesFile } from "./product-overlays";

const HELM_APPLICATION_DRAIN_ARGS = [
  "--set api.enabled=false",
  "--set worker.enabled=false",
  "--set web.enabled=false",
  "--set relay.enabled=false",
  "--set artifactMaterializer.enabled=false",
  "--set artifactOutboxDispatcher.enabled=false",
  "--set terraformMcp.enabled=false",
  "--set migrations.enabled=false",
].join(" ");

function helmApplicationDrainWaitCommand(namespace: string, release: string): string {
  const selector =
    `app.kubernetes.io/instance=${release},` +
    "app.kubernetes.io/component in (api,worker-control,worker-turns,artifact-materializer,artifact-outbox-dispatcher,relay,web,terraform-mcp)";
  return `if kubectl -n ${namespace} get pods -l '${selector}' -o name | grep -q .; then kubectl -n ${namespace} wait --for=delete pod -l '${selector}' --timeout=10m; fi`;
}

function helmApplicationDrainCommands(input: {
  contract: DeploymentContract;
  namespace: string;
  release: string;
  drainUpgradeCommand: string;
  env: Record<string, string | undefined>;
}): string[] {
  const wait = helmApplicationDrainWaitCommand(input.namespace, input.release);
  // Every first install gets a revision without the application. The schema
  // Job is post-install (it needs the chart's ServiceAccount and, with
  // in-cluster dependencies, a running Postgres), so a first `helm install
  // --wait` of the full application waits for API/workers that cannot become
  // ready before that Job runs. The second command is then an upgrade whose
  // pre-upgrade Job migrates before the application starts. Later deploys skip
  // this: the release already exists. Only a successful, empty release listing
  // proves that; `helm status` also fails on timeouts and expired credentials,
  // and draining a live release on such an error would be an outage. A failed
  // listing stops the plan instead.
  return [
    `existing_release="$(helm list --namespace ${input.namespace} --all --short --filter '^${input.release}$')" && if [ -z "$existing_release" ]; then ${input.drainUpgradeCommand} && ${wait}; fi`,
  ];
}

export function deployCommands(
  contract: DeploymentContract,
  terraformRoot: string | null,
  helmValuesFile: string | null,
  platformDependencies: PlatformDependencyPlan[],
  productOverlay: ProductOverlayId,
  env: Record<string, string | undefined>,
): string[] {
  if (contract.profile === "local-compose") {
    return ["bun run dev"];
  }
  // A Postgres-only plan layers the orchestrator values file after the
  // profile's values; every other plan renders exactly as before.
  const orchestratorValuesFile = postgresOrchestratorValuesFile(contract);
  const orchestratorValuesArg = orchestratorValuesFile ? ` --values ${orchestratorValuesFile}` : "";
  if (contract.profile === "single-node-kubernetes") {
    const namespace = contract.runtime.namespace ?? "opengeni";
    const release = contract.runtime.releaseName;
    const values = `${helmValuesFile ?? "deploy/helm/opengeni/values.single-node.example.yaml"}${orchestratorValuesArg}`;
    const outboundValueArgs = outboundFetchHelmValueArgs(env);
    const drainUpgradeCommand =
      `helm upgrade --install ${release} deploy/helm/opengeni --namespace ${namespace} --values ${values} ` +
      `${HELM_APPLICATION_DRAIN_ARGS} --wait --timeout 10m`;
    return [
      `kubectl create namespace ${namespace} --dry-run=client -o yaml | kubectl apply -f -`,
      "bun run deployment:single-node-secrets -- --out-dir .agent/generated/single-node/secrets",
      `kubectl -n ${namespace} apply -k .agent/generated/single-node/secrets`,
      ...platformDependencies.flatMap((dependency) => dependency.installCommands),
      ...helmApplicationDrainCommands({
        contract,
        namespace,
        release,
        drainUpgradeCommand,
        env,
      }),
      `helm upgrade --install ${release} deploy/helm/opengeni --namespace ${namespace} --values ${values}${outboundValueArgs} --wait --timeout 15m`,
    ];
  }
  if (contract.profile === "local-kubernetes") {
    const outboundValueArgs = outboundFetchHelmValueArgs(env);
    const namespace = contract.runtime.namespace ?? "opengeni-local";
    const release = contract.runtime.releaseName;
    const values = `${helmValuesFile ?? "deploy/helm/opengeni/values.local-kubernetes.example.yaml"}${orchestratorValuesArg}`;
    const drainUpgradeCommand =
      `helm upgrade --install ${release} deploy/helm/opengeni --namespace ${namespace} --values ${values} ` +
      `${HELM_APPLICATION_DRAIN_ARGS} --wait --timeout 10m`;
    const localImageCommands = [
      "docker build --platform linux/amd64 -f docker/opengeni.Dockerfile --target api -t opengeni-api:local-k8s .",
      "docker build --platform linux/amd64 -f docker/opengeni.Dockerfile --target worker -t opengeni-worker:local-k8s .",
      "OPENGENI_DEPLOYMENT_REVISION=${OPENGENI_DEPLOYMENT_REVISION:-local-k8s} docker build --platform linux/amd64 -f docker/opengeni.Dockerfile --target web --build-arg OPENGENI_DEPLOYMENT_REVISION -t opengeni-web:local-k8s .",
      "kind load docker-image opengeni-api:local-k8s opengeni-worker:local-k8s opengeni-web:local-k8s --name ${KIND_CLUSTER_NAME:-opengeni-local}",
    ];
    return [
      ...localImageCommands,
      `kubectl create namespace ${namespace} --dry-run=client -o yaml | kubectl apply -f -`,
      `kubectl -n ${namespace} create secret generic opengeni-runtime-local-k8s --from-literal=OPENGENI_ACCESS_KEY="$OPENGENI_ACCESS_KEY" --from-literal=OPENGENI_DATABASE_URL="postgres://opengeni_app:opengeni_app@opengeni-local-postgres:5432/opengeni" --from-literal=OPENGENI_MIGRATIONS_DATABASE_URL="postgres://opengeni:opengeni@opengeni-local-postgres:5432/opengeni" --from-literal=OPENGENI_APP_DATABASE_USER=opengeni_app --from-literal=OPENGENI_APP_DATABASE_PASSWORD=opengeni_app --dry-run=client -o yaml | kubectl apply -f -`,
      ...platformDependencies.flatMap((dependency) => dependency.installCommands),
      ...helmApplicationDrainCommands({
        contract,
        namespace,
        release,
        drainUpgradeCommand,
        env,
      }),
      `helm upgrade --install ${release} deploy/helm/opengeni --namespace ${namespace} --values ${values}${outboundValueArgs} --wait --timeout 15m`,
    ];
  }
  const commands: string[] = [
    `kubectl create namespace ${contract.runtime.namespace ?? "opengeni"} --dry-run=client -o yaml | kubectl apply -f -`,
  ];
  if (terraformRoot) {
    const overlayArg = productOverlay === "none" ? "" : ` --product-overlay ${productOverlay}`;
    const runtimeImageEnvPrefix = `set -a && . .agent/generated/${contract.profile}/image-digests.env && set +a && `;
    commands.unshift(
      `terraform -chdir=${terraformRoot} init -backend=false`,
      `terraform -chdir=${terraformRoot} plan -var-file=terraform.tfvars`,
      `terraform -chdir=${terraformRoot} apply -var-file=terraform.tfvars`,
    );
    commands.push(
      `mkdir -p .agent/generated/${contract.profile}`,
      `terraform -chdir=${terraformRoot} output -json > .agent/generated/${contract.profile}/terraform-output.json`,
      ...imageBuildPushCommands(contract, terraformRoot),
      imageDigestResolutionCommand(contract, terraformRoot),
      `${runtimeImageEnvPrefix}OPENGENI_IMAGE_TAG="\${OPENGENI_IMAGE_TAG:-$(git rev-parse --short HEAD)}" bun run deployment:runtime-artifacts -- --profile ${contract.profile}${overlayArg} --terraform-output .agent/generated/${contract.profile}/terraform-output.json --out-dir .agent/generated/${contract.profile}`,
      `kubectl -n ${contract.runtime.namespace ?? "opengeni"} create secret generic opengeni-runtime --from-env-file=.agent/generated/${contract.profile}/runtime.env --dry-run=client -o yaml | kubectl apply -f -`,
    );
  }
  for (const dependency of platformDependencies) {
    commands.push(...dependency.installCommands);
  }
  const generatedValuesArg = terraformRoot
    ? ` --values .agent/generated/${contract.profile}/helm-values.generated.yaml`
    : "";
  const valuesArg = `${helmValuesFile ? ` --values ${helmValuesFile}` : ""}${orchestratorValuesArg}${generatedValuesArg}`;
  const release = contract.runtime.releaseName;
  const namespace = contract.runtime.namespace ?? "opengeni";
  const drainUpgradeCommand =
    `helm upgrade --install ${release} deploy/helm/opengeni --namespace ${namespace}${valuesArg} ` +
    `${HELM_APPLICATION_DRAIN_ARGS} --wait --timeout 15m`;
  commands.push(
    ...helmApplicationDrainCommands({
      contract,
      namespace,
      release,
      drainUpgradeCommand,
      env,
    }),
    `helm upgrade --install ${release} deploy/helm/opengeni --namespace ${namespace}${valuesArg} --wait --timeout 15m`,
  );
  return commands;
}

export function verifyCommands(
  contract: DeploymentContract,
  platformDependencies: PlatformDependencyPlan[],
  productOverlay: ProductOverlayId,
): string[] {
  const baseUrl = contract.ingress.enabled
    ? (contract.product.publicBaseUrl ?? "https://opengeni.example.com")
    : "http://127.0.0.1:18080";
  const conformance = `bun run deployment:conformance -- --base-url ${baseUrl}`;
  const overlayArg = productOverlay === "none" ? "" : ` --product-overlay ${productOverlay}`;
  return [
    ...platformDependencies.flatMap((dependency) => dependency.verifyCommands),
    `bun run deployment:preflight -- --profile ${contract.profile}${overlayArg} --check-env`,
    contract.access.mode === "sharedKey"
      ? `OPENGENI_CONFORMANCE_DEPLOYMENT_ACCESS_KEY="$OPENGENI_ACCESS_KEY" ${conformance}`
      : contract.product.accessMode === "managed"
        ? `OPENGENI_CONFORMANCE_PRODUCT_TOKEN="$OPENGENI_TEST_WORKSPACE_API_KEY" ${conformance}`
        : conformance,
  ];
}

function imageBuildPushCommands(contract: DeploymentContract, terraformRoot: string): string[] {
  if (contract.runtime.cloud === "azure") {
    return [
      `ACR_LOGIN_SERVER="$(terraform -chdir=${terraformRoot} output -raw acr_login_server)" && ACR_ACCESS_TOKEN="$(az acr login --name "\${ACR_LOGIN_SERVER%%.*}" --expose-token --query accessToken -o tsv)" && printf '%s' "$ACR_ACCESS_TOKEN" | docker login "$ACR_LOGIN_SERVER" --username 00000000-0000-0000-0000-000000000000 --password-stdin`,
      `ACR_LOGIN_SERVER="$(terraform -chdir=${terraformRoot} output -raw acr_login_server)" OPENGENI_IMAGE_TAG="\${OPENGENI_IMAGE_TAG:-$(git rev-parse --short HEAD)}" docker build --platform \${OPENGENI_IMAGE_PLATFORM:-linux/amd64} -f docker/opengeni.Dockerfile --target api -t "$ACR_LOGIN_SERVER/opengeni-api:$OPENGENI_IMAGE_TAG" . && docker push "$ACR_LOGIN_SERVER/opengeni-api:$OPENGENI_IMAGE_TAG"`,
      `ACR_LOGIN_SERVER="$(terraform -chdir=${terraformRoot} output -raw acr_login_server)" OPENGENI_IMAGE_TAG="\${OPENGENI_IMAGE_TAG:-$(git rev-parse --short HEAD)}" docker build --platform \${OPENGENI_IMAGE_PLATFORM:-linux/amd64} -f docker/opengeni.Dockerfile --target worker -t "$ACR_LOGIN_SERVER/opengeni-worker:$OPENGENI_IMAGE_TAG" . && docker push "$ACR_LOGIN_SERVER/opengeni-worker:$OPENGENI_IMAGE_TAG"`,
      `ACR_LOGIN_SERVER="$(terraform -chdir=${terraformRoot} output -raw acr_login_server)" OPENGENI_IMAGE_TAG="\${OPENGENI_IMAGE_TAG:-$(git rev-parse --short HEAD)}" OPENGENI_DEPLOYMENT_REVISION="\${OPENGENI_DEPLOYMENT_REVISION:-$OPENGENI_IMAGE_TAG}" docker build --platform \${OPENGENI_IMAGE_PLATFORM:-linux/amd64} -f docker/opengeni.Dockerfile --target web --build-arg OPENGENI_DEPLOYMENT_REVISION -t "$ACR_LOGIN_SERVER/opengeni-web:$OPENGENI_IMAGE_TAG" . && docker push "$ACR_LOGIN_SERVER/opengeni-web:$OPENGENI_IMAGE_TAG"`,
    ];
  }
  if (contract.runtime.cloud === "aws") {
    return [
      `AWS_REGION="$(terraform -chdir=${terraformRoot} output -raw region)" && AWS_ACCOUNT_ID="$(terraform -chdir=${terraformRoot} output -raw account_id)" && aws ecr get-login-password --region "$AWS_REGION" | docker login --username AWS --password-stdin "$AWS_ACCOUNT_ID.dkr.ecr.$AWS_REGION.amazonaws.com"`,
      `API_IMAGE="$(terraform -chdir=${terraformRoot} output -json ecr_repository_urls | jq -r .api)" OPENGENI_IMAGE_TAG="\${OPENGENI_IMAGE_TAG:-$(git rev-parse --short HEAD)}" docker build --platform \${OPENGENI_IMAGE_PLATFORM:-linux/amd64} -f docker/opengeni.Dockerfile --target api -t "$API_IMAGE:$OPENGENI_IMAGE_TAG" . && docker push "$API_IMAGE:$OPENGENI_IMAGE_TAG"`,
      `WORKER_IMAGE="$(terraform -chdir=${terraformRoot} output -json ecr_repository_urls | jq -r .worker)" OPENGENI_IMAGE_TAG="\${OPENGENI_IMAGE_TAG:-$(git rev-parse --short HEAD)}" docker build --platform \${OPENGENI_IMAGE_PLATFORM:-linux/amd64} -f docker/opengeni.Dockerfile --target worker -t "$WORKER_IMAGE:$OPENGENI_IMAGE_TAG" . && docker push "$WORKER_IMAGE:$OPENGENI_IMAGE_TAG"`,
      `WEB_IMAGE="$(terraform -chdir=${terraformRoot} output -json ecr_repository_urls | jq -r .web)" OPENGENI_IMAGE_TAG="\${OPENGENI_IMAGE_TAG:-$(git rev-parse --short HEAD)}" OPENGENI_DEPLOYMENT_REVISION="\${OPENGENI_DEPLOYMENT_REVISION:-$OPENGENI_IMAGE_TAG}" docker build --platform \${OPENGENI_IMAGE_PLATFORM:-linux/amd64} -f docker/opengeni.Dockerfile --target web --build-arg OPENGENI_DEPLOYMENT_REVISION -t "$WEB_IMAGE:$OPENGENI_IMAGE_TAG" . && docker push "$WEB_IMAGE:$OPENGENI_IMAGE_TAG"`,
    ];
  }
  if (contract.runtime.cloud === "gcp") {
    return [
      `GCP_IMAGE_REGISTRY="$(terraform -chdir=${terraformRoot} output -json helm_set_values | jq -r '."global.imageRegistry"')" && gcloud auth configure-docker "\${GCP_IMAGE_REGISTRY%%/*}" --quiet`,
      `GCP_IMAGE_REGISTRY="$(terraform -chdir=${terraformRoot} output -json helm_set_values | jq -r '."global.imageRegistry"')" OPENGENI_IMAGE_TAG="\${OPENGENI_IMAGE_TAG:-$(git rev-parse --short HEAD)}" docker build --platform \${OPENGENI_IMAGE_PLATFORM:-linux/amd64} -f docker/opengeni.Dockerfile --target api -t "$GCP_IMAGE_REGISTRY/opengeni-api:$OPENGENI_IMAGE_TAG" . && docker push "$GCP_IMAGE_REGISTRY/opengeni-api:$OPENGENI_IMAGE_TAG"`,
      `GCP_IMAGE_REGISTRY="$(terraform -chdir=${terraformRoot} output -json helm_set_values | jq -r '."global.imageRegistry"')" OPENGENI_IMAGE_TAG="\${OPENGENI_IMAGE_TAG:-$(git rev-parse --short HEAD)}" docker build --platform \${OPENGENI_IMAGE_PLATFORM:-linux/amd64} -f docker/opengeni.Dockerfile --target worker -t "$GCP_IMAGE_REGISTRY/opengeni-worker:$OPENGENI_IMAGE_TAG" . && docker push "$GCP_IMAGE_REGISTRY/opengeni-worker:$OPENGENI_IMAGE_TAG"`,
      `GCP_IMAGE_REGISTRY="$(terraform -chdir=${terraformRoot} output -json helm_set_values | jq -r '."global.imageRegistry"')" OPENGENI_IMAGE_TAG="\${OPENGENI_IMAGE_TAG:-$(git rev-parse --short HEAD)}" OPENGENI_DEPLOYMENT_REVISION="\${OPENGENI_DEPLOYMENT_REVISION:-$OPENGENI_IMAGE_TAG}" docker build --platform \${OPENGENI_IMAGE_PLATFORM:-linux/amd64} -f docker/opengeni.Dockerfile --target web --build-arg OPENGENI_DEPLOYMENT_REVISION -t "$GCP_IMAGE_REGISTRY/opengeni-web:$OPENGENI_IMAGE_TAG" . && docker push "$GCP_IMAGE_REGISTRY/opengeni-web:$OPENGENI_IMAGE_TAG"`,
    ];
  }
  return [];
}

function imageDigestResolutionCommand(contract: DeploymentContract, terraformRoot: string): string {
  const output = `.agent/generated/${contract.profile}/image-digests.env`;
  const writeEnv =
    `umask 077 && { printf 'OPENGENI_API_IMAGE_DIGEST=%s\\n' "$OPENGENI_API_IMAGE_DIGEST"; ` +
    `printf 'OPENGENI_WORKER_IMAGE_DIGEST=%s\\n' "$OPENGENI_WORKER_IMAGE_DIGEST"; ` +
    `printf 'OPENGENI_WEB_IMAGE_DIGEST=%s\\n' "$OPENGENI_WEB_IMAGE_DIGEST"; ` +
    `printf 'OPENGENI_MIGRATIONS_IMAGE_DIGEST=%s\\n' "$OPENGENI_API_IMAGE_DIGEST"; } > ${output}`;
  if (contract.runtime.cloud === "azure") {
    return (
      `ACR_LOGIN_SERVER="$(terraform -chdir=${terraformRoot} output -raw acr_login_server)" && ` +
      `ACR_NAME="\${ACR_LOGIN_SERVER%%.*}" && OPENGENI_IMAGE_TAG="\${OPENGENI_IMAGE_TAG:-$(git rev-parse --short HEAD)}" && ` +
      `OPENGENI_API_IMAGE_DIGEST="$(az acr repository show --name "$ACR_NAME" --image "opengeni-api:$OPENGENI_IMAGE_TAG" --query digest -o tsv)" && ` +
      `OPENGENI_WORKER_IMAGE_DIGEST="$(az acr repository show --name "$ACR_NAME" --image "opengeni-worker:$OPENGENI_IMAGE_TAG" --query digest -o tsv)" && ` +
      `OPENGENI_WEB_IMAGE_DIGEST="$(az acr repository show --name "$ACR_NAME" --image "opengeni-web:$OPENGENI_IMAGE_TAG" --query digest -o tsv)" && ${writeEnv}`
    );
  }
  if (contract.runtime.cloud === "aws") {
    return (
      `AWS_REGION="$(terraform -chdir=${terraformRoot} output -raw region)" && ` +
      `API_IMAGE="$(terraform -chdir=${terraformRoot} output -json ecr_repository_urls | jq -r .api)" && ` +
      `WORKER_IMAGE="$(terraform -chdir=${terraformRoot} output -json ecr_repository_urls | jq -r .worker)" && ` +
      `WEB_IMAGE="$(terraform -chdir=${terraformRoot} output -json ecr_repository_urls | jq -r .web)" && ` +
      `OPENGENI_IMAGE_TAG="\${OPENGENI_IMAGE_TAG:-$(git rev-parse --short HEAD)}" && ` +
      `OPENGENI_API_IMAGE_DIGEST="$(aws ecr describe-images --region "$AWS_REGION" --repository-name "\${API_IMAGE#*/}" --image-ids imageTag="$OPENGENI_IMAGE_TAG" --query 'imageDetails[0].imageDigest' --output text)" && ` +
      `OPENGENI_WORKER_IMAGE_DIGEST="$(aws ecr describe-images --region "$AWS_REGION" --repository-name "\${WORKER_IMAGE#*/}" --image-ids imageTag="$OPENGENI_IMAGE_TAG" --query 'imageDetails[0].imageDigest' --output text)" && ` +
      `OPENGENI_WEB_IMAGE_DIGEST="$(aws ecr describe-images --region "$AWS_REGION" --repository-name "\${WEB_IMAGE#*/}" --image-ids imageTag="$OPENGENI_IMAGE_TAG" --query 'imageDetails[0].imageDigest' --output text)" && ${writeEnv}`
    );
  }
  if (contract.runtime.cloud === "gcp") {
    return (
      `GCP_IMAGE_REGISTRY="$(terraform -chdir=${terraformRoot} output -json helm_set_values | jq -r '."global.imageRegistry"')" && ` +
      `OPENGENI_IMAGE_TAG="\${OPENGENI_IMAGE_TAG:-$(git rev-parse --short HEAD)}" && ` +
      `OPENGENI_API_IMAGE_DIGEST="$(gcloud artifacts docker images describe "$GCP_IMAGE_REGISTRY/opengeni-api:$OPENGENI_IMAGE_TAG" --format='value(image_summary.digest)')" && ` +
      `OPENGENI_WORKER_IMAGE_DIGEST="$(gcloud artifacts docker images describe "$GCP_IMAGE_REGISTRY/opengeni-worker:$OPENGENI_IMAGE_TAG" --format='value(image_summary.digest)')" && ` +
      `OPENGENI_WEB_IMAGE_DIGEST="$(gcloud artifacts docker images describe "$GCP_IMAGE_REGISTRY/opengeni-web:$OPENGENI_IMAGE_TAG" --format='value(image_summary.digest)')" && ${writeEnv}`
    );
  }
  throw new Error(`immutable image digest resolution is unsupported for ${contract.runtime.cloud}`);
}

export function destroyCommands(
  contract: DeploymentContract,
  terraformRoot: string | null,
  platformDependencies: PlatformDependencyPlan[],
): string[] {
  if (contract.profile === "local-compose") {
    return ["docker compose down --remove-orphans"];
  }
  const commands = [
    `helm uninstall ${contract.runtime.releaseName} --namespace ${contract.runtime.namespace ?? "opengeni"} --ignore-not-found`,
    `kubectl delete namespace ${contract.runtime.namespace ?? "opengeni"} --ignore-not-found`,
  ];
  for (const dependency of [...platformDependencies].reverse()) {
    commands.push(...dependency.destroyCommands);
  }
  if (platformDependencies.some((dependency) => dependency.namespace === "opengeni-platform")) {
    commands.push("kubectl delete namespace opengeni-platform --ignore-not-found");
  }
  if (terraformRoot) {
    commands.push(`terraform -chdir=${terraformRoot} destroy -var-file=terraform.tfvars`);
  }
  return commands;
}
