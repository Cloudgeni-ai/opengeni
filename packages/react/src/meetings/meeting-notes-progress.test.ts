import { describe, expect, test } from "bun:test";
import type { RecordingNotesSummary } from "@opengeni/contracts";

import {
  meetingNotesComing,
  meetingNotesProgress,
  meetingNotesProgressChangesAt,
  NOTES_CHAT_START_GRACE_MS,
  NOTES_SLOW_AFTER_MS,
} from "./meeting-notes";

const READY_AT = "2026-12-06T09:00:00.000Z";
const READY = Date.parse(READY_AT);
const SESSION = "6f1e2d3c-4b5a-4968-8776-655443322110";

function summary(
  chat: { state: "writing" | "finished" | "failed"; startedAt: number } | null,
  automatic = true,
): RecordingNotesSummary {
  return {
    automatic,
    chat: chat
      ? { sessionId: SESSION, state: chat.state, startedAt: new Date(chat.startedAt).toISOString() }
      : null,
  };
}

describe("meetingNotesProgress", () => {
  test("says nothing extra on a server that doesn't report the summary", () => {
    expect(
      meetingNotesProgress({
        transcript: "pending",
        transcriptReadyAt: null,
        summary: null,
        now: READY,
      }),
    ).toEqual({ kind: "none" });
  });

  test("while transcribing, notes come after the transcript only when they are automatic", () => {
    const pending = { transcript: "pending" as const, transcriptReadyAt: null, now: READY };
    expect(meetingNotesProgress({ ...pending, summary: summary(null) })).toEqual({
      kind: "after_transcript",
    });
    expect(meetingNotesProgress({ ...pending, summary: summary(null, false) })).toEqual({
      kind: "none",
    });
  });

  test("follows the notes chat for this transcript to its end", () => {
    const ready = { transcript: "ready" as const, transcriptReadyAt: READY_AT };
    const started = READY + 2_000;
    expect(
      meetingNotesProgress({
        ...ready,
        summary: summary({ state: "writing", startedAt: started }),
        now: started + 30_000,
      }),
    ).toEqual({ kind: "writing", sessionId: SESSION, slow: false });
    expect(
      meetingNotesProgress({
        ...ready,
        summary: summary({ state: "writing", startedAt: started }),
        now: started + NOTES_SLOW_AFTER_MS + 1,
      }),
    ).toEqual({ kind: "writing", sessionId: SESSION, slow: true });
    expect(
      meetingNotesProgress({
        ...ready,
        summary: summary({ state: "failed", startedAt: started }),
        now: started,
      }),
    ).toEqual({ kind: "failed", sessionId: SESSION });
    expect(
      meetingNotesProgress({
        ...ready,
        summary: summary({ state: "finished", startedAt: started }),
        now: started,
      }),
    ).toEqual({ kind: "nothing_written", sessionId: SESSION });
  });

  test("reads as writing just after the transcript, and as not started once the grace ends", () => {
    const input = {
      transcript: "ready" as const,
      transcriptReadyAt: READY_AT,
      summary: summary(null),
    };
    const early = meetingNotesProgress({ ...input, now: READY + 5_000 });
    expect(early).toEqual({ kind: "writing", sessionId: null, slow: false });
    expect(meetingNotesProgressChangesAt(early, input)).toBe(READY + NOTES_CHAT_START_GRACE_MS);
    expect(meetingNotesProgress({ ...input, now: READY + NOTES_CHAT_START_GRACE_MS })).toEqual({
      kind: "none",
    });
  });

  test("ignores a chat an earlier transcript started", () => {
    const old = summary({ state: "finished", startedAt: READY - 3_600_000 });
    expect(
      meetingNotesProgress({
        transcript: "ready",
        transcriptReadyAt: READY_AT,
        summary: old,
        now: READY + NOTES_CHAT_START_GRACE_MS + 1,
      }),
    ).toEqual({ kind: "none" });
  });

  test("a transcript with nothing said writes no notes", () => {
    expect(
      meetingNotesProgress({
        transcript: "none",
        transcriptReadyAt: READY_AT,
        summary: summary(null),
        now: READY,
      }),
    ).toEqual({ kind: "none" });
  });
});

describe("meetingNotesComing", () => {
  test("is true while transcribing with automatic notes, and while the chat writes", () => {
    expect(
      meetingNotesComing({
        transcript: "pending",
        transcriptReadyAt: null,
        summary: summary(null),
      }),
    ).toBe(true);
    expect(
      meetingNotesComing({
        transcript: "ready",
        transcriptReadyAt: READY_AT,
        summary: summary({ state: "writing", startedAt: READY + 1_000 }),
      }),
    ).toBe(true);
    expect(
      meetingNotesComing({
        transcript: "ready",
        transcriptReadyAt: READY_AT,
        summary: summary({ state: "finished", startedAt: READY + 1_000 }),
      }),
    ).toBe(false);
    expect(
      meetingNotesComing({ transcript: "pending", transcriptReadyAt: null, summary: null }),
    ).toBe(false);
  });
});
