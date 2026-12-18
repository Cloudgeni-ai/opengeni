/**
 * The parts of an agent's page that set it up (docs/agents.md): Starts when
 * (its triggers, each an ordinary automation that starts a chat with it),
 * Can use (Allow, Ask first or Block per tool in its chats, for any
 * connection), Learns (its Memory entries) and Skills. Each saves on its own.
 */
import { useEffect, useState } from "react";
import {
  PencilIcon,
  PlusIcon,
  SettingsIcon,
  SlidersHorizontalIcon,
  Trash2Icon,
} from "lucide-react";
import {
  agentRepositoryOn,
  automationBringsRepository,
  slackAgentCallText,
} from "@opengeni/contracts";
import type { Agent, AgentTemplate, KnowledgeEntrySummary, ScheduledTask } from "@opengeni/sdk";

import { userErrorText } from "../../../ui/api-error";
import { Button } from "../../../ui/button";
import { DropdownMenuItem } from "../../../ui/dropdown-menu";
import { inAppClick } from "../../../ui/in-app-click";
import { RelativeTime } from "../../../ui/relative-time";
import { Section } from "../../../ui/section";
import { IconButton } from "../../../ui/icon-button";
import { SettingRow, SettingRowSkeleton } from "../../../ui/setting-row";
import { Switch } from "../../../ui/switch";
import { Textarea } from "../../../ui/textarea";
import { useAppContext } from "../../app-context";
import { agentErrorCode } from "../../lib/agents";
import { t } from "../../lib/console-text";
import { useNavigate } from "../../lib/navigation";
import { hasWorkspacePermission } from "../../lib/permissions";
import { toast } from "../../lib/toast";
import { usePersonName } from "../../lib/use-person-name";
import { AgentCanUse as AgentCanUseSection } from "./agent-can-use";
import { AgentRepositories as AgentRepositoriesSection } from "./agent-repositories";
import { AgentRowControls } from "./agent-row-controls";
import { AgentSkills as AgentSkillsSection } from "./agent-skills";
import {
  AgentTriggerDialog,
  agentTriggerFullFormState,
  type AgentTriggerFullFormStart,
} from "./agent-trigger-dialog";
import { useSimplifiedInterface } from "../../lib/simplified-interface";
import { githubConnectedOf } from "../../lib/github-connect";
import {
  addAgentSuggestedTrigger,
  agentTriggerOffers,
  agentTriggerSaveError,
  agentTriggerOnError,
  agentUsesGitHub,
  suggestionMentionHint,
  type AgentTriggerOffer,
} from "./agent-trigger-model";
import {
  agentTriggerAccess,
  agentTriggerDetails,
  agentTriggerRunsAs,
  agentTriggerSentence,
  agentTriggerShapeOfTask,
} from "./agent-trigger-words";

const VERSION_CONFLICT =
  "Someone else changed this agent. Reload to see their change, then try again.";

function saveError(title: string, error: unknown) {
  toast.error(title, {
    description:
      agentErrorCode(error) === "agent_version_conflict" ? VERSION_CONFLICT : userErrorText(error),
  });
}

/* ----------------------------------------------------------------------------
   Starts when.
   -------------------------------------------------------------------------- */

/**
 * The automations whose runs are chats with this agent. The server filters
 * by agent; this also drops anything an older server returned unfiltered.
 */
export function agentTriggers(tasks: readonly ScheduledTask[], agentId: string): ScheduledTask[] {
  return tasks.filter((task) => task.agentConfig.agentId === agentId);
}

/** The agent's triggers, read once for its page: null while they load. */
export function useAgentTriggerTasks(workspaceId: string, agentId: string) {
  const { client } = useAppContext();
  const [tasks, setTasks] = useState<ScheduledTask[] | null>(null);
  useEffect(() => {
    let live = true;
    client.listScheduledTasks(workspaceId, { agentId, limit: 200 }).then(
      (list) => live && setTasks(agentTriggers(list, agentId)),
      () => live && setTasks([]),
    );
    return () => {
      live = false;
    };
  }, [agentId, client, workspaceId]);
  return { tasks, setTasks };
}

