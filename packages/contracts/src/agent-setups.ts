import { z } from "zod";
import { defineSchema } from "./define-schema";
import {
  AGENT_NAME_MAX_LENGTH,
  AGENT_REPOSITORIES_MAX,
  Agent,
  AgentRepositoryInput,
  AgentToolPermissionRule,
} from "./agents";
import type { CreateScheduledTaskRequest } from "./scheduled-tasks/requests";
import { AgentSetupPosts } from "./ready-made-setup";

/** What a client passes to create a trigger, as `createScheduledTask` accepts it. */
type CreateScheduledTaskInput = z.input<typeof CreateScheduledTaskRequest>;

/**
 * Guided agent setup (docs/agents.md, "Guided setup from the Agents page"):
 * the choices a person makes for a new agent, kept on the setup chat itself
 * under its metadata key, with a revision. The chat's creator writes the
 * first record when the chat starts; the server keeps later changes.
 *
 * A ready-made agent's setup turns on one agent whose id is fixed by the
 * chat (see `agentId`), with at most one trigger, however often or from
 * however many views Turn on is pressed. Every setup's chat works under a
 * Can use floor the server derives from the stored choice: connections it
 * didn't choose are blocked, and it can't change anything without asking. A
 * record this release can't read blocks every connection instead.
 *
 * Turn on fixes the choice: the agent and its trigger are made from the
 * choice at that revision, and later changes happen on the agent itself.
 * Every saved change emits `session.agent_setup.changed` on the chat, so an
 * open view reads the setup again.
 *
 * This module must not import runtime values from `./index`.
 */

/** The session metadata key a setup chat keeps its record under. */
export const AGENT_SETUP_METADATA_KEY = "agentSetup";

export const AGENT_SETUP_TOOLS_MAX = 20;
export const AGENT_SETUP_APPROVALS_MAX = 50;
export const AGENT_SETUP_SCOPE_MAX_LENGTH = 500;
export const AGENT_SETUP_DESCRIBE_MAX_LENGTH = 2_000;
/** The plan the setup chat proposes, which the person approves with Turn on. */
export const AGENT_SETUP_PLAN_MAX_LENGTH = 1_000;
/**
 * What a plan may not hold, so the person sees it exactly as the agent will
 * read it: control, format (zero-width, bidi, tag), private-use or lone
 * surrogate characters, line separators, and anything Unicode says a browser
 * may render as nothing (default ignorable: variation selectors, fillers),
 * which could carry hidden text. `\n` line breaks and tabs stay, and so do
 * one joiner or non-joiner (Persian, joined emoji) and one text or emoji
 * style selector at a time; runs of them don't. Characters newer than this
 * server's Unicode data stay too.
 */
// Joiners and style selectors are written as alternatives, not character
// classes, which lint reads as misleading for combining marks.
const AGENT_SETUP_PLAN_HIDDEN =
  /(?:\uFE0E|\uFE0F){2}|(?:\u200C|\u200D){2}|(?:\u200C|\u200D|\uFE0E|\uFE0F){3}|(?!\n|\t|\u200C|\u200D|\uFE0E|\uFE0F)[\p{Cc}\p{Cf}\p{Co}\p{Cs}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]/u;

/** Windows and old Mac line breaks as `\n`, so a plan reads the same everywhere. */
function planLineBreaks(text: string): string {
  return text.replace(/\r\n?/g, "\n");
}

/** Why a plan isn't plain text, naming the first character refused; null when it is. */
export function agentSetupPlanTextIssue(plan: string): string | null {
  const found = AGENT_SETUP_PLAN_HIDDEN.exec(plan)?.[0];
  if (found === undefined) return null;
  const point = (found.codePointAt(0) ?? 0).toString(16).toUpperCase().padStart(4, "0");
  return `A plan is plain text: remove the hidden or control character U+${point}${
    found.length > 2 || /^(.)\1$/u.test(found) ? " and the ones next to it" : ""
  }.`;
}

const agentSetupPlanText = () =>
  z
    .string()
    .overwrite(planLineBreaks)
    .trim()
    .max(AGENT_SETUP_PLAN_MAX_LENGTH)
    .superRefine((plan, ctx) => {
      const issue = agentSetupPlanTextIssue(plan);
      if (issue) ctx.addIssue({ code: "custom", message: issue });
    });
