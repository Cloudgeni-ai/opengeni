import { spawnSync } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { isRecord } from "@opengeni/contracts/values";

export interface OpenSandboxClusterVerificationArgs {
  expectZero: boolean;
  expectMetadataEgressDenied: boolean;
  output: string | null;
  namespace: string;
  systemNamespace: string;
}

const FORBIDDEN_SANDBOX_ENV = new Set([
  "OPENGENI_DATABASE_URL",
  "OPENGENI_MIGRATIONS_DATABASE_URL",
  "AZURE_CLIENT_SECRET",
  "AWS_ACCESS_KEY_ID",
  "AWS_SECRET_ACCESS_KEY",
  "GOOGLE_APPLICATION_CREDENTIALS",
  "GOOGLE_APPLICATION_CREDENTIALS_JSON",
]);

export function parseOpenSandboxClusterVerificationArgs(
  argv: string[],
): OpenSandboxClusterVerificationArgs {
  const args: OpenSandboxClusterVerificationArgs = {
    expectZero: false,
    expectMetadataEgressDenied: false,
    output: null,
    namespace: "opensandbox",
    systemNamespace: "opensandbox-system",
  };
  for (let index = 0; index < argv.length; index += 1) {
    const value = argv[index];
    if (value === "--expect-zero") args.expectZero = true;
    else if (value === "--expect-metadata-egress-denied") args.expectMetadataEgressDenied = true;
    else if (value === "--output") args.output = requiredNext(argv, ++index, value);
    else if (value === "--namespace") args.namespace = requiredNext(argv, ++index, value);
    else if (value === "--system-namespace")
      args.systemNamespace = requiredNext(argv, ++index, value);
    else throw new Error(`Unknown argument: ${value}`);
  }
  return args;
}

export function forbiddenEnvironmentNames(pods: unknown): string[] {
  if (!isRecord(pods) || !Array.isArray(pods.items)) return [];
  const found = new Set<string>();
  for (const pod of pods.items) {
    if (!isRecord(pod) || !isRecord(pod.spec) || !Array.isArray(pod.spec.containers)) continue;
    for (const container of pod.spec.containers) {
      if (!isRecord(container) || !Array.isArray(container.env)) continue;
      for (const entry of container.env) {
        if (
          isRecord(entry) &&
          typeof entry.name === "string" &&
          FORBIDDEN_SANDBOX_ENV.has(entry.name)
        ) {
          found.add(entry.name);
        }
      }
    }
  }
  return [...found].sort();
}

/** The IPv4 addresses deploy/stacks/opensandbox-sandbox-egress-networkpolicy.yaml
 * denies: cloud instance metadata and the Azure WireServer. */
export const SANDBOX_DENIED_METADATA_ADDRESSES = [
  "169.254.169.254",
  "169.254.169.252",
  "168.63.129.16",
  "100.100.100.200",
] as const;

function ipv4ToNumber(address: string): number | null {
  const parts = address.split(".");
  if (parts.length !== 4) return null;
  let value = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const octet = Number(part);
    if (octet > 255) return null;
    value = value * 256 + octet;
  }
  return value;
}

function ipv4CidrContains(cidr: string, address: string): boolean {
  const [network, bits] = cidr.split("/");
  const prefix = Number(bits);
  const base = ipv4ToNumber(network ?? "");
  const target = ipv4ToNumber(address);
  if (base === null || target === null) return false;
  if (!Number.isInteger(prefix) || prefix < 0 || prefix > 32) return false;
  const size = 2 ** (32 - prefix);
  return Math.floor(base / size) === Math.floor(target / size);
}

/** Why the NetworkPolicy objects in the sandbox namespace, taken together, do
 * not deny sandbox Pods the metadata addresses; empty when they do. Allows
 * add up across policies, so one permissive rule anywhere reopens them.
 *
 * This reads objects only. It cannot tell whether the cluster enforces
 * NetworkPolicy at all, and it does not judge an IPv6 block, which on an
 * IPv4-only Cilium cluster also allows external IPv4. The live probe in
 * docs/deployment.md is the proof. */
export function metadataEgressPolicyGaps(networkPolicies: unknown): string[] {
  const items = isRecord(networkPolicies) ? arrayAt(networkPolicies, ["items"]) : [];
  const egressPolicies = items.filter((policy) =>
    arrayAt(policy, ["spec", "policyTypes"]).includes("Egress"),
  );
  const gaps: string[] = [];
  const isolatesEveryPod = egressPolicies.some((policy) => {
    const selector = isRecord(policy) && isRecord(policy.spec) ? policy.spec.podSelector : null;
    return isRecord(selector) && Object.keys(selector).length === 0;
  });
  if (!isolatesEveryPod) {
    gaps.push("no egress NetworkPolicy selects every Pod in the namespace");
  }
  for (const policy of egressPolicies) {
    const name = stringAt(policy, ["metadata", "name"]) ?? "(unnamed)";
    for (const rule of arrayAt(policy, ["spec", "egress"])) {
      const peers = arrayAt(rule, ["to"]);
      if (peers.length === 0) {
        gaps.push(`${name} has an egress rule with no destination, which allows every address`);
        continue;
      }
      for (const peer of peers) {
        const cidr = stringAt(peer, ["ipBlock", "cidr"]);
        if (cidr === null) continue;
        const except = arrayAt(peer, ["ipBlock", "except"]).filter(
          (entry): entry is string => typeof entry === "string",
        );
        for (const address of SANDBOX_DENIED_METADATA_ADDRESSES) {
          if (
            ipv4CidrContains(cidr, address) &&
            !except.some((entry) => ipv4CidrContains(entry, address))
          ) {
            gaps.push(`${name} allows ${address} through ipBlock ${cidr}`);
          }
        }
      }
    }
  }
  return gaps;
}

