import type {
  SlackChannelRoute,
  SlackInteractionInboxEntry,
  SlackRoutableWorkspace,
  SlackUserDmRoute,
} from "@opengeni/db";
import {
  matchSlackAgentAddress,
  slackAgentAddressIsExplicit,
  type SlackAgentAddress,
  type SlackRoutingAgent,
} from "./slack-agent-address";

export type { SlackRoutingAgent } from "./slack-agent-address";

/**
 * Whether a message's agent address may move a thread that already has a
 * chat: an unknown `+name` (which the resolver answers) or a clear call of an
 * agent. A bare name that only starts a sentence may not.
 */
export function slackAgentAddressMayMoveThread(address: SlackAgentAddress | null): boolean {
  return address !== null && (address.kind !== "agent" || slackAgentAddressIsExplicit(address));
}

export type SlackRouteTenancy = { accountId: string; workspaceId: string };

export type SlackRouteResolution =
  | (SlackRouteTenancy & {
      kind: "resolved";
      label: string | null;
      source:
        | "thread"
        | "prefix"
        | "channel"
        | "dm_route"
        | "dm_personal"
        | "sole_candidate"
        | "installation"
        | "agent_name"
        | "handoff";
      /** The Slack agent that answers, when one does. Absent means plain Opengeni. */
      slackAgentId?: string | null;
      /**
       * The person named a different agent inside a thread that already has a
       * chat: that chat hands the thread over instead of continuing.
       */
      switchThread?: boolean;
    })
  | {
      kind: "ask";
      candidates: readonly SlackRoutableWorkspace[];
      /** Slack agents the person can use here, offered before the workspaces. */
      agents?: readonly SlackRoutingAgent[];
    }
  | {
      kind: "denied";
      reason:
        | "no_access_to_named"
        | "no_access_to_route"
        | "no_candidates"
        | "unknown_agent"
        | "no_access_to_agent";
      requested: string | null;
      candidates: readonly SlackRoutableWorkspace[];
      /** For the agent refusals: the agent named, and the agents the person can use. */
      agent?: SlackRoutingAgent;
      usableAgents?: readonly SlackRoutingAgent[];
    };

/**
 * A Slack direct message to the bot, by any trigger that can carry one.
 *
 * `isDirectMessageShortcut` is deliberately narrower: it means "a message
 * shortcut invoked inside a DM", which is a private-handoff concern. Routing
 * cares about the broader question of whether this conversation is one human's
 * private channel with the bot, which is also true of an ordinary `dm` event.
 */
export function isSlackDirectMessageConversation(
  entry: Pick<SlackInteractionInboxEntry, "triggerKind" | "slackChannelId">,
): boolean {
  return entry.triggerKind === "dm" || entry.slackChannelId.startsWith("D");
}

const PREFIX = "in ";

/**
 * Trigger kinds whose text the invoking human wrote themselves. A message
 * shortcut and a reaction both act on another person's message.
 */
const AUTHORED_BY_INVOKER: ReadonlySet<string> = new Set([
  "app_mention",
  "dm",
  "slash_command",
  "thread_reply",
]);

/** Whether the invoking person wrote the entry's text themselves (see AUTHORED_BY_INVOKER). */
export function slackTextAuthoredByInvoker(triggerKind: string): boolean {
  return AUTHORED_BY_INVOKER.has(triggerKind);
}

/**
 * Split a leading bot mention off the message text.
 *
 * Slack delivers an `app_mention` with the mention still in the text
 * (`<@U123> do the thing`), and Opengeni stores it verbatim. The workspace
 * prefix is only an override when it is the first thing the person typed, so it
 * is parsed after the mention rather than at byte 0 of the raw text. Everything
 * split off here is put back, so the message the model sees is unchanged apart
 * from the addressing the person used to route it.
 */
export function splitSlackLeadingMention(
  text: string,
  botUserId: string | null,
): { lead: string; rest: string } {
  if (!botUserId || !/^[UWB][A-Z0-9]{1,63}$/u.test(botUserId)) return { lead: "", rest: text };
  const mention = `<@${botUserId}>`;
  if (!text.startsWith(mention)) return { lead: "", rest: text };
  const remainder = text.slice(mention.length);
  const trimmed = remainder.replace(/^[ \t]+/u, "");
  return { lead: text.slice(0, text.length - trimmed.length), rest: trimmed };
}

