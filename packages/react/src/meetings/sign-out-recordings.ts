/**
 * Recordings a person leaves on this device when they sign out (CASA 6.6.1).
 *
 * Meeting and dictation audio waits in the browser's `opengeni-recordings`
 * IndexedDB store until the server has it. Signing out first asks whether to
 * wait for that upload or discard it; once a sign-out goes ahead, nothing of
 * that person's stays here. Where nobody can be asked (another tab or the
 * server signed them out), it is discarded.
 *
 * Light on purpose: the recordings code loads only when this browser holds
 * recordings at all.
 */
import type { RecordingChunkStore } from "@opengeni/sdk/recordings";

const RECORDING_DATABASE = "opengeni-recordings";

/** A store that doesn't answer for this long counts as one that can't be read. */
const READ_MILLISECONDS = 10_000;

/** What the person chose: keep signed in while the upload finishes, or discard and sign out. */
export type SignOutRecordingsChoice = "wait" | "discard";

/** Asks the person; `recordings` is how many this device still holds for them. */
export type SignOutRecordingsPrompt = (request: {
  recordings: number;
  /**
   * The audio stored on this device can't be read now, so there may be
   * recordings that aren't uploaded; `recordings` is then 0.
   */
  unreadable?: boolean;
}) => Promise<SignOutRecordingsChoice>;

/** A capture going on in this tab, which discarding stops first. */
export type LiveRecordingCapture = {
  /** Who records; null when the host gave no owner. */
  ownerId: string | null;
  /** Stop capturing and throw the recording away. */
  discard: () => Promise<void>;
};

let prompt: SignOutRecordingsPrompt | null = null;
const captures = new Set<LiveRecordingCapture>();

/** Show the sign-out question with this prompt; returns the unregister function. */
export function setSignOutRecordingsPrompt(next: SignOutRecordingsPrompt): () => void {
  prompt = next;
  return () => {
    if (prompt === next) prompt = null;
  };
}

/** Tell sign-out about a capture in progress; returns the unregister function. */
export function registerLiveRecordingCapture(capture: LiveRecordingCapture): () => void {
  captures.add(capture);
  return () => {
    captures.delete(capture);
  };
}

/** The person's own key for their recordings: their sign-in email, compared without case. */
export function recordingOwnerKey(email: string | null | undefined): string | null {
  const trimmed = email?.trim().toLowerCase();
  return trimmed ? trimmed : null;
}

async function mayHoldRecordings(): Promise<boolean> {
  if (typeof indexedDB === "undefined") return false;
  if (typeof indexedDB.databases !== "function") return true;
  try {
    const databases = await indexedDB.databases();
    return databases.some((database) => database.name === RECORDING_DATABASE);
  } catch {
    return true;
  }
}

/** What `run` resolves to; null when it fails or takes longer than `milliseconds`. */
async function within<T>(milliseconds: number, run: () => Promise<T>): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), milliseconds);
  });
  try {
    return await Promise.race([run(), late]);
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Call before signing a person out. `ownerId` is theirs (see
 * {@link recordingOwnerKey}), or null when everyone on this device is signing
 * out. With nothing of theirs left to upload it resolves true at once. Else
 * the person chooses: false means they want to wait, so keep them signed in;
 * true means their recordings are gone from this device. `ask: false` (or no
 * prompt shown in this page) discards without asking. `store` and `prompt`
 * replace the browser's IndexedDB store and the page's prompt, as on phones.
 * When the store can't be read (or doesn't answer within `readMilliseconds`)
 * the person is asked too, told that there may be recordings; signing out then
 * removes what it can. Never rejects.
 */
export async function prepareRecordingsForSignOut(
  ownerId: string | null,
  options: {
    ask?: boolean;
    store?: RecordingChunkStore;
    prompt?: SignOutRecordingsPrompt;
    readMilliseconds?: number;
  } = {},
): Promise<boolean> {
  const limit = options.readMilliseconds ?? READ_MILLISECONDS;
  let store = options.store;
  const read = async () => {
    if (!store && !(await mayHoldRecordings())) return [];
    const recordings = await import("@opengeni/sdk/recordings");
    store ??= recordings.createIndexedDbRecordingChunkStore();
    return await recordings.localRecordingsOf(store, ownerId);
  };
  try {
    const held = await within(limit, read);
    if (held?.length === 0) return true;
    const ask = options.ask === false ? null : (options.prompt ?? prompt);
    const request = held ? { recordings: held.length } : { recordings: 0, unreadable: true };
    if (ask && (await ask(request)) === "wait") return false;
    // A capture still going would keep writing audio after its record is gone.
    for (const capture of [...captures]) {
      if (ownerId !== null && capture.ownerId !== null && capture.ownerId !== ownerId) continue;
      const discard = () => capture.discard().catch(() => undefined);
      // Discarding uses the same store, so one that doesn't answer can't hold it up.
      await (held ? discard() : within(limit, discard));
    }
    // Listed again: the store may answer now, or hold what a capture just wrote.
    const left = (await within(limit, read)) ?? [];
    const remove = async () => {
      for (const { recordingId } of left) await store?.deleteRecording(recordingId);
    };
    await (held ? remove() : within(limit, remove));
    return true;
  } catch {
    return true;
  }
}