/** A client's schedule value, kept as it was sent. */
const AGENT_SETUP_CADENCE_MAX_BYTES = 4_096;

/** Machine-readable `details.code` values on agent setup errors. */
export const AGENT_SETUP_ERROR_CODES = [
  /** `expectedRevision` is stale: another view changed the setup. Read it again. */
  "agent_setup_revision_conflict",
  /** The chat isn't a guided setup. */
  "agent_setup_not_found",
  /** Only a ready-made agent's setup turns on from its review. */
  "agent_setup_not_ready_made",
  /** It is on: its choice is fixed, and the agent's own page changes it. */
  "agent_setup_already_on",
  /** Its agent was added and later removed; a new setup adds another. */
  "agent_setup_agent_removed",
  /** The choice makes more Can use rules than an agent keeps. */
  "agent_setup_too_many_rules",
  /**
   * Another Turn on of this setup is still adding its trigger. No longer
   * sent (concurrent Turn ons now return the same trigger); kept so clients
   * that handle it still build.
   */
  "agent_setup_trigger_busy",
] as const;
export type AgentSetupErrorCode = (typeof AGENT_SETUP_ERROR_CODES)[number];

const AgentSetupCadence = /* @__PURE__ */ defineSchema(() =>
  z
    .record(z.string(), z.unknown())
    .refine((value) => JSON.stringify(value).length <= AGENT_SETUP_CADENCE_MAX_BYTES, {
      message: `A schedule is at most ${AGENT_SETUP_CADENCE_MAX_BYTES} bytes.`,
    }),
);

/** When it runs: when asked, on a schedule (the client's own value), or on an event it offered. */
export const AgentSetupWhen = /* @__PURE__ */ defineSchema(() =>
  z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("manual") }),
    z.object({ kind: z.literal("schedule"), cadence: AgentSetupCadence }),
    z.object({ kind: z.literal("event"), key: z.string().trim().min(1).max(200) }),
  ]),
);
export type AgentSetupWhen = z.infer<typeof AgentSetupWhen>;

/**
 * Where it posts an update after each run of its trigger. `channel` is the
 * name the person sees ("#incidents"). With an Opengeni Slack bot connection
 * and one of its channels, that channel becomes the trigger's fixed bot
 * destination; without, the agent posts through the person's Slack
 * connection, which its Can use allows.
 */
export const AgentSetupUpdates = /* @__PURE__ */ defineSchema(() =>
  z.object({
    channel: z.string().trim().min(1).max(81),
    slackBotConnectionId: z.string().uuid().optional(),
    slackBotChannelId: z
      .string()
      .regex(/^[CG][A-Z0-9]{2,63}$/u, "must be a Slack channel ID such as C0123456789")
      .optional(),
  }),
);
export type AgentSetupUpdates = z.infer<typeof AgentSetupUpdates>;

/** A provider domain, as Can use and the setup's tool search name a connection. */
const AgentSetupTool = /* @__PURE__ */ defineSchema(() =>
  z
    .string()
    .trim()
    .min(1)
    .max(253)
    .transform((value) => value.toLowerCase()),
);

/** What the person chose for the agent. */
export const AgentSetupChoice = /* @__PURE__ */ defineSchema(() =>
  z.object({
    when: AgentSetupWhen,
    /** Provider domains of the tools it uses, in the order picked. Empty: none. */
    tools: z
      .array(AgentSetupTool)
      .max(AGENT_SETUP_TOOLS_MAX)
      .transform((tools) => [...new Set(tools)]),
    /** Slack updates after each run; null (the default) posts none. A plain name is read as `{channel}`. */
    updates: z.preprocess(
      (value) => (typeof value === "string" ? (value.trim() ? { channel: value } : null) : value),
      AgentSetupUpdates.nullable().default(null),
    ),
    /** The GitHub repositories it works in (its scope on GitHub). */
    repositories: z.array(AgentRepositoryInput).max(AGENT_REPOSITORIES_MAX).default([]),
    /** Any other scope, in words ("the Payments project"). Added to its Instructions. */
    scope: z.string().trim().max(AGENT_SETUP_SCOPE_MAX_LENGTH).nullable().default(null),
    /** Changed approvals, as Can use rules per connector and tool; they replace the template's rule for that tool. */
    approvals: z.array(AgentToolPermissionRule).max(AGENT_SETUP_APPROVALS_MAX).default([]),
    /**
     * What it posts, for a ready-made agent whose `setup.posts` offers the
     * choice; null (the default) keeps that default. Ignored otherwise.
     */
    posts: AgentSetupPosts.nullable().default(null),
  }),
);
export type AgentSetupChoice = z.output<typeof AgentSetupChoice>;
export type AgentSetupChoiceInput = z.input<typeof AgentSetupChoice>;