/**
 * The strict `in <workspace>: ...` override.
 *
 * Parsed only at byte 0, so ordinary prose that happens to contain the word
 * cannot trigger it, and matched case-insensitively against the exact label of a
 * workspace the subject can already start work in. A prefix that names nothing
 * recognizable is NOT a suggestion that falls through: it is a refusal, because
 * silently ignoring an explicit override is how a message lands somewhere the
 * person did not intend.
 */
export function parseSlackWorkspacePrefix(text: string): {
  requested: string;
  remainder: string;
} | null {
  if (!text.toLowerCase().startsWith(PREFIX)) return null;
  const separator = text.indexOf(":");
  if (separator <= PREFIX.length) return null;
  const requested = text.slice(PREFIX.length, separator).trim();
  if (requested.length === 0) return null;
  // A bare address with nothing after it is not a request.
  if (text.slice(separator + 1).trim().length === 0) return null;
  // A label is one line. A colon further down a multi-line message is not a
  // prefix, it is punctuation.
  if (/[\r\n]/u.test(requested)) return null;
  return { requested, remainder: text.slice(separator + 1).replace(/^[ \t]+/u, "") };
}

function matchCandidate(
  candidates: readonly SlackRoutableWorkspace[],
  requested: string,
): SlackRoutableWorkspace | null | "ambiguous" {
  const wanted = requested.toLowerCase();
  const matches = candidates.filter((candidate) => candidate.label.toLowerCase() === wanted);
  // Two workspaces whose labels differ only by case are not a tie to break
  // silently: guessing one is the same failure as ignoring the override.
  if (matches.length > 1) return "ambiguous";
  return matches[0] ?? null;
}

export type SlackRouteInputs = {
  /** The installation binding's tenancy. Always the fallback, never a silent one. */
  home: SlackRouteTenancy;
  entry: Pick<
    SlackInteractionInboxEntry,
    "triggerKind" | "slackChannelId" | "slackUserId" | "text"
  >;
  /**
   * The tenancy of an interaction already mapped to this thread, if any. A
   * mapped thread wins unconditionally.
   */
  threadTenancy: SlackRouteTenancy | null;
  channelRoute: SlackChannelRoute | null;
  dmRoute: SlackUserDmRoute | null;
  /** The subject's own personal workspace in the home organization, if any. */
  personalWorkspaceId: string | null;
  /** Workspaces this subject may actually start work in, ordered stably. */
  candidates: readonly SlackRoutableWorkspace[];
  /** The installation's bot user, so a mention does not hide the prefix. */
  botUserId: string | null;
  /** `OPENGENI_SLACK_WORKSPACE_ROUTING_ENABLED`. */
  routingEnabled: boolean;
  /** Whether the first-use picker exists yet. Until it does, ambiguity keeps home. */
  askEnabled: boolean;
  /**
   * The installation's Slack agents. Omitted or empty means none, and then
   * every decision below is exactly what it was before agents existed.
   */
  agents?: readonly SlackRoutingAgent[];
  /** The agent of the chat already mapped to this thread, if any. */
  threadAgentId?: string | null;
  /** A request passed on to this exact agent by another chat, or sent to it from the Ask form. */
  handoffAgentId?: string | null;
  /** The agent that passed the request on; null when a person chose the agent (Ask form). */
  handedOffBySlackAgentId?: string | null;
};

/**
 * What a Slack message may route to once the organization turned Personal
 * workspaces off: no Personal candidate, and a remembered DM answer that
 * points at one is forgotten, so the DM goes where a channel message would.
 * Mapped threads are decided before this and keep their workspace.
 */
export function slackRouteChoicesForPersonalWorkspaces(input: {
  personalWorkspacesEnabled: boolean;
  candidates: readonly SlackRoutableWorkspace[];
  dmRoute: SlackUserDmRoute | null;
}): { candidates: SlackRoutableWorkspace[]; dmRoute: SlackUserDmRoute | null } {
  if (input.personalWorkspacesEnabled) {
    return { candidates: [...input.candidates], dmRoute: input.dmRoute };
  }
  const personal = new Set(
    input.candidates
      .filter((candidate) => candidate.personal)
      .map((candidate) => candidate.workspaceId),
  );
  return {
    candidates: input.candidates.filter((candidate) => !candidate.personal),
    dmRoute: input.dmRoute && personal.has(input.dmRoute.targetWorkspaceId) ? null : input.dmRoute,
  };
}

