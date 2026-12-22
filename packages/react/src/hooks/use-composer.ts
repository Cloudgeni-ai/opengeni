import { useCallback, useEffect } from "react";
import { useErrorMessage } from "../lib/error-message";
import { useShowPurchasePrompts } from "../lib/purchase-presentation";
import { useOpenGeniText } from "../messages/runtime";
import { useEmbeddedSession } from "../session-context";
import type { StoredFileClientLike } from "../stored-file-preview";
import { useDraftLoading } from "./use-composer/draft-loading";
import { pickedPolicy } from "./use-composer/draft-payload";
import { useDraftSaving } from "./use-composer/draft-saving";
import { initialComposerShadow } from "./use-composer/draft-shadow";
import { useComposerEditing } from "./use-composer/editing";
import { optimisticSendWaiting } from "./use-composer/event-settlement";
import { useComposerFields } from "./use-composer/fields";
import {
  type ComposerOptimisticMessage,
  pendingComposerOperationKey,
} from "./use-composer/operation-memory";
import { useOptimisticSends } from "./use-composer/optimistic-sends";
import {
  COMPOSER_DICTATIONS_MAX,
  hostAttachment,
  resolveSendExtras,
} from "./use-composer/send-input";
import { useComposerSend } from "./use-composer/sending";
import { EDIT_RELEASE_AFTER_EMPTY_MS } from "./use-composer/service-hold";
import { useSessionControls } from "./use-composer/session-controls";
import { useComposerSettings } from "./use-composer/settings";
import {
  cloneAnnotations,
  restoreOptimisticSendOperations,
  restorePendingComposerOperation,
} from "./use-composer/stored-operations";
import type { ComposerControllerState, UseComposerOptions } from "./use-composer/types";

export { isComposerDraftEvent } from "./use-composer/draft-payload";
export type { InitialComposerDraft } from "./use-composer/draft-shadow";
export {
  type ComposerOptimisticMessage,
  forgetAllComposerOperations,
} from "./use-composer/operation-memory";
export {
  FILE_ONLY_MESSAGE_TEXT,
  resolveSendExtras,
  composeSendInput,
  shouldSubmitOnKey,
  shouldSteerOnKey,
} from "./use-composer/send-input";
export { subscribeComposerSends } from "./use-composer/send-notifications";
export {
  type PendingComposerSendTarget,
  listPendingComposerSendTargets,
} from "./use-composer/stored-operations";
export type {
  ComposerPolicy,
  ComposerSendExtras,
  ComposerSendOptions,
  ComposerBusySend,
  UseComposerOptions,
  ComposerStopConfirmation,
  ComposerState,
  ComposerControllerState,
  ComposerSteeringState,
} from "./use-composer/types";

/**
 * Draft + send + Pause/Resume state for the chat composer — the only
 * human-to-agent input surface. The draft survives a failed send (nothing is
 * more hostile than losing a typed message); each send carries a generated
 * `clientEventId` so retries stay idempotent server-side.
 */
