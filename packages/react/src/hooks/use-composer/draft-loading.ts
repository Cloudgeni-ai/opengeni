import type {
  ChatClient,
  ComposerDraft,
  EffectiveSessionControl,
  SaveComposerDraftRequest,
  SendMessageInput,
  SessionEvent,
  WorkspaceDraftsChangedEvent,
} from "@opengeni/sdk";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { EmbeddedSessionClientLike } from "../../client";
import { onPageLeave } from "../../lib/page-leave";
import { ComposerStateError } from "../../lib/format";
import { isUnreachableFailure } from "../../lib/transient-retry";
import type { OpenGeniText } from "../../messages/runtime";
import { useSessionEventTrigger } from "../internal";
import {
  composerDraftHasContent,
  composerDraftPayload,
  draftContentKey,
  draftPayload,
  draftSignature,
  isComposerDraftEvent,
  mergeResources,
  pickedPolicy,
  policyFromDraft,
  samePolicy,
} from "./draft-payload";
import { type ComposerDraftShadow, initialComposerShadow } from "./draft-shadow";
import {
  isSteeringSettlementEvent,
  steeringAcceptedEvent,
  steeringSettledByEvents,
} from "./event-settlement";
import type { ComposerFields } from "./fields";
import {
  LEFT_DRAFT_SAVE_WAIT_MS,
  isPageDraftWrite,
  leftDraftSaves,
  saveLeftDraft,
} from "./left-drafts";
import {
  type StoredOptimisticSendOperation,
  type StoredPendingComposerOperation,
} from "./operation-memory";
import { resolveSendExtras } from "./send-input";
import type { ComposerSettings } from "./settings";
import {
  cloneAnnotations,
  optimisticSendStorageKey,
  pendingComposerStorageKey,
  rememberOptimisticSendOperations,
  restoreOptimisticSendOperations,
  restorePendingComposerOperation,
  updatePendingComposerShadow,
} from "./stored-operations";
import type { UseComposerOptions } from "./types";
import { delay } from "@opengeni/contracts/values";
import { normalizeError } from "../../lib/error-message";
import { browserSessionStorage } from "../../lib/browser-storage";

