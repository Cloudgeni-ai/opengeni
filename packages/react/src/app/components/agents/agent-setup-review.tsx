/**
 * What a guided setup chat shows under its messages (docs/agents.md,
 * "Guided setup"). First, a Connect card for each tool it uses that isn't
 * connected yet, the same card a chat shows when an agent asks to connect
 * one; once they're all connected the chat carries on, and "Continue
 * without" drops the rest from the choice. Then, for a ready-made agent, a
 * review: when it runs, what it uses and what it looks at, the approvals of
 * its template, and one Turn on. The choice lives on the server with the
 * chat (`/sessions/:id/agent-setup`), so every view and device shows the
 * same one. Turning it on asks the server to add the agent once for this
 * chat with exactly that choice (its tools, repositories, scope and
 * approvals; every other connection blocked) and its schedule; an event is
 * then added in the trigger dialog with every source, event and filter.
 * Change reopens the setup card with the choices kept, saves them and tells
 * the chat what changed.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { CalendarClockIcon, HandIcon, ZapIcon } from "lucide-react";
import { agentSetupRemovesAccess } from "@opengeni/contracts";
import type {
  AgentRepository,
  AgentTemplate,
  AgentTemplateTrigger,
  AgentToolPermission,
  SetupGuardrail,
} from "@opengeni/contracts";
import {
  OpenGeniApiError,
  type Agent,
  type AgentSetup,
  type Session,
  type SessionEvent,
} from "@opengeni/sdk";

import { newAutomationDraft } from "../../../components/automations/automation-model";
import type { AuthNeededItem } from "../../../timeline";
import { userErrorText } from "../../../ui/api-error";
import { Button } from "../../../ui/button";
import { Input } from "../../../ui/input";
import { CloudMark } from "../../../ui/cloud-marks";
import { LogoTile } from "../../../ui/logo-tile";
import { StatusBadge } from "../../../ui/status-badge";
import { Switch } from "../../../ui/switch";
import { useAppContext } from "../../app-context";
import { t } from "../../lib/console-text";
import { isPersonalWorkspace } from "../../lib/managed-self-context";
import { useNavigate } from "../../lib/navigation";
import { hasWorkspacePermission } from "../../lib/permissions";
import { invalidateSharedQueries } from "../../lib/shared-query";
import { toast } from "../../lib/toast";
import { PermissionSelect } from "../capabilities/connector-tool-permissions";
import { SessionCapabilityCard } from "../capabilities/session-capability-card";
import { withAgentRule } from "./agent-can-use";
import { AgentRepositoryPicker } from "./agent-repositories";
import { AgentSetupCard } from "./agent-setup-card";
import {
  AGENT_SETUP_CLOUD_NAMES,
  agentSetupCloudDefaults,
  agentSetupClouds,
  useAgentSetupClouds,
} from "./agent-setup-clouds";
import {
  AGENT_SETUP_GITHUB,
  AGENT_SETUP_METADATA_KEY,
  AGENT_SETUP_SLACK,
  agentSetupChoiceMessage,
  agentSetupDefaultCadence,
  agentSetupEvents,
  agentSetupKeptConnections,
  agentSetupOf,
  agentSetupPostsSentence,
  agentSetupRepositories,
  agentSetupEventIsWebhook,
  agentSetupScheduleSuggestion,
  agentSetupStartsOnAlerts,
  agentSetupTemplatePosts,
  agentSetupToConnect,
  agentSetupWhenSentence,
  namesList,
  parseAgentSetupChoice,
  type AgentSetupChoice,
  type AgentSetupEvent,
  type AgentSetupRecord,
  type AgentSetupTool,
} from "./agent-setup-model";
import { AGENT_SETUP_QUERY, useReadyMadeOffers, viewerTimeZone } from "./agent-setup-offers";
import { agentSetupUnusedConnections, useAgentSetupTools } from "./agent-setup-tools";
import { AgentTriggerDialog } from "./agent-trigger-dialog";
import { agentTriggerCreateRequest } from "./agent-trigger-model";

const WHEN_ICON = {
  manual: HandIcon,
  schedule: CalendarClockIcon,
  event: ZapIcon,
} as const;

function setupErrorCode(error: unknown): string | null {
  if (!(error instanceof OpenGeniApiError)) return null;
  const code = error.details?.code;
  return typeof code === "string" ? code : null;
}

/** A choice compared as the server keeps it, whatever order its fields came in. */
function setupChoiceKey(value: unknown): string {
  return JSON.stringify(parseAgentSetupChoice(value));
}

/** The setup changed in another view since this one read it. */
function isRevisionConflict(error: unknown): boolean {
  return setupErrorCode(error) === "agent_setup_revision_conflict";
}

/**
 * What to say when Turn on added the agent but not its trigger. The server
 * writes that reason for people; anything that reads like a raw API error
 * becomes the plain next step instead.
 */
export function agentSetupTriggerErrorText(triggerError: { message: string }): string {
  const text = triggerError.message.trim();
  return text && !/^(?:API|Opengeni API)\b|\bReference:/iu.test(text)
    ? text
    : "Add its trigger on its page.";
}

/** A scheduled run's own words; the server adds where it posts its Slack update. */
export function agentSetupRunPrompt(base: string): string {
  return base.trim() || "Do your job, and report what you found.";
}

/** The guardrails that apply to what it uses: those on its chosen tools. */
export function agentSetupGuardrails(
  template: Pick<AgentTemplate, "setup">,
  choice: AgentSetupChoice,
): SetupGuardrail[] {
  return (template.setup?.wontDoWithoutAsking ?? []).filter((guardrail) =>
    choice.tools.includes(guardrail.connector.trim().toLowerCase()),
  );
}

/** A guardrail's own key, so a choice made on it stays on it when the list changes. */
export function agentSetupGuardrailKey(guardrail: Pick<SetupGuardrail, "connector" | "tools">) {
  return `${guardrail.connector.trim().toLowerCase()}:${[...guardrail.tools].sort().join(",")}`;
}

/** A choice as the API takes it: the same fields, its cadence as a plain object. */
export function agentSetupChoiceRequest(choice: AgentSetupChoice) {
  return {
    ...choice,
    when:
      choice.when.kind === "schedule"
        ? { kind: "schedule" as const, cadence: { ...choice.when.cadence } }
        : choice.when,
  };
}

/** What a guardrail is set to in the choice: its own approval unless the review changed it. */
export function agentSetupApproval(
  choice: Pick<AgentSetupChoice, "approvals">,
  guardrail: Pick<SetupGuardrail, "connector" | "tools" | "permission">,
): AgentToolPermission {
  const connector = guardrail.connector.trim().toLowerCase();
  const tool = guardrail.tools[0];
  return (
    choice.approvals.find((rule) => rule.connector === connector && rule.tool === tool)
      ?.permission ?? guardrail.permission
  );
}

/** The choice with a guardrail set: a rule on each of its tools, none when it's back to its own. */
export function agentSetupWithApproval(
  choice: AgentSetupChoice,
  guardrail: Pick<SetupGuardrail, "connector" | "tools" | "permission">,
  permission: AgentToolPermission,
): AgentSetupChoice {
  const connector = guardrail.connector.trim().toLowerCase();
  let approvals = choice.approvals;
  for (const tool of guardrail.tools)
    approvals = withAgentRule(
      approvals,
      connector,
      tool,
      permission === guardrail.permission ? null : permission,
    );
  return { ...choice, approvals };
}

const APPROVAL_WORD: Record<AgentToolPermission, string> = {
  allow: "Allow",
  ask: "Ask first",
  block: "Block",
};

