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
  AGENT_SETUP_TOOLS_MAX,
  commonAgentTriggers,
  type AgentRepository,
  type AgentTemplate,
  type AgentTemplateTrigger,
  type AgentToolPermissionRule,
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

/** Where it posts a short update after each run: a Slack channel. */
export interface AgentSetupUpdates {
  /** "#incidents". */
  channel: string;
  /** The Opengeni Slack bot connection and channel, when it posts through the bot. */
  slackBotConnectionId?: string | undefined;
  slackBotChannelId?: string | undefined;
}

/**
 * What a reviewer posts (a template's `setup.posts`): only critical
 * findings, critical findings and bugs, or everything including nits. It
 * reviews everything either way; this is only what it posts.
 */
export type AgentSetupPosts = "critical" | "bugs" | "all";

export const AGENT_SETUP_POSTS: readonly {
  value: AgentSetupPosts;
  label: string;
  description: string;
}[] = [
  {
    value: "critical",
    label: "Critical issues only",
    description: "Security holes, data loss and broken builds or behaviour.",
  },
  {
    value: "bugs",
    label: "Critical issues and bugs",
    description: "Leaves out style and nits.",
  },
  {
    value: "all",
    label: "Everything, including nits",
    description: "Each marked critical, bug or nit.",
  },
];

/** A posting level from a stored or template value; null for anything else. */
export function agentSetupPostsOf(value: unknown): AgentSetupPosts | null {
  return value === "critical" || value === "bugs" || value === "all" ? value : null;
}

/** The template's posting default (`setup.posts`), when it offers the choice. */
export function agentSetupTemplatePosts(
  template: { setup?: unknown } | null | undefined,
): AgentSetupPosts | null {
  const setup = template?.setup as { posts?: unknown } | null | undefined;
  return agentSetupPostsOf(setup?.posts);
}

/**
 * What the person chose before (or while) the setup chat runs, as the chat
 * keeps it on the server (`/sessions/:id/agent-setup`).
 */
export interface AgentSetupChoice {
  when: AgentSetupWhen;
  /** Provider domains of the tools it uses, in the order picked. Empty: an ordinary chat. */
  tools: string[];
  /** Where it posts updates; null (the default) posts none. */
  updates: AgentSetupUpdates | null;
  /** The GitHub repositories it looks at, when it uses GitHub; every run opens them. */
  repositories: AgentRepository[];
  /** What else it looks at, in words ("the Payments project"); null for nothing more. */
  scope: string | null;
  /** Approvals changed in the review, per connection and tool. */
  approvals: AgentToolPermissionRule[];
  /** What it posts, for a template that offers the choice; null for its default. */
  posts?: AgentSetupPosts | null | undefined;
}

/** The event key for "another event", chosen in the trigger dialog once it is added. */
export const AGENT_SETUP_OTHER_EVENT = "other";

/** The tool an event's source listens to. */
const EVENT_SOURCE_TOOL: Record<string, string> = {
  github: "github.com",
  slack: AGENT_SETUP_SLACK,
  linear: "linear.app",
};

/** The tools an event listens to (a pull request opening listens to GitHub), once each. */
export function agentSetupEventTools(event: AgentSetupEvent | undefined): string[] {
  return [
    ...new Set(
      (event?.suggestion?.triggers ?? []).flatMap((trigger) => {
        const tool = EVENT_SOURCE_TOOL[trigger.source.kind];
        return tool ? [tool] : [];
      }),
    ),
  ];
}

/**
 * One event that can start it: a suggestion of its template, a common
 * trigger, or another event (no suggestion) picked in the trigger dialog.
 */
export interface AgentSetupEvent {
  key: string;
  name: string;
  suggestion: AgentTemplateTrigger | null;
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
  /** The catalog entry its Connect card connects; null when this server can't connect it. */
  capabilityId?: string | null | undefined;
  /** The viewer can connect it from the setup card (Connect opens the usual sign-in). */
  canConnect?: boolean | undefined;
  /** How GitHub connects for the viewer: their own GitHub, or the workspace's GitHub App. */
  connectVia?: "github_app" | "github_personal" | null | undefined;
}

/** What a setup chat records about itself, in its metadata. */
export type AgentSetupRecord =
  | { v: 1; templateKey: string; choice: AgentSetupChoice }
  | { v: 1; describe: string; choice: AgentSetupChoice };

