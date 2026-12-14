/**
 * New agent and guided setup (docs/agents.md, "Guided setup"). Without a
 * subject the page is New agent: describe what it should do (Create with
 * chat), or start from a ready-made agent. With one (`?template=` or
 * `?describe=`) it is that agent's setup card; Continue starts the setup
 * chat, where only the missing connections it uses are asked for and, for
 * a ready-made agent, a review turns it on.
 */
import { useMemo, useState, type FormEvent, type ReactNode } from "react";
import { ArrowUpIcon, BotIcon } from "lucide-react";
import {
  agentInitialsAvatar,
  type AgentTemplate,
  type SessionAvatar as Avatar,
} from "@opengeni/contracts";

import { Button } from "../../../ui/button";
import { DetailPage, DetailPageHeader } from "../../../ui/detail-page";
import { DetailSkeleton } from "../../../ui/detail-sheet";
import { ErrorMessage } from "../../../ui/error-message";
import { LogoTile } from "../../../ui/logo-tile";
import { Notice } from "../../../ui/notice";
import { PageHeader } from "../../../ui/page-header";
import { Section } from "../../../ui/section";
import { agentChatOpeningMessage } from "../../lib/agents";
import { useAppContext } from "../../app-context";
import { isPersonalWorkspace } from "../../lib/managed-self-context";
import { useNavigate } from "../../lib/navigation";
import { cn } from "../../lib/utils";
import { SessionAvatar } from "../session/session-avatar";
import { AgentCardGrid, ReadyMadeCard } from "./agent-cards";
import { AgentSetupCard, type AgentSetupDraft } from "./agent-setup-card";
import {
  agentSetupHref,
  featuredReadyMade,
  useReadyMadeOffers,
  viewerTimeZone,
} from "./agent-setup-offers";
import {
  AGENT_SETUP_METADATA_KEY,
  agentSetupChoiceMessage,
  agentSetupDefaultCadence,
  agentSetupDescribedInstructions,
  agentSetupEvents,
  agentSetupScheduleAlternative,
  agentSetupTemplatePosts,
  agentSetupTemplateInstructions,
  agentSuggestedWhen,
  initialAgentSetupChoice,
  parseAgentSetupChoice,
  type AgentSetupChoice,
  type AgentSetupRecord,
  type AgentSetupTool,
} from "./agent-setup-model";
import { useAgentSetupTools } from "./agent-setup-tools";

export { agentSetupHref, isFeaturedReadyMade } from "./agent-setup-offers";

/** What starting a setup chat sends: the visible message and the setup's own parts. */
export interface AgentSetupStart {
  /** The person's message: their choices in words. */
  text: string;
  /** The setup's guidance for the chat (session instructions). */
  instructions: string;
  profile: {
    title: string;
    description?: string | undefined;
    avatar?: Avatar | undefined;
  };
  metadata: Record<string, unknown>;
}
const EXAMPLES = [
  "Post a summary of merged pull requests to Slack every Friday",
  "Flag Linear issues with no owner each Monday",
];

/** A draft kept while the person signs in to a tool from the setup card, for an hour at most. */
const DRAFT_PREFIX = "opengeni.agentSetupDraft.v1:";
const DRAFT_MAX_AGE_MS = 60 * 60 * 1000;

function draftKey(workspaceId: string, subject: string): string {
  return `${DRAFT_PREFIX}${workspaceId}:${subject}`;
}

/** The draft kept for this setup, if any (and still fresh). */
export function readAgentSetupDraft(key: string, now = Date.now()): AgentSetupDraft | null {
  try {
    const raw = window.sessionStorage.getItem(key);
    if (!raw) return null;
    const value = JSON.parse(raw) as { savedAt?: unknown; choice?: unknown; shown?: unknown };
    const choice = parseAgentSetupChoice(value.choice);
    if (!choice || typeof value.savedAt !== "number" || now - value.savedAt > DRAFT_MAX_AGE_MS)
      return null;
    const shown = Array.isArray(value.shown)
      ? value.shown.filter((entry): entry is string => typeof entry === "string")
      : [];
    return { choice, shown };
  } catch {
    return null;
  }
}

