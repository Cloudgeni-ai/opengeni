/**
 * "Add automation" on an agent's page (docs/agents.md, When it works): outcomes
 * first (an issue gets a label, a pull request opens, on a schedule, someone
 * mentions it), each saved like a suggested trigger. Every run opens the
 * agent's repositories (its Repositories), so a schedule asks for none; a
 * GitHub trigger fires for them, or can be narrowed to some. "Other events"
 * opens the source picker, which comes from the source
 * catalog (`agentTriggerOptions`): a schedule, the person's sources and every
 * kind they can still add. A kind not added yet shows its setup step right
 * here: Opengeni adds GitHub, Slack or This workspace in place, a webhook is
 * created in place and shows its URL, an app's webhook (Linear, Sentry,
 * Tailscale, Azure Monitor or another app) is created in place and takes the secret that app shows,
 * or for an app that can't sign the one the person added to the URL (one field, kept
 * only on the server and never shown again), GitHub not yet connected makes
 * Connect GitHub the one action, and any other kind (Gmail's mailbox, an MCP
 * server) opens Add a source. A suggested
 * trigger arrives filled in and asks only for what it lacks. The note is
 * optional: each run gets the event and the agent's Instructions do the rest.
 * It saves an ordinary automation shared like the agent; each run starts a
 * new chat with the agent (the server's rule for an agent's automations).
 * "Open full form" opens the automation form at the suggestion, or at the
 * source picked, with the note and chat choice. Its Cancel and Save come
 * back here.
 */
import { useEffect, useMemo, useRef, useState } from "react";
import { agentRepositoryOn } from "@opengeni/contracts";
import type {
  Agent,
  AgentTemplateTrigger,
  AutomationTemplateEventSource,
  CreateScheduledTaskRequest,
  EventSource,
  ReadyEventSource,
  ScheduledTask,
} from "@opengeni/sdk";

import { AutomationWhenField } from "../../../components/automations/automation-when-field";
import { automationCadenceWords } from "../../../components/automations/automation-model";
import { ChoiceCard, ChoiceCards } from "../../../ui/choice-cards";
import {
  automationTemplateSourceChoice,
  eventSourceFitsTemplate,
} from "../../../components/automations/automation-template-model";
import { EventTriggersField } from "../../../components/automations/event-trigger-editor";
import {
  createEventSourceRequest,
  eventSourceAddLabel,
  eventSourceChoiceName,
  eventSourceChoiceSecretIsOwn,
  eventSourceChoices,
  pastedWebhookSetup,
  type EventSourceChoice,
} from "../../../components/automations/event-source-model";
import { useEventSourceStandIns } from "../../../components/automations/event-source-stand-ins";
import {
  EventSourceTile,
  eventSourceLogoResolver,
} from "../../../components/automations/event-source-tile";
import { eventTypesLabel } from "../../../components/automations/event-trigger-model";
import { PastedWebhookSteps } from "../../../components/automations/pasted-webhook-steps";
import type { AutomationDraft } from "../../../components/automations/automation-model";
import { CopyField } from "../../../ui/copy-field";
import { Field, FieldStack, TextArea, TextInput } from "../../../ui/field";
import { FormDialog } from "../../../ui/form-dialog";
import { Notice } from "../../../ui/notice";
import { SelectMenu } from "../../../ui/select-menu";
import { apiErrorFacts, isApiError, userErrorText } from "../../../ui/api-error";
import { useAppContext } from "../../app-context";
import { t } from "../../lib/console-text";
import { githubConnectedOf, githubConnectHref } from "../../lib/github-connect";
import { useNavigate } from "../../lib/navigation";
import { toast } from "../../lib/toast";
import {
  canChooseRunsAsWorkspace,
  createScheduledTaskRunningAs,
  RunsAsField,
  type ScheduledTaskRunAs,
} from "../../lib/scheduled-task-run-as";
import { automationNeedsSharing } from "../../../components/automations/automation-sharing";
import {
  agentTriggerAwaitsSecret,
  agentTriggerCreateRequest,
  agentTriggerRepositoryEvents,
  AGENT_TRIGGER_CHAT_REPOSITORIES_MAX,
  agentTriggerDraftForPick,
  agentTriggerDraftFromSuggestion,
  agentTriggerIssues,
  agentTriggerMessage,
  agentTriggerMissingSource,
  agentTriggerOptions,
  agentTriggerPickKey,
  agentTriggerSaveError,
  agentTriggerSecretIssue,
  agentTriggerSourceStep,
  agentTriggerWithSources,
  agentTriggerChatWords,
  AGENT_TRIGGER_NEW_CHAT,
  type AgentTriggerChat,
  type AgentTriggerOption,
  type AgentTriggerPick,
  type AgentTriggerSetup,
} from "./agent-trigger-model";
import { AgentTriggerPicker } from "./agent-trigger-picker";
import { AgentTriggerRepositories } from "./agent-trigger-repositories";
import { gitHubRepositoryResource } from "../../lib/session-tools";
import { AgentTriggerChatField } from "./agent-trigger-chat-field";
import {
  AGENT_TRIGGER_DEFAULT_LABEL,
  agentTriggerConfirmation,
  agentTriggerOutcomeCards,
  agentTriggerOutcomeSuggestion,
  agentTriggerSentence,
  agentTriggerShapeOfSuggestion,
  type AgentTriggerOutcome,
} from "./agent-trigger-words";

// The one-click add beside the dialog, for pages outside this package (Enable).
export { addAgentSuggestedTrigger, agentTriggerSaveError } from "./agent-trigger-model";
export { agentTriggerRunsAs } from "./agent-trigger-words";

/** The repositories a run opens, in a few words: "acme/api and 2 more". */
function openedWords(names: readonly string[]): string {
  if (names.length <= 1) return names[0] ?? "";
  if (names.length === 2) return `${names[0]} and ${names[1]}`;
  return `${names[0]} and ${names.length - 1} more`;
}

