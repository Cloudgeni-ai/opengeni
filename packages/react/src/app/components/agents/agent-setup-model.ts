/**
 * Guided agent setup (docs/agents.md, "Guided setup"): the choices a person
 * makes before the setup chat starts, in words, and what the chat is asked
 * to do with them. A ready-made agent is a job; the person picks when it
 * runs, what it uses and whether it posts updates to Slack. Nothing here
 * calls the API: the setup page starts the chat with these words, and the
 * chat's review turns the agent on with the ordinary agent and automation
 * requests.
 */
import {
  commonAgentTriggers,
  type AgentTemplate,
  type AgentTemplateTrigger,
} from "@opengeni/contracts";
import type { ScheduledTaskScheduleSpec } from "@opengeni/sdk";

import {
  automationCadence,
  defaultAutomationCadence,
} from "../../../components/automations/automation-model";
import { parseCadence, type CadenceValue } from "../../../ui/cadence-model";
import { cadencePhrase } from "../../../ui/cadence-picker";

/** The session metadata key a guided setup chat carries its choices under. */
export const AGENT_SETUP_METADATA_KEY = "agentSetup";

/** Slack's provider domain: updates post there, and it is connected once. */
export const AGENT_SETUP_SLACK = "slack.com";

export type AgentSetupWhen =
  | { kind: "manual" }
  | { kind: "schedule"; cadence: CadenceValue }
  | { kind: "event"; key: string };

/** What the person chose before (or while) the setup chat runs. */
export interface AgentSetupChoice {
  when: AgentSetupWhen;
  /** Provider domains of the tools it uses, in the order picked. Empty: an ordinary chat. */
  tools: string[];
  /** The Slack channel it posts updates to; null (the default) posts none. */
  updates: string | null;
}

/** One event that can start it: a suggestion of its template, or a common trigger. */
export interface AgentSetupEvent {
  key: string;
  suggestion: AgentTemplateTrigger;
}

/** A tool it can use, as the setup card lists it. */
export interface AgentSetupTool {
  /** Its provider domain ("linear.app"). */
  key: string;
  name: string;
  logo: string | null;
  /** What it does with it, when its template says. */
  why: string | null;
  connected: boolean;
}

/** What a setup chat records about itself, in its metadata. */
export type AgentSetupRecord =
  | { v: 1; templateKey: string; choice: AgentSetupChoice }
  | { v: 1; describe: string; choice: AgentSetupChoice };

/**
 * The events that can start it. A ready-made agent offers its template's
 * event suggestions; an agent described in a chat offers the common ones.
 */
export function agentSetupEvents(
  template: Pick<AgentTemplate, "suggestedTriggers"> | null,
  agentName?: string | undefined,
): AgentSetupEvent[] {
  if (template) {
    return template.suggestedTriggers.flatMap((suggestion, index) =>
      suggestion.triggers.length > 0 ? [{ key: `template:${index}`, suggestion }] : [],
    );
  }
  return commonAgentTriggers({ agentName }).flatMap((common) =>
    common.trigger.triggers.length > 0
      ? [{ key: `common:${common.key}`, suggestion: common.trigger }]
      : [],
  );
}

/** Its template's schedule suggestion, if it has one. */
export function agentSetupScheduleSuggestion(
  template: Pick<AgentTemplate, "suggestedTriggers"> | null,
): AgentTemplateTrigger | null {
  return (
    template?.suggestedTriggers.find(
      (suggestion) => suggestion.triggers.length === 0 && suggestion.schedule !== null,
    ) ?? null
  );
}

/** A template schedule (which has no time zone of its own) in the viewer's zone. */
function cadenceOfSuggestion(
  suggestion: AgentTemplateTrigger | null,
  timeZone: string,
): CadenceValue | null {
  if (!suggestion?.schedule) return null;
  return automationCadence(
    { ...suggestion.schedule, timeZone } as unknown as ScheduledTaskScheduleSpec,
    timeZone,
  );
}

/** The schedule Schedule starts on: its template's, else every weekday morning. */
export function agentSetupDefaultCadence(
  template: Pick<AgentTemplate, "suggestedTriggers"> | null,
  timeZone: string,
): CadenceValue {
  return (
    cadenceOfSuggestion(agentSetupScheduleSuggestion(template), timeZone) ??
    defaultAutomationCadence(timeZone)
  );
}

