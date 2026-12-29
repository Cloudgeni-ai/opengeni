import type { DraftTimelineAnnotation, ResourceRef } from "@opengeni/sdk";
import { cloneAnnotations } from "./stored-operations";
import type { ComposerPolicy } from "./types";

/** Unsent local content handed off from a new-conversation composer. */
export type InitialComposerDraft = {
  text: string;
  resources?: ResourceRef[] | undefined;
  annotations?: DraftTimelineAnnotation[] | undefined;
  policy?: ComposerPolicy | undefined;
};

export type ComposerDraftShadow = {
  text: string;
  resources: ResourceRef[];
  annotations: DraftTimelineAnnotation[];
  policy?: ComposerPolicy | undefined;
};

export function initialComposerShadow(
  seed: InitialComposerDraft | undefined,
): ComposerDraftShadow | undefined {
  if (!seed || (!seed.text && !seed.resources?.length && !seed.annotations?.length && !seed.policy))
    return undefined;
  return {
    text: seed.text,
    resources: [...(seed.resources ?? [])],
    annotations: cloneAnnotations(seed.annotations ?? []),
    ...(seed.policy ? { policy: { ...seed.policy } } : {}),
  };
}

export type ContextSnapshot = {
  // Even a fallback to the base input needs confirmation. Edit restores the
  // original selection, not the completed context from an earlier submission.
  contextSnapshot?: { selection?: string | undefined } | undefined;
};
