import { PROMPT_CACHE_IDLE_GAP_MS, RECORDING_FRAMES_TOOL_NAME } from "@opengeni/contracts";
import type { HistoryImageNote } from "@opengeni/db";
import {
  historyCallId,
  historyOutputEntries,
  isDirectHistoryImage,
  isHistoryEntryImage,
  isOmittableHistoryItem,
} from "./image-content";

/** Tool-result images a model history always keeps inline: the newest few. */
export const HISTORY_IMAGES_KEPT = 3;

/**
 * Older images are replaced in batches of this many, so the history prefix the
 * provider has cached changes once per batch rather than at every new image.
 * Each batch change makes the provider re-read everything after the first newly
 * omitted image once, so a larger batch spreads that cost over more images.
 */
export const HISTORY_IMAGE_OMISSION_BATCH = 5;

/**
 * Most older tool-result images a history keeps inline while turns follow each
 * other closely. Past it the omission catches up even though the cached prefix
 * is still warm, so a long run of quick turns cannot grow without bound.
 */
export const HISTORY_IMAGES_INLINE_MAX = 20;

/** How many of `total` tool-result images, oldest first, a history omits. */
export function historyImagesToOmit(
  total: number,
  kept: number = HISTORY_IMAGES_KEPT,
  batch: number = HISTORY_IMAGE_OMISSION_BATCH,
): number {
  const keep = Math.max(0, Math.floor(kept));
  const step = Math.max(1, Math.floor(batch));
  if (total <= keep) return 0;
  return Math.floor((total - keep) / step) * step;
}

/** Tool-result images in one history item that {@link omitOlderHistoryImages} can omit. */
export function countOmittableHistoryImages(item: Record<string, unknown>): number {
  if (!isOmittableHistoryItem(item)) return 0;
  if (isDirectHistoryImage(item.output)) return 1;
  let count = 0;
  for (const entry of historyOutputEntries(item) ?? []) if (isHistoryEntryImage(entry)) count += 1;
  return count;
}

export type HistoryImageRow = {
  turnId: string | null;
  createdAt?: Date | null;
  /** Set when a request grew too large (`noteHistoryImages`): these images are already a note. */
  imageNote?: HistoryImageNote | null;
  item: Record<string, unknown>;
};

/** Tool-result images of a stored row that are still sent as images, or left to the turn's rule. */
export function countShownHistoryImages(row: HistoryImageRow): number {
  return row.imageNote ? 0 : countOmittableHistoryImages(row.item);
}

/** Which tool-result images a model history sends as a note. */
export type HistoryImageOmission = {
  /** Oldest images without a stored note to omit, from {@link historyImagesToOmitForTurn}. */
  omit: number;
  /** Stored notes by call id. */
  notes: ReadonlyMap<string, HistoryImageNote>;
};

/** The omission every request of a turn applies, read from the stored rows alone. */
export function historyImageOmission(
  rows: readonly HistoryImageRow[],
  activeTurnId?: string | null,
): HistoryImageOmission {
  const notes = new Map<string, HistoryImageNote>();
  for (const { item, imageNote } of rows) {
    const callId = imageNote ? historyCallId(item) : null;
    if (callId) notes.set(callId, imageNote!);
  }
  return { omit: historyImagesToOmitForTurn(rows, undefined, activeTurnId), notes };
}

/**
 * How many of the oldest tool-result images a turn's model history omits,
 * decided from the stored rows so every request of every later turn
 * reproduces the same answer.
 *
 * Omitting another batch rewrites the history from the first newly omitted
 * image, so the provider re-reads everything after it. Doing that at the
 * start of a turn that follows the previous one closely throws away a warm
 * cache, so the omission only grows at a turn that starts after the cache may
 * have expired (PROMPT_CACHE_IDLE_GAP_MS since the previous row), or once more
 * than HISTORY_IMAGES_INLINE_MAX images would stay inline. Rows without a
 * timestamp never start a cold turn. A message added to a running turn
 * (`add_or_send`) is stored under its own turn inside that turn's rows; it
 * starts no turn, so the running turn's later requests keep their prefix:
 * nothing after `activeTurnId`'s first row starts one, and later a turn
 * whose first row sits inside an earlier turn's rows starts none either.
 * Images with a stored note are gone already and are not counted.
 */