/** Each approval in the choice, for the chat: "Merge a pull request: Block." */
export function agentSetupApprovalsMessage(
  template: Pick<AgentTemplate, "setup"> | null,
  choice: AgentSetupChoice,
): string {
  const guardrails = template ? agentSetupGuardrails(template, choice) : [];
  if (guardrails.length === 0) return "";
  return ` Approvals: ${guardrails
    .map(
      (guardrail) => `${guardrail.text}: ${APPROVAL_WORD[agentSetupApproval(choice, guardrail)]}`,
    )
    .join("; ")}.`;
}

/**
 * What the chat hears after a save: the person's own words for it, if any
 * ("Changed: …", "Continue without …"), and, when a plan was cleared, a
 * request for one that fits the choice the server took, with each approval.
 */
export function agentSetupToldMessage(input: {
  said: string | null;
  rewrite: AgentSetupChoice | null;
  template: Pick<AgentTemplate, "setup"> | null;
  events: readonly AgentSetupEvent[];
  tools: readonly AgentSetupTool[];
}): string | null {
  const { said, rewrite } = input;
  if (!rewrite) return said;
  return `${said ?? `Changed: ${agentSetupChoiceMessage(rewrite, input.events, input.tools)}`}${agentSetupApprovalsMessage(
    input.template,
    rewrite,
  )} Update its plan to fit.`;
}

/** A view's save: what went wrong, if anything, and the choice the chat's plan must now fit. */
type AgentSetupSaved = { error: unknown; rewrite: AgentSetupChoice | null };

/** The Connect card a chat shows for one tool, as if its agent had asked for it. */
export function agentSetupConnectItem(input: {
  tool: AgentSetupTool;
  capabilityId: string;
  kind: NonNullable<AuthNeededItem["capability"]>["kind"];
  source: NonNullable<AuthNeededItem["capability"]>["source"];
  rationale: string;
  occurredAt: string;
}): AuthNeededItem {
  return {
    kind: "auth-needed",
    id: `agent-setup:${input.tool.key}`,
    turnId: null,
    serverId: null,
    source: "capability",
    providerDomain: input.tool.key,
    connectionId: null,
    reason: null,
    scopes: [],
    resource: null,
    toolName: null,
    authorizationUrl: null,
    capability: {
      id: input.capabilityId,
      name: input.tool.name,
      kind: input.kind,
      source: input.source,
      action: "connect",
      rationale: input.rationale,
      requiredVariables: [],
    },
    occurredAt: input.occurredAt,
  };
}

/** The choice without the tools it goes on without; Slack updates stop when Slack is dropped. */
export function agentSetupWithout(choice: AgentSetupChoice, dropped: readonly string[]) {
  return {
    ...choice,
    tools: choice.tools.filter((key) => !dropped.includes(key)),
    updates: dropped.includes(AGENT_SETUP_SLACK) ? null : choice.updates,
    repositories: dropped.includes(AGENT_SETUP_GITHUB) ? [] : choice.repositories,
  } satisfies AgentSetupChoice;
}

/** How people reach it, or where it also posts; empty when there's nothing to add. */
function runsDetail(choice: AgentSetupChoice): string {
  if (choice.when.kind === "manual") return "Ask in its chat, or mention it in any chat.";
  return choice.updates ? `Also posts to ${choice.updates.channel} in Slack.` : "";
}

function whenDetail(choice: AgentSetupChoice, events: readonly AgentSetupEvent[]): string {
  const reports = runsDetail(choice);
  if (choice.when.kind === "event") {
    const key = choice.when.key;
    const event = events.find((entry) => entry.key === key);
    // Its trigger is set up in the next step, which turns it on.
    const confirm = agentSetupEventIsWebhook(event)
      ? "You get its webhook URL in the next step."
      : event?.suggestion
        ? "You confirm the event's details in the next step."
        : "You pick its source, event and filters in the next step.";
    return [reports, confirm].filter(Boolean).join(" ");
  }
  return reports;
}

type SetupSession = Pick<
  Session,
  "id" | "workspaceId" | "status" | "metadata" | "createdBy" | "createdAt"
>;

export default function AgentSetupReview({
  session,
  events,
  onSend,
}: {
  session: SetupSession;
  events: readonly Pick<SessionEvent, "type">[];
  /** Sends a message in this chat; resolves an error to show, or null. */
  onSend: (text: string) => Promise<string | null>;
}) {
  const { accessContext } = useAppContext();
  const record = agentSetupOf(session);
  const subjectId = accessContext?.subjectId ?? null;
  // Only the person who started the setup finishes it.
  if (!record || subjectId === null || session.createdBy.subjectId !== subjectId) return null;
  return <AgentSetupChatParts session={session} events={events} onSend={onSend} record={record} />;
}

