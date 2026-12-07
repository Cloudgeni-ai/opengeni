import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { parseAllDocuments, parse } from "yaml";
import {
  OPENSANDBOX_SANDBOX_EGRESS_POLICY_NAME,
  deploymentProfiles,
  parseDeploymentContract,
  stackPlanFor,
} from "../src/index";

const POLICY_FILE = "deploy/stacks/opensandbox-sandbox-egress-networkpolicy.yaml";
const APPLY_POLICY = `kubectl apply -f ${POLICY_FILE}`;
const DELETE_POLICY = `kubectl -n opensandbox delete networkpolicy ${OPENSANDBOX_SANDBOX_EGRESS_POLICY_NAME} --ignore-not-found`;

/** Every address that answers with a node's cloud credentials or platform
 * secrets. Removing one from the manifest reopens it for agent-run code. */
const METADATA_ENDPOINTS = [
  "169.254.169.254/32",
  "169.254.169.252/32",
  "168.63.129.16/32",
  "100.100.100.200/32",
];

const KUBERNETES_PROFILES = (
  Object.keys(deploymentProfiles) as (keyof typeof deploymentProfiles)[]
).filter((profile) => deploymentProfiles[profile].runtime.platform === "kubernetes");

function stackFile(name: string): string {
  return readFileSync(new URL(`../../../deploy/stacks/${name}`, import.meta.url), "utf8");
}

function opensandboxContract(profile: keyof typeof deploymentProfiles) {
  return parseDeploymentContract({
    ...deploymentProfiles[profile],
    sandbox: { backend: "opensandbox", preparationProfiles: ["none"], envAllowlist: [] },
  });
}

function opensandboxPlan(
  profile: keyof typeof deploymentProfiles,
  env: Record<string, string | undefined> = {},
) {
  const plan = stackPlanFor(opensandboxContract(profile), "none", env);
  const dependency = plan.platformDependencies.find((entry) => entry.id === "opensandbox");
  if (!dependency) throw new Error(`${profile} did not plan OpenSandbox`);
  return { plan, dependency };
}

describe("OpenSandbox sandbox egress policy manifest", () => {
  const documents = parseAllDocuments(stackFile("opensandbox-sandbox-egress-networkpolicy.yaml"));
  const policies = documents.map((document) => document.toJS());

  test("is one valid NetworkPolicy for every Pod in the sandbox namespace", () => {
    expect(documents.flatMap((document) => document.errors)).toEqual([]);
    expect(policies).toHaveLength(1);
    const [policy] = policies;
    expect(policy.apiVersion).toBe("networking.k8s.io/v1");
    expect(policy.kind).toBe("NetworkPolicy");
    expect(policy.metadata.name).toBe(OPENSANDBOX_SANDBOX_EGRESS_POLICY_NAME);
    // Sandbox CRs and Pods live here (official-opensandbox.values.yaml).
    expect(policy.metadata.namespace).toBe("opensandbox");
    expect(stackFile("official-opensandbox.values.yaml")).toContain('namespace = "opensandbox"');
    // Pool Pods and BatchSandbox Pods carry different labels; an empty
    // selector is the only one that cannot miss either.
    expect(policy.spec.podSelector).toEqual({});
  });

  test("restricts egress only; sandbox ingress has a policy of its own", () => {
    const [policy] = policies;
    expect(policy.spec.policyTypes).toEqual(["Egress"]);
    expect(policy.spec.ingress).toBeUndefined();
  });

  test("denies every cloud metadata endpoint and nothing wider", () => {
    const [policy] = policies;
    expect(policy.spec.egress).toHaveLength(1);
    const [rule] = policy.spec.egress;
    // No port list: the rule covers every protocol and port.
    expect(rule.ports).toBeUndefined();
    const ipBlocks = rule.to.filter((peer: { ipBlock?: unknown }) => peer.ipBlock);
    expect(ipBlocks).toHaveLength(1);
    expect(ipBlocks[0].ipBlock.cidr).toBe("0.0.0.0/0");
    expect([...ipBlocks[0].ipBlock.except].sort()).toEqual([...METADATA_ENDPOINTS].sort());
    // Single addresses only. A wider exception (169.254.0.0/16, say) would
    // also cut off node-local DNS caches, which live in the link-local range.
    for (const cidr of ipBlocks[0].ipBlock.except) {
      expect(cidr).toMatch(/^\d+\.\d+\.\d+\.\d+\/32$/);
    }
  });

  test("keeps cluster DNS and in-cluster services reachable on engines that hold ipBlock to external addresses", () => {
    const [rule] = policies[0].spec.egress;
    expect(rule.to).toContainEqual({ namespaceSelector: {} });
  });

  test("carries no IPv6 block, which would reopen the IPv4 endpoint on an IPv4-only Cilium cluster", () => {
    // Measured on Cilium 1.17 without IPv6: `cidr: ::/0` selects all external
    // traffic, 169.254.169.254 included. Without an IPv6 rule the sandbox has
    // no external IPv6 egress, so the IPv6 metadata addresses stay closed too.
    for (const policy of policies) {
      for (const rule of policy.spec.egress) {
        for (const peer of rule.to) {
          if (peer.ipBlock) expect(peer.ipBlock.cidr).not.toContain(":");
        }
      }
    }
  });
});

