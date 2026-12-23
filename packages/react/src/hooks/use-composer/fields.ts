import type {
  ComposerDraft,
  DraftTimelineAnnotation,
  EffectiveSessionControl,
  ResourceRef,
  SaveComposerDraftRequest,
  SessionEvent,
} from "@opengeni/sdk";
import { useRef, useState } from "react";
import type { OpenGeniText } from "../../messages/runtime";
import type { ComposerDraftShadow } from "./draft-shadow";
import type { SettledDraftWrite, UnsavedComposerDraft } from "./left-drafts";
import type { OptimisticSendOperation, PendingComposerOperation } from "./operation-memory";
import type { ServiceHold } from "./service-hold";
import type {
  ComposerPolicy,
  ComposerSteeringState,
  ComposerStopConfirmation,
  UseComposerOptions,
} from "./types";

/** What the composer holds between renders: the text, the draft it is saved to, sends in flight and the session's control state. */
export function useComposerFields({
  sessionId,
  options,
  t,
  persistence,
  durableDrafts,
  targetKey,
  initialPendingOperation,
  initialOptimisticSends,
  initialShadow,
}: {
  sessionId: string | null | undefined;
  options: UseComposerOptions;
  t: OpenGeniText;
  persistence: string;
  durableDrafts: boolean;
  targetKey: string;
  initialPendingOperation: PendingComposerOperation | null;
  initialOptimisticSends: OptimisticSendOperation[];
  initialShadow: ComposerDraftShadow | undefined;
}) {
  const [value, setValue] = useState(() => initialShadow?.text ?? "");
  const [annotations, setAnnotations] = useState<DraftTimelineAnnotation[]>(
    () => initialShadow?.annotations ?? [],
  );
  const [annotationReviewTargetId, setAnnotationReviewTargetId] = useState<string | null>(null);
  // Keep rendered state behind the committed target identity for one frame:
  // a parent may switch sessionId without remounting this public hook.
  const [stateTargetKey, setStateTargetKey] = useState(targetKey);
  const [sending, setSending] = useState(false);
  const [optimisticSends, setOptimisticSends] =
    useState<OptimisticSendOperation[]>(initialOptimisticSends);
  const [steering, setSteering] = useState<ComposerSteeringState | null>(() =>
    initialPendingOperation?.delivery === "steer"
      ? {
          phase: "failed",
          text: initialPendingOperation.input.text,
          clientEventId: initialPendingOperation.input.clientEventId ?? null,
          triggerEventId: null,
          turnId: null,
          error: t("hooks.useComposer.notConfirmedRetryToCheck"),
          outcomeUnknown: true,
        }
      : null,
  );
  const [pausing, setPausing] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [stopConfirmation, setStopConfirmation] = useState<ComposerStopConfirmation | null>(null);
  const stopConfirmationReasonRef = useRef<string | undefined>(undefined);
  const [acceptedControl, setAcceptedControl] = useState<EffectiveSessionControl | null>(null);
  const [resuming, setResuming] = useState(false);
  const [error, setError] = useState<Error | null>(null);
  // Background draft reads recover independently of Send/Steer/control failures.
  const [draftReadError, setDraftReadError] = useState<Error | null>(null);
  // The first read of the saved draft failed and a retry is scheduled: the
  // draft is still on its way, so an early Send keeps waiting for it.
  const [draftHydrationRetrying, setDraftHydrationRetrying] = useState(false);
  const [draft, setDraft] = useState<ComposerDraft | null>(null);
  const [draftLoading, setDraftLoading] = useState(Boolean(sessionId) && durableDrafts);
  const [draftSaving, setDraftSaving] = useState(false);
  const [draftConflict, setDraftConflict] = useState<Error | null>(null);
  const [policy, setPolicy] = useState<ComposerPolicy | null>(
    () => initialShadow?.policy ?? options.initialPolicy ?? null,
  );
  const [restoredResources, setRestoredResources] = useState<ResourceRef[]>(
    () => initialShadow?.resources ?? [],
  );
  const pendingOperationRef = useRef<PendingComposerOperation | null>(initialPendingOperation);
  const optimisticSendsRef = useRef<OptimisticSendOperation[]>(initialOptimisticSends);
  const optimisticProcessorBusyRef = useRef(false);
  // Sends held while Opengeni is updating: first calm failure, attempts and
  // the next retry time, keyed by client event ID. Never persisted: a
  // remount retries a restored send through its ordinary reconciliation.
  // `offline` marks a send held because the device has no connection.
  const serviceWaitRef = useRef(new Map<string, ServiceHold>());
  const serviceRetryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  /** When the device last said its connection is back (offline queue only). */
  const connectionBackAtRef = useRef(0);
  const processOptimisticSendsRef = useRef<() => void>(() => undefined);
  const [serviceWaiting, setServiceWaiting] = useState<false | "waiting" | "updating">(false);
  // Bumped to re-run autosave once Opengeni answers again after an update.
  const [autosaveRetry, setAutosaveRetry] = useState(0);
  const optimisticCallbackIdsRef = useRef(new Set<string>());
  const steeringSettlementEventsRef = useRef<SessionEvent[]>([]);
  const steeringRef = useRef(steering);
  const steeringOccurredAtRef = useRef(new Date().toISOString());
  const pendingClientEventId = useRef<string | null>(
    initialPendingOperation?.input.clientEventId ?? null,
  );
  const valueRef = useRef(initialShadow?.text ?? "");
  // Dictations taken into this chat whose text is in the box: the next Send
  // of the box's text names them. Emptying the box forgets them.
  const dictationIdsRef = useRef<string[]>([]);
  const annotationsRef = useRef<DraftTimelineAnnotation[]>(initialShadow?.annotations ?? []);
  const policyRef = useRef<ComposerPolicy | null>(
    initialShadow?.policy ?? options.initialPolicy ?? null,
  );
  // True once the person picks a model, effort or speed in this composer (or
  // adopts a draft that holds such a pick). Until then the composer follows
  // the chat's own settings: `policy` shows them, and saves and sends carry
  // none, so a change made elsewhere (for example by the agent) is what the
  // next message uses. Only the caller-controlled `disabled` mode treats its
  // initial policy as a pick. A local draft follows the session by default.
  const policyPickedRef = useRef(persistence === "disabled" || initialShadow?.policy !== undefined);
  const [policyPicked, setPolicyPicked] = useState(policyPickedRef.current);
  const draftRef = useRef<ComposerDraft | null>(null);
  const restoredResourcesRef = useRef<ResourceRef[]>(initialShadow?.resources ?? []);
  const localEditRevision = useRef(initialShadow ? 1 : 0);
  const targetGeneration = useRef(0);
  const draftReadGeneration = useRef(0);
  const draftReadInFlightRef = useRef<string | null>(null);
  // A soft reload asked for while a read was running: that read may predate
  // the change that prompted it, so one more read follows it.
  const draftRereadPendingRef = useRef<string | null>(null);
  const draftReadAbortRef = useRef<AbortController | null>(null);
  // The last read of the saved draft was refused for good (not retried), so
  // a send waiting for that draft would wait forever. Cleared by a read that
  // succeeds or will be retried.
  const draftReadRefusedRef = useRef<Error | null>(null);
  const draftReadRetryRef = useRef<{
    targetKey: string;
    failures: number;
    timer: ReturnType<typeof setTimeout> | null;
  }>({ targetKey, failures: 0, timer: null });
  const lastSavedSignature = useRef<string | null>(null);
  // The newest draft revision whose content this page saved or showed. A
  // read while someone types here moves the save base (`draftRef`) to another
  // device's newer draft without showing it; Send then goes ahead from this
  // revision instead, so the server keeps that draft (`sendDraftBasis`).
  const sendBasisRef = useRef<number | null>(null);
  const saveChain = useRef<Promise<void>>(Promise.resolve());
  // A model, effort or speed pick is one deliberate click, not typing: it is
  // saved without the typing pause, so clicking another chat right after it
  // still keeps it.
  const savePickPromptlyRef = useRef(false);
  // The edit autosave has not saved yet (it waits for the typing pause).
  // Leaving the chat, for another chat or by unmounting, saves it instead of
  // dropping it.
  const unsavedDraftRef = useRef<UnsavedComposerDraft | null>(null);
  // This composer's latest accepted save per chat, so a save on leaving can
  // follow one still under way.
  const settledWritesRef = useRef(new Map<string, SettledDraftWrite>());
  // Set once the server refuses a Send because it is not the saved draft.
  // Only a server older than "Send wins" does that; for it a durable Send
  // saves the draft before it submits.
  const draftFencedSendRef = useRef(false);
  // A draft save of this page's went out and no answer came back: the server
  // may hold it as a revision this page never saw. Until a save is answered,
  // Send saves first, so that write is taken as this page's own and not kept
  // as another device's newer draft.
  const draftWriteUnconfirmedRef = useRef(false);
  // A send kept as the draft (see `keepUndeliveredSendInDraft`) whose write
  // got no answer, to try again when the connection is back.
  const unkeptSendRef = useRef<{
    payload: SaveComposerDraftRequest;
    basis: number;
    owner: { targetKey: string; generation: number };
  } | null>(null);

  return {
    value,
    setValue,
    annotations,
    setAnnotations,
    annotationReviewTargetId,
    setAnnotationReviewTargetId,
    stateTargetKey,
    setStateTargetKey,
    sending,
    setSending,
    optimisticSends,
    setOptimisticSends,
    steering,
    setSteering,
    pausing,
    setPausing,
    stopping,
    setStopping,
    stopConfirmation,
    setStopConfirmation,
    stopConfirmationReasonRef,
    acceptedControl,
    setAcceptedControl,
    resuming,
    setResuming,
    error,
    setError,
    draftReadError,
    setDraftReadError,
    draftHydrationRetrying,
    setDraftHydrationRetrying,
    draft,
    setDraft,
    draftLoading,
    setDraftLoading,
    draftSaving,
    setDraftSaving,
    draftConflict,
    setDraftConflict,
    policy,
    setPolicy,
    restoredResources,
    setRestoredResources,
    pendingOperationRef,
    optimisticSendsRef,
    optimisticProcessorBusyRef,
    serviceWaitRef,
    serviceRetryTimerRef,
    connectionBackAtRef,
    processOptimisticSendsRef,
    serviceWaiting,
    setServiceWaiting,
    autosaveRetry,
    setAutosaveRetry,
    optimisticCallbackIdsRef,
    steeringSettlementEventsRef,
    steeringRef,
    steeringOccurredAtRef,
    pendingClientEventId,
    valueRef,
    dictationIdsRef,
    annotationsRef,
    policyRef,
    policyPickedRef,
    policyPicked,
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
    draftFencedSendRef,
    draftWriteUnconfirmedRef,
    unkeptSendRef,
  };
}

export type ComposerFields = ReturnType<typeof useComposerFields>;
