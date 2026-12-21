/**
 * Run credentials for a session's background commands after their turn (see
 * docs/credentials.md, "Cloud identities"). A new workflow and activity type
 * gets its own queue, so workers built before it never receive its work.
 */
const QUEUE_SUFFIX = "-background-credentials-v1";

export function backgroundCommandCredentialsTaskQueue(base: string): string {
  return base.endsWith(QUEUE_SUFFIX) ? base : `${base}${QUEUE_SUFFIX}`;
}

/**
 * A box that stays unreachable this many renewals in a row is given up (its
 * tokens expire within the hour); a failed renewal is tried again after this.
 */
export const BACKGROUND_CREDENTIAL_RENEWAL_MAX_FAILURES = 20;
export const BACKGROUND_CREDENTIAL_RENEWAL_FAILURE_RETRY_MS = 60_000;

/** One renewal per attempt: a later attempt's handoff is its own workflow. */
export function backgroundCommandCredentialsWorkflowId(
  sessionId: string,
  attemptId: string,
): string {
  return `background-command-credentials:${sessionId}:${attemptId}`;
}

/** The exact attempt generation and box whose background commands keep credentials. */
export type BackgroundCommandCredentialsTarget = {
  accountId: string;
  workspaceId: string;
  sessionId: string;
  turnId: string;
  attemptId: string;
  executionGeneration: number;
  sandboxGroupId: string;
  leaseEpoch: number;
  providerInstanceId: string;
  providerBackend: string;
};

/** Durable renewal state. Never holds credential material. */
export type BackgroundCommandCredentialsState = {
  target: BackgroundCommandCredentialsTarget;
  /** ISO time the identities are renewed next. */
  renewAt: string;
  /**
   * ISO time the files on the box stop being usable, if they hold any: the
   * earliest of `cloudsUsableUntil`.
   */
  usableUntil: string | null;
  /**
   * Each cloud's own cutoff. Absent in state written before it existed:
   * `usableUntil` for every cloud.
   */
  cloudsUsableUntil?: { azure?: string; gcp?: string };
  /** The clouds whose files are on the box. */
  clouds: Array<"azure" | "gcp">;
  /**
   * The identity binding (identity and the principal it names) each cloud's
   * files come from; renewal stays on these. Absent in state written before
   * it existed: the session's current ones.
   */
  identities?: { azure?: string; gcp?: string };
};

export type BackgroundCommandCredentialsStep =
  | { action: "continue"; state: BackgroundCommandCredentialsState; sleepMs: number }
  | { action: "stop"; reason: string };