export function saveAgentSetupDraft(key: string, draft: AgentSetupDraft, now = Date.now()) {
  try {
    window.sessionStorage.setItem(key, JSON.stringify({ savedAt: now, ...draft }));
  } catch {
    // Storage full or off: the card starts over after signing in.
  }
}

function forgetAgentSetupDraft(key: string) {
  try {
    window.sessionStorage.removeItem(key);
  } catch {
    // Nothing kept.
  }
}

/**
 * Describe an agent and a chat sets it up with you. Shaped like the
 * composer, so it reads as starting a chat.
 */
export function CreateWithChat({
  onSubmit,
  autoFocus = false,
  className,
}: {
  onSubmit: (text: string) => void;
  autoFocus?: boolean | undefined;
  className?: string | undefined;
}) {
  const [text, setText] = useState("");
  const submit = (event?: FormEvent) => {
    event?.preventDefault();
    const prompt = text.trim();
    if (prompt) onSubmit(prompt);
  };
  return (
    <form onSubmit={submit} className={cn("w-full", className)} data-create-with-chat="">
      <label htmlFor="create-with-chat" className="sr-only">
        What should the agent do?
      </label>
      <div className="rounded-[14px] border border-border bg-surface shadow-xs transition-colors focus-within:border-border-strong">
        <textarea
          // The box shows focus, like the composer, so the field draws no ring of its own.
          style={{ outline: "none" }}
          id="create-with-chat"
          autoFocus={autoFocus}
          value={text}
          maxLength={2000}
          onChange={(event) => setText(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
              event.preventDefault();
              submit();
            }
          }}
          rows={2}
          placeholder="Describe what the agent should do"
          className="block min-h-[4.5rem] w-full resize-none bg-transparent px-4 pt-3 text-base text-fg placeholder:text-fg-subtle focus:outline-hidden focus-visible:outline-hidden md:text-sm"
        />
        <div className="flex items-center justify-end gap-2 px-3 pb-3">
          <Button
            type="submit"
            size="sm"
            disabled={!text.trim()}
            className="pointer-coarse:h-11"
            data-create-submit=""
          >
            Create with chat
            <ArrowUpIcon aria-hidden="true" />
          </Button>
        </div>
      </div>
      <div className="mt-2 flex flex-wrap gap-1.5" aria-label="Examples">
        {EXAMPLES.map((example) => (
          <button
            key={example}
            type="button"
            onClick={() => setText(example)}
            className="max-w-full truncate rounded-full px-2.5 py-1 text-xs text-fg-muted ring-1 ring-border transition-colors hover:bg-hover hover:text-fg pointer-coarse:py-2"
          >
            {example}
          </button>
        ))}
      </div>
    </form>
  );
}

/** Ready-made agents as cards, each opening its setup. */
export function ReadyMadeGrid({
  workspaceId,
  templates,
  marked = false,
  className,
}: {
  workspaceId: string;
  templates: readonly AgentTemplate[];
  marked?: boolean | undefined;
  className?: string | undefined;
}) {
  const navigate = useNavigate();
  const timeZone = viewerTimeZone();
  return (
    <AgentCardGrid label="Ready-made agents" className={className} data-ready-made-agents="">
      {templates.map((template) => {
        const href = agentSetupHref(workspaceId, { template: template.key });
        return (
          <ReadyMadeCard
            key={template.key}
            workspaceId={workspaceId}
            template={template}
            href={href}
            marked={marked}
            suggested={agentSuggestedWhen(template, timeZone)}
            onOpen={() => void navigate({ href })}
          />
        );
      })}
    </AgentCardGrid>
  );
}