export function useComposer(
  sessionId: string | null | undefined,
  options: UseComposerOptions = {},
): ComposerControllerState {
  const t = useOpenGeniText();
  const showPurchasePrompts = useShowPurchasePrompts();
  const { client, workspaceId, registerSessionReconciler, workspaceDraftsEvent } =
    useEmbeddedSession(options);
  const formatError = useErrorMessage();
  const persistence = options.draftPersistence ?? "durable";
  const durableDrafts = persistence === "durable";
  const localDraft = persistence === "local";
  if (persistence === "disabled" && !options.initialPolicy) {
    throw new Error("useComposer requires initialPolicy when draft persistence is disabled");
  }
  const targetKey = `${workspaceId}\u0000${sessionId ?? ""}\u0000${persistence}`;
  const pendingOperationKey = localDraft
    ? null
    : pendingComposerOperationKey(workspaceId, sessionId);
  const initialPendingOperation = restorePendingComposerOperation(pendingOperationKey);
  const initialOptimisticSends = restoreOptimisticSendOperations(
    t,
    pendingOperationKey,
    options.canBuyCredits ?? true,
    showPurchasePrompts,
    options.offlineSendQueue === true,
  );
  const initialShadow =
    initialPendingOperation?.newerShadow ??
    initialOptimisticSends.at(-1)?.newerShadow ??
    initialComposerShadow(options.initialDraft);
  const fields = useComposerFields({
    sessionId,
    options,
    t,
    persistence,
    durableDrafts,
    targetKey,
    initialPendingOperation,
    initialOptimisticSends,
    initialShadow,
  });
  const {
    value,
    setValue,
    annotations,
    setAnnotations,
    annotationReviewTargetId,
    stateTargetKey,
    sending,
    optimisticSends,
    steering,
    pausing,
    stopping,
    stopConfirmation,
    resuming,
    error,
    setError,
    draftReadError,
    setDraftReadError,
    draftHydrationRetrying,
    draft,
    setDraft,
    draftLoading,
    draftSaving,
    draftConflict,
    setDraftConflict,
    policy,
    restoredResources,
    setRestoredResources,
    pendingOperationRef,
    optimisticSendsRef,
    serviceWaitRef,
    serviceWaiting,
    steeringOccurredAtRef,
    valueRef,
    dictationIdsRef,
    annotationsRef,
    policyRef,
    policyPickedRef,
    policyPicked,
    draftRef,
    restoredResourcesRef,
    localEditRevision,
    targetGeneration,
  } = fields;
  const settings = useComposerSettings({ fields, options, targetKey });
  const {
    sendExtrasRef,
    restoreHostAttachmentRef,
    busySend,
    singleSend,
    sendBlockedRef,
    offlineSendQueue,
    offlineSendQueueRef,
    disposedRef,
  } = settings;
  const loading = useDraftLoading({
    fields,
    settings,
    sessionId,
    options,
    t,
    showPurchasePrompts,
    client,
    workspaceId,
    registerSessionReconciler,
    workspaceDraftsEvent,
    persistence,
    durableDrafts,
    localDraft,
    targetKey,
    pendingOperationKey,
  });
  const {
    ownsStorage,
    effectiveControlRef,
    targetKeyRef,
    setOptimisticDraftShadow,
    applyDraft,
    loadDraft,
    pendingAcceptedControl,
    currentDraftPayload,
  } = loading;
  const saving = useDraftSaving({
    fields,
    settings,
    loading,
    sessionId,
    client,
    workspaceId,
    durableDrafts,
    targetKey,
  });
  const { persistPayload, flushDraft } = saving;
  const queue = useOptimisticSends({
    fields,
    settings,
    loading,
    saving,
    sessionId,
    options,
    t,
    client,
    workspaceId,
    formatError,
    durableDrafts,
    targetKey,
    pendingOperationKey,
  });
  const { replaceOptimisticSends } = queue;
  const {
    steer,
    takesBusyPath,
    send,
    queueSend,
    sendAlternate,
    alternateSend,
    retryOptimisticMessage,
    removeOptimisticMessage,
  } = useComposerSend({
    fields,
    settings,
    loading,
    saving,
    queue,
    sessionId,
    t,
    client,
    workspaceId,
    formatError,
    durableDrafts,
    localDraft,
    targetKey,
    pendingOperationKey,
  });
  const {
    hasReadyResources,
    hasPendingOperation,
    annotationsComplete,
    pause,
    stop,
    confirmStop,
    cancelStopConfirmation,
    resume,
    resumeScope,
  } = useSessionControls({
    fields,
    settings,
    loading,
    saving,
    sessionId,
    options,
    client,
    workspaceId,
    targetKey,
  });
  const {
    updateValue,
    addAnnotation,
    updateAnnotation,
    removeAnnotation,
    clearAnnotationReviewTarget,
    requestAnnotationReview,
    updateModel,
    updateReasoningEffort,
    updateLatencyMode,
    removeRestoredResource,
    hasDraftContent,
  } = useComposerEditing({ fields, settings, loading, targetKey, pendingOperationKey });

  const restoreOptimisticMessage = useCallback(
    (clientEventId: string): void => {
      if (
        targetKeyRef.current !== targetKey ||
        draftLoading ||
        pendingOperationRef.current ||
        hasDraftContent()
      )
        return;
      const operation = optimisticSendsRef.current.find(
        (candidate) => candidate.clientEventId === clientEventId,
      );
      if (
        !operation ||
        operation.state !== "failed" ||
        operation.outcomeUnknown ||
        operation.editing
      )
        return;
      if (operation.hostAttachmentId) {
        if (disposedRef.current || !ownsStorage() || sendBlockedRef.current?.()) return;
        const revision = localEditRevision.current;
        try {
          if (restoreHostAttachmentRef.current?.(operation.hostAttachmentId) !== true) return;
          // A React state update alone isn't synchronous. Never detach the
          // text from its row on a stale, missing or changed snapshot.
          const restored = resolveSendExtras(sendExtrasRef.current);
          if (
            restored.hostAttachmentId !== operation.hostAttachmentId ||
            restored.modelContext !==
              (operation.contextSnapshot
                ? operation.contextSnapshot.selection
                : operation.input.modelContext) ||
            targetKeyRef.current !== targetKey ||
            disposedRef.current ||
            !ownsStorage() ||
            localEditRevision.current !== revision ||
            pendingOperationRef.current ||
            !optimisticSendsRef.current.includes(operation)
          )
            return;
        } catch {
          // Host couldn't reopen the selection. The failed row still owns it.
          return;
        }
      }
      // Restoring is a new draft edit, not a retry. Keep the user's current model
      // selection and never copy credentials from the old rejected request.
      localEditRevision.current += 1;
      valueRef.current = operation.text;
      restoredResourcesRef.current = [...operation.resources];
      annotationsRef.current = cloneAnnotations(operation.annotations);
      setValue(operation.text);
      setRestoredResources(restoredResourcesRef.current);
      setAnnotations(annotationsRef.current);
      setError(null);
      setOptimisticDraftShadow({
        text: operation.text,
        resources: restoredResourcesRef.current,
        annotations: annotationsRef.current,
        policy: pickedPolicy(policyPickedRef, policyRef),
      });
      replaceOptimisticSends((current) =>
        offlineSendQueueRef.current
          ? // Keeps its place, and the order, until the edit is sent or dropped.
            current.map((candidate) =>
              candidate.clientEventId === clientEventId
                ? { ...candidate, editing: true }
                : candidate,
            )
          : current.filter((candidate) => candidate.clientEventId !== clientEventId),
      );
    },
    [
      draftLoading,
      hasDraftContent,
      ownsStorage,
      replaceOptimisticSends,
      setOptimisticDraftShadow,
      targetKey,
      targetKeyRef,
      pendingOperationRef,
      optimisticSendsRef,
      disposedRef,
      sendBlockedRef,
      localEditRevision,
      restoreHostAttachmentRef,
      sendExtrasRef,
      valueRef,
      restoredResourcesRef,
      annotationsRef,
      setValue,
      setRestoredResources,
      setAnnotations,
      setError,
      policyPickedRef,
      policyRef,
      offlineSendQueueRef,
    ],
  );

  // A message taken back to edit stops holding the ones behind it once the
  // box stays empty without sending it: clearing the box to retype the
  // message keeps its place.
  const composerEmpty =
    value.trim().length === 0 && restoredResources.length === 0 && annotations.length === 0;
  const holdingEdit = optimisticSends.some((candidate) => candidate.editing);
  useEffect(() => {
    if (!offlineSendQueue || draftLoading || !composerEmpty || !holdingEdit) return;
    const timer = setTimeout(() => {
      replaceOptimisticSends((current) => current.filter((candidate) => !candidate.editing));
    }, EDIT_RELEASE_AFTER_EMPTY_MS);
    return () => clearTimeout(timer);
  }, [composerEmpty, draftLoading, holdingEdit, offlineSendQueue, replaceOptimisticSends]);

  const resolveDraftConflict = useCallback(
    async (choice: "keep_mine" | "use_remote"): Promise<void> => {
      const ownedTargetKey = targetKey;
      const ownedGeneration = targetGeneration.current;
      if (!sessionId || !durableDrafts || targetKeyRef.current !== ownedTargetKey) return;
      const remote = await client.getComposerDraft(workspaceId, sessionId);
      if (targetKeyRef.current !== ownedTargetKey || targetGeneration.current !== ownedGeneration) {
        return;
      }
      if (choice === "use_remote") {
        applyDraft(remote);
        setError(null);
        return;
      }
      draftRef.current = remote;
      setDraft(remote);
      setDraftConflict(null);
      setError(null);
      const payload = currentDraftPayload();
      if (payload) {
        await persistPayload({ ...payload, expectedRevision: remote.revision }, undefined);
      }
    },
    [
      applyDraft,
      client,
      currentDraftPayload,
      durableDrafts,
      persistPayload,
      sessionId,
      targetKey,
      workspaceId,
      targetGeneration,
      targetKeyRef,
      setError,
      draftRef,
      setDraft,
      setDraftConflict,
    ],
  );

  const identityMatches = stateTargetKey === targetKey;
  const visibleSteering = identityMatches ? steering : null;
  const waitingFor = offlineSendQueue
    ? optimisticSendWaiting(optimisticSends, serviceWaitRef.current)
    : null;
  const visibleOptimisticMessages: ComposerOptimisticMessage[] = identityMatches
    ? [
        ...optimisticSends
          .filter((operation) => !operation.editing)
          .map(
            ({
              input: _input,
              draftPayload: _payload,
              canRetry: _retry,
              heldOffline: _heldOffline,
              editing: _editing,
              contextSnapshot: _snapshot,
              preparing: _preparing,
              ...item
            }) => {
              const waiting = waitingFor?.get(item.clientEventId);
              if (item.hostAttachmentId && item.state === "failed") {
                item.canRestore =
                  !item.outcomeUnknown &&
                  Boolean(options.restoreHostAttachment) &&
                  !sendBlockedRef.current?.();
              }
              return waiting ? { ...item, waiting } : item;
            },
          ),
        ...(visibleSteering?.clientEventId
          ? [
              {
                clientEventId: visibleSteering.clientEventId,
                ...hostAttachment(pendingOperationRef.current?.hostAttachmentId),
                delivery: "steer" as const,
                destination: "chat" as const,
                text: visibleSteering.text,
                annotations:
                  pendingOperationRef.current?.delivery === "steer"
                    ? pendingOperationRef.current.annotationsAtSend
                    : [],
                resources:
                  pendingOperationRef.current?.delivery === "steer"
                    ? pendingOperationRef.current.resourcesAtSend
                    : [],
                occurredAt: steeringOccurredAtRef.current,
                state:
                  visibleSteering.phase === "submitting"
                    ? ("sending" as const)
                    : visibleSteering.phase === "failed"
                      ? ("failed" as const)
                      : ("queued" as const),
                turnId: visibleSteering.turnId,
                triggerEventId: visibleSteering.triggerEventId,
                ...(visibleSteering.error ? { error: visibleSteering.error } : {}),
                ...(visibleSteering.outcomeUnknown !== undefined
                  ? { outcomeUnknown: visibleSteering.outcomeUnknown }
                  : {}),
              },
            ]
          : []),
      ]
    : [];
  const reloadDraft = useCallback(async () => await loadDraft(true), [loadDraft]);
  const clearError = useCallback(() => {
    if (targetKeyRef.current !== targetKey) return;
    setError(null);
    setDraftReadError(null);
    setDraftConflict(null);
  }, [targetKey, targetKeyRef, setError, setDraftReadError, setDraftConflict]);
  // `valueRef` is the synchronous composer authority. React state exists to
  // schedule renders, but a concurrent autosave settlement can render the
  // previous state lane after a newer input event has already updated the ref.
  // Projecting that stale state into a controlled textarea rewrites the old
  // draft for one commit, which moves the caret and can briefly resurrect a
  // submitted message. Never let an incidental render outrank the latest
  // local lifecycle decision.
  const visibleValue = identityMatches ? valueRef.current : "";
  /**
   * A dictation taken into this chat (`useVoiceInput`'s `onTaken`) whose text
   * is now in the box: the next Send of the box names it, so the chat's agent
   * gets a reference to its audio with that message only.
   */
  const addDictation = useCallback(
    (recordingId: string) => {
      if (targetKeyRef.current !== targetKey) return;
      const ids = dictationIdsRef.current;
      if (ids.includes(recordingId) || ids.length >= COMPOSER_DICTATIONS_MAX) return;
      dictationIdsRef.current = [...ids, recordingId];
    },
    [targetKey, targetKeyRef, dictationIdsRef],
  );

  return {
    value: visibleValue,
    setValue: updateValue,
    addDictation,
    annotations: identityMatches ? annotations : [],
    addAnnotation,
    updateAnnotation,
    removeAnnotation,
    annotationReviewTargetId: identityMatches ? annotationReviewTargetId : null,
    clearAnnotationReviewTarget,
    requestAnnotationReview,
    hasDraftContent,
    send,
    sendToQueue: queueSend,
    busySend,
    singleSend,
    alternateSend: identityMatches ? alternateSend : null,
    working: identityMatches && takesBusyPath(),
    sendAlternate: singleSend ? undefined : sendAlternate,
    optimisticMessages: visibleOptimisticMessages,
    retryOptimisticMessage,
    restoreOptimisticMessage:
      !draftLoading && !pendingOperationRef.current && !hasDraftContent()
        ? restoreOptimisticMessage
        : undefined,
    removeOptimisticMessage,
    steer,
    steering: visibleSteering,
    // Receipt-backed: an accepted Steer stops the previous attempt, and an
    // accepted Pause whose receipt still reports physical settlement stops the
    // current one. Once the authoritative control catches up, the queue
    // snapshot owns this projection.
    stoppingAttempt: identityMatches
      ? visibleSteering?.phase === "accepted" && visibleSteering.stoppingPreviousAttempt === true
        ? "previous"
        : pendingAcceptedControl?.state === "paused" && pendingAcceptedControl.settlement !== null
          ? "current"
          : null
      : null,
    sending: identityMatches ? sending : false,
    canSend:
      identityMatches &&
      Boolean(sessionId) &&
      !sending &&
      !draftLoading &&
      (policy !== null || localDraft) &&
      sendBlockedRef.current?.() !== true &&
      annotationsComplete &&
      (hasPendingOperation ||
        visibleValue.trim().length > 0 ||
        hasReadyResources ||
        annotations.length > 0),
    // The saved draft is still loading, or its first read is being retried:
    // an early Send waits for it (the composer bounds how long).
    preparing: identityMatches
      ? Boolean(sessionId) && (draftLoading || draftHydrationRetrying)
      : Boolean(sessionId) && durableDrafts,
    pause,
    pausing: identityMatches ? pausing : false,
    stop,
    stopping: identityMatches ? stopping : false,
    stopConfirmation: identityMatches ? stopConfirmation : null,
    confirmStop,
    cancelStopConfirmation,
    resume,
    resumeScope,
    resuming: identityMatches ? resuming : false,
    effectiveControl: identityMatches ? effectiveControlRef.current : null,
    draft: identityMatches ? draft : null,
    draftRevision: identityMatches ? (draft?.revision ?? 0) : 0,
    draftLoading: identityMatches ? draftLoading : Boolean(sessionId) && durableDrafts,
    draftSaving: identityMatches ? draftSaving : false,
    draftConflict: identityMatches ? draftConflict : null,
    flushDraft,
    policy: identityMatches ? policy : null,
    sendPolicy: identityMatches && policyPicked ? policy : null,
    setModel: updateModel,
    setReasoningEffort: updateReasoningEffort,
    setLatencyMode: updateLatencyMode,
    draftPersistence: persistence,
    applyDraft,
    reloadDraft,
    resolveDraftConflict,
    restoredResources: identityMatches ? restoredResources : [],
    removeRestoredResource,
    ...(sessionId
      ? {
          fileSource: {
            // The SDK client reads files; a narrower session proxy without
            // those reads shows restored files as named chips.
            client: client as StoredFileClientLike,
            workspaceId,
            sessionId,
          },
        }
      : {}),
    error: identityMatches ? (error ?? draftReadError) : null,
    clearError,
    canBuyCredits: options.canBuyCredits ?? true,
    reconnecting: identityMatches ? serviceWaiting !== false : false,
    serviceMaintenance: identityMatches && serviceWaiting === "updating",
  };
}