function AgentSetupChatParts({
  session,
  events,
  onSend,
  record,
}: {
  session: SetupSession;
  events: readonly Pick<SessionEvent, "type">[];
  onSend: (text: string) => Promise<string | null>;
  record: AgentSetupRecord;
}) {
  const context = useAppContext();
  const { client } = context;
  const workspaceId = session.workspaceId;
  const templateKey = "templateKey" in record ? record.templateKey : null;
  const offers = useReadyMadeOffers(workspaceId, templateKey !== null);
  const template = templateKey
    ? (offers.templates?.find((entry) => entry.key === templateKey) ?? null)
    : null;
  const tools = useAgentSetupTools(workspaceId, template);
  // As the setup page: no Slack channel events in a Personal workspace.
  const slackChannels = !isPersonalWorkspace(
    context.workspaces?.find((row) => row.id === workspaceId) ?? null,
    context.managedSelfContext,
  );
  const agentEvents = useMemo(
    () => agentSetupEvents(template, undefined, { slackChannels }),
    [slackChannels, template],
  );
  // The server keeps the choice with the chat. Another tab or device can
  // change it or turn it on without a chat event, so it is read again when
  // this window comes back into view; a stale save still gets a 409.
  const setupKey = JSON.stringify(session.metadata?.[AGENT_SETUP_METADATA_KEY] ?? null);
  const [setup, setSetup] = useState<AgentSetup | null | undefined>(undefined);
  // The setup at each revision this view has seen, so a conflict from the
  // chat saving its plan alone (the same choice at a newer revision) shows,
  // and a save is judged against the choice it replaces.
  const setupAt = useRef(new Map<number, AgentSetup>());
  const keep = useCallback((next: AgentSetup) => {
    setupAt.current.set(next.revision, next);
    setSetup((current) => (current && current.revision > next.revision ? current : next));
  }, []);
  const refetch = useCallback(
    () => client.getAgentSetup(workspaceId, session.id).then(keep),
    [client, keep, session.id, workspaceId],
  );
  useEffect(() => {
    let live = true;
    client.getAgentSetup(workspaceId, session.id).then(
      (next) => live && keep(next),
      () => live && setSetup((current) => current ?? null),
    );
    return () => {
      live = false;
    };
  }, [client, keep, session.id, setupKey, workspaceId]);
  useEffect(() => {
    const reread = () => {
      if (document.visibilityState === "visible") void refetch().catch(() => undefined);
    };
    window.addEventListener("focus", reread);
    document.addEventListener("visibilitychange", reread);
    return () => {
      window.removeEventListener("focus", reread);
      document.removeEventListener("visibilitychange", reread);
    };
  }, [refetch]);
  // A change made here shows at once, until the server's answer replaces it.
  const [pending, setPending] = useState<AgentSetupChoice | null>(null);
  const choice = pending ?? (setup ? parseAgentSetupChoice(setup.choice) : null) ?? record.choice;
  // This view's saves run one after another, and each (and Turn on) builds on
  // the revision this view's own last save returned: a save started as a
  // field is left never races the next one or Turn on, while a change from
  // another view still reads as a conflict.
  const saves = useRef<Promise<void>>(Promise.resolve());
  // The newest save this view queued. Turn on may reset the chain above
  // after a failure; the save it stopped on still settles as the newest.
  const newestSave = useRef<Promise<void> | null>(null);
  const savedFrom = useRef(new Map<number, number>());
  const ownRevision = useCallback((base: number) => {
    let revision = base;
    for (let next = savedFrom.current.get(revision); next !== undefined;) {
      revision = next;
      next = savedFrom.current.get(revision);
    }
    return revision;
  }, []);
  // A save of this view cleared a plan: the chat is asked for one that fits
  // once this view's saves settle, from the choice the server took last.
  const rewriteOwed = useRef(false);
  const saveChoice = useCallback(
    async (next: AgentSetupChoice): Promise<AgentSetupSaved> => {
      if (!setup) {
        return {
          error: new Error("This setup isn't ready yet. Try again in a moment."),
          rewrite: null,
        };
      }
      const base = setup.revision;
      setPending(next);
      // A change that takes access away from the choice it replaces (the
      // last one the server took, not the one shown when it was made: an
      // earlier save may have failed) clears any plan that may count on it.
      const put = async (from: AgentSetup, expectedRevision: number) => {
        const before = parseAgentSetupChoice(from.choice);
        const clearPlan = !before || agentSetupRemovesAccess(before, next);
        const saved = await client.updateAgentSetup(workspaceId, session.id, {
          expectedRevision,
          choice: agentSetupChoiceRequest(next),
          ...(clearPlan ? { plan: null } : {}),
        });
        // The plan it replaced, or one the chat saved meanwhile (the retry below).
        if (clearPlan && from.plan) rewriteOwed.current = true;
        return saved;
      };
      const run = saves.current
        .catch(() => undefined)
        .then(async () => {
          const expectedRevision = ownRevision(base);
          const seen = setupAt.current.get(expectedRevision);
          let saved: AgentSetup;
          try {
            saved = await put(seen ?? setup, expectedRevision);
          } catch (error) {
            // The chat saving its plan meanwhile changes only the plan: this
            // change goes on top of it, once. The new plan shows, and Turn
            // on approves only the plan it shows.
            if (!isRevisionConflict(error)) throw error;
            const latest = await client.getAgentSetup(workspaceId, session.id).catch(() => null);
            if (
              !latest ||
              latest.active ||
              JSON.stringify(seen?.choice) !== JSON.stringify(latest.choice)
            )
              throw error;
            keep(latest);
            saved = await put(latest, latest.revision);
            savedFrom.current.set(latest.revision, saved.revision);
          }
          if (saved.revision !== expectedRevision) {
            savedFrom.current.set(expectedRevision, saved.revision);
          }
          keep(saved);
        });
      saves.current = run;
      newestSave.current = run;
      let error: unknown = null;
      try {
        await run;
      } catch (failure) {
        error = failure;
        if (isRevisionConflict(failure)) {
          await refetch().catch(() => undefined);
          error = new Error("It changed in another view. This shows the latest now.", {
            cause: failure,
          });
        }
        if (setupErrorCode(failure) === "agent_setup_already_on") {
          await refetch().catch(() => undefined);
          error = new Error("It's on now. Change it on its page.", { cause: failure });
        }
      } finally {
        // A later save still on its way keeps showing its own change.
        if (newestSave.current === run) setPending(null);
      }
      // The last save to settle, even one that failed, asks for the plan,
      // from the newest choice the server took (never one still on its way).
      if (newestSave.current !== run || !rewriteOwed.current) return { error, rewrite: null };
      rewriteOwed.current = false;
      let newest: AgentSetup | null = null;
      for (const seen of setupAt.current.values()) {
        if (!newest || seen.revision > newest.revision) newest = seen;
      }
      const rewrite = newest && !newest.active ? parseAgentSetupChoice(newest.choice) : null;
      return { error, rewrite };
    },
    [client, keep, ownRevision, refetch, session.id, setup, workspaceId],
  );
  /**
   * Waits for this view's saves, then gives the revision Turn on should name.
   * A save that failed stops it (once): the person sees why, and their edit.
   */
  const settledRevision = useCallback(
    async (base: number) => {
      const last = saves.current;
      try {
        await last;
      } catch (error) {
        if (saves.current === last) saves.current = Promise.resolve();
        throw error;
      }
      return ownRevision(base);
    },
    [ownRevision],
  );

  // Connecting the last missing tool tells the chat to carry on, as a
  // Connect card the chat asked for does: once, from the view where Connect
  // was used (another open view sees the same change and stays quiet), and
  // only when the chat can take a message (not while it waits on a question).
  // Going on without them doesn't.
  const missing = tools ? agentSetupToConnect(choice, tools) : null;
  const missingKey = missing?.map((tool) => tool.key).join(",") ?? null;
  const waiting = useRef<Map<string, string>>(new Map());
  const skipping = useRef(false);
  const connectingHere = useRef(false);
  const connected = useRef<string[]>([]);
  const telling = useRef(false);
  const [toldAttempt, setToldAttempt] = useState(0);
  useEffect(() => {
    if (missing === null) return;
    if (missing.length > 0) {
      for (const tool of missing) waiting.current.set(tool.key, tool.name);
      return;
    }
    if (waiting.current.size > 0) {
      if (connectingHere.current && !skipping.current) {
        connected.current = [...new Set([...connected.current, ...waiting.current.values()])];
      }
      waiting.current = new Map();
      connectingHere.current = false;
    }
    const names = connected.current;
    if (names.length === 0 || telling.current || session.status === "requires_action") return;
    telling.current = true;
    void onSend(`Connected ${namesList(names)}.`)
      .then((error) => {
        if (error) {
          toast.error("Couldn't tell the chat", { description: error });
          return;
        }
        connected.current = connected.current.filter((entry) => !names.includes(entry));
      })
      .finally(() => {
        telling.current = false;
      });
    // oxlint-disable-next-line react-hooks/exhaustive-deps -- react when what's missing or the chat's state changes
  }, [missingKey, session.status, toldAttempt]);

  if (setup === undefined || !tools || !missing || (templateKey && !template)) return null;
  // Turned on already (here or in another view): the agent's page takes over.
  if (missing.length > 0 && !setup?.active) {
    return (
      <AgentSetupConnect
        session={session}
        onConnecting={() => {
          connectingHere.current = true;
          setToldAttempt((count) => count + 1);
        }}
        missing={missing}
        agentName={template?.name ?? "the agent"}
        onSkip={async (dropped) => {
          const without = agentSetupWithout(
            choice,
            dropped.map((tool) => tool.key),
          );
          // Saved first, so the chat's next turn sees what it goes without.
          // Any plan that counted on it goes too (even one the chat saved a
          // moment ago), and the chat is asked for one that fits.
          skipping.current = true;
          const saved = await saveChoice(without).finally(() => {
            skipping.current = false;
          });
          if (saved.error) {
            toast.error("Couldn't save the change", { description: userErrorText(saved.error) });
          }
          const text = agentSetupToldMessage({
            said: saved.error
              ? null
              : `Continue without ${namesList(dropped.map((tool) => tool.name))}.`,
            rewrite: saved.rewrite,
            template,
            events: agentEvents,
            tools,
          });
          if (!text) return;
          const error = await onSend(text);
          if (error) toast.error("Saved, but couldn't tell the chat", { description: error });
        }}
      />
    );
  }
  // A described agent is confirmed in the chat itself (the agents Skill).
  if (!template) return null;
  return (
    <AgentSetupReviewBody
      session={session}
      events={events}
      onSend={onSend}
      template={template}
      tools={tools}
      agentEvents={agentEvents}
      choice={choice}
      setup={setup}
      onSetup={keep}
      saveChoice={saveChoice}
      settledRevision={settledRevision}
    />
  );
}

