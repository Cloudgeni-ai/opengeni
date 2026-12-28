import type { ChatClient } from "@opengeni/sdk";
import type { SendMessageInput } from "@opengeni/sdk";
import { useLayoutEffect, useMemo, useRef } from "react";
import { projectPendingApprovals } from "../approvals";
import { conversationTimeline } from "../conversation-timeline";
import { useSessionStartupTimeline, type PendingPrompt } from "../lib/session-startup-timeline";
import { admissionRecheckControl } from "../session-admission-model";
import { useOpenGeni, type ClientOverride } from "../session-context";
import {
  promptSendDestination,
  sessionArchived,
  sessionTurnKeepsRunControl,
} from "../session-status-model";
import { useWorkspaceModelCatalog } from "./use-available-models";
import { useClientConfigFlags } from "./use-client-config-flags";
import { useComposer } from "./use-composer";
import { type UseComposerOptions } from "./use-composer/types";
import {
  sessionUploadScopeCurrent,
  pasteUploadsGate,
  uploadScopeForSession,
  useFileAttachments,
  usePasteChips,
} from "./use-file-attachments";
import { useHumanInputRequests } from "./use-human-input";
import { useSession } from "./use-session";
import { useSessionControl } from "./use-session-control";
import { useSessionEvents } from "./use-session-events";
import { useTurnQueue } from "./use-turn-queue";

export type UseSessionConversationOptions = ClientOverride<ChatClient> & {
  /** Uploads remain subject to the client's capabilities. Defaults to true. */
  attachments?: boolean | undefined;
  /** Defaults to the client's model-selection offer. */
  modelPicker?: boolean | undefined;
  /**
   * Optional host context and notifications. The stock composer still owns
   * draft validation, annotations, retry identity, queueing and delivery.
   * File cleanup and upload blocking are composed with, not replaced by, these hooks.
   *
   * `busySend: "steer"` gives people one Send and nothing to learn: a message
   * sent while the agent works is read as soon as it can, with no Queue
   * choice beside Send and no Queue or Steer words (`offerQueue` brings the
   * Queue choice back).
   */
  composerOptions?:
    | (Pick<
        UseComposerOptions,
        | "sendExtras"
        | "restoreHostAttachment"
        | "sendBlocked"
        | "onSubmitted"
        | "onSent"
        | "onDeliveryError"
        | "reviseRefusedAccounts"
        | "initialDraft"
        | "busySend"
        | "offerQueue"
      > & {
        /** Keep the draft in memory and send without using the server draft. Default: durable. */
        draftPersistence?: "durable" | "local" | undefined;
      })
    | undefined;
  /**
   * The first prompt, when the host sent it before this conversation could
   * read it back (for example while the host's server creates the session).
   * The conversation shows it with the startup row from the first frame,
   * keeps them while the session id is still `null` and history loads, and
   * then hands over to the live timeline without a blank frame or a second
   * loading style. While the id is `null` the conversation shows the prompt
   * the host currently passes, such as `useNewConversation`'s
   * `pendingPrompt`, so one mounted controller shows each new conversation's
   * own first prompt. When the id arrives it keeps the prompt passed then, or
   * the last one passed while the id was `null`, and ignores later changes.
   * While the id is `null` nothing can be sent, and the stock view disables
   * its composer; a custom layout should disable its composer too, since a
   * draft written then is not carried into the created session.
   */
  pendingPrompt?: PendingPrompt | null | undefined;
};

export type { PendingPrompt };

export type SessionConversationController = ReturnType<typeof useSessionConversation>;

/**
 * The complete conversation's state, independent of its layout. Mount once in
 * a stable host and pass the result to SessionConversationView, or compose the
 * stock timeline/chrome/composer around the same controller. Unmounting a view
 * does not dispose the stream, draft or uploads while this hook stays mounted.
 * The ordinary SessionConversation component uses this exact implementation.
 */
