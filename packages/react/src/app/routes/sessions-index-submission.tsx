import type { NewSessionDraftEditable } from "../lib/use-new-session-draft";

/** Persist exactly the message/options create will submit, without changing the visible editor. */
export function newSessionCreateSnapshot(
  visible: NewSessionDraftEditable,
  initialMessage: string,
  policy: Pick<NewSessionDraftEditable, "model" | "reasoningEffort" | "latencyMode">,
): NewSessionDraftEditable {
  return structuredClone({ ...visible, ...policy, text: initialMessage });
}

export type CreatedSessionRouteAuthority = Readonly<{
  sessionId: string;
  /** Null once draft settlement is durable; navigation may still need retrying. */
  settleDraft: (() => Promise<boolean>) | null;
  /**
   * True when nothing on this page changed since Send, so settling the draft
   * has nothing here to keep: the chat opens first and the draft settles
   * behind it.
   */
  settlesAfterOpening?: (() => boolean) | undefined;
}>;

type CreatedSessionRouteAttempt = Readonly<{
  sessionId: string;
  /**
   * Reconcile the draft consumed by this create. A conflict is recoverable and
   * must not discard the durable authority of the already-created session.
   */
  settleDraft: () => Promise<boolean>;
  settlesAfterOpening?: (() => boolean) | undefined;
}>;

export type RunNewSessionRouteSubmissionOptions = {
  authority: CreatedSessionRouteAuthority | null;
  create: () => Promise<CreatedSessionRouteAttempt | null>;
  navigate: (sessionId: string) => Promise<void>;
  onAuthorityChange: (authority: CreatedSessionRouteAuthority | null) => void;
};

/**
 * Owns the post-create boundary for the sessions-index route.
 *
 * Session creation is the authoritative commit. Once it succeeds, retain its
 * exact ID until navigation succeeds. Draft settlement remains attached to that
 * authority until it is durable; a later retry must settle, then navigate to the
 * same session rather than issuing another create with a fresh idempotency key.
 * When nothing on the page changed since Send, the chat opens first and the
 * draft settles behind it, so opening never waits on that read.
 */
export async function runNewSessionRouteSubmission(
  options: RunNewSessionRouteSubmissionOptions,
): Promise<boolean> {
  let authority = options.authority;
  if (!authority) {
    const created = await options.create();
    if (!created) return false;
    authority = created;
    options.onAuthorityChange(authority);
  }

  if (authority.settleDraft && authority.settlesAfterOpening?.()) {
    const settleDraft = authority.settleDraft;
    await options.navigate(authority.sessionId);
    options.onAuthorityChange(null);
    // The server already consumed the draft with the create. This only brings
    // the page's own copy in step; the next visit reads the saved draft.
    void settleDraft().catch(() => false);
    return true;
  }

  if (authority.settleDraft) {
    if (!(await authority.settleDraft())) return false;
    authority = { sessionId: authority.sessionId, settleDraft: null };
    options.onAuthorityChange(authority);
  }

  await options.navigate(authority.sessionId);
  options.onAuthorityChange(null);
  return true;
}