/** When each trigger last started a run, read per trigger; absent until known or never. */
function useLastRuns(workspaceId: string, tasks: readonly ScheduledTask[] | null) {
  const { client } = useAppContext();
  const [lastRuns, setLastRuns] = useState<ReadonlyMap<string, string>>(() => new Map());
  const ids = (tasks ?? []).map((task) => task.id).join(",");
  useEffect(() => {
    if (!ids) return;
    let live = true;
    for (const id of ids.split(",")) {
      client.listScheduledTaskRuns(workspaceId, id, { limit: 1 }).then(
        (runs) => {
          const fired = runs[0]?.firedAt;
          if (live && fired) setLastRuns((current) => new Map(current).set(id, fired));
        },
        () => undefined,
      );
    }
    return () => {
      live = false;
    };
  }, [client, ids, workspaceId]);
  return lastRuns;
}

/** The catalog's wording of the events a trigger listens to, per source: "A chat stopped with an error". */
function useEventDescriptions(workspaceId: string, sourceIds: readonly string[]) {
  const { client } = useAppContext();
  const [described, setDescribed] = useState<ReadonlyMap<string, string>>(() => new Map());
  const key = [...new Set(sourceIds)].sort().join(",");
  useEffect(() => {
    if (!key) return;
    let live = true;
    for (const sourceId of key.split(",")) {
      client.listEventSourceTypes(workspaceId, sourceId).then(
        (types) =>
          live &&
          setDescribed((current) => {
            const next = new Map(current);
            for (const type of types) next.set(`${sourceId} ${type.type}`, type.description);
            return next;
          }),
        () => undefined,
      );
    }
    return () => {
      live = false;
    };
  }, [client, key, workspaceId]);
  return (sourceId: string, eventType: string) => described.get(`${sourceId} ${eventType}`);
}

/** The agent's automations with the ones that are on first, otherwise in order. */
function onFirst<T extends { status: string }>(tasks: readonly T[] | null): T[] {
  if (!tasks) return [];
  return [
    ...tasks.filter((task) => task.status === "active"),
    ...tasks.filter((task) => task.status !== "active"),
  ];
}

/**
 * When it works: each trigger as one readable sentence, whose access it runs
 * with and when it last ran, with a switch for whoever may change it and
 * Remove in its ⋯ (as Repositories has); then a few suggestions still to set
 * up, and Add automation.
 */