/**
 * The record a setup chat keeps in its metadata. `revision` is absent (0) as
 * the chat started. The server keeps the rest: the revision Turn on fixed,
 * whether its agent and trigger were added, and which attempt names the
 * trigger (a trigger whose schedule couldn't be saved leaves its id behind).
 */
export type AgentSetupRecord = {
  templateKey: string | null;
  describe: string | null;
  choice: AgentSetupChoice;
  /** The plan the chat saved, or null. Turn on adds it to the Instructions. */
  plan: string | null;
  revision: number;
  activatedRevision: number | null;
  agentAdded: boolean;
  triggerAdded: boolean;
  triggerAttempt: number;
  /**
   * When a change last took away access (a tool, the updates channel or a
   * repository), by the database's clock in epoch milliseconds; null if
   * none did. A plan the chat wrote before then may count on it.
   */
  accessRemovedAt: number | null;
};

/** What of a choice gives the agent access: all `agentSetupRemovesAccess` reads. */
export type AgentSetupAccessChoice = Pick<
  AgentSetupChoice,
  "tools" | "updates" | "repositories" | "approvals"
>;

/**
 * Whether a change takes away something a plan written before it may count
 * on: a tool, the Slack updates channel, a repository (while GitHub is
 * chosen; by its GitHub id, so a rename keeps it) or a tool's use: set to
 * Block, or an approval that loosened it removed (the template's own
 * setting, maybe Block, applies again; templates aren't known here, so any
 * counts). Adding never does. The setup clears such a plan (the review) and
 * refuses one written before it (the setup chat's plan save) by this rule.
 */
export function agentSetupRemovesAccess(
  before: AgentSetupAccessChoice,
  after: AgentSetupAccessChoice,
): boolean {
  if (before.tools.some((key) => !after.tools.includes(key))) return true;
  if (before.updates && before.updates.channel !== after.updates?.channel) return true;
  const repositories = (choice: AgentSetupAccessChoice) =>
    choice.tools.includes("github.com") ? choice.repositories : [];
  const kept = new Set(repositories(after).map((repository) => repository.githubRepositoryId));
  if (repositories(before).some((repository) => !kept.has(repository.githubRepositoryId))) {
    return true;
  }
  // Keyed as the agent's Can use rules are: the connector in any case.
  const approvals = (choice: AgentSetupAccessChoice) =>
    new Map(
      choice.approvals.map((rule) => [
        JSON.stringify([rule.connector.trim().toLowerCase(), rule.tool.trim()]),
        rule.permission,
      ]),
    );
  const was = approvals(before);
  const now = approvals(after);
  for (const [key, permission] of now) {
    if (permission === "block" && was.get(key) !== "block") return true;
  }
  for (const [key, permission] of was) {
    if (permission !== "block" && !now.has(key)) return true;
  }
  return false;
}

function validItems<T>(schema: z.ZodType<T>, value: unknown, max: number): T[] {
  if (!Array.isArray(value)) return [];
  return value
    .flatMap((item) => {
      const parsed = schema.safeParse(item);
      return parsed.success ? [parsed.data] : [];
    })
    .slice(0, max);
}

/**
 * A stored choice, read leniently: what can't be read is left out (a
 * schedule it can't read is When asked, an unreadable Slack update none),
 * and lists past their limit keep their first entries.
 */