export function historyImagesToOmitForTurn(
  rows: readonly HistoryImageRow[],
  idleGapMs: number = PROMPT_CACHE_IDLE_GAP_MS,
  activeTurnId?: string | null,
): number {
  // A turn starts when its earliest row was written: rows stored later in the
  // turn may sit before its first message.
  const turnStart = new Map<string, number>();
  const lastIndex = new Map<string, number>();
  for (const [index, row] of rows.entries()) {
    if (row.turnId) lastIndex.set(row.turnId, index);
    const at = row.createdAt?.getTime();
    if (!row.turnId || at === undefined || !Number.isFinite(at)) continue;
    const known = turnStart.get(row.turnId);
    if (known === undefined || at < known) turnStart.set(row.turnId, at);
  }
  const seen = new Set<string>();
  let omit = 0;
  let images = 0;
  let lastAt: number | undefined;
  // The last row index of every turn seen so far: a new turn whose first row
  // sits before it is nested inside a turn that is still going.
  let openUntil = -1;
  const activeStart = activeTurnId ? rows.findIndex((row) => row.turnId === activeTurnId) : -1;
  for (const [index, row] of rows.entries()) {
    if (row.turnId && !seen.has(row.turnId)) {
      seen.add(row.turnId);
      if (index > openUntil && (activeStart === -1 || index <= activeStart)) {
        const start = turnStart.get(row.turnId);
        if (start !== undefined && lastAt !== undefined && start - lastAt >= idleGapMs) {
          omit = Math.max(omit, historyImagesToOmit(images));
        }
        if (images - omit > HISTORY_IMAGES_INLINE_MAX) omit = historyImagesToOmit(images);
      }
      openUntil = Math.max(openUntil, lastIndex.get(row.turnId) ?? index);
    }
    images += countShownHistoryImages(row);
    const at = row.createdAt?.getTime();
    if (at !== undefined && Number.isFinite(at) && (lastAt === undefined || at > lastAt)) {
      lastAt = at;
    }
  }
  return Math.min(omit, images);
}

/**
 * The model's copy of a history with older tool-result images replaced by a
 * short note saying how to see them again. `omit` is how many of the oldest
 * images go (see {@link historyImagesToOmitForTurn}), never leaving fewer than
 * `kept`; without it the history keeps between `kept` and `kept + batch - 1`
 * of its newest images and omits the rest in whole batches. Prepared once at
 * the start of each turn attempt, so every model call of a turn sees the same
 * prefix, and the omitted set only grows, which keeps the provider's prompt
 * cache valid between omission batches. `notes` are results whose images a
 * size recovery already replaced; they are not counted. Retained markers and inline images are
 * both counted; user attachments and native `computer_call_result`
 * screenshots are not touched (Opengeni's own browser and computer tool
 * screenshots are function results and are omitted like any other). Stored
 * history is never rewritten; omitted images are not read from storage.
 */
export function omitOlderHistoryImages(
  history: Array<Record<string, unknown>>,
  options: {
    omit?: number | undefined;
    notes?: ReadonlyMap<string, HistoryImageNote>;
    kept?: number;
    batch?: number;
  } = {},
): Array<Record<string, unknown>> {
  const kept = options.kept ?? HISTORY_IMAGES_KEPT;
  const isOmittable = isOmittableHistoryItem;
  const directImage = isDirectHistoryImage;
  const entryImage = isHistoryEntryImage;
  let total = 0;
  const storedNote = (item: Record<string, unknown>) => {
    const callId = options.notes?.size ? historyCallId(item) : null;
    return callId ? options.notes!.get(callId) : undefined;
  };
  let noted = false;
  for (const item of history) {
    const images = countOmittableHistoryImages(item);
    if (images > 0 && storedNote(item)) noted = true;
    else total += images;
  }
  let remaining =
    options.omit === undefined
      ? historyImagesToOmit(total, kept, options.batch ?? HISTORY_IMAGE_OMISSION_BATCH)
      : Math.min(Math.max(0, Math.floor(options.omit)), Math.max(0, total - Math.max(0, kept)));
  if (!(remaining > 0) && !noted) return history;
  const calls = new Map<string, { name: string; args: unknown }>();
  const parseArgs = (args: unknown) => {
    if (typeof args !== "string") return args;
    try {
      return JSON.parse(args) as unknown;
    } catch {
      return null;
    }
  };
  for (const item of history) {
    const callId = historyCallId(item);
    if (callId && item.type === "function_call" && typeof item.name === "string") {
      calls.set(callId, { name: item.name, args: parseArgs(item.arguments) });
    }
  }
  const note = (callId: string | null, stored: HistoryImageNote | undefined) => {
    const call = callId ? calls.get(callId) : undefined;
    return stored === "too_large" ? tooLargeHistoryImageNote(call) : omittedHistoryImageNote(call);
  };
  return history.map((item) => {
    if (!isOmittable(item)) return item;
    const stored = storedNote(item);
    if (remaining === 0 && !stored) return item;
    const callId = historyCallId(item);
    if (directImage(item.output)) {
      if (!stored) remaining -= 1;
      return { ...item, output: note(callId, stored) };
    }
    const entries = historyOutputEntries(item);
    if (!entries) return item;
    let changed = false;
    // One note per result: the first omitted image becomes the note and any
    // further omitted image of the same result is dropped.
    const output = entries.flatMap((entry) => {
      if ((remaining === 0 && !stored) || !entryImage(entry)) return [entry];
      if (!stored) remaining -= 1;
      if (changed) return [];
      changed = true;
      return [{ type: "input_text", text: note(callId, stored) }];
    });
    if (!changed) return item;
    return {
      ...item,
      output: Array.isArray(item.output)
        ? output
        : { ...(item.output as Record<string, unknown>), content: output },
    };
  });
}