export function AgentWhenItWorks({
  agent,
  workspaceId,
  tasks,
  setTasks,
}: {
  agent: Agent;
  workspaceId: string;
  tasks: ScheduledTask[] | null;
  setTasks: (update: (current: ScheduledTask[] | null) => ScheduledTask[] | null) => void;
}) {
  const context = useAppContext();
  const { productName } = useSimplifiedInterface();
  const { client, accessContext } = context;
  const navigate = useNavigate();
  const nameOf = usePersonName(workspaceId);
  const [template, setTemplate] = useState<AgentTemplate | null>(null);
  // Its ready-made template has been read (or couldn't be): offers wait for it.
  const [templateSettled, setTemplateSettled] = useState(!agent.templateKey);
  const [sources, setSources] = useState<{ id: string; name: string; kind: string }[]>([]);
  // Read (or couldn't be): until then, a switch isn't held back on their kind.
  const [sourcesRead, setSourcesRead] = useState<"pending" | "read" | "failed">("pending");
  const [busy, setBusy] = useState<string | null>(null);
  // The light Add automation dialog, blank or at one offer.
  const [adding, setAdding] = useState<{ offer?: AgentTriggerOffer } | null>(null);
  const viewer = {
    subjectId: accessContext.subjectId,
    canManage: hasWorkspacePermission(accessContext, workspaceId, "scheduled_tasks:manage"),
    isAdmin: hasWorkspacePermission(accessContext, workspaceId, "workspace:admin"),
  };
  // Adding a trigger is adding an automation: anyone who may add automations
  // here can, whether or not they may edit the agent (docs/agents.md).
  const canAdd = viewer.canManage;
  useEffect(() => {
    let live = true;
    // Names the sources its triggers listen to.
    client.listEventSources(workspaceId).then(
      (list) => {
        if (!live) return;
        setSources(list);
        setSourcesRead("read");
      },
      () => live && setSourcesRead("failed"),
    );
    if (agent.templateKey) {
      client.listAgentTemplates(workspaceId).then(
        (list) => {
          if (!live) return;
          setTemplate(list.find((entry) => entry.key === agent.templateKey) ?? null);
          setTemplateSettled(true);
        },
        () => live && setTemplateSettled(true),
      );
    } else {
      setTemplateSettled(true);
    }
    return () => {
      live = false;
    };
  }, [agent.templateKey, client, workspaceId]);
  const lastRuns = useLastRuns(workspaceId, tasks);
  const eventDescription = useEventDescriptions(
    workspaceId,
    (tasks ?? []).flatMap((task) =>
      (task.events?.triggers ?? []).map((trigger) => trigger.sourceId),
    ),
  );
  // The full form starts at the suggestion, or at the source picked in the dialog.
  const openFullForm = (
    offer: AgentTriggerOffer | undefined,
    start: AgentTriggerFullFormStart = {},
  ) =>
    void navigate({
      to: "/workspaces/$workspaceId/automations/new",
      params: { workspaceId },
      search: {
        agent: agent.id,
        ...(offer?.templateIndex !== undefined ? { agentTrigger: offer.templateIndex } : {}),
        ...(offer?.common ? { agentCommonTrigger: offer.common } : {}),
        ...(start.sourceId ? { source: start.sourceId } : {}),
        returnTo: "agent",
      },
      ...agentTriggerFullFormState(start),
    });
  const addSource = (kind?: string) =>
    void navigate({
      to: "/workspaces/$workspaceId/automations/sources/new",
      params: { workspaceId },
      search: kind ? { kind } : {},
    });
  const setOn = async (task: ScheduledTask, on: boolean) => {
    setBusy(task.id);
    try {
      const next = on
        ? await client.resumeScheduledTask(workspaceId, task.id)
        : await client.pauseScheduledTask(workspaceId, task.id);
      setTasks((list) => list?.map((row) => (row.id === next.id ? next : row)) ?? null);
    } catch (error) {
      toast.error("Couldn't change the automation", {
        description: agentTriggerOnError(error),
      });
    } finally {
      setBusy(null);
    }
  };
  const remove = async (task: ScheduledTask) => {
    setBusy(task.id);
    try {
      await client.deleteScheduledTask(workspaceId, task.id);
      setTasks((list) => list?.filter((row) => row.id !== task.id) ?? null);
    } catch (error) {
      toast.error("Couldn't remove the automation", {
        description: userErrorText(error),
      });
    } finally {
      setBusy(null);
    }
  };
  // A one-click offer is added as it is; one that needs a choice opens the dialog.
  const addNow = async (offer: AgentTriggerOffer) => {
    setBusy(offer.key);
    try {
      const outcome = await addAgentSuggestedTrigger(t, {
        client,
        workspaceId,
        agent,
        suggestion: offer.suggestion,
        githubConnected,
        timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
        now: new Date(),
      });
      if (outcome.kind === "needs_setup") {
        setAdding({ offer });
        return;
      }
      const task = outcome.task;
      setTasks((list) => [...(list ?? []).filter((row) => row.id !== task.id), task]);
      toast.success("Automation added", { description: task.name });
    } catch (error) {
      toast.error("Couldn't add the automation", {
        description: agentTriggerSaveError(
          error,
          agent.visibility === "private" ? "private" : "workspace",
        ),
      });
    } finally {
      setBusy(null);
    }
  };
  const githubConnected = githubConnectedOf(context.githubStatus?.status);
  // What a pull request comment mentions to start it ("@opengeni-ai").
  const githubMention = context.githubStatus?.mentionHandle ?? null;
  // A ready-made agent's own suggestions; otherwise (or when its template
  // can't be read) the common triggers it can use. Each is offered until it
  // is set up; none while its template is still being read.
  const offers = templateSettled
    ? agentTriggerOffers({
        templateSuggestions: template?.suggestedTriggers ?? [],
        fromTemplate: template !== null,
        usesGitHub: agentUsesGitHub(agent.toolPermissions, githubConnected),
        agentName: agent.name,
        tasks,
      })
    : [];
  // A shared agent already starts when someone asks it in Slack.
  const inSlack = agent.visibility !== "private" && agent.slack.length > 0;
  // Repositories its runs open: only those that are on.
  const repositoriesOn = (agent.repositories ?? []).filter(agentRepositoryOn).length;
  const repositoriesOff = (agent.repositories ?? []).length - repositoriesOn;
  const now = new Date();
  return (
    <>
      <Section
        title="When it works"
        // One flat list on the page, never in a box: its automations and the
        // ready-made ones alike, a switch each, the ones that are on first.
        variant="open"
        divided
        // The page body's rhythm (DetailSection's py-8), so the heading and Add
        // trigger keep clear of the header above and Recent work below.
        className="py-8"
        data-agent-when-it-works=""
        action={
          canAdd ? (
            <IconButton
              label="Add automation"
              onClick={() => setAdding({})}
              data-agent-add-trigger=""
            >
              <PlusIcon />
            </IconButton>
          ) : undefined
        }
      >
        {tasks === null ? (
          <SettingRowSkeleton />
        ) : tasks.length === 0 && offers.length === 0 && !inSlack ? (
          <SettingRow label="Only when someone starts a chat with it" />
        ) : null}
        {inSlack ? (
          <SettingRow
            data-agent-slack-trigger=""
            label={`When someone mentions ${agent.name} in Slack`}
            description={`Runs as the person who mentions it · ${slackAgentCallText(agent.name)}`}
            control={
              // On while it is in Slack, with the same switch as every row;
              // where it answers in Slack is changed in its Settings.
              <AgentRowControls
                name="Slack"
                items={
                  <DropdownMenuItem
                    // Only someone who manages its Slack can change it there.
                    disabled={!agent.viewer.canManageSlack}
                    onSelect={() =>
                      void navigate({
                        to: "/workspaces/$workspaceId/agents/$agentId/settings",
                        params: { workspaceId, agentId: agent.id },
                      })
                    }
                    data-agent-slack-settings=""
                  >
                    <SettingsIcon />
                    {agent.viewer.canManageSlack ? (
                      "Change in Settings"
                    ) : (
                      <span className="flex min-w-0 flex-col">
                        Change in Settings
                        <span className="text-xs text-og-fg-muted">
                          Only people who manage its Slack can change this.
                        </span>
                      </span>
                    )}
                  </DropdownMenuItem>
                }
              >
                <Switch
                  aria-label={`When someone mentions ${agent.name} in Slack on`}
                  checked
                  disabled
                  disabledReason={
                    agent.viewer.canManageSlack
                      ? "Change where it answers in Slack in its Settings, under Who can use it."
                      : "On while it answers in Slack."
                  }
                />
              </AgentRowControls>
            }
          />
        ) : null}
        {onFirst(tasks).map((task) => {
          const shape = agentTriggerShapeOfTask(task, sources);
          const sentence = agentTriggerSentence(t, shape, {
            agentName: agent.name,
            now,
            eventDescription,
            githubMention,
          });
          const access = agentTriggerAccess(task, viewer);
          const lastRun = lastRuns.get(task.id);
          // Off, and it would run with nothing to work on: say so on the switch,
          // by the server's rule. Only once its sources are read; if they can't
          // be, the server decides.
          const needsRepository =
            task.status !== "active" &&
            sourcesRead === "read" &&
            template?.setup?.repository === "required" &&
            repositoriesOn === 0 &&
            !automationBringsRepository(
              task,
              (trigger) => sources.find((source) => source.id === trigger.sourceId)?.kind ?? null,
            );
          const href = `/workspaces/${encodeURIComponent(workspaceId)}/automations/${encodeURIComponent(task.id)}`;
          return (
            <SettingRow
              key={task.id}
              data-agent-trigger=""
              label={
                <a
                  href={href}
                  title={agentTriggerDetails(shape) ?? undefined}
                  onClick={inAppClick(() => void navigate({ href }))}
                  className="text-og-fg no-underline hover:underline"
                  data-agent-trigger-sentence=""
                >
                  {sentence}
                </a>
              }
              description={
                <span data-agent-trigger-meta="">
                  {agentTriggerRunsAs(task, accessContext.subjectId, nameOf)}
                  {" · "}
                  {lastRun ? (
                    <RelativeTime date={lastRun} prefix="last ran" inSentence />
                  ) : (
                    "hasn't run yet"
                  )}
                  {needsRepository ? " · needs a repository" : null}
                </span>
              }
              control={
                <AgentRowControls
                  name={sentence}
                  busy={busy === task.id}
                  onRemove={access.canRemove ? () => void remove(task) : undefined}
                  removeBlocked={access.removeReason}
                >
                  <Switch
                    aria-label={`${sentence} on`}
                    checked={task.status === "active"}
                    pending={busy === task.id}
                    disabled={!access.canToggle || needsRepository}
                    disabledReason={
                      access.reason ??
                      (needsRepository
                        ? repositoriesOff > 0
                          ? "Its repositories are all off. Turn one on under Repositories."
                          : "It needs a repository to work on. Choose one under Repositories."
                        : undefined)
                    }
                    onCheckedChange={(on) => void setOn(task, on)}
                  />
                </AgentRowControls>
              }
            />
          );
        })}
        {/* Ready-made ones follow, off, in the same rows: switching one on adds
            it, or opens its setup when it needs a choice first. */}
        {canAdd
          ? offers.map((offer) => (
              <SettingRow
                key={offer.key}
                data-agent-suggested-trigger=""
                data-agent-common-trigger={offer.common}
                label={offer.suggestion.name}
                description={
                  // A ready-made agent's own mention trigger gets the hint too.
                  suggestionMentionHint(offer.suggestion, productName, githubMention) ?? undefined
                }
                control={
                  <AgentRowControls
                    name={offer.suggestion.name}
                    busy={busy !== null}
                    items={
                      // Its setup first, to change its details before it's added.
                      <DropdownMenuItem
                        onSelect={() => setAdding({ offer })}
                        data-agent-suggestion-setup=""
                      >
                        <SlidersHorizontalIcon />
                        Set up…
                      </DropdownMenuItem>
                    }
                  >
                    <Switch
                      aria-label={`${offer.suggestion.name} on`}
                      checked={false}
                      pending={busy === offer.key}
                      disabled={busy !== null && busy !== offer.key}
                      onCheckedChange={(on) => {
                        if (!on) return;
                        if (offer.suggestion.oneClick) void addNow(offer);
                        else setAdding({ offer });
                      }}
                    />
                  </AgentRowControls>
                }
              />
            ))
          : null}
        {canAdd ? (
          <AgentTriggerDialog
            agent={agent}
            workspaceId={workspaceId}
            suggestion={adding?.offer?.suggestion}
            open={adding !== null}
            onOpenChange={(open) => {
              if (!open) setAdding(null);
            }}
            onCreated={(task, options) => {
              setAdding(null);
              // Whether it's on is unknown: show what the server has for this one
              // automation, merged in so changes made meanwhile to others are kept.
              if (options?.unconfirmed) {
                void client.getScheduledTask(workspaceId, task.id).then(
                  (confirmed) =>
                    setTasks((list) => [
                      ...(list ?? []).filter((row) => row.id !== confirmed.id),
                      confirmed,
                    ]),
                  () => undefined,
                );
                return;
              }
              setTasks((list) => [...(list ?? []).filter((row) => row.id !== task.id), task]);
              // One that couldn't be turned on was already reported as paused.
              if (task.status === "active")
                toast.success("Automation added", { description: task.name });
            }}
            onOpenFullForm={(start) => openFullForm(adding?.offer, start)}
            onAddSource={addSource}
          />
        ) : null}
      </Section>
    </>
  );
}

