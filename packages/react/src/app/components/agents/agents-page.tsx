/**
 * Agents: every agent the reader can chat with in this workspace, theirs or
 * shared, as cards, each with one status (Ready, 1 step left, Needs PostHog,
 * On call), its job, what starts it and when it last ran; then the
 * ready-made agents nobody here added yet, each opening its guided setup
 * (docs/agents.md, "Guided setup"). With no agents yet, the page asks what
 * the first one should do. Bot templates and Slack agents became agents, so
 * their old pages land here, with a one-time note saying so.
 */
import { useEffect, useRef, useState, type ReactNode } from "react";
import { BotIcon, PencilLineIcon, PlusIcon, UploadIcon } from "lucide-react";
import type { AgentListFilter, AgentSummary } from "@opengeni/contracts";
import type { EventSource, ScheduledTask } from "@opengeni/sdk";

import { apiErrorDetails, userErrorText } from "../../../ui/api-error";
import { Button } from "../../../ui/button";
import { DropdownMenuItem } from "../../../ui/dropdown-menu";
import { ErrorMessage } from "../../../ui/error-message";
import { Notice } from "../../../ui/notice";
import { MoreMenu } from "../../../ui/page-actions";
import { PageHeader } from "../../../ui/page-header";
import { Section } from "../../../ui/section";
import { SegmentedControl } from "../../../ui/segmented-control";
import { Skeleton } from "../../../ui/skeleton";
import { ContentSwap, useHeldWhileLoading } from "../../../ui/content-swap";
import { useAppContext } from "../../app-context";
import { duplicateAgentNames, parseAgentFile, useAgents } from "../../lib/agents";
import { useNavigate } from "../../lib/navigation";
import { hasWorkspacePermission } from "../../lib/permissions";
import { t } from "../../lib/console-text";
import { toast } from "../../lib/toast";
import { useDismissedNotice } from "./agent-notices";
import { AgentCard, AgentCardGrid } from "./agent-cards";
import { agentSetupHref, featuredReadyMade, useReadyMadeOffers } from "./agent-setup-offers";
import { CreateWithChat, ReadyMadeGrid } from "./agent-setup-page";
import { agentTriggers } from "./agent-setup-sections";
import { agentStartsWords, agentStatus, type AgentReadinessSummary } from "./agent-status";
import { agentTriggerSentence, agentTriggerShapeOfTask } from "./agent-trigger-words";
import {
  agentReadinessSummary,
  useAgentsActivity,
  useAgentsReadiness,
  type AgentActivity,
} from "./agent-readiness";
import "../../../../styles/connect.css";

const FILTER_OPTIONS = [
  { value: "all", label: "All" },
  { value: "yours", label: "Yours" },
] as const satisfies readonly { value: AgentListFilter; label: string }[];

export const AGENTS_SUBTITLE = "Agents that work for your team, on their own or when asked.";

export const BOT_TEMPLATES_MOVED =
  "Bot templates are now agents. Each kept its name, icon and who can use it. Its setup text is now its Instructions.";

export const SLACK_AGENTS_MOVED =
  "Slack agents are now agents. Manage them here. Nothing changes in Slack.";

/** Several agents share a name: say which, and suggest a rename. Agents are never merged. */
export function duplicateNamesText(names: readonly string[]): string {
  const quoted = names.map((name) => `“${name}”`);
  const list =
    quoted.length === 1
      ? quoted[0]
      : `${quoted.slice(0, -1).join(", ")} and ${quoted[quoted.length - 1]}`;
  return quoted.length === 1
    ? `More than one agent is called ${list}. Rename one so people can tell them apart.`
    : `More than one agent is called ${list}. Rename them so people can tell them apart.`;
}

function CardsSkeleton() {
  return (
    <AgentCardGrid label="Agents" wide data-agents-loading="">
      {[0, 1, 2].map((index) => (
        <li key={index} className="flex min-w-0">
          <Skeleton className="h-[8.5rem] w-full rounded-[14px]" />
        </li>
      ))}
    </AgentCardGrid>
  );
}