/**
 * The agent a message names, if any. Only text the invoking person typed can
 * name one. After a mention (or in a slash command) a bare name or `+name`
 * works; without a mention only `+name`, and only in a DM, because outside a
 * DM Opengeni only reads messages that mention it.
 */
export function slackAgentAddressForEntry(
  entry: Pick<SlackInteractionInboxEntry, "triggerKind" | "slackChannelId" | "text">,
  agents: readonly SlackRoutingAgent[],
  botUserId: string | null,
): SlackAgentAddress | null {
  if (agents.length === 0 || !AUTHORED_BY_INVOKER.has(entry.triggerKind)) return null;
  const { lead, rest } = splitSlackLeadingMention(entry.text, botUserId);
  // A mention event and a slash command are addressed to Opengeni by definition,
  // but a bare name counts only right after a leading mention or in a command:
  // "Analytics said @Opengeni ..." is prose about Analytics, not a call.
  const leading = lead.length > 0 || entry.triggerKind === "slash_command";
  const addressed = leading || entry.triggerKind === "app_mention";
  return matchSlackAgentAddress(rest, agents, {
    allowBare: leading,
    allowPlus: addressed || isSlackDirectMessageConversation(entry),
  });
}

function agentResolution(agent: SlackRoutingAgent, source: "agent_name" | "channel" | "handoff") {
  return {
    kind: "resolved" as const,
    accountId: agent.targetAccountId,
    workspaceId: agent.targetWorkspaceId,
    label: agent.targetWorkspaceLabel,
    source,
    slackAgentId: agent.id,
  };
}

function labelFor(
  candidates: readonly SlackRoutableWorkspace[],
  workspaceId: string,
): string | null {
  return candidates.find((candidate) => candidate.workspaceId === workspaceId)?.label ?? null;
}

/**
 * Decide which workspace this Slack message starts work in.
 *
 * First match wins, and the order is deliberate: continuity beats an explicit
 * override beats configuration beats derivation beats asking.
 */
