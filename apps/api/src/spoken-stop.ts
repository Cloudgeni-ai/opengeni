import type { DecisionQuestion, SessionRealtimeSpokenStopEnd } from "@opengeni/contracts";
import type { DecisionCallInput, DecisionCallService } from "@opengeni/core";
import type { Observability } from "@opengeni/observability";

/**
 * The spoken stop: a GPT-Live voice asked to be quiet sometimes goes on, and no
 * instruction prevents it. The client asks here whether words spoken over the
 * voice only ask it to be quiet, and mutes it itself. The words are judged and
 * forgotten: never logged, stored or put on a metric.
 */

/**
 * What the model is asked. The wording and the limit were measured together on
 * `gpt-6-luna`: measure again on new sentences before changing either, or
 * before using another model.
 */
export const SPOKEN_STOP_QUESTION = {
  type: "choice",
  instructions:
    "A voice assistant is reading an answer aloud and the person speaks over it. The input has the assistant's last words and a transcript of what the person said, in any language. It may be misheard or cut off. What does the person want?",
  criteria: {
    quiet:
      "Only that the assistant stops talking, is quiet or waits, however they put it: stop, enough, that will do, hush, hold on, one moment. They may add thanks, or a reason such as a phone ringing or someone at the door.",
    do: "Something done, answered, corrected or changed, also when they first say stop or wait: another question, a correction, a different language, speed or volume, starting again, skipping ahead, or hanging up and ending the call.",
    halt_work:
      "Some work or thing stopped, cancelled, held back or not done, rather than the talking: a job, search, report, message, order, timer or reminder.",
    go_on: "That the assistant goes on, or does not stop.",
    tell: "Nothing: they tell something, also about stopping or waiting, react, thank, agree, say yes or no, or make a small sound.",
    unfinished: "Not clear yet: the sentence breaks off before it says what they want.",
  },
} as const satisfies DecisionQuestion;

/** The probability of `quiet` from which the voice is muted. */
export const SPOKEN_STOP_LIMIT = 0.6;

/**
 * Checks per caller. A check follows each new piece of speech over the voice,
 * one at a time, so a short interruption makes a handful. Per API process.
 */
export const SPOKEN_STOP_RATE_LIMIT = { capacity: 40, refillPerSecond: 1 } as const;

export function spokenStopInput(words: { said: string; saying: string }): string {
  return `The assistant was saying: "${words.saying}"\nThe person said: "${words.said}"`;
}

/** Whether the words only ask the voice to be quiet. Throws when nothing can tell. */
export async function judgeSpokenStop(
  service: Pick<DecisionCallService, "decide">,
  caller: Omit<DecisionCallInput, "request">,
  words: { said: string; saying: string },
): Promise<boolean> {
  const result = await service.decide({
    ...caller,
    request: { input: spokenStopInput(words), questions: { wants: SPOKEN_STOP_QUESTION } },
  });
  const answer = result.answers.wants;
  // Without a probability the measured limit means nothing.
  const quiet = answer?.type === "choice" ? answer.probabilities?.quiet : undefined;
  if (quiet === undefined) throw new Error("Spoken stop has no probability");
  return quiet >= SPOKEN_STOP_LIMIT;
}

type Metrics = Pick<Observability, "incrementCounter" | "observeHistogram"> | null | undefined;

/** `stop` and `other` are the answers; `failed` and `rate_limited` mute nothing. */
export function observeSpokenStopCheck(
  observability: Metrics,
  outcome: "stop" | "other" | "failed" | "rate_limited",
  durationMs?: number,
): void {
  try {
    observability?.incrementCounter({
      name: "opengeni_realtime_spoken_stop_checks_total",
      help: "Checks of words spoken over a live voice, by outcome: stop, other, failed, rate_limited.",
      labels: { outcome },
    });
    if (durationMs !== undefined)
      observability?.observeHistogram({
        name: "opengeni_realtime_spoken_stop_check_seconds",
        help: "Seconds the API took to check words spoken over a live voice.",
        value: durationMs / 1000,
        buckets: [0.1, 0.2, 0.3, 0.4, 0.5, 0.75, 1, 1.5, 3],
      });
  } catch {
    // Telemetry never changes a call.
  }
}

/** A person who presses the button this soon was probably muted by mistake. */
const QUICK_BUTTON_MS = 5_000;

export function observeSpokenStopEnd(
  observability: Metrics,
  mute: { durationMs: number; endedBy: SessionRealtimeSpokenStopEnd },
): void {
  try {
    observability?.incrementCounter({
      name: "opengeni_realtime_spoken_stop_mutes_total",
      help: "Finished mutes of a live voice after a spoken stop, by what ended them. button_quick is the button within 5 seconds, the sign of a wrong mute.",
      labels: {
        ended_by:
          mute.endedBy === "button" && mute.durationMs < QUICK_BUTTON_MS
            ? "button_quick"
            : mute.endedBy,
      },
    });
    observability?.observeHistogram({
      name: "opengeni_realtime_spoken_stop_mute_seconds",
      help: "How long a live voice stayed muted after a spoken stop.",
      value: mute.durationMs / 1000,
      buckets: [1, 2, 5, 10, 20, 30, 60, 120, 300],
    });
  } catch {
    // Telemetry never changes a call.
  }
}
