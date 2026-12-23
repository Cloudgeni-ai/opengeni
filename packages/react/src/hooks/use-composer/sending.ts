import {
  type ChatClient,
  OpenGeniApiError,
  type SendMessageInput,
  type SessionEvent,
} from "@opengeni/sdk";
import { useCallback } from "react";
import type { EmbeddedSessionClientLike } from "../../client";
import {
  ComposerReconciliationRequiredError,
  ComposerStateError,
  composerSubmissionCanRetry,
  composerSubmissionErrorMessage,
} from "../../lib/format";
import { notifyObserver as notifyComposerObserver } from "../../lib/notify-observer";
import { markActionFailure } from "../../lib/transient-retry";
import type { OpenGeniText } from "../../messages/runtime";
import type { DraftLoading } from "./draft-loading";
import { composerDraftPayload, mergeResources, pickedPolicy } from "./draft-payload";
import type { DraftSaving } from "./draft-saving";
import { optimisticSendWaiting } from "./event-settlement";
import type { ComposerFields } from "./fields";
import {
  type OptimisticSendOperation,
  type PendingComposerOperation,
  withOptionalContext,
} from "./operation-memory";
import type { OptimisticSends } from "./optimistic-sends";
import {
  FILE_ONLY_MESSAGE_TEXT,
  composeSendInput,
  extrasForSend,
  generateClientEventId,
  hasHostDraftContent,
  hostAttachment,
  resolveSendExtras,
  takeDictationsForSend,
} from "./send-input";
import type { ComposerSettings } from "./settings";
import {
  cloneAnnotations,
  forgetPendingComposerOperation,
  rejectsSteerOrSend,
  rememberOptimisticSendOperations,
  rememberPendingComposerOperation,
  restoreOptimisticSendOperations,
  restorePendingComposerOperation,
} from "./stored-operations";
import type { ComposerBusySend, ComposerSendOptions } from "./types";
import { normalizeError } from "../../lib/error-message";
import { isOutcomeUnknownError } from "@opengeni/contracts/values";

