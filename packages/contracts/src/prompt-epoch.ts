/**
 * Prompt epochs (see `docs/prompt-epochs.md`).
 *
 * A session keeps the exact system prompt and tool descriptions its first
 * request of an epoch sent, until an event that already loses the prompt
 * cache starts the next epoch: the session's creation, a compaction or
 * context clear (a new live history), or a model switch.
 */

/**
 * How durable history is projected into model input. An epoch records the
 * revision its requests used and keeps it for its whole life, so a later
 * release that projects history differently reaches a session only at its
 * next epoch and never rewrites what earlier requests of the epoch sent.
 *
 * Revision 1 is the projection every session used when epochs were
 * introduced. Revision 2 replays a tool output at the model's own output
 * limit, where revision 1 cut it again at the default limit. A change to how an already-sent item is projected must add a
 * revision here and apply only from it (`historyProjectionRevisionAtLeast`);
 * `apps/worker/test/history-projection-revision.test.ts` pins them.
 */
export const CURRENT_HISTORY_PROJECTION_REVISION = 2;

/** Whether an epoch on `revision` projects history with the behaviour added in `since`. */
export function historyProjectionRevisionAtLeast(revision: number, since: number): boolean {
  return revision >= since;
}

/**
 * The model a prompt epoch belongs to. A different provider, upstream model
 * or wire protocol is a model switch: its requests share no prompt cache with
 * the previous model, so it starts (or returns to) its own epoch.
 */
export function promptEpochModelKey(policy: {
  providerId: string;
  upstreamModelId: string;
  wireApi: string;
}): string {
  return JSON.stringify([policy.providerId, policy.upstreamModelId, policy.wireApi]);
}