export interface AgentTriggerDialogProps {
  /** The agent it starts; a guided setup's agent before it is added has only these. */
  agent: Pick<Agent, "id" | "name" | "visibility" | "repositories">;
  workspaceId: string;
  /** A suggested trigger to start from; undefined starts at the picker. */
  suggestion?: AgentTemplateTrigger | undefined;
  /** Repositories (`owner/name`) a GitHub trigger starts narrowed to; the person can change them. */
  repositories?: readonly string[] | undefined;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /**
   * Keeps its picks (source, event, filters, a webhook made here) while
   * closed, for a caller that opens it again for the same choice.
   */
  keepWhileClosed?: boolean | undefined;
  /** The automation it saved. */
  /** `unconfirmed`: it was saved, but whether it's on couldn't be read. */
  onCreated: (task: ScheduledTask, options?: { unconfirmed?: boolean }) => void;
  /**
   * Saves the automation in place of `createScheduledTask`, for a caller
   * that keeps it elsewhere (a guided setup, which adds it at most once).
   */
  createTask?: ((request: CreateScheduledTaskRequest) => Promise<ScheduledTask>) | undefined;
  /** Saving it turns the agent on with it (a guided setup's last step): it reads Turn on. */
  turnsOn?: boolean | undefined;
  /**
   * A webhook the suggestion still needs is created right here (Create
   * webhook, then its URL and secret) rather than on the Add a source page,
   * so a guided setup never leaves its chat for it.
   */
  webhookHere?: boolean | undefined;
  /**
   * Names the webhook Create webhook makes (with its kind) so the server
   * makes it once for this caller: another tab or a retry gets the same
   * source and URL, without its secret. A guided setup passes its chat.
   */
  webhookKey?: string | undefined;
  /**
   * Each run starts a new chat with the agent (a guided setup's trigger,
   * which the server saves that way): it offers no Chat choice.
   */
  newChatEachRun?: boolean | undefined;
  /**
   * The full New automation form, for settings this dialog doesn't show,
   * starting at the source picked here when there is one, with the note,
   * chat choice and chosen repositories.
   */
  onOpenFullForm?: ((start: AgentTriggerFullFormStart) => void) | undefined;
  /** The "Add a source" page, at the kind a trigger needs. */
  onAddSource: (choice?: EventSourceChoice) => void;
}

/** What the dialog had when it handed over to the full form. */
export interface AgentTriggerFullFormStart {
  sourceId?: string | undefined;
  note?: string | undefined;
  chat?: AgentTriggerChat | undefined;
  /** Chosen `owner/name`s the form's GitHub triggers are narrowed to; none covers all. */
  repositories?: readonly string[] | undefined;
  /** The workspace, when it was chosen here. */
  runAs?: ScheduledTaskRunAs | undefined;
}

/**
 * The full form's history state: the note, chat choice and repositories stay
 * out of the address, so links and analytics never carry them.
 */
export function agentTriggerFullFormState(start: AgentTriggerFullFormStart) {
  const repositories = start.repositories?.length ? [...start.repositories] : undefined;
  const runAs = start.runAs === "workspace" ? start.runAs : undefined;
  return start.note || start.chat || repositories || runAs
    ? {
        state: {
          agentTriggerStart: { note: start.note, chat: start.chat, repositories, runAs },
        },
      }
    : {};
}

export function AgentTriggerDialog(props: AgentTriggerDialogProps) {
  // Each opening starts again, and nothing is read while closed, unless the
  // caller keeps it for reopening.
  if (!props.open && !props.keepWhileClosed) return null;
  return <AgentTriggerDialogBody key={props.suggestion?.name ?? ""} {...props} />;
}

/** Where events don't run: no sources, the same array every render. */
const NO_SOURCES: EventSource[] = [];

type TaskClient = Parameters<typeof createScheduledTaskRunningAs>[0];

/** The automation calls a save makes, bound to the client. */
function pickTaskClient(client: TaskClient): TaskClient {
  return {
    createScheduledTask: client.createScheduledTask.bind(client),
    deleteScheduledTask: client.deleteScheduledTask.bind(client),
    getScheduledTask: client.getScheduledTask.bind(client),
    pauseScheduledTask: client.pauseScheduledTask.bind(client),
    resumeScheduledTask: client.resumeScheduledTask.bind(client),
  };
}

