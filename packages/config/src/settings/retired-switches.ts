/**
 * Former deployment switches that are now accepted and ignored. Deployments
 * that still set one keep booting; a one-time warning tells the operator to
 * delete it. `retiredIn` is the date the switch stopped being read.
 */
// Remove an entry once it has shipped in two minor releases after `retiredIn`.
const RETIRED_DEPLOYMENT_SWITCHES: ReadonlyArray<{
  name: string;
  retiredIn: string;
  reason: string;
}> = [
  {
    name: "OPENGENI_ORGANIZATION_TENANCY_CANONICAL_ACTIVATION_ENABLED",
    retiredIn: "2026-10-04",
    reason: "every organization is session-tenancy activated (migration 0611)",
  },
  {
    name: "OPENGENI_INTEGRATIONS_OAUTH_SHORT_STATE_ENABLED",
    retiredIn: "2026-10-14",
    reason: "MCP OAuth always sends the short reference state (migration 0507)",
  },
  {
    name: "OPENGENI_AGENT_OP_STREAM_ENABLED",
    retiredIn: "2026-12-01",
    reason: "Connected Machine exec always uses op-stream when the runner advertises it",
  },
  {
    name: "OPENGENI_VOICE_INPUT_RESUMABLE_ENABLED",
    retiredIn: "2026-12-01",
    reason: "resumable voice capture is offered whenever object storage and ffmpeg are available",
  },
  {
    name: "OPENGENI_WORK_DISCOVERY_ENABLED",
    retiredIn: "2026-12-01",
    reason: "work discovery is always on",
  },
  {
    name: "OPENGENI_WORK_CLAIM_MUTATIONS_ENABLED",
    retiredIn: "2026-12-01",
    reason: "the work claim tools are always registered",
  },
  {
    name: "OPENGENI_WORK_DISCOVERY_HUMAN_ADVISORIES_ENABLED",
    retiredIn: "2026-12-01",
    reason: "work discovery advisories are always shown",
  },
  {
    name: "OPENGENI_WORK_DISCOVERY_AUTOMATIC_NUDGES_ENABLED",
    retiredIn: "2026-12-01",
    reason: "no automatic nudge producer exists",
  },
  {
    name: "OPENGENI_SUBSCRIPTION_CORE_SHADOW_ENABLED",
    retiredIn: "2026-12-01",
    reason: "the subscription core shadow was removed when the core took over selection",
  },
  {
    name: "OPENGENI_SUBSCRIPTION_CORE_SHADOW_TIMEOUT_MS",
    retiredIn: "2026-12-01",
    reason: "the subscription core shadow was removed when the core took over selection",
  },
  {
    name: "OPENGENI_CODEX_FLEET_POLICY_SHADOW_ENABLED",
    retiredIn: "2026-12-01",
    reason: "the Codex fleet policy shadow was removed",
  },
  {
    name: "OPENGENI_VOICE_INPUT_CODEX_EXPERIMENTAL",
    retiredIn: "2026-12-01",
    reason: "Codex voice input follows OPENGENI_CODEX_SUBSCRIPTION_ENABLED",
  },
  {
    name: "OPENGENI_EXPERIMENT_SYSTEM_PROMPT_CACHE_SPLIT",
    retiredIn: "2026-12-01",
    reason: "the session-independent system-prompt prefix is always cached separately",
  },
  {
    name: "OPENGENI_EXPERIMENT_CUT_POLLING",
    retiredIn: "2026-12-01",
    reason: "long model-requested shell waits are always honored",
  },
  {
    name: "OPENGENI_EXPERIMENT_KNOWLEDGE_RETRIEVAL_GUIDANCE",
    retiredIn: "2026-12-02",
    reason: "the Knowledge retrieval, correction and standing-preference guidance is always on",
  },
  {
    name: "OPENGENI_EXPERIMENT_OUTPUT_COST",
    retiredIn: "2026-12-01",
    reason: "exec_command always uses the lean schema",
  },
  ...[
    "OPENGENI_OPENSANDBOX_BASE_URL",
    "OPENGENI_OPENSANDBOX_API_KEY",
    "OPENGENI_OPENSANDBOX_IMAGE",
    "OPENGENI_OPENSANDBOX_TTL_SECONDS",
    "OPENGENI_OPENSANDBOX_USE_SERVER_PROXY",
    "OPENGENI_OPENSANDBOX_SIGNED_ENDPOINTS",
    "OPENGENI_OPENSANDBOX_SIGNED_ENDPOINT_TTL_SECONDS",
    "OPENGENI_OPENSANDBOX_CHANNEL_B_PUBLIC_BASE_URL",
    "OPENGENI_OPENSANDBOX_INTERACTION_FRAME_PROXY",
    "OPENGENI_OPENSANDBOX_POOL_REF",
    "OPENGENI_OPENSANDBOX_KUBERNETES_INVENTORY_NAMESPACE",
  ].map((name) => ({
    name,
    retiredIn: "2026-12-14",
    reason: "the OpenSandbox sandbox backend was removed",
  })),
];

/** Env names that are accepted and ignored with a one-time warning. */
export function retiredDeploymentSwitchNames(): string[] {
  return RETIRED_DEPLOYMENT_SWITCHES.map(({ name }) => name);
}

const warnedRetiredDeploymentSwitches = new Set<string>();

export const warnedSideFeatureResidency = new Set<string>();

export function warnRetiredDeploymentSwitches(source: NodeJS.ProcessEnv): void {
  for (const { name, reason } of RETIRED_DEPLOYMENT_SWITCHES) {
    if (source[name] === undefined || warnedRetiredDeploymentSwitches.has(name)) continue;
    warnedRetiredDeploymentSwitches.add(name);
    console.warn(
      `[config] ${name} is retired and ignored: ${reason}. Remove it from the deployment.`,
    );
  }
}