export function useSessionConversation(
  /** `null` while the host is still creating the session; pass `pendingPrompt` with it. */
  sessionId: string | null,
  options: UseSessionConversationOptions = {},
) {
  const context = useOpenGeni(options);
  const scope = { client: context.client, workspaceId: context.workspaceId };
  const config = useClientConfigFlags(context.client);
  const showModelPicker = options.modelPicker ?? config.modelSelection;
  const catalog = useWorkspaceModelCatalog({ ...scope, enabled: showModelPicker });
  const feed = useSessionEvents(sessionId, scope);
  const pendingPrompt = usePendingPrompt(
    options.pendingPrompt ?? null,
    sessionId,
    feed.initialHistoryReady,
  );
  const eventOptions = { ...scope, events: feed.events };
  const detail = useSession(sessionId, eventOptions);
  const queue = useTurnQueue(sessionId, eventOptions);
  const human = useHumanInputRequests(sessionId, eventOptions);
  const control = useSessionControl(sessionId, scope);
  const approvals = useMemo(() => projectPendingApprovals(feed.events), [feed.events]);
  // As in the web app: a private chat's attachments are its owner's alone.
  // A paste still uploading when the host switches chats comes back with its chat.
  const uploadScope = uploadScopeForSession(detail.session);
  // A long paste becomes a file, and a kept one uploads again, only once this
  // visit has read who can see the chat, so a private chat's paste is never
  // stored for the whole workspace.
  const uploadScopeCurrent = sessionUploadScopeCurrent(sessionId, detail, feed.events);
  const files = useFileAttachments({
    ...scope,
    scope: uploadScope,
    draftKey: sessionId ?? undefined,
    pasteUploadsReady: pasteUploadsGate(uploadScopeCurrent, Boolean(detail.error)),
  });
  const composerFiles = usePasteChips(files, uploadScopeCurrent);
  const clearFiles = files.clear;
  const attachmentSession = useRef(sessionId);
  useLayoutEffect(() => {
    if (attachmentSession.current === sessionId) return;
    const created = attachmentSession.current === null;
    attachmentSession.current = sessionId;
    // A session the host just created keeps what the person attached meanwhile.
    if (created) return;
    // Upload transport is workspace-scoped; these unsent cards belong to one
    // conversation. Retiring them also makes late settlements no-ops because
    // their local attachment identities no longer exist in the queue.
    clearFiles();
  }, [clearFiles, sessionId]);
  const uploadsEnabled = (options.attachments ?? true) && config.uploads;
  const status = feed.sessionStatus ?? detail.session?.status;
  // Cancelled, or archived (read-only even when its last run ended idle).
  const terminal =
    status === "cancelled" || (detail.session ? sessionArchived(detail.session) : false);
  const importedArchive = detail.session?.importedArchive?.readOnly === true;
  const host = options.composerOptions;
  const session = detail.session;
  const resolveExtras = () =>
    typeof host?.sendExtras === "function" ? host.sendExtras() : host?.sendExtras;
  const releaseSentFiles = (input: SendMessageInput) =>
    files.removeReadyFiles(
      (input.resources ?? []).flatMap((resource) =>
        resource.kind === "file" ? [resource.fileId] : [],
      ),
    );
  const composer = useComposer(sessionId, {
    ...eventOptions,
    initialDraft: host?.initialDraft,
    draftPersistence: host?.draftPersistence,
    initialPolicy:
      host?.draftPersistence === "local" && session
        ? {
            model: session.model,
            reasoningEffort: session.reasoningEffort,
            latencyMode: session.latencyMode,
          }
        : undefined,
    busySend: host?.busySend,
    offerQueue: host?.offerQueue,
    restoreHostAttachment: host?.restoreHostAttachment,
    effectiveControl: queue.effectiveControl ?? detail.session?.effectiveControl,
    // As in the console and the native screen: a turn that is still current
    // (running or recovering) means a Send waits. A turn parked on provider
    // capacity does not: the Send replaces it and starts right away.
    sendDestination: () =>
      promptSendDestination({
        status,
        activeTurnId: detail.session?.activeTurnId,
        queuedPrompts: queue.queue.length,
        admissionBlock: detail.session?.admissionBlock,
      }),
    sendExtras: () => {
      const extras = resolveExtras();
      return {
        ...extras,
        resources: [...(extras?.resources ?? []), ...(uploadsEnabled ? files.readyResources : [])],
      };
    },
    sendBlocked: () =>
      sessionId === null ||
      terminal ||
      importedArchive ||
      (uploadsEnabled && files.hasUnresolved) ||
      host?.sendBlocked?.() === true,
    onSubmitted: (text, input) => {
      releaseSentFiles(input);
      return host?.onSubmitted?.(text, input);
    },
    onSent: (text, input) => {
      releaseSentFiles(input);
      return host?.onSent?.(text, input);
    },
    onDeliveryError: host?.onDeliveryError,
    reviseRefusedAccounts: host?.reviseRefusedAccounts,
  });
  const conversation = useMemo(
    () => conversationTimeline(feed.timeline, queue, composer),
    [feed.timeline, queue, composer],
  );
  // The same startup row as the web app's session page: from the accepted
  // prompt until the turn's own work row, one loading state, never a gap.
  // A session without control state yet shows no startup row rather than
  // guessing whether it is active.
  const sessionControl = session?.effectiveControl;
  const timeline = useSessionStartupTimeline(conversation, {
    session:
      session && sessionControl
        ? {
            ...session,
            effectiveControl: admissionRecheckControl(
              sessionControl,
              queue.effectiveControl,
              composer.effectiveControl,
            ),
          }
        : null,
    events: feed.events,
    optimisticMessages: composer.optimisticMessages,
    hasNewer: feed.hasNewer,
    queue: queue.snapshot,
    pendingPrompt,
    historyReady: sessionId !== null && feed.initialHistoryReady,
  });
  const error = detail.error ?? feed.error ?? human.error;
  const loadFailed = Boolean(feed.error) && !feed.initialHistoryReady;
  const retry = async () => {
    await Promise.all([
      ...(detail.error ? [detail.refresh()] : []),
      ...(human.error ? [human.refresh()] : []),
      ...(feed.error ? [feed.jumpToLatest()] : []),
    ]);
  };

  return {
    ...scope,
    sessionId,
    config,
    catalog,
    showModelPicker,
    feed,
    detail,
    queue,
    human,
    control,
    approvals,
    files: composerFiles,
    uploadsEnabled,
    composer,
    /** The same live application context for text and durable voice messages. */
    getModelContext: () => resolveExtras()?.modelContext,
    timeline,
    status,
    terminal,
    importedArchive,
    running: sessionTurnKeepsRunControl(status),
    error,
    loadFailed,
    retry,
  };
}

/**
 * The first prompt belongs to the conversation it was sent in: the session
 * that is still being created (`null`) and the id it then gets. While the id
 * is `null` it is whatever the host passes now, so each new conversation in a
 * mounted controller shows its own. From the id on it is fixed: hosts often
 * drop the prompt in the same render the id arrives, or after it. It retires
 * once that session's history is readable, or when the conversation moves to
 * any other session, so no later session can show it.
 */
function usePendingPrompt(
  prompt: PendingPrompt | null,
  sessionId: string | null,
  historyReady: boolean,
): PendingPrompt | null {
  const owner = useRef<{ sessionId: string | null; prompt: PendingPrompt | null } | null>(null);
  owner.current ??= { sessionId, prompt };
  const current = owner.current;
  // Still creating: follow the host, and keep its last prompt when the id arrives.
  if (current.sessionId === null)
    current.prompt = sessionId === null ? prompt : (prompt ?? current.prompt);
  // A new conversation (`null` again) takes the host's prompt; another session has none.
  else if (current.sessionId !== sessionId) current.prompt = sessionId === null ? prompt : null;
  current.sessionId = sessionId;
  if (sessionId !== null && historyReady) current.prompt = null;
  return current.prompt;
}