function AgentTriggerDialogBody({
  agent,
  workspaceId,
  suggestion,
  repositories: startRepositories,
  open,
  onOpenChange,
  onCreated,
  createTask,
  turnsOn,
  webhookHere,
  webhookKey,
  newChatEachRun,
  onOpenFullForm,
  onAddSource,
}: AgentTriggerDialogProps) {
  const context = useAppContext();
  const { client } = context;
  const navigate = useNavigate();
  const eventTriggers = context.clientConfig?.eventTriggers?.enabled === true;
  const githubConnected = githubConnectedOf(context.githubStatus?.status);
  const visibility = agent.visibility === "private" ? "private" : "workspace";
  // An Only me agent's triggers are Only me, so they run as the person.
  const canRunAsWorkspace =
    visibility === "workspace" &&
    canChooseRunsAsWorkspace({
      clientConfig: context.clientConfig,
      accessContext: context.accessContext,
      workspaceId,
      workspace: context.workspaces.find((item) => item.id === workspaceId),
    });
  const [runAs, setRunAs] = useState<ScheduledTaskRunAs>("creator");
  const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;

  // The person's sources, with the ones added here.
  const loaded = useTriggerSources(workspaceId, eventTriggers);
  const [added, setAdded] = useState<EventSource[]>([]);
  const mine = useMemo(() => {
    if (!eventTriggers) return NO_SOURCES;
    // A source added before the list arrives is shown at once.
    if (!loaded.sources) return added.length > 0 ? added : undefined;
    if (added.length === 0) return loaded.sources;
    // A source changed here (its secret set) replaces the one read on opening.
    const current = loaded.sources.map(
      (source) => added.find((entry) => entry.id === source.id) ?? source,
    );
    const extra = added.filter((source) => !loaded.sources!.some((s) => s.id === source.id));
    return [...current, ...extra];
  }, [added, eventTriggers, loaded.sources]);
  const standIns = useEventSourceStandIns({
    client,
    workspaceId,
    sources: mine,
    readySources: loaded.ready,
    workspaceEvents: eventTriggers,
  });
  const formSources = standIns.sources;
  const sourceLogo = useMemo(
    () =>
      eventSourceLogoResolver(context.workspaceCapabilityCatalog ?? [], (path) =>
        client.catalogAssetUrl(path),
      ),
    [client, context.workspaceCapabilityCatalog],
  );
  const options = useMemo(
    () =>
      agentTriggerOptions(t, {
        choices: eventSourceChoices(t),
        sources: formSources,
        eventTriggers,
        githubConnected,
      }),
    [eventTriggers, formSources, githubConnected],
  );

  // Without a suggestion it starts at the outcomes; only a schedule needs no pick.
  const [pick, setPick] = useState<AgentTriggerPick | null>(() =>
    suggestion || eventTriggers ? null : { kind: "schedule" },
  );
  // What should start it, outcome first; "other" opens the source picker.
  const [outcome, setOutcome] = useState<AgentTriggerOutcome | "other" | null>(() =>
    suggestion ? null : eventTriggers ? null : "schedule",
  );
  const [label, setLabel] = useState(AGENT_TRIGGER_DEFAULT_LABEL);
  const outcomeSuggestion =
    outcome && outcome !== "schedule" && outcome !== "other"
      ? (agentTriggerOutcomeSuggestion(outcome, { agentName: agent.name, label }) ?? undefined)
      : undefined;
  // The suggestion the dialog was opened at, or the one an outcome stands for.
  const activeSuggestion = suggestion ?? outcomeSuggestion;
  const [draft, setDraft] = useState<AutomationDraft>(() =>
    suggestion
      ? agentTriggerDraftFromSuggestion(suggestion, { timeZone })
      : agentTriggerDraftForPick({ kind: "schedule" }, { timeZone }),
  );
  // Triggers still waiting for a source take the person's own once sources load.
  const [filledFrom, setFilledFrom] = useState<EventSource[] | undefined>(undefined);
  if (formSources !== filledFrom) {
    setFilledFrom(formSources);
    const events = agentTriggerWithSources(draft.events, formSources);
    if (events !== draft.events) setDraft({ ...draft, events });
  }
  const [showEvents, setShowEvents] = useState(false);
  const [webhook, setWebhook] = useState<{
    sourceId: string;
    url: string;
    secret?: string | undefined;
  } | null>(null);
  const [issues, setIssues] = useState<ReturnType<typeof agentTriggerIssues>>({});
  const [chat, setChat] = useState<AgentTriggerChat>(AGENT_TRIGGER_NEW_CHAT);
  const [chatIssue, setChatIssue] = useState<string | undefined>(undefined);
  const [error, setError] = useState<string | null>(null);
  // Refused until shared, for these triggers: the button then says it shares.
  const [sharing, setSharing] = useState<AutomationDraft["events"] | null>(null);
  const shares = sharing !== null && sharing === draft.events;
  // Kept closed: a webhook's signing secret, shown once, isn't kept, only its
  // source and URL. Opened again: what went wrong before was reported.
  useEffect(() => {
    if (open) setError(null);
    else
      setWebhook((shown) => (shown?.secret ? { sourceId: shown.sourceId, url: shown.url } : shown));
  }, [open]);
  // A pasted webhook's secret: typed here, read once on save, never kept in
  // state or shown again. The field is uncontrolled, so the value isn't
  // mirrored into the page's HTML.
  const secretField = useRef<HTMLInputElement>(null);
  // Where focus goes after the field closes: back to Replace.
  const [focusReplace, setFocusReplace] = useState(false);
  const [secretIssue, setSecretIssue] = useState<string | undefined>(undefined);
  const [replacingSecret, setReplacingSecret] = useState<string | null>(null);
  const update = (patch: Partial<AutomationDraft>) => {
    setDraft((current) => ({ ...current, ...patch }));
    setIssues({});
    setError(null);
  };
  const chooseOutcome = (next: AgentTriggerOutcome | "other") => {
    setOutcome(next);
    setIssues({});
    setError(null);
    setShowEvents(false);
    if (next === "schedule") {
      choose({ kind: "schedule" });
      return;
    }
    setPick(null);
    const nextSuggestion =
      next === "other"
        ? undefined
        : agentTriggerOutcomeSuggestion(next, { agentName: agent.name, label });
    if (nextSuggestion) {
      setDraft((current) => ({
        ...agentTriggerDraftFromSuggestion(nextSuggestion, { sources: formSources, timeZone }),
        instructions: current.instructions,
      }));
    }
  };
  const changeLabel = (next: string) => {
    setLabel(next);
    const nextSuggestion = agentTriggerOutcomeSuggestion("issue_labelled", {
      agentName: agent.name,
      label: next,
    });
    if (nextSuggestion) {
      const events = agentTriggerDraftFromSuggestion(nextSuggestion, {
        sources: formSources,
        timeZone,
      }).events;
      setDraft((current) => ({ ...current, events }));
    }
  };
  const choose = (next: AgentTriggerPick) => {
    setPick(next);
    setIssues({});
    setError(null);
    setSecretIssue(undefined);
    setReplacingSecret(null);
    setFocusReplace(false);
    setDraft((current) => agentTriggerDraftForPick(next, { note: current.instructions, timeZone }));
  };

  const option: AgentTriggerOption | undefined = pick
    ? options.find((entry) => entry.key === agentTriggerPickKey(pick))
    : undefined;
  const picked = Boolean(activeSuggestion) || pick !== null;
  const isSchedule = picked && pick?.kind !== "new" && draft.events.triggers.length === 0;

  // What still stands before saving: a new kind's setup, or a suggestion's missing source.
  const missing =
    activeSuggestion && !isSchedule ? agentTriggerMissingSource(draft, formSources) : undefined;
  const missingChoice = missing ? automationTemplateSourceChoice(missing) : undefined;
  const setupChoice: EventSourceChoice | undefined =
    pick?.kind === "new" ? pick.choice : missingChoice;
  const setup: AgentTriggerSetup | undefined =
    pick?.kind === "new"
      ? (option?.setup ?? "add_source")
      : missing
        ? webhookHere && missingChoice === "webhook"
          ? "create_webhook"
          : agentTriggerSourceStep(missing, { githubConnected })
        : undefined;
  // A suggestion's GitHub, Slack or This workspace source is added when it saves.
  const setupReady = !setup || (activeSuggestion !== undefined && setup === "create");
  // A picked Linear, Sentry or other app webhook: its secret is pasted here.
  const pickedSource =
    pick?.kind === "source"
      ? formSources?.find((source) => source.id === pick.sourceId)
      : undefined;
  const pasted = pickedSource ? pastedWebhookSetup(t, pickedSource) : null;
  const awaitingSecret =
    pasted !== null &&
    (agentTriggerAwaitsSecret(pickedSource) || replacingSecret === pickedSource?.id);
  const ready = setupReady && !awaitingSecret;

  // A GitHub event's run can open only the repositories it is given.
  const isGitHubTrigger = (trigger: AutomationDraft["events"]["triggers"][number]) =>
    formSources?.find((source) => source.id === trigger.sourceId)?.kind === "github" ||
    (!trigger.sourceId && trigger.templateSource?.kind === "github");
  const listensOnGitHub = draft.events.triggers.some(isGitHubTrigger);
  const repositories = context.githubRepos ?? [];
  // The agent's own repositories that are on: a GitHub trigger fires for these
  // unless narrowed, and every run opens them. An agent without any fires for
  // every one; one whose repositories are all off fires for none of them.
  const hasAgentRepositories = (agent.repositories ?? []).length > 0;
  const agentRepositories = (agent.repositories ?? []).filter(agentRepositoryOn);
  const agentRepositoriesAllOff = hasAgentRepositories && agentRepositories.length === 0;
  // Named as GitHub names them now (for the schedule sentence, the saved name
  // when the catalog lacks it).
  const narrowable =
    agentRepositories.length > 0
      ? agentRepositories.map((repo) => ({
          id: repo.githubRepositoryId,
          fullName:
            repositories.find((entry) => entry.id === repo.githubRepositoryId)?.fullName ??
            repo.fullName,
        }))
      : repositories;
  // A trigger is narrowed by name, so only to a name the loaded catalog
  // confirms for that repository: a stored name may be an old one its events
  // no longer carry (before the catalog loads, or for someone who can't read it).
  const narrowChoices =
    context.githubCatalogReady === false
      ? []
      : hasAgentRepositories
        ? repositories.filter((entry) =>
            agentRepositories.some((repo) => repo.githubRepositoryId === entry.id),
          )
        : repositories;
  const narrowShown = narrowChoices.length > 0;
  // Chosen `owner/name`s; none covers the agent's repositories, or every one.
  const [chosenRepositories, setChosenRepositories] = useState<string[]>(() => [
    ...(startRepositories ?? []),
  ]);

  const leave = (go: () => void) => {
    onOpenChange(false);
    go();
  };
  const connectGitHub = () => leave(() => void navigate({ href: githubConnectHref(workspaceId) }));

  /** Adds a source of the chosen kind; its events can start the agent right away. */
  const addSourceHere = async (choice: EventSourceChoice, idempotencyKey?: string) => {
    const request = createEventSourceRequest(t, { choice, name: "", visibility });
    const keyed =
      idempotencyKey && request.kind === "webhook"
        ? // Visibility is in the key: the same key with another request is refused.
          { ...request, idempotencyKey: `${idempotencyKey}:${visibility}` }
        : null;
    let created;
    try {
      created = await client.createEventSource(workspaceId, keyed ?? request);
    } catch (refusal) {
      // The key made one from another view's request (another language or visibility).
      if (keyed && (refusal as { status?: unknown } | null)?.status === 409) {
        throw new Error("This webhook was already added in another view. Reload to use it.", {
          cause: refusal,
        });
      }
      // An older server refuses the key; it still takes the rest.
      if (!keyed || !refusesIdempotencyKey(refusal)) throw refusal;
      created = await client.createEventSource(workspaceId, request);
    }
    setAdded((current) => [...current, created.source]);
    return created;
  };

  const submit = async (): Promise<boolean> => {
    setError(null);
    if (!picked) {
      setIssues({ when: "Choose what starts it." });
      return false;
    }
    if (outcome === "issue_labelled" && !label.trim()) {
      setIssues({ when: "Type the label that starts it." });
      return false;
    }
    if (setup === "connect_github") {
      connectGitHub();
      return false;
    }
    if (setup === "add_source") {
      leave(() => onAddSource(setupChoice));
      return false;
    }
    if (setup === "create_webhook" && missing && missingChoice) {
      // Only on this press: the webhook is added to the workspace and its
      // URL and secret show; the agent and its trigger wait for Turn on.
      try {
        // One made since this opened (another tab or view) is used, with its
        // URL; its secret was shown where it was made.
        const listed = await client.listEventSources(workspaceId).catch(() => null);
        // Only one that delivers: a turned-off webhook is no use to an alert.
        const existing = listed?.find(
          (source) => source.status === "active" && eventSourceFitsTemplate(missing, source),
        );
        let source: EventSource;
        if (existing) {
          source = existing;
          setAdded((current) =>
            current.some((entry) => entry.id === existing.id) ? current : [...current, existing],
          );
          setWebhook({ sourceId: existing.id, url: existing.webhookUrl ?? "" });
        } else {
          // Keyed, so two tabs pressing it together still make one webhook;
          // the one that didn't make it gets no secret.
          const created = await addSourceHere(
            missingChoice,
            webhookKey ? `${webhookKey}:${missing.kind}` : undefined,
          );
          source = created.source;
          setWebhook({
            sourceId: created.source.id,
            url: created.source.webhookUrl ?? "",
            secret: created.signingSecret,
          });
        }
        setDraft((current) => ({
          ...current,
          events: {
            ...current.events,
            triggers: current.events.triggers.map((trigger) =>
              !trigger.sourceId && trigger.templateSource?.kind === missing.kind
                ? { ...trigger, sourceId: source.id }
                : trigger,
            ),
          },
        }));
      } catch (caught) {
        setError(userErrorText(caught));
      }
      return false;
    }
    if (
      pick?.kind === "new" &&
      (setup === "create" || setup === "create_webhook" || setup === "create_pasted")
    ) {
      try {
        const created = await addSourceHere(pick.choice);
        if (setup === "create_webhook" && created.source.webhookUrl) {
          setWebhook({
            sourceId: created.source.id,
            url: created.source.webhookUrl,
            secret: created.signingSecret,
          });
        }
        choose({ kind: "source", sourceId: created.source.id });
      } catch (caught) {
        setError(userErrorText(caught));
      }
      return false;
    }
    if (awaitingSecret && pickedSource && pasted) {
      const secret = secretField.current?.value ?? "";
      const issue = agentTriggerSecretIssue(secret, pasted);
      if (issue) {
        setSecretIssue(issue);
        return false;
      }
      try {
        const saved = await client.updateEventSource(workspaceId, pickedSource.id, {
          signingSecret: secret.trim(),
        });
        if (secretField.current) secretField.current.value = "";
        setAdded((current) => [...current.filter((source) => source.id !== saved.id), saved]);
        setReplacingSecret(null);
        setFocusReplace(true);
      } catch (caught) {
        // A refused value belongs on the field; anything else above it.
        if (isApiError(caught) && apiErrorFacts(caught).status === 422)
          setSecretIssue(userErrorText(caught));
        else setError(userErrorText(caught));
      }
      return false;
    }
    const now = new Date();
    const found = agentTriggerIssues(t, draft, formSources ?? [], now);
    const noChat = chat.mode === "existing_session" && !chat.sessionId;
    if (noChat) setChatIssue("Choose a chat.");
    // The Repositories field says so: a continued chat opens at most 5.
    const tooManyRepositories =
      listensOnGitHub &&
      chat.mode !== "new_session_per_run" &&
      chosenRepositories.length > AGENT_TRIGGER_CHAT_REPOSITORIES_MAX;
    if (Object.values(found).some(Boolean) || noChat || tooManyRepositories) {
      setIssues(found);
      if (found.events) setShowEvents(true);
      return false;
    }
    // A source the suggestion lacks is added first; its refusal is about the source.
    let withSource = draft.events;
    if (missing && missingChoice) {
      try {
        withSource = await withAddedSource(draft, missing, missingChoice);
      } catch (caught) {
        setError(userErrorText(caught));
        return false;
      }
    }
    try {
      const saved = {
        ...draft,
        ...(shares ? { visibility: "workspace" as const } : {}),
        events: await standIns.realEvents(
          agentTriggerRepositoryEvents(
            withSource,
            // A suggestion's source added just now isn't in the list yet.
            (trigger) => isGitHubTrigger(trigger) || trigger.templateSource?.kind === "github",
            listensOnGitHub ? chosenRepositories : [],
          ),
        ),
      };
      let unconfirmed = false;
      const created = await createScheduledTaskRunningAs(
        createTask
          ? {
              ...pickTaskClient(client),
              createScheduledTask: async (_workspaceId, request) => await createTask(request),
            }
          : client,
        workspaceId,
        agentTriggerCreateRequest(t, {
          agent,
          suggestion: activeSuggestion,
          draft: saved,
          // Every new chat of the agent opens its repositories, and an event
          // run also the one its event is about; a continued chat keeps the
          // chosen ones open instead.
          resources:
            listensOnGitHub && chat.mode !== "new_session_per_run"
              ? repositories
                  .filter((repo) => chosenRepositories.includes(repo.fullName))
                  .map((repo) => gitHubRepositoryResource(repo, ""))
              : [],
          sources: formSources ?? [],
          now,
          chat,
          runAs: chosenRunAs,
        }),
        chosenRunAs,
        (message, knownPaused) => {
          toast.error(message);
          unconfirmed = !knownPaused;
        },
      );
      onCreated(created, unconfirmed ? { unconfirmed } : undefined);
      return true;
    } catch (caught) {
      if (automationNeedsSharing(caught)) setSharing(draft.events);
      setError(agentTriggerSaveError(caught, visibility, chosenRunAs));
      return false;
    }
  };

  /** Adds the source a suggestion waits for and points its triggers at it. */
  const withAddedSource = async (
    current: AutomationDraft,
    wanted: AutomationTemplateEventSource,
    choice: EventSourceChoice,
  ): Promise<AutomationDraft["events"]> => {
    const sourceId = (await addSourceHere(choice)).source.id;
    return {
      ...current.events,
      triggers: current.events.triggers.map((trigger) =>
        !trigger.sourceId && trigger.templateSource?.kind === wanted.kind
          ? { ...trigger, sourceId }
          : trigger,
      ),
    };
  };

  const whenError = issues.when ?? issues.cadence;
  const setupName = setupChoice ? eventSourceChoiceName(t, setupChoice) : "";
  const submitLabel = !setupReady
    ? setup === "connect_github"
      ? "Connect GitHub"
      : setup === "create_webhook"
        ? "Create webhook"
        : setupChoice
          ? eventSourceAddLabel(t, setupChoice)
          : "Add a source"
    : awaitingSecret && pasted
      ? `Save ${pasted.secretName}`
      : shares
        ? turnsOn
          ? "Share and turn on"
          : "Share and add"
        : turnsOn
          ? "Turn on"
          : "Add automation";
  // The webhooks it listens to: the one made here (with its secret, once),
  // else a chosen webhook's URL (made before, or already there).
  const listensTo = (sourceId: string) =>
    (pick?.kind === "source" && pick.sourceId === sourceId) ||
    (!!activeSuggestion && draft.events.triggers.some((trigger) => trigger.sourceId === sourceId));
  const chosenWebhook = formSources?.find(
    (source) => source.kind === "webhook" && !!source.webhookUrl && listensTo(source.id),
  );
  const shownWebhook =
    webhook && webhook.url && listensTo(webhook.sourceId)
      ? webhook
      : chosenWebhook?.webhookUrl
        ? { sourceId: chosenWebhook.id, url: chosenWebhook.webhookUrl }
        : null;
  // Its secret, when not shown here: a standard webhook's page rotates it for
  // whoever may change it (one just made has no access level yet and is theirs).
  const shownSource = shownWebhook
    ? formSources?.find((source) => source.id === shownWebhook.sourceId)
    : undefined;
  const rotate: "page" | "owner" | undefined =
    shownSource?.adapter !== "standard"
      ? undefined
      : shownSource.viewerAccess === "use"
        ? "owner"
        : "page";
  // The full form can start at a source the person has (not a stand-in).
  const fullFormSourceId =
    !activeSuggestion &&
    pick?.kind === "source" &&
    mine?.some((source) => source.id === pick.sourceId)
      ? pick.sourceId
      : undefined;

  // The sentence that confirms it: what starts the agent, who can, and whose access it uses.
  // A source only you see needs you to own what it starts.
  const runsAsYouReason = draft.events.triggers.some(
    (trigger) =>
      formSources?.find((source) => source.id === trigger.sourceId)?.visibility === "private",
  )
    ? "It listens to a source only you can see."
    : chat.mode === "existing_session" && chat.onlyMe
      ? "It continues a chat only you can see."
      : null;
  useEffect(() => {
    if (runsAsYouReason) setRunAs("creator");
  }, [runsAsYouReason]);
  // What is sent: only a choice this person may make here.
  const chosenRunAs = canRunAsWorkspace && !runsAsYouReason ? runAs : undefined;
  const confirmation = (() => {
    if (!picked || !ready || (suggestion && !outcome)) return null;
    const now = new Date();
    if (isSchedule) {
      if (!draft.cadence) return null;
      const words = automationCadenceWords(t, draft.cadence, now)
        .sentence.replace(/^Runs /u, "")
        .replace(/\.$/u, "");
      return agentTriggerConfirmation({
        agentName: agent.name,
        // Each run opens the agent's repositories, so the sentence names them.
        sentence: `${words}${agentRepositories.length > 0 ? `, on ${openedWords(narrowable.map((repo) => repo.fullName))}` : ""}`,
        outcome: "schedule",
        runAs: chosenRunAs,
      });
    }
    if (!outcomeSuggestion || !outcome || outcome === "other" || outcome === "schedule") {
      return null;
    }
    const shape = agentTriggerShapeOfSuggestion(outcomeSuggestion);
    const withRepositories =
      chosenRepositories.length > 0
        ? {
            ...shape,
            listens: shape.listens.map((listen) => ({
              ...listen,
              conditions: [
                ...listen.conditions,
                { field: "data.repository.full_name", op: "in", value: chosenRepositories },
              ],
            })),
          }
        : shape;
    return agentTriggerConfirmation({
      agentName: agent.name,
      sentence: agentTriggerSentence(t, withRepositories, {
        agentName: agent.name,
        now,
        githubMention: context.githubStatus?.mentionHandle,
      }),
      outcome,
      runAs: chosenRunAs,
    });
  })();
  const outcomeCards = agentTriggerOutcomeCards(agent.name, context.githubStatus?.mentionHandle);
  // An outcome shows only what it needs (repositories for GitHub);
  // the note and chat choice stay on Other events and the full form.
  const advanced = outcome === null || outcome === "other";

  return (
    <FormDialog
      open={open}
      onOpenChange={onOpenChange}
      size="lg"
      title={suggestion ? suggestion.name : "Add automation"}
      description={`${agentTriggerChatWords(agent, chat)}. ${
        (visibility === "private" || runsAsYouReason !== null) && !shares
          ? "Only you see it."
          : "Visible to the workspace."
      }`}
      submitLabel={submitLabel}
      pendingLabel={
        awaitingSecret ? "Saving…" : ready ? (turnsOn ? "Turning on…" : "Adding…") : "Working…"
      }
      onSubmit={submit}
      error={error ?? undefined}
      footerStart={
        onOpenFullForm ? (
          <button
            type="button"
            className="og-link text-xs"
            data-agent-trigger-full-form=""
            onClick={() =>
              leave(() =>
                onOpenFullForm({
                  sourceId: fullFormSourceId,
                  note: draft.instructions.trim() || undefined,
                  chat,
                  // The repository this was opened for, or the ones chosen here.
                  repositories: chosenRepositories,
                  runAs: chosenRunAs,
                }),
              )
            }
          >
            Open full form
          </button>
        ) : undefined
      }
    >
      <FieldStack>
        {suggestion || !eventTriggers ? null : (
          <div className="flex min-w-0 flex-col gap-2" data-agent-trigger-outcomes="">
            <ChoiceCards
              label="When should it start?"
              layout="grid"
              value={outcome && outcome !== "other" ? outcome : undefined}
              onValueChange={(next) => chooseOutcome(next as AgentTriggerOutcome)}
              error={!picked && outcome !== "other" ? whenError : undefined}
            >
              {outcomeCards.map((card) => (
                <ChoiceCard
                  key={card.value}
                  value={card.value}
                  title={card.title}
                  description={card.description}
                />
              ))}
            </ChoiceCards>
            {outcome === "other" ? null : (
              <p className="m-0 text-sm text-og-fg-muted">
                <button
                  type="button"
                  className="og-link"
                  data-agent-trigger-other=""
                  onClick={() => chooseOutcome("other")}
                >
                  Other events
                </button>{" "}
                from any connected app or a webhook.
              </p>
            )}
          </div>
        )}
        {outcome === "other" ? (
          <AgentTriggerPicker
            options={options.filter((entry) => entry.pick.kind !== "schedule")}
            value={pick ? agentTriggerPickKey(pick) : null}
            onChange={(next) => choose(next.pick)}
            sourceLogo={sourceLogo}
            error={!picked ? whenError : undefined}
          />
        ) : null}
        {!picked ? null : setup && !setupReady ? (
          <SetupStep
            setup={setup}
            name={setupName}
            ownSecret={setupChoice ? eventSourceChoiceSecretIsOwn(setupChoice) : false}
            stays={webhookHere === true && pick?.kind !== "new"}
          />
        ) : awaitingSecret && pickedSource && pasted ? (
          <div data-agent-trigger-secret="" className="min-w-0">
            <PastedWebhookSteps
              key={`${pickedSource.id}:${replacingSecret ?? ""}`}
              url={pickedSource.webhookUrl}
              tile={<EventSourceTile source={pickedSource} logo={sourceLogo} size="sm" />}
              setup={pasted}
              inputRef={secretField}
              onChange={() => {
                setSecretIssue(undefined);
                setError(null);
              }}
              error={secretIssue}
              autoFocus={replacingSecret === pickedSource.id}
              onKeep={
                agentTriggerAwaitsSecret(pickedSource)
                  ? undefined
                  : () => {
                      setReplacingSecret(null);
                      setSecretIssue(undefined);
                      setFocusReplace(true);
                    }
              }
            />
          </div>
        ) : isSchedule ? (
          <AutomationWhenField
            cadence={draft.cadence}
            onCadenceChange={(cadence) => update({ cadence })}
            events={draft.events}
            onEventsChange={(events) => update({ events })}
            eventTriggers={false}
            sources={formSources}
            loadEventTypes={standIns.loadEventTypes}
            error={whenError}
          />
        ) : activeSuggestion &&
          !showEvents &&
          // An outcome asks for its source only while it has none.
          (!outcomeSuggestion || draft.events.triggers.some((trigger) => !trigger.sourceId)) ? (
          <div className="flex min-w-0 flex-col gap-4">
            {shownWebhook ? (
              <WebhookCreated workspaceId={workspaceId} rotate={rotate} {...shownWebhook} />
            ) : null}
            <SuggestionSources
              draft={draft}
              sources={formSources}
              pendingSource={missing && setup === "create" ? setupName : undefined}
              onChange={(events) => update({ events })}
              onEdit={outcomeSuggestion ? undefined : () => setShowEvents(true)}
              sourceIssue={issues.events ? "Choose a source." : undefined}
            />
          </div>
        ) : outcomeSuggestion && !showEvents ? null : (
          <div className="flex min-w-0 flex-col gap-2">
            {shownWebhook ? (
              <WebhookCreated workspaceId={workspaceId} rotate={rotate} {...shownWebhook} />
            ) : null}
            {pasted && pickedSource ? (
              <SecretSet
                name={pasted.secretName}
                autoFocus={focusReplace}
                onReplace={
                  // Only whoever may change the source replaces its secret.
                  pickedSource.viewerAccess === "use"
                    ? undefined
                    : () => {
                        setReplacingSecret(pickedSource.id);
                        setFocusReplace(false);
                        setError(null);
                      }
                }
              />
            ) : null}
            <EventTriggersField
              value={draft.events}
              onChange={(events) => update({ events })}
              sources={formSources}
              loadEventTypes={standIns.loadEventTypes}
              issues={issues.events}
              sourceLogo={sourceLogo}
              onAddSource={(choice) => leave(() => onAddSource(choice))}
              allowOnce={false}
            />
            {whenError ? (
              <p role="alert" className="m-0 text-xs text-og-danger">
                {whenError}
              </p>
            ) : null}
          </div>
        )}
        {picked && ready && outcome === "issue_labelled" ? (
          <Field label="Label" error={issues.when && !label.trim() ? issues.when : undefined}>
            <TextInput
              value={label}
              data-agent-trigger-label=""
              onChange={(event) => changeLabel(event.target.value)}
              placeholder={AGENT_TRIGGER_DEFAULT_LABEL}
            />
          </Field>
        ) : null}
        {picked && ready && (listensOnGitHub || isSchedule) && agentRepositoriesAllOff ? (
          <p data-agent-trigger-repositories-off="" className="m-0 text-sm text-og-fg-muted">
            Its repositories are all off. Turn one on under Repositories.
          </p>
        ) : picked && ready && listensOnGitHub && narrowShown ? (
          <AgentTriggerRepositories
            repositories={narrowChoices}
            ofAgent={hasAgentRepositories}
            value={chosenRepositories}
            onChange={setChosenRepositories}
            newChatPerRun={chat.mode === "new_session_per_run"}
          />
        ) : null}
        {picked && ready && advanced ? (
          <Field
            label="Note"
            optional
            hint={
              isSchedule
                ? "The agent's Instructions do the rest."
                : "Each run gets the event; the agent's Instructions do the rest."
            }
          >
            <TextArea
              rows={3}
              value={draft.instructions}
              onChange={(event) => update({ instructions: event.target.value })}
              placeholder={agentTriggerMessage({
                instructions: "",
                events: draft.events,
              })}
            />
          </Field>
        ) : null}
        {picked && ready && advanced && !newChatEachRun ? (
          <AgentTriggerChatField
            agent={agent}
            workspaceId={workspaceId}
            value={chat}
            onChange={(next) => {
              setChat(next);
              setChatIssue(undefined);
              setError(null);
            }}
            error={chatIssue}
          />
        ) : null}
        {picked && ready && canRunAsWorkspace ? (
          <RunsAsField
            value={runAs}
            onValueChange={(next) => {
              setRunAs(next);
              setError(null);
            }}
            disabledReason={runsAsYouReason}
          />
        ) : null}
        {confirmation ? (
          <div
            data-agent-trigger-confirmation=""
            className="rounded-[14px] border border-og-border bg-og-surface-2 px-4 py-3"
          >
            <p className="m-0 text-sm leading-5 font-medium text-og-fg">{confirmation.headline}</p>
            <p className="mt-1 mb-0 text-sm leading-5 text-og-fg-muted">{confirmation.detail}</p>
          </div>
        ) : null}
      </FieldStack>
    </FormDialog>
  );
}

