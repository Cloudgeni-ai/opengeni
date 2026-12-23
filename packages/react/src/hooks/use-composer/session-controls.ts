import {
  type ChatClient,
  type EffectiveControlResumeOption,
  stopNeedsConfirmation,
} from "@opengeni/sdk";
import { useCallback } from "react";
import type { EmbeddedSessionClientLike } from "../../client";
import { normalizeError } from "../../lib/error-message";
import { ComposerWorkspaceControlUnavailableError } from "../../lib/format";
import { markActionFailure } from "../../lib/transient-retry";
import type { DraftLoading } from "./draft-loading";
import type { DraftSaving } from "./draft-saving";
import type { ComposerFields } from "./fields";
import {
  asError,
  generateClientEventId,
  replayOutcomeUnknown,
  resolveSendExtras,
} from "./send-input";
import type { ComposerSettings } from "./settings";
import { rejectsStopAction } from "./stored-operations";
import type { UseComposerOptions } from "./types";

/** Pausing, stopping and resuming the session. */
export function useSessionControls({
  fields,
  settings,
  loading,
  saving,
  sessionId,
  options,
  client,
  workspaceId,
  targetKey,
}: {
  fields: ComposerFields;
  settings: ComposerSettings;
  loading: DraftLoading;
  saving: DraftSaving;
  sessionId: string | null | undefined;
  options: UseComposerOptions;
  client: EmbeddedSessionClientLike<ChatClient>;
  workspaceId: string;
  targetKey: string;
}) {
  const {
    annotations,
    pausing,
    setPausing,
    stopping,
    setStopping,
    setStopConfirmation,
    stopConfirmationReasonRef,
    setAcceptedControl,
    resuming,
    setResuming,
    setError,
    restoredResources,
    pendingOperationRef,
    targetGeneration,
  } = fields;
  const { sendExtrasRef } = settings;
  const { effectiveControlRef, targetKeyRef } = loading;
  const { flushDraft } = saving;

  // A send is possible with non-empty text OR with ≥1 attached resource (a
  // file-only message). Resources ride in `sendExtras`, so we resolve them here
  // — keeping useComposer attachment-agnostic while still lighting up the send
  // affordance the moment a file is ready. Attachment hosts bind `sendBlocked`
  // to unresolved uploads so direct send()/steer() calls fail closed too.
  const hasReadyResources =
    restoredResources.length > 0 ||
    (resolveSendExtras(sendExtrasRef.current).resources?.length ?? 0) > 0;
  const hasPendingOperation = pendingOperationRef.current !== null;
  const annotationsComplete = annotations.every((annotation) => annotation.note.trim().length > 0);

  const pause = useCallback(
    async (reason?: string): Promise<void> => {
      const ownedTargetKey = targetKey;
      const ownedGeneration = targetGeneration.current;
      if (!sessionId || pausing || targetKeyRef.current !== ownedTargetKey) {
        return;
      }
      setPausing(true);
      setError(null);
      try {
        const clientEventId = generateClientEventId();
        const effectiveControl = effectiveControlRef.current;
        const result = await replayOutcomeUnknown(() =>
          client.pauseSession(workspaceId, sessionId, {
            clientEventId,
            ...(reason !== undefined ? { reason } : {}),
            ...(effectiveControl?.controlEtag
              ? { expectedControlEtag: effectiveControl.controlEtag }
              : {}),
          }),
        );
        if (
          targetKeyRef.current === ownedTargetKey &&
          targetGeneration.current === ownedGeneration
        ) {
          setAcceptedControl(result.effectiveControl);
        }
      } catch (cause) {
        if (
          targetKeyRef.current === ownedTargetKey &&
          targetGeneration.current === ownedGeneration
        ) {
          setError(markActionFailure(normalizeError(cause)));
        }
      } finally {
        if (
          targetKeyRef.current === ownedTargetKey &&
          targetGeneration.current === ownedGeneration
        ) {
          setPausing(false);
        }
      }
    },
    [
      client,
      workspaceId,
      sessionId,
      pausing,
      targetKey,
      targetGeneration,
      targetKeyRef,
      setPausing,
      setError,
      effectiveControlRef,
      setAcceptedControl,
    ],
  );

  const runStop = useCallback(
    async (reason: string | undefined, expectOnlyReply: boolean): Promise<boolean> => {
      const ownedTargetKey = targetKey;
      const ownedGeneration = targetGeneration.current;
      if (!sessionId || stopping || targetKeyRef.current !== ownedTargetKey) return false;
      setStopping(true);
      setError(null);
      setStopConfirmation(null);
      try {
        // Save the draft first: Stop puts queued messages back after it.
        await flushDraft().catch(() => undefined);
        const clientEventId = generateClientEventId();
        const request = { clientEventId, ...(reason !== undefined ? { reason } : {}) };
        const pauseInstead = () =>
          replayOutcomeUnknown(() => client.pauseSession(workspaceId, sessionId, request));
        const stopSession = client.stopSession?.bind(client);
        // Stop ends the chat's own reply in one press. When it would also end
        // working sub-chats or background commands, the server stops nothing
        // and says how many, so the person can confirm. A server from before
        // this ignores the flag and stops everything, as Stop always did.
        const stopRequest = expectOnlyReply ? { ...request, expectOnlyReply: true } : request;
        // A client or server from before Stop pauses instead, which still ends the run.
        const result = stopSession
          ? await replayOutcomeUnknown(() =>
              stopSession(workspaceId, sessionId, stopRequest),
            ).catch(async (cause: unknown) => {
              if (!rejectsStopAction(cause)) throw cause;
              return await pauseInstead();
            })
          : await pauseInstead();
        if (
          targetKeyRef.current === ownedTargetKey &&
          targetGeneration.current === ownedGeneration
        ) {
          setAcceptedControl(result.effectiveControl);
        }
        return true;
      } catch (cause) {
        const beyondReply = stopNeedsConfirmation(cause);
        if (
          targetKeyRef.current === ownedTargetKey &&
          targetGeneration.current === ownedGeneration
        ) {
          if (beyondReply) {
            stopConfirmationReasonRef.current = reason;
            setStopConfirmation({
              agentCount: beyondReply.subSessionCount,
              commandCount: beyondReply.backgroundCommandCount,
            });
          } else {
            setError(markActionFailure(normalizeError(cause)));
          }
        }
        return false;
      } finally {
        if (
          targetKeyRef.current === ownedTargetKey &&
          targetGeneration.current === ownedGeneration
        ) {
          setStopping(false);
        }
      }
    },
    [
      client,
      workspaceId,
      sessionId,
      stopping,
      targetKey,
      flushDraft,
      targetGeneration,
      targetKeyRef,
      setStopping,
      setError,
      setStopConfirmation,
      setAcceptedControl,
      stopConfirmationReasonRef,
    ],
  );
  const confirmStopBeyondReply = options.confirmStopBeyondReply === true;
  const stop = useCallback(
    async (reason?: string) => await runStop(reason, confirmStopBeyondReply),
    [confirmStopBeyondReply, runStop],
  );
  const confirmStop = useCallback(
    async () => await runStop(stopConfirmationReasonRef.current, false),
    [runStop, stopConfirmationReasonRef],
  );
  const cancelStopConfirmation = useCallback(
    () => setStopConfirmation(null),
    [setStopConfirmation],
  );

  const resume = useCallback(
    async (reason?: string): Promise<void> => {
      const ownedTargetKey = targetKey;
      const ownedGeneration = targetGeneration.current;
      if (!sessionId || resuming || targetKeyRef.current !== ownedTargetKey) return;
      setResuming(true);
      setError(null);
      try {
        const clientEventId = generateClientEventId();
        const effectiveControl = effectiveControlRef.current;
        const result = await replayOutcomeUnknown(() =>
          client.resumeSession(workspaceId, sessionId, {
            clientEventId,
            ...(reason !== undefined ? { reason } : {}),
            ...(effectiveControl?.controlEtag
              ? { expectedControlEtag: effectiveControl.controlEtag }
              : {}),
          }),
        );
        if (
          targetKeyRef.current === ownedTargetKey &&
          targetGeneration.current === ownedGeneration
        ) {
          setAcceptedControl(result.effectiveControl);
        }
      } catch (cause) {
        if (
          targetKeyRef.current === ownedTargetKey &&
          targetGeneration.current === ownedGeneration
        ) {
          setError(markActionFailure(normalizeError(cause)));
        }
      } finally {
        if (
          targetKeyRef.current === ownedTargetKey &&
          targetGeneration.current === ownedGeneration
        ) {
          setResuming(false);
        }
      }
    },
    [
      client,
      workspaceId,
      sessionId,
      resuming,
      targetKey,
      targetGeneration,
      targetKeyRef,
      setResuming,
      setError,
      effectiveControlRef,
      setAcceptedControl,
    ],
  );

  const resumeScope = useCallback(
    async (option: EffectiveControlResumeOption): Promise<void> => {
      const ownedTargetKey = targetKey;
      const ownedGeneration = targetGeneration.current;
      if (!sessionId || resuming || targetKeyRef.current !== ownedTargetKey) return;
      setResuming(true);
      setError(null);
      try {
        if (option.scope === "workspace") {
          const workspaceBlocker = effectiveControlRef.current?.blockers.find(
            (blocker) => blocker.kind === "workspace",
          );
          if (!client.setWorkspaceInferenceState) {
            throw new ComposerWorkspaceControlUnavailableError();
          }
          const clientEventId = generateClientEventId();
          await replayOutcomeUnknown(() =>
            client.setWorkspaceInferenceState!(workspaceId, {
              action: "resume",
              clientEventId,
              ...(workspaceBlocker ? { expectedRevision: workspaceBlocker.revision } : {}),
            }),
          );
        } else if (option.scope === "session" && option.targetId) {
          const target = await client.getQueue(workspaceId, option.targetId);
          if (
            targetKeyRef.current !== ownedTargetKey ||
            targetGeneration.current !== ownedGeneration
          ) {
            return;
          }
          const clientEventId = generateClientEventId();
          await replayOutcomeUnknown(() =>
            client.resumeSession(workspaceId, option.targetId!, {
              clientEventId,
              expectedControlEtag: target.effectiveControl.controlEtag,
            }),
          );
        } else {
          const clientEventId = generateClientEventId();
          const effectiveControl = effectiveControlRef.current;
          const result = await replayOutcomeUnknown(() =>
            client.resumeSession(workspaceId, sessionId, {
              clientEventId,
              ...(effectiveControl?.controlEtag
                ? { expectedControlEtag: effectiveControl.controlEtag }
                : {}),
            }),
          );
          if (
            targetKeyRef.current === ownedTargetKey &&
            targetGeneration.current === ownedGeneration
          ) {
            setAcceptedControl(result.effectiveControl);
          }
        }
      } catch (cause) {
        if (
          targetKeyRef.current === ownedTargetKey &&
          targetGeneration.current === ownedGeneration
        ) {
          setError(markActionFailure(asError(cause)));
        }
      } finally {
        if (
          targetKeyRef.current === ownedTargetKey &&
          targetGeneration.current === ownedGeneration
        ) {
          setResuming(false);
        }
      }
    },
    [
      client,
      resuming,
      sessionId,
      targetKey,
      workspaceId,
      targetGeneration,
      targetKeyRef,
      setResuming,
      setError,
      effectiveControlRef,
      setAcceptedControl,
    ],
  );

  return {
    hasReadyResources,
    hasPendingOperation,
    annotationsComplete,
    pause,
    stop,
    confirmStop,
    cancelStopConfirmation,
    resume,
    resumeScope,
  };
}