describe("OpenSandbox workload templates stay inside the policy", () => {
  for (const file of [
    "opensandbox-batchsandbox-template.yaml",
    "opensandbox-batchsandbox-template.azure.yaml",
  ]) {
    test(`${file} runs sandboxes on the Pod network with cluster DNS and no service account token`, () => {
      const configMap = parse(stackFile(file));
      const template = parse(configMap.data["batchsandbox-template.yaml"]);
      const podSpec = template.spec.template.spec;
      // A hostNetwork Pod is outside every NetworkPolicy.
      expect(podSpec.hostNetwork).toBeUndefined();
      // dnsPolicy: Default would resolve through the node's resolver, which
      // on AKS is the WireServer address the policy denies.
      expect(podSpec.dnsPolicy).toBeUndefined();
      expect(podSpec.automountServiceAccountToken).toBe(false);
    });
  }
});

describe("OpenSandbox stack plan applies the sandbox egress policy by default", () => {
  test("every Kubernetes profile applies it after the namespace exists and before the chart", () => {
    expect(KUBERNETES_PROFILES).toContain("azure-managed");
    expect(KUBERNETES_PROFILES).toContain("aws-managed");
    expect(KUBERNETES_PROFILES).toContain("gcp-managed");
    for (const profile of KUBERNETES_PROFILES) {
      const { plan, dependency } = opensandboxPlan(profile);
      const install = dependency.installCommands;
      const namespace = install.findIndex((command) =>
        command.startsWith("kubectl create namespace opensandbox "),
      );
      const policy = install.indexOf(APPLY_POLICY);
      const chart = install.findIndex((command) =>
        command.startsWith("helm upgrade --install opensandbox "),
      );
      expect(namespace).toBeGreaterThanOrEqual(0);
      // No sandbox Pod can start before the chart is installed, so none ever
      // runs without the policy.
      expect(policy).toBeGreaterThan(namespace);
      expect(chart).toBeGreaterThan(policy);
      expect(plan.deployCommands).toContain(APPLY_POLICY);
      expect(plan.deployCommands).not.toContain(DELETE_POLICY);
      expect(dependency.verifyCommands).toContain(
        `kubectl -n opensandbox get networkpolicy ${OPENSANDBOX_SANDBOX_EGRESS_POLICY_NAME}`,
      );
    }
  });

  test("the manifest it applies exists under the name it verifies", () => {
    const policy = parse(stackFile("opensandbox-sandbox-egress-networkpolicy.yaml"));
    expect(policy.metadata.name).toBe(OPENSANDBOX_SANDBOX_EGRESS_POLICY_NAME);
  });

  test("the plan says which shipped Terraform root leaves the policy unenforced", () => {
    const note = (profile: keyof typeof deploymentProfiles) =>
      opensandboxPlan(profile).plan.notes.find((entry) => entry.includes("metadata")) ?? "";

    expect(note("azure-managed")).toContain("aks.network_policy");
    expect(note("azure-managed")).toContain("reimages every node pool at once");
    expect(note("aws-managed")).toContain("Amazon VPC CNI");
    // Standard mode lets a new Pod run before its rules exist.
    expect(note("aws-managed")).toContain("NETWORK_POLICY_ENFORCING_MODE=strict");
    expect(note("gcp-managed")).toContain("Dataplane V2");
    // A cluster the plan does not create: it cannot know the network plugin.
    for (const profile of ["azure-existing-services", "local-kubernetes"] as const) {
      expect(note(profile)).toContain("confirm its network plugin enforces NetworkPolicy");
      expect(note(profile)).not.toContain("Terraform root");
    }
    for (const profile of KUBERNETES_PROFILES) {
      expect(note(profile)).toContain("only a cluster with a policy engine enforces");
      expect(note(profile)).toContain("docs/deployment.md");
    }
  });

  test("other sandbox backends plan no sandbox egress policy", () => {
    const plan = stackPlanFor(deploymentProfiles["azure-managed"], "none", {});
    expect(plan.deployCommands.join("\n")).not.toContain("opensandbox-sandbox-egress");
    expect(plan.notes.join("\n")).not.toContain("metadata endpoints");
  });
});