/** A kind of source not added yet, and what adding it takes, in one line. */
function SetupStep({
  setup,
  name,
  ownSecret,
  stays,
}: {
  setup: AgentTriggerSetup;
  name: string;
  /** The app can't sign: the person adds a secret of their own to the URL. */
  ownSecret: boolean;
  /** A guided setup's webhook: it stays in the workspace whether or not the agent is turned on. */
  stays?: boolean | undefined;
}) {
  if (setup === "connect_github") {
    return (
      <div data-agent-trigger-setup={setup}>
        <Notice>GitHub isn't connected to this workspace yet.</Notice>
      </div>
    );
  }
  const text =
    setup === "create"
      ? `Opengeni adds ${name} to this workspace.`
      : setup === "create_webhook"
        ? stays
          ? "Opengeni adds a webhook to this workspace and shows its URL. It stays there even if you don't turn this on."
          : "Opengeni creates a URL that apps can send events to."
        : setup === "create_pasted"
          ? ownSecret
            ? `Opengeni creates a webhook URL for ${name}, then takes the secret you add to it.`
            : `Opengeni creates a webhook URL for ${name}, then takes the secret ${name} shows.`
          : `Add ${name} first.`;
  return (
    <p data-agent-trigger-setup={setup} className="m-0 text-sm leading-5 text-og-fg-muted">
      {text}
    </p>
  );
}

