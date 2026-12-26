import {
  type AgentCapabilities,
  agentCapabilityWidening,
  allAgentCapabilities,
  applyToggles,
  noneAgentCapabilities,
  normalizeCapabilities,
  ResolvedAgentCapabilities,
  withStoredLaterCapabilities,
} from "./agent-config/capabilities";
import { stableJson } from "./sessions/resource-merging";
import { DEFAULT_FIRST_PARTY_MCP_PERMISSIONS } from "./tools/first-party-tools";

/* ----------------------------------------------------------------------------
   Whether a change gives a chat, schedule, agent or workspace no more than it
   already has. For a chat with full access in its workspace: only what widens
   something asks. Every comparison here is on the safe side: what isn't plainly
   the same or less is more.
   -------------------------------------------------------------------------- */

/** What is stored, by the name each comparison below reads. */
export type AccessValues = Readonly<Partial<Record<AccessValueName, unknown>>>;

type Comparison = (wanted: unknown, held: unknown) => boolean;

const record = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
const isDeepEqual = (left: unknown, right: unknown) => stableJson(left) === stableJson(right);
const contains = (held: readonly unknown[], item: unknown) =>
  held.some((each) => isDeepEqual(each, item));
const subset = (wanted: readonly unknown[], held: readonly unknown[]) =>
  wanted.every((item) => contains(held, item));
/** Nothing given and nothing stored read the same. */
const same: Comparison = (wanted, held) => isDeepEqual(wanted ?? null, held ?? null);
const items: Comparison = (wanted, held) => subset(list(wanted), list(held));

/** Without a list of its own a chat has the default permissions. */
const permissions: Comparison = (wanted, held) =>
  subset(
    Array.isArray(wanted) ? wanted : DEFAULT_FIRST_PARTY_MCP_PERMISSIONS,
    Array.isArray(held) ? held : DEFAULT_FIRST_PARTY_MCP_PERMISSIONS,
  );

/** Without a policy of its own a chat may use every vault. */
const vaults: Comparison = (wanted, held) => {
  if (held == null || record(held)["mode"] === "all") return true;
  return (
    record(wanted)["mode"] === "selected" &&
    subset(list(record(wanted)["vaultIds"]), list(record(held)["vaultIds"]))
  );
};

/**
 * `held` is a chat's stored configuration; one that can't be read holds
 * nothing. What it wanted but this deployment doesn't offer, nobody gets.
 */
const capabilities: Comparison = (wanted, held) => {
  const config = record(withStoredLaterCapabilities(held));
  const has = ResolvedAgentCapabilities.safeParse({
    ...record(config["capabilities"]),
    ...Object.fromEntries(
      list(config["unavailable"]).map((id) => [id, id === "skills" ? "manage" : true]),
    ),
  });
  if (!has.success) return false;
  const { from, toggles } = normalizeCapabilities(wanted as AgentCapabilities);
  const base = from === "none" ? noneAgentCapabilities() : allAgentCapabilities();
  return agentCapabilityWidening(applyToggles(base, toggles), has.data) === null;
};

const excludes = (policy: unknown) => list(record(policy)["excludedMcpServerIds"]);
/** Tools that follow the workspace's, but for those left out: none it left out comes back. */
const leavesOut: Comparison = (wanted, held) => subset(excludes(held), excludes(wanted));

/** Opengeni's own server, which every chat has: with every tool, unless the list limits it. */
const OWN_SERVER = "opengeni";
const ownServer = (tools: unknown) => {
  const named = list(tools).filter((tool) => record(tool)["id"] === OWN_SERVER);
  return named.length > 0 ? named : [{ id: OWN_SERVER }];
};

/** Each connector is there already, with every tool named. */
const connectors: Comparison = (wanted, held) =>
  [...list(wanted), ...ownServer(wanted)].every((tool) => {
    const server = [...list(held), ...ownServer(held)].find(
      (each) => record(each)["id"] === record(tool)["id"],
    );
    if (server === undefined) return false;
    const allowed = record(server)["allowedTools"];
    return (
      allowed == null ||
      (Array.isArray(record(tool)["allowedTools"]) && items(record(tool)["allowedTools"], allowed))
    );
  });

const followsBuiltInDefaults = (policy: unknown) =>
  record(policy)["firstPartyMode"] === "workspace_default";

/** The tools a new chat starts with. */
export type ChatTools = {
  /** It follows the workspace's connectors, but for these; without it, only `tools`. */
  follows?: { excludedMcpServerIds: unknown };
  tools: unknown;
  /** Its built-in tools; null for the workspace's defaults, omitted where the call sets none. */
  builtIn?: unknown;
};

