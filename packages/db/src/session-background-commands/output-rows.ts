export type CommandOutputRow = {
  sequence: number;
  payload: unknown;
  payloadCodecVersion: number | null;
};

/** One command's retained output rows, wherever they are. */
export type CommandOutputRows = {
  /** The first rows from a sequence on, one more than `limit` if there are more. */
  page: (fromSequence: number, limit: number) => Promise<CommandOutputRow[]>;
  /** The newest rows down to a sequence, newest first, one more than `limit` if there are more. */
  tail: (fromSequence: number, limit: number) => Promise<CommandOutputRow[]>;
  /** How many lie strictly between two sequences; counts no further than `limit`. */
  between: (afterSequence: number, beforeSequence: number, limit?: number) => Promise<number>;
};