/** An older server's refusal of a create's `idempotencyKey` (its schema doesn't know it). */
function refusesIdempotencyKey(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const { status, body, message } = error as {
    status?: unknown;
    body?: unknown;
    message?: unknown;
  };
  return (
    status === 400 &&
    [body, message].some((text) => typeof text === "string" && text.includes("idempotencyKey"))
  );
}

/**
 * The webhook's URL, and its signing secret, shown once when it is made.
 * Without it (made before, or by another tab), its page can rotate it for
 * whoever may change it; someone who may only use it asks who can.
 */
function WebhookCreated({
  workspaceId,
  sourceId,
  url,
  secret,
  rotate,
}: {
  workspaceId: string;
  sourceId: string;
  url: string;
  secret?: string | undefined;
  /** Without its secret: `page` links to its page, `owner` names who has it. */
  rotate?: "page" | "owner" | undefined;
}) {
  return (
    <div data-agent-trigger-webhook="" className="flex min-w-0 flex-col gap-2">
      <Field
        label="Webhook URL"
        hint={
          secret || !rotate ? (
            "Send events here."
          ) : rotate === "owner" ? (
            "Send events here. Its owner or a workspace admin has its secret."
          ) : (
            <>
              Send events here. Need its secret? Rotate it on{" "}
              <a
                data-agent-trigger-webhook-page=""
                // A new tab, so the setup stays open.
                href={`/workspaces/${encodeURIComponent(workspaceId)}/automations/sources/${encodeURIComponent(sourceId)}`}
                target="_blank"
                rel="noreferrer noopener"
                className="font-medium og-link"
              >
                its page
              </a>
              .
            </>
          )
        }
      >
        <CopyField value={url} label="webhook URL" variant="field" />
      </Field>
      {secret ? (
        <Field label="Signing secret" hint="Shown once.">
          <CopyField value={secret} label="signing secret" variant="field" />
        </Field>
      ) : null}
    </div>
  );
}

