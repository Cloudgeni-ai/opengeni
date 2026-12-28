import { isMaintenanceError } from "@opengeni/sdk";
import { useCallback, useEffect, useRef } from "react";
import { type ComposerState } from "../../../hooks/use-composer/types";
import { FILE_ONLY_MESSAGE_TEXT } from "../../../hooks/use-composer/send-input";
import { connectionWaitState } from "../../../lib/use-calm-service-failure";
import type { AppContextValue } from "../../app-context";
import { useBrowserAccountBridgeBlocker } from "../../lib/browser-account-bridge";
import {
  type ComposerLaunchSearch,
  composerLaunchSearchKey,
  continueArchivedChatMessage,
  modelProvidedAfterLaunch,
} from "../../lib/composer-launch";
import { composerSendBlockerIsLoading } from "../../lib/composer-send-blocking";
import { t } from "../../lib/console-text";
import type { NewChatChoices } from "./new-chat-choices";
import type { NewChatContext } from "./new-chat-context";
import type { NewChatDraft } from "./new-chat-draft";
import type { NewChatReadiness } from "./new-chat-readiness";
import type { NewChatSubmit } from "./new-chat-submit";

/** Starting from a link or an agent, and the composer. */
export function useNewChatLaunch({
  setup,
  choices,
  draftState,
  readiness,
  submission,
  workspaceId,
  launch,
  context,
  page,
}: {
  setup: NewChatContext;
  choices: NewChatChoices;
  draftState: NewChatDraft;
  readiness: NewChatReadiness;
  submission: NewChatSubmit;
  workspaceId: string;
  launch: ComposerLaunchSearch;
  context: AppContextValue;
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
}) {
  const { connectionAccounts, navigate, message, setMessage } = setup;
  const { setModelProvided, submitting, createdSessionAuthority } = choices;
  const {
    attachments,
    computeReady,
    setModel,
    setReasoningEffort,
    setLatencyMode,
    newSessionDraft,
    cannotStart,
  } = draftState;
  const { busy, newSessionPolicyValid, sendBlocker, voiceSendBlocker, createFailureMessage } =
    readiness;
  const { submitNewSession } = submission;

  // ?continueSessionId= (an archived chat's "Continue in a new chat") starts
  // the composer with a link to that chat once the saved draft has loaded,
  // ahead of anything the person already typed, then leaves the URL.
  const launchContinueSessionId = launch.continueSessionId;
  const continuedSessionRef = useRef<string | null>(null);
  useEffect(() => {
    if (!launchContinueSessionId || newSessionDraft.loading) return;
    if (continuedSessionRef.current === launchContinueSessionId) return;
    continuedSessionRef.current = launchContinueSessionId;
    const pointer = continueArchivedChatMessage(
      page.origin(),
      workspaceId,
      launchContinueSessionId,
    );
    setMessage((current) =>
      current.includes(pointer.trim()) ? current : `${pointer}${current.trimStart()}`,
    );
    void navigate({
      to: "/workspaces/$workspaceId/sessions",
      params: { workspaceId },
      search: (previous: Record<string, unknown>) => {
        const { continueSessionId: _dropped, ...rest } = previous;
        return rest;
      },
      replace: true,
    });
  }, [launchContinueSessionId, navigate, newSessionDraft.loading, page, workspaceId, setMessage]);
  // The agent chip: `?agent=<id>` for an agent, nothing for Opengeni itself.
  const selectComposerAgent = useCallback(
    (agentId: string | null) => {
      void navigate({
        to: "/workspaces/$workspaceId/sessions",
        params: { workspaceId },
        search: (previous: Record<string, unknown>) => {
          const { botTemplateId: _legacy, agent: _current, ...rest } = previous;
          return agentId ? { ...rest, agent: agentId } : rest;
        },
        replace: true,
      });
    },
    [navigate, workspaceId],
  );

  // URL launch: ?model=&effort=&latency= prefill the composer; +?realtime= also
  // creates a realtime-first session and autostarts voice on the session page.
  // Wait for the durable new-session draft so remote hydrate cannot stomp the
  // URL policy after we apply it.
  const launchModel = launch.model;
  const launchEffort = launch.effort;
  const launchLatency = launch.latency;
  const launchRealtime = launch.realtime;
  const launchFollowDefault = launch.followDefault === true;
  const launchSkillCapabilityId = launch.skillCapabilityId;
  const launchKey = composerLaunchSearchKey(launch);
  const handledLaunchKeyRef = useRef<string | null>(null);
  useEffect(() => {
    if (!launchKey || handledLaunchKeyRef.current === launchKey) return;
    if (newSessionDraft.loading) return;
    if (launchModel) setModel(launchModel);
    if (launchEffort) setReasoningEffort(launchEffort);
    if (launchLatency) setLatencyMode(launchLatency);
    // A checkout return carries the credits default and keeps following the
    // default; any other launch policy is the person's choice.
    setModelProvided((current) =>
      modelProvidedAfterLaunch(
        {
          ...(launchModel ? { model: launchModel } : {}),
          ...(launchEffort ? { effort: launchEffort } : {}),
          ...(launchLatency ? { latency: launchLatency } : {}),
          ...(launchFollowDefault ? { followDefault: true } : {}),
        },
        current,
      ),
    );
    if (!launchRealtime) {
      handledLaunchKeyRef.current = launchKey;
      void navigate({
        to: "/workspaces/$workspaceId/sessions",
        params: { workspaceId },
        search: {
          ...(launch.channelId ? { channelId: launch.channelId } : {}),
          ...(launchSkillCapabilityId ? { skillCapabilityId: launchSkillCapabilityId } : {}),
          ...(launch.agent ? { agent: launch.agent } : {}),
          ...(launch.botTemplateId ? { botTemplateId: launch.botTemplateId } : {}),
        },
        replace: true,
      });
      return;
    }
    if (busy || voiceSendBlocker !== null) return;
    handledLaunchKeyRef.current = launchKey;
    void submitNewSession(launchRealtime, {
      model: launchModel,
      effort: launchEffort,
      latency: launchLatency,
    }).then((ok) => {
      if (!ok) handledLaunchKeyRef.current = null;
    });
  }, [
    busy,
    launchEffort,
    launchFollowDefault,
    launchLatency,
    launchModel,
    launchRealtime,
    launchSkillCapabilityId,
    launchKey,
    launch.agent,
    launch.botTemplateId,
    launch.channelId,
    navigate,
    newSessionDraft.loading,
    setLatencyMode,
    setModel,
    setReasoningEffort,
    submitNewSession,
    voiceSendBlocker,
    workspaceId,
    setModelProvided,
  ]);

  // The session does not exist yet, so this surface cannot use `useComposer`
  // (that hook sends to a session). It still renders the package ChatComposer
  // by implementing the same `ComposerState` contract over session creation.
  const createComposer: ComposerState = {
    value: message,
    setValue: setMessage,
    hasDraftContent: () => message.length > 0 || attachments.attachments.length > 0,
    sending: busy,
    // Nothing runs before the session exists: Send just sends.
    working: false,
    // Mirrors useComposer's gate: a ready attachment with no typed draft is a
    // sendable file-only message (the API requires non-empty text, so send()
    // substitutes FILE_ONLY_MESSAGE_TEXT).
    canSend:
      (createdSessionAuthority !== null ||
        message.trim().length > 0 ||
        attachments.readyResources.length > 0) &&
      !busy &&
      sendBlocker === null,
    // What Send needs right after the page opens is still loading: an early
    // Send waits for it instead of doing nothing. Any other blocker shows its
    // line below the composer.
    preparing: composerSendBlockerIsLoading(sendBlocker),
    pause: async () => {},
    pausing: false,
    resume: async () => {},
    resumeScope: async () => {},
    resuming: false,
    draft: null,
    draftRevision: newSessionDraft.revision,
    draftLoading: newSessionDraft.loading,
    draftSaving: newSessionDraft.saving,
    // A stale autosaved draft must not block or distract from explicit Send.
    draftConflict: null,
    policy: {
      model: context.model,
      reasoningEffort: context.reasoningEffort,
      latencyMode: context.latencyMode,
    },
    setModel: (model) => {
      setModelProvided(true);
      context.setModel(model);
    },
    setReasoningEffort: (effort) => {
      setModelProvided(true);
      context.setReasoningEffort(effort);
    },
    setLatencyMode: (latencyMode) => {
      setModelProvided(true);
      context.setLatencyMode(latencyMode);
    },
    draftPersistence: "disabled",
    applyDraft: () => {},
    reloadDraft: newSessionDraft.reload,
    resolveDraftConflict: newSessionDraft.resolveConflict,
    restoredResources: [],
    removeRestoredResource: () => {},
    // A brief outage is explained once by the composer's own connection line
    // (offline, updating or reconnecting), never as a red error with a
    // request reference.
    // A refused start has its own line below, so the draft error it usually
    // comes with is not repeated here.
    error:
      cannotStart ||
      createFailureMessage !== null ||
      newSessionDraft.unavailable ||
      newSessionDraft.conflict
        ? null
        : newSessionDraft.error,
    ...connectionWaitState([
      {
        unavailable: newSessionDraft.unavailable,
        maintenance: isMaintenanceError(newSessionDraft.error),
      },
      { unavailable: connectionAccounts.unavailable, maintenance: connectionAccounts.maintenance },
    ]),
    clearError: newSessionDraft.clearError,
    send: async () => await submitNewSession(null),
    steer: async () => {
      const text =
        message.trim() || (attachments.readyResources.length > 0 ? FILE_ONLY_MESSAGE_TEXT(t) : "");
      if (!text || busy || attachments.hasUnresolved || !computeReady || !newSessionPolicyValid) {
        return false;
      }
      return await createComposer.send();
    },
  };
  useBrowserAccountBridgeBlocker(`new-session-composer:${workspaceId}`, () => {
    if (attachments.hasUnresolved) {
      return {
        id: "ignored",
        label: "A file upload is not settled",
        detail: "Wait for the upload or remove it before changing accounts.",
      };
    }
    if (busy || submitting || newSessionDraft.saving) {
      return {
        id: "ignored",
        label: "A new-session mutation is still running",
        detail: "Wait for the current save or session creation to finish.",
      };
    }
    return createComposer.hasDraftContent()
      ? {
          id: "ignored",
          label: "The new-session composer has an unsent draft",
          detail: "Continuing clears the account-bound draft.",
        }
      : null;
  });

  return { selectComposerAgent, launchSkillCapabilityId, createComposer };
}

export type NewChatLaunch = ReturnType<typeof useNewChatLaunch>;
