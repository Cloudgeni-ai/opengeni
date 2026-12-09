import { spawnSync } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { isRecord } from "@opengeni/contracts/values";

export interface OpenSandboxClusterVerificationArgs {
  expectZero: boolean;
  expectMetadataEgressDenied: boolean;
  expectSandboxIngressIsolated: boolean;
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
    expectSandboxIngressIsolated: false,
    output: null,
    namespace: "opensandbox",
    systemNamespace: "opensandbox-system",
  };
  for (let index = 0; index < argv.length; index += 1) {
    const value = argv[index];
    if (value === "--expect-zero") args.expectZero = true;
    else if (value === "--expect-metadata-egress-denied") args.expectMetadataEgressDenied = true;
    else if (value === "--expect-sandbox-ingress-isolated")
      args.expectSandboxIngressIsolated = true;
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

/** The directions a NetworkPolicy governs. The API server fills
 * `policyTypes` in when it is left out: every policy governs ingress, and one
 * with egress rules governs egress too. A manifest read from disk may still
 * leave it out. */
export function networkPolicyTypes(policy: unknown): string[] {
  const declared = arrayAt(policy, ["spec", "policyTypes"]).filter(
    (entry): entry is string => typeof entry === "string",
  );
  if (declared.length > 0) return declared;
  return arrayAt(policy, ["spec", "egress"]).length > 0 ? ["Ingress", "Egress"] : ["Ingress"];
}

/** Whether a label selector matches every object. `{}`, `{matchLabels: {}}`
 * and an empty `matchExpressions` list all do; a missing selector is the
 * empty one, which is what the API server stores for an omitted
 * `podSelector`. */
export function selectorSelectsEverything(selector: unknown): boolean {
  if (selector === undefined || selector === null) return true;
  if (!isRecord(selector)) return false;
  const matchLabels = selector.matchLabels;
  const matchExpressions = selector.matchExpressions;
  const noLabels =
    matchLabels === undefined ||
    matchLabels === null ||
    (isRecord(matchLabels) && Object.keys(matchLabels).length === 0);
  const noExpressions =
    matchExpressions === undefined ||
    matchExpressions === null ||
    (Array.isArray(matchExpressions) && matchExpressions.length === 0);
  return noLabels && noExpressions;
}

/** Whether a label selector matches an object with these labels, or null
 * when the selector cannot be read (an unknown operator, say), which callers
 * treat as a match. */
export function selectorMatchesLabels(
  selector: unknown,
  labels: Record<string, string>,
): boolean | null {
  if (selectorSelectsEverything(selector)) return true;
  if (!isRecord(selector)) return null;
  const matchLabels = selector.matchLabels ?? {};
  if (!isRecord(matchLabels)) return null;
  for (const [key, value] of Object.entries(matchLabels)) {
    if (labels[key] !== value) return false;
  }
  const expressions = selector.matchExpressions ?? [];
  if (!Array.isArray(expressions)) return null;
  for (const expression of expressions) {
    const key = stringAt(expression, ["key"]);
    const operator = stringAt(expression, ["operator"]);
    if (key === null || operator === null) return null;
    const values = arrayAt(expression, ["values"]);
    const has = Object.hasOwn(labels, key);
    if (operator === "In") {
      if (!has || !values.includes(labels[key])) return false;
    } else if (operator === "NotIn") {
      if (has && values.includes(labels[key])) return false;
    } else if (operator === "Exists") {
      if (!has) return false;
    } else if (operator === "DoesNotExist") {
      if (has) return false;
    } else {
      return null;
    }
  }
  return true;
}

function policiesSelectingEveryPod(policies: unknown[]): boolean {
  return policies.some((policy) =>
    selectorSelectsEverything(
      isRecord(policy) && isRecord(policy.spec) ? policy.spec.podSelector : undefined,
    ),
  );
}

/** Why the NetworkPolicy objects in the sandbox namespace, taken together, do
 * not deny sandbox Pods the metadata addresses; empty when they do. Allows
 * add up across policies, so one permissive rule anywhere reopens them.
 *
 * This reads objects only. It cannot tell whether the cluster enforces
 * NetworkPolicy at all. It reports every IPv6 block as a gap it cannot judge,
 * because on an IPv4-only Cilium cluster `::/0` also allows external IPv4,
 * including the metadata address. The live probe in docs/deployment.md is the
 * proof. */
export function metadataEgressPolicyGaps(networkPolicies: unknown): string[] {
  const items = isRecord(networkPolicies) ? arrayAt(networkPolicies, ["items"]) : [];
  const egressPolicies = items.filter((policy) => networkPolicyTypes(policy).includes("Egress"));
  const gaps: string[] = [];
  if (!policiesSelectingEveryPod(egressPolicies)) {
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
        if (cidr.includes(":")) {
          gaps.push(`${name} has an IPv6 ipBlock ${cidr}, which this check cannot judge`);
          continue;
        }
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

/** Why the NetworkPolicy objects in the sandbox namespace, taken together, do
 * not keep sandbox Pods from connecting to each other; empty when they do.
 * `sandboxNamespaceLabels` are the sandbox namespace's own labels, against
 * which a peer's namespace selector is evaluated.
 *
 * Deliberately strict, because it cannot see which labels future sandbox Pods
 * carry or which addresses they get: any peer that admits Pods of the sandbox
 * namespace counts, whatever its Pod selector or ports, and so does any
 * ipBlock peer. Like the egress check it reads objects only and cannot tell
 * whether the cluster enforces them. */
export function sandboxIngressPolicyGaps(
  networkPolicies: unknown,
  sandboxNamespaceLabels: Record<string, string>,
): string[] {
  const items = isRecord(networkPolicies) ? arrayAt(networkPolicies, ["items"]) : [];
  const ingressPolicies = items.filter((policy) => networkPolicyTypes(policy).includes("Ingress"));
  const gaps: string[] = [];
  if (!policiesSelectingEveryPod(ingressPolicies)) {
    gaps.push("no ingress NetworkPolicy selects every Pod in the namespace");
  }
  for (const policy of ingressPolicies) {
    const name = stringAt(policy, ["metadata", "name"]) ?? "(unnamed)";
    for (const rule of arrayAt(policy, ["spec", "ingress"])) {
      const peers = arrayAt(rule, ["from"]);
      if (peers.length === 0) {
        gaps.push(`${name} has an ingress rule with no source, which allows every Pod and address`);
        continue;
      }
      for (const peer of peers) {
        if (!isRecord(peer)) continue;
        const cidr = stringAt(peer, ["ipBlock", "cidr"]);
        if (cidr !== null) {
          gaps.push(`${name} allows ipBlock ${cidr}, which may include sandbox Pod addresses`);
          continue;
        }
        if (peer.namespaceSelector === undefined) {
          // A Pod selector alone means Pods of the policy's own namespace.
          gaps.push(`${name} allows Pods in the sandbox namespace`);
          continue;
        }
        if (selectorMatchesLabels(peer.namespaceSelector, sandboxNamespaceLabels) !== false) {
          gaps.push(`${name} allows Pods in namespaces that include the sandbox namespace`);
        }
      }
    }
  }
  return gaps;
}

/** A namespace's labels, with the name label the API server sets on every
 * namespace filled in if the object lacks it. */
export function namespaceLabels(namespace: unknown, name: string): Record<string, string> {
  const labels: Record<string, string> = {};
  const raw = isRecord(namespace) && isRecord(namespace.metadata) ? namespace.metadata.labels : {};
  if (isRecord(raw)) {
    for (const [key, value] of Object.entries(raw)) {
      if (typeof value === "string") labels[key] = value;
    }
  }
  labels["kubernetes.io/metadata.name"] ??= name;
  return labels;
}

/** Reads a kubectl JSON object; given `kubectl` arguments after the binary. */
export type KubectlJsonReader = (args: string[]) => unknown;

/** Runs every check against the cluster `readJson` reads. The NetworkPolicies
 * and the cluster-scoped sandbox Namespace are read only when a flag asks for
 * the checks that need them, so a credential limited to the two OpenSandbox
 * namespaces still passes the others. */
export function verifyOpenSandboxCluster(
  args: OpenSandboxClusterVerificationArgs,
  readJson: KubectlJsonReader,
) {
  const service = readJson([
    "-n",
    args.systemNamespace,
    "get",
    "svc",
    "opensandbox-server",
    "-o",
    "json",
  ]);
  const deployment = readJson([
    "-n",
    args.systemNamespace,
    "get",
    "deployment",
    "opensandbox-server",
    "-o",
    "json",
  ]);
  const batchSandboxes = readJson([
    "-n",
    args.namespace,
    "get",
    "batchsandboxes.sandbox.opensandbox.io",
    "-o",
    "json",
  ]);
  const pools = readJson([
    "-n",
    args.namespace,
    "get",
    "pools.sandbox.opensandbox.io",
    "-o",
    "json",
  ]);
  const pods = readJson(["-n", args.namespace, "get", "pods", "-o", "json"]);
  const networkPolicies =
    args.expectMetadataEgressDenied || args.expectSandboxIngressIsolated
      ? readJson(["-n", args.namespace, "get", "networkpolicies.networking.k8s.io", "-o", "json"])
      : null;
  const sandboxNamespace = args.expectSandboxIngressIsolated
    ? readJson(["get", "namespace", args.namespace, "-o", "json"])
    : null;
  const ingress = readJson([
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
  // null: not checked, because no flag asked for it.
  const metadataEgressGaps = args.expectMetadataEgressDenied
    ? metadataEgressPolicyGaps(networkPolicies)
    : null;
  const sandboxIngressGaps = args.expectSandboxIngressIsolated
    ? sandboxIngressPolicyGaps(networkPolicies, namespaceLabels(sandboxNamespace, args.namespace))
    : null;
  const checks = {
    clusterIpOnly: serviceType === "ClusterIP",
    ingressGatewayClusterIp: ingressType === "ClusterIP",
    lifecycleApiKeySecretBacked: serverApiKeySecretBacked,
    sandboxCredentialsAbsent: forbiddenEnv.length === 0,
    // What the policy objects say, not whether the cluster enforces them.
    metadataEgressDeniedByPolicyObjects:
      metadataEgressGaps === null ? null : metadataEgressGaps.length === 0,
    sandboxIngressIsolatedByPolicyObjects:
      sandboxIngressGaps === null ? null : sandboxIngressGaps.length === 0,
    zeroOwnedResources: counts.batchSandboxes === 0 && counts.pools === 0 && counts.pods === 0,
  };
  const passed =
    checks.clusterIpOnly &&
    checks.ingressGatewayClusterIp &&
    checks.lifecycleApiKeySecretBacked &&
    checks.sandboxCredentialsAbsent &&
    (!args.expectZero || checks.zeroOwnedResources) &&
    (!args.expectMetadataEgressDenied || checks.metadataEgressDeniedByPolicyObjects === true) &&
    (!args.expectSandboxIngressIsolated || checks.sandboxIngressIsolatedByPolicyObjects === true);
  return {
    namespaces: { system: args.systemNamespace, sandbox: args.namespace },
    serviceType,
    ingressType,
    counts,
    forbiddenEnvironmentNames: forbiddenEnv,
    metadataEgressPolicyGaps: metadataEgressGaps,
    sandboxIngressPolicyGaps: sandboxIngressGaps,
    checks,
    passed,
  };
}

async function main(): Promise<void> {
  const args = parseOpenSandboxClusterVerificationArgs(process.argv.slice(2));
  const result = verifyOpenSandboxCluster(args, kubectlJson);
  const artifact = {
    schemaVersion: 1,
    checkedAt: new Date().toISOString(),
    context: kubectlText(["config", "current-context"]).trim(),
    ...result,
  };
  const text = `${JSON.stringify(artifact, null, 2)}\n`;
  if (args.output) await writeFile(args.output, text, { mode: 0o600 });
  console.log(text.trimEnd());
  if (!result.passed) process.exitCode = 2;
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