function readAgentSetupChoice(value: unknown): AgentSetupChoice | null {
  const strict = AgentSetupChoice.safeParse(value);
  if (strict.success) return strict.data;
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  const when = AgentSetupWhen.safeParse(raw.when);
  const updates = AgentSetupChoice.shape.updates.safeParse(raw.updates);
  const channel =
    typeof raw.updates === "object" &&
    raw.updates !== null &&
    typeof (raw.updates as { channel?: unknown }).channel === "string"
      ? (raw.updates as { channel: string }).channel.trim().slice(0, 81)
      : "";
  const lenient = AgentSetupChoice.safeParse({
    when: when.success ? when.data : { kind: "manual" },
    tools: [...new Set(validItems(AgentSetupTool, raw.tools, Number.MAX_SAFE_INTEGER))].slice(
      0,
      AGENT_SETUP_TOOLS_MAX,
    ),
    updates: updates.success ? updates.data : channel ? { channel } : null,
    repositories: validItems(AgentRepositoryInput, raw.repositories, AGENT_REPOSITORIES_MAX),
    scope:
      typeof raw.scope === "string"
        ? raw.scope.trim().slice(0, AGENT_SETUP_SCOPE_MAX_LENGTH) || null
        : null,
    approvals: validItems(AgentToolPermissionRule, raw.approvals, AGENT_SETUP_APPROVALS_MAX),
    posts: AgentSetupPosts.safeParse(raw.posts).data ?? null,
  });
  return lenient.success ? lenient.data : null;
}

function counter(value: unknown): number {
  return typeof value === "number" && Number.isSafeInteger(value) ? Math.max(0, value) : 0;
}

/** A plan as stored: trimmed, within its limit, null when empty or not plain text. */
function agentSetupPlanOf(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const plan = planLineBreaks(value).trim().slice(0, AGENT_SETUP_PLAN_MAX_LENGTH).trim();
  return plan && agentSetupPlanTextIssue(plan) === null ? plan : null;
}

/**
 * A chat's setup record from its metadata, or null when it has none this
 * release can read. A ready-made agent's record names its template; one
 * described in words keeps the words. Its choice is read leniently.
 */
export function agentSetupRecordOf(
  metadata: Record<string, unknown> | null | undefined,
): AgentSetupRecord | null {
  const raw = metadata?.[AGENT_SETUP_METADATA_KEY];
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  if (record.v !== 1) return null;
  const choice = readAgentSetupChoice(record.choice);
  if (!choice) return null;
  const revision = counter(record.revision);
  const templateKey =
    typeof record.templateKey === "string" && record.templateKey.trim()
      ? record.templateKey.trim()
      : null;
  const describe =
    typeof record.describe === "string" && record.describe.trim()
      ? record.describe.slice(0, AGENT_SETUP_DESCRIBE_MAX_LENGTH)
      : null;
  if (!templateKey && !describe) return null;
  return {
    templateKey,
    describe,
    choice,
    // Only a ready-made agent's Turn on adds a plan.
    plan: templateKey ? agentSetupPlanOf(record.plan) : null,
    revision,
    activatedRevision:
      typeof record.activatedRevision === "number" ? counter(record.activatedRevision) : null,
    agentAdded: record.agentAdded === true,
    triggerAdded: record.triggerAdded === true,
    triggerAttempt: counter(record.triggerAttempt),
    accessRemovedAt:
      typeof record.accessRemovedAt === "number" ? counter(record.accessRemovedAt) : null,
  };
}