/**
 * Where setup starts: when its template's first suggestion runs it (the job
 * decides when), and the tools its template suggests that are already
 * connected. An agent described in words starts on the schedule they name
 * ("every Friday"), else When asked, with the tools the description names.
 */
export function initialAgentSetupChoice(input: {
  template: Pick<AgentTemplate, "suggestedTriggers" | "setup"> | null;
  tools: readonly AgentSetupTool[];
  timeZone: string;
  /** For a described agent: the text, to find the tools it names. */
  describe?: string | undefined;
  now?: Date | undefined;
}): AgentSetupChoice {
  const first = input.template?.suggestedTriggers[0] ?? null;
  const events = agentSetupEvents(input.template);
  const named =
    !input.template && input.describe
      ? parseCadence(input.describe, { timeZone: input.timeZone, now: input.now ?? new Date() })
      : null;
  const when: AgentSetupWhen =
    first && first.triggers.length > 0 && events[0]
      ? { kind: "event", key: events[0].key }
      : first?.schedule
        ? { kind: "schedule", cadence: agentSetupDefaultCadence(input.template, input.timeZone) }
        : named?.ok
          ? { kind: "schedule", cadence: { rule: named.rule, timeZone: input.timeZone } }
          : { kind: "manual" };
  const suggested = (input.template?.setup?.connections ?? []).map(
    (connection) => connection.provider,
  );
  const tools = input.template
    ? suggested.filter((key) => input.tools.some((tool) => tool.key === key && tool.connected))
    : agentSetupNamedTools(input.describe ?? "", input.tools);
  return { when, tools, updates: null };
}

/** The tools a description names ("post to Slack", "Linear issues"), in list order. */
export function agentSetupNamedTools(text: string, tools: readonly AgentSetupTool[]): string[] {
  const words = text.toLowerCase();
  return tools
    .filter((tool) => {
      const name = tool.name.trim().toLowerCase();
      if (name.length < 3) return false;
      const escaped = name.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
      return new RegExp(`(^|[^a-z0-9])${escaped}([^a-z0-9]|$)`, "u").test(words);
    })
    .map((tool) => tool.key);
}