/**
 * A Connect card for each tool it uses that isn't connected. When the last
 * one connects here, the chat carries on; Continue without goes on without
 * the rest.
 */
function AgentSetupConnect({
  session,
  missing,
  agentName,
  onSkip,
  onConnecting,
}: {
  session: SetupSession;
  /** Connect was used here (this view tells the chat once it connects). */
  onConnecting: () => void;
  missing: readonly AgentSetupTool[];
  agentName: string;
  onSkip: (dropped: AgentSetupTool[]) => Promise<void>;
}) {
  const context = useAppContext();
  const [busy, setBusy] = useState(false);
  const catalog = context.workspaceCapabilityCatalog;
  const cards = missing.flatMap((tool) => {
    if (!tool.capabilityId) return [];
    const item = catalog.find((entry) => entry.id === tool.capabilityId);
    return [
      agentSetupConnectItem({
        tool,
        capabilityId: tool.capabilityId,
        kind: item?.kind ?? "api",
        source: item?.source ?? "built_in",
        rationale: tool.why ?? `${agentName} uses ${tool.name}.`,
        occurredAt: session.createdAt,
      }),
    ];
  });
  const unavailable = missing.filter((tool) => !tool.capabilityId);
  return (
    <section
      aria-label="Connect what it uses"
      data-agent-setup-connect={missing.length}
      className="mb-1 flex max-w-[540px] flex-col gap-2"
    >
      {cards.map((item) => (
        // oxlint-disable-next-line jsx-a11y/no-static-element-interactions, jsx-a11y/click-events-have-key-events -- notes a Connect used inside; the card's own button is the control
        <div key={item.id} onClickCapture={onConnecting}>
          <SessionCapabilityCard
            item={item}
            workspaceId={session.workspaceId}
            sessionId={session.id}
          />
        </div>
      ))}
      {unavailable.length > 0 ? (
        <p className="m-0 text-xs leading-[18px] text-og-fg-muted">
          {namesList(unavailable.map((tool) => tool.name))} can't be connected here.
        </p>
      ) : null}
      <div className="flex justify-end">
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="pointer-coarse:h-11"
          data-agent-setup-skip=""
          disabled={busy}
          onClick={() => {
            setBusy(true);
            void onSkip([...missing]).finally(() => setBusy(false));
          }}
        >
          Continue without {namesList(missing.map((tool) => tool.name))}
        </Button>
      </div>
    </section>
  );
}