export function AgentSetupPage({
  workspaceId,
  templateKey,
  describe,
  startChat,
  footer,
  startUnavailable,
  onConnect,
}: {
  workspaceId: string;
  templateKey?: string | undefined;
  describe?: string | undefined;
  /** Starts the setup chat and opens it; false when it couldn't (and said why). */
  startChat: (start: AgentSetupStart) => Promise<boolean>;
  /** Quiet words beside Continue: the model the chat uses and who pays. */
  footer?: ReactNode | undefined;
  /** Why a chat can't start here (no model), if so. */
  startUnavailable?: string | null | undefined;
  /** Connects one tool and comes back to this page (its usual sign-in); the card keeps its draft. */
  onConnect?: ((tool: AgentSetupTool) => void) | undefined;
}) {
  const navigate = useNavigate();
  const offers = useReadyMadeOffers(workspaceId);
  const featured = featuredReadyMade(offers.offered);
  const back = {
    label: "Agents",
    onClick: () =>
      void navigate({
        to: "/workspaces/$workspaceId/agents",
        params: { workspaceId },
      }),
  };
  if (!templateKey && !describe?.trim()) {
    return (
      <DetailPage back={back}>
        <div data-new-agent-page="">
          <PageHeader
            title="New agent"
            description="Describe what it should do. A chat sets it up with you."
          />
          <CreateWithChat
            autoFocus
            className="mt-6"
            onSubmit={(text) =>
              void navigate({
                href: agentSetupHref(workspaceId, { describe: text }),
              })
            }
          />
          {featured && featured.length > 0 ? (
            <Section title="Ready-made" className="mt-10">
              <ReadyMadeGrid workspaceId={workspaceId} templates={featured} />
            </Section>
          ) : null}
        </div>
      </DetailPage>
    );
  }
  if (templateKey) {
    const template = offers.templates?.find((entry) => entry.key === templateKey);
    const addedId = offers.added?.get(templateKey) ?? null;
    return (
      <DetailPage back={back}>
        {offers.templates === null ? (
          <DetailSkeleton sections={2} />
        ) : !template ? (
          <ErrorMessage title="This ready-made agent isn't available">
            It isn't offered on this server. Go back to Agents to choose another.
          </ErrorMessage>
        ) : (
          <AgentSetupSubject
            key={template.key}
            workspaceId={workspaceId}
            template={template}
            addedId={addedId}
            startChat={startChat}
            footer={footer}
            startUnavailable={startUnavailable}
            onConnect={onConnect}
          />
        )}
      </DetailPage>
    );
  }
  return (
    <DetailPage back={back}>
      <AgentSetupSubject
        key={`describe:${describe}`}
        workspaceId={workspaceId}
        describe={describe!.trim()}
        template={null}
        addedId={null}
        startChat={startChat}
        footer={footer}
        startUnavailable={startUnavailable}
        onConnect={onConnect}
      />
    </DetailPage>
  );
}