function upperFirst(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

function lowerFirst(text: string): string {
  return text.charAt(0).toLowerCase() + text.slice(1);
}

/** "Every Monday at 09:00", "When an alert arrives", "Only when you ask". */
export function agentSetupWhenSentence(
  when: AgentSetupWhen,
  events: readonly AgentSetupEvent[],
): string {
  if (when.kind === "manual") return "Only when you ask";
  if (when.kind === "schedule")
    return upperFirst(cadencePhrase(when.cadence.rule, when.cadence.timeZone));
  const event = events.find((entry) => entry.key === when.key);
  return event ? upperFirst(event.suggestion.name) : "When something happens";
}

/** A ready-made agent's suggested start, for its card: "every Monday at 09:00". */
export function agentSuggestedWhen(
  template: Pick<AgentTemplate, "suggestedTriggers">,
  timeZone: string,
): string | null {
  const first = template.suggestedTriggers[0];
  if (!first) return null;
  if (first.triggers.length > 0) return lowerFirst(first.name);
  const cadence = cadenceOfSuggestion(first, timeZone);
  return cadence ? cadencePhrase(cadence.rule, cadence.timeZone) : lowerFirst(first.name);
}

/** "#incidents" from "incidents" or " #incidents "; empty stays empty. */
export function agentSetupChannel(text: string): string {
  const name = text.trim().replace(/^#+/u, "").trim();
  return name ? `#${name}` : "";
}

/** "GitHub, Linear and Slack". */
export function namesList(names: readonly string[]): string {
  if (names.length <= 1) return names[0] ?? "";
  return `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}

function toolNames(keys: readonly string[], tools: readonly AgentSetupTool[]): string[] {
  return keys.map((key) => tools.find((tool) => tool.key === key)?.name ?? key);
}

/**
 * What to connect for a choice: the tools it uses that aren't connected,
 * and Slack once when it posts updates there.
 */
export function agentSetupToConnect(
  choice: AgentSetupChoice,
  tools: readonly AgentSetupTool[],
): AgentSetupTool[] {
  const keys = [
    ...choice.tools,
    ...(choice.updates && !choice.tools.includes(AGENT_SETUP_SLACK) ? [AGENT_SETUP_SLACK] : []),
  ];
  return keys.flatMap((key) => {
    const tool = tools.find((entry) => entry.key === key) ?? {
      key,
      name: key === AGENT_SETUP_SLACK ? "Slack" : key,
      logo: null,
      why: null,
      connected: false,
    };
    return tool.connected ? [] : [tool];
  });
}

/** The person's choices as the message they send: "Every Monday at 09:00. Use GitHub." */
export function agentSetupChoiceMessage(
  choice: AgentSetupChoice,
  events: readonly AgentSetupEvent[],
  tools: readonly AgentSetupTool[],
): string {
  const when = agentSetupWhenSentence(choice.when, events);
  const uses =
    choice.tools.length > 0
      ? `Use ${namesList(toolNames(choice.tools, tools))}.`
      : "No tools: I'll share what to look at here.";
  const updates = choice.updates ? ` Send updates to ${choice.updates} in Slack.` : "";
  return `${when}. ${uses}${updates}`;
}

function whenForModel(choice: AgentSetupChoice, events: readonly AgentSetupEvent[]): string {
  const when = choice.when;
  if (when.kind === "manual") return "only when someone asks it (no trigger)";
  if (when.kind === "schedule")
    return `on a schedule: ${cadencePhrase(when.cadence.rule, when.cadence.timeZone)} (${when.cadence.timeZone})`;
  const event = events.find((entry) => entry.key === when.key);
  return event ? `on an event: ${lowerFirst(event.suggestion.name)}` : "on an event";
}

function connectLines(missing: readonly AgentSetupTool[]): string[] {
  return missing.length > 0
    ? [
        `- Not connected yet: ${namesList(missing.map((tool) => tool.name))}. Before anything else, call capability_authorization_request once for each of these and for nothing else, then wait until they are connected. If the person can't connect one, carry on without it.`,
      ]
    : ["- Everything it uses is already connected: don't ask to connect anything."];
}

/**
 * The setup chat's hidden instructions for a ready-made agent: connect only
 * what is missing, ask once what to look at, take a read-only first look
 * with only the chosen tools, and leave turning it on to the review.
 */
export function agentSetupTemplateInstructions(input: {
  template: Pick<AgentTemplate, "name" | "instructions">;
  choice: AgentSetupChoice;
  events: readonly AgentSetupEvent[];
  tools: readonly AgentSetupTool[];
}): string {
  const { template, choice } = input;
  const names = toolNames(choice.tools, input.tools);
  return [
    `This chat sets up the ready-made agent "${template.name}" with the person. Its job, in its own instructions:`,
    "",
    template.instructions,
    "",
    "Setup in this chat:",
    `- They chose that it runs ${whenForModel(choice, input.events)}.`,
    names.length > 0
      ? `- They chose the tools it uses: ${namesList(names)}. Use only these.`
      : "- They chose no tools: this is an ordinary chat. Ask them to paste or attach what to look at, and work from that.",
    ...(choice.updates
      ? [`- After each run it posts a short update to ${choice.updates} in Slack.`]
      : []),
    ...connectLines(agentSetupToConnect(choice, input.tools)),
    ...(names.length > 0
      ? [
          "- When it isn't clear what to look at (which repositories, projects, services or channels), ask once with request_human_input, in one short question.",
          "- Then take a first look as this agent: read only, change nothing, and report what you found in a short message.",
        ]
      : []),
    "- Don't create agents, automations, schedules or triggers, and don't turn anything on: the app shows the person a review with Turn on when you finish.",
    "- If they change their choices later in this chat, connect only what is newly missing, and take a new look only when the tools changed.",
  ].join("\n");
}

/**
 * The setup chat's hidden instructions for an agent described in words: the
 * bundled agents Skill drafts and confirms it, with exactly the choices made.
 */
export function agentSetupDescribedInstructions(input: {
  choice: AgentSetupChoice;
  events: readonly AgentSetupEvent[];
  tools: readonly AgentSetupTool[];
}): string {
  const { choice } = input;
  const names = toolNames(choice.tools, input.tools);
  const event =
    choice.when.kind === "event"
      ? input.events.find((entry) => entry.key === (choice.when as { key: string }).key)
      : undefined;
  return [
    "This chat creates the agent the person described, with the agents Skill. They already chose in the app:",
    `- When it starts: ${whenForModel(choice, input.events)}.${
      choice.when.kind === "manual"
        ? " Add no trigger."
        : event
          ? ` Add exactly this trigger: the common trigger "${event.suggestion.name}".`
          : " Add exactly this schedule as its one trigger."
    }`,
    names.length > 0
      ? `- Tools it uses: ${namesList(names)}.`
      : "- No tools: it works from what people share in its chats.",
    ...(choice.updates
      ? [
          `- It posts a short update to ${choice.updates} in Slack after each run: say so in its Instructions.`,
        ]
      : []),
    ...connectLines(agentSetupToConnect(choice, input.tools)),
    "- In the confirmation, mark the chosen trigger as recommended and add no others unless the person asks.",
  ].join("\n");
}

function isCadence(value: unknown): value is CadenceValue {
  if (typeof value !== "object" || value === null) return false;
  const cadence = value as { rule?: { frequency?: unknown }; timeZone?: unknown };
  return typeof cadence.timeZone === "string" && typeof cadence.rule?.frequency === "string";
}

/** A stored choice, or null when it isn't one this release can read. */
export function parseAgentSetupChoice(value: unknown): AgentSetupChoice | null {
  if (typeof value !== "object" || value === null) return null;
  const raw = value as { when?: unknown; tools?: unknown; updates?: unknown };
  const when = raw.when as { kind?: unknown; cadence?: unknown; key?: unknown } | undefined;
  const parsedWhen: AgentSetupWhen | null =
    when?.kind === "manual"
      ? { kind: "manual" }
      : when?.kind === "schedule" && isCadence(when.cadence)
        ? { kind: "schedule", cadence: when.cadence }
        : when?.kind === "event" && typeof when.key === "string"
          ? { kind: "event", key: when.key }
          : null;
  if (!parsedWhen || !Array.isArray(raw.tools)) return null;
  return {
    when: parsedWhen,
    tools: raw.tools.filter((tool): tool is string => typeof tool === "string"),
    updates: typeof raw.updates === "string" && raw.updates ? raw.updates : null,
  };
}

/** A session's guided setup, from its metadata; null for any other chat. */
export function agentSetupOf(
  session: { metadata?: Record<string, unknown> | null | undefined } | null | undefined,
): AgentSetupRecord | null {
  const raw = session?.metadata?.[AGENT_SETUP_METADATA_KEY];
  if (typeof raw !== "object" || raw === null) return null;
  const record = raw as {
    v?: unknown;
    templateKey?: unknown;
    describe?: unknown;
    choice?: unknown;
  };
  if (record.v !== 1) return null;
  const choice = parseAgentSetupChoice(record.choice);
  if (!choice) return null;
  if (typeof record.templateKey === "string" && record.templateKey)
    return { v: 1, templateKey: record.templateKey, choice };
  if (typeof record.describe === "string" && record.describe)
    return { v: 1, describe: record.describe, choice };
  return null;
}

/** Where a changed choice is kept for one setup chat on this device. */
export function agentSetupChoiceStorageKey(sessionId: string): string {
  return `og.agent-setup.choice.${sessionId}`;
}

/** The choice changed in the chat on this device, else the one it started with. */
export function readAgentSetupChoice(
  sessionId: string,
  started: AgentSetupChoice,
): AgentSetupChoice {
  try {
    const stored = window.localStorage.getItem(agentSetupChoiceStorageKey(sessionId));
    return (stored ? parseAgentSetupChoice(JSON.parse(stored)) : null) ?? started;
  } catch {
    return started;
  }
}

export function writeAgentSetupChoice(sessionId: string, choice: AgentSetupChoice): void {
  try {
    window.localStorage.setItem(agentSetupChoiceStorageKey(sessionId), JSON.stringify(choice));
  } catch {
    // Kept for this view only; the chat already has the change in words.
  }
}

/**
 * Search matches with the names that start with the query first, then those
 * with a word that does ("Google Cloud Billing" for "cloud"), then the rest,
 * each in their original order. Pure.
 */
export function rankToolMatches<T extends { label: string }>(matches: T[], query: string): T[] {
  const search = query.trim().toLowerCase();
  if (!search) return matches;
  const rank = (label: string) => {
    const lower = label.toLowerCase();
    if (lower.startsWith(search)) return 0;
    return lower.split(/[^\p{L}\p{N}]+/u).some((word) => word.startsWith(search)) ? 1 : 2;
  };
  return matches
    .map((match, index) => ({ match, index, rank: rank(match.label) }))
    .sort((a, b) => a.rank - b.rank || a.index - b.index)
    .map((entry) => entry.match);
}
