import { MaxTurnsExceededError } from "@openai/agents";

/**
 * Whether the agents SDK stopped at its per-segment turn cap. The cap is a
 * pacing valve, not a session failure: callers end the segment gracefully
 * (idle) so an active goal's continuation loop -- or a follow-up user message
 * -- resumes the work from the durable history.
 */
export function isMaxTurnsExceeded(error: unknown): boolean {
  return error instanceof MaxTurnsExceededError;
}