export function resolveSlackWorkspaceRoute(input: SlackRouteInputs): SlackRouteResolution {
  // A personal workspace is only ever a destination for that person's own bot
  // DM. Offering it in a channel would be wrong twice over: routing a shared
  // conversation into one member's private space hides it from everyone else
  // in the channel, and - because managed tenancy provisions a personal
  // workspace for every member - counting it as a candidate means nobody ever
  // has exactly one. That defeats the sole-candidate rule below, so an
  // organization with a single shared workspace would be asked to choose in
  // every channel despite having no choice to make.
  const directMessage = isSlackDirectMessageConversation(input.entry);
  const candidates = directMessage
    ? input.candidates
    : input.candidates.filter((candidate) => !candidate.personal);

  const installation = {
    kind: "resolved" as const,
    accountId: input.home.accountId,
    workspaceId: input.home.workspaceId,
    label: labelFor(candidates, input.home.workspaceId),
    source: "installation" as const,
  };

  // 0. With routing off no routing read is consulted, so an existing install is
  //    byte-identical. A thread that a previous flag-on window already mapped is
  //    still honoured, because its interaction, session and events genuinely
  //    live there: turning the flag off must stop new routing, not strand a
  //    conversation by addressing it in a workspace it is not in.
  if (!input.routingEnabled) {
    return input.threadTenancy
      ? {
          kind: "resolved",
          accountId: input.threadTenancy.accountId,
          workspaceId: input.threadTenancy.workspaceId,
          label: null,
          source: "thread",
        }
      : installation;
  }

  const agents = input.agents ?? [];
  const usableAgents = agents.filter((agent) =>
    candidates.some((candidate) => candidate.workspaceId === agent.targetWorkspaceId),
  );
  // An open agent can be named by anyone; whether this person may use it
  // (a guest or an external user may not) is checked by the caller. It is
  // never offered on the picker, which only lists what membership allows.
  const nameableAgents = agents.some((agent) => agent.open === true)
    ? agents.filter(
        (agent) =>
          agent.open === true || usableAgents.some((candidate) => candidate.id === agent.id),
      )
    : usableAgents;

  // 0b. A request another chat passed on, or one a person sent from the Ask
  //     form, goes to exactly that agent. Access is still checked live by the
  //     caller, like every other resolved route. Choosing another agent on the
  //     form for a thread that already has a chat moves the thread, exactly
  //     like naming that agent in the thread.
  if (input.handoffAgentId) {
    const agent = agents.find((candidate) => candidate.id === input.handoffAgentId);
    if (agent) {
      if (
        input.threadTenancy &&
        !input.handedOffBySlackAgentId &&
        agent.id !== (input.threadAgentId ?? null)
      ) {
        return { ...agentResolution(agent, "agent_name"), switchThread: true };
      }
      return agentResolution(agent, "handoff");
    }
  }

  const address = slackAgentAddressForEntry(input.entry, agents, input.botUserId);
  const addressRefusal = (found: SlackAgentAddress) =>
    found.kind === "unknown"
      ? {
          kind: "denied" as const,
          reason: "unknown_agent" as const,
          requested: found.requested,
          candidates,
          usableAgents: nameableAgents,
        }
      : {
          kind: "denied" as const,
          reason: "no_access_to_agent" as const,
          requested: found.agent.name,
          candidates,
          agent: found.agent,
          usableAgents: nameableAgents,
        };
  const usable = (agent: SlackRoutingAgent) =>
    nameableAgents.some((candidate) => candidate.id === agent.id);

  // 1. A mapped thread keeps its workspace, even if the channel moved since.
  //    Clearly addressing a different agent in the thread (`+name`, the name
  //    alone, or the name followed by "," or ":") moves the thread to that
  //    agent. A bare name that merely starts a sentence ("Data looks fine
  //    now") and an unknown `+name` are ordinary text there, so the thread
  //    simply continues.
  if (
    input.threadTenancy &&
    address &&
    address.kind === "agent" &&
    slackAgentAddressIsExplicit(address)
  ) {
    if (!usable(address.agent)) return addressRefusal(address);
    if (address.agent.id !== (input.threadAgentId ?? null)) {
      return { ...agentResolution(address.agent, "agent_name"), switchThread: true };
    }
  }
  if (input.threadTenancy) {
    return {
      kind: "resolved",
      accountId: input.threadTenancy.accountId,
      workspaceId: input.threadTenancy.workspaceId,
      label: labelFor(candidates, input.threadTenancy.workspaceId),
      source: "thread",
    };
  }

  // 2. The strict prefix override. It applies to this message only and never
  //    writes a route row: an override is not a decision about the channel.
  //
  //    Only text the invoking human actually typed can address anything. A
  //    message shortcut and a reaction both carry SOMEONE ELSE'S message, so a
  //    prefix found there was never an instruction to Opengeni.
  const prefix = AUTHORED_BY_INVOKER.has(input.entry.triggerKind)
    ? parseSlackWorkspacePrefix(splitSlackLeadingMention(input.entry.text, input.botUserId).rest)
    : null;
  if (prefix) {
    const named = matchCandidate(candidates, prefix.requested);
    if (named === "ambiguous" || !named) {
      return {
        kind: "denied",
        reason: "no_access_to_named",
        requested: prefix.requested,
        candidates: candidates,
      };
    }
    return {
      kind: "resolved",
      accountId: named.accountId,
      workspaceId: named.workspaceId,
      label: named.label,
      source: "prefix",
    };
  }

  // 2b. An agent named at the start of the message, or with `+name`.
  if (address) {
    if (address.kind === "unknown" || !usable(address.agent)) return addressRefusal(address);
    return agentResolution(address.agent, "agent_name");
  }

  // 3. The channel's remembered answer: an agent, or Opengeni in a workspace.
  // The agent counts only while the route still points at its workspace: an
  // older release that re-points the channel does not clear the agent.
  const channelAgent = input.channelRoute?.slackAgentId
    ? agents.find(
        (agent) =>
          agent.id === input.channelRoute?.slackAgentId &&
          agent.targetWorkspaceId === input.channelRoute.targetWorkspaceId,
      )
    : undefined;
  if (input.channelRoute && channelAgent) {
    return agentResolution(channelAgent, "channel");
  }
  if (input.channelRoute) {
    return {
      kind: "resolved",
      accountId: input.channelRoute.targetAccountId,
      workspaceId: input.channelRoute.targetWorkspaceId,
      label: labelFor(candidates, input.channelRoute.targetWorkspaceId),
      source: "channel",
    };
  }

  // 4. A direct message is this human's own conversation with the bot, so it
  //    lands in their own workspace unless they chose otherwise. The personal
  //    workspace id is DERIVED from an active organization membership pointer;
  //    it is never accepted from a Slack payload or a route row.
  if (directMessage) {
    if (input.dmRoute) {
      return {
        kind: "resolved",
        accountId: input.dmRoute.targetAccountId,
        workspaceId: input.dmRoute.targetWorkspaceId,
        label: labelFor(candidates, input.dmRoute.targetWorkspaceId),
        source: "dm_route",
      };
    }
    if (input.personalWorkspaceId) {
      return {
        kind: "resolved",
        accountId: input.home.accountId,
        workspaceId: input.personalWorkspaceId,
        label: labelFor(candidates, input.personalWorkspaceId),
        source: "dm_personal",
      };
    }
    // No workspace of their own is not the same as no workspace at all. Fall
    // through to the ordinary rules so a member of exactly one shared workspace
    // can still work in their bot DM.
  }

  // 5. One workspace is not a choice. This is what keeps the flag quiet for
  //    installs that only ever had one workspace.
  const sole = candidates[0];
  if (candidates.length === 1 && sole) {
    return {
      kind: "resolved",
      accountId: sole.accountId,
      workspaceId: sole.workspaceId,
      label: sole.label,
      source: "sole_candidate",
    };
  }

  if (candidates.length === 0) {
    return { kind: "denied", reason: "no_candidates", requested: null, candidates: [] };
  }

  // 6. Genuinely ambiguous. Until the picker exists, keep the installation's
  //    workspace rather than inventing an answer.
  if (!input.askEnabled) return installation;
  // Agents are offered only in a channel: a DM's answer is remembered per
  // person and names a workspace, and `+name` already reaches any agent there.
  return !directMessage && usableAgents.length > 0
    ? { kind: "ask", candidates: candidates, agents: usableAgents }
    : { kind: "ask", candidates: candidates };
}

