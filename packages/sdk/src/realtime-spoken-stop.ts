// Mutes the voice when the person asks it to be quiet while it speaks. A voice
// told to stop sometimes goes on, whatever its instructions say, so the call
// checks the words itself. The person is never left in silence without knowing:
// `onQuiet` tells the host at once, and `hear` opens the sound without a server.
//
// The provider does not say which answer a sound belongs to, so what is still
// coming of the old one is told from a new one by the silence between them.

import type { SessionRealtimeSpokenStopEnd } from "./types";

/** What a transport must offer for a call to have the spoken stop. */
export type SpokenStopVoice = {
  /** Words the moment they arrive, before they are grouped into transcripts. */
  onWords(listener: (role: "user" | "assistant", text: string) => void): () => void;
  /** Mute the voice and hold what it would say next, or undo both. */
  setQuiet(quiet: boolean): void;
  /** Since when an answer, question or approval has been held (epoch ms). */
  answerWaitingSince(): number | null;
  /** Loudness (0..1) of the muted voice, or null while it can't be read. */
  outputLevel(): number | null | Promise<number | null>;
};

export type SpokenStopOptions = {
  voice: SpokenStopVoice;
  /** Whether the words only ask the voice to be quiet. */
  check(words: { said: string; saying: string }, signal: AbortSignal): Promise<boolean>;
  /** The voice was muted, or may be heard again. */
  onQuiet(quiet: boolean): void;
  onEnd(mute: { durationMs: number; endedBy: SessionRealtimeSpokenStopEnd }): void;
  /** The person muted the voice themselves. */
  ownMute(): boolean;
  /** When the voice last made a sound (on `now`'s clock), where that is known. */
  soundAt(): number | null;
  now(): number;
  setInterval(callback: () => void, delayMs: number): unknown;
  clearInterval(handle: unknown): void;
  setTimeout(callback: () => void, delayMs: number): unknown;
  clearTimeout(handle: unknown): void;
};

export type SpokenStop = {
  /** The person wants to hear the voice again. */
  hear(): void;
  /** Their own mute of the voice changed; call it after that took effect. */
  ownMuteChanged(): void;
  /** How long the muted voice has been silent; null while it isn't muted or is heard. */
  silentForMs(): number | null;
  /** The connection is over. The old voice stays muted. */
  close(endedBy: "connection" | "call_ended"): void;
};

/** More words than this ask for more than quiet, and are not checked. */
const MAX_WORDS = 10;
/** Words further apart are a new utterance. */
const UTTERANCE_GAP_MS = 1_500;
/** The voice counts as speaking this long after its latest words or sound. */
const SPOKE_MS = 2_000;
const SOUNDED_MS = 1_500;
/** How much of what the voice was saying goes with a check. */
const SAYING_LENGTH = 120;
/** A later answer is of no use: the voice has said much more by then. */
const CHECK_TIMEOUT_MS = 1_500;
const POLL_MS = 100;
/** Quieter than this is silence. Speech is some ten times louder or more. */
const SILENCE_LEVEL = 0.003;
/** After other words: the reply to them follows a pause longer than this. */
const NEW_WORDS_SILENCE_MS = 300;
/** Before a held answer: pauses within an answer that went on were up to about this. */
const ANSWER_SILENCE_MS = 3_000;
/** The longest an answer is held. */
const ANSWER_HOLD_MAX_MS = 120_000;

