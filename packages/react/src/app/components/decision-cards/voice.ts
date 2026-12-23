// Speaking an answer: the chat's own voice input, for the card on screen. The
// words go out as soon as they are written down, with the recording, so the
// agent can listen when the tone matters.
import type { DecisionCard } from "@opengeni/sdk";
import { useCallback, useEffect, useMemo, useRef } from "react";

import { voiceInputErrorText } from "../../../components/composer-transcription-control";
import { useVoiceInput } from "../../../hooks/use-voice-input";
import { useOpenGeniText } from "../../../messages";
import { useAppContext } from "../../app-context";
import { composerTranscription } from "../../lib/composer-transcription";
import { useShowPurchasePrompts } from "../../lib/purchase-presentation";

export type DecisionCardVoice = {
  status: "idle" | "recording" | "writing" | "error";
  error: string | null;
  seconds: number;
  /** The microphone's level from 0 to 1. */
  level: () => number | null;
  /** Said while the microphone sends no sound at all. */
  silent: string | null;
  start: () => void;
  /** Stop, write it down and send it. */
  send: () => void;
  /** After an error: the kept recording again, or a new one. */
  again: () => void;
  discard: () => void;
};

const nothing = () => undefined;

export function useDecisionCardVoice(input: {
  card: DecisionCard | null;
  /** What is written on the card already; what is said goes after it. */
  text: string;
  onText: (text: string) => void;
  /** The words are written down: send them. */
  onSpoken: (card: DecisionCard, words: string) => void;
}): {
  voice: DecisionCardVoice | null;
  /** Recordings behind the words on a card, which go out with them. */
  recordingsOf: (cardId: string) => string[];
  /** The words were sent or erased. */
  dropRecordings: (cardId: string) => void;
  /** The words are back on the card. */
  putRecordings: (cardId: string, recordingIds: string[]) => void;
} {
  const t = useOpenGeniText();
  const context = useAppContext();
  const showPurchasePrompts = useShowPurchasePrompts();
  const { card } = input;
  const transcription = card
    ? composerTranscription(context, card.workspaceId, card.sessionId)
    : undefined;
  const latest = useRef(input);
  latest.current = input;
  /** Recordings whose words are on a card and not sent. */
  const taken = useRef(new Map<string, string[]>());
  const recordingsOf = useCallback((cardId: string) => taken.current.get(cardId) ?? [], []);
  const dropRecordings = useCallback((cardId: string) => void taken.current.delete(cardId), []);
  const putRecordings = useCallback(
    (cardId: string, recordingIds: string[]) => void taken.current.set(cardId, recordingIds),
    [],
  );
  /** The card whose words go out once they are written down. */
  const sending = useRef<string | null>(null);

  const dictation = useVoiceInput({
    client: transcription?.client ?? null,
    workspaceId: card?.workspaceId ?? "",
    sessionId: card?.sessionId,
    capability: transcription?.capability ?? null,
    enabled: transcription?.workspaceEnabled ?? false,
    value: input.text,
    setValue: (value) => {
      const now = latest.current;
      now.onText(value);
      const spokenOn = now.card;
      const words = value.trim();
      if (!spokenOn || sending.current !== spokenOn.id || !words) return;
      sending.current = null;
      // The recording it came from is named right after its words.
      queueMicrotask(() => latest.current.onSpoken(spokenOn, words));
    },
    onTaken: (recordingId) => {
      const id = latest.current.card?.id;
      if (id) taken.current.set(id, [...recordingsOf(id), recordingId]);
    },
    focusInput: nothing,
    // The chat's composer offers what an earlier page left, not a card.
    recover: false,
  });

  // Another card came up while speaking (the agent took this one back): the
  // chat's composer keeps what was said.
  const { release } = dictation;
  const cardId = card?.id ?? null;
  useEffect(
    () => () => {
      sending.current = null;
      release();
    },
    [cardId, release],
  );

  const { cancel, discard, retry, start, stop } = dictation;
  const { hasRecoverableRecording } = dictation;
  const actions = useMemo(
    () => ({
      start: () => void start(),
      send: () => {
        sending.current = latest.current.card?.id ?? null;
        stop();
      },
      again: () => {
        sending.current = latest.current.card?.id ?? null;
        if (hasRecoverableRecording) retry();
        else {
          sending.current = null;
          void discard().then(() => start());
        }
      },
    }),
    [discard, hasRecoverableRecording, retry, start, stop],
  );

  const { status } = dictation;
  const voice: DecisionCardVoice | null =
    transcription?.capability && transcription.workspaceEnabled && dictation.available
      ? {
          ...actions,
          status:
            status === "idle" || status === "error"
              ? status
              : status === "recording" || status === "requesting-permission"
                ? "recording"
                : "writing",
          error:
            status === "error"
              ? voiceInputErrorText(t, dictation.error ?? "unknown", showPurchasePrompts)
              : null,
          seconds: dictation.durationSeconds,
          level: dictation.level,
          silent:
            status === "recording" && dictation.microphoneSilent
              ? t("composerTranscriptionControl.microphoneSendsNoSound")
              : null,
          discard: () => {
            sending.current = null;
            if (status === "error") void discard();
            else cancel();
          },
        }
      : null;
  return { voice, recordingsOf, dropRecordings, putRecordings };
}