/**
 * The text a request is passed on with, to another agent: a `+name` address
 * (after any leading mention of Opengeni) is removed, so the next agent is not
 * sent the first one's address. A bare name is kept, because it may be part
 * of the request ("Ops desk, Analytics should check revenue"). Text without a
 * `+name` address is returned unchanged.
 */
export function slackRequestTextForAnotherAgent(
  entry: Pick<SlackInteractionInboxEntry, "triggerKind" | "slackChannelId" | "text">,
  agents: readonly SlackRoutingAgent[],
  botUserId: string | null,
): string {
  const address = slackAgentAddressForEntry(entry, agents, botUserId);
  if (address?.kind !== "agent" || address.via !== "plus") return entry.text;
  const { lead } = splitSlackLeadingMention(entry.text, botUserId);
  return `${lead}${address.remainder ?? ""}`.trim() || entry.text;
}

/**
 * The message text the model actually sees.
 *
 * A prefix override and `+name` are addressing information, not part of the
 * request, so they are stripped exactly once and only when they matched.
 */
export function slackRoutedRequestText(
  text: string,
  resolution: SlackRouteResolution,
  botUserId: string | null,
  address?: SlackAgentAddress | null,
): string {
  if (
    resolution.kind === "resolved" &&
    address?.kind === "agent" &&
    address.via === "plus" &&
    address.agent.id === resolution.slackAgentId &&
    address.remainder !== null
  ) {
    // `+name` addresses the message, like a prefix. A bare name is kept: it
    // may be part of the request ("Data is wrong on the dashboard"). Nothing
    // after the name keeps the text as typed, so a request is never emptied.
    const { lead } = splitSlackLeadingMention(text, botUserId);
    return `${lead}${address.remainder}`;
  }
  if (resolution.kind !== "resolved" || resolution.source !== "prefix") return text;
  const { lead, rest } = splitSlackLeadingMention(text, botUserId);
  // Reached only for a `prefix` resolution, which the authorship rule above
  // already restricted to text the invoking human wrote.
  const parsed = parseSlackWorkspacePrefix(rest);
  return parsed ? `${lead}${parsed.remainder}` : text;
}