export function AgentsPage({
  workspaceId,
  after,
  readinessOf,
}: {
  workspaceId: string;
  /** More sections under the workspace's own agents (the app's "Managed in Console" list). */
  after?: ReactNode | undefined;
  /** @deprecated New agent opens the setup page, which has Create with chat. Ignored. */
  onCreateWithChat?: (() => void) | undefined;
  /** The server's readiness check per agent, once read; absent when unknown. */
  readinessOf?: ((agentId: string) => AgentReadinessSummary | null | undefined) | undefined;
}) {
  const { client, accessContext } = useAppContext();
  const navigate = useNavigate();
  const [filter, setFilter] = useState<AgentListFilter>("all");
  const state = useAgents(workspaceId, { filter });
  const fileInput = useRef<HTMLInputElement | null>(null);
  const templatesNotice = useDismissedNotice("agents.botTemplatesMoved");
  const slackNotice = useDismissedNotice("agents.slackAgentsMoved");
  const agents = state.agents;
  // Switching All and Yours keeps the old list, dimmed, until the new one is in.
  const listed = useHeldWhileLoading(agents, filter, workspaceId);
  const listedFilter = listed.key as AgentListFilter;
  const canAdd = hasWorkspacePermission(accessContext, workspaceId, "sessions:create");

  const agentHref = (agent: Pick<AgentSummary, "id">) =>
    `/workspaces/${encodeURIComponent(workspaceId)}/agents/${encodeURIComponent(agent.id)}`;
  const open = (agent: Pick<AgentSummary, "id">) =>
    void navigate({
      to: "/workspaces/$workspaceId/agents/$agentId",
      params: { workspaceId, agentId: agent.id },
    });
  const newAgent = () =>
    void navigate({ to: "/workspaces/$workspaceId/agents/setup", params: { workspaceId } });
  const createManually = () =>
    void navigate({ to: "/workspaces/$workspaceId/agents/new", params: { workspaceId } });
  // Featured ready-made agents nobody here added yet; null until that is known, so no card flashes.
  const offers = useReadyMadeOffers(workspaceId, state.supported && canAdd);
  const facts = useAgentListFacts(workspaceId, agents);
  const checked = useAgentsReadiness(workspaceId, agents);
  const readinessFor = (agentId: string) => {
    const given = readinessOf?.(agentId);
    if (given !== undefined) return given;
    const read = checked.get(agentId);
    return read ? agentReadinessSummary(read) : null;
  };

  const importFile = async (file: File) => {
    const parsed = parseAgentFile(await file.text());
    if (!parsed.ok) {
      toast.error("Couldn't import the agent", { description: parsed.error });
      return;
    }
    try {
      // An Only me agent stays Only me, unless this workspace has no Only me chats.
      // If that can't be read, the server decides and says why it refuses.
      const onlyMeUnavailable =
        parsed.request.visibility === "private" &&
        (await client.getSessionTenancyCreateCapabilities(workspaceId).then(
          (capabilities) => !capabilities.canCreatePrivate,
          () => false,
        ));
      const request = onlyMeUnavailable
        ? { ...parsed.request, visibility: "workspace" as const }
        : parsed.request;
      const created = await client.createAgent(workspaceId, {
        ...request,
        editAccess: request.editAccess ?? "everyone",
      });
      state.replace((current) => [created, ...current]);
      toast.success("Agent imported", {
        description: onlyMeUnavailable
          ? `${created.name} is for everyone here: Only me chats aren't available.`
          : created.name,
      });
    } catch (error) {
      toast.error("Couldn't import the agent", { description: userErrorText(error) });
    }
  };

  const actions = (
    <>
      <input
        ref={fileInput}
        type="file"
        accept=".json,application/json"
        className="hidden"
        aria-hidden="true"
        tabIndex={-1}
        onChange={(event) => {
          const file = event.target.files?.[0];
          event.target.value = "";
          if (file) void importFile(file);
        }}
      />
      <AddAgentMenu onManual={createManually} onImport={() => fileInput.current?.click()} />
    </>
  );
  // Until the list loads nothing is offered, so no action shows and then
  // disappears. Switching All/Yours keeps the last list shown (`listed`), so
  // the header and the filter stay put and keep keyboard focus while the
  // other list loads. With no agents yet, the page itself asks for the first.
  const loaded = listed.value !== undefined;
  const noAgents = listedFilter === "all" && loaded && listed.value?.length === 0 && !state.error;
  const headerActions = state.supported && canAdd && loaded;
  const offered = featuredReadyMade(offers.offered);

  // The notes show only while the moved agents are here to see.
  const showTemplatesNote =
    !templatesNotice.dismissed && (agents ?? []).some((agent) => agent.origin === "bot_template");
  const showSlackNote =
    !slackNotice.dismissed && (agents ?? []).some((agent) => agent.origin === "slack_agent");
  const duplicates = duplicateAgentNames(agents ?? []);

  return (
    <>
      <PageHeader
        icon={<BotIcon />}
        title="Agents"
        description={AGENTS_SUBTITLE}
        actions={
          headerActions ? (
            <>
              {noAgents ? null : (
                <Button
                  type="button"
                  onClick={newAgent}
                  className="pointer-coarse:h-11"
                  data-new-agent=""
                >
                  <PlusIcon aria-hidden="true" />
                  New agent
                </Button>
              )}
              {actions}
            </>
          ) : undefined
        }
      />
      {showTemplatesNote || showSlackNote || duplicates.length > 0 ? (
        <div className="mt-6 grid gap-3">
          {showTemplatesNote ? (
            <Notice tone="info" onDismiss={templatesNotice.dismiss}>
              {BOT_TEMPLATES_MOVED}
            </Notice>
          ) : null}
          {showSlackNote ? (
            <Notice tone="info" onDismiss={slackNotice.dismiss}>
              {SLACK_AGENTS_MOVED}
            </Notice>
          ) : null}
          {duplicates.length > 0 ? <Notice>{duplicateNamesText(duplicates)}</Notice> : null}
        </div>
      ) : null}
      {!state.supported ? (
        <Notice className="mt-6">This server doesn't have agents yet.</Notice>
      ) : noAgents ? (
        <div data-agents-first="">
          {canAdd ? (
            <section
              aria-labelledby="first-agent"
              className="mx-auto mt-10 flex max-w-xl flex-col items-center text-center"
            >
              <h2
                id="first-agent"
                className="m-0 text-xl font-semibold tracking-tight text-balance text-og-fg"
              >
                What should your first agent do?
              </h2>
              <CreateWithChat
                className="mt-5 text-left"
                onSubmit={(text) =>
                  void navigate({ href: agentSetupHref(workspaceId, { describe: text }) })
                }
              />
            </section>
          ) : (
            <p className="mt-6 text-sm text-og-fg-muted">No agents here yet.</p>
          )}
          {canAdd && offered && offered.length > 0 ? (
            <Section title="Or start from a ready-made agent" className="mt-12">
              <ReadyMadeGrid workspaceId={workspaceId} templates={offered} />
            </Section>
          ) : null}
        </div>
      ) : (
        <div className="mt-6" data-agents-list="">
          {loaded ? (
            <div className="mb-3 flex items-center">
              <SegmentedControl
                size="sm"
                aria-label="Show"
                options={FILTER_OPTIONS}
                value={filter}
                onValueChange={setFilter}
              />
            </div>
          ) : null}
          <ContentSwap swapKey={listed.key} stale={listed.stale}>
            {listed.value === undefined ? (
              <CardsSkeleton />
            ) : state.error && listed.value.length === 0 ? (
              <ErrorMessage
                variant="inline"
                title="Couldn't load agents"
                {...apiErrorDetails(state.error)}
                action={
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={state.reload}
                    className="pointer-coarse:h-11"
                  >
                    Try again
                  </Button>
                }
              >
                Check your connection, then try again.
              </ErrorMessage>
            ) : listed.value.length === 0 ? (
              <p className="py-6 text-sm text-og-fg-muted" data-agents-empty-yours="">
                You haven't made an agent here yet.
              </p>
            ) : (
              <AgentCardGrid label="Agents" wide>
                {listed.value.map((agent) => {
                  const row = agentRowFacts(agent, facts, readinessFor(agent.id));
                  return (
                    <AgentCard
                      key={agent.id}
                      workspaceId={workspaceId}
                      agent={agent}
                      href={agentHref(agent)}
                      onOpen={() => open(agent)}
                      status={row.status}
                      starts={row.starts}
                      lastRun={row.lastRun}
                    />
                  );
                })}
              </AgentCardGrid>
            )}
          </ContentSwap>
          {canAdd && listedFilter === "all" && offered && offered.length > 0 ? (
            <Section title="Ready-made" className="mt-10">
              <ReadyMadeGrid workspaceId={workspaceId} templates={offered} />
            </Section>
          ) : null}
        </div>
      )}
      {state.supported && facts.withoutAgent > 0 ? (
        <p className="mt-4 mb-0 text-sm text-og-fg-muted" data-agents-automations-without="">
          {facts.withoutAgent === 1
            ? "1 automation runs without an agent. "
            : `${facts.withoutAgent} automations run without an agent. `}
          <a
            href={`/workspaces/${encodeURIComponent(workspaceId)}/automations`}
            className="og-link"
            onClick={(event) => {
              event.preventDefault();
              void navigate({
                to: "/workspaces/$workspaceId/automations",
                params: { workspaceId },
              });
            }}
          >
            See automations
          </a>
        </p>
      ) : null}
      {after}
    </>
  );
}