function AgentSetupSubject({
  workspaceId,
  template,
  describe,
  addedId,
  startChat,
  footer,
  startUnavailable,
  onConnect,
}: {
  workspaceId: string;
  template: AgentTemplate | null;
  describe?: string | undefined;
  addedId: string | null;
  startChat: (start: AgentSetupStart) => Promise<boolean>;
  footer?: ReactNode | undefined;
  startUnavailable?: string | null | undefined;
  onConnect?: ((tool: AgentSetupTool) => void) | undefined;
}) {
  const navigate = useNavigate();
  const context = useAppContext();
  const tools = useAgentSetupTools(workspaceId, template);
  const [busy, setBusy] = useState(false);
  const timeZone = viewerTimeZone();
  const name = template?.name ?? "New agent";
  // The choices made before signing in to a tool from the card, kept for this page.
  const keepKey = draftKey(workspaceId, template ? template.key : `describe:${describe ?? ""}`);
  const [draft] = useState(() => readAgentSetupDraft(keepKey));
  // Where events don't run, Event says why and it starts on a schedule or when asked.
  const eventsEnabled = context.clientConfig?.eventTriggers?.enabled === true;
  // Slack channel messages never start work in a Personal workspace.
  const slackChannels = !isPersonalWorkspace(
    context.workspaces?.find((row) => row.id === workspaceId) ?? null,
    context.managedSelfContext,
  );
  const events = useMemo(
    () => agentSetupEvents(template, undefined, { slackChannels }),
    [slackChannels, template],
  );
  const defaultCadence = useMemo(
    () => agentSetupDefaultCadence(template, timeZone),
    [template, timeZone],
  );
  const start = async (choice: AgentSetupChoice) => {
    if (busy || !tools) return;
    setBusy(true);
    const record: AgentSetupRecord = template
      ? { v: 1, templateKey: template.key, choice }
      : { v: 1, describe: describe ?? "", choice };
    const said = agentSetupChoiceMessage(choice, events, tools);
    const started = await startChat(
      template
        ? {
            text: said,
            instructions: agentSetupTemplateInstructions({
              template,
              choice,
              events,
              tools,
            }),
            profile: {
              title: `Set up ${template.name}`,
              ...(template.description ? { description: template.description } : {}),
              avatar: template.avatar ?? agentInitialsAvatar(template.name, template.key),
            },
            metadata: { [AGENT_SETUP_METADATA_KEY]: record },
          }
        : {
            text: `${agentChatOpeningMessage(describe ?? "", timeZone)}\n\n${said}`,
            instructions: agentSetupDescribedInstructions({
              choice,
              events,
              tools,
            }),
            profile: { title: "New agent" },
            metadata: { [AGENT_SETUP_METADATA_KEY]: record },
          },
    ).catch(() => false);
    if (started) forgetAgentSetupDraft(keepKey);
    else setBusy(false);
  };
  return (
    <div data-agent-setup={template?.key ?? "describe"}>
      <DetailPageHeader
        leading={
          template ? (
            <SessionAvatar
              avatar={template.avatar ?? agentInitialsAvatar(template.name, template.key)}
              name={template.name}
              workspaceId={workspaceId}
              seed={template.key}
              size="lg"
            />
          ) : (
            <LogoTile size="lg" name="New agent" icon={<BotIcon />} />
          )
        }
        title={name}
        meta={template ? (template.description ? [template.description] : undefined) : undefined}
      />
      {describe ? (
        <p
          className="mt-4 mb-0 text-sm leading-6 whitespace-pre-wrap text-fg"
          data-setup-describe=""
        >
          {describe}
        </p>
      ) : null}
      <div className="mt-6 flex max-w-2xl flex-col gap-4">
        {addedId ? (
          <Notice
            title={`${name} is already here`}
            action={
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="pointer-coarse:h-11"
                onClick={() =>
                  void navigate({
                    to: "/workspaces/$workspaceId/agents/$agentId",
                    params: { workspaceId, agentId: addedId },
                  })
                }
              >
                Open {name}
              </Button>
            }
          >
            Setting it up again adds a second one.
          </Notice>
        ) : null}
        <p className="m-0 text-sm leading-6 text-fg-muted">
          {template
            ? "Pick when it runs, what it can use and where it reports. A chat then takes a first look, and you turn it on after reviewing it."
            : "Choose when it runs and the tools to start with. A chat drafts the agent with you, and saves it once you confirm."}
        </p>
        {tools === null ? (
          <DetailSkeleton sections={1} />
        ) : (
          <AgentSetupCard
            workspaceId={workspaceId}
            agentName={name}
            initial={
              draft?.choice ??
              initialAgentSetupChoice({
                template,
                tools,
                timeZone,
                describe,
                eventsEnabled,
                slackChannels,
              })
            }
            initialShown={draft?.shown}
            events={events}
            eventsEnabled={eventsEnabled}
            tools={tools}
            defaultCadence={defaultCadence}
            scheduleAlternative={agentSetupScheduleAlternative(template)}
            postsDefault={agentSetupTemplatePosts(template)}
            suggested={(template?.setup?.connections ?? []).map((connection) =>
              connection.provider.trim().toLowerCase(),
            )}
            sources={template?.setup?.sources}
            busy={busy}
            disabled={Boolean(startUnavailable)}
            footer={startUnavailable ?? footer}
            onConnect={
              onConnect
                ? (tool, next) => {
                    saveAgentSetupDraft(keepKey, next);
                    onConnect(tool);
                  }
                : undefined
            }
            onContinue={(choice) => void start(choice)}
          />
        )}
      </div>
    </div>
  );
}