function AgentSetupReviewBody({
  session,
  events,
  onSend,
  template,
  tools,
  agentEvents,
  choice,
  setup,
  onSetup,
  saveChoice,
  settledRevision,
}: {
  session: SetupSession;
  events: readonly Pick<SessionEvent, "type">[];
  onSend: (text: string) => Promise<string | null>;
  template: AgentTemplate;
  tools: readonly AgentSetupTool[];
  agentEvents: readonly AgentSetupEvent[];
  choice: AgentSetupChoice;
  /** The server's setup for this chat; null when it couldn't be read. */
  setup: AgentSetup | null;
  onSetup: (next: AgentSetup) => void;
  saveChoice: (next: AgentSetupChoice) => Promise<AgentSetupSaved>;
  settledRevision: (base: number) => Promise<number>;
}) {
  const context = useAppContext();
  const { client, accessContext } = context;
  const navigate = useNavigate();
  const workspaceId = session.workspaceId;
  const [editing, setEditing] = useState(false);
  const [sending, setSending] = useState(false);
  const [busy, setBusy] = useState(false);
  // Set when its name is taken where people ask agents by name (Slack):
  // the person picks another, and Turn on uses it.
  const [nameIssue, setNameIssue] = useState<string | null>(null);
  const [nameDraft, setNameDraft] = useState("");
  const [addedName, setAddedName] = useState<string | null>(null);
  // What turning it on did, in this view; null when it was found already added.
  const [outcome, setOutcome] = useState<"on" | "no_trigger" | null>(null);
  // A new schedule can also run once right away, only when the person asks.
  const [runNow, setRunNow] = useState(false);
  const [firstRun, setFirstRun] = useState<"started" | "failed" | null>(null);
  // Its trigger was refused as written (validation_failed): adding it again
  // here would send the same one, so it's changed and added on its page.
  const [triggerInvalid, setTriggerInvalid] = useState(false);
  // Set for the whole of one Turn on, so a second press before it renders starts nothing.
  const turning = useRef(false);
  // The trigger dialog: for a new event setup, the step before anything is
  // added (`turnsOn`: its Turn on adds the agent and the trigger together,
  // with the plan shown); for an added agent, its trigger only.
  const [pendingTrigger, setPendingTrigger] = useState<{
    agent: Pick<Agent, "id" | "name" | "visibility" | "repositories">;
    suggestion: AgentTemplateTrigger | null;
    /**
     * The plan and revision the review showed when the step opened: Turn on
     * names exactly these, so a change from another view meanwhile is refused
     * rather than paired with these picks.
     */
    turnsOn: { plan: string | null; revision: number } | null;
    /**
     * Kept closed after a refused Turn on (its plan changed): reopening it
     * for the same choice keeps its picks; a changed choice starts again.
     */
    hidden?: boolean;
    choiceKey?: string;
  } | null>(null);
  // The dialog also closes after it saves; that close isn't a cancel.
  const triggerSaved = useRef(false);
  // The setup as last read, for a save the trigger dialog makes later.
  const setupRef = useRef(setup);
  useEffect(() => {
    setupRef.current = setup;
  }, [setup]);
  const canAdd = hasWorkspacePermission(accessContext, workspaceId, "sessions:create");
  // Adding its schedule later, from the card under the chat, needs both.
  const canAddSchedule =
    canAdd && hasWorkspacePermission(accessContext, workspaceId, "scheduled_tasks:manage");
  // Running it now adds its schedule and starts a run: both need their permissions.
  const canRunNow =
    canAdd &&
    hasWorkspacePermission(accessContext, workspaceId, "scheduled_tasks:manage") &&
    hasWorkspacePermission(accessContext, workspaceId, "scheduled_tasks:run");
  const eventsEnabled = context.clientConfig?.eventTriggers?.enabled === true;
  // The clouds its job reads from, through the workspace's default identity for each.
  const jobClouds = agentSetupClouds(template);
  const cloudState = useAgentSetupClouds(workspaceId, jobClouds.length > 0);
  const usedClouds =
    cloudState.personal || cloudState.identities === null
      ? []
      : agentSetupCloudDefaults(cloudState.identities, jobClouds).flatMap((entry) =>
          entry.identity ? [{ cloud: entry.cloud, identity: entry.identity }] : [],
        );
  const timeZone = viewerTimeZone();
  const defaultCadence = useMemo(
    () => agentSetupDefaultCadence(template, timeZone),
    [template, timeZone],
  );
  const name = template.name;

  const finishedTurn = events.some((event) => event.type === "turn.completed");
  const agentId = setup?.agentAdded ? setup.agentId : null;
  // An event's trigger not added yet (dialog closed, a source added first,
  // a reload): open the dialog again; it still saves through the setup once.
  const reopenTrigger = async (id: string) => {
    setBusy(true);
    try {
      const agent = await client.getAgent(workspaceId, id);
      const key = choice.when.kind === "event" ? choice.when.key : null;
      const event = agentEvents.find((entry) => entry.key === key);
      triggerSaved.current = false;
      setOutcome(null);
      setPendingTrigger({ agent, suggestion: event?.suggestion ?? null, turnsOn: null });
    } catch (error) {
      toast.error("Couldn't open its trigger", { description: userErrorText(error) });
    } finally {
      setBusy(false);
    }
  };

  const openAgent = (id: string) =>
    void navigate({
      to: "/workspaces/$workspaceId/agents/$agentId",
      params: { workspaceId, agentId: id },
    });

  /** A schedule's trigger as the setup adds it (the Slack update line is the server's). */
  const scheduleTrigger = (setupAgentId: string) =>
    choice.when.kind === "schedule"
      ? agentTriggerCreateRequest(t, {
          agent: { id: setupAgentId, name, visibility: "workspace" },
          suggestion: { name: agentSetupWhenSentence(choice.when, agentEvents) },
          draft: {
            ...newAutomationDraft({ cadence: choice.when.cadence }),
            instructions: agentSetupRunPrompt(
              agentSetupScheduleSuggestion(template)?.instructions ?? "",
            ),
          },
          sources: [],
          now: new Date(),
        })
      : null;

  // Declared before the card under the chat returns, which calls it too.
  const finish = async (result: "on" | "no_trigger") => {
    setOutcome(result);
    await invalidateSharedQueries(client, [AGENT_SETUP_QUERY]);
  };

  /** The first run asked for at Turn on, once (the same id never starts a second). */
  const startFirstRun = async (taskId: string | null) => {
    try {
      if (!taskId) throw new Error("Its schedule wasn't found. Run it from its page.");
      await client.triggerScheduledTask(workspaceId, taskId, {
        triggerId: `agent-setup-first-run:${session.id}`,
      });
      setFirstRun("started");
    } catch (error) {
      setFirstRun("failed");
      toast.error(`${name} is on, but its first run didn't start`, {
        description: userErrorText(error),
      });
    }
  };

  // A saved trigger whose schedule is still being set up (the scheduler
  // retries): read the setup again, backing off, until it is.
  const settling = !!setup?.triggerTaskId && setup.triggerPending;
  useEffect(() => {
    if (!settling) return;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const read = (delay: number) => {
      timer = setTimeout(() => {
        void client
          .getAgentSetup(workspaceId, session.id)
          .then((latest) => {
            if (stopped) return;
            onSetup(latest);
            if (latest.triggerPending) read(Math.min(delay * 2, 60_000));
          })
          .catch(() => {
            if (!stopped) read(Math.min(delay * 2, 60_000));
          });
      }, delay);
    };
    read(3_000);
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, [settling, client, workspaceId, session.id, onSetup]);

  /**
   * Add its trigger, for a schedule: through the setup, which adds one
   * trigger whichever window asks and starts no run. An event's opens its
   * dialog instead (reopenTrigger).
   */
  const addScheduleTrigger = async () => {
    if (busy || turning.current) return;
    turning.current = true;
    setBusy(true);
    try {
      const latest = await client.getAgentSetup(workspaceId, session.id);
      onSetup(latest);
      if (latest.triggerTaskId || !latest.agentAdded || !latest.agentId) {
        setOutcome(latest.triggerTaskId ? "on" : null);
        return;
      }
      const trigger = scheduleTrigger(latest.agentId);
      if (!trigger) return;
      const activated = await client.activateAgentSetup(workspaceId, session.id, {
        expectedRevision: latest.revision,
        trigger,
      });
      onSetup(activated.setup);
      if (activated.triggerError) {
        if (activated.triggerError.code === "validation_failed") setTriggerInvalid(true);
        toast.error(`${name}'s trigger isn't on yet`, {
          description: agentSetupTriggerErrorText(activated.triggerError),
        });
        setOutcome("no_trigger");
        return;
      }
      await finish(activated.setup.triggerTaskId ? "on" : "no_trigger");
    } catch (error) {
      toast.error(`Couldn't add ${name}'s trigger`, { description: userErrorText(error) });
    } finally {
      turning.current = false;
      setBusy(false);
    }
  };

  // A trigger step kept closed after a refused Turn on counts as closed.
  const triggerOpen = !!pendingTrigger && !pendingTrigger.hidden;
  if (agentId && !triggerOpen) {
    const shown = addedName ?? name;
    // This view's own result until a trigger was added; from then the
    // server's record wins both ways: one another view added shows as on,
    // and one removed on its page no longer does.
    const own = setup?.triggerAdded ? null : outcome;
    const shownOutcome =
      own ??
      (setup?.triggerTaskId && setup.triggerFailed
        ? "schedule_failed"
        : choice.when.kind === "manual" || setup?.triggerTaskId
          ? "on"
          : setup?.triggerAdded
            ? null
            : "no_trigger");
    const title =
      shownOutcome === "on"
        ? choice.when.kind === "manual"
          ? `${shown} is ready.`
          : `${shown} is on.`
        : `${shown} is added.`;
    // An event's trigger opens its dialog again; a schedule's is added
    // through the setup, which adds one whichever window asks.
    const addTrigger =
      shownOutcome === "no_trigger" &&
      !triggerInvalid &&
      (choice.when.kind === "event" ? canAdd : canAddSchedule);
    const detail =
      shownOutcome === "on"
        ? [
            `${agentSetupWhenSentence(choice.when, agentEvents)}.`,
            runsDetail(choice),
            settling ? "Its schedule is still being set up; that's retried automatically." : "",
            firstRun === "started"
              ? "Its first run has started."
              : firstRun === "failed"
                ? "Its first run didn't start; run it from its page."
                : "",
          ]
            .filter(Boolean)
            .join(" ")
        : shownOutcome === "no_trigger"
          ? addTrigger
            ? "Its trigger isn't on yet."
            : "Its trigger isn't on yet. Add it on its page."
          : shownOutcome === "schedule_failed"
            ? "Its schedule couldn't be set up. Change it on its page."
            : "Its page shows when it runs and what it can use.";
    return (
      <section
        aria-label={title}
        data-agent-setup-done=""
        className="mb-1 flex flex-wrap items-center gap-3 rounded-[14px] border border-og-border bg-og-surface-1 px-4 py-3"
      >
        <div className="min-w-0 flex-1 basis-56">
          <h2 className="m-0 text-sm font-medium text-og-fg">{title}</h2>
          <p className="m-0 text-xs leading-[18px] text-og-fg-muted">{detail}</p>
        </div>
        {addTrigger ? (
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="pointer-coarse:h-11"
            data-agent-setup-add-trigger=""
            disabled={busy}
            onClick={() =>
              void (choice.when.kind === "event" ? reopenTrigger(agentId) : addScheduleTrigger())
            }
          >
            Add its trigger
          </Button>
        ) : null}
        <Button
          type="button"
          variant="outline"
          size="sm"
          className="pointer-coarse:h-11"
          onClick={() => openAgent(agentId)}
          aria-label={`Open ${shown}`}
          data-agent-setup-open=""
        >
          Open
        </Button>
      </section>
    );
  }
  if (setup?.active && !setup.agentAdded && !triggerOpen) {
    // Turned on, then its agent was deleted: nothing here can bring it back.
    return (
      <section
        aria-label={`${name} was removed`}
        data-agent-setup-removed=""
        className="mb-1 rounded-[14px] border border-og-border bg-og-surface-1 px-4 py-3"
      >
        <h2 className="m-0 text-sm font-medium text-og-fg">{name} was removed.</h2>
        <p className="m-0 text-xs leading-[18px] text-og-fg-muted">
          To use it again, set it up from Agents.
        </p>
      </section>
    );
  }
  // The review waits for the chat to finish its turn, so it never sits over a question.
  if (session.status !== "idle" || !finishedTurn) return null;

  if (editing) {
    return (
      <div className="mb-1" data-agent-setup-change="">
        <AgentSetupCard
          workspaceId={workspaceId}
          agentName={name}
          initial={choice}
          events={agentEvents}
          eventsEnabled={eventsEnabled}
          tools={tools}
          defaultCadence={defaultCadence}
          startsOnAlerts={agentSetupStartsOnAlerts(template)}
          postsDefault={agentSetupTemplatePosts(template)}
          suggested={(template.setup?.connections ?? []).map((connection) =>
            connection.provider.trim().toLowerCase(),
          )}
          sources={template.setup?.sources}
          busy={sending}
          footer={
            <button
              type="button"
              className="text-xs text-og-fg-muted underline-offset-2 hover:text-og-fg hover:underline"
              onClick={() => setEditing(false)}
            >
              Cancel
            </button>
          }
          onContinue={(next) => {
            if (sending) return;
            setSending(true);
            void changeChoice(next).finally(() => setSending(false));
          }}
        />
      </div>
    );
  }

  const kept = agentSetupKeptConnections(choice);
  const unused = agentSetupUnusedConnections(context.workspaceCapabilityCatalog, kept);
  const guardrails = agentSetupGuardrails(template, choice);
  const repositories = agentSetupRepositories(choice);
  const toolOf = (key: string): AgentSetupTool =>
    tools.find((tool) => tool.key === key) ?? {
      key,
      name: key === AGENT_SETUP_SLACK ? "Slack" : key,
      logo: null,
      why: null,
      connected: false,
    };
  const WhenIcon = WHEN_ICON[choice.when.kind];

  /**
   * Saves a change and tells the chat, with the whole choice. A plan that
   * counted on something taken away is cleared in the same save, so it can't
   * be turned on, and once this view's saves settle the chat is asked for one
   * that fits, with each approval. A quiet change says nothing else.
   */
  async function saveAndTell(
    next: AgentSetupChoice,
    what: string,
    {
      note = "",
      onSaved,
      quiet = false,
    }: { note?: string; onSaved?: () => void; quiet?: boolean } = {},
  ) {
    // Any plan, even one the chat saved a moment ago, goes with the access.
    const saved = await saveChoice(next);
    if (saved.error) {
      toast.error(`Couldn't save ${what}`, { description: userErrorText(saved.error) });
    } else {
      onSaved?.();
    }
    const text = agentSetupToldMessage({
      said:
        saved.error || quiet
          ? null
          : `Changed: ${agentSetupChoiceMessage(next, agentEvents, tools)}${note}`,
      rewrite: saved.rewrite,
      template,
      events: agentEvents,
      tools,
    });
    if (!text) return;
    const error = await onSend(text);
    if (error) toast.error("Saved, but couldn't tell the chat", { description: error });
  }

  // The card closes once its change is saved; the chat hears of it after.
  function changeChoice(next: AgentSetupChoice) {
    return saveAndTell(next, "the change", { onSaved: () => setEditing(false) });
  }

  // A change made in the review (a repository, an approval) just saves.
  // One that clears a plan that may count on it asks the chat for one that fits.
  const save = (next: AgentSetupChoice, what: string) =>
    void saveAndTell(next, what, { quiet: true });
  const saveRepositories = (next: AgentRepository[]) =>
    save({ ...choice, repositories: next }, "the repositories");

  /**
   * A Turn on the server refused before adding anything: a change from
   * another view (shown, with its plan) or a name taken in Slack (asked
   * for) is handled here. Its agent removed, or anything else, is thrown.
   */
  const refused = async (error: unknown, shownPlan: string | null) => {
    if (isRevisionConflict(error)) {
      // Changed in another view: show that before turning anything on.
      const latest = await client.getAgentSetup(workspaceId, session.id).catch(() => null);
      if (latest) onSetup(latest);
      if (latest && (latest.plan ?? null) !== shownPlan) {
        toast.error(`${name}'s plan changed`, {
          description: "Check its plan, then turn it on.",
        });
      } else {
        toast.error(`${name} changed in another view`, {
          description: "Check the review, then turn it on.",
        });
      }
      return;
    }
    const code = setupErrorCode(error);
    if (code === "agent_slack_name_taken" || code === "agent_slack_name_invalid") {
      setNameIssue(userErrorText(error));
      setNameDraft((current) => current || name);
      return;
    }
    if (code === "agent_setup_agent_removed") {
      const latest = await client.getAgentSetup(workspaceId, session.id).catch(() => null);
      if (latest) onSetup(latest);
      throw new Error(`${name} was removed after it was turned on. Set it up again from Agents.`, {
        cause: error,
      });
    }
    throw error;
  };

  /** The name Turn on gives it: the ready-made one, or another when Slack has that one. */
  const nameToGive = () => (nameIssue !== null && nameDraft.trim() ? nameDraft.trim() : null);

  const turnOn = async () => {
    const setupAgentId = setup?.agentId;
    if (busy || turning.current || !setup || !setupAgentId) return;
    // The plan shown above the review is the one Turn on approves; the
    // server refuses it if the chat saved a different one since.
    const shownPlan = setup.plan ?? null;
    turning.current = true;
    setBusy(true);
    try {
      // A change still saving (repositories, an approval) goes first; if it
      // couldn't be saved, nothing is turned on.
      let expectedRevision: number;
      try {
        expectedRevision = await settledRevision(setup.revision);
      } catch {
        // This message reports the failure, so it doesn't stop the next
        // press too: that one tries the save again.
        await settledRevision(setup.revision).catch(() => undefined);
        toast.error(`${name} isn't on yet`, {
          description: "A change couldn't be saved. Check the review, then turn it on.",
        });
        return;
      }
      const when = choice.when;
      if (when.kind === "event") {
        // An event is set up first, in the trigger dialog (its source, event
        // type, filters and webhook); the dialog's Turn on adds the agent and
        // the trigger together, with the plan shown here. Closing it adds nothing.
        const choiceKey = setupChoiceKey(choice);
        triggerSaved.current = false;
        if (
          pendingTrigger?.hidden &&
          pendingTrigger.turnsOn &&
          pendingTrigger.choiceKey === choiceKey
        ) {
          // Refused only for its plan, which the review now shows: the same
          // picks again, approving that plan.
          setPendingTrigger({
            ...pendingTrigger,
            agent: { ...pendingTrigger.agent, name: nameToGive() ?? name },
            turnsOn: { plan: shownPlan, revision: expectedRevision },
            hidden: false,
          });
          return;
        }
        const event = agentEvents.find((entry) => entry.key === when.key);
        setPendingTrigger({
          agent: {
            id: setupAgentId,
            name: nameToGive() ?? name,
            visibility: "workspace",
            repositories: agentSetupRepositories(choice),
          },
          suggestion: event?.suggestion ?? null,
          turnsOn: { plan: shownPlan, revision: expectedRevision },
          choiceKey,
        });
        return;
      }
      // The server adds the agent once for this chat, with exactly the
      // choice it keeps, and its schedule (the Slack update line is the
      // server's to add). A second click, tab or device gets the same agent
      // back and adds nothing again.
      const trigger = scheduleTrigger(setupAgentId);
      let activated;
      try {
        activated = await client.activateAgentSetup(workspaceId, session.id, {
          expectedRevision,
          ...(nameToGive() ? { name: nameToGive()! } : {}),
          ...(shownPlan !== null ? { plan: shownPlan } : {}),
          trigger,
        });
      } catch (error) {
        await refused(error, shownPlan);
        return;
      }
      const agent = activated.agent;
      if (agent) setAddedName(agent.name);
      if (activated.triggerError) {
        // The agent is added; only its trigger failed, which its page can add later.
        const reason = agentSetupTriggerErrorText(activated.triggerError);
        if (activated.triggerError.code === "validation_failed") setTriggerInvalid(true);
        toast.error(`Added ${name}, but couldn't turn on its trigger`, { description: reason });
        onSetup(activated.setup);
        await finish("no_trigger");
        return;
      }
      onSetup(activated.setup);
      const taskId = activated.setup.triggerTaskId;
      // A schedule the scheduler can't accept isn't run: it's changed on its page first.
      if (when.kind === "schedule" && runNow && canRunNow && !activated.setup.triggerFailed) {
        // Asked for: one run now, even while its schedule is still being set up.
        await startFirstRun(taskId);
      }
      await finish("on");
    } catch (error) {
      toast.error(`Couldn't turn on ${name}`, { description: userErrorText(error) });
    } finally {
      turning.current = false;
      setBusy(false);
    }
  };

  const usesGitHub = choice.tools.includes(AGENT_SETUP_GITHUB);
  const slack = toolOf(AGENT_SETUP_SLACK);
  const plan = setup?.plan ?? null;
  // A scope an older setup saved still applies at Turn on: it shows with the
  // plan, where it can be removed before turning it on.
  const scope = choice.scope;
  return (
    <>
      {plan || scope ? (
        <section aria-label="Its plan" data-review-plan="" className="mb-3 px-1">
          <h2 className="m-0 text-xs font-medium text-og-fg-muted">Its plan</h2>
          {scope ? (
            <div className="flex min-w-0 items-center gap-2 pt-1" data-review-scope="">
              <p className="m-0 min-w-0 flex-1 text-sm leading-[22px] text-og-fg">
                It looks at: {scope}
              </p>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="pointer-coarse:h-11"
                aria-label="Remove what it looks at"
                disabled={busy}
                // The chat's earlier instructions keep its plan to this: tell it.
                onClick={() =>
                  void saveAndTell({ ...choice, scope: null }, "the change", {
                    note: ` It no longer looks only at ${scope}.`,
                  })
                }
              >
                Remove
              </Button>
            </div>
          ) : null}
          {plan ? (
            <p className="m-0 pt-1 text-sm leading-[22px] whitespace-pre-wrap text-og-fg">{plan}</p>
          ) : null}
        </section>
      ) : null}
      <section
        aria-label="Review before turning on"
        data-agent-setup-review=""
        className="mb-1 overflow-hidden rounded-[14px] border border-og-border bg-og-surface-1"
      >
        <div className="flex items-start gap-3 border-b border-og-border px-4 py-3">
          <div className="min-w-0 flex-1">
            <h2 className="m-0 text-sm font-medium text-og-fg">How {name} runs</h2>
            <p className="m-0 text-xs leading-[18px] text-og-fg-muted">
              Nothing runs until you turn it on.
            </p>
          </div>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="pointer-coarse:h-11"
            data-review-change=""
            onClick={() => setEditing(true)}
          >
            Change
          </Button>
        </div>
        <div className="px-4 pt-3 pb-3">
          <h3 className="m-0 text-xs font-medium text-og-fg-muted">When it runs</h3>
          <div className="mt-2 flex min-w-0 items-start gap-2.5">
            <WhenIcon aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-og-fg-subtle" />
            <div className="min-w-0">
              <p className="m-0 text-sm text-og-fg" data-review-when="">
                {agentSetupWhenSentence(choice.when, agentEvents)}
              </p>
              {whenDetail(choice, agentEvents) ? (
                <p className="m-0 text-xs leading-[18px] text-og-fg-muted">
                  {whenDetail(choice, agentEvents)}
                </p>
              ) : null}
            </div>
          </div>
        </div>
        <div className="border-t border-og-border px-4 pt-3 pb-2">
          <h3 className="m-0 text-xs font-medium text-og-fg-muted">What it uses</h3>
          {choice.tools.length === 0 && !choice.updates && usedClouds.length === 0 ? (
            <p className="m-0 py-2 text-xs leading-[18px] text-og-fg-muted" data-review-no-tools="">
              No tools: it works from what you share in its chat.
            </p>
          ) : (
            <ul className="m-0 list-none p-0 pt-1">
              {choice.tools.map((key) => {
                const tool = toolOf(key);
                return (
                  <ReviewToolRow key={key} tool={tool} label={tool.name} data-review-tool={key} />
                );
              })}
              {usedClouds.map(({ cloud, identity }) => (
                <li
                  key={cloud}
                  className="flex min-w-0 items-center gap-3 py-1.5"
                  data-review-cloud={cloud}
                >
                  <LogoTile size="sm" icon={<CloudMark cloud={cloud} />} />
                  <p className="m-0 min-w-0 flex-1 truncate text-sm text-og-fg">
                    {AGENT_SETUP_CLOUD_NAMES[cloud]}
                    <span className="text-og-fg-muted">{` through the workspace's default identity, ${identity.name}`}</span>
                  </p>
                </li>
              ))}
              {choice.updates ? (
                <ReviewToolRow
                  tool={{ ...slack, name: "Slack" }}
                  label={`Updates to ${choice.updates.channel}`}
                  data-review-updates=""
                />
              ) : null}
            </ul>
          )}
          {unused.length > 0 ? (
            <p className="m-0 pb-1 text-xs leading-[18px] text-og-fg-muted" data-review-unused="">
              It can't use your other connections here.
            </p>
          ) : null}
        </div>
        {choice.posts ? (
          <div className="border-t border-og-border px-4 pt-3 pb-3" data-review-posts="">
            <h3 className="m-0 text-xs font-medium text-og-fg-muted">What it posts</h3>
            <p className="m-0 pt-1 text-sm text-og-fg">{agentSetupPostsSentence(choice.posts)}</p>
          </div>
        ) : null}
        {usesGitHub ? (
          <div className="border-t border-og-border px-4 pt-3 pb-3" data-review-repositories="">
            <h3 className="m-0 text-xs font-medium text-og-fg-muted">Repositories it looks at</h3>
            <div className="mt-2">
              {toolOf(AGENT_SETUP_GITHUB).connected ? (
                <>
                  <AgentRepositoryPicker value={repositories} onChange={saveRepositories} />
                  {repositories.length === 0 ? (
                    <p
                      className="m-0 pt-1.5 text-xs leading-[18px] text-og-fg-muted"
                      data-review-no-repositories=""
                    >
                      None picked yet. Pick the ones every run should open.
                    </p>
                  ) : null}
                </>
              ) : (
                <p className="m-0 text-xs leading-[18px] text-og-fg-muted">
                  Connect GitHub to pick them.
                </p>
              )}
            </div>
          </div>
        ) : null}
        {guardrails.length > 0 ? (
          <div className="border-t border-og-border px-4 pt-3 pb-2">
            <h3 className="m-0 text-xs font-medium text-og-fg-muted">Approvals</h3>
            <ul className="m-0 list-none p-0 pt-1">
              {guardrails.map((guardrail) => {
                const key = agentSetupGuardrailKey(guardrail);
                const tool = toolOf(guardrail.connector.trim().toLowerCase());
                return (
                  <li
                    key={key}
                    className="flex min-w-0 items-center gap-3 py-1.5"
                    data-review-rule={key}
                  >
                    <LogoTile size="sm" src={tool.logo ?? undefined} name={tool.name} />
                    <p className="m-0 min-w-0 flex-1 text-sm leading-5 text-og-fg">
                      {guardrail.text}
                    </p>
                    <PermissionSelect
                      label={guardrail.text}
                      value={agentSetupApproval(choice, guardrail)}
                      allowReset={false}
                      onChange={(next) => {
                        if (next)
                          save(agentSetupWithApproval(choice, guardrail, next), "the approval");
                      }}
                    />
                  </li>
                );
              })}
            </ul>
          </div>
        ) : null}
        {nameIssue !== null ? (
          <div className="border-t border-og-border px-4 pt-3 pb-3" data-review-name="">
            <label
              htmlFor={`agent-setup-name-${session.id}`}
              className="m-0 block text-xs font-medium text-og-fg-muted"
            >
              Its name
            </label>
            <Input
              id={`agent-setup-name-${session.id}`}
              className="mt-2"
              value={nameDraft}
              maxLength={120}
              aria-invalid={true}
              aria-describedby={`agent-setup-name-issue-${session.id}`}
              onChange={(event) => setNameDraft(event.target.value)}
            />
            <p
              id={`agent-setup-name-issue-${session.id}`}
              className="m-0 pt-1.5 text-xs leading-[18px] text-og-danger"
            >
              {nameIssue}
            </p>
          </div>
        ) : null}
        <div className="flex flex-wrap items-center justify-end gap-3 border-t border-og-border px-4 py-3">
          {canRunNow && choice.when.kind === "schedule" ? (
            // Its schedule's first run otherwise waits for the next time it's due.
            <div className="mr-auto flex min-w-0 items-center gap-2">
              <Switch
                size="sm"
                id={`agent-setup-run-now-${session.id}`}
                checked={runNow}
                disabled={busy}
                onCheckedChange={setRunNow}
                data-turn-on-run-now=""
              />
              <label
                htmlFor={`agent-setup-run-now-${session.id}`}
                className="text-xs text-og-fg-muted"
              >
                Also run it now
              </label>
            </div>
          ) : null}
          {canAdd ? (
            <Button
              type="button"
              size="sm"
              className="pointer-coarse:h-11"
              data-turn-on=""
              disabled={busy || !setup || (nameIssue !== null && !nameDraft.trim())}
              onClick={() => void turnOn()}
            >
              {busy
                ? "Turning on…"
                : choice.when.kind === "event"
                  ? // Its event comes first; that step's Turn on adds it.
                    "Set up its trigger"
                  : runNow && canRunNow && choice.when.kind === "schedule"
                    ? "Turn on and run now"
                    : "Turn on"}
            </Button>
          ) : (
            <p className="m-0 mr-auto text-xs text-og-fg-muted">
              You can't add agents in this workspace. Ask an admin to turn it on.
            </p>
          )}
        </div>
      </section>
      {pendingTrigger ? (
        <AgentTriggerDialog
          // A new trigger step (another choice) starts with nothing kept.
          key={pendingTrigger.choiceKey ?? "added"}
          agent={pendingTrigger.agent}
          workspaceId={workspaceId}
          suggestion={pendingTrigger.suggestion ?? undefined}
          repositories={repositories.map((repository) => repository.fullName)}
          open={!pendingTrigger.hidden}
          keepWhileClosed={pendingTrigger.turnsOn !== null}
          turnsOn={pendingTrigger.turnsOn !== null}
          webhookHere
          webhookKey={`agent-setup:${session.id}`}
          newChatEachRun
          onOpenChange={(open) => {
            if (open || triggerSaved.current) return;
            setPendingTrigger(null);
            // Closed before its Turn on: nothing was added, and the review
            // keeps every choice. An added agent's trigger can be added later.
            if (setupRef.current?.agentAdded) void finish("no_trigger");
          }}
          createTask={async (request) => {
            // The setup's one trigger, with the Slack update line the server adds.
            const current = setupRef.current;
            if (!current) throw new Error("This setup isn't ready yet. Try again in a moment.");
            let activated;
            const turnsOn = pendingTrigger.turnsOn;
            if (turnsOn && !current.agentAdded) {
              // Turn on: the agent and its trigger together, once.
              if (turning.current) throw new Error(`${name} is turning on.`);
              turning.current = true;
              setBusy(true);
              try {
                activated = await client.activateAgentSetup(workspaceId, session.id, {
                  expectedRevision: turnsOn.revision,
                  ...(nameToGive() ? { name: nameToGive()! } : {}),
                  ...(turnsOn.plan !== null ? { plan: turnsOn.plan } : {}),
                  trigger: request,
                });
              } catch (error) {
                // Whether anything was added, for a close after this.
                const latest = await client
                  .getAgentSetup(workspaceId, session.id)
                  .catch(() => null);
                if (latest) onSetup(latest);
                if (latest?.agentAdded) throw error;
                // Refused before anything was added: back to the review, which says why.
                await refused(error, turnsOn.plan);
                // Only its plan changed (the choice is the one picked for):
                // its picks are kept for the next Turn on, which shows the
                // plan first. Anything else starts the trigger step again.
                const keep =
                  isRevisionConflict(error) &&
                  !!latest &&
                  setupChoiceKey(latest.choice) === pendingTrigger.choiceKey;
                setPendingTrigger((step) => (keep && step ? { ...step, hidden: true } : null));
                throw new Error(`${name} isn't on yet.`, { cause: error });
              } finally {
                turning.current = false;
                setBusy(false);
              }
            } else {
              activated = await client.activateAgentSetup(workspaceId, session.id, {
                expectedRevision: current.revision,
                trigger: request,
              });
            }
            onSetup(activated.setup);
            if (activated.agent) setAddedName(activated.agent.name);
            if (activated.triggerError)
              throw new Error(
                `${activated.agentCreated ? `${name} is added, but its trigger isn't on. ` : ""}${agentSetupTriggerErrorText(activated.triggerError)}`,
                { cause: { details: { code: activated.triggerError.code } } },
              );
            const taskId = activated.setup.triggerTaskId;
            if (!taskId) throw new Error("Its trigger couldn't be added. Add it on its page.");
            return await client.getScheduledTask(workspaceId, taskId);
          }}
          onCreated={() => {
            triggerSaved.current = true;
            setPendingTrigger(null);
            void finish("on");
          }}
          onAddSource={(kind) =>
            void navigate({
              to: "/workspaces/$workspaceId/automations/sources/new",
              params: { workspaceId },
              search: kind ? { kind } : {},
            })
          }
        />
      ) : null}
    </>
  );
}

function ReviewToolRow({
  tool,
  label,
  ...data
}: {
  tool: AgentSetupTool;
  label: string;
  [key: `data-${string}`]: string;
}) {
  return (
    <li className="flex min-w-0 items-center gap-3 py-1.5" {...data}>
      <LogoTile size="sm" src={tool.logo ?? undefined} name={tool.name} />
      <p className="m-0 min-w-0 flex-1 truncate text-sm text-og-fg">{label}</p>
      {tool.connected ? (
        <StatusBadge variant="dot" tone="success">
          Connected
        </StatusBadge>
      ) : (
        <StatusBadge variant="dot" tone="neutral">
          Not connected
        </StatusBadge>
      )}
    </li>
  );
}
