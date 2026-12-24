import type { OpenGeniText } from "@opengeni/react/messages";
import { formatElapsed } from "@opengeni/react/timeline-model";

/* ----------------------------------------------------------------------------
   The words a screen reader says for a turn header. The visible row joins its
   runs with a " · " separator across several text nodes; read as is, iOS joins
   the nodes with commas and speaks the separator too ("Waiting, · 2 min 38 s").
   The header carries this label instead: the same words, in the same order,
   joined the way speech pauses.
   -------------------------------------------------------------------------- */

/** The separator the header draws between its runs. */
const VISUAL_SEPARATOR = "·";

/** How often the spoken live elapsed time moves on: whole minutes. */
export const SPOKEN_ELAPSED_STEP_MS = 60_000;

/**
 * The live elapsed time as the header label says it: whole minutes, and none
 * in the first minute. The visible clock ticks every second; a label that
 * changed as often would make a screen reader resting on the row re-read it.
 */
export function spokenLiveElapsed(t: OpenGeniText, elapsedMs: number): string | null {
  if (!Number.isFinite(elapsedMs) || elapsedMs < SPOKEN_ELAPSED_STEP_MS) return null;
  return formatElapsed(t, Math.floor(elapsedMs / SPOKEN_ELAPSED_STEP_MS) * SPOKEN_ELAPSED_STEP_MS);
}

/** Milliseconds until the spoken elapsed time next changes. */
export function untilNextSpokenElapsed(elapsedMs: number): number {
  if (elapsedMs < 0) return SPOKEN_ELAPSED_STEP_MS - elapsedMs;
  return SPOKEN_ELAPSED_STEP_MS - (elapsedMs % SPOKEN_ELAPSED_STEP_MS);
}

export type TurnHeaderSpeech = {
  /** The status words: "Working", "Paused", "Worked for 40s" or a host's own label. */
  status?: string | null | undefined;
  /** How long the status has lasted, already formatted. */
  elapsed?: string | null | undefined;
  /** Facet words, which may themselves join parts with the visual separator. */
  facets?: readonly string[] | undefined;
  /** The failure reason, spoken whole (it is the turn's own text, never split). */
  failure?: string | null | undefined;
  /** The standalone interruption word ("Interrupted"), never the "· interrupted" suffix. */
  interrupted?: string | null | undefined;
  /** What a decorative mark at the row's end means, when it shows one. */
  trailing?: string | null | undefined;
};

/** One natural label for the turn header, or undefined when there is nothing to say. */
export function turnHeaderAccessibilityLabel(speech: TurnHeaderSpeech): string | undefined {
  const facetWords = (speech.facets ?? []).flatMap((facet) => facet.split(` ${VISUAL_SEPARATOR} `));
  const words = [
    speech.status,
    speech.elapsed,
    ...facetWords,
    speech.failure,
    speech.interrupted,
    speech.trailing,
  ]
    .map((word) => word?.trim() ?? "")
    .filter((word) => word !== "" && word !== VISUAL_SEPARATOR);
  return words.length > 0 ? words.join(", ") : undefined;
}
