/**
 * Guided agent setup (docs/agents.md, "Guided setup from the Agents page"):
 * what a setup's stored choice means for the agent it turns on, and for its
 * own chat before then. Pure; the API and worker apply it through the
 * agent's Can use, Repositories and Instructions, and an ordinary trigger.
 */
import { createHash } from "node:crypto";

import {
  AGENT_TOOL_PERMISSIONS_MAX,
  GITHUB_REST_READ_TOOL_NAMES,
  GITHUB_REST_WRITE_TOOL_NAMES,
  agentSetupRecordOf,
  type AgentSetupChoice,
  type AgentSetupPosts,
  type AgentSetupUpdates,
  type AgentToolPermissionRule,
  type Permission,
} from "@opengeni/contracts";

import { agentTemplateByKey } from "../agent-templates";

/** Slack's provider domain: updates without the Opengeni bot post through it. */
export const AGENT_SETUP_SLACK = "slack.com";
const GITHUB = "github.com";

function setupUuid(kind: string, sessionId: string): string {
  const bytes = createHash("sha256")
    .update(`opengeni:agent-setup:${kind}:${sessionId.toLowerCase()}`, "utf8")
    .digest()
    .subarray(0, 16);
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x50;
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
  const hex = bytes.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/**
 * The id of the agent a setup chat turns on: derived from the chat, so every
 * Turn on (a second click, a reload, another device) names the same agent.
 */
export function agentSetupAgentId(sessionId: string): string {
  return setupUuid("agent", sessionId);
}

/**
 * The id of the one trigger a setup chat adds. A later attempt (after one
 * whose schedule couldn't be saved left its id behind) has its own id.
 */
export function agentSetupTriggerTaskId(sessionId: string, attempt = 0): string {
  return setupUuid(attempt > 0 ? `trigger:${attempt}` : "trigger", sessionId);
}

/** Updates post through the person's Slack connection, not the Opengeni bot. */
export function agentSetupUpdatesUseSlackConnection(updates: AgentSetupUpdates | null): boolean {
  return updates !== null && !(updates.slackBotConnectionId && updates.slackBotChannelId);
}

/**
 * The Opengeni tool permissions a ready-made agent's setup chat starts with:
 * all of `permissions` but automations, and but `workspace:admin`, which
 * implies them. Turn on adds the agent's one trigger, so the chat itself
 * adds none (nor do the chats it starts, which inherit its set), whether
 * the set is given when the chat starts or later. Empty when nothing would
 * be left, which is refused with its own message: it must never fall back
 * to the set it was given. Null only for any other chat, which this doesn't
 * apply to.
 * A setup described in words keeps them: its chat adds its agent's trigger.
 */
export function agentSetupChatPermissions(
  metadata: Record<string, unknown> | null | undefined,
  permissions: readonly Permission[],
): Permission[] | null {
  const templateKey = agentSetupRecordOf(metadata)?.templateKey;
  if (!templateKey || !agentTemplateByKey(templateKey)) return null;
  return permissions.filter(
    (permission) =>
      permission !== "scheduled_tasks:manage" &&
      permission !== "scheduled_tasks:run" &&
      permission !== "workspace:admin",
  );
}

function ruleKey(rule: Pick<AgentToolPermissionRule, "connector" | "tool">): string {
  return `${rule.connector.trim().toLowerCase()}\u0000${rule.tool.trim()}`;
}

/** A setup's choice makes more Can use rules than an agent keeps. */
export class AgentSetupTooManyRulesError extends Error {
  constructor(readonly count: number) {
    super(
      `These choices make ${count} Can use rules; an agent keeps at most ${AGENT_TOOL_PERMISSIONS_MAX}. Change fewer approvals.`,
    );
    this.name = "AgentSetupTooManyRulesError";
  }
}

/**
 * The Can use rules of the agent a setup turns on:
 * - its template's rules, each replaced by the person's approval for the
 *   same connector and tool;
 * - every connection it didn't choose blocked, each chosen one allowed (and
 *   Slack when updates post through the person's Slack connection).
 * Allow follows the connection's own settings, so a chosen tool still asks
 * where its connection asks. Equally specific rules resolve to the
 * strictest, so a stricter approval on a whole connection wins.
 * A rule for any connection (`*`) applies to each chosen one, after the
 * rules naming that connection, so it ranks like them. A rule never opens a
 * connection that wasn't chosen: on one, only blocks are kept.
 * Throws {@link AgentSetupTooManyRulesError} past an agent's rule limit.
 */
export function agentSetupAgentRules(
  templateRules: readonly AgentToolPermissionRule[],
  choice: Pick<AgentSetupChoice, "tools" | "approvals" | "updates">,
): AgentToolPermissionRule[] {
  const allowed = new Set(choice.tools);
  if (agentSetupUpdatesUseSlackConnection(choice.updates)) allowed.add(AGENT_SETUP_SLACK);
  // The person's approval replaces the template's rule for the same tool.
  const chosen = new Map<string, AgentToolPermissionRule>();
  for (const rule of templateRules) chosen.set(ruleKey(rule), rule);
  for (const approval of choice.approvals) chosen.set(ruleKey(approval), approval);
  const rules: AgentToolPermissionRule[] = [];
  const seen = new Set<string>();
  const add = (rule: AgentToolPermissionRule) => {
    const key = ruleKey(rule);
    if (seen.has(key)) return;
    seen.add(key);
    rules.push(rule);
  };
  const anyConnection: AgentToolPermissionRule[] = [];
  for (const rule of chosen.values()) {
    const connector = rule.connector.trim().toLowerCase();
    if (connector === "*") anyConnection.push(rule);
    else if (allowed.has(connector)) add(rule);
    else if (rule.permission === "block") add(rule);
    else {
      // An approval loosened on a connection that wasn't chosen: that
      // connection stays blocked, so the template's own block (if any) stays.
      const template = templateRules.find((t) => ruleKey(t) === ruleKey(rule));
      if (template?.permission === "block") add(template);
    }
  }
  for (const rule of anyConnection) {
    for (const connector of allowed) add({ ...rule, connector });
  }
  rules.push({ connector: "*", tool: "*", permission: "block" });
  for (const connector of allowed) rules.push({ connector, tool: "*", permission: "allow" });
  if (rules.length > AGENT_TOOL_PERMISSIONS_MAX) {
    throw new AgentSetupTooManyRulesError(rules.length);
  }
  return rules;
}

/**
 * The Can use floors of the setup chats among a chat and the chats above it
 * (`getSessionCanUseChain`'s `setups`), one rule set each, named for the
 * agent the setup adds. A setup record this release can't read blocks
 * every connection, so a chat never runs without its floor. `readsRun`:
 * its Ask first lets a read through when Opengeni's own connector lists the
 * tool as only reading (never a remote server's own hints).
 */
export function agentSetupCanUseRuleSets(
  setups: readonly { sessionId: string; metadata: Record<string, unknown> }[],
): AgentSetupCanUseRuleSet[] {
  return setups.flatMap(({ sessionId, metadata }): AgentSetupCanUseRuleSet[] => {
    const record = agentSetupRecordOf(metadata);
    if (!record) {
      return [
        {
          agent: { id: agentSetupAgentId(sessionId), name: "Agent setup" },
          rules: [{ connector: "*", tool: "*", permission: "block" }],
        },
      ];
    }
    const template = record.templateKey ? agentTemplateByKey(record.templateKey) : undefined;
    const name = template ? `${template.name} setup` : "New agent setup";
    return [
      {
        agent: { id: agentSetupAgentId(sessionId), name },
        rules: agentSetupPreviewRules(record.choice),
        readsRun: true,
      },
    ];
  });
}

/** One setup chat's Can use floor (see `agentSetupCanUseRuleSets`). */
export type AgentSetupCanUseRuleSet = {
  agent: { id: string; name: string };
  rules: AgentToolPermissionRule[];
  readsRun?: true;
};

/**
 * The Can use floor of a setup chat, before and after its agent is added: it
 * takes a first look and changes nothing.
 * - Every connection it didn't choose is blocked.
 * - On GitHub, Opengeni's built-in reads run, its writes are blocked (so
 *   are `gh` and Git writes, which the gateway maps to them), and any other
 *   GitHub tool asks first.
 * - Every other chosen tool asks first: the person sees each call, and
 *   nothing changes without them. A read that Opengeni's own connector
 *   lists as only reading runs (see `agentSetupCanUseRuleSets`).
 */
export function agentSetupPreviewRules(
  choice: Pick<AgentSetupChoice, "tools">,
): AgentToolPermissionRule[] {
  const rules: AgentToolPermissionRule[] = [{ connector: "*", tool: "*", permission: "block" }];
  for (const connector of new Set(choice.tools)) {
    rules.push({ connector, tool: "*", permission: "ask" });
    if (connector !== GITHUB) continue;
    for (const tool of GITHUB_REST_READ_TOOL_NAMES)
      rules.push({ connector, tool, permission: "allow" });
    for (const tool of GITHUB_REST_WRITE_TOOL_NAMES)
      rules.push({ connector, tool, permission: "block" });
  }
  return rules;
}

/**
 * What a ready-made agent is told to post, beyond its template's own
 * Instructions: the person's choice when the template offers one
 * (`setup.posts`) and it differs from that default, which the template's
 * Instructions already describe. Null otherwise, so the default is the same
 * however the agent is added.
 */
export function agentSetupPosts(
  templateDefault: AgentSetupPosts | null | undefined,
  chosen: AgentSetupPosts | null,
): AgentSetupPosts | null {
  return templateDefault && chosen && chosen !== templateDefault ? chosen : null;
}

const POSTS_WORDS: Record<AgentSetupPosts, string> = {
  critical: "only Critical findings",
  bugs: "only Critical and Bug findings, no nits",
  all: "every finding, with nits in the Nits block",
};

/**
 * The agent's Instructions with what it posts (see `agentSetupPosts`), the
 * setup's scope in words and the plan agreed in its chat, each when it has
 * one. The plan comes last and yields to everything above it.
 */
export function agentSetupInstructions(
  instructions: string,
  scope: string | null,
  posts: AgentSetupPosts | null = null,
  plan: string | null = null,
): string {
  const paragraphs = [instructions.trim()];
  if (posts) {
    paragraphs.push(
      `What to post: review as thoroughly as always, then post ${POSTS_WORDS[posts]}, in inline comments and the summary alike. The verdict and counts cover only those findings, on re-reviews too. Don't mention the ones you left out. Don't approve while any Critical or Bug finding is open, posted or not.`,
    );
  }
  const words = scope?.trim();
  if (words) paragraphs.push(`What to look at: ${words}`);
  const agreed = plan?.trim();
  if (agreed) paragraphs.push(`Plan agreed at setup (the rules above come first):\n${agreed}`);
  if (paragraphs.length === 1) return instructions;
  return paragraphs.filter(Boolean).join("\n\n");
}

/** A trigger run's prompt with where it posts its update, when it does. */
export function agentSetupRunPrompt(prompt: string, updates: AgentSetupUpdates | null): string {
  const text = prompt.trim() || "Do your job, and report what you found.";
  if (!updates) return text;
  const channel = `#${updates.channel.trim().replace(/^#+/u, "")}`;
  const line = `When you're done, post a short update to ${channel} in Slack.`;
  return text.includes(line) ? text : `${text}\n\n${line}`;
}