async function main(): Promise<void> {
  const args = parseOpenSandboxClusterVerificationArgs(process.argv.slice(2));
  const service = kubectlJson([
    "-n",
    args.systemNamespace,
    "get",
    "svc",
    "opensandbox-server",
    "-o",
    "json",
  ]);
  const deployment = kubectlJson([
    "-n",
    args.systemNamespace,
    "get",
    "deployment",
    "opensandbox-server",
    "-o",
    "json",
  ]);
  const batchSandboxes = kubectlJson([
    "-n",
    args.namespace,
    "get",
    "batchsandboxes.sandbox.opensandbox.io",
    "-o",
    "json",
  ]);
  const pools = kubectlJson([
    "-n",
    args.namespace,
    "get",
    "pools.sandbox.opensandbox.io",
    "-o",
    "json",
  ]);
  const pods = kubectlJson(["-n", args.namespace, "get", "pods", "-o", "json"]);
  const networkPolicies = kubectlJson([
    "-n",
    args.namespace,
    "get",
    "networkpolicies.networking.k8s.io",
    "-o",
    "json",
  ]);
  const ingress = kubectlJson([
    "-n",
    args.systemNamespace,
    "get",
    "svc",
    "opensandbox-ingress-gateway",
    "-o",
    "json",
  ]);
  const serviceType = stringAt(service, ["spec", "type"]);
  const ingressType = stringAt(ingress, ["spec", "type"]);
  const serverContainers = arrayAt(deployment, ["spec", "template", "spec", "containers"]);
  const serverApiKeySecretBacked = serverContainers.some((container) =>
    arrayAt(container, ["env"]).some(
      (entry) =>
        stringAt(entry, ["name"]) === "OPENSANDBOX_SERVER_API_KEY" &&
        stringAt(entry, ["valueFrom", "secretKeyRef", "name"]) === "opensandbox-api-key" &&
        stringAt(entry, ["valueFrom", "secretKeyRef", "key"]) === "api-key",
    ),
  );
  const counts = {
    batchSandboxes: arrayAt(batchSandboxes, ["items"]).length,
    pools: arrayAt(pools, ["items"]).length,
    pods: arrayAt(pods, ["items"]).length,
  };
  const forbiddenEnv = forbiddenEnvironmentNames(pods);
  const metadataEgressGaps = metadataEgressPolicyGaps(networkPolicies);
  const checks = {
    clusterIpOnly: serviceType === "ClusterIP",
    ingressGatewayClusterIp: ingressType === "ClusterIP",
    lifecycleApiKeySecretBacked: serverApiKeySecretBacked,
    sandboxCredentialsAbsent: forbiddenEnv.length === 0,
    // What the policy objects say, not whether the cluster enforces them.
    metadataEgressDeniedByPolicyObjects: metadataEgressGaps.length === 0,
    zeroOwnedResources: counts.batchSandboxes === 0 && counts.pools === 0 && counts.pods === 0,
  };
  const passed =
    checks.clusterIpOnly &&
    checks.ingressGatewayClusterIp &&
    checks.lifecycleApiKeySecretBacked &&
    checks.sandboxCredentialsAbsent &&
    (!args.expectZero || checks.zeroOwnedResources) &&
    (!args.expectMetadataEgressDenied || checks.metadataEgressDeniedByPolicyObjects);
  const artifact = {
    schemaVersion: 1,
    checkedAt: new Date().toISOString(),
    context: kubectlText(["config", "current-context"]).trim(),
    namespaces: { system: args.systemNamespace, sandbox: args.namespace },
    serviceType,
    ingressType,
    counts,
    forbiddenEnvironmentNames: forbiddenEnv,
    metadataEgressPolicyGaps: metadataEgressGaps,
    checks,
    passed,
  };
  const text = `${JSON.stringify(artifact, null, 2)}\n`;
  if (args.output) await writeFile(args.output, text, { mode: 0o600 });
  console.log(text.trimEnd());
  if (!passed) process.exitCode = 2;
}

function kubectlJson(args: string[]): unknown {
  return JSON.parse(kubectlText(args));
}

function kubectlText(args: string[]): string {
  const result = spawnSync("kubectl", args, {
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  if (result.status !== 0) {
    const detail = (
      result.stderr ||
      result.stdout ||
      result.error?.message ||
      "unknown error"
    ).trim();
    throw new Error(`kubectl ${args.join(" ")} failed: ${detail}`);
  }
  return result.stdout;
}

function arrayAt(value: unknown, path: string[]): unknown[] {
  let current: unknown = value;
  for (const key of path) current = isRecord(current) ? current[key] : undefined;
  return Array.isArray(current) ? current : [];
}

function stringAt(value: unknown, path: string[]): string | null {
  let current: unknown = value;
  for (const key of path) current = isRecord(current) ? current[key] : undefined;
  return typeof current === "string" ? current : null;
}

function requiredNext(argv: string[], index: number, flag: string): string {
  const value = argv[index];
  if (!value) throw new Error(`${flag} requires a value`);
  return value;
}

if (import.meta.main) await main();