/** What the list says about each agent: its triggers, their sources and its last chat. */
interface AgentListFacts {
  /** Triggers by agent id; null while they load. */
  triggers: ReadonlyMap<string, ScheduledTask[]> | null;
  sources: readonly Pick<EventSource, "id" | "name" | "kind">[];
  /** Last run and whether it works now, by agent id. */
  activity: ReadonlyMap<string, AgentActivity>;
  /** Automations here that run without an agent. */
  withoutAgent: number;
  /** The GitHub App's handle ("@opengeni-ai"), once GitHub's status is read. */
  githubMention: string | null;
}

function useAgentListFacts(
  workspaceId: string,
  agents: readonly AgentSummary[] | undefined,
): AgentListFacts {
  const { client, githubStatus } = useAppContext();
  const [tasks, setTasks] = useState<ScheduledTask[] | null>(null);
  const [sources, setSources] = useState<EventSource[]>([]);
  useEffect(() => {
    let live = true;
    client.listScheduledTasks(workspaceId, { limit: 200 }).then(
      (list) => live && setTasks(list),
      () => live && setTasks([]),
    );
    client.listEventSources(workspaceId).then(
      (list) => live && setSources(list),
      () => undefined,
    );
    return () => {
      live = false;
    };
  }, [client, workspaceId]);
  const activity = useAgentsActivity(
    workspaceId,
    (agents ?? []).map((agent) => agent.id),
  );
  const triggers =
    tasks === null
      ? null
      : new Map((agents ?? []).map((agent) => [agent.id, agentTriggers(tasks, agent.id)] as const));
  const withoutAgent = (tasks ?? []).filter(
    (task) => !task.agentConfig.agentId && (task.action?.kind ?? "agent_turn") === "agent_turn",
  ).length;
  return {
    triggers,
    sources,
    activity,
    withoutAgent,
    githubMention: githubStatus?.mentionHandle ?? null,
  };
}