describe("OPENGENI_OPENSANDBOX_METADATA_EGRESS_POLICY", () => {
  test("enabled and blank keep the default", () => {
    for (const value of ["enabled", "", "  "]) {
      const { dependency } = opensandboxPlan("azure-managed", {
        OPENGENI_OPENSANDBOX_METADATA_EGRESS_POLICY: value,
      });
      expect(dependency.installCommands).toContain(APPLY_POLICY);
    }
  });

  test("disabled removes the policy instead of applying it, and says so", () => {
    const { plan, dependency } = opensandboxPlan("azure-managed", {
      OPENGENI_OPENSANDBOX_METADATA_EGRESS_POLICY: "disabled",
    });
    // Deleting matters: a stricter allowlist has no effect while the default
    // policy, whose allows add to it, is still in the namespace.
    expect(dependency.installCommands).toContain(DELETE_POLICY);
    expect(dependency.installCommands).not.toContain(APPLY_POLICY);
    expect(dependency.verifyCommands.join("\n")).not.toContain(
      `get networkpolicy ${OPENSANDBOX_SANDBOX_EGRESS_POLICY_NAME}`,
    );
    const notes = [...plan.notes, ...dependency.notes].join("\n");
    expect(notes).toContain("OPENGENI_OPENSANDBOX_METADATA_EGRESS_POLICY=disabled");
    expect(notes).toContain("can reach the cloud instance metadata endpoints");
  });

  test("any other value is refused, so a typo cannot drop the block", () => {
    for (const value of ["false", "off", "0", "Disabled", "no"]) {
      expect(() =>
        opensandboxPlan("azure-managed", { OPENGENI_OPENSANDBOX_METADATA_EGRESS_POLICY: value }),
      ).toThrow("OPENGENI_OPENSANDBOX_METADATA_EGRESS_POLICY must be enabled or disabled");
    }
  });

  test("is not read for a deployment without OpenSandbox", () => {
    expect(() =>
      stackPlanFor(deploymentProfiles["azure-managed"], "none", {
        OPENGENI_OPENSANDBOX_METADATA_EGRESS_POLICY: "nonsense",
      }),
    ).not.toThrow();
  });
});
