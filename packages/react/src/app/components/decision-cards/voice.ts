// Speaking an answer: the chat's own voice input, for the card on screen. The
// words go out as soon as they are written down, with the recording, so the
// agent can listen when the tone matters.
import type { DecisionCard } from "@opengeni/sdk";
import { useCallback, useEffect, useMemo, useRef } from "react";

import { voiceInputErrorText } from "../../../components/composer-transcription-control";
import { useVoiceInput } from "../../../hooks/use-voice-input";
import { useOpenGeniText } from "../../../messages";
import type { DecisionStackStore } from "../../../decision-cards-model";
import { useAppContext } from "../../app-context";
import { composerTranscription } from "../../lib/composer-transcription";
import { useShowPurchasePrompts } from "../../lib/purchase-presentation";

export type DecisionCardVoice = {
  status: "idle" | "recording" | "writing" | "error";
  error: string | null;
  /** When the microphone went on, or null while it is still asked for. */
  startedAt: number | null;
  /** The microphone's level from 0 to 1, or null where it isn't measured. */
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
  store: DecisionStackStore;
  card: DecisionCard | null;
  /** What is written on the card already; what is said goes after it. */
  text: string;
  onText: (text: string) => void;
  /** The words are written down: send them to this version of the card. */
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
  const { card, store } = input;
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
      const words = value.trim();
      const answers = now.card && words ? store.spokenTo(now.card.id) : null;
      // The recording it came from is named right after its words.
      if (answers) queueMicrotask(() => latest.current.onSpoken(answers, words));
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
      store.endSpeech();
      release();
    },
    [cardId, release, store],
  );

  const { cancel, discard, retry, start, stop } = dictation;
  const { hasRecoverableRecording } = dictation;
  const actions = useMemo(() => {
    const begin = () => {
      if (latest.current.card) store.speak(latest.current.card);
      void start();
    };
    return {
      start: begin,
      send: () => {
        store.sendSpeech();
        stop();
      },
      again: () => {
        if (hasRecoverableRecording) {
          store.sendSpeech();
          retry();
        } else void discard().then(begin);
      },
    };
  }, [discard, hasRecoverableRecording, retry, start, stop, store]);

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
          startedAt: dictation.recordingStartedAt,
          level: dictation.level,
          silent:
            status === "recording" && dictation.microphoneSilent
              ? t("composerTranscriptionControl.microphoneSendsNoSound")
              : null,
          discard: () => {
            store.endSpeech();
            if (status === "error") void discard();
            else cancel();
          },
        }
      : null;
  return { voice, recordingsOf, dropRecordings, putRecordings };
}