/* ----------------------------------------------------------------------------
   Can use (agent-can-use.tsx).
   -------------------------------------------------------------------------- */

export { agentConnectorKey, withAgentRule } from "./agent-can-use";

export function AgentCanUse(props: {
  agent: Agent;
  workspaceId: string;
  onSaved: (agent: Agent) => void;
}) {
  return (
    <AgentCanUseSection
      {...props}
      onError={(error) => saveError("Couldn't change what it can use", error)}
    />
  );
}

/* ----------------------------------------------------------------------------
   Learns.
   -------------------------------------------------------------------------- */

function MemoryEntryRow({
  entry,
  workspaceId,
  canEdit,
  onRemoved,
}: {
  entry: KnowledgeEntrySummary;
  workspaceId: string;
  canEdit: boolean;
  onRemoved: (id: string) => void;
}) {
  const { client } = useAppContext();
  const [editing, setEditing] = useState<string | null>(null);
  const [text, setText] = useState(entry.revision.preview);
  const [version, setVersion] = useState(entry.version);
  const [busy, setBusy] = useState(false);
  const startEdit = async () => {
    setBusy(true);
    try {
      const full = await client.getKnowledgeEntry(workspaceId, entry.id);
      setVersion(full.version);
      setEditing(full.revision.entry.content);
    } catch (error) {
      toast.error("Couldn't open this memory", {
        description: userErrorText(error),
      });
    } finally {
      setBusy(false);
    }
  };
  const save = async () => {
    if (editing === null) return;
    setBusy(true);
    try {
      const full = await client.getKnowledgeEntry(workspaceId, entry.id);
      const receipt = await client.saveKnowledgeEntry(workspaceId, {
        operationId: crypto.randomUUID(),
        entryId: entry.id,
        // The version read when editing started: a change made since is
        // reported, never overwritten.
        expectedVersion: version,
        entry: {
          title: full.revision.entry.title,
          kind: full.revision.entry.kind,
          content: editing,
          groupIds: full.revision.entry.groupIds,
        },
      });
      setVersion((receipt as { version?: number }).version ?? full.version + 1);
      setText(editing);
      setEditing(null);
    } catch (error) {
      toast.error("Couldn't save this memory", {
        description: userErrorText(error),
      });
    } finally {
      setBusy(false);
    }
  };
  const remove = async () => {
    setBusy(true);
    try {
      await client.archiveKnowledgeEntry(workspaceId, entry.id, {
        operationId: crypto.randomUUID(),
        expectedVersion: version,
      });
      onRemoved(entry.id);
    } catch (error) {
      toast.error("Couldn't remove this memory", {
        description: userErrorText(error),
      });
      setBusy(false);
    }
  };
  if (editing !== null) {
    return (
      <SettingRow
        variant="stacked"
        label={entry.revision.title}
        control={
          <div className="grid gap-2">
            <Textarea
              aria-label={entry.revision.title}
              value={editing}
              rows={4}
              onChange={(event) => setEditing(event.target.value)}
            />
            <div className="flex gap-2">
              <Button type="button" size="sm" disabled={busy || !editing.trim()} onClick={save}>
                Save
              </Button>
              <Button type="button" size="sm" variant="ghost" onClick={() => setEditing(null)}>
                Cancel
              </Button>
            </div>
          </div>
        }
      />
    );
  }
  return (
    <SettingRow
      data-agent-memory-entry=""
      label={entry.revision.title}
      description={<span className="line-clamp-2">{text}</span>}
      control={
        canEdit ? (
          <div className="flex items-center gap-1">
            <IconButton
              variant="ghost"
              label={`Edit ${entry.revision.title}`}
              disabled={busy}
              onClick={() => void startEdit()}
            >
              <PencilIcon />
            </IconButton>
            <IconButton
              variant="ghost"
              label={`Remove ${entry.revision.title}`}
              disabled={busy}
              onClick={() => void remove()}
            >
              <Trash2Icon />
            </IconButton>
          </div>
        ) : undefined
      }
    />
  );
}