/**
 * The events that can start it: a ready-made agent's own event suggestions
 * (its job's own, such as a pull request opening), or the common ones when
 * it has none, then another event (any source, type, filter or webhook,
 * picked in the trigger dialog when it is turned on). A job's own events
 * already cover what the common ones would offer it.
 */
export function agentSetupEvents(
  template: Pick<AgentTemplate, "suggestedTriggers"> | null,
  agentName?: string | undefined,
  options: {
    /**
     * False in a Personal workspace: Slack channel messages never start
     * work there, so a suggestion that listens to a Slack channel isn't offered.
     */
    slackChannels?: boolean | undefined;
  } = {},
): AgentSetupEvent[] {
  const own: AgentSetupEvent[] = (template?.suggestedTriggers ?? []).flatMap((suggestion, index) =>
    suggestion.triggers.length > 0 &&
    (options.slackChannels !== false ||
      !suggestion.triggers.some((trigger) => trigger.source.kind === "slack"))
      ? [{ key: `template:${index}`, name: suggestion.name, suggestion }]
      : [],
  );
  const hasOwn = (template?.suggestedTriggers ?? []).some(
    (suggestion) => suggestion.triggers.length > 0,
  );
  const common: AgentSetupEvent[] = hasOwn
    ? []
    : commonAgentTriggers({ agentName }).flatMap((entry) =>
        entry.trigger.triggers.length > 0
          ? [{ key: `common:${entry.key}`, name: entry.trigger.name, suggestion: entry.trigger }]
          : [],
      );
  return [
    ...own,
    ...common,
    { key: AGENT_SETUP_OTHER_EVENT, name: "Another event", suggestion: null },
  ];
}

/** The provider domains its job's sources offer (`setup.sources`), once each. */
export function agentSetupSourceProviders(
  template: Pick<AgentTemplate, "setup"> | null | undefined,
): string[] {
  return [
    ...new Set(
      (template?.setup?.sources ?? []).flatMap((source) =>
        source.providers.map((provider) => provider.trim().toLowerCase()),
      ),
    ),
  ];
}

/**
 * The connected tools here that fit a source by its `matches` words
 * (Grafana for logs and traces): a word in the tool's name, or a part of
 * its domain that starts with it. Only connected tools; in list order.
 */
