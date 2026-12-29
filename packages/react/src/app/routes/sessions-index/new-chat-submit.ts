import { stableJson } from "@opengeni/contracts";
import type { SessionRealtimeModel } from "@opengeni/sdk";
import { FILE_ONLY_MESSAGE_TEXT } from "../../../hooks/use-composer/send-input";
import { newSessionDraftConflictRevision } from "../../../hooks/use-new-session-draft";
import {
  composerSubmissionErrorMessage,
  isConnectionAccountSubmissionError,
} from "../../../lib/format";
import { prestartSessionRealtime } from "../../../realtime";
import { type AppContextValue, useLatestCallback } from "../../app-context";
import { captureAnalyticsEvent } from "../../lib/analytics-observer";
import type { ComposerLaunchSearch } from "../../lib/composer-launch";
import {
  getNewSessionSendBlocker,
  newSessionSendSignature,
} from "../../lib/composer-send-blocking";
import { t } from "../../lib/console-text";
import {
  emptySessionDraft,
  newSessionCreateVisibility,
  submissionFromSessionDraft,
} from "../../lib/session-create";
import { unavailableSessionMcpServerIds } from "../../lib/session-tools";
import { NO_SESSION_USAGE_LIMIT, parseSessionUsageLimitDraft } from "../../lib/session-usage-limit";
import { toast } from "../../lib/toast";
import {
  newSessionCreateSnapshot,
  runNewSessionRouteSubmission,
} from "../sessions-index-submission";
import type { NewChatChoices } from "./new-chat-choices";
import type { NewChatContext } from "./new-chat-context";
import {
  type NewChatDraft,
  draftConflictDuringSendText,
  reportDraftSaveFailure,
} from "./new-chat-draft";
import type { NewChatReadiness } from "./new-chat-readiness";
import type { NewChatResources } from "./new-chat-resources";