/** A pasted webhook's secret is set; it is never shown, only replaced. */
function SecretSet({
  name,
  onReplace,
  autoFocus,
}: {
  name: string;
  /** Absent for someone who may only use the source. */
  onReplace?: (() => void) | undefined;
  autoFocus?: boolean | undefined;
}) {
  const label = name.charAt(0).toUpperCase() + name.slice(1);
  return (
    <p data-agent-trigger-secret-set="" className="m-0 text-sm text-og-fg-muted">
      <span role="status">{`${label} set.`}</span>
      {onReplace ? (
        <>
          {" "}
          <button type="button" className="og-link" onClick={onReplace} autoFocus={autoFocus}>
            Replace
          </button>
        </>
      ) : null}
    </p>
  );
}

/** A suggestion's triggers, each asking only which source it listens on. */
function SuggestionSources({
  draft,
  sources,
  pendingSource,
  onChange,
  onEdit,
  sourceIssue,
}: {
  draft: AutomationDraft;
  sources: EventSource[] | undefined;
  /** The kind Opengeni adds when it saves, when the person has none. */
  pendingSource: string | undefined;
  onChange: (events: AutomationDraft["events"]) => void;
  /** Absent for an outcome: Other events covers changing them. */
  onEdit?: (() => void) | undefined;
  sourceIssue: string | undefined;
}) {
  return (
    <div className="flex min-w-0 flex-col gap-3">
      {draft.events.triggers.map((trigger, index) => {
        const wanted = trigger.templateSource;
        const label = draft.events.triggers.length > 1 ? `Source ${index + 1}` : "Source";
        const hint = eventTypesLabel(
          t,
          trigger.eventTypes,
          sources?.find((source) => source.id === trigger.sourceId) ?? wanted,
        );
        if (!trigger.sourceId && pendingSource && wanted) {
          return (
            <Field key={trigger.key} label={label} hint={hint}>
              <p data-agent-trigger-setup="create" className="m-0 text-sm text-og-fg-muted">
                {`Opengeni adds ${pendingSource} to this workspace.`}
              </p>
            </Field>
          );
        }
        const fitting = (sources ?? []).filter(
          (source) =>
            source.id === trigger.sourceId ||
            (source.status !== "disabled" && (!wanted || eventSourceFitsTemplate(wanted, source))),
        );
        return (
          <Field
            key={trigger.key}
            label={label}
            hint={hint}
            error={!trigger.sourceId ? sourceIssue : undefined}
          >
            <SelectMenu
              options={fitting.map((source) => ({
                value: source.id,
                label: source.name,
              }))}
              value={trigger.sourceId || null}
              onValueChange={(sourceId) =>
                onChange({
                  ...draft.events,
                  triggers: draft.events.triggers.map((entry) =>
                    entry.key === trigger.key ? { ...entry, sourceId } : entry,
                  ),
                })
              }
              placeholder="Choose a source"
              loading={sources === undefined}
              className="max-w-full"
            />
          </Field>
        );
      })}
      {onEdit ? (
        <div>
          <button type="button" className="og-link text-sm" onClick={onEdit}>
            Change events
          </button>
        </div>
      ) : null}
    </div>
  );
}

/** The person's event sources and the ones they can use without adding, read while open. */
function useTriggerSources(
  workspaceId: string,
  enabled: boolean,
): {
  sources: EventSource[] | undefined;
  ready: ReadyEventSource[] | undefined;
} {
  const { client } = useAppContext();
  const [sources, setSources] = useState<EventSource[] | undefined>(undefined);
  const [ready, setReady] = useState<ReadyEventSource[] | undefined>(undefined);
  useEffect(() => {
    if (!enabled) return;
    let live = true;
    client.listEventSources(workspaceId).then(
      (list) => live && setSources(list),
      () => live && setSources((current) => current ?? []),
    );
    client.listReadyEventSources(workspaceId).then(
      (list) => live && setReady(list),
      () => live && setReady((current) => current ?? []),
    );
    return () => {
      live = false;
    };
  }, [client, enabled, workspaceId]);
  return { sources, ready };
}