/** One agent's row: its status, what starts it and when it last ran. */
function agentRowFacts(
  agent: AgentSummary,
  facts: AgentListFacts,
  readiness: AgentReadinessSummary | null | undefined,
) {
  const triggers = facts.triggers?.get(agent.id) ?? null;
  const inSlack = agent.visibility !== "private" && agent.slack.length > 0;
  const now = new Date();
  const sentences = (triggers ?? []).map((task) =>
    agentTriggerSentence(t, agentTriggerShapeOfTask(task, facts.sources), {
      agentName: agent.name,
      now,
      githubMention: facts.githubMention,
    }),
  );
  return {
    status: agentStatus({
      triggers,
      inSlack,
      readiness,
      working: facts.activity.get(agent.id)?.working,
    }),
    starts:
      triggers === null
        ? ""
        : agentStartsWords(sentences, { inSlack }) +
          (triggers.length > 0 && !triggers.some((task) => task.status === "active")
            ? " · Off"
            : ""),
    lastRun: facts.activity.get(agent.id)?.lastRun ?? null,
  };
}

/**
 * The ⋯ beside New agent: the other ways to add one. New agent (Create with
 * chat and ready-made agents) is the header's one button.
 */
function AddAgentMenu({ onManual, onImport }: { onManual: () => void; onImport: () => void }) {
  return (
    <MoreMenu label="More ways to add an agent" size="md">
      <div className="w-64" data-add-agent="">
        <DropdownMenuItem onSelect={onManual} data-agent-create-manually="">
          <PencilLineIcon />
          Create manually
        </DropdownMenuItem>
        <DropdownMenuItem onSelect={onImport} title="Import an .agent.json or .bot.json file">
          <UploadIcon />
          Import from file
        </DropdownMenuItem>
      </div>
    </MoreMenu>
  );
}