/** A setup as the API returns it. */
export const AgentSetup = /* @__PURE__ */ defineSchema(() =>
  z.object({
    sessionId: z.string().uuid(),
    /** The ready-made agent it sets up, or null for one described in words. */
    templateKey: z.string().nullable(),
    describe: z.string().nullable(),
    choice: AgentSetupChoice,
    /** The plan the chat saved, which Turn on adds to the agent's Instructions; null for none. */
    plan: z.string().nullable().default(null),
    /** Bumped by every saved change; 0 is the choice the chat started with. */
    revision: z.number().int().nonnegative(),
    /**
     * Turn on fixed the choice: the agent and its trigger use it, and changes
     * now happen on the agent's page (a change here is refused).
     */
    active: z.boolean(),
    /**
     * The one agent this setup turns on. Fixed by the chat, so it is the same
     * before and after Turn on and from every view. Null for a setup
     * described in words, whose chat adds its agent itself.
     */
    agentId: z.string().uuid().nullable(),
    /** That agent exists now. */
    agentAdded: z.boolean(),
    /** Turn on added its trigger, even if someone removed the trigger since; it isn't added again. */
    triggerAdded: z.boolean(),
    /** Its trigger while it exists; null before Turn on adds it, after it is removed, and for When asked. */
    triggerTaskId: z.string().uuid().nullable(),
    /**
     * Its trigger is saved but its schedule isn't set up yet (registering, or
     * the scheduler unreachable or refusing it for now). The scheduler keeps
     * retrying.
     */
    triggerPending: z.boolean().default(false),
    /**
     * Its trigger is saved but the scheduler rejected its schedule as
     * written, so it won't run; it's retried only rarely. Changing its
     * schedule (on its page) tries it again at once.
     */
    triggerFailed: z.boolean().default(false),
  }),
);
export type AgentSetup = z.output<typeof AgentSetup>;

export const AgentSetupResponse = /* @__PURE__ */ defineSchema(() =>
  z.object({ setup: AgentSetup }),
);
export type AgentSetupResponse = z.output<typeof AgentSetupResponse>;

/** Save a changed choice or plan, at the revision the reader last saw. */
export const UpdateAgentSetupRequest = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      expectedRevision: z.number().int().nonnegative(),
      /**
       * The whole choice; left out, the stored choice stays. One without
       * `posts` keeps the stored value, so a client that predates it doesn't
       * clear it; null resets it.
       */
      choice: AgentSetupChoice.optional(),
      /**
       * The plan the chat saved, which Turn on adds to the agent's
       * Instructions (a ready-made setup's only). Left out, the stored plan
       * stays; null or empty clears it.
       */
      plan: agentSetupPlanText().nullable().optional(),
    })
    .strict(),
);
export type UpdateAgentSetupRequest = z.input<typeof UpdateAgentSetupRequest>;

/**
 * Turn a ready-made agent's setup on: add its agent (once) and, when given,
 * its trigger (once). `trigger` is an ordinary agent automation request the
 * client built from the stored choice; the server sets its agent, run mode
 * and id, adds the Slack update to its prompt and sets the bot destination.
 * Calling again with a trigger after one without adds the trigger then. The
 * first call fixes the choice at `expectedRevision`.
 * `plan` is the plan the person saw (left out: none); it must be the
 * setup's, or the call is refused as stale, so a view that doesn't show
 * the plan can't turn it on.
 */
export const ActivateAgentSetupRequest = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      expectedRevision: z.number().int().nonnegative(),
      /** Its agent's name instead of the ready-made one's, for example when a shared agent already has that name. */
      name: z.string().trim().min(1).max(AGENT_NAME_MAX_LENGTH).optional(),
      /** The plan the person saw when turning it on; left out or null when it showed none. */
      plan: agentSetupPlanText().nullable().optional(),
      trigger: z.record(z.string(), z.unknown()).nullable().optional(),
    })
    .strict(),
);
export type ActivateAgentSetupRequest = Omit<
  z.input<typeof ActivateAgentSetupRequest>,
  "trigger"
> & { trigger?: CreateScheduledTaskInput | null | undefined };

export const ActivateAgentSetupResponse = /* @__PURE__ */ defineSchema(() =>
  z.object({
    setup: AgentSetup,
    /** The agent, or null when it exists but the caller can no longer see it. */
    agent: Agent.nullable(),
    /** This call added it; false when an earlier call (or view) did. */
    agentCreated: z.boolean(),
    /** This call added its trigger. */
    triggerCreated: z.boolean(),
    /**
     * The agent is on, but its trigger couldn't be added: nothing was saved.
     * Turn on again retries, or add it on the agent's page. A trigger saved
     * whose schedule is still registering is not an error; see
     * `setup.triggerPending`.
     */
    triggerError: z.object({ message: z.string(), code: z.string().optional() }).nullable(),
  }),
);
export type ActivateAgentSetupResponse = z.output<typeof ActivateAgentSetupResponse>;
