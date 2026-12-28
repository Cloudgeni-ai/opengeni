import {
  type ComposerDraft,
  DEFAULT_FILE_RESOURCE_MOUNT_ROOT,
  type DraftTimelineAnnotation,
  type OpenGeniApiError,
  type ResourceRef,
  type SaveComposerDraftRequest,
  type SessionEvent,
} from "@opengeni/sdk";
import type { ComposerPolicy } from "./types";

/** Events that can atomically replace or clear this subject's durable draft. */
export function isComposerDraftEvent(event: Pick<SessionEvent, "type">): boolean {
  return (
    event.type === "user.message" ||
    event.type === "session.queue.changed" ||
    // A following draft shows the chat's settings, which this event changes.
    event.type === "session.model_settings.updated"
  );
}

export function promptRoutingFromAcceptedEvent(
  event: SessionEvent | null,
): "accepted_for_execution" | "queued_for_execution" | "accepted_for_steering" | null {
  if (
    typeof event?.payload !== "object" ||
    event.payload === null ||
    Array.isArray(event.payload)
  ) {
    return null;
  }
  const routing = (event.payload as Record<string, unknown>).routing;
  return routing === "accepted_for_execution" ||
    routing === "queued_for_execution" ||
    routing === "accepted_for_steering"
    ? routing
    : null;
}

export function isDraftConflictError(error: Error): boolean {
  const apiError = error as Partial<OpenGeniApiError>;
  return (
    apiError.status === 409 && apiError.outcomeUnknown !== true && apiError.code === "DRAFT_CHANGED"
  );
}

export function draftPayload(draft: ComposerDraft): SaveComposerDraftRequest {
  return {
    expectedRevision: draft.revision,
    text: draft.text,
    resources: draft.resources,
    annotations: draft.annotations ?? [],
    // A draft that follows the chat's settings is saved without them.
    ...(draft.policyFollowsSession
      ? {}
      : {
          model: draft.model,
          reasoningEffort: draft.reasoningEffort,
          latencyMode: draft.latencyMode,
        }),
  };
}

export function policyFromDraft(draft: ComposerDraft): ComposerPolicy {
  return {
    model: draft.model,
    reasoningEffort: draft.reasoningEffort,
    latencyMode: draft.latencyMode,
  };
}

/** The person's pick to send or save, or undefined while following the chat. */
export function pickedPolicy(
  picked: { current: boolean },
  policy: { current: ComposerPolicy | null },
): ComposerPolicy | undefined {
  return picked.current ? (policy.current ?? undefined) : undefined;
}

export function samePolicy(a: ComposerPolicy | null, b: ComposerPolicy): boolean {
  return (
    a !== null &&
    a.model === b.model &&
    a.reasoningEffort === b.reasoningEffort &&
    a.latencyMode === b.latencyMode
  );
}

export function composerDraftPayload(
  base: ComposerDraft,
  text: string,
  restoredResources: ResourceRef[],
  annotations: DraftTimelineAnnotation[],
  /** Undefined while the draft follows the chat's settings. */
  policy: ComposerPolicy | undefined,
  additionalResources: ResourceRef[],
): SaveComposerDraftRequest {
  return {
    expectedRevision: base.revision,
    text,
    resources: mergeResources(restoredResources, additionalResources),
    annotations,
    ...(policy
      ? {
          model: policy.model,
          reasoningEffort: policy.reasoningEffort,
          latencyMode: policy.latencyMode,
        }
      : {}),
  };
}

export function draftSignature(payload: SaveComposerDraftRequest): string {
  const { expectedRevision: _revision, ...content } = payload;
  return JSON.stringify(content);
}

/** Whether `payload` carries a model, effort or speed pick `saved` does not hold. */
export function pickNotSaved(
  payload: SaveComposerDraftRequest,
  saved: ComposerDraft | null,
): boolean {
  if (payload.model === undefined) return false;
  return (
    !saved ||
    saved.policyFollowsSession ||
    saved.model !== payload.model ||
    saved.reasoningEffort !== payload.reasoningEffort ||
    saved.latencyMode !== payload.latencyMode
  );
}

/** Whether a draft holds anything to show in the composer. */
export function composerDraftHasContent(draft: ComposerDraft): boolean {
  return (
    draft.text.length > 0 ||
    (draft.annotations ?? []).length > 0 ||
    draft.resources.length > 0 ||
    draft.sourceTurnId !== null
  );
}

/** Draft content as the server stores it, for comparing a save with a read. */
export function draftContentKey(payload: SaveComposerDraftRequest): string {
  const { expectedRevision: _revision, resources, ...content } = payload;
  return JSON.stringify({ ...content, resources: resources.map(resourceIdentity) });
}

function resourceIdentity(resource: ResourceRef): string {
  // Reconnect reconciliation can restore the canonical server form while
  // the still-mounted upload card supplies the same ready file without its
  // default mount. Treat those two wire shapes as one selected attachment.
  return resource.kind === "file"
    ? `file:${resource.fileId}\u0000${resource.mountPath ?? `${DEFAULT_FILE_RESOURCE_MOUNT_ROOT}/${resource.fileId}`}`
    : JSON.stringify(resource);
}

export function mergeResources(base: ResourceRef[], additions: ResourceRef[]): ResourceRef[] {
  const seen = new Set<string>();
  return [...base, ...additions].filter((resource) => {
    // Preserving the first representation keeps custom mounts and ordering
    // intact while preventing the draft and command paths from seeing
    // different duplicate counts after server normalization.
    const key = resourceIdentity(resource);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}