/** A new chat's tools, against the tools of the chat that makes it. */
const chatTools: Comparison = (wanted, held) => {
  const { follows, tools, builtIn } = record(wanted);
  const has = record(held);
  const { policy } = has;
  if (
    follows !== undefined &&
    !(record(policy)["mode"] === "workspace_default" && leavesOut(follows, policy))
  )
    return false;
  const left = excludes(policy);
  const mine = list(has["tools"]).filter((each) => !left.includes(record(each)["id"]));
  if (!connectors(tools, mine)) return false;
  if (builtIn === undefined) return true;
  if (builtIn === null) return followsBuiltInDefaults(policy);
  const defaults = has["workspaceFirstPartyMcpTools"];
  return (
    items(builtIn, has["firstPartyMcpTools"]) &&
    // One that follows the workspace's own list has lost what has since left it.
    (!followsBuiltInDefaults(policy) || defaults == null || items(builtIn, defaults))
  );
};

/** A chat's whole tool policy, as its route replaces it. */
const toolPolicy: Comparison = (wanted, held) => {
  const wants = record(wanted);
  const has = record(held);
  if (!permissions(wants["firstPartyMcpPermissions"], has["permissions"])) return false;
  const mode = record(has["policy"])["mode"];
  if (wants["mode"] === "workspace_default")
    return (
      mode === "workspace_default" &&
      leavesOut(wants, has["policy"]) &&
      // Without a list of what to leave out, its built-in tools become the defaults again.
      (wants["excludedMcpServerIds"] !== undefined || followsBuiltInDefaults(has["policy"]))
    );
  // Which servers the workspace's defaults come to is known only to the route.
  if (wants["mode"] !== "explicit" || mode !== "explicit") return false;
  return (
    items(wants["firstPartyMcpTools"], has["firstPartyMcpTools"]) &&
    connectors(wants["tools"], has["tools"])
  );
};

const STRICTNESS: Readonly<Record<string, number>> = { allow: 0, ask: 1, block: 2 };
/** A permission a later release added asks, as it does when a chat runs. */
const strictness = (rule: unknown) => STRICTNESS[String(record(rule)["permission"])] ?? 1;
/** An agent's rules for its tools: none it has may go or loosen, and a new one may only block. */
const toolRules: Comparison = (wanted, held) => {
  const matching = (rules: unknown[], rule: unknown) =>
    rules.find(
      (each) =>
        record(each)["connector"] === record(rule)["connector"] &&
        same(record(each)["tool"], record(rule)["tool"]),
    );
  const [wants, has] = [list(wanted), list(held)];
  return (
    has.every((rule) => {
      const kept = matching(wants, rule);
      return kept === undefined ? strictness(rule) === 0 : strictness(kept) >= strictness(rule);
    }) && wants.every((rule) => strictness(rule) === 2 || matching(has, rule) !== undefined)
  );
};

/** Each cloud's identity stays or goes. */
const identities: Comparison = (wanted, held) =>
  Object.entries(record(wanted)).every(
    ([cloud, identity]) => identity == null || identity === record(held)[cloud],
  );

/**
 * What makes a chat's connector calls ask or blocks them, besides the
 * connection's own settings: its approval rules, and the rules of its own agent
 * and of every agent and guided setup it runs under.
 */
export type ApprovalRules = {
  /** The agent it is with. */
  agentId: string | null;
  /** The agents it runs under, its own among them, that have a rule which asks or blocks. */
  ruledAgentIds: readonly string[];
  /** It is a guided setup, or runs under one. */
  setup: boolean;
  underSetup: boolean;
  /** It has approval rules of its own. */
  approvals: boolean;
};

/** Whether any of an agent's rules asks or blocks. */
export const agentHasRules = (toolPermissions: unknown): boolean =>
  list(toolPermissions).some((rule) => strictness(rule) > 0);

const onlyAgent = (rules: Record<string, unknown>, agentId: unknown) =>
  Array.isArray(rules["ruledAgentIds"]) && rules["ruledAgentIds"].every((id) => id === agentId);

/** What a new chat, or the chats of a new schedule, keep: the rules of the agent they are with. */
const newChatRules: Comparison = (wanted, held) => {
  const rules = record(held);
  return (
    rules["setup"] === false &&
    rules["approvals"] === false &&
    onlyAgent(rules, record(wanted)["agentId"] ?? null)
  );
};

/** A fork keeps everything of the chat's own, and nothing of the chats above it. */
const forkedRules: Comparison = (_wanted, held) => {
  const rules = record(held);
  return rules["underSetup"] === false && onlyAgent(rules, rules["agentId"]);
};

/**
 * A schedule's agent stays unless it has no rules, and its runs leave the chat
 * they go to only when nothing there asks or blocks.
 */
