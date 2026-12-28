import type { DraftTimelineAnnotation, LatencyMode, ReasoningEffort } from "@opengeni/sdk";
import { useCallback } from "react";
import type { DraftLoading } from "./draft-loading";
import { mergeResources, pickedPolicy } from "./draft-payload";
import type { ComposerFields } from "./fields";
import { hasHostDraftContent, resolveSendExtras } from "./send-input";
import type { ComposerSettings } from "./settings";
import { updatePendingComposerShadow } from "./stored-operations";
import type { ComposerPolicy } from "./types";

/** Editing the text, its annotations and the model choice. */
export function useComposerEditing({
  fields,
  settings,
  loading,
  targetKey,
  pendingOperationKey,
}: {
  fields: ComposerFields;
  settings: ComposerSettings;
  loading: DraftLoading;
  targetKey: string;
  pendingOperationKey: string | null;
}) {
  const {
    setValue,
    setAnnotations,
    setAnnotationReviewTargetId,
    setPolicy,
    setRestoredResources,
    pendingOperationRef,
    valueRef,
    dictationIdsRef,
    annotationsRef,
    policyRef,
    policyPickedRef,
    setPolicyPicked,
    draftRef,
    restoredResourcesRef,
    localEditRevision,
    savePickPromptlyRef,
  } = fields;
  const { sendExtrasRef } = settings;
  const { targetKeyRef, setOptimisticDraftShadow } = loading;

  const updateValue = useCallback(
    (next: string) => {
      if (targetKeyRef.current !== targetKey) return;
      localEditRevision.current += 1;
      valueRef.current = next;
      // Text dictated and then cleared away is not what the next message says.
      if (!next.trim()) dictationIdsRef.current = [];
      pendingOperationRef.current = updatePendingComposerShadow(
        pendingOperationKey,
        pendingOperationRef.current,
        {
          text: next,
          resources: mergeResources(
            restoredResourcesRef.current,
            resolveSendExtras(sendExtrasRef.current).resources ?? [],
          ),
          annotations: annotationsRef.current,
          policy: pickedPolicy(policyPickedRef, policyRef),
        },
      );
      setOptimisticDraftShadow({
        text: next,
        resources: mergeResources(
          restoredResourcesRef.current,
          resolveSendExtras(sendExtrasRef.current).resources ?? [],
        ),
        annotations: annotationsRef.current,
        policy: pickedPolicy(policyPickedRef, policyRef),
      });
      setValue(next);
    },
    [
      pendingOperationKey,
      setOptimisticDraftShadow,
      targetKey,
      targetKeyRef,
      localEditRevision,
      valueRef,
      dictationIdsRef,
      pendingOperationRef,
      restoredResourcesRef,
      sendExtrasRef,
      annotationsRef,
      policyPickedRef,
      policyRef,
      setValue,
    ],
  );

  const updateAnnotations = useCallback(
    (next: DraftTimelineAnnotation[], reviewTargetId: string | null = null) => {
      if (targetKeyRef.current !== targetKey) return;
      localEditRevision.current += 1;
      annotationsRef.current = next;
      pendingOperationRef.current = updatePendingComposerShadow(
        pendingOperationKey,
        pendingOperationRef.current,
        {
          text: valueRef.current,
          resources: mergeResources(
            restoredResourcesRef.current,
            resolveSendExtras(sendExtrasRef.current).resources ?? [],
          ),
          annotations: next,
          policy: pickedPolicy(policyPickedRef, policyRef),
        },
      );
      setOptimisticDraftShadow({
        text: valueRef.current,
        resources: mergeResources(
          restoredResourcesRef.current,
          resolveSendExtras(sendExtrasRef.current).resources ?? [],
        ),
        annotations: next,
        policy: pickedPolicy(policyPickedRef, policyRef),
      });
      setAnnotations(next);
      setAnnotationReviewTargetId(reviewTargetId);
    },
    [
      pendingOperationKey,
      setOptimisticDraftShadow,
      targetKey,
      targetKeyRef,
      localEditRevision,
      annotationsRef,
      pendingOperationRef,
      valueRef,
      restoredResourcesRef,
      sendExtrasRef,
      policyPickedRef,
      policyRef,
      setAnnotations,
      setAnnotationReviewTargetId,
    ],
  );

  const addAnnotation = useCallback(
    (annotation: DraftTimelineAnnotation) => {
      const next = [...annotationsRef.current, annotation];
      updateAnnotations(next, annotation.id);
    },
    [updateAnnotations, annotationsRef],
  );

  const updateAnnotation = useCallback(
    (id: string, note: string) => {
      updateAnnotations(
        annotationsRef.current.map((annotation) =>
          annotation.id === id ? { ...annotation, note } : annotation,
        ),
      );
    },
    [updateAnnotations, annotationsRef],
  );

  const removeAnnotation = useCallback(
    (id: string) => {
      updateAnnotations(annotationsRef.current.filter((annotation) => annotation.id !== id));
    },
    [updateAnnotations, annotationsRef],
  );

  const clearAnnotationReviewTarget = useCallback(() => {
    setAnnotationReviewTargetId(null);
  }, [setAnnotationReviewTargetId]);

  const requestAnnotationReview = useCallback(
    (id?: string) => {
      const current = annotationsRef.current;
      if (current.length === 0) {
        setAnnotationReviewTargetId(null);
        return;
      }
      if (id && current.some((annotation) => annotation.id === id)) {
        setAnnotationReviewTargetId(id);
        return;
      }
      const incomplete = current.find((annotation) => annotation.note.trim().length === 0);
      setAnnotationReviewTargetId(incomplete?.id ?? current[0]!.id);
    },
    [annotationsRef, setAnnotationReviewTargetId],
  );

  const updatePolicy = useCallback(
    (next: ComposerPolicy): void => {
      if (targetKeyRef.current !== targetKey) return;
      localEditRevision.current += 1;
      policyRef.current = next;
      policyPickedRef.current = true;
      savePickPromptlyRef.current = true;
      setPolicyPicked(policyPickedRef.current);
      const shadow = {
        text: valueRef.current,
        resources: mergeResources(
          restoredResourcesRef.current,
          resolveSendExtras(sendExtrasRef.current).resources ?? [],
        ),
        annotations: annotationsRef.current,
        policy: next,
      };
      pendingOperationRef.current = updatePendingComposerShadow(
        pendingOperationKey,
        pendingOperationRef.current,
        shadow,
      );
      setOptimisticDraftShadow(shadow);
      setPolicy(next);
    },
    [
      pendingOperationKey,
      setOptimisticDraftShadow,
      targetKey,
      targetKeyRef,
      localEditRevision,
      policyRef,
      policyPickedRef,
      savePickPromptlyRef,
      setPolicyPicked,
      valueRef,
      restoredResourcesRef,
      sendExtrasRef,
      annotationsRef,
      pendingOperationRef,
      setPolicy,
    ],
  );

  const updateModel = useCallback(
    (model: string): void => {
      const current = policyRef.current;
      if (current) updatePolicy({ ...current, model });
    },
    [updatePolicy, policyRef],
  );

  const updateReasoningEffort = useCallback(
    (reasoningEffort: ReasoningEffort): void => {
      const current = policyRef.current;
      if (current) updatePolicy({ ...current, reasoningEffort });
    },
    [updatePolicy, policyRef],
  );

  const updateLatencyMode = useCallback(
    (latencyMode: LatencyMode): void => {
      const current = policyRef.current;
      if (current) updatePolicy({ ...current, latencyMode });
    },
    [updatePolicy, policyRef],
  );

  const removeRestoredResource = useCallback(
    (index: number) => {
      if (targetKeyRef.current !== targetKey) return;
      localEditRevision.current += 1;
      const next = restoredResourcesRef.current.filter((_, candidate) => candidate !== index);
      restoredResourcesRef.current = next;
      pendingOperationRef.current = updatePendingComposerShadow(
        pendingOperationKey,
        pendingOperationRef.current,
        {
          text: valueRef.current,
          resources: mergeResources(next, resolveSendExtras(sendExtrasRef.current).resources ?? []),
          annotations: annotationsRef.current,
          policy: pickedPolicy(policyPickedRef, policyRef),
        },
      );
      setOptimisticDraftShadow({
        text: valueRef.current,
        resources: mergeResources(next, resolveSendExtras(sendExtrasRef.current).resources ?? []),
        annotations: annotationsRef.current,
        policy: pickedPolicy(policyPickedRef, policyRef),
      });
      setRestoredResources(next);
    },
    [
      pendingOperationKey,
      setOptimisticDraftShadow,
      targetKey,
      targetKeyRef,
      localEditRevision,
      restoredResourcesRef,
      pendingOperationRef,
      valueRef,
      sendExtrasRef,
      annotationsRef,
      policyPickedRef,
      policyRef,
      setRestoredResources,
    ],
  );

  const hasDraftContent = useCallback((): boolean => {
    const current = draftRef.current;
    const extras = resolveSendExtras(sendExtrasRef.current);
    return (
      valueRef.current.length > 0 ||
      annotationsRef.current.length > 0 ||
      restoredResourcesRef.current.length > 0 ||
      hasHostDraftContent(extras) ||
      (current?.sourceTurnId !== null && current?.sourceTurnId !== undefined)
    );
  }, [draftRef, sendExtrasRef, valueRef, annotationsRef, restoredResourcesRef]);

  return {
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
  };
}
