import {
  type ChatClient,
  OpenGeniApiError,
  type SendMessageInput,
  type SessionEvent,
  type SubmitComposerDraftResponse,
  isMaintenanceError,
} from "@opengeni/sdk";
import { useCallback, useEffect } from "react";
import type { EmbeddedSessionClientLike } from "../../client";
import {
  ComposerReconciliationRequiredError,
  ComposerStateError,
  composerSubmissionCanRetry,
  composerSubmissionErrorMessage,
} from "../../lib/format";
import { notifyObserver as notifyComposerObserver } from "../../lib/notify-observer";
import {
  TRANSIENT_RECONNECT_INTERVAL_MS,
  isActionFailure,
  isCalmServiceFailure,
  isTransientServiceFailure,
  isUnreachableFailure,
  withinAnswerDeadline,
} from "../../lib/transient-retry";
import type { OpenGeniText } from "../../messages/runtime";
import type { DraftLoading } from "./draft-loading";
import {
  draftSignature,
  mergeResources,
  pickedPolicy,
  promptRoutingFromAcceptedEvent,
} from "./draft-payload";
import type { DraftSaving } from "./draft-saving";
import { reconcileOptimisticSendFromEvents } from "./event-settlement";
import type { ComposerFields } from "./fields";
import { sendDraftBasis } from "./left-drafts";
import type { OptimisticSendOperation } from "./operation-memory";
import { resolveSendExtras } from "./send-input";
import {
  OFFLINE_QUEUE_CHECK_DEADLINE_MS,
  SERVICE_SEND_RETRY_MAX_DELAY_MS,
  serviceWaitingState,
} from "./service-hold";
import type { ComposerSettings } from "./settings";
import {
  rejectsSteerOrSend,
  rememberOptimisticSendOperations,
  updatePendingComposerShadow,
} from "./stored-operations";
import type { UseComposerOptions } from "./types";
import { normalizeError } from "../../lib/error-message";
import { isOutcomeUnknownError } from "@opengeni/contracts/values";