/** Memory entries shown inline; the rest are one link away in Knowledge. */
export const AGENT_MEMORY_PREVIEW = 5;
const AGENT_MEMORY_FETCH = 50;

export function agentMemoryHref(agent: Agent, workspaceId: string): string | null {
  const collectionId = agent.memory.collectionId;
  return collectionId
    ? `/workspaces/${encodeURIComponent(workspaceId)}/state?entry=${encodeURIComponent(collectionId)}&agent=${encodeURIComponent(agent.id)}`
    : null;
}

/** The link's label: "See all N" only when the list hides some. */
export function agentMemoryLinkText(total: number, more: boolean): string {
  return total > AGENT_MEMORY_PREVIEW || more
    ? `See all ${total}${more ? "+" : ""} in Knowledge`
    : "Open in Knowledge";
}

/** What the agent's Memory holds: the newest entries, editable and removable. */
export function AgentMemoryEntries({ agent, workspaceId }: { agent: Agent; workspaceId: string }) {
  const { client } = useAppContext();
  const navigate = useNavigate();
  const [entries, setEntries] = useState<KnowledgeEntrySummary[] | null>(null);
  const [more, setMore] = useState(false);
  const collectionId = agent.memory.enabled ? agent.memory.collectionId : null;
  useEffect(() => {
    if (!collectionId) {
      setEntries([]);
      return;
    }
    let live = true;
    // Lists come newest first, so the preview is the most recent Memory.
    client
      .listKnowledgeEntries(workspaceId, { groupId: collectionId, limit: AGENT_MEMORY_FETCH })
      .then(
        (response) => {
          if (!live) return;
          setEntries(response.entries.filter((entry) => entry.id !== collectionId));
          setMore(Boolean(response.nextCursor));
        },
        () => live && setEntries([]),
      );
    return () => {
      live = false;
    };
  }, [client, collectionId, workspaceId]);
  if (!collectionId) return null;
  if (entries === null) return <SettingRowSkeleton />;
  const href = agentMemoryHref(agent, workspaceId);
  const link = href ? (
    <a
      href={href}
      onClick={inAppClick(() => void navigate({ href }))}
      className="w-fit rounded-[4px] text-xs text-og-fg underline decoration-og-fg/25 underline-offset-2 hover:decoration-og-fg"
      data-agent-memory=""
    >
      {agentMemoryLinkText(entries.length, more)}
    </a>
  ) : null;
  if (entries.length === 0) {
    return (
      <>
        <p className="m-0 text-sm text-og-fg-muted">Nothing remembered yet.</p>
        {link}
      </>
    );
  }
  return (
    <>
      {entries.slice(0, AGENT_MEMORY_PREVIEW).map((entry) => (
        <MemoryEntryRow
          key={entry.id}
          entry={entry}
          workspaceId={workspaceId}
          canEdit={agent.viewer.canEdit}
          onRemoved={(id) => setEntries((list) => list?.filter((row) => row.id !== id) ?? null)}
        />
      ))}
      {link}
    </>
  );
}

/* ----------------------------------------------------------------------------
   Skills (agent-skills.tsx).
   -------------------------------------------------------------------------- */

export function AgentSkills(props: {
  agent: Agent;
  workspaceId: string;
  onSaved: (agent: Agent) => void;
}) {
  return (
    <AgentSkillsSection
      {...props}
      onError={(error) => saveError("Couldn't change its Skills", error)}
    />
  );
}

/* ----------------------------------------------------------------------------
   Repositories (agent-repositories.tsx).
   -------------------------------------------------------------------------- */

export function AgentRepositories(props: {
  agent: Agent;
  workspaceId: string;
  onSaved: (agent: Agent) => void;
  required?: boolean | undefined;
}) {
  return (
    <AgentRepositoriesSection
      {...props}
      onError={(error) => saveError("Couldn't change its repositories", error)}
    />
  );
}