export function agentSetupSourceMatches(
  source: { matches?: readonly string[] | undefined },
  tools: readonly AgentSetupTool[],
): string[] {
  const words = (source.matches ?? []).map((word) => word.trim().toLowerCase()).filter(Boolean);
  if (words.length === 0) return [];
  return tools
    .filter((tool) => {
      if (!tool.connected) return false;
      const name = tool.name.toLowerCase();
      const parts = tool.key.toLowerCase().split(/[.-]/u);
      return words.some(
        (word) =>
          new RegExp(
            `(^|[^a-z0-9])${word.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")}([^a-z0-9]|$)`,
            "u",
          ).test(name) || parts.some((part) => part.startsWith(word)),
      );
    })
    .map((tool) => tool.key);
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

/**
 * A job that starts on an alert (a webhook) and can check its logs on a
 * schedule instead (the Incident responder): its card keeps Alerts, Schedule
 * and When asked in view, each with its own details.
 */
export function agentSetupStartsOnAlerts(
  template: Pick<AgentTemplate, "suggestedTriggers"> | null,
): boolean {
  const waitsOnWebhook = (template?.suggestedTriggers[0]?.triggers ?? []).some(
    (trigger) => trigger.source.kind === "webhook",
  );
  return waitsOnWebhook && agentSetupScheduleSuggestion(template) !== null;
}

/** An event that comes in through a webhook: its URL is made in the trigger step after Turn on. */
export function agentSetupEventIsWebhook(event: AgentSetupEvent | undefined): boolean {
  return (event?.suggestion?.triggers ?? []).some((trigger) => trigger.source.kind === "webhook");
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
 * decides when), and the tools its template suggests or its sources name by
 * domain that are already connected. Tools that only fit a source by a word
 * in their name ("Postgres prod" for query analytics) are suggested, never
 * chosen for the person. Where events don't run, a job that starts on one
 * starts on its schedule or when asked; the card says why. An agent
 * described in words starts on the schedule they name ("every Friday"), else
 * When asked, with the tools the description names.
 */
export function initialAgentSetupChoice(input: {
  template: Pick<AgentTemplate, "suggestedTriggers" | "setup"> | null;
  tools: readonly AgentSetupTool[];
  timeZone: string;
  /** For a described agent: the text, to find the tools it names. */
  describe?: string | undefined;
  now?: Date | undefined;
  /** False where this server doesn't run event triggers: it starts on its schedule, or when asked. */
  eventsEnabled?: boolean | undefined;
  /** False in a Personal workspace (agentSetupEvents). */
  slackChannels?: boolean | undefined;
}): AgentSetupChoice {
  const first = input.template?.suggestedTriggers[0] ?? null;
  const events =
    input.eventsEnabled === false
      ? []
      : agentSetupEvents(input.template, undefined, { slackChannels: input.slackChannels });
  const named =
    !input.template && input.describe
      ? parseCadence(input.describe, { timeZone: input.timeZone, now: input.now ?? new Date() })
      : null;
  const when: AgentSetupWhen =
    first && first.triggers.length > 0 && events[0]?.suggestion === first
      ? { kind: "event", key: events[0].key }
      : agentSetupScheduleSuggestion(input.template)
        ? { kind: "schedule", cadence: agentSetupDefaultCadence(input.template, input.timeZone) }
        : named?.ok
          ? { kind: "schedule", cadence: { rule: named.rule, timeZone: input.timeZone } }
          : { kind: "manual" };
  const suggested = [
    ...(input.template?.setup?.connections ?? []).map((connection) =>
      connection.provider.trim().toLowerCase(),
    ),
    ...agentSetupSourceProviders(input.template),
  ];
  // Listening to an app means using it, connected or not.
  const listened = when.kind === "event" ? agentSetupEventTools(events[0]) : [];
  const tools = input.template
    ? [
        ...new Set([
          ...listened,
          ...suggested.filter((key) =>
            input.tools.some((tool) => tool.key === key && tool.connected),
          ),
        ]),
      ].slice(0, AGENT_SETUP_TOOLS_MAX)
    : agentSetupNamedTools(input.describe ?? "", input.tools);
  return {
    when,
    tools,
    updates: null,
    repositories: [],
    scope: null,
    approvals: [],
    posts: agentSetupTemplatePosts(input.template),
  };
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

/** "Every Monday at 09:00", "When an alert arrives", "Only when you ask", "On another event". */
export function agentSetupWhenSentence(
  when: AgentSetupWhen,
  events: readonly AgentSetupEvent[],
): string {
  if (when.kind === "manual") return "Only when you ask";
  if (when.kind === "schedule")
    return upperFirst(cadencePhrase(when.cadence.rule, when.cadence.timeZone));
  const event = events.find((entry) => entry.key === when.key);
  if (!event || !event.suggestion) return "On another event";
  return upperFirst(event.name);
}

/** "Critical issues and bugs": what it posts, for the card and the review. */
export function agentSetupPostsSentence(posts: AgentSetupPosts): string {
  return AGENT_SETUP_POSTS.find((entry) => entry.value === posts)?.label ?? "";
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

/** GitHub's provider domain: choosing it is what asks which repositories. */
export const AGENT_SETUP_GITHUB = "github.com";

/** The repositories it looks at, when it uses GitHub; none otherwise. */
export function agentSetupRepositories(choice: AgentSetupChoice): AgentRepository[] {
  return choice.tools.includes(AGENT_SETUP_GITHUB) ? choice.repositories : [];
}

/** The connections the agent keeps: its tools, and Slack when it posts updates there. */
export function agentSetupKeptConnections(choice: AgentSetupChoice): string[] {
  return [
    ...choice.tools,
    ...(choice.updates && !choice.tools.includes(AGENT_SETUP_SLACK) ? [AGENT_SETUP_SLACK] : []),
  ];
}

/**
 * Whether a change takes away something a plan made before it may count on:
 * a tool, its Slack updates channel or a repository. Adding never does.
 */
export function agentSetupRemovesAccess(before: AgentSetupChoice, after: AgentSetupChoice) {
  const tools = new Set(after.tools);
  if (before.tools.some((key) => !tools.has(key))) return true;
  if (before.updates && before.updates.channel !== after.updates?.channel) return true;
  const repositories = new Set(
    agentSetupRepositories(after).map((repository) => repository.fullName),
  );
  return agentSetupRepositories(before).some(
    (repository) => !repositories.has(repository.fullName),
  );
}

/**
 * What to connect for a choice: the tools it uses that aren't connected,
 * and Slack once when it posts updates there.
 */
export function agentSetupToConnect(
  choice: AgentSetupChoice,
  tools: readonly AgentSetupTool[],
): AgentSetupTool[] {
  return agentSetupKeptConnections(choice).flatMap((key) => {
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

/** The person's choices as the message they send: "Every Monday at 09:00. Use GitHub on acme/web." */
export function agentSetupChoiceMessage(
  choice: AgentSetupChoice,
  events: readonly AgentSetupEvent[],
  tools: readonly AgentSetupTool[],
): string {
  const when = agentSetupWhenSentence(choice.when, events);
  const otherEvent =
    choice.when.kind === "event" &&
    !events.find((entry) => entry.key === (choice.when as { key: string }).key)?.suggestion;
  const repositories = agentSetupRepositories(choice).map((repository) => repository.fullName);
  const uses =
    choice.tools.length > 0
      ? `Use ${namesList(toolNames(choice.tools, tools))}.${
          repositories.length > 0 ? ` Look at ${namesList(repositories)}.` : ""
        }`
      : "No tools: I'll share what to look at here.";
  const posts = choice.posts ? ` Post ${lowerFirst(agentSetupPostsSentence(choice.posts))}.` : "";
  const updates = choice.updates ? ` Send updates to ${choice.updates.channel} in Slack.` : "";
  // Another event is picked when it's turned on: ask for help choosing it.
  const start = otherEvent ? "Help me choose the event that should start it." : `${when}.`;
  return `${start} ${uses}${posts}${updates}`;
}

function whenForModel(choice: AgentSetupChoice, events: readonly AgentSetupEvent[]): string {
  const when = choice.when;
  if (when.kind === "manual") return "only when someone asks it (no trigger)";
  if (when.kind === "schedule")
    return `on a schedule: ${cadencePhrase(when.cadence.rule, when.cadence.timeZone)} (${when.cadence.timeZone})`;
  const event = events.find((entry) => entry.key === when.key);
  return event?.suggestion
    ? `on an event: ${lowerFirst(event.name)}`
    : "on an event they pick in the trigger dialog when they turn it on; help them choose which (its app, event and filters)";
}

function connectLines(missing: readonly AgentSetupTool[]): string[] {
  return missing.length > 0
    ? [
        `- Not connected yet: ${namesList(missing.map((tool) => tool.name))}. The app shows a Connect card for each under your message, so don't ask to connect anything yourself. Say in one short sentence that they can connect them below, then end your turn; carry on when they say they're done, without whatever they didn't connect, and don't mention it again.`,
      ]
    : ["- Everything it uses is already connected: don't ask to connect anything."];
}

/**
 * The setup chat's hidden instructions for a ready-made agent: connect only
 * what is missing, ask nothing about scope or priorities, take a read-only
 * first look with only the chosen tools (or say there is nothing to look at),
 * then save its plan (shown above the review) and refine it together, and
 * leave turning it on to the review. Nothing unsaved is claimed as saved.
 */
export function agentSetupTemplateInstructions(input: {
  template: Pick<AgentTemplate, "name" | "instructions">;
  choice: AgentSetupChoice;
  events: readonly AgentSetupEvent[];
  tools: readonly AgentSetupTool[];
}): string {
  const { template, choice } = input;
  const names = toolNames(choice.tools, input.tools);
  const repositories = agentSetupRepositories(choice).map((repository) => repository.fullName);
  return [
    `This chat sets up the ready-made agent "${template.name}" with the person. Its job, in its own instructions:`,
    "",
    template.instructions,
    "",
    "Setup in this chat:",
    `- They chose that it runs ${whenForModel(choice, input.events)}.`,
    names.length > 0
      ? `- They chose the tools it uses: ${namesList(names)}. Use only these.`
      : "- They chose no tools, so there is nothing to look at: its plan comes from its job and anything they share here.",
    ...(choice.updates
      ? [`- After each run it posts a short update to ${choice.updates.channel} in Slack.`]
      : []),
    ...(choice.posts ? [`- It posts ${lowerFirst(agentSetupPostsSentence(choice.posts))}.`] : []),
    ...connectLines(agentSetupToConnect(choice, input.tools)),
    // A scope saved by an older setup still applies at Turn on, so the plan keeps to it.
    choice.scope
      ? `- Earlier they asked that it looks at: ${choice.scope}. Keep its plan to that.`
      : "",
    ...(names.length > 0
      ? [
          repositories.length > 0
            ? `- It looks at these repositories: ${namesList(repositories)}.`
            : "",
          choice.scope
            ? "- Don't ask about its scope or priorities. The review under this chat is where they pick its repositories."
            : "- Don't ask about its scope or priorities: it works on everything its tools reach. The review under this chat is where they pick its repositories.",
          "- Then take a first look as this agent. Read only: open no pull requests or issues, post no messages and change nothing, even where its job says it does; it does that once it's turned on.",
        ]
      : []),
    "- Then say in one short message what you found (or that there was nothing to look at), and save its plan with agent_setup_plan_save: the concrete things it will do on its runs here, from what you found and its job, one per line. Don't repeat the plan in your message: the app shows it above Turn on (without that tool, write the plan in your message instead). Ask what to change, and save the whole plan again after each change they agree to.",
    "- Its runs follow its own instructions, the choices in the review under this chat and its saved plan. Never say a change is saved unless it was saved.",
    "- Don't create agents, automations, schedules or triggers, and don't turn anything on: the app shows the person a review with Turn on when you finish.",
    "- If they change their choices later in this chat, connect only what is newly missing, take a new look only when the tools changed, and save its plan again if it no longer fits.",
  ]
    .filter(Boolean)
    .join("\n");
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
  const repositories = agentSetupRepositories(choice).map((repository) => repository.fullName);
  const event =
    choice.when.kind === "event"
      ? input.events.find((entry) => entry.key === (choice.when as { key: string }).key)
      : undefined;
  return [
    "This chat creates the agent the person described, with the agents Skill. They already chose in the app:",
    `- When it starts: ${whenForModel(choice, input.events)}.${
      choice.when.kind === "manual"
        ? " Add no trigger."
        : choice.when.kind === "schedule"
          ? " Add exactly this schedule as its one trigger."
          : event?.suggestion
            ? ` Add exactly this trigger: the common trigger "${event.name}".`
            : " Ask which event should start it, and add that as its one trigger."
    }`,
    names.length > 0
      ? `- Tools it uses: ${namesList(names)}.${
          repositories.length > 0 ? ` Its repositories: ${namesList(repositories)}.` : ""
        }`
      : "- No tools: it works from what people share in its chats.",
    ...(choice.updates
      ? [
          `- It posts a short update to ${choice.updates.channel} in Slack after each run: say so in its Instructions.`,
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

function isRepository(value: unknown): value is AgentRepository {
  if (typeof value !== "object" || value === null) return false;
  const repository = value as Partial<Record<keyof AgentRepository, unknown>>;
  return (
    typeof repository.fullName === "string" &&
    typeof repository.githubRepositoryId === "number" &&
    typeof repository.githubInstallationId === "number" &&
    typeof repository.defaultBranch === "string"
  );
}

/** Updates as stored: an object with a channel, or (older) the channel alone. */
function parseUpdates(value: unknown): AgentSetupUpdates | null {
  if (typeof value === "string") return value ? { channel: value } : null;
  if (typeof value !== "object" || value === null) return null;
  const raw = value as {
    channel?: unknown;
    slackBotConnectionId?: unknown;
    slackBotChannelId?: unknown;
  };
  if (typeof raw.channel !== "string" || !raw.channel) return null;
  return {
    channel: raw.channel,
    ...(typeof raw.slackBotConnectionId === "string"
      ? { slackBotConnectionId: raw.slackBotConnectionId }
      : {}),
    ...(typeof raw.slackBotChannelId === "string"
      ? { slackBotChannelId: raw.slackBotChannelId }
      : {}),
  };
}

function isApprovalRule(value: unknown): value is AgentToolPermissionRule {
  if (typeof value !== "object" || value === null) return false;
  const rule = value as { connector?: unknown; tool?: unknown; permission?: unknown };
  return (
    typeof rule.connector === "string" &&
    typeof rule.tool === "string" &&
    (rule.permission === "allow" || rule.permission === "ask" || rule.permission === "block")
  );
}

/** A stored choice, or null when it isn't one this release can read. */
export function parseAgentSetupChoice(value: unknown): AgentSetupChoice | null {
  if (typeof value !== "object" || value === null) return null;
  const raw = value as {
    when?: unknown;
    tools?: unknown;
    updates?: unknown;
    repositories?: unknown;
    scope?: unknown;
    approvals?: unknown;
    posts?: unknown;
  };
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
    updates: parseUpdates(raw.updates),
    repositories: Array.isArray(raw.repositories) ? raw.repositories.filter(isRepository) : [],
    scope: typeof raw.scope === "string" && raw.scope.trim() ? raw.scope.trim() : null,
    approvals: Array.isArray(raw.approvals) ? raw.approvals.filter(isApprovalRule) : [],
    posts: agentSetupPostsOf(raw.posts),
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
