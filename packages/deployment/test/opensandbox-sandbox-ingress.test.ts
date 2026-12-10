import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { parseAllDocuments, parse } from "yaml";
import {
  OPENSANDBOX_SANDBOX_INGRESS_POLICY_NAME,
  deploymentProfiles,
  parseDeploymentContract,
  stackPlanFor,
} from "../src/index";

const POLICY_FILE = "deploy/stacks/opensandbox-sandbox-ingress-networkpolicy.yaml";
const APPLY_POLICY = `kubectl apply -f ${POLICY_FILE}`;
const DELETE_POLICY = `kubectl -n opensandbox delete networkpolicy ${OPENSANDBOX_SANDBOX_INGRESS_POLICY_NAME} --ignore-not-found`;
const SYSTEM_NAMESPACE = { "kubernetes.io/metadata.name": "opensandbox-system" };

/** The Pod labels of the components that dial sandbox Pods, as the pinned
 * chart (deploy/stacks/opensandbox-source.lock) renders them with release
 * name `opensandbox`. The deployment names are the ones the stack plan waits
 * for. */
const SERVER_POD = { "app.kubernetes.io/name": "opensandbox-server" };
const GATEWAY_POD = { "app.kubernetes.io/name": "opensandbox-ingress-gateway" };
const CONTROLLER_POD = {
  "app.kubernetes.io/name": "opensandbox",
  "control-plane": "controller-manager",
};
/** The controller's task executor port (kubernetes/internal/scheduler
 * `defaultTaskPort` upstream). */
const TASK_EXECUTOR_PORT = 5758;

const KUBERNETES_PROFILES = (
  Object.keys(deploymentProfiles) as (keyof typeof deploymentProfiles)[]
).filter((profile) => deploymentProfiles[profile].runtime.platform === "kubernetes");

interface Peer {
  namespaceSelector?: { matchLabels?: Record<string, string> };
  podSelector?: { matchLabels?: Record<string, string> };
  ipBlock?: unknown;
}
interface Rule {
  from: Peer[];
  ports?: { protocol: string; port: number }[];
}

function stackFile(name: string): string {
  return readFileSync(new URL(`../../../deploy/stacks/${name}`, import.meta.url), "utf8");
}

function opensandboxPlan(
  profile: keyof typeof deploymentProfiles,
  env: Record<string, string | undefined> = {},
) {
  const contract = parseDeploymentContract({
    ...deploymentProfiles[profile],
    sandbox: { backend: "opensandbox", preparationProfiles: ["none"], envAllowlist: [] },
  });
  const plan = stackPlanFor(contract, "none", env);
  const dependency = plan.platformDependencies.find((entry) => entry.id === "opensandbox");
  if (!dependency) throw new Error(`${profile} did not plan OpenSandbox`);
  return { plan, dependency };
}

describe("OpenSandbox sandbox ingress policy manifest", () => {
  const documents = parseAllDocuments(stackFile("opensandbox-sandbox-ingress-networkpolicy.yaml"));
  const policies = documents.map((document) => document.toJS());
  const rules = (): Rule[] => policies[0].spec.ingress;

  test("is one valid ingress NetworkPolicy for every Pod in the sandbox namespace", () => {
    expect(documents.flatMap((document) => document.errors)).toEqual([]);
    expect(policies).toHaveLength(1);
    const [policy] = policies;
    expect(policy.apiVersion).toBe("networking.k8s.io/v1");
    expect(policy.kind).toBe("NetworkPolicy");
    expect(policy.metadata.name).toBe(OPENSANDBOX_SANDBOX_INGRESS_POLICY_NAME);
    expect(policy.metadata.namespace).toBe("opensandbox");
    // Pool Pods and BatchSandbox Pods carry different labels.
    expect(policy.spec.podSelector).toEqual({});
    // Ingress only: egress belongs to the metadata egress policy, and an
    // Egress type here would cut sandboxes off from everything.
    expect(policy.spec.policyTypes).toEqual(["Ingress"]);
    expect(policy.spec.egress).toBeUndefined();
  });

  test("admits only the OpenSandbox server, ingress gateway and controller", () => {
    const peers = rules().flatMap((rule) => rule.from);
    expect(peers).toHaveLength(3);
    for (const peer of peers) {
      // No ipBlock: Pod addresses of other sandboxes could fall inside it.
      expect(peer.ipBlock).toBeUndefined();
      // Without a namespace selector a peer means Pods of the sandbox
      // namespace itself, which is exactly what this policy keeps out.
      expect(peer.namespaceSelector).toEqual({ matchLabels: SYSTEM_NAMESPACE });
      expect(Object.keys(peer.podSelector?.matchLabels ?? {}).length).toBeGreaterThan(0);
    }
    expect(peers.map((peer) => peer.podSelector?.matchLabels)).toEqual([
      SERVER_POD,
      GATEWAY_POD,
      CONTROLLER_POD,
    ]);
  });

  test("lets the server and gateway reach any sandbox port and the controller only the task executor", () => {
    const [proxies, controller] = rules();
    // The lifecycle proxy and the gateway forward to whatever port a route
    // names: execd, ttyd, noVNC, browserd and exposed ports.
    expect(proxies?.ports).toBeUndefined();
    expect(controller?.ports).toEqual([{ protocol: "TCP", port: TASK_EXECUTOR_PORT }]);
  });

  test("its peers are the components the stack installs into the system namespace", () => {
    const { dependency } = opensandboxPlan("azure-managed");
    expect(dependency.namespace).toBe(SYSTEM_NAMESPACE["kubernetes.io/metadata.name"]);
    expect(dependency.releaseName).toBe("opensandbox");
    const verify = dependency.verifyCommands.join("\n");
    expect(verify).toContain("deployment/opensandbox-server");
    expect(verify).toContain("deployment/opensandbox-ingress-gateway");
    expect(verify).toContain("deployment/opensandbox-controller-manager");
    // The gateway runs in gateway mode, so endpoints the server hands out
    // without its proxy also go through the gateway, never to a Pod IP.
    const values = stackFile("official-opensandbox.values.yaml");
    expect(values).toMatch(/gateway:\n\s+enabled: true/);
    expect(values).toContain('namespace = "opensandbox"');
  });
});