/** Sending, steering and queueing a message. */
export function useComposerSend({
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
}: {
  fields: ComposerFields;
  settings: ComposerSettings;
  loading: DraftLoading;
  saving: DraftSaving;
  queue: OptimisticSends;
  sessionId: string | null | undefined;
  t: OpenGeniText;
  client: EmbeddedSessionClientLike<ChatClient>;
  workspaceId: string;
  formatError: (error: unknown, defaultMessage?: string | undefined) => string;
  durableDrafts: boolean;
  localDraft: boolean;
  targetKey: string;
  pendingOperationKey: string | null;
}) {
  const {
    setValue,
    setAnnotations,
    setAnnotationReviewTargetId,
    sending,
    setSending,
    setSteering,
    setError,
    setRestoredResources,
    pendingOperationRef,
    optimisticSendsRef,
    serviceWaitRef,
    processOptimisticSendsRef,
    steeringRef,
    steeringOccurredAtRef,
    pendingClientEventId,
    valueRef,
    dictationIdsRef,
    annotationsRef,
    policyRef,
    policyPickedRef,
    draftRef,
    restoredResourcesRef,
    localEditRevision,
    targetGeneration,
    draftReadRefusedRef,
  } = fields;
  const {
    onSent,
    onSubmitted,
    onDeliveryErrorRef,
    reviseRefusedAccountsRef,
    sendExtrasRef,
    prepareContextRef,
    dispatchingContext,
    preparationOwner,
    sendDestinationRef,
    busySend,
    busySendRef,
    steerOrSendUnsupportedRef,
    singleSend,
    sendBlockedRef,
    canBuyCreditsRef,
    offlineSendQueueRef,
    disposedRef,
  } = settings;
  const {
    ownsStorage,
    confirmContext,
    showPurchasePromptsRef,
    effectiveControlRef,
    targetKeyRef,
    loadDraft,
    currentDraftPayload,
  } = loading;
  const {
    followAcceptedDraft,
    acquireDraftSlot,
    resolveSendDraftRevision,
    keepUndeliveredSendInDraft,
    forgetRemovedSendDraft,
    submitDurableSend,
  } = saving;
  const { replaceOptimisticSends, processOptimisticSends } = queue;

  const dispatch = useCallback(
    async (
      delivery: "send" | "steer",
      explicit?: string,
      steerOrSend = false,
      sendOptions?: ComposerSendOptions,
    ): Promise<boolean> => {
      const ownedTargetKey = targetKey;
      const ownedGeneration = targetGeneration.current;
      const owner = { targetKey: ownedTargetKey, generation: ownedGeneration };
      const operationKey = pendingOperationKey;
      const pending = pendingOperationRef.current ?? restorePendingComposerOperation(operationKey);
      if (pending?.contextSnapshot && dispatchingContext.current === pending.input.clientEventId)
        return false;
      if (pending && !pendingOperationRef.current) {
        pendingOperationRef.current = pending;
        pendingClientEventId.current = pending.input.clientEventId ?? null;
      }
      // From the refs: the box as it is now, whichever render this runs from.
      const draftAtSend = valueRef.current;
      const annotationsAtSend = cloneAnnotations(annotationsRef.current);
      const resourcesAtSend = [...restoredResourcesRef.current];
      const rawText = explicit ?? draftAtSend;
      const hasText = rawText.trim().length > 0;
      const hasAnnotations = annotationsAtSend.length > 0;
      const currentPolicy = policyRef.current;
      const annotationsComplete = annotationsAtSend.every(
        (annotation) => annotation.note.trim().length > 0,
      );
      // Resolve the extras once: a file-only message (empty text + ≥1 ready
      // resource) is legitimate, so we must not bail on empty text alone.
      // A retained uncertain operation keeps the input it was frozen with.
      const extras = pending
        ? {}
        : extrasForSend(resolveSendExtras(sendExtrasRef.current), sendOptions);
      const hasResources = resourcesAtSend.length > 0 || (extras.resources?.length ?? 0) > 0;
      if (
        (!pending && (!annotationsComplete || (!hasText && !hasResources && !hasAnnotations))) ||
        !sessionId ||
        (!currentPolicy && !localDraft) ||
        sending ||
        sendBlockedRef.current?.() === true ||
        targetKeyRef.current !== ownedTargetKey
      ) {
        return false;
      }

      const clearPending = (): void => {
        pendingOperationRef.current = null;
        pendingClientEventId.current = null;
        if (ownsStorage()) forgetPendingComposerOperation(operationKey);
      };
      const owned = (): boolean =>
        targetKeyRef.current === ownedTargetKey && targetGeneration.current === ownedGeneration;
      /** Record a change to this send's own operation, wherever it is kept. */
      const updatePending = (
        operation: PendingComposerOperation,
        update: (current: PendingComposerOperation) => PendingComposerOperation,
      ): PendingComposerOperation => {
        const current = pendingOperationRef.current;
        const kept =
          current !== null &&
          owned() &&
          current.input.clientEventId === operation.input.clientEventId;
        const next = update(kept ? current : operation);
        if (kept) pendingOperationRef.current = next;
        if (ownsStorage()) rememberPendingComposerOperation(operationKey, next);
        return next;
      };

      let keepSteering = pending?.delivery === "steer";
      // Held from deciding this send's draft revision through its submit.
      // Assigned inside `resolveRevision`, so the declared type must not narrow.
      let releaseDraftSlot = null as (() => void) | null;

      const settleAccepted = (operation: PendingComposerOperation): void => {
        clearPending();
        // A send that emptied the box when it was sent leaves the box alone:
        // whatever is there now came after it.
        if (!operation.emptiedAtSend) {
          const draftWasUnchanged = valueRef.current === operation.draftAtSend;
          const resourcesWereUnchanged =
            JSON.stringify(restoredResourcesRef.current) ===
            JSON.stringify(operation.resourcesAtSend);
          const annotationsWereUnchanged =
            JSON.stringify(annotationsRef.current) === JSON.stringify(operation.annotationsAtSend);
          if (resourcesWereUnchanged) {
            restoredResourcesRef.current = [];
            setRestoredResources([]);
          }
          if (annotationsWereUnchanged) {
            annotationsRef.current = [];
            setAnnotations([]);
            setAnnotationReviewTargetId(null);
          }
          if (operation.clearDraftOnAccept && draftWasUnchanged) {
            valueRef.current = "";
            setValue("");
          }
        }
        onSent?.(operation.input.text, operation.input);
      };
      /**
       * A send refused for good gives back what it took out of the box: into
       * the box when nothing new was put there meanwhile, otherwise as a
       * failed message beside the others (Retry, Restore, Remove), so nothing
       * typed is lost. Returns true when it went back into the box. Only for
       * an operation that `emptiedAtSend`.
       */
      const giveBack = (operation: PendingComposerOperation, cause: unknown): boolean => {
        const textTaken = operation.clearDraftOnAccept;
        // The box cannot recreate a host selection. Keep the original input
        // for Retry, even when the host has already cleared the selection.
        const boxUntouched =
          !operation.hostAttachmentId &&
          !operation.contextSnapshot &&
          (!textTaken || valueRef.current === "") &&
          annotationsRef.current.length === 0 &&
          restoredResourcesRef.current.length === 0 &&
          !hasHostDraftContent(resolveSendExtras(sendExtrasRef.current));
        if (owned() && boxUntouched) {
          localEditRevision.current += 1;
          if (textTaken) {
            valueRef.current = operation.draftAtSend;
            setValue(operation.draftAtSend);
          }
          // Files the host held for the send come back as the files they are.
          restoredResourcesRef.current = [...(operation.input.resources ?? [])];
          annotationsRef.current = cloneAnnotations(operation.annotationsAtSend);
          setRestoredResources(restoredResourcesRef.current);
          setAnnotations(annotationsRef.current);
          return true;
        }
        const problem = normalizeError(cause);
        const failed: OptimisticSendOperation = {
          ...hostAttachment(operation.hostAttachmentId),
          contextSnapshot: operation.contextSnapshot,
          clientEventId: operation.input.clientEventId ?? generateClientEventId(),
          delivery: operation.delivery,
          // Retried, it still goes to the running turn when there is one.
          ...(operation.steerOrSend ||
          (operation.delivery === "steer" && !steerOrSendUnsupportedRef.current)
            ? { steerOrSend: true }
            : {}),
          destination: "chat",
          text: operation.input.text,
          annotations: cloneAnnotations(operation.annotationsAtSend),
          resources: [...(operation.input.resources ?? [])],
          occurredAt: steeringOccurredAtRef.current,
          state: "failed",
          error: formatError(
            cause,
            composerSubmissionErrorMessage(
              t,
              problem,
              canBuyCreditsRef.current,
              showPurchasePromptsRef.current,
            ),
          ),
          retryable: composerSubmissionCanRetry(problem),
          outcomeUnknown: false,
          ...(problem instanceof OpenGeniApiError && problem.correlationId
            ? { correlationId: problem.correlationId }
            : {}),
          input: operation.input,
          draftPayload: operation.draftPayload ?? null,
          newerShadow: operation.newerShadow,
          canRetry: operation.canRetry,
        };
        if (owned()) {
          replaceOptimisticSends((current) => [...current, failed]);
        } else if (ownsStorage()) {
          rememberOptimisticSendOperations(operationKey, [
            ...restoreOptimisticSendOperations(
              t,
              operationKey,
              canBuyCreditsRef.current,
              showPurchasePromptsRef.current,
              offlineSendQueueRef.current,
            ),
            failed,
          ]);
        }
        return false;
      };
      /** The draft revision a send that never reached the server goes ahead from. */
      const resolveRevision = async (
        operation: PendingComposerOperation,
      ): Promise<{
        operation: PendingComposerOperation;
        saved: boolean;
        blocked: Error | null;
      }> => {
        releaseDraftSlot = await acquireDraftSlot();
        const resolved = await resolveSendDraftRevision(operation.draftPayload ?? null, owner);
        if (resolved.blocked || resolved.revision === undefined) {
          return { operation, saved: resolved.saved, blocked: resolved.blocked };
        }
        const revision = resolved.revision;
        return {
          operation: updatePending(operation, (current) => ({
            ...current,
            input: { ...current.input, expectedDraftRevision: revision },
          })),
          saved: resolved.saved,
          blocked: null,
        };
      };

      const deliver = async (operation: PendingComposerOperation, savedFirst: boolean) => {
        const wireDelivery = operation.steerOrSend ? "steer_or_send" : operation.delivery;
        if (durableDrafts) {
          const input = operation.input;
          const clientEventId = input.clientEventId;
          if (input.expectedDraftRevision === undefined || clientEventId === undefined) {
            throw new ComposerStateError(t("hooks.useComposer.theDurableComposerDraftIs"));
          }
          const result = await submitDurableSend(
            operation.draftPayload ?? null,
            owner,
            { revision: input.expectedDraftRevision, saved: savedFirst },
            async (revision) => {
              if (operation.contextSnapshot)
                await confirmContext("pending", input, ownedGeneration, revision);
              return await client.submitComposerDraft(workspaceId, sessionId, {
                text: input.text,
                annotations: input.annotations ?? [],
                resources: input.resources ?? [],
                // Absent while the draft follows the chat's settings.
                ...(input.model ? { model: input.model } : {}),
                ...(input.reasoningEffort ? { reasoningEffort: input.reasoningEffort } : {}),
                ...(input.latencyMode ? { latencyMode: input.latencyMode } : {}),
                expectedDraftRevision: revision,
                clientEventId,
                delivery: wireDelivery,
                ...(input.controlEtag ? { controlEtag: input.controlEtag } : {}),
                ...(input.modelContext ? { modelContext: input.modelContext } : {}),
                ...(input.dictationRecordingIds
                  ? { dictationRecordingIds: input.dictationRecordingIds }
                  : {}),
                ...(input.mcpCredentialUpdates
                  ? { mcpCredentialUpdates: input.mcpCredentialUpdates }
                  : {}),
                ...(input.connectionAccounts
                  ? { connectionAccounts: input.connectionAccounts }
                  : {}),
                ...(input.personalResourceAttachment
                  ? { personalResourceAttachment: input.personalResourceAttachment }
                  : {}),
              });
            },
            (revision) => {
              // A retry repeats the revision this send went ahead from.
              updatePending(operation, (current) => ({
                ...current,
                input: { ...current.input, expectedDraftRevision: revision },
              }));
            },
          );
          followAcceptedDraft(result.draft);
          return result;
        }
        if (operation.contextSnapshot)
          await confirmContext("pending", operation.input, ownedGeneration);
        if (operation.delivery === "steer") {
          return await client.steerMessage(
            workspaceId,
            sessionId,
            operation.input,
            operation.steerOrSend ? { delivery: "steer_or_send" } : {},
          );
        }
        await client.sendMessage(workspaceId, sessionId, operation.input);
        return null;
      };
      // Before anything is accepted, a server without `steer_or_send` names it
      // in its refusal; this composer then chooses from its own view instead.
      const deliverOrFallBackOnce = async (
        operation: PendingComposerOperation,
        savedFirst = false,
      ) => {
        try {
          return await deliver(operation, savedFirst);
        } catch (cause) {
          if (!operation.steerOrSend || !rejectsSteerOrSend(cause)) throw cause;
          steerOrSendUnsupportedRef.current = true;
          const chosen = updatePending(operation, (current) => ({
            ...current,
            steerOrSend: false,
          }));
          return await deliver(chosen, true);
        }
      };
      // A refusal naming accounts that stopped working since the chat loaded
      // is fixed by the host leaving them out; the message then goes again
      // once, on its own, without a failed bubble. A second refusal stands.
      const deliverOrFallBack = async (operation: PendingComposerOperation, savedFirst = false) => {
        try {
          return await deliverOrFallBackOnce(operation, savedFirst);
        } catch (cause) {
          const revise = reviseRefusedAccountsRef.current;
          if (!revise || isOutcomeUnknownError(cause)) throw cause;
          const kept = pendingOperationRef.current;
          const latest =
            kept && kept.input.clientEventId === operation.input.clientEventId ? kept : operation;
          let accounts: SendMessageInput["connectionAccounts"] | null = null;
          try {
            accounts = await revise(normalizeError(cause), latest.input);
          } catch {
            accounts = null;
          }
          if (!accounts || !owned()) throw cause;
          const revised = updatePending(latest, (current) => ({
            ...current,
            input: { ...current.input, connectionAccounts: accounts },
          }));
          return await deliverOrFallBackOnce(revised, true);
        }
      };
      // A `steer_or_send` the server resolved to a Send is an ordinary message:
      // it shows from the session's events, not as a Steer.
      const steered = (
        operation: PendingComposerOperation,
        result: Awaited<ReturnType<typeof deliver>>,
      ): result is NonNullable<typeof result> =>
        result !== null && (!operation.steerOrSend || result.routing === "accepted_for_steering");

      // A new message: it leaves the box now, in the same render that shows
      // it as sending. The operation holds its exact content from here on, so
      // a refusal can give it back and a retry repeats it byte for byte.
      let fresh: PendingComposerOperation | null = null;
      // A Send's own model context wins: nothing is prepared for it.
      const prepare =
        sendOptions?.modelContext === undefined ? prepareContextRef.current : undefined;
      if (!pending) {
        // Trimming is only an emptiness check. A non-blank prompt is
        // submitted byte-for-byte; the wire contract requires non-empty text
        // (z.string().min(1)) and the worker rejects whitespace-only text, so
        // a file-only message carries a minimal default and its attachments
        // still get delivered.
        const sendText = hasText ? rawText : hasAnnotations ? "" : FILE_ONLY_MESSAGE_TEXT(t);
        pendingClientEventId.current ??= generateClientEventId();
        const effectiveControl = effectiveControlRef.current;
        const policyPick = pickedPolicy(policyPickedRef, policyRef);
        const input = composeSendInput(sendText, pendingClientEventId.current, extras, {
          ...policyPick,
          ...(effectiveControl?.controlEtag ? { controlEtag: effectiveControl.controlEtag } : {}),
          resources: mergeResources(resourcesAtSend, extras.resources ?? []),
          annotations: cloneAnnotations(annotationsAtSend),
          ...takeDictationsForSend(dictationIdsRef, explicit === undefined),
        });
        const takesText = explicit === undefined;
        const draftBase = draftRef.current;
        fresh = {
          ...hostAttachment(extras.hostAttachmentId),
          ...(prepare ? { contextSnapshot: { selection: input.modelContext } } : {}),
          delivery,
          ...(delivery === "steer" && steerOrSend && !steerOrSendUnsupportedRef.current
            ? { steerOrSend: true }
            : {}),
          input,
          draftAtSend,
          resourcesAtSend,
          annotationsAtSend: cloneAnnotations(annotationsAtSend),
          // What stays in the box while this send runs.
          newerShadow: {
            text: takesText ? "" : draftAtSend,
            resources: [],
            annotations: [],
            ...(policyPick ? { policy: policyPick } : {}),
          },
          clearDraftOnAccept: takesText,
          emptiedAtSend: true,
          draftPayload:
            durableDrafts && draftBase && currentPolicy
              ? composerDraftPayload(
                  draftBase,
                  sendText,
                  resourcesAtSend,
                  annotationsAtSend,
                  policyPick,
                  extras.resources ?? [],
                )
              : null,
          canRetry: true,
        };
        pendingOperationRef.current = fresh;
        if (ownsStorage()) rememberPendingComposerOperation(operationKey, fresh);
        localEditRevision.current += 1;
        if (takesText) {
          valueRef.current = "";
          setValue("");
        }
        annotationsRef.current = [];
        restoredResourcesRef.current = [];
        setAnnotations([]);
        setAnnotationReviewTargetId(null);
        setRestoredResources([]);
      }
      const shown = pending ?? fresh;
      if (shown?.contextSnapshot) dispatchingContext.current = shown.input.clientEventId;
      if (delivery === "steer") {
        if (steeringRef.current?.clientEventId !== pending?.input.clientEventId) {
          steeringOccurredAtRef.current = new Date().toISOString();
        }
        setSteering({
          phase: "submitting",
          text: shown?.input.text ?? rawText,
          clientEventId: shown?.input.clientEventId ?? pendingClientEventId.current,
          triggerEventId: null,
          turnId: null,
        });
      }
      setSending(true);
      setError(null);
      // As for a queued Send: the host lets go of what this message carries
      // (its ready files) as the box empties.
      const prepared =
        fresh && prepare && ownsStorage()
          ? withOptionalContext(prepare, fresh.input, preparationOwner.current?.signal)
          : null;
      if (fresh) onSubmitted?.(fresh.input.text, fresh.input);
      try {
        if (pending) {
          let acceptedEvent: SessionEvent | null = null;
          try {
            const events = await client.listEvents(workspaceId, sessionId, {
              includeTypes: ["user.message"],
              limit: 100,
              payloadMode: "none",
            });
            acceptedEvent =
              events.find(
                (event) =>
                  event.type === "user.message" &&
                  event.clientEventId === pending.input.clientEventId,
              ) ?? null;
          } catch (cause) {
            if (
              targetKeyRef.current === ownedTargetKey &&
              targetGeneration.current === ownedGeneration
            ) {
              const problem = markActionFailure(normalizeError(cause));
              setError(problem);
              if (pending.delivery === "steer") {
                keepSteering = true;
                setSteering({
                  phase: "failed",
                  text: pending.input.text,
                  clientEventId: pending.input.clientEventId ?? null,
                  triggerEventId: null,
                  turnId: null,
                  error: t("hooks.useComposer.notConfirmedRetry"),
                  outcomeUnknown: true,
                });
              }
            }
            return false;
          }
          if (
            targetKeyRef.current !== ownedTargetKey ||
            targetGeneration.current !== ownedGeneration
          ) {
            return false;
          }
          if (acceptedEvent) {
            if (durableDrafts) await loadDraft(false);
            if (pending.delivery === "steer") {
              keepSteering = true;
              setSteering({
                phase: "accepted",
                text: pending.input.text,
                clientEventId: pending.input.clientEventId ?? null,
                triggerEventId: acceptedEvent.id,
                turnId: null,
              });
            }
            settleAccepted(pending);
            return true;
          }
          if (!pending.canRetry) {
            setError(new ComposerReconciliationRequiredError());
            return false;
          }
          let retried = pending;
          try {
            let savedFirst = false;
            if (durableDrafts && pending.input.expectedDraftRevision === undefined) {
              // It never reached the server (the page went away before it
              // was submitted), so it goes ahead from the draft as it is now.
              const resolved = await resolveRevision(pending);
              if (resolved.blocked) throw resolved.blocked;
              retried = resolved.operation;
              savedFirst = resolved.saved;
            } else if (durableDrafts) {
              releaseDraftSlot = await acquireDraftSlot();
            }
            const result = await deliverOrFallBack(retried, savedFirst);
            if (pending.delivery === "steer" && steered(pending, result)) {
              keepSteering = true;
              setSteering({
                phase: "accepted",
                text: pending.input.text,
                clientEventId: pending.input.clientEventId ?? null,
                triggerEventId: result.accepted.id,
                turnId: result.turn.id,
                stoppingPreviousAttempt:
                  result.replay !== true && (result.interruptionCount ?? 0) > 0,
              });
            } else {
              keepSteering = false;
            }
          } catch (cause) {
            if (retried.contextSnapshot && (!owned() || disposedRef.current || !ownsStorage()))
              return false;
            const problem = normalizeError(cause);
            const outcomeUnknown =
              isOutcomeUnknownError(cause) ||
              (Boolean(retried.contextSnapshot) && cause instanceof ComposerStateError);
            notifyComposerObserver(
              onDeliveryErrorRef.current,
              problem,
              pending.input,
              pending.delivery,
            );
            if (!outcomeUnknown) {
              clearPending();
              keepSteering = false;
              if (retried.emptiedAtSend && !giveBack(retried, cause)) {
                // It is shown as a failed message instead; no second notice.
                return false;
              }
            } else {
              if (releaseDraftSlot && retried.emptiedAtSend) {
                await keepUndeliveredSendInDraft(
                  retried.draftPayload,
                  retried.input.expectedDraftRevision,
                  owner,
                );
              }
              if (pending.delivery === "steer") {
                keepSteering = true;
                setSteering({
                  phase: "failed",
                  text: pending.input.text,
                  clientEventId: pending.input.clientEventId ?? null,
                  triggerEventId: null,
                  turnId: null,
                  error: t("hooks.useComposer.notConfirmedRetry"),
                  outcomeUnknown: true,
                });
              }
            }
            if (
              targetKeyRef.current === ownedTargetKey &&
              targetGeneration.current === ownedGeneration
            ) {
              setError(markActionFailure(problem));
            }
            return false;
          }
          if (
            targetKeyRef.current !== ownedTargetKey ||
            targetGeneration.current !== ownedGeneration
          ) {
            return false;
          }
          settleAccepted(pending);
          return true;
        }

        if (!fresh) return false;
        let operation: PendingComposerOperation = fresh;
        if (prepared) {
          const input = await prepared;
          if (
            !owned() ||
            disposedRef.current ||
            !ownsStorage() ||
            pendingOperationRef.current?.input.clientEventId !== input.clientEventId
          )
            return false;
          operation = updatePending(operation, (current) => ({ ...current, input }));
        }
        let savedFirst = false;
        if (durableDrafts) {
          // The slot first: a save of this page's that is still under way
          // lands before the send names its revision. No save is made here
          // in the usual case (see `resolveSendDraftRevision`).
          const resolved = await resolveRevision(operation);
          if (resolved.blocked) {
            // An outage stopped the save this send needed: nothing was sent.
            // The save already reported it.
            clearPending();
            giveBack(operation, resolved.blocked);
            return false;
          }
          operation = resolved.operation;
          savedFirst = resolved.saved;
        }
        if (!owned()) return false;
        try {
          const result = await deliverOrFallBack(operation, savedFirst);
          if (delivery === "steer" && steered(operation, result)) {
            keepSteering = true;
            setSteering({
              phase: "accepted",
              text: operation.input.text,
              clientEventId: operation.input.clientEventId ?? null,
              triggerEventId: result.accepted.id,
              turnId: result.turn.id,
              stoppingPreviousAttempt:
                result.replay !== true && (result.interruptionCount ?? 0) > 0,
            });
          }
        } catch (cause) {
          if (operation.contextSnapshot && (!owned() || disposedRef.current || !ownsStorage()))
            return false;
          notifyComposerObserver(
            onDeliveryErrorRef.current,
            normalizeError(cause),
            operation.input,
            operation.delivery,
          );
          if (!isOutcomeUnknownError(cause)) {
            clearPending();
            if (!giveBack(operation, cause)) {
              // It is shown as a failed message instead; no second notice.
              return false;
            }
          } else {
            if (releaseDraftSlot && operation.emptiedAtSend) {
              await keepUndeliveredSendInDraft(
                operation.draftPayload,
                operation.input.expectedDraftRevision,
                owner,
              );
            }
            if (delivery === "steer") {
              keepSteering = true;
              setSteering({
                phase: "failed",
                text: operation.input.text,
                clientEventId: operation.input.clientEventId ?? null,
                triggerEventId: null,
                turnId: null,
                error: t("hooks.useComposer.notConfirmedRetry"),
                outcomeUnknown: true,
              });
            }
          }
          if (
            targetKeyRef.current === ownedTargetKey &&
            targetGeneration.current === ownedGeneration
          ) {
            setError(markActionFailure(normalizeError(cause)));
          }
          return false;
        }
        if (
          targetKeyRef.current !== ownedTargetKey ||
          targetGeneration.current !== ownedGeneration
        ) {
          return false;
        }
        settleAccepted(operation);
        return true;
      } finally {
        if (shown?.contextSnapshot && dispatchingContext.current === shown.input.clientEventId) {
          dispatchingContext.current = undefined;
        }
        releaseDraftSlot?.();
        if (
          targetKeyRef.current === ownedTargetKey &&
          targetGeneration.current === ownedGeneration
        ) {
          setSending(false);
          if (delivery === "steer" && !keepSteering) setSteering(null);
        }
      }
    },
    [
      acquireDraftSlot,
      client,
      confirmContext,
      durableDrafts,
      formatError,
      onSent,
      onSubmitted,
      followAcceptedDraft,
      keepUndeliveredSendInDraft,
      localDraft,
      ownsStorage,
      pendingOperationKey,
      replaceOptimisticSends,
      resolveSendDraftRevision,
      sending,
      sessionId,
      submitDurableSend,
      targetKey,
      workspaceId,
      loadDraft,
      t,
      targetGeneration,
      pendingOperationRef,
      dispatchingContext,
      pendingClientEventId,
      valueRef,
      annotationsRef,
      restoredResourcesRef,
      policyRef,
      sendExtrasRef,
      sendBlockedRef,
      targetKeyRef,
      setRestoredResources,
      setAnnotations,
      setAnnotationReviewTargetId,
      setValue,
      localEditRevision,
      steerOrSendUnsupportedRef,
      steeringOccurredAtRef,
      canBuyCreditsRef,
      showPurchasePromptsRef,
      offlineSendQueueRef,
      reviseRefusedAccountsRef,
      prepareContextRef,
      effectiveControlRef,
      policyPickedRef,
      dictationIdsRef,
      draftRef,
      steeringRef,
      setSteering,
      setSending,
      setError,
      preparationOwner,
      disposedRef,
      onDeliveryErrorRef,
    ],
  );

  const sendToQueue = useCallback(
    async (
      explicit?: string,
      steerOrSend = false,
      sendOptions?: ComposerSendOptions,
    ): Promise<boolean> => {
      if (pendingOperationRef.current?.delivery === "send") {
        return await dispatch("send", explicit);
      }
      const rawText = explicit ?? valueRef.current;
      const annotationsAtSend = cloneAnnotations(annotationsRef.current);
      const currentPolicy = policyRef.current;
      const hasText = rawText.trim().length > 0;
      const hasAnnotations = annotationsAtSend.length > 0;
      const annotationsComplete = annotationsAtSend.every(
        (annotation) => annotation.note.trim().length > 0,
      );
      const extras = extrasForSend(resolveSendExtras(sendExtrasRef.current), sendOptions);
      const resources = mergeResources(restoredResourcesRef.current, extras.resources ?? []);
      if (
        !sessionId ||
        (!currentPolicy && !localDraft) ||
        sending ||
        !annotationsComplete ||
        (!hasText && !hasAnnotations && resources.length === 0) ||
        sendBlockedRef.current?.() === true ||
        targetKeyRef.current !== targetKey
      ) {
        return false;
      }
      const sendText = hasText ? rawText : hasAnnotations ? "" : FILE_ONLY_MESSAGE_TEXT(t);
      const clientEventId = generateClientEventId();
      const effectiveControl = effectiveControlRef.current;
      const input = composeSendInput(sendText, clientEventId, extras, {
        ...pickedPolicy(policyPickedRef, policyRef),
        ...(effectiveControl?.controlEtag ? { controlEtag: effectiveControl.controlEtag } : {}),
        resources,
        annotations: annotationsAtSend,
        ...takeDictationsForSend(dictationIdsRef, explicit === undefined),
      });
      const currentPayload = currentDraftPayload();
      const hasEarlierUnsettledSend = optimisticSendsRef.current.some(
        (candidate) => candidate.state !== "failed" || candidate.outcomeUnknown === true,
      );
      // A Send's own model context wins: nothing is prepared for it.
      const prepare =
        sendOptions?.modelContext === undefined ? prepareContextRef.current : undefined;
      const operation: OptimisticSendOperation = {
        ...hostAttachment(extras.hostAttachmentId),
        ...(prepare
          ? { contextSnapshot: { selection: input.modelContext }, preparing: true as const }
          : {}),
        clientEventId,
        delivery: "send",
        ...(steerOrSend && !steerOrSendUnsupportedRef.current ? { steerOrSend: true } : {}),
        destination:
          effectiveControl?.state === "paused" || hasEarlierUnsettledSend
            ? "queue"
            : (sendDestinationRef.current?.() ?? "chat"),
        text: sendText,
        annotations: annotationsAtSend,
        resources,
        occurredAt: new Date().toISOString(),
        state: "sending",
        input,
        draftPayload: currentPayload ? { ...currentPayload, text: sendText } : null,
        ...(offlineSendQueueRef.current ? { untried: true as const } : {}),
        newerShadow: {
          text: explicit === undefined ? "" : valueRef.current,
          resources: explicit === undefined ? [] : [...restoredResourcesRef.current],
          annotations: explicit === undefined ? [] : cloneAnnotations(annotationsRef.current),
          policy: pickedPolicy(policyPickedRef, policyRef),
        },
        canRetry: true,
      };
      // The local submission acknowledgement owns the composer before any
      // host callback or queued processor can observe it. Hosts commonly use
      // onSubmitted to remove attachment/repository state, and those updates
      // may synchronously re-render the controlled composer. Clear the refs
      // first so that handoff cannot re-project the submitted text as the next
      // draft. The immutable operation above still owns the exact retry input.
      if (explicit === undefined) {
        valueRef.current = "";
        annotationsRef.current = [];
        restoredResourcesRef.current = [];
        localEditRevision.current += 1;
        setValue("");
        setAnnotations([]);
        setAnnotationReviewTargetId(null);
        setRestoredResources([]);
      }
      replaceOptimisticSends((current) => {
        // The edited version of a failed message goes out in that message's
        // place, ahead of the ones that waited behind it.
        const editingIndex =
          explicit === undefined ? current.findIndex((candidate) => candidate.editing) : -1;
        if (editingIndex < 0) return [...current, operation];
        return [...current.slice(0, editingIndex), operation, ...current.slice(editingIndex + 1)];
      });
      if (prepare && ownsStorage()) {
        const owner = preparationOwner.current?.signal;
        void withOptionalContext(prepare, input, owner).then((prepared) => {
          if (owner?.aborted || !ownsStorage() || disposedRef.current) return;
          replaceOptimisticSends((current) =>
            current.map((candidate) =>
              candidate.clientEventId === clientEventId && candidate.preparing
                ? { ...candidate, input: prepared, preparing: undefined }
                : candidate,
            ),
          );
          processOptimisticSendsRef.current();
        });
      } else {
        queueMicrotask(processOptimisticSends);
      }
      setError(null);
      onSubmitted?.(sendText, input);
      return true;
    },
    [
      currentDraftPayload,
      dispatch,
      localDraft,
      onSubmitted,
      ownsStorage,
      processOptimisticSends,
      replaceOptimisticSends,
      sending,
      sessionId,
      targetKey,
      t,
      pendingOperationRef,
      valueRef,
      annotationsRef,
      policyRef,
      sendExtrasRef,
      restoredResourcesRef,
      sendBlockedRef,
      targetKeyRef,
      effectiveControlRef,
      policyPickedRef,
      dictationIdsRef,
      optimisticSendsRef,
      prepareContextRef,
      steerOrSendUnsupportedRef,
      sendDestinationRef,
      offlineSendQueueRef,
      localEditRevision,
      setValue,
      setAnnotations,
      setAnnotationReviewTargetId,
      setRestoredResources,
      preparationOwner,
      disposedRef,
      processOptimisticSendsRef,
      setError,
    ],
  );
  const steer = useCallback(
    async (text?: string, sendOptions?: ComposerSendOptions) =>
      await dispatch("steer", text, false, sendOptions),
    [dispatch],
  );
  // Send takes its busy path while a turn runs or prompts wait, except in a
  // paused workstream, where it keeps ordinary queueing so a Send never
  // resumes it implicitly.
  const takesBusyPath = useCallback(
    (): boolean =>
      effectiveControlRef.current?.state !== "paused" && sendDestinationRef.current?.() === "queue",
    [effectiveControlRef, sendDestinationRef],
  );
  const send = useCallback(
    async (explicit?: string, sendOptions?: ComposerSendOptions): Promise<boolean> => {
      // A retained uncertain Send keeps its own delivery; only fresh input
      // follows the busy-send preference. Under `steer` the server makes the
      // real choice (`steer_or_send`), atomically with the turn state: this
      // view only picks how the message shows until it answers, so a stale
      // view can never queue a message meant for the running turn.
      if (
        busySendRef.current === "steer" &&
        pendingOperationRef.current?.delivery !== "send" &&
        // A host attachment taken back to edit already has a place in
        // the offline queue. Replace it there, still using steer_or_send.
        !(
          explicit === undefined &&
          optimisticSendsRef.current.some(
            (entry) => entry.editing && (entry.hostAttachmentId || entry.contextSnapshot),
          )
        ) &&
        takesBusyPath()
      ) {
        return await dispatch("steer", explicit, true, sendOptions);
      }
      return await sendToQueue(explicit, busySendRef.current === "steer", sendOptions);
    },
    [dispatch, sendToQueue, takesBusyPath, busySendRef, pendingOperationRef, optimisticSendsRef],
  );
  const queueSend = useCallback(
    async (explicit?: string, sendOptions?: ComposerSendOptions): Promise<boolean> =>
      await sendToQueue(explicit, false, sendOptions),
    [sendToQueue],
  );
  const sendAlternate = useCallback(
    async (explicit?: string, sendOptions?: ComposerSendOptions): Promise<boolean> =>
      busySendRef.current === "steer"
        ? await sendToQueue(explicit, false, sendOptions)
        : await steer(explicit, sendOptions),
    [sendToQueue, steer, busySendRef],
  );
  const alternateSend: ComposerBusySend | null =
    !singleSend && takesBusyPath() ? (busySend === "steer" ? "queue" : "steer") : null;

  const retryOptimisticMessage = useCallback(
    (clientEventId: string): void => {
      if (sendBlockedRef.current?.() === true) return;
      const currentSteering = steeringRef.current;
      if (currentSteering?.phase === "failed" && currentSteering.clientEventId === clientEventId) {
        void dispatch("steer");
        return;
      }
      replaceOptimisticSends((current) =>
        current.map((operation) => {
          if (operation.clientEventId !== clientEventId || operation.state !== "failed") {
            return operation;
          }
          if (operation.outcomeUnknown) {
            return { ...operation, state: "sending", error: undefined };
          }
          if (operation.retryable === false) return operation;
          const nextClientEventId = generateClientEventId();
          const currentPersonalResourceAttachment = resolveSendExtras(
            sendExtrasRef.current,
          ).personalResourceAttachment;
          const retryInput = composeSendInput(
            operation.text,
            nextClientEventId,
            {
              ...operation.input,
              ...(currentPersonalResourceAttachment
                ? { personalResourceAttachment: currentPersonalResourceAttachment }
                : {}),
            },
            {
              ...(effectiveControlRef.current?.controlEtag
                ? { controlEtag: effectiveControlRef.current.controlEtag }
                : {}),
              resources: operation.resources,
              annotations: operation.annotations,
            },
          );
          return {
            ...operation,
            clientEventId: nextClientEventId,
            input: retryInput,
            draftPayload: operation.draftPayload,
            // A new key goes ahead from the draft as it is now.
            expectedDraftRevision: undefined,
            occurredAt: new Date().toISOString(),
            state: "sending",
            error: undefined,
            retryable: undefined,
            outcomeUnknown: false,
            ...(offlineSendQueueRef.current ? { untried: true as const } : {}),
            canRetry: true,
          };
        }),
      );
      // A message that failed because the chat's draft could not be read
      // reads it again; it waits for that read instead of failing at once.
      if (
        offlineSendQueueRef.current &&
        draftReadRefusedRef.current &&
        draftRef.current === null &&
        durableDrafts
      ) {
        draftReadRefusedRef.current = null;
        void loadDraft(false);
      }
      queueMicrotask(processOptimisticSends);
    },
    [
      dispatch,
      durableDrafts,
      loadDraft,
      processOptimisticSends,
      replaceOptimisticSends,
      sendBlockedRef,
      steeringRef,
      sendExtrasRef,
      effectiveControlRef,
      offlineSendQueueRef,
      draftReadRefusedRef,
      draftRef,
    ],
  );

  const removeOptimisticMessage = useCallback(
    (clientEventId: string): void => {
      if (steeringRef.current?.clientEventId === clientEventId) {
        pendingOperationRef.current = null;
        pendingClientEventId.current = null;
        forgetPendingComposerOperation(pendingOperationKey);
        setSteering(null);
        setError(null);
        return;
      }
      const removed = optimisticSendsRef.current.find(
        (operation) => operation.clientEventId === clientEventId,
      );
      // Under the offline queue a message still sending can be removed only
      // while it waits behind another one: it has never been tried, so it
      // cannot have reached the server. The one waiting for the connection
      // has been tried, and a try without an answer may have arrived; so may
      // one an earlier app version tried out of order (its outcome unknown).
      if (
        removed?.state === "sending" &&
        !(
          offlineSendQueueRef.current &&
          !removed.outcomeUnknown &&
          optimisticSendWaiting(optimisticSendsRef.current, serviceWaitRef.current).get(
            clientEventId,
          ) === "earlier"
        )
      ) {
        return;
      }
      replaceOptimisticSends((current) =>
        current.filter((operation) => operation.clientEventId !== clientEventId),
      );
      if (removed?.state === "failed" && removed.draftPayload) {
        void forgetRemovedSendDraft(removed.draftPayload);
      }
    },
    [
      forgetRemovedSendDraft,
      pendingOperationKey,
      replaceOptimisticSends,
      steeringRef,
      pendingOperationRef,
      pendingClientEventId,
      setSteering,
      setError,
      optimisticSendsRef,
      offlineSendQueueRef,
      serviceWaitRef,
    ],
  );

  return {
    steer,
    takesBusyPath,
    send,
    queueSend,
    sendAlternate,
    alternateSend,
    retryOptimisticMessage,
    removeOptimisticMessage,
  };
}