const OMITTED_IMAGE_PREFIX = "[An earlier image was omitted from the conversation to save context.";

// Other tools may act (click, type, open) as well as capture, so the note
// never suggests repeating the call.
const OMITTED_IMAGE_NOTE = `${OMITTED_IMAGE_PREFIX} If you need the current state, take a fresh screenshot or observation instead of repeating an action.]`;

// The model never saw these, and what filled the request may be this step's
// images or older content, so the note says only that it was too large.
const NOT_SHOWN_IMAGE_PREFIX =
  "[The image content of this result was not shown: the request was too large.";
const NOT_SHOWN_IMAGE_NOTE = `${NOT_SHOWN_IMAGE_PREFIX} If you still need it, get it in a later step without repeating an action.]`;

type HistoryCall = { name: string; args: unknown };

/** The path of a `view_image` call, short enough to repeat in a note. */
function viewedImagePath(call: HistoryCall | undefined): string | null {
  if (call?.name !== "view_image") return null;
  if (!call.args || typeof call.args !== "object" || Array.isArray(call.args)) return null;
  const { path } = call.args as Record<string, unknown>;
  return typeof path === "string" && path.length > 0 && path.length <= 1024 ? path : null;
}

function tooLargeHistoryImageNote(call: HistoryCall | undefined): string {
  const frames = recordingFramesCall(call);
  if (frames !== null)
    return `${NOT_SHOWN_IMAGE_PREFIX} To see these frames, call ${frames} in a later step.]`;
  const path = viewedImagePath(call);
  if (path !== null)
    return `${NOT_SHOWN_IMAGE_PREFIX} To see it, call view_image with path ${JSON.stringify(path)} in a later step; it shows the file as it is now.]`;
  return NOT_SHOWN_IMAGE_NOTE;
}

function omittedHistoryImageNote(call: HistoryCall | undefined): string {
  const frames = recordingFramesCall(call);
  if (frames !== null) return `${OMITTED_IMAGE_PREFIX} To see these frames again, call ${frames}.]`;
  const path = viewedImagePath(call);
  if (path !== null) {
    return `${OMITTED_IMAGE_PREFIX} To see it again, call view_image with path ${JSON.stringify(path)}; it shows the file as it is now.]`;
  }
  return OMITTED_IMAGE_NOTE;
}

/** A `recording_frames` call as a note repeats it, or null when it is another tool or too long. */
function recordingFramesCall(call: HistoryCall | undefined): string | null {
  const recordingArgs = call ? recordingFramesCallArguments(call) : null;
  if (recordingArgs === null) return null;
  const args = JSON.stringify(recordingArgs);
  return args.length <= 1024 ? `${RECORDING_FRAMES_TOOL_NAME} with ${args}` : null;
}

/** The arguments of a `recording_frames` call, made directly or through `tool_invoke`. */
function recordingFramesCallArguments(call: { name: string; args: unknown }): unknown {
  if (call.name === RECORDING_FRAMES_TOOL_NAME) return call.args ?? null;
  if (call.name !== "tool_invoke") return null;
  const args = call.args;
  if (!args || typeof args !== "object" || Array.isArray(args)) return null;
  const record = args as Record<string, unknown>;
  return record.name === RECORDING_FRAMES_TOOL_NAME ? (record.arguments ?? null) : null;
}