/** Loading the saved draft, following changes from elsewhere and applying them to the text. */
export function useDraftLoading({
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
}: {
  fields: ComposerFields;
  settings: ComposerSettings;
  sessionId: string | null | undefined;
  options: UseComposerOptions;
  t: OpenGeniText;
  showPurchasePrompts: boolean;
  client: EmbeddedSessionClientLike<ChatClient>;
  workspaceId: string;
  registerSessionReconciler: (
    sessionId: string,
    key: string,
    reconcile: () => Promise<void>,
  ) => () => void;
  workspaceDraftsEvent: WorkspaceDraftsChangedEvent | null | undefined;
  persistence: string;
  durableDrafts: boolean;
  localDraft: boolean;
  targetKey: string;
  pendingOperationKey: string | null;
}) {
  const {
    value,
    setValue,
    annotations,
    setAnnotations,
    setAnnotationReviewTargetId,
    setStateTargetKey,
    setSending,
    setOptimisticSends,
    steering,
    setSteering,
    setPausing,
    setStopConfirmation,
    acceptedControl,
    setAcceptedControl,
    setResuming,
    setError,
    setDraftReadError,
    setDraftHydrationRetrying,
    setDraft,
    setDraftLoading,
    setDraftSaving,
    setDraftConflict,
    setPolicy,
    restoredResources,
    setRestoredResources,
    pendingOperationRef,
    optimisticSendsRef,
    optimisticProcessorBusyRef,
    serviceWaitRef,
    serviceRetryTimerRef,
    setServiceWaiting,
    optimisticCallbackIdsRef,
    steeringSettlementEventsRef,
    steeringRef,
    pendingClientEventId,
    valueRef,
    annotationsRef,
    policyRef,
    policyPickedRef,
    setPolicyPicked,
    draftRef,
    restoredResourcesRef,
    localEditRevision,
    targetGeneration,
    draftReadGeneration,
    draftReadInFlightRef,
    draftRereadPendingRef,
    draftReadAbortRef,
    draftReadRefusedRef,
    draftReadRetryRef,
    lastSavedSignature,
    sendBasisRef,
    saveChain,
    savePickPromptlyRef,
    unsavedDraftRef,
    settledWritesRef,
    draftWriteUnconfirmedRef,
  } = fields;
  const { sendExtrasRef, canBuyCreditsRef, offlineSendQueueRef, disposedRef, disposeAbortRef } =
    settings;

  useEffect(() => {
    disposedRef.current = false;
    const dispose = new AbortController();
    disposeAbortRef.current = dispose;
    return () => {
      disposedRef.current = true;
      dispose.abort();
    };
  }, [disposedRef, disposeAbortRef]);
  // The storage this mount reads and writes its unsent messages in. A host
  // that swaps storage per signed-in account (React Native) can install the
  // next account's before this mount's last request settles; nothing this
  // mount still writes may land in that account's storage.
  const [storageOwner] = useState(browserSessionStorage);
  const ownsStorage = useCallback(
    (): boolean => browserSessionStorage() === storageOwner,
    [storageOwner],
  );
  const confirmContext = useCallback(
    async (
      kind: "queue" | "pending",
      input: SendMessageInput,
      generation: number,
      revision?: number,
    ) => {
      const key = pendingOperationKey;
      const live = () =>
        ownsStorage() && !disposedRef.current && targetGeneration.current === generation;
      if (key && storageOwner?.confirmItem && live()) {
        const queued = kind === "queue";
        const storageKey = queued ? optimisticSendStorageKey(key) : pendingComposerStorageKey(key);
        try {
          // Confirm the actual credential-free serialized record. A write can
          // fail before reaching the adapter, leaving an older value here.
          const serialized = storageOwner.getItem(storageKey);
          const stored = serialized ? JSON.parse(serialized) : null;
          const operation = queued
            ? (stored as StoredOptimisticSendOperation[]).find(
                (entry) => entry.clientEventId === input.clientEventId,
              )
            : (stored as StoredPendingComposerOperation);
          if (
            serialized &&
            operation?.contextSnapshot &&
            operation.input.clientEventId === input.clientEventId &&
            operation.input.modelContext === input.modelContext &&
            ("state" in operation
              ? operation.expectedDraftRevision
              : operation.input.expectedDraftRevision) === revision &&
            (await storageOwner.confirmItem(storageKey, serialized)) &&
            live()
          )
            return;
        } catch {
          // Storage failures are not network failures. Keep the row for Retry.
        }
      }
      throw new ComposerStateError(t("interactiveAnswer.sendFailed"));
    },
    [ownsStorage, pendingOperationKey, storageOwner, t, disposedRef, targetGeneration],
  );
  const showPurchasePromptsRef = useRef(showPurchasePrompts);
  showPurchasePromptsRef.current = showPurchasePrompts;
  const effectiveControlRef = useRef<EffectiveSessionControl | null>(
    acceptedControl ?? options.effectiveControl ?? null,
  );
  effectiveControlRef.current = acceptedControl ?? options.effectiveControl ?? null;
  const liveExtrasVersion = JSON.stringify(resolveSendExtras(options.sendExtras));

  // A composer is bound to one session: switching targets must not leak the
  // previous session's draft, error, or retry idempotency key.
  const targetKeyRef = useRef(targetKey);
  useLayoutEffect(() => {
    if (targetKeyRef.current === targetKey) return;
    saveLeftDraft(unsavedDraftRef, settledWritesRef.current, saveChain.current);
    if (draftReadRetryRef.current.timer !== null) {
      clearTimeout(draftReadRetryRef.current.timer);
    }
    draftReadAbortRef.current?.abort();
    draftReadAbortRef.current = null;
    draftReadRefusedRef.current = null;
    draftReadRetryRef.current = { targetKey, failures: 0, timer: null };
    targetKeyRef.current = targetKey;
    targetGeneration.current += 1;
    setStopConfirmation(null);
    draftReadGeneration.current += 1;
    pendingOperationRef.current = restorePendingComposerOperation(pendingOperationKey);
    const restoredOptimisticSends = restoreOptimisticSendOperations(
      t,
      pendingOperationKey,
      canBuyCreditsRef.current,
      showPurchasePromptsRef.current,
      offlineSendQueueRef.current,
    );
    optimisticSendsRef.current = restoredOptimisticSends;
    optimisticProcessorBusyRef.current = false;
    serviceWaitRef.current = new Map();
    if (serviceRetryTimerRef.current !== null) clearTimeout(serviceRetryTimerRef.current);
    serviceRetryTimerRef.current = null;
    setServiceWaiting(false);
    optimisticCallbackIdsRef.current = new Set();
    steeringSettlementEventsRef.current = [];
    pendingClientEventId.current = pendingOperationRef.current?.input.clientEventId ?? null;
    const shadow =
      pendingOperationRef.current?.newerShadow ??
      restoredOptimisticSends.at(-1)?.newerShadow ??
      initialComposerShadow(options.initialDraft);
    localEditRevision.current = shadow ? 1 : 0;
    valueRef.current = shadow?.text ?? "";
    annotationsRef.current = shadow?.annotations ?? [];
    policyRef.current = shadow?.policy ?? options.initialPolicy ?? null;
    policyPickedRef.current = persistence === "disabled" || shadow?.policy !== undefined;
    setPolicyPicked(policyPickedRef.current);
    draftRef.current = null;
    sendBasisRef.current = null;
    draftWriteUnconfirmedRef.current = false;
    restoredResourcesRef.current = shadow?.resources ?? [];
    lastSavedSignature.current = null;
    savePickPromptlyRef.current = false;
    // Old saves may still be awaiting the network. Their generation fence
    // prevents settlement, and a fresh chain avoids blocking this target.
    saveChain.current = Promise.resolve();
    setStateTargetKey(targetKey);
    setValue(shadow?.text ?? "");
    setAnnotations(shadow?.annotations ?? []);
    setPolicy(policyRef.current);
    setAnnotationReviewTargetId(null);
    setSending(false);
    setOptimisticSends(restoredOptimisticSends);
    setSteering(
      pendingOperationRef.current?.delivery === "steer"
        ? {
            phase: "failed",
            text: pendingOperationRef.current.input.text,
            clientEventId: pendingOperationRef.current.input.clientEventId ?? null,
            triggerEventId: null,
            turnId: null,
            error: t("hooks.useComposer.notConfirmedRetryToCheck"),
            outcomeUnknown: true,
          }
        : null,
    );
    setPausing(false);
    setAcceptedControl(null);
    setResuming(false);
    setError(null);
    setDraftReadError(null);
    setDraftHydrationRetrying(false);
    setDraft(null);
    setDraftLoading(Boolean(sessionId) && durableDrafts);
    setDraftSaving(false);
    setDraftConflict(null);
    setRestoredResources(shadow?.resources ?? []);
  }, [
    durableDrafts,
    options.initialPolicy,
    options.initialDraft,
    pendingOperationKey,
    persistence,
    sessionId,
    targetKey,
    t,
    unsavedDraftRef,
    settledWritesRef,
    saveChain,
    draftReadRetryRef,
    draftReadAbortRef,
    draftReadRefusedRef,
    targetGeneration,
    setStopConfirmation,
    draftReadGeneration,
    pendingOperationRef,
    canBuyCreditsRef,
    offlineSendQueueRef,
    optimisticSendsRef,
    optimisticProcessorBusyRef,
    serviceWaitRef,
    serviceRetryTimerRef,
    setServiceWaiting,
    optimisticCallbackIdsRef,
    steeringSettlementEventsRef,
    pendingClientEventId,
    localEditRevision,
    valueRef,
    annotationsRef,
    policyRef,
    policyPickedRef,
    setPolicyPicked,
    draftRef,
    sendBasisRef,
    draftWriteUnconfirmedRef,
    restoredResourcesRef,
    lastSavedSignature,
    savePickPromptlyRef,
    setStateTargetKey,
    setValue,
    setAnnotations,
    setPolicy,
    setAnnotationReviewTargetId,
    setSending,
    setOptimisticSends,
    setSteering,
    setPausing,
    setAcceptedControl,
    setResuming,
    setError,
    setDraftReadError,
    setDraftHydrationRetrying,
    setDraft,
    setDraftLoading,
    setDraftSaving,
    setDraftConflict,
    setRestoredResources,
  ]);
  // The local draft follows the conversation's current model settings until
  // the viewer picks an override. It need not read an owner's server draft.
  useLayoutEffect(() => {
    if (!localDraft || policyPickedRef.current) return;
    const next = options.initialPolicy ?? null;
    if (next ? samePolicy(policyRef.current, next) : policyRef.current === null) return;
    policyRef.current = next;
    setPolicy(next);
  }, [localDraft, options.initialPolicy, targetKey, policyPickedRef, policyRef, setPolicy]);
  useEffect(
    () =>
      onPageLeave(() => {
        saveLeftDraft(unsavedDraftRef, settledWritesRef.current, saveChain.current);
      }),
    [unsavedDraftRef, settledWritesRef, saveChain],
  );
  useEffect(
    () => () => {
      saveLeftDraft(unsavedDraftRef, settledWritesRef.current, saveChain.current);
      if (draftReadRetryRef.current.timer !== null) {
        clearTimeout(draftReadRetryRef.current.timer);
      }
      if (serviceRetryTimerRef.current !== null) clearTimeout(serviceRetryTimerRef.current);
      serviceRetryTimerRef.current = null;
      targetGeneration.current += 1;
      draftReadGeneration.current += 1;
      draftReadInFlightRef.current = null;
      draftRereadPendingRef.current = null;
      draftReadAbortRef.current?.abort();
      draftReadAbortRef.current = null;
    },
    [
      unsavedDraftRef,
      settledWritesRef,
      saveChain,
      draftReadRetryRef,
      serviceRetryTimerRef,
      targetGeneration,
      draftReadGeneration,
      draftReadInFlightRef,
      draftRereadPendingRef,
      draftReadAbortRef,
    ],
  );

  const setOptimisticDraftShadow = useCallback(
    (shadow: ComposerDraftShadow): void => {
      if (optimisticSendsRef.current.length === 0 || disposedRef.current || !ownsStorage()) {
        return;
      }
      const next = optimisticSendsRef.current.map((operation) => ({
        ...operation,
        newerShadow: {
          text: shadow.text,
          resources: [...shadow.resources],
          annotations: cloneAnnotations(shadow.annotations),
          ...(shadow.policy ? { policy: { ...shadow.policy } } : {}),
        },
      }));
      optimisticSendsRef.current = next;
      rememberOptimisticSendOperations(pendingOperationKey, next);
      setOptimisticSends(next);
    },
    [ownsStorage, pendingOperationKey, optimisticSendsRef, disposedRef, setOptimisticSends],
  );

  const applyDraft = useCallback(
    (next: ComposerDraft): void => {
      if (targetKeyRef.current !== targetKey) return;
      if (!durableDrafts) {
        const nextPolicy = policyFromDraft(next);
        localEditRevision.current += 1;
        valueRef.current = next.text;
        annotationsRef.current = next.annotations ?? [];
        policyRef.current = nextPolicy;
        restoredResourcesRef.current = next.resources;
        draftRef.current = null;
        sendBasisRef.current = null;
        lastSavedSignature.current = null;
        setDraft(null);
        setValue(next.text);
        setAnnotations(next.annotations ?? []);
        setPolicy(nextPolicy);
        setRestoredResources(next.resources);
        pendingOperationRef.current = updatePendingComposerShadow(
          pendingOperationKey,
          pendingOperationRef.current,
          {
            text: next.text,
            resources: mergeResources(
              next.resources,
              resolveSendExtras(sendExtrasRef.current).resources ?? [],
            ),
            annotations: next.annotations ?? [],
            policy: nextPolicy,
          },
        );
        setOptimisticDraftShadow({
          text: next.text,
          resources: mergeResources(
            next.resources,
            resolveSendExtras(sendExtrasRef.current).resources ?? [],
          ),
          annotations: next.annotations ?? [],
          policy: nextPolicy,
        });
        setDraftConflict(null);
        return;
      }
      const nextPolicy = policyFromDraft(next);
      valueRef.current = next.text;
      annotationsRef.current = next.annotations ?? [];
      policyRef.current = nextPolicy;
      policyPickedRef.current = !next.policyFollowsSession;
      setPolicyPicked(policyPickedRef.current);
      draftRef.current = next;
      sendBasisRef.current = next.revision;
      restoredResourcesRef.current = next.resources;
      lastSavedSignature.current = draftSignature(draftPayload(next));
      localEditRevision.current += 1;
      setDraft(next);
      setValue(next.text);
      setAnnotations(next.annotations ?? []);
      setPolicy(nextPolicy);
      setRestoredResources(next.resources);
      pendingOperationRef.current = updatePendingComposerShadow(
        pendingOperationKey,
        pendingOperationRef.current,
        {
          text: next.text,
          resources: mergeResources(
            next.resources,
            resolveSendExtras(sendExtrasRef.current).resources ?? [],
          ),
          annotations: next.annotations ?? [],
          policy: pickedPolicy(policyPickedRef, policyRef),
        },
      );
      setOptimisticDraftShadow({
        text: next.text,
        resources: mergeResources(
          next.resources,
          resolveSendExtras(sendExtrasRef.current).resources ?? [],
        ),
        annotations: next.annotations ?? [],
        policy: pickedPolicy(policyPickedRef, policyRef),
      });
      setDraftConflict(null);
    },
    [
      durableDrafts,
      pendingOperationKey,
      setOptimisticDraftShadow,
      targetKey,
      localEditRevision,
      valueRef,
      annotationsRef,
      policyRef,
      restoredResourcesRef,
      draftRef,
      sendBasisRef,
      lastSavedSignature,
      setDraft,
      setValue,
      setAnnotations,
      setPolicy,
      setRestoredResources,
      pendingOperationRef,
      sendExtrasRef,
      setDraftConflict,
      policyPickedRef,
      setPolicyPicked,
    ],
  );

  /**
   * A Send that goes ahead from an older revision leaves another device's
   * newer draft in place. The box the Send emptied is not an edit, so
   * autosave must not save it over that draft, even if the Send then fails.
   * Typing here afterwards is saved as usual.
   */
  const keepNewerDraftAfterSend = useCallback((): void => {
    const base = draftRef.current;
    if (
      !base ||
      !policyRef.current ||
      valueRef.current !== "" ||
      restoredResourcesRef.current.length > 0 ||
      annotationsRef.current.length > 0
    ) {
      return;
    }
    // From the refs: a Send runs from an older render's callbacks.
    lastSavedSignature.current = draftSignature(
      composerDraftPayload(
        base,
        valueRef.current,
        restoredResourcesRef.current,
        annotationsRef.current,
        pickedPolicy(policyPickedRef, policyRef),
        resolveSendExtras(sendExtrasRef.current).resources ?? [],
      ),
    );
  }, [
    draftRef,
    policyRef,
    valueRef,
    restoredResourcesRef,
    annotationsRef,
    lastSavedSignature,
    policyPickedRef,
    sendExtrasRef,
  ]);

  const loadDraft = useCallback(
    async (replaceLocal: boolean): Promise<void> => {
      if (targetKeyRef.current !== targetKey) return;
      if (!sessionId || !durableDrafts) {
        setDraftLoading(false);
        setDraftReadError(null);
        setDraftHydrationRetrying(false);
        return;
      }
      let retry = draftReadRetryRef.current;
      if (retry.targetKey !== targetKey) {
        if (retry.timer !== null) clearTimeout(retry.timer);
        retry = { targetKey, failures: 0, timer: null };
        draftReadRetryRef.current = retry;
      }
      const scheduleRetry = (): void => {
        if (retry.timer !== null) return;
        retry.timer = setTimeout(
          () => {
            if (draftReadRetryRef.current !== retry || targetKeyRef.current !== targetKey) return;
            retry.timer = null;
            void loadDraft(false);
          },
          Math.min(25_000, 1_000 * 2 ** (retry.failures - 1)) * (0.8 + Math.random() * 0.4),
        );
      };
      if (!replaceLocal && retry.timer !== null) return;
      if (draftReadInFlightRef.current === targetKey) {
        if (!replaceLocal) draftRereadPendingRef.current = targetKey;
        return;
      }
      if (retry.timer !== null) {
        clearTimeout(retry.timer);
        retry.timer = null;
      }
      draftReadInFlightRef.current = targetKey;
      const generation = targetGeneration.current;
      const readTicket = ++draftReadGeneration.current;
      const requestAbort = new AbortController();
      draftReadAbortRef.current?.abort();
      draftReadAbortRef.current = requestAbort;
      const localAtStart = localEditRevision.current;
      const baseAtStart = draftRef.current;
      const policyAtStart = policyRef.current;
      const localSignatureAtStart = baseAtStart
        ? policyAtStart
          ? draftSignature(
              composerDraftPayload(
                baseAtStart,
                valueRef.current,
                restoredResourcesRef.current,
                annotationsRef.current,
                pickedPolicy(policyPickedRef, policyRef),
                resolveSendExtras(sendExtrasRef.current).resources ?? [],
              ),
            )
          : null
        : null;
      const localWasDirtyAtStart =
        localSignatureAtStart === null
          ? localAtStart !== 0
          : localSignatureAtStart !== lastSavedSignature.current;
      // Only blank the picker on first hydrate / hard reload. Reconcile and
      // event-triggered soft reloads (loadOlder SSE reconnect) must not flicker
      // draftLoading — stale-while-revalidate keeps the settled UI mounted.
      const showLoading = replaceLocal || draftRef.current === null;
      if (showLoading) {
        setDraftLoading(true);
      }
      try {
        // A save from the composer that just left this chat goes first, so
        // coming straight back reads the edit it carries.
        const leftSave = leftDraftSaves.get(`${workspaceId}\u0000${sessionId}`);
        if (leftSave) await Promise.race([leftSave, delay(LEFT_DRAFT_SAVE_WAIT_MS)]);
        const fetched = await client.getComposerDraft(workspaceId, sessionId, {
          signal: requestAbort.signal,
        });
        if (
          generation !== targetGeneration.current ||
          targetKeyRef.current !== targetKey ||
          readTicket !== draftReadGeneration.current
        ) {
          return;
        }
        if (retry.timer !== null) clearTimeout(retry.timer);
        retry.failures = 0;
        retry.timer = null;
        // Recovery also counts when the server returns the same draft revision.
        draftReadRefusedRef.current = null;
        setDraftReadError(null);
        setDraftHydrationRetrying(false);
        const currentRevision = draftRef.current?.revision ?? -1;
        // A composer that follows the chat's settings shows the server's
        // current ones (the person has not picked any here).
        const adoptFetchedPolicy = (): void => {
          const fetchedPolicy = policyFromDraft(fetched);
          policyPickedRef.current = !fetched.policyFollowsSession;
          setPolicyPicked(policyPickedRef.current);
          if (samePolicy(policyRef.current, fetchedPolicy)) return;
          policyRef.current = fetchedPolicy;
          setPolicy(fetchedPolicy);
        };
        // Reconnect and client-generation effects can legitimately ask for the
        // draft again. A same-revision response is not new authority: publishing
        // its freshly decoded object back into React creates a response -> render
        // -> read feedback loop. Hard reload remains the explicit exception.
        if (replaceLocal || fetched.revision > currentRevision) {
          // A fetched draft that is empty or holds this page's own write has
          // nothing of another device's that a Send from it could clear
          // unseen. Neither does the first read in the usual case; if
          // something is typed before it lands, autosave saves over it
          // anyway (last-writer-wins).
          const fetchedIsSendBasis =
            currentRevision === -1 ||
            !composerDraftHasContent(fetched) ||
            isPageDraftWrite(
              `${workspaceId}\u0000${sessionId}`,
              draftContentKey(draftPayload(fetched)),
            );
          draftRef.current = fetched;
          setDraft(fetched);
          setDraftConflict(null);
          const shadow =
            pendingOperationRef.current?.newerShadow ??
            optimisticSendsRef.current.at(-1)?.newerShadow;
          if (shadow) {
            // The server can only know the original operation. Never replace
            // newer local edits while that operation is still uncertain.
            if (fetchedIsSendBasis) sendBasisRef.current = fetched.revision;
            valueRef.current = shadow.text;
            restoredResourcesRef.current = shadow.resources;
            annotationsRef.current = shadow.annotations;
            if (shadow.policy) {
              policyRef.current = shadow.policy;
              policyPickedRef.current = true;
              setPolicyPicked(policyPickedRef.current);
            } else if (!policyPickedRef.current) {
              adoptFetchedPolicy();
            }
            localEditRevision.current ||= 1;
            setValue(shadow.text);
            setRestoredResources(shadow.resources);
            setAnnotations(shadow.annotations);
            if (shadow.policy) setPolicy(shadow.policy);
            // A box a Send emptied while it runs is not an edit: never let
            // autosave save it over the newer draft just read, even if the
            // Send then fails, nor over a draft that keeps a send not yet
            // delivered (see `keepUndeliveredSendInDraft`), which may be
            // this page's own write from before it remounted.
            const fetchedContent = draftContentKey(draftPayload(fetched));
            const fetchedKeepsSend = [
              pendingOperationRef.current?.draftPayload,
              ...optimisticSendsRef.current.map((operation) => operation.draftPayload),
            ].some((payload) => payload && draftContentKey(payload) === fetchedContent);
            if (!fetchedIsSendBasis || fetchedKeepsSend) keepNewerDraftAfterSend();
          } else if (
            replaceLocal ||
            (!localWasDirtyAtStart && localAtStart === localEditRevision.current)
          ) {
            sendBasisRef.current = fetched.revision;
            valueRef.current = fetched.text;
            restoredResourcesRef.current = fetched.resources;
            annotationsRef.current = fetched.annotations ?? [];
            policyRef.current = policyFromDraft(fetched);
            policyPickedRef.current = !fetched.policyFollowsSession;
            setPolicyPicked(policyPickedRef.current);
            lastSavedSignature.current = draftSignature(draftPayload(fetched));
            setValue(fetched.text);
            setRestoredResources(fetched.resources);
            setAnnotations(fetched.annotations ?? []);
            setPolicy(policyRef.current);
          } else {
            // Keep the in-flight edit, but the fetched row is still the OCC
            // base. First hydrate has no local policy until this read lands;
            // without it autosave cannot persist the typed text.
            // Unless it is a send basis, Send does not name it (see
            // `sendBasisRef`).
            if (fetchedIsSendBasis) sendBasisRef.current = fetched.revision;
            lastSavedSignature.current = draftSignature(draftPayload(fetched));
            if (!policyRef.current || !policyPickedRef.current) adoptFetchedPolicy();
            if (!fetchedIsSendBasis) keepNewerDraftAfterSend();
          }
        } else if (
          fetched.revision === currentRevision &&
          fetched.policyFollowsSession &&
          !policyPickedRef.current &&
          !samePolicy(policyRef.current, policyFromDraft(fetched))
        ) {
          // The chat's settings changed without a new draft revision (for
          // example the agent switched the model). Only the shown policy moves;
          // the draft's content and save base are unchanged.
          draftRef.current = fetched;
          setDraft(fetched);
          adoptFetchedPolicy();
        }
      } catch (cause) {
        if (
          !requestAbort.signal.aborted &&
          generation === targetGeneration.current &&
          targetKeyRef.current === targetKey &&
          readTicket === draftReadGeneration.current
        ) {
          const problem = normalizeError(cause);
          const timedOut = problem.name === "TimeoutError";
          const retried =
            timedOut ||
            cause instanceof TypeError ||
            // Also a phone's fetch, which fails without a connection with a
            // plain Error rather than a TypeError.
            isUnreachableFailure(cause) ||
            Boolean(
              cause &&
              typeof cause === "object" &&
              "retryable" in cause &&
              cause.retryable === true,
            );
          draftReadRefusedRef.current = retried ? null : problem;
          setDraftReadError(
            timedOut
              ? new ComposerStateError(t("hooks.useComposer.draftSyncTimedOutRetrying"), { cause })
              : problem,
          );
          if (retried) {
            retry.failures += 1;
            scheduleRetry();
            if (draftRef.current === null) setDraftHydrationRetrying(true);
          } else {
            if (retry.timer !== null) clearTimeout(retry.timer);
            retry.failures = 0;
            retry.timer = null;
            setDraftHydrationRetrying(false);
          }
        }
      } finally {
        if (
          generation === targetGeneration.current &&
          targetKeyRef.current === targetKey &&
          readTicket === draftReadGeneration.current
        ) {
          setDraftLoading(false);
        }
        if (draftReadInFlightRef.current === targetKey) {
          draftReadInFlightRef.current = null;
        }
        if (draftReadAbortRef.current === requestAbort) {
          draftReadAbortRef.current = null;
        }
        if (draftRereadPendingRef.current === targetKey) {
          draftRereadPendingRef.current = null;
          if (
            targetKeyRef.current === targetKey &&
            draftReadInFlightRef.current === null &&
            retry.timer === null
          ) {
            void loadDraft(false);
          }
        }
      }
    },
    [
      client,
      durableDrafts,
      keepNewerDraftAfterSend,
      sessionId,
      targetKey,
      workspaceId,
      t,
      setDraftLoading,
      setDraftReadError,
      setDraftHydrationRetrying,
      draftReadRetryRef,
      draftReadInFlightRef,
      draftRereadPendingRef,
      targetGeneration,
      draftReadGeneration,
      draftReadAbortRef,
      localEditRevision,
      draftRef,
      policyRef,
      valueRef,
      restoredResourcesRef,
      annotationsRef,
      policyPickedRef,
      sendExtrasRef,
      lastSavedSignature,
      draftReadRefusedRef,
      setPolicyPicked,
      setPolicy,
      setDraft,
      setDraftConflict,
      pendingOperationRef,
      optimisticSendsRef,
      sendBasisRef,
      setValue,
      setRestoredResources,
      setAnnotations,
    ],
  );

  useEffect(() => {
    if (!sessionId || !durableDrafts) {
      setDraftLoading(false);
      return;
    }
    void loadDraft(false);
  }, [durableDrafts, loadDraft, sessionId, setDraftLoading]);
  // This person's draft here changed on another of their devices. Read it
  // again: a composer that isn't being typed in shows it, one being typed in
  // keeps its text and saves on top of it (see `loadDraft`).
  useEffect(() => {
    if (
      !sessionId ||
      !durableDrafts ||
      !workspaceDraftsEvent ||
      workspaceDraftsEvent.workspaceId !== workspaceId ||
      !workspaceDraftsEvent.sessionIds.includes(sessionId)
    ) {
      return;
    }
    void loadDraft(false);
  }, [durableDrafts, loadDraft, sessionId, workspaceDraftsEvent, workspaceId]);
  // After long background / sleep the in-memory revision is often stale while
  // a prior autosave already advanced the server. Soft-reload on wake so the
  // next keystroke does not OCC against a dead revision.
  useEffect(() => {
    if (!sessionId || !durableDrafts) return;
    const onWake = () => {
      if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
      void loadDraft(false);
    };
    document.addEventListener("visibilitychange", onWake);
    window.addEventListener("pageshow", onWake);
    return () => {
      document.removeEventListener("visibilitychange", onWake);
      window.removeEventListener("pageshow", onWake);
    };
  }, [durableDrafts, loadDraft, sessionId]);
  useEffect(() => {
    if (!sessionId || !durableDrafts) return;
    return registerSessionReconciler(sessionId, "composer", async () => await loadDraft(false));
  }, [durableDrafts, loadDraft, registerSessionReconciler, sessionId]);
  const reconcileSteering = useCallback(async (): Promise<void> => {
    if (!sessionId || !steeringRef.current) return;
    const ownedTargetKey = targetKey;
    let events: SessionEvent[];
    try {
      events = await client.listEvents(workspaceId, sessionId, {
        includeTypes: [
          "user.message",
          "turn.started",
          "turn.completed",
          "turn.failed",
          "turn.cancelled",
          "turn.superseded",
        ],
        limit: 250,
        payloadMode: "full",
      });
    } catch {
      // Best effort: the live stream still settles steering when its event arrives.
      return;
    }
    if (targetKeyRef.current !== ownedTargetKey) return;
    setSteering((current) => {
      if (!current) return current;
      if (steeringSettledByEvents(current, events)) {
        steeringSettlementEventsRef.current = [];
        return null;
      }
      const accepted = steeringAcceptedEvent(current, events);
      if (!accepted || current.triggerEventId) return current;
      return {
        ...current,
        phase: "accepted",
        triggerEventId: accepted.id,
      };
    });
  }, [
    client,
    sessionId,
    targetKey,
    workspaceId,
    steeringRef,
    setSteering,
    steeringSettlementEventsRef,
  ]);
  useSessionEventTrigger(
    client,
    workspaceId,
    sessionId,
    (event) => isComposerDraftEvent(event) || isSteeringSettlementEvent(event),
    (event) => {
      if (isComposerDraftEvent(event)) void loadDraft(false);
      if (!isSteeringSettlementEvent(event)) return;
      steeringSettlementEventsRef.current = [
        ...steeringSettlementEventsRef.current.slice(-15),
        event,
      ];
      setSteering((current) => {
        if (!current || !steeringSettledByEvents(current, [event])) return current;
        steeringSettlementEventsRef.current = [];
        return null;
      });
    },
    {
      enabled: Boolean(sessionId) && (durableDrafts || steering !== null),
      ...(options.events !== undefined ? { events: options.events } : {}),
    },
    reconcileSteering,
  );

  useEffect(() => {
    if (!steering) return;
    const observed = [...(options.events ?? []), ...steeringSettlementEventsRef.current];
    if (!steeringSettledByEvents(steering, observed)) return;
    steeringSettlementEventsRef.current = [];
    setSteering(null);
  }, [options.events, steering, steeringSettlementEventsRef, setSteering]);

  useEffect(() => {
    if (!acceptedControl) return;
    const effectiveControl = options.effectiveControl;
    if (!effectiveControl || effectiveControl.controlVersion < acceptedControl.controlVersion) {
      return;
    }
    setAcceptedControl((current) => (current === acceptedControl ? null : current));
  }, [acceptedControl, options.effectiveControl, setAcceptedControl]);
  // The accepted receipt is newer than the authoritative control only until
  // that control catches up; derive it per render so a caught-up snapshot wins
  // in the same frame instead of after the clearing effect.
  const pendingAcceptedControl =
    acceptedControl &&
    (!options.effectiveControl ||
      options.effectiveControl.controlVersion < acceptedControl.controlVersion)
      ? acceptedControl
      : null;

  const currentDraftPayload = useCallback((): SaveComposerDraftRequest | null => {
    if (!durableDrafts || targetKeyRef.current !== targetKey) return null;
    const base = draftRef.current;
    const currentPolicy = policyRef.current;
    if (!base || !currentPolicy) return null;
    // The pick comes from the refs, so a Send in the same tick as a pick
    // saves and submits that pick.
    return composerDraftPayload(
      base,
      value,
      restoredResources,
      annotations,
      pickedPolicy(policyPickedRef, policyRef),
      resolveSendExtras(sendExtrasRef.current).resources ?? [],
    );
  }, [
    annotations,
    durableDrafts,
    restoredResources,
    targetKey,
    value,
    draftRef,
    policyRef,
    policyPickedRef,
    sendExtrasRef,
  ]);

  return {
    ownsStorage,
    confirmContext,
    showPurchasePromptsRef,
    effectiveControlRef,
    liveExtrasVersion,
    targetKeyRef,
    setOptimisticDraftShadow,
    applyDraft,
    keepNewerDraftAfterSend,
    loadDraft,
    pendingAcceptedControl,
    currentDraftPayload,
  };
}

export type DraftLoading = ReturnType<typeof useDraftLoading>;
