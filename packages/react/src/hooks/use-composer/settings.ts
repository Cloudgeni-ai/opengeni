import type { SendMessageInput } from "@opengeni/sdk";
import { useCallback, useLayoutEffect, useRef } from "react";
import { notifyObserver as notifyComposerObserver } from "../../lib/notify-observer";
import type { ComposerFields } from "./fields";
import type { ComposerBusySend, UseComposerOptions } from "./types";

/** The latest options, readable from callbacks that outlive a render. */
export function useComposerSettings({
  fields,
  options,
  targetKey,
}: {
  fields: ComposerFields;
  options: UseComposerOptions;
  targetKey: string;
}) {
  const { steering, steeringRef } = fields;

  // Read through refs: hosts pass these inline, so they are new on every
  // render. Callbacks and effects built on them must not change (or run
  // again) with each render; a draft read in such an effect re-rendered the
  // host, which made a new callback and read again, about twice a second.
  const onSentRef = useRef(options.onSent);
  onSentRef.current = options.onSent;
  const onSubmittedRef = useRef(options.onSubmitted);
  onSubmittedRef.current = options.onSubmitted;
  const onSent = useCallback((text: string, input: SendMessageInput) => {
    notifyComposerObserver(onSentRef.current, text, input);
  }, []);
  const onSubmitted = useCallback((text: string, input: SendMessageInput) => {
    notifyComposerObserver(onSubmittedRef.current, text, input);
  }, []);
  const onDeliveryErrorRef = useRef(options.onDeliveryError);
  onDeliveryErrorRef.current = options.onDeliveryError;
  const reviseRefusedAccountsRef = useRef(options.reviseRefusedAccounts);
  reviseRefusedAccountsRef.current = options.reviseRefusedAccounts;
  useLayoutEffect(() => {
    steeringRef.current = steering;
  }, [steering, steeringRef]);
  // Read through a ref so a new extras closure (created every render by
  // callers passing inline functions) does not invalidate `send`.
  const sendExtrasRef = useRef(options.sendExtras);
  sendExtrasRef.current = options.sendExtras;
  const prepareContextRef = useRef(options.prepareModelContext);
  prepareContextRef.current = options.prepareModelContext;
  const dispatchingContext = useRef<string | undefined>(undefined);
  const preparationOwner = useRef<AbortController | null>(null);
  useLayoutEffect(() => {
    const controller = new AbortController();
    preparationOwner.current = controller;
    return () => controller.abort();
  }, [targetKey]);
  const restoreHostAttachmentRef = useRef(options.restoreHostAttachment);
  restoreHostAttachmentRef.current = options.restoreHostAttachment;
  const sendDestinationRef = useRef(options.sendDestination);
  sendDestinationRef.current = options.sendDestination;
  const busySend: ComposerBusySend = options.busySend ?? "queue";
  const busySendRef = useRef(busySend);
  busySendRef.current = busySend;
  // Set once the server refuses `steer_or_send` (older than it).
  const steerOrSendUnsupportedRef = useRef(false);
  const singleSend = busySend === "steer" && options.offerQueue !== true;
  const sendBlockedRef = useRef(options.sendBlocked);
  sendBlockedRef.current = options.sendBlocked;
  // Who is viewing decides a credit refusal's fix, without invalidating `send`.
  const canBuyCreditsRef = useRef(options.canBuyCredits ?? true);
  canBuyCreditsRef.current = options.canBuyCredits ?? true;
  const offlineSendQueue = options.offlineSendQueue === true;
  const offlineSendQueueRef = useRef(offlineSendQueue);
  offlineSendQueueRef.current = offlineSendQueue;
  // An unmounted composer never writes the chat's unsent messages again: a
  // newer mount for the same chat owns them and reconciles what this one
  // left in flight.
  const disposedRef = useRef(false);
  // Aborts what this mount still waits for when it unmounts.
  const disposeAbortRef = useRef<AbortController | null>(null);

  return {
    onSent,
    onSubmitted,
    onDeliveryErrorRef,
    reviseRefusedAccountsRef,
    sendExtrasRef,
    prepareContextRef,
    dispatchingContext,
    preparationOwner,
    restoreHostAttachmentRef,
    sendDestinationRef,
    busySend,
    busySendRef,
    steerOrSendUnsupportedRef,
    singleSend,
    sendBlockedRef,
    canBuyCreditsRef,
    offlineSendQueue,
    offlineSendQueueRef,
    disposedRef,
    disposeAbortRef,
  };
}

export type ComposerSettings = ReturnType<typeof useComposerSettings>;