const scheduleRules: Comparison = (wanted, held) => {
  const wants = record(wanted);
  const has = record(held);
  const stays = (field: string) => wants[field] === undefined || same(wants[field], has[field]);
  return (
    (stays("agentId") || has["agentHasRules"] === false) &&
    ((stays("runMode") && stays("targetSessionId")) ||
      (has["approvals"] === false && (has["chat"] === null || newChatRules({}, has["chat"]))))
  );
};

const repositoryKey = (repository: unknown) => {
  const { githubInstallationId, githubRepositoryId } = record(repository);
  return `${String(githubInstallationId)}/${String(githubRepositoryId)}`;
};
const repositories: Comparison = (wanted, held) => {
  const enabled = (value: unknown) =>
    list(value)
      .filter((each) => record(each)["enabled"] !== false)
      .map(repositoryKey);
  return subset(enabled(wanted), enabled(held));
};

const isPersonal = (resource: unknown) => record(resource)["connectionType"] === "github_personal";
/** The person's own GitHub, which a chat reaches only through what it was given. */
const personalRepositories: Comparison = (wanted, held) =>
  list(wanted)
    .filter(isPersonal)
    .every((resource) =>
      list(held)
        .filter(isPersonal)
        .some((each) =>
          Object.entries(record(resource)).every(([key, value]) => same(value, record(each)[key])),
        ),
    );

const SCHEDULE_CONFIG: Readonly<Record<string, Comparison>> = {
  mcpServers: items,
  mcpApprovalPolicies: same,
  vaultPolicy: vaults,
  resources: personalRepositories,
  pinnedAccounts: same,
  slackBotConnectionId: (wanted, held) => wanted == null || same(wanted, held),
  incidentTelemetryPreflight: same,
  agent: (wanted, held) =>
    same(wanted, held) ||
    (wanted != null &&
      vaults(record(wanted)["vaultPolicy"], record(held)["vaultPolicy"]) &&
      items(record(wanted)["toolServers"], record(held)["toolServers"]) &&
      same(record(wanted)["capabilities"], record(held)["capabilities"])),
};
/**
 * A schedule's own tools. Left out, a policy it has stays; without one, tools
 * left out follow the workspace's from then on.
 */
const scheduleTools: Comparison = (wanted, held) => {
  const { toolPolicy: policy, tools } = record(wanted);
  const has = record(held);
  const follows = has["toolPolicy"] != null;
  return (
    (policy === undefined
      ? follows || tools !== undefined
      : follows && leavesOut(policy, has["toolPolicy"])) && connectors(tools, has["tools"])
  );
};
/** A schedule's whole configuration, as its route replaces it: what is left out counts too. */
const scheduleConfig: Comparison = (wanted, held) =>
  scheduleTools(wanted, held) &&
  Object.entries(SCHEDULE_CONFIG).every(([field, narrower]) =>
    narrower(record(wanted)[field], record(held)[field]),
  );

/** The workspace's defaults for new chats. */
const sessionToolDefaults: Comparison = (wanted, held) =>
  Object.entries(record(wanted)).every(([field, value]) => {
    const has = record(held)[field];
    if (same(value, has)) return true;
    if (field === "inheritConnectedMcpServers") return value === false;
    return Array.isArray(value) && Array.isArray(has) && subset(value, has);
  });
const sessionAgentDefaults: Comparison = (wanted, held) => same(wanted, held);

const COMPARISONS = {
  permissions,
  vaults,
  capabilities,
  toolPolicy,
  chatTools,
  toolRules,
  newChatRules,
  forkedRules,
  scheduleRules,
  identities,
  repositories,
  personalRepositories,
  scheduleConfig,
  sessionToolDefaults,
  sessionAgentDefaults,
  slackReactionSummon: same,
  editAccess: (wanted, held) => wanted === "creator_and_admins" || same(wanted, held),
  pinnedAccounts: same,
} satisfies Readonly<Record<string, Comparison>>;

/** What a change can be compared by. */
export type AccessValueName = keyof typeof COMPARISONS;

/** One thing a change gives, by the comparison that reads it. */
export type AccessValue = readonly [name: AccessValueName, value: unknown];

/** Whether a value gives anything at all: a repository of the workspace's own doesn't. */
export function givesAccess([name, value]: AccessValue): boolean {
  if (value === undefined) return false;
  return name !== "personalRepositories" || list(value).some(isPersonal);
}

/**
 * Whether everything `wanted` gives is already in `held`. A value the stored
 * record doesn't name at all wasn't read, so it counts as more.
 */
export function accessWithin(wanted: readonly AccessValue[], held: AccessValues): boolean {
  return wanted.every(
    ([name, value]) => Object.hasOwn(held, name) && COMPARISONS[name](value, held[name]),
  );
}