export function createSpokenStop(options: SpokenStopOptions): SpokenStop {
  const { voice, now } = options;
  let closed = false;
  let utterance = 0;
  let said = "";
  let saidAt: number | null = null;
  /** The voice was speaking during this utterance. */
  let overVoice = false;
  /** The person chose to hear the voice after this utterance. */
  let overruled = false;
  let saying = "";
  let sayingAt: number | null = null;
  let checking: AbortController | null = null;
  let quiet: {
    since: number;
    utterance: number;
    /** They have said something else, so the next answer is for that. */
    openWhenSilent: boolean;
    silentSince: number | null;
    timer: unknown;
  } | null = null;

  const voiceSpeaks = (): boolean => {
    const at = now();
    if (sayingAt !== null && at - sayingAt <= SPOKE_MS) return true;
    const soundAt = options.soundAt();
    return soundAt !== null && at - soundAt <= SOUNDED_MS;
  };

  const end = (endedBy: SessionRealtimeSpokenStopEnd): void => {
    if (!quiet) return;
    const { since, timer } = quiet;
    quiet = null;
    options.clearInterval(timer);
    options.onQuiet(false);
    options.onEnd({ durationMs: Math.max(0, Math.round(now() - since)), endedBy });
  };

  const open = (endedBy: SessionRealtimeSpokenStopEnd): void => {
    if (!quiet) return;
    voice.setQuiet(false);
    end(endedBy);
  };

  let polling = false;
  const poll = async (): Promise<void> => {
    const current = quiet;
    if (!current || polling) return;
    const waitingSince = voice.answerWaitingSince();
    if (waitingSince !== null && now() - waitingSince >= ANSWER_HOLD_MAX_MS) {
      open("timeout");
      return;
    }
    polling = true;
    let level: number | null;
    try {
      level = await voice.outputLevel();
    } catch {
      level = null;
    } finally {
      polling = false;
    }
    if (quiet !== current) return;
    if (level === null || level > SILENCE_LEVEL) {
      current.silentSince = null;
      return;
    }
    current.silentSince ??= now();
    const silentFor = now() - current.silentSince;
    if (current.openWhenSilent && silentFor >= NEW_WORDS_SILENCE_MS) open("new_words");
    else if (voice.answerWaitingSince() !== null && silentFor >= ANSWER_SILENCE_MS) open("answer");
  };

  /** `stop` is null when nothing could tell. */
  const judged = (of: number, stop: boolean | null): void => {
    // What they said since is checked next.
    if (of !== utterance || overruled || options.ownMute()) return;
    if (stop) {
      if (quiet) {
        quiet.openWhenSilent = false;
        return;
      }
      quiet = {
        since: now(),
        utterance: of,
        openWhenSilent: false,
        silentSince: null,
        timer: options.setInterval(() => void poll(), POLL_MS),
      };
      voice.setQuiet(true);
      options.onQuiet(true);
      return;
    }
    if (!quiet) return;
    // "Stop" went on as "stop the job": they never asked for quiet.
    if (stop === false && quiet.utterance === of) open("same_words");
    else quiet.openWhenSilent = true;
  };

  const consider = (): void => {
    if (closed || checking || overruled || options.ownMute()) return;
    if (!quiet && !(overVoice ||= voiceSpeaks())) return;
    const text = said.trim();
    if (!/[\p{L}\p{N}]/u.test(text)) return;
    const of = utterance;
    if (text.split(/\s+/u).length > MAX_WORDS) {
      judged(of, false);
      return;
    }
    const abort = new AbortController();
    checking = abort;
    const timer = options.setTimeout(() => abort.abort(), CHECK_TIMEOUT_MS);
    const checked = said;
    const expired = new Promise<never>((_resolve, reject) => {
      abort.signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
    });
    void Promise.race([
      options.check({ said: text, saying: saying.trim().slice(-SAYING_LENGTH) }, abort.signal),
      expired,
    ])
      .catch(() => null)
      .then((stop) => {
        options.clearTimeout(timer);
        checking = null;
        if (closed) return;
        judged(of, stop);
        if (of !== utterance || checked !== said) consider();
      });
  };

  const unsubscribe = voice.onWords((role, text) => {
    if (closed) return;
    const at = now();
    if (role === "assistant") {
      saying = (saying + text).slice(-2 * SAYING_LENGTH);
      if (text.trim()) sayingAt = at;
      return;
    }
    if (saidAt === null || at - saidAt > UTTERANCE_GAP_MS) {
      utterance += 1;
      said = "";
      overVoice = false;
      overruled = false;
    }
    said += text;
    saidAt = at;
    consider();
  });

  return {
    hear: () => {
      overruled = true;
      open("button");
    },
    ownMuteChanged: () => {
      // Theirs takes over. When they lift it, they want to hear the voice.
      if (options.ownMute()) open("own_mute");
    },
    silentForMs: () =>
      quiet?.silentSince === null || quiet?.silentSince === undefined
        ? null
        : now() - quiet.silentSince,
    close: (endedBy) => {
      if (closed) return;
      closed = true;
      unsubscribe();
      checking?.abort();
      end(endedBy);
    },
  };
}
