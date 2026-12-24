/**
 * How one indexing request waits while other files are being read. An attempt
 * waits only so long; then the request goes back in line and holds no worker:
 * the attempt starts the next round as a delayed run of the same workflow, with
 * this in its input. The workflow itself knows nothing of it, so workers of an
 * earlier release can run any round. They ignore the wait and read the document.
 */
export type DocumentIndexWait = {
  /** How often this request went back in line. */
  round: number;
  /** Reads earlier rounds started and lost, for example with their worker. */
  reads: number;
  /** The file ran out of the ordinary share of memory: start with the large one. */
  large: boolean;
};

export const FIRST_DOCUMENT_INDEX_WAIT: DocumentIndexWait = { round: 0, reads: 0, large: false };

/** Well over a day in line. After that the document fails and asks for a new try. */
export const DOCUMENT_INDEX_LAST_ROUND = 500;

const FIRST_DELAY_MS = 10_000;
const MAX_DELAY_MS = 5 * 60_000;

/** Grows with each round; `random` (0 to 1) spreads out files that came together. */
export function documentIndexDelayMs(round: number, random: number): number {
  return Math.round(Math.min(MAX_DELAY_MS, FIRST_DELAY_MS * (round + 1)) * (0.75 + random / 2));
}

/** One id per request and round, so a repeated attempt never starts a round twice. */
export function documentIndexRoundWorkflowId(workflowId: string, round: number): string {
  const first = workflowId.replace(/:round-\d+$/, "");
  return round > 0 ? `${first}:round-${round}` : first;
}