/** Sends shown at once and delivered in the background, with their retries. */
export function useOptimisticSends({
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
}: {
  fields: ComposerFields;
  settings: ComposerSettings;
  loading: DraftLoading;
  saving: DraftSaving;
  sessionId: string | null | undefined;
  options: UseComposerOptions;
  t: OpenGeniText;
  client: EmbeddedSessionClientLike<ChatClient>;
  workspaceId: string;
  formatError: (error: unknown, defaultMessage?: string | undefined) => string;
  durableDrafts: boolean;
  targetKey: string;
  pendingOperationKey: string | null;
}) {
  const {
    sending,
    optimisticSends,
    setOptimisticSends,
    error,
    setError,
    draftReadError,
    draft,
    draftLoading,
    draftConflict,
    policy,
    pendingOperationRef,
    optimisticSendsRef,
    optimisticProcessorBusyRef,
    serviceWaitRef,
    serviceRetryTimerRef,
    connectionBackAtRef,
    processOptimisticSendsRef,
    setServiceWaiting,
    autosaveRetry,
    setAutosaveRetry,
    optimisticCallbackIdsRef,
    valueRef,
    annotationsRef,
    policyRef,
    policyPickedRef,
    policyPicked,
    draftRef,
    restoredResourcesRef,
    targetGeneration,
    draftReadRefusedRef,
    draftReadRetryRef,
    lastSavedSignature,
    sendBasisRef,
    savePickPromptlyRef,
    unsavedDraftRef,
  } = fields;
  const {
    onSent,
    onDeliveryErrorRef,
    reviseRefusedAccountsRef,
    sendExtrasRef,
    steerOrSendUnsupportedRef,
    canBuyCreditsRef,
    offlineSendQueue,
    offlineSendQueueRef,
    disposedRef,
    disposeAbortRef,
  } = settings;
  const {
    ownsStorage,
    confirmContext,
    showPurchasePromptsRef,
    liveExtrasVersion,
    targetKeyRef,
    setOptimisticDraftShadow,
    keepNewerDraftAfterSend,
    loadDraft,
    currentDraftPayload,
  } = loading;
  const {
    followAcceptedDraft,
    acquireDraftSlot,
    resolveSendDraftRevision,
    keepUndeliveredSendInDraft,
    submitDurableSend,
    persistPayload,
  } = saving;

  const replaceOptimisticSends = useCallback(
    (
      update: (current: OptimisticSendOperation[]) => OptimisticSendOperation[],
    ): OptimisticSendOperation[] => {
      if (disposedRef.current || !ownsStorage()) return optimisticSendsRef.current;
      const next = update(optimisticSendsRef.current);
      optimisticSendsRef.current = next;
      rememberOptimisticSendOperations(pendingOperationKey, next);
      setOptimisticSends(next);
      return next;
    },
    [ownsStorage, pendingOperationKey, disposedRef, optimisticSendsRef, setOptimisticSends],
  );

  const markOptimisticAccepted = useCallback(
    (operation: OptimisticSendOperation): void => {
      if (!optimisticCallbackIdsRef.current.has(operation.clientEventId)) {
        optimisticCallbackIdsRef.current.add(operation.clientEventId);
        onSent?.(operation.input.text, operation.input);
      }
      replaceOptimisticSends((current) =>
        current.filter((candidate) => candidate.clientEventId !== operation.clientEventId),
      );
    },
    [onSent, replaceOptimisticSends, optimisticCallbackIdsRef],
  );

  useEffect(() => {
    const events = options.events ?? [];
    if (events.length === 0 || optimisticSendsRef.current.length === 0) return;
    const reconciled = optimisticSendsRef.current.map((operation) =>
      reconcileOptimisticSendFromEvents(operation, events),
    );
    const settledIds = new Set(
      reconciled.filter((item) => item.settled).map((item) => item.operation.clientEventId),
    );
    const changed = reconciled.some(
      (item, index) =>
        item.operation !== optimisticSendsRef.current[index] &&
        !settledIds.has(item.operation.clientEventId),
    );
    // The server took a send this page did not hear back about: read the
    // draft once, as it moved past the revision the send went ahead from.
    // Only when an admission is new here, not each time this runs while one
    // waits for its turn.
    const newlyAdmitted = reconciled.some(
      (item, index) => item.admitted && item.operation !== optimisticSendsRef.current[index],
    );
    for (const item of reconciled) {
      if (item.admitted && !optimisticCallbackIdsRef.current.has(item.operation.clientEventId)) {
        optimisticCallbackIdsRef.current.add(item.operation.clientEventId);
        onSent?.(item.operation.input.text, item.operation.input);
      }
      if (item.settled) markOptimisticAccepted(item.operation);
    }
    if (changed) {
      replaceOptimisticSends((current) =>
        current
          .map(
            (operation) =>
              reconciled.find((item) => item.operation.clientEventId === operation.clientEventId)
                ?.operation ?? operation,
          )
          .filter((operation) => !settledIds.has(operation.clientEventId)),
      );
    }
    if (durableDrafts && newlyAdmitted) void loadDraft(false);
  }, [
    durableDrafts,
    loadDraft,
    markOptimisticAccepted,
    onSent,
    options.events,
    replaceOptimisticSends,
    optimisticSendsRef,
    optimisticCallbackIdsRef,
  ]);

  const processOptimisticSends = useCallback((): void => {
    // A mount whose storage was replaced (another account's) stops sending:
    // it could no longer record what it sent.
    if (!sessionId || optimisticProcessorBusyRef.current || disposedRef.current || !ownsStorage()) {
      return;
    }
    const currentOperations = optimisticSendsRef.current;
    // Under the offline queue a failed send holds the ones behind it, so
    // messages always arrive in the order they were written.
    const operationIndex = currentOperations.findIndex(
      (candidate) =>
        candidate.state === "sending" ||
        (offlineSendQueueRef.current && candidate.state === "failed"),
    );
    const operation = operationIndex < 0 ? undefined : currentOperations[operationIndex];
    if (!operation || operation.state !== "sending" || operation.preparing) return;
    // A durable send goes ahead from the chat's saved draft. One restored
    // before that draft has loaded waits for it (the draft arriving runs this
    // again) instead of failing; an unconfirmed one is reconciled first. Only
    // under the offline queue: elsewhere such a send fails as before.
    if (
      offlineSendQueueRef.current &&
      durableDrafts &&
      draftRef.current === null &&
      operation.draftPayload &&
      operation.expectedDraftRevision === undefined &&
      !operation.outcomeUnknown
    ) {
      const refused = draftReadRefusedRef.current;
      if (!refused) return;
      // The draft cannot be read and that read is not retried: the message
      // fails with Retry and Remove instead of waiting forever, and the ones
      // behind it keep waiting for it.
      replaceOptimisticSends((current) =>
        current.map((candidate) =>
          candidate.clientEventId === operation.clientEventId
            ? {
                ...candidate,
                state: "failed",
                error: formatError(
                  refused,
                  composerSubmissionErrorMessage(
                    t,
                    refused,
                    canBuyCreditsRef.current,
                    showPurchasePromptsRef.current,
                  ),
                ),
                retryable: true,
                outcomeUnknown: false,
              }
            : candidate,
        ),
      );
      notifyComposerObserver(onDeliveryErrorRef.current, refused, operation.input, "send");
      return;
    }
    const held = serviceWaitRef.current.get(operation.clientEventId);
    if (held && held.retryAt > Date.now()) {
      // Opengeni is updating: this send (and everything behind it, in order)
      // waits for its scheduled retry.
      if (serviceRetryTimerRef.current === null) {
        serviceRetryTimerRef.current = setTimeout(
          () => {
            serviceRetryTimerRef.current = null;
            processOptimisticSendsRef.current();
          },
          Math.max(0, held.retryAt - Date.now()),
        );
      }
      return;
    }
    const ownedTargetKey = targetKey;
    const ownedGeneration = targetGeneration.current;
    optimisticProcessorBusyRef.current = true;
    const attemptStartedAt = Date.now();
    if (operation.untried) {
      // Recorded before anything goes out: from here it may arrive.
      replaceOptimisticSends((current) =>
        current.map((candidate) =>
          candidate.clientEventId === operation.clientEventId
            ? { ...candidate, untried: undefined }
            : candidate,
        ),
      );
    }
    void (async () => {
      let mutationFailureObserved = false;
      // The draft save failed before anything was submitted.
      let notSubmitted = false;
      let holding = false;
      // Held from this send's draft save through its submit.
      let releaseDraftSlot: (() => void) | null = null;
      /**
       * Keep a send that failed only because Opengeni is updating: it stays
       * "sending" with the same client event ID and is retried with backoff.
       * An unconfirmed attempt is reconciled against the timeline first, so a
       * retry can never deliver it twice. Returns false once the failure is no
       * longer calm (it outlasted a normal update window).
       */
      const holdForService = (cause: unknown, outcomeUnknown: boolean): boolean => {
        if (outcomeUnknown && !operation.canRetry) return false;
        const now = Date.now();
        const previous = serviceWaitRef.current.get(operation.clientEventId);
        const since = isMaintenanceError(cause) ? now : (previous?.since ?? now);
        // Without a connection the send waits on the device for as long as
        // that lasts; retries stay cheap and the next one comes at once when
        // the app is back in front.
        const offline = offlineSendQueueRef.current && isUnreachableFailure(cause);
        if (!offline && !isCalmServiceFailure(cause, since, now)) return false;
        const attempts = (previous?.attempts ?? 0) + 1;
        // A try that started offline can outlast the connection's return; it
        // goes again at once instead of waiting out a backoff.
        const delayMs =
          offline && connectionBackAtRef.current >= attemptStartedAt
            ? 0
            : Math.round(
                Math.min(SERVICE_SEND_RETRY_MAX_DELAY_MS, 1_000 * 2 ** (attempts - 1)) *
                  (0.8 + Math.random() * 0.4),
              );
        serviceWaitRef.current.set(operation.clientEventId, {
          since,
          attempts,
          retryAt: now + delayMs,
          offline,
          maintenance: isMaintenanceError(cause),
        });
        holding = true;
        setServiceWaiting(serviceWaitingState(serviceWaitRef.current));
        replaceOptimisticSends((current) =>
          current.map((candidate) =>
            candidate.clientEventId === operation.clientEventId
              ? {
                  ...candidate,
                  state: "sending",
                  outcomeUnknown,
                  heldOffline: offline || undefined,
                }
              : candidate,
          ),
        );
        return true;
      };
      const markFailed = (cause: unknown, outcomeUnknown: boolean): boolean => {
        if (
          targetKeyRef.current !== ownedTargetKey ||
          targetGeneration.current !== ownedGeneration
        ) {
          return false;
        }
        if (holdForService(cause, outcomeUnknown)) return true;
        const problem = normalizeError(cause);
        replaceOptimisticSends((current) =>
          current.map((candidate) =>
            candidate.clientEventId === operation.clientEventId
              ? {
                  ...candidate,
                  state: "failed",
                  error: formatError(
                    cause,
                    // A message whose send could not be confirmed says so in
                    // the same plain words on every surface. The phone leaves
                    // out the reference, which stays stored with the message.
                    outcomeUnknown && !(problem instanceof ComposerReconciliationRequiredError)
                      ? !offlineSendQueueRef.current &&
                        problem instanceof OpenGeniApiError &&
                        problem.correlationId
                        ? t("hooks.useComposer.notConfirmedCheckStatusWithReference", {
                            reference: problem.correlationId,
                          })
                        : t("hooks.useComposer.notConfirmedCheckStatus")
                      : composerSubmissionErrorMessage(
                          t,
                          problem,
                          canBuyCreditsRef.current,
                          showPurchasePromptsRef.current,
                        ),
                  ),
                  retryable: outcomeUnknown || composerSubmissionCanRetry(problem),
                  outcomeUnknown,
                  correlationId:
                    problem instanceof OpenGeniApiError
                      ? problem.correlationId
                      : candidate.correlationId,
                }
              : candidate,
          ),
        );
        return false;
      };
      try {
        if (operation.outcomeUnknown) {
          let events: SessionEvent[];
          try {
            const check = (signal?: AbortSignal) =>
              client.listEvents(workspaceId, sessionId, {
                includeTypes: [
                  "user.message",
                  "turn.queued",
                  "turn.started",
                  "turn.completed",
                  "turn.failed",
                  "turn.cancelled",
                  "turn.superseded",
                ],
                limit: 250,
                payloadMode: "full",
                ...(signal ? { signal } : {}),
              });
            // Under the offline queue a check that gets no answer in time, or
            // whose mount goes away, is given up and its request aborted; the
            // message stays unconfirmed under the same ID.
            events = offlineSendQueueRef.current
              ? await withinAnswerDeadline(
                  check,
                  OFFLINE_QUEUE_CHECK_DEADLINE_MS,
                  disposeAbortRef.current?.signal,
                )
              : await check();
          } catch (cause) {
            // This read cannot settle the prior mutation in either direction.
            // Preserve its exact key and uncertain status until reconciliation
            // succeeds or that same mutation is actually replayed.
            const wasHeld = serviceWaitRef.current.has(operation.clientEventId);
            const failed = !markFailed(cause, true);
            const stillOwned =
              targetKeyRef.current === ownedTargetKey &&
              targetGeneration.current === ownedGeneration;
            if (failed && (wasHeld || (offlineSendQueueRef.current && stillOwned))) {
              // A send held for an update that can no longer wait is now a
              // delivery failure; its first failure was never reported.
              // Under the offline queue the hold may be from before a
              // restart (only in storage), so a check that fails for good is
              // always reported: a chat with no screen has no other way to
              // tell the person.
              notifyComposerObserver(
                onDeliveryErrorRef.current,
                normalizeError(cause),
                operation.input,
                "send",
              );
            }
            return;
          }
          const reconciled = reconcileOptimisticSendFromEvents(operation, events);
          if (reconciled.admitted) {
            if (durableDrafts) await loadDraft(false);
            if (reconciled.settled) {
              markOptimisticAccepted(reconciled.operation);
            } else {
              replaceOptimisticSends((current) =>
                current.map((candidate) =>
                  candidate.clientEventId === operation.clientEventId
                    ? reconciled.operation
                    : candidate,
                ),
              );
              if (!optimisticCallbackIdsRef.current.has(operation.clientEventId)) {
                optimisticCallbackIdsRef.current.add(operation.clientEventId);
                onSent?.(reconciled.operation.input.text, reconciled.operation.input);
              }
            }
            return;
          }
          if (!operation.canRetry) {
            throw new ComposerReconciliationRequiredError();
          }
          if (
            offlineSendQueueRef.current &&
            durableDrafts &&
            draftRef.current === null &&
            operation.draftPayload &&
            operation.expectedDraftRevision === undefined
          ) {
            // Not admitted, and nothing to send it from yet: it now waits
            // for the draft like a send that was never tried.
            replaceOptimisticSends((current) =>
              current.map((candidate) =>
                candidate.clientEventId === operation.clientEventId
                  ? { ...candidate, outcomeUnknown: false }
                  : candidate,
              ),
            );
            return;
          }
        }
        let expectedDraftRevision: number | undefined;
        // True when this send saved the draft first (see `resolveSendDraftRevision`).
        let savedFirst = false;
        if (durableDrafts && operation.draftPayload) {
          releaseDraftSlot = await acquireDraftSlot();
          // A retry repeats its first attempt's revision, so the server
          // replays that send instead of seeing a different request.
          expectedDraftRevision = operation.expectedDraftRevision;
          if (expectedDraftRevision === undefined) {
            const resolved = await resolveSendDraftRevision(operation.draftPayload, {
              targetKey: ownedTargetKey,
              generation: ownedGeneration,
            });
            // An update that blocks the draft save holds the send like any
            // other transient failure; nothing was submitted yet.
            if (resolved.blocked) {
              notSubmitted = true;
              throw resolved.blocked;
            }
            expectedDraftRevision = resolved.revision;
            savedFirst = resolved.saved;
          } else if (sendDraftBasis(draftRef.current, sendBasisRef.current).behind) {
            keepNewerDraftAfterSend();
          }
          if (
            expectedDraftRevision !== undefined &&
            operation.expectedDraftRevision !== expectedDraftRevision
          ) {
            const firstBasis = expectedDraftRevision;
            replaceOptimisticSends((current) =>
              current.map((candidate) =>
                candidate.clientEventId === operation.clientEventId
                  ? { ...candidate, expectedDraftRevision: firstBasis }
                  : candidate,
              ),
            );
          }
        }
        if (
          targetKeyRef.current !== ownedTargetKey ||
          targetGeneration.current !== ownedGeneration
        ) {
          return;
        }
        let wireInput = {
          ...operation.input,
          ...(expectedDraftRevision !== undefined ? { expectedDraftRevision } : {}),
        };
        // Assigned inside `submit`, so the declared types must not narrow.
        let acceptedResult = null as Pick<
          SubmitComposerDraftResponse,
          "accepted" | "turn" | "receipt" | "routing"
        > | null;
        let acceptedEvent = null as SessionEvent | null;
        // Under `busySend: "steer"` the server decides Steer or Send
        // (`steer_or_send`); its `routing` places the message below.
        let steerOrSend = operation.steerOrSend === true;
        const submit = async (): Promise<void> => {
          if (durableDrafts) {
            const sendPayload = operation.draftPayload;
            if (!sendPayload || expectedDraftRevision === undefined) {
              throw new ComposerStateError(t("hooks.useComposer.theDurableComposerDraftIs"));
            }
            const result = await submitDurableSend(
              sendPayload,
              { targetKey: ownedTargetKey, generation: ownedGeneration },
              { revision: expectedDraftRevision, saved: savedFirst },
              async (revision) => {
                if (operation.contextSnapshot)
                  await confirmContext("queue", wireInput, ownedGeneration, revision);
                return client
                  .submitComposerDraft(workspaceId, sessionId, {
                    text: sendPayload.text,
                    annotations: sendPayload.annotations,
                    resources: sendPayload.resources,
                    // Absent while the draft follows the chat's settings.
                    ...(sendPayload.model !== undefined ? { model: sendPayload.model } : {}),
                    ...(sendPayload.reasoningEffort !== undefined
                      ? { reasoningEffort: sendPayload.reasoningEffort }
                      : {}),
                    ...(sendPayload.latencyMode !== undefined
                      ? { latencyMode: sendPayload.latencyMode }
                      : {}),
                    expectedDraftRevision: revision,
                    clientEventId: operation.clientEventId,
                    delivery: steerOrSend ? "steer_or_send" : "send",
                    ...(wireInput.controlEtag ? { controlEtag: wireInput.controlEtag } : {}),
                    ...(wireInput.modelContext ? { modelContext: wireInput.modelContext } : {}),
                    ...(wireInput.dictationRecordingIds
                      ? { dictationRecordingIds: wireInput.dictationRecordingIds }
                      : {}),
                    ...(wireInput.mcpCredentialUpdates
                      ? { mcpCredentialUpdates: wireInput.mcpCredentialUpdates }
                      : {}),
                    ...(wireInput.connectionAccounts
                      ? { connectionAccounts: wireInput.connectionAccounts }
                      : {}),
                    ...(wireInput.personalResourceAttachment
                      ? { personalResourceAttachment: wireInput.personalResourceAttachment }
                      : {}),
                  })
                  .catch((cause: unknown) => {
                    mutationFailureObserved = true;
                    throw cause;
                  });
              },
              (revision) => {
                // The send now goes ahead from the draft it saved; a retry
                // repeats this revision.
                expectedDraftRevision = revision;
                savedFirst = true;
                wireInput = { ...wireInput, expectedDraftRevision: revision };
                replaceOptimisticSends((current) =>
                  current.map((candidate) =>
                    candidate.clientEventId === operation.clientEventId
                      ? { ...candidate, expectedDraftRevision: revision }
                      : candidate,
                  ),
                );
              },
            );
            acceptedResult = result;
            followAcceptedDraft(result.draft);
            releaseDraftSlot?.();
          } else if (steerOrSend) {
            if (operation.contextSnapshot)
              await confirmContext("queue", wireInput, ownedGeneration);
            acceptedResult = await client
              .steerMessage(workspaceId, sessionId, wireInput, { delivery: "steer_or_send" })
              .catch((cause: unknown) => {
                mutationFailureObserved = true;
                throw cause;
              });
          } else {
            if (operation.contextSnapshot)
              await confirmContext("queue", wireInput, ownedGeneration);
            acceptedEvent = await client
              .sendMessage(workspaceId, sessionId, wireInput)
              .catch((cause: unknown) => {
                mutationFailureObserved = true;
                throw cause;
              });
          }
        };
        const submitOrFallBack = async (): Promise<void> => {
          try {
            await submit();
          } catch (cause) {
            // Refused before anything was accepted by a server older than
            // `steer_or_send`: send as this view chose, as before it.
            if (!steerOrSend || !rejectsSteerOrSend(cause)) throw cause;
            steerOrSendUnsupportedRef.current = true;
            steerOrSend = false;
            replaceOptimisticSends((current) =>
              current.map((candidate) =>
                candidate.clientEventId === operation.clientEventId
                  ? { ...candidate, steerOrSend: false }
                  : candidate,
              ),
            );
            await submit();
          }
        };
        try {
          await submitOrFallBack();
        } catch (cause) {
          // Refused over accounts that stopped working since the chat
          // loaded: the host leaves them out and the message goes again once,
          // on its own, with no failed bubble. A second refusal stands.
          const revise = reviseRefusedAccountsRef.current;
          if (!revise || isOutcomeUnknownError(cause)) throw cause;
          let accounts: SendMessageInput["connectionAccounts"] | null = null;
          try {
            accounts = await revise(normalizeError(cause), wireInput);
          } catch {
            accounts = null;
          }
          if (
            !accounts ||
            targetKeyRef.current !== ownedTargetKey ||
            targetGeneration.current !== ownedGeneration
          ) {
            throw cause;
          }
          wireInput = { ...wireInput, connectionAccounts: accounts };
          replaceOptimisticSends((current) =>
            current.map((candidate) =>
              candidate.clientEventId === operation.clientEventId
                ? { ...candidate, input: { ...candidate.input, connectionAccounts: accounts } }
                : candidate,
            ),
          );
          await submitOrFallBack();
        }
        if (
          targetKeyRef.current !== ownedTargetKey ||
          targetGeneration.current !== ownedGeneration
        ) {
          return;
        }
        const acceptedRouting =
          acceptedResult?.routing ?? promptRoutingFromAcceptedEvent(acceptedEvent);
        const acceptedDestination =
          acceptedRouting === "queued_for_execution"
            ? "queue"
            : acceptedRouting === "accepted_for_execution" ||
                acceptedRouting === "accepted_for_steering"
              ? "chat"
              : operation.destination;
        if (options.events === undefined && acceptedDestination === "chat") {
          markOptimisticAccepted({ ...operation, input: wireInput });
        } else {
          replaceOptimisticSends((current) =>
            current.map((candidate) =>
              candidate.clientEventId === operation.clientEventId
                ? {
                    ...candidate,
                    input: wireInput,
                    destination: acceptedDestination,
                    turnId: acceptedResult?.turn.id ?? candidate.turnId,
                    triggerEventId:
                      acceptedResult?.accepted.id ?? acceptedEvent?.id ?? candidate.triggerEventId,
                    appliedQueueVersion:
                      acceptedResult?.receipt?.appliedQueueVersion ?? candidate.appliedQueueVersion,
                    state: "queued",
                    error: undefined,
                  }
                : candidate,
            ),
          );
        }
        if (!optimisticCallbackIdsRef.current.has(operation.clientEventId)) {
          optimisticCallbackIdsRef.current.add(operation.clientEventId);
          onSent?.(wireInput.text, wireInput);
        }
      } catch (cause) {
        const current = optimisticSendsRef.current.find(
          (candidate) => candidate.clientEventId === operation.clientEventId,
        );
        // A live durable event can prove admission before the original HTTP
        // response times out. Never regress that confirmed state to failure.
        if (!current || (current.state === "queued" && current.outcomeUnknown === false)) {
          return;
        }
        const problem = normalizeError(cause);
        // Only an actual mutation replay can replace prior uncertainty with a
        // definitive response. Local preparation failures remain retry-only.
        const outcomeUnknown =
          operation.outcomeUnknown && !mutationFailureObserved
            ? true
            : !notSubmitted && isOutcomeUnknownError(cause);
        // A send held for an update is not a delivery failure (yet).
        const heldForService = markFailed(cause, outcomeUnknown);
        if (!heldForService) {
          notifyComposerObserver(onDeliveryErrorRef.current, problem, operation.input, "send");
        }
        // Under the offline queue this device owns a held send: copying it
        // into the shared draft would let another device send it as well.
        if (releaseDraftSlot && !(heldForService && offlineSendQueueRef.current)) {
          // Refused, held for an update, or no answer: either way the
          // message is not delivered yet, and its bubble is the only copy.
          await keepUndeliveredSendInDraft(operation.draftPayload, current.expectedDraftRevision, {
            targetKey: ownedTargetKey,
            generation: ownedGeneration,
          });
        }
      } finally {
        releaseDraftSlot?.();
        optimisticProcessorBusyRef.current = false;
        if (
          targetKeyRef.current === ownedTargetKey &&
          targetGeneration.current === ownedGeneration
        ) {
          if (!holding) serviceWaitRef.current.delete(operation.clientEventId);
          for (const id of serviceWaitRef.current.keys()) {
            if (
              !optimisticSendsRef.current.some(
                (candidate) => candidate.clientEventId === id && candidate.state === "sending",
              )
            ) {
              serviceWaitRef.current.delete(id);
            }
          }
          setServiceWaiting(serviceWaitingState(serviceWaitRef.current));
        }
        if (targetKeyRef.current === ownedTargetKey) {
          setOptimisticSends([...optimisticSendsRef.current]);
        }
      }
    })();
  }, [
    acquireDraftSlot,
    followAcceptedDraft,
    keepNewerDraftAfterSend,
    keepUndeliveredSendInDraft,
    client,
    durableDrafts,
    formatError,
    markOptimisticAccepted,
    confirmContext,
    loadDraft,
    onSent,
    options.events,
    ownsStorage,
    replaceOptimisticSends,
    resolveSendDraftRevision,
    sessionId,
    submitDurableSend,
    targetKey,
    workspaceId,
    t,
    optimisticProcessorBusyRef,
    disposedRef,
    optimisticSendsRef,
    offlineSendQueueRef,
    draftRef,
    draftReadRefusedRef,
    canBuyCreditsRef,
    showPurchasePromptsRef,
    onDeliveryErrorRef,
    serviceWaitRef,
    serviceRetryTimerRef,
    processOptimisticSendsRef,
    targetGeneration,
    connectionBackAtRef,
    setServiceWaiting,
    targetKeyRef,
    disposeAbortRef,
    optimisticCallbackIdsRef,
    sendBasisRef,
    steerOrSendUnsupportedRef,
    reviseRefusedAccountsRef,
    setOptimisticSends,
  ]);

  processOptimisticSendsRef.current = processOptimisticSends;
  useEffect(() => {
    processOptimisticSends();
  }, [optimisticSends, processOptimisticSends]);
  // A send waiting for the chat's draft goes once the draft has loaded.
  useEffect(() => {
    if (draft) processOptimisticSendsRef.current();
  }, [draft, processOptimisticSendsRef]);
  // ...or fails once reading that draft is refused for good.
  useEffect(() => {
    if (draftReadError) processOptimisticSendsRef.current();
  }, [draftReadError, processOptimisticSendsRef]);
  // Under the offline queue, a send waiting for a connection tries again at
  // once when the device says it is online or the app comes back to the
  // front, instead of waiting out its backoff.
  useEffect(() => {
    if (!offlineSendQueue) return;
    const nudge = (event: Event) => {
      if (event.type === "online") connectionBackAtRef.current = Date.now();
      if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
      // A send restored before the chat's draft loaded waits for that draft,
      // so a read that failed offline is tried again now.
      if (durableDrafts && sessionId && draftRef.current === null) {
        const retry = draftReadRetryRef.current;
        if (retry.timer !== null) {
          clearTimeout(retry.timer);
          retry.timer = null;
        }
        void loadDraft(false);
      }
      let waiting = false;
      for (const [id, held] of serviceWaitRef.current) {
        if (!held.offline) continue;
        serviceWaitRef.current.set(id, { ...held, retryAt: 0 });
        waiting = true;
      }
      if (!waiting) return;
      if (serviceRetryTimerRef.current !== null) clearTimeout(serviceRetryTimerRef.current);
      serviceRetryTimerRef.current = null;
      processOptimisticSendsRef.current();
    };
    window.addEventListener("online", nudge);
    window.addEventListener("pageshow", nudge);
    document.addEventListener("visibilitychange", nudge);
    return () => {
      window.removeEventListener("online", nudge);
      window.removeEventListener("pageshow", nudge);
      document.removeEventListener("visibilitychange", nudge);
    };
  }, [
    durableDrafts,
    loadDraft,
    offlineSendQueue,
    sessionId,
    connectionBackAtRef,
    draftRef,
    draftReadRetryRef,
    serviceWaitRef,
    serviceRetryTimerRef,
    processOptimisticSendsRef,
  ]);
  // A held send can also leave "sending" without its retry (the event stream
  // confirms it, or the person removes it): drop the hold so the updating
  // line clears with it.
  useEffect(() => {
    for (const id of serviceWaitRef.current.keys()) {
      if (
        !optimisticSends.some(
          (candidate) => candidate.clientEventId === id && candidate.state === "sending",
        )
      ) {
        serviceWaitRef.current.delete(id);
      }
    }
    setServiceWaiting(serviceWaitingState(serviceWaitRef.current));
  }, [optimisticSends, serviceWaitRef, setServiceWaiting]);

  // Private durable autosave. A newer local edit is never replaced by an older
  // response; saves serialize and each reads the latest acknowledged revision.
  useEffect(() => {
    // Only an edit this run schedules below is left to save on leaving, and
    // only a pick it schedules skips the typing pause.
    const savePromptly = savePickPromptlyRef.current;
    savePickPromptlyRef.current = false;
    unsavedDraftRef.current = null;
    const pending = pendingOperationRef.current;
    if (pending) {
      const shadow = {
        text: valueRef.current,
        resources: mergeResources(
          restoredResourcesRef.current,
          resolveSendExtras(sendExtrasRef.current).resources ?? [],
        ),
        annotations: annotationsRef.current,
        ...(pickedPolicy(policyPickedRef, policyRef)
          ? { policy: pickedPolicy(policyPickedRef, policyRef) }
          : {}),
      };
      if (
        pending.newerShadow.text !== shadow.text ||
        JSON.stringify(pending.newerShadow.resources) !== JSON.stringify(shadow.resources) ||
        JSON.stringify(pending.newerShadow.annotations) !== JSON.stringify(shadow.annotations) ||
        JSON.stringify(pending.newerShadow.policy) !== JSON.stringify(shadow.policy)
      ) {
        pendingOperationRef.current = updatePendingComposerShadow(
          pendingOperationKey,
          pending,
          shadow,
        );
      }
      return;
    }
    const optimistic = optimisticSendsRef.current.at(-1);
    if (optimistic) {
      const shadow = {
        text: valueRef.current,
        resources: mergeResources(
          restoredResourcesRef.current,
          resolveSendExtras(sendExtrasRef.current).resources ?? [],
        ),
        annotations: annotationsRef.current,
        ...(pickedPolicy(policyPickedRef, policyRef)
          ? { policy: pickedPolicy(policyPickedRef, policyRef) }
          : {}),
      };
      if (
        optimistic.newerShadow.text !== shadow.text ||
        JSON.stringify(optimistic.newerShadow.resources) !== JSON.stringify(shadow.resources) ||
        JSON.stringify(optimistic.newerShadow.annotations) !== JSON.stringify(shadow.annotations) ||
        JSON.stringify(optimistic.newerShadow.policy) !== JSON.stringify(shadow.policy)
      ) {
        setOptimisticDraftShadow(shadow);
      }
    }
    if (optimisticSendsRef.current.some((operation) => operation.state === "sending")) {
      return;
    }
    if (
      !durableDrafts ||
      !sessionId ||
      draftLoading ||
      sending ||
      !draftRef.current ||
      draftConflict
    )
      return;
    const payload = currentDraftPayload();
    if (!payload || draftSignature(payload) === lastSavedSignature.current) return;
    unsavedDraftRef.current = { client, workspaceId, sessionId, payload };
    savePickPromptlyRef.current = savePromptly;
    const timer = window.setTimeout(
      () => {
        savePickPromptlyRef.current = false;
        void persistPayload(payload);
      },
      savePromptly ? 0 : 500,
    );
    return () => window.clearTimeout(timer);
  }, [
    autosaveRetry,
    client,
    currentDraftPayload,
    durableDrafts,
    draftConflict,
    draftLoading,
    liveExtrasVersion,
    // A send settling lets an edit made while it ran be saved.
    optimisticSends,
    pendingOperationKey,
    persistPayload,
    // The pick is part of the draft like its text: a model, effort or speed
    // chosen without typing is saved too, so it survives opening another
    // chat or reloading before the next Send.
    policy,
    policyPicked,
    setOptimisticDraftShadow,
    sending,
    sessionId,
    workspaceId,
    savePickPromptlyRef,
    unsavedDraftRef,
    pendingOperationRef,
    valueRef,
    restoredResourcesRef,
    sendExtrasRef,
    annotationsRef,
    policyPickedRef,
    policyRef,
    optimisticSendsRef,
    draftRef,
    lastSavedSignature,
  ]);

  // An update or brief outage left a draft save error on the composer. Check
  // quietly until Opengeni answers again, then clear it and let autosave catch
  // up; nobody has to click anything. An explicit action's failure (Stop,
  // Resume, Steer) stays until the person acts, so it is never lost.
  useEffect(() => {
    if (!error || !sessionId || !isTransientServiceFailure(error) || isActionFailure(error)) {
      return;
    }
    const ownedTargetKey = targetKey;
    const ownedError = error;
    let cancelled = false;
    let inFlight = false;
    const timer = setInterval(() => {
      if (inFlight) return;
      inFlight = true;
      const probe: Promise<unknown> = durableDrafts
        ? client.getComposerDraft(workspaceId, sessionId)
        : client.listEvents(workspaceId, sessionId, { limit: 1, payloadMode: "none" });
      probe.then(
        () => {
          inFlight = false;
          if (cancelled || targetKeyRef.current !== ownedTargetKey) return;
          setError((current) => (current === ownedError ? null : current));
          setAutosaveRetry((nonce) => nonce + 1);
        },
        () => {
          inFlight = false;
        },
      );
    }, TRANSIENT_RECONNECT_INTERVAL_MS);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [
    client,
    durableDrafts,
    error,
    sessionId,
    targetKey,
    workspaceId,
    targetKeyRef,
    setError,
    setAutosaveRetry,
  ]);

  return { replaceOptimisticSends, processOptimisticSends };
}

export type OptimisticSends = ReturnType<typeof useOptimisticSends>;