/** Creating the chat and sending its first message. */
export function useNewChatSubmit({
  setup,
  placement,
  choices,
  draftState,
  readiness,
  workspaceId,
  launch,
  context,
  api,
  page,
  showPurchasePrompts,
}: {
  setup: NewChatContext;
  placement: NewChatResources;
  choices: NewChatChoices;
  draftState: NewChatDraft;
  readiness: NewChatReadiness;
  workspaceId: string;
  launch: ComposerLaunchSearch;
  context: AppContextValue;
  api: Readonly<{
    apiBaseUrl: string;
    request: <T>(path: string, init?: RequestInit | undefined) => Promise<T>;
    requestResponse: (path: string, init?: RequestInit | undefined) => Promise<Response>;
    voiceRealtimeClient: <
      C extends { beginSessionRealtime: (...args: never[]) => Promise<unknown> },
    >(
      client: C,
      sessionHref: () => string,
    ) => C;
  }>;
  page: Readonly<{
    href: () => string;
    origin: () => string;
    readQuery: () => URLSearchParams;
    replaceQuery: (
      query: URLSearchParams,
      options?: { keepHistoryState?: boolean } | undefined,
    ) => void;
    assign: (url: string, options?: { replace?: boolean } | undefined) => void;
    opensBeside: boolean;
    open: (url: string) => void;
    openTab: () => Window | null;
  }>;
  showPurchasePrompts: boolean;
}) {
  const {
    connectionAccounts,
    defaultFirstPartyMcpTools,
    defaultSandboxBackend,
    navigate,
    selectedChannelId,
    message,
    setMessage,
    draft,
    setDraft,
    personalWorkspace,
  } = setup;
  const {
    tenancyCapabilities,
    visibilityChosenRef,
    personalMachineSelected,
    personalResourceAttachment,
    recoverPersonalResourceAttachment,
  } = placement;
  const {
    setConnectorExclusions,
    setSubmitting,
    setPendingFirstMessage,
    usageLimitCapability,
    usageLimitDraft,
    setUsageLimitDraft,
    setUsageLimitSendBlocked,
    setCreateCreditRefusal,
    setCreateFailure,
    createdSessionAuthority,
    setCreatedSessionAuthority,
  } = choices;
  const { attachments, newSessionAgent, persistedToolPolicy, persistedValue, newSessionDraft } =
    draftState;
  const { busy, noteCreditRefusal, noteCreateFailure, sendState, startBlocker, voiceSelection } =
    readiness;

  const submitNewSession = useLatestCallback(
    async (
      realtimeModel: SessionRealtimeModel | null,
      policy?: Pick<ComposerLaunchSearch, "model" | "effort" | "latency">,
    ): Promise<boolean> => {
      if (startBlocker)
        captureAnalyticsEvent("session_start_blocked", {
          workspace_id: workspaceId,
          reason: startBlocker,
        });
      const hasTypedText = message.trim().length > 0;
      const text = hasTypedText
        ? message
        : attachments.readyResources.length > 0
          ? FILE_ONLY_MESSAGE_TEXT(t)
          : "";
      // The same guard as Send's enabled state and the visible line, so a
      // Send that runs here was shown as available and a refusal is explained.
      if (busy || getNewSessionSendBlocker({ ...sendState, voice: realtimeModel !== null }))
        return false;
      if (createdSessionAuthority === null) {
        const unavailable = unavailableSessionMcpServerIds(
          context.selectedCapabilityToolIds,
          context.toolMcpServers,
          context.workspaceMcpCatalogLoadedSuccessfully,
        );
        if (unavailable.length > 0) {
          const removed = new Set(unavailable);
          context.setSelectedCapabilityToolIds(
            (current) => new Set([...current].filter((id) => !removed.has(id))),
          );
          setConnectorExclusions((current) => [...new Set([...current, ...unavailable])]);
          toast.error("Some selected tools are no longer available", {
            description:
              "Removed them from this draft. Your message is still here; review the tools and send again.",
          });
          return false;
        }
      }
      if (realtimeModel && personalMachineSelected) {
        toast.error("Voice can't start on a personal Connected Machine", {
          description:
            "Start the session with a message first so Opengeni can attach the machine to an accepted turn.",
        });
        return false;
      }
      if (createdSessionAuthority === null && !text && !realtimeModel) return false;
      // A chosen limit must be a valid amount; an older server never gets one.
      const usageLimit =
        usageLimitCapability === "enabled" ? parseSessionUsageLimitDraft(usageLimitDraft) : null;
      if (createdSessionAuthority === null && usageLimit && !usageLimit.ok) {
        setUsageLimitSendBlocked(true);
        toast.error("Check the usage limit", {
          description: `${usageLimit.error} Change it under + > Usage limit.`,
        });
        return false;
      }
      const usageLimitMicros = usageLimit?.ok ? usageLimit.limitMicros : null;
      const model = policy?.model ?? persistedValue.model;
      const reasoningEffort = policy?.effort ?? persistedValue.reasoningEffort;
      const latencyMode = policy?.latency ?? persistedValue.latencyMode;
      // What this request carries, so its refusal is matched to the composer.
      const sentSignature = newSessionSendSignature({
        text: persistedValue.text,
        model,
        reasoningEffort,
        latencyMode,
      });
      // One Send always refers to one visible snapshot, even if a sibling edit
      // forces a draft save or create retry while the user continues typing.
      const visibleSignature = stableJson(persistedValue);
      const submittedSnapshot = newSessionCreateSnapshot(
        persistedValue,
        realtimeModel ? persistedValue.text : text,
        {
          model,
          reasoningEffort,
          latencyMode,
        },
      );
      const preserveNewerLocalDraft = async () => {
        if (!newSessionDraft.isCurrentSignature(visibleSignature)) {
          // A definitive create failure must not leave text typed during the
          // attempt unsaved after a retry persisted the clicked snapshot.
          await (realtimeModel ? newSessionDraft.flush() : newSessionDraft.flushForSend());
        }
      };
      setSubmitting(true);
      let opened = false;
      try {
        opened = await runNewSessionRouteSubmission({
          authority: createdSessionAuthority,
          onAuthorityChange: setCreatedSessionAuthority,
          create: async () => {
            // Voice launch is realtime-only: never turn composer text/files into
            // an initial message. Persist the draft so a pending autosave is not
            // lost on navigate, but do not consume it — text stays for later.
            if (realtimeModel) {
              // Voice launch does not consume the draft. Unsaved local edits
              // are saved as autosave would save them; an unchanged form
              // saves nothing, so it never writes over another device's draft.
              const flushed = await newSessionDraft.flush();
              if (!flushed) {
                reportDraftSaveFailure(newSessionDraft);
                return null;
              }
              const submission = submissionFromSessionDraft(
                draft,
                defaultFirstPartyMcpTools,
                personalResourceAttachment.intent,
              );
              let draftConflict = false;
              let draftChangedElsewhere = false;
              let outcomeUnknown = false;
              const created = await context.startSession(
                workspaceId,
                {
                  text: "",
                  resources: [],
                  tools: submittedSnapshot.tools,
                  model,
                  reasoningEffort,
                  latencyMode,
                  ...submission.extras,
                },
                {
                  targetSandboxId: submission.options.targetSandboxId,
                  workingDir: submission.options.workingDir,
                  channelId: selectedChannelId,
                  omitWorkspaceResources: submission.omitWorkspaceResources,
                  installedSkillIds: launch.skillCapabilityId
                    ? [launch.skillCapabilityId]
                    : undefined,
                  agent: newSessionAgent,
                  startMode: "realtime",
                  expectedNewSessionDraftRevision: flushed.revision,
                  newSessionDraftToolPolicy: persistedToolPolicy,
                  agentLearning: draft.agentLearning,
                  usageLimitMicros,
                  visibility: newSessionCreateVisibility(
                    personalWorkspace,
                    submission.options.visibility ?? "workspace",
                    tenancyCapabilities?.canCreatePrivate === true,
                  ),
                  onFailure: ({ error, request, outcomeUnknown: uncertain }) => {
                    // Only an older server still refuses a Send over its draft.
                    draftConflict = newSessionDraft.captureConflict(error);
                    if (draftConflict) {
                      draftChangedElsewhere =
                        newSessionDraftConflictRevision(error) !== flushed.revision;
                    }
                    outcomeUnknown = uncertain;
                    recoverPersonalResourceAttachment(error, request);
                    connectionAccounts.onSelectionError(error);
                    // A brief outage shows the updating notice, not a toast.
                    return (
                      draftConflict ||
                      newSessionDraft.reportUnavailable(error) ||
                      noteCreditRefusal(error, request) ||
                      noteCreateFailure(error, sentSignature)
                    );
                  },
                },
              );
              if (!created) {
                if (draftConflict) {
                  await preserveNewerLocalDraft();
                  newSessionDraft.clearError();
                  toast.error("Couldn't start voice", {
                    description: draftConflictDuringSendText(draftChangedElsewhere),
                  });
                  return null;
                }
                if (!outcomeUnknown) await preserveNewerLocalDraft();
                return null;
              }
              setUsageLimitDraft(NO_SESSION_USAGE_LIMIT);
              setCreateCreditRefusal(null);
              setCreateFailure(null);
              setUsageLimitSendBlocked(false);
              return {
                sessionId: created.id,
                settleDraft: async () => true,
              };
            }

            const submittedResources = submittedSnapshot.resources;
            // The message shows at once, as the chat will show it.
            setPendingFirstMessage({
              text,
              resources: submittedResources,
              sentAt: new Date().toISOString(),
            });
            // Send carries the clicked snapshot. Saving it first only keeps
            // the draft in step; the server clears the draft afterwards only
            // if nothing newer replaced it on another device.
            const flushed = await newSessionDraft.flushForSend(submittedSnapshot);
            if (!flushed) {
              reportDraftSaveFailure(newSessionDraft);
              return null;
            }
            const submission = submissionFromSessionDraft(
              draft,
              defaultFirstPartyMcpTools,
              personalResourceAttachment.intent,
            );
            let draftConflict = false;
            let draftChangedElsewhere = false;
            let outcomeUnknown = false;
            // A first refusal over connector accounts is held back: the send
            // goes again once without accounts that stopped working, and only
            // a refusal that stands is shown.
            let accountRefusal: { error: Error; request: unknown } | null = null;
            const sentAccounts = connectionAccounts.selections;
            const create = (accounts: typeof sentAccounts, retrying: boolean) =>
              context.startSession(
                workspaceId,
                {
                  text,
                  resources: submittedResources,
                  tools: submittedSnapshot.tools,
                  model,
                  reasoningEffort,
                  latencyMode,
                  ...submission.extras,
                  connectionAccounts: accounts,
                },
                {
                  targetSandboxId: submission.options.targetSandboxId,
                  workingDir: submission.options.workingDir,
                  channelId: selectedChannelId,
                  omitWorkspaceResources: submission.omitWorkspaceResources,
                  installedSkillIds: launch.skillCapabilityId
                    ? [launch.skillCapabilityId]
                    : undefined,
                  agent: newSessionAgent,
                  expectedNewSessionDraftRevision: flushed.revision,
                  newSessionDraftToolPolicy: persistedToolPolicy,
                  agentLearning: draft.agentLearning,
                  usageLimitMicros,
                  visibility: newSessionCreateVisibility(
                    personalWorkspace,
                    submission.options.visibility ?? "workspace",
                    tenancyCapabilities?.canCreatePrivate === true,
                  ),
                  onFailure: ({ error, request, outcomeUnknown: uncertain }) => {
                    // Only an older server still refuses a Send over its draft.
                    draftConflict = newSessionDraft.captureConflict(error);
                    if (draftConflict) {
                      draftChangedElsewhere =
                        newSessionDraftConflictRevision(error) !== flushed.revision;
                    }
                    outcomeUnknown = uncertain;
                    if (
                      !retrying &&
                      !draftConflict &&
                      !uncertain &&
                      isConnectionAccountSubmissionError(error)
                    ) {
                      accountRefusal = { error, request };
                      return true;
                    }
                    recoverPersonalResourceAttachment(error, request);
                    connectionAccounts.onSelectionError(error);
                    // A brief outage shows the updating notice, not a toast.
                    // An unconfirmed create keeps its idempotency key, so the
                    // person's next Send cannot start a second session.
                    return (
                      draftConflict ||
                      newSessionDraft.reportUnavailable(error) ||
                      noteCreditRefusal(error, request) ||
                      noteCreateFailure(error, sentSignature)
                    );
                  },
                },
              );
            let created = await create(sentAccounts, false);
            const refused = accountRefusal as { error: Error; request: unknown } | null;
            if (!created && refused) {
              const revised = await connectionAccounts.reviseRefusedAccounts(
                refused.error,
                sentAccounts,
              );
              if (revised) {
                created = await create(revised, true);
              } else {
                recoverPersonalResourceAttachment(
                  refused.error,
                  refused.request as Parameters<typeof recoverPersonalResourceAttachment>[1],
                );
                connectionAccounts.onSelectionError(refused.error);
                if (!noteCreateFailure(refused.error, sentSignature)) {
                  toast.error("Failed to start session", {
                    description: composerSubmissionErrorMessage(
                      t,
                      refused.error,
                      true,
                      showPurchasePrompts,
                    ),
                  });
                }
              }
            }
            if (!created) {
              if (draftConflict) {
                await preserveNewerLocalDraft();
                // The draft is saved, so it is not unsaved: clear that notice
                // and resume autosave.
                newSessionDraft.clearError();
                toast.error("Couldn't send", {
                  description: draftConflictDuringSendText(draftChangedElsewhere),
                });
                return null;
              }
              if (!outcomeUnknown) await preserveNewerLocalDraft();
              return null;
            }
            // The limit belongs to the chat just created; the next starts with none.
            setUsageLimitDraft(NO_SESSION_USAGE_LIMIT);
            setCreateCreditRefusal(null);
            setCreateFailure(null);
            setUsageLimitSendBlocked(false);
            return {
              sessionId: created.id,
              // Nothing typed here since Send: open the chat, then settle.
              settlesAfterOpening: () => newSessionDraft.isCurrentSignature(visibleSignature),
              settleDraft: async () => {
                const acknowledged = await newSessionDraft.acknowledgeConsumed(
                  flushed,
                  visibleSignature,
                );
                // A newer draft from another device stayed; the form shows it.
                if (acknowledged?.kind === "followed") return true;
                if (
                  acknowledged?.kind === "consumed" &&
                  newSessionDraft.isCurrentSignature(visibleSignature)
                ) {
                  setMessage("");
                  visibilityChosenRef.current = false;
                  setDraft({
                    ...emptySessionDraft(defaultFirstPartyMcpTools, defaultSandboxBackend),
                    visibility:
                      tenancyCapabilities?.canCreatePrivate === true &&
                      tenancyCapabilities.defaultVisibility === "private"
                        ? "private"
                        : "workspace",
                  });
                  attachments.removeReadyFiles(
                    submittedResources.flatMap((resource) =>
                      resource.kind === "file" ? [resource.fileId] : [],
                    ),
                  );
                } else if (
                  acknowledged?.kind !== "preserved" ||
                  !newSessionDraft.isCurrentSignature(acknowledged.flushed.signature)
                ) {
                  // The message was already accepted. If there is no newer
                  // local edit, leave a sibling's later draft untouched.
                  if (!acknowledged && newSessionDraft.isCurrentSignature(visibleSignature)) {
                    return true;
                  }
                  const preserved = await newSessionDraft.flushForSend();
                  if (!preserved || !newSessionDraft.isCurrentSignature(preserved.signature)) {
                    return false;
                  }
                }
                return true;
              },
            };
          },
          navigate: async (sessionId) => {
            // Voice connects while the session page loads; the page adopts
            // the running call (`?realtime=` still selects its model there).
            const sessionPath = `/workspaces/${workspaceId}/sessions/${sessionId}`;
            const abandonVoice = realtimeModel
              ? prestartSessionRealtime({
                  client: api.voiceRealtimeClient(
                    context.client,
                    () => new URL(sessionPath, page.origin()).href,
                  ),
                  workspaceId,
                  sessionId,
                  model: realtimeModel,
                  language: voiceSelection.languageFor(realtimeModel),
                  voiceSettings: voiceSelection.voiceSettingsFor(realtimeModel),
                  // Opengeni's own app records calls for the chat's agent.
                  callRecording: true,
                  canShowVoiceQuiet: true,
                })
              : null;
            try {
              await navigate({
                to: "/workspaces/$workspaceId/sessions/$sessionId",
                params: { workspaceId, sessionId },
                search: realtimeModel ? { realtime: realtimeModel } : {},
              });
            } catch (error) {
              abandonVoice?.();
              throw error;
            }
          },
        });
        return opened;
      } finally {
        // A chat that didn't open brings the form back, message and all.
        if (!opened) setPendingFirstMessage(null);
        setSubmitting(false);
      }
    },
  );

  return { submitNewSession };
}

export type NewChatSubmit = ReturnType<typeof useNewChatSubmit>;
