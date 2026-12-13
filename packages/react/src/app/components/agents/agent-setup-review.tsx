/**
 * The review at the end of a ready-made agent's setup chat (docs/agents.md,
 * "Guided setup"): when it runs, what it uses and what it won't do without
 * asking, with one Turn on. Turning it on adds the agent from its template,
 * saves any approval changed here and adds its one trigger, with the
 * ordinary agent and automation requests. Change reopens the setup card with
 * the choices kept, and tells the chat what changed.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { CalendarClockIcon, HandIcon, ZapIcon } from "lucide-react";
import type { AgentTemplate, AgentTemplateTrigger, SetupGuardrail } from "@opengeni/contracts";
import type { Agent, AgentSummary, Session, SessionEvent } from "@opengeni/sdk";

import { newAutomationDraft } from "../../../components/automations/automation-model";
import { userErrorText } from "../../../ui/api-error";
import { Button } from "../../../ui/button";
import { LogoTile } from "../../../ui/logo-tile";
import { StatusBadge } from "../../../ui/status-badge";
import { useAppContext } from "../../app-context";
import { t } from "../../lib/console-text";
import { githubConnectedOf } from "../../lib/github-connect";
import { useNavigate } from "../../lib/navigation";
import { hasWorkspacePermission } from "../../lib/permissions";
import { invalidateSharedQueries } from "../../lib/shared-query";
import { toast } from "../../lib/toast";
import { PermissionSelect } from "../capabilities/connector-tool-permissions";
import { withAgentRule } from "./agent-can-use";
import { AgentSetupCard } from "./agent-setup-card";
import {
  agentSetupChoiceMessage,
  agentSetupDefaultCadence,
  agentSetupEvents,
  agentSetupOf,
  agentSetupScheduleSuggestion,
  agentSetupWhenSentence,
  readAgentSetupChoice,
  writeAgentSetupChoice,
  type AgentSetupChoice,
  type AgentSetupEvent,
  type AgentSetupTool,
} from "./agent-setup-model";
import { AGENT_SETUP_QUERY, useReadyMadeOffers, viewerTimeZone } from "./agent-setup-offers";
import { useAgentSetupTools } from "./agent-setup-tools";
import { AgentTriggerDialog, agentTriggerFullFormState } from "./agent-trigger-dialog";
import {
  addAgentSuggestedTrigger,
  agentTriggerCreateRequest,
  agentTriggerSaveError,
} from "./agent-trigger-model";

type Permission = "allow" | "ask" | "block";

const WHEN_ICON = {
  manual: HandIcon,
  schedule: CalendarClockIcon,
  event: ZapIcon,
} as const;

/** The run's own words, plus where it posts its update when it does. */
export function agentSetupRunInstructions(base: string, updates: string | null): string {
  const text = base.trim() || "Do your job, and report what you found.";
  return updates
    ? `${text}\n\nWhen you're done, post a short update to ${updates} in Slack.`
    : text;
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

/** The agent this setup chat turned on: same template, by its person, since the chat started. */
export function agentFromSetup(
  agents: readonly Pick<AgentSummary, "id" | "templateKey" | "createdBySubjectId" | "createdAt">[],
  input: {
    templateKey: string;
    subjectId: string | null | undefined;
    since: string;
  },
): string | null {
  const since = Date.parse(input.since);
  const match = agents.find(
    (agent) =>
      agent.templateKey === input.templateKey &&
      input.subjectId &&
      agent.createdBySubjectId === input.subjectId &&
      Date.parse(agent.createdAt) >= since,
  );
  return match?.id ?? null;
}

function whenDetail(choice: AgentSetupChoice): string {
  if (choice.when.kind === "manual") return "Ask in its chat, or mention it in any chat.";
  return choice.updates
    ? `Each run reports in its chat and posts to ${choice.updates} in Slack.`
    : "Each run reports in its chat.";
}

export default function AgentSetupReview({
  session,
  events,
  onSend,
}: {
  session: Pick<Session, "id" | "workspaceId" | "status" | "metadata" | "createdBy" | "createdAt">;
  events: readonly Pick<SessionEvent, "type">[];
  /** Sends a message in this chat; resolves an error to show, or null. */
  onSend: (text: string) => Promise<string | null>;
}) {
  const record = agentSetupOf(session);
  const templateKey = record && "templateKey" in record ? record.templateKey : null;
  if (!record || !templateKey) return null;
  return (
    <AgentSetupReviewBody
      session={session}
      events={events}
      onSend={onSend}
      templateKey={templateKey}
      started={record.choice}
    />
  );
}

function AgentSetupReviewBody({
  session,
  events,
  onSend,
  templateKey,
  started,
}: {
  session: Pick<Session, "id" | "workspaceId" | "status" | "createdBy" | "createdAt">;
  events: readonly Pick<SessionEvent, "type">[];
  onSend: (text: string) => Promise<string | null>;
  templateKey: string;
  started: AgentSetupChoice;
}) {
  const context = useAppContext();
  const { client, accessContext } = context;
  const navigate = useNavigate();
  const workspaceId = session.workspaceId;
  const subjectId = accessContext?.subjectId ?? null;
  const mine = subjectId !== null && session.createdBy.subjectId === subjectId;
  const offers = useReadyMadeOffers(workspaceId, mine);
  const template = offers.templates?.find((entry) => entry.key === templateKey) ?? null;
  const tools = useAgentSetupTools(workspaceId, mine ? template : null);
  const [choice, setChoice] = useState<AgentSetupChoice>(() =>
    readAgentSetupChoice(session.id, started),
  );
  const [editing, setEditing] = useState(false);
  const [sending, setSending] = useState(false);
  const [permissions, setPermissions] = useState<Record<string, Permission>>({});
  const [busy, setBusy] = useState(false);
  // The agent this chat turned on; undefined until it is read.
  const [agentId, setAgentId] = useState<string | null | undefined>(undefined);
  // What turning it on did, in this view; null when it was found already added.
  const [outcome, setOutcome] = useState<"on" | "no_trigger" | null>(null);
  const [pendingTrigger, setPendingTrigger] = useState<{
    agent: Agent;
    suggestion: AgentTemplateTrigger;
  } | null>(null);
  // The dialog also closes after it saves; that close isn't a cancel.
  const triggerSaved = useRef(false);
  const canAdd = hasWorkspacePermission(accessContext, workspaceId, "sessions:create");

  const findAgent = useCallback(async () => {
    const agents = await client.listAgents(workspaceId);
    return agentFromSetup(agents, {
      templateKey,
      subjectId,
      since: session.createdAt,
    });
  }, [client, session.createdAt, subjectId, templateKey, workspaceId]);
  useEffect(() => {
    if (!mine) return;
    let live = true;
    findAgent().then(
      (id) => live && setAgentId(id),
      () => live && setAgentId(null),
    );
    return () => {
      live = false;
    };
  }, [findAgent, mine]);

  const timeZone = viewerTimeZone();
  const agentEvents = useMemo(() => agentSetupEvents(template), [template]);
  const defaultCadence = useMemo(
    () => agentSetupDefaultCadence(template, timeZone),
    [template, timeZone],
  );
  const finishedTurn = events.some((event) => event.type === "turn.completed");
  if (!mine || !template || !tools || agentId === undefined) return null;
  const name = template.name;
  const openAgent = (id: string) =>
    void navigate({
      to: "/workspaces/$workspaceId/agents/$agentId",
      params: { workspaceId, agentId: id },
    });

  if (agentId) {
    const title =
      outcome === "on"
        ? choice.when.kind === "manual"
          ? `${name} is ready.`
          : `${name} is on.`
        : `${name} is added.`;
    const detail =
      outcome === "on"
        ? `${agentSetupWhenSentence(choice.when, agentEvents)}. ${whenDetail(choice)}`
        : outcome === "no_trigger"
          ? "Its trigger isn't on yet. Add it on its page."
          : "Its page shows when it runs and what it can use.";
    return (
      <section
        aria-label={title}
        data-agent-setup-done=""
        className="mb-1 flex flex-wrap items-center gap-3 rounded-[14px] border border-border bg-surface px-4 py-3"
      >
        <div className="min-w-0 flex-1">
          <h2 className="m-0 text-sm font-medium text-fg">{title}</h2>
          <p className="m-0 text-xs leading-[18px] text-fg-muted">{detail}</p>
        </div>
        <Button
          type="button"
          variant="outline"
          size="sm"
          className="pointer-coarse:h-11"
          onClick={() => openAgent(agentId)}
        >
          Open {name}
        </Button>
      </section>
    );
  }
  // The review waits for the chat to finish its turn, so it never sits over a question.
  if (session.status !== "idle" || !finishedTurn) return null;

  if (editing) {
    return (
      <div className="mb-1" data-agent-setup-change="">
        <AgentSetupCard
          agentName={name}
          initial={choice}
          events={agentEvents}
          tools={tools}
          defaultCadence={defaultCadence}
          suggested={(template.setup?.connections ?? []).map((connection) =>
            connection.provider.trim().toLowerCase(),
          )}
          busy={sending}
          footer={
            <button
              type="button"
              className="text-xs text-fg-muted underline-offset-2 hover:text-fg hover:underline"
              onClick={() => setEditing(false)}
            >
              Cancel
            </button>
          }
          onContinue={(next) => {
            if (sending) return;
            setSending(true);
            void onSend(`Changed: ${agentSetupChoiceMessage(next, agentEvents, tools)}`).then(
              (error) => {
                setSending(false);
                if (error) {
                  toast.error("Couldn't send the change", { description: error });
                  return;
                }
                writeAgentSetupChoice(session.id, next);
                setChoice(next);
                setEditing(false);
              },
            );
          }}
        />
      </div>
    );
  }

  const guardrails = agentSetupGuardrails(template, choice);
  const toolOf = (key: string): AgentSetupTool =>
    tools.find((tool) => tool.key === key) ?? {
      key,
      name: key,
      logo: null,
      why: null,
      connected: false,
    };
  const WhenIcon = WHEN_ICON[choice.when.kind];

  const addTrigger = async (agent: Agent) => {
    const when = choice.when;
    if (when.kind === "manual") return true;
    if (when.kind === "schedule") {
      const suggestion = agentSetupScheduleSuggestion(template);
      await client.createScheduledTask(
        workspaceId,
        agentTriggerCreateRequest(t, {
          agent,
          suggestion: { name: agentSetupWhenSentence(when, agentEvents) },
          draft: {
            ...newAutomationDraft({ cadence: when.cadence }),
            instructions: agentSetupRunInstructions(suggestion?.instructions ?? "", choice.updates),
          },
          sources: [],
          now: new Date(),
        }),
      );
      return true;
    }
    const event = agentEvents.find((entry: AgentSetupEvent) => entry.key === when.key);
    if (!event) return true;
    const suggestion: AgentTemplateTrigger = {
      ...event.suggestion,
      instructions: agentSetupRunInstructions(event.suggestion.instructions, choice.updates),
    };
    const added = await addAgentSuggestedTrigger(t, {
      client,
      workspaceId,
      agent,
      suggestion,
      githubConnected: githubConnectedOf(context.githubStatus?.status),
      timeZone,
      now: new Date(),
    });
    if (added.kind === "needs_setup") {
      // A source it needs (a webhook, GitHub) is set up in the trigger dialog.
      triggerSaved.current = false;
      setPendingTrigger({ agent, suggestion });
      return false;
    }
    return true;
  };

  const finish = async (id: string, result: "on" | "no_trigger") => {
    setOutcome(result);
    setAgentId(id);
    await invalidateSharedQueries(client, [AGENT_SETUP_QUERY]);
  };

  const turnOn = async () => {
    if (busy) return;
    setBusy(true);
    let agent: Agent | null = null;
    try {
      // A second click, or another tab, finds the agent it already added.
      const existing = await findAgent();
      agent = existing
        ? await client.getAgent(workspaceId, existing)
        : await client.createAgentFromTemplate(workspaceId, template.key, {
            // Shared agents added in the app stay editable by everyone (docs/agents.md).
            editAccess: "everyone",
          });
      const changed = guardrails.filter(
        (guardrail, index) =>
          permissions[`${index}`] !== undefined && permissions[`${index}`] !== guardrail.permission,
      );
      if (changed.length > 0) {
        let rules = agent.toolPermissions;
        guardrails.forEach((guardrail, index) => {
          const permission = permissions[`${index}`];
          if (permission === undefined) return;
          for (const tool of guardrail.tools)
            rules = withAgentRule(rules, guardrail.connector, tool, permission);
        });
        agent = await client.updateAgent(workspaceId, agent.id, {
          expectedVersion: agent.version,
          toolPermissions: rules,
        });
      }
      const added = agent;
      let triggerOn: boolean;
      try {
        triggerOn = await addTrigger(added);
      } catch (error) {
        // The agent is added; only its trigger failed, which its page can add later.
        toast.error(`Added ${name}, but couldn't turn on its trigger`, {
          description: agentTriggerSaveError(
            error,
            added.visibility === "private" ? "private" : "workspace",
          ),
        });
        await finish(added.id, "no_trigger");
        return;
      }
      if (triggerOn) await finish(added.id, "on");
    } catch (error) {
      toast.error(`Couldn't turn on ${name}`, {
        description: agent
          ? agentTriggerSaveError(error, agent.visibility === "private" ? "private" : "workspace")
          : userErrorText(error),
      });
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <section
        aria-label="Review before turning on"
        data-agent-setup-review=""
        className="mb-1 overflow-hidden rounded-[14px] border border-border bg-surface"
      >
        <div className="flex items-start gap-3 border-b border-border px-4 py-3">
          <div className="min-w-0 flex-1">
            <h2 className="m-0 text-sm font-medium text-fg">How {name} runs</h2>
            <p className="m-0 text-xs leading-[18px] text-fg-muted">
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
          <h3 className="m-0 text-xs font-medium text-fg-muted">When it runs</h3>
          <div className="mt-2 flex min-w-0 items-start gap-2.5">
            <WhenIcon aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-fg-subtle" />
            <div className="min-w-0">
              <p className="m-0 text-sm text-fg" data-review-when="">
                {agentSetupWhenSentence(choice.when, agentEvents)}
              </p>
              <p className="m-0 text-xs leading-[18px] text-fg-muted">{whenDetail(choice)}</p>
            </div>
          </div>
        </div>
        <div className="border-t border-border px-4 pt-3 pb-2">
          <h3 className="m-0 text-xs font-medium text-fg-muted">What it uses</h3>
          {choice.tools.length === 0 ? (
            <p className="m-0 py-2 text-xs leading-[18px] text-fg-muted" data-review-no-tools="">
              No tools: it works from what you share in its chat.
            </p>
          ) : (
            <ul className="m-0 list-none p-0 pt-1">
              {choice.tools.map((key) => {
                const tool = toolOf(key);
                return (
                  <li
                    key={key}
                    className="flex min-w-0 items-center gap-3 py-1.5"
                    data-review-tool={key}
                  >
                    <LogoTile size="sm" src={tool.logo ?? undefined} name={tool.name} />
                    <p className="m-0 min-w-0 flex-1 truncate text-sm text-fg">{tool.name}</p>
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
              })}
            </ul>
          )}
        </div>
        {guardrails.length > 0 ? (
          <div className="border-t border-border px-4 pt-3 pb-2">
            <h3 className="m-0 text-xs font-medium text-fg-muted">Approvals</h3>
            <ul className="m-0 list-none p-0 pt-1">
              {guardrails.map((guardrail, index) => {
                const tool = toolOf(guardrail.connector.trim().toLowerCase());
                return (
                  <li
                    key={`${guardrail.connector}:${guardrail.text}`}
                    className="flex min-w-0 items-center gap-3 py-1.5"
                    data-review-rule={index}
                  >
                    <LogoTile size="sm" src={tool.logo ?? undefined} name={tool.name} />
                    <p className="m-0 min-w-0 flex-1 text-sm leading-5 text-fg">{guardrail.text}</p>
                    <PermissionSelect
                      label={guardrail.text}
                      value={permissions[`${index}`] ?? guardrail.permission}
                      resetLabel="Connection's approvals"
                      onChange={(next) =>
                        setPermissions((current) => ({
                          ...current,
                          [`${index}`]: next ?? guardrail.permission,
                        }))
                      }
                    />
                  </li>
                );
              })}
            </ul>
          </div>
        ) : null}
        <div className="flex flex-wrap items-center justify-end gap-3 border-t border-border px-4 py-3">
          {canAdd ? (
            <Button
              type="button"
              size="sm"
              className="pointer-coarse:h-11"
              data-turn-on=""
              disabled={busy}
              onClick={() => void turnOn()}
            >
              {busy ? "Turning on…" : "Turn on"}
            </Button>
          ) : (
            <p className="m-0 mr-auto text-xs text-fg-muted">
              You can't add agents in this workspace. Ask an admin to turn it on.
            </p>
          )}
        </div>
      </section>
      {pendingTrigger ? (
        <AgentTriggerDialog
          agent={pendingTrigger.agent}
          workspaceId={workspaceId}
          suggestion={pendingTrigger.suggestion}
          open
          onOpenChange={(open) => {
            if (open || triggerSaved.current) return;
            // The agent is added either way; its trigger can be added on its page.
            const added = pendingTrigger.agent.id;
            setPendingTrigger(null);
            void finish(added, "no_trigger");
          }}
          onCreated={() => {
            triggerSaved.current = true;
            const added = pendingTrigger.agent.id;
            setPendingTrigger(null);
            void finish(added, "on");
          }}
          onOpenFullForm={(start) =>
            void navigate({
              to: "/workspaces/$workspaceId/automations/new",
              params: { workspaceId },
              search: {
                agent: pendingTrigger.agent.id,
                ...(start.sourceId ? { source: start.sourceId } : {}),
                returnTo: "agent",
              },
              ...agentTriggerFullFormState(start),
            })
          }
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