describe("OpenSandbox stack plan applies the sandbox ingress policy by default", () => {
  test("every Kubernetes profile applies it after the namespace exists and before the chart", () => {
    expect(KUBERNETES_PROFILES.length).toBeGreaterThan(0);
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
      expect(policy).toBeGreaterThan(namespace);
      expect(chart).toBeGreaterThan(policy);
      expect(plan.deployCommands).toContain(APPLY_POLICY);
      expect(plan.deployCommands).not.toContain(DELETE_POLICY);
      expect(dependency.verifyCommands).toContain(
        `kubectl -n opensandbox get networkpolicy ${OPENSANDBOX_SANDBOX_INGRESS_POLICY_NAME}`,
      );
    }
  });

  test("the manifest it applies exists under the name it verifies", () => {
    const policy = parse(stackFile("opensandbox-sandbox-ingress-networkpolicy.yaml"));
    expect(policy.metadata.name).toBe(OPENSANDBOX_SANDBOX_INGRESS_POLICY_NAME);
  });

  test("the plan says it needs an enforcing cluster and where the probe is", () => {
    for (const profile of KUBERNETES_PROFILES) {
      const { plan, dependency } = opensandboxPlan(profile);
      const note = plan.notes.find((entry) => entry.includes("connections from other sandboxes"));
      expect(note).toContain("only a cluster with a policy engine enforces");
      expect(note).toContain("Sandbox ingress isolation");
      expect(dependency.notes.join("\n")).toContain(POLICY_FILE);
    }
  });

  test("other sandbox backends plan no sandbox ingress policy", () => {
    const plan = stackPlanFor(deploymentProfiles["azure-managed"], "none", {});
    expect(plan.deployCommands.join("\n")).not.toContain("opensandbox-sandbox-ingress");
    expect(plan.notes.join("\n")).not.toContain("other sandboxes");
  });
});

describe("OPENGENI_OPENSANDBOX_SANDBOX_INGRESS_POLICY", () => {
  test("enabled and blank keep the default", () => {
    for (const value of ["enabled", "", "  "]) {
      const { dependency } = opensandboxPlan("azure-managed", {
        OPENGENI_OPENSANDBOX_SANDBOX_INGRESS_POLICY: value,
      });
      expect(dependency.installCommands).toContain(APPLY_POLICY);
    }
  });

  test("disabled removes the policy instead of applying it, and says so", () => {
    const { plan, dependency } = opensandboxPlan("azure-managed", {
      OPENGENI_OPENSANDBOX_SANDBOX_INGRESS_POLICY: "disabled",
    });
    expect(dependency.installCommands).toContain(DELETE_POLICY);
    expect(dependency.installCommands).not.toContain(APPLY_POLICY);
    expect(dependency.verifyCommands.join("\n")).not.toContain(
      `get networkpolicy ${OPENSANDBOX_SANDBOX_INGRESS_POLICY_NAME}`,
    );
    const notes = [...plan.notes, ...dependency.notes].join("\n");
    expect(notes).toContain("OPENGENI_OPENSANDBOX_SANDBOX_INGRESS_POLICY=disabled");
    expect(notes).toContain("can reach another sandbox's execd");
    // The egress policy is independent of it.
    expect(dependency.installCommands).toContain(
      "kubectl apply -f deploy/stacks/opensandbox-sandbox-egress-networkpolicy.yaml",
    );
    expect(plan.notes.join("\n")).toContain(
      "Sandbox Pods are denied the cloud instance metadata endpoints by a NetworkPolicy, which only a cluster with a policy engine enforces",
    );
  });

  test("disabling the egress policy keeps this one and its enforcement note", () => {
    const { plan, dependency } = opensandboxPlan("aws-managed", {
      OPENGENI_OPENSANDBOX_METADATA_EGRESS_POLICY: "disabled",
    });
    expect(dependency.installCommands).toContain(APPLY_POLICY);
    const note = plan.notes.find((entry) => entry.includes("connections from other sandboxes"));
    expect(note).toContain("Amazon VPC CNI");
  });

  test("any other value is refused, so a typo cannot drop the boundary", () => {
    for (const value of ["false", "off", "0", "Disabled", "no"]) {
      expect(() =>
        opensandboxPlan("azure-managed", { OPENGENI_OPENSANDBOX_SANDBOX_INGRESS_POLICY: value }),
      ).toThrow("OPENGENI_OPENSANDBOX_SANDBOX_INGRESS_POLICY must be enabled or disabled");
    }
  });

  test("is not read for a deployment without OpenSandbox", () => {
    expect(() =>
      stackPlanFor(deploymentProfiles["azure-managed"], "none", {
        OPENGENI_OPENSANDBOX_SANDBOX_INGRESS_POLICY: "nonsense",
      }),
    ).not.toThrow();
  });
});
