import { afterEach, describe, expect, spyOn, test } from "bun:test";
import {
  messageDictationIds,
  RECORDING_AUDIO_TOOL_NAME,
  RECORDING_FRAMES_TOOL_NAME,
  recordingMediaNotice,
} from "@opengeni/contracts";
import * as db from "@opengeni/db";
import {
  realtimeDelegationCallClockMs,
  realtimeDelegationId,
} from "../src/activities/agent-turn/tool-environment/runtime";
import { recordingMediaContextForTurn } from "../src/activities/agent-turn/tool-environment/recording-context";

const BOTH = [RECORDING_AUDIO_TOOL_NAME, RECORDING_FRAMES_TOOL_NAME] as const;
const CALL = "55555555-5555-4555-8555-555555555555";
const DICTATION = "66666666-6666-4666-8666-666666666666";

const spies: Array<{ mockRestore(): void }> = [];
afterEach(() => {
  for (const spy of spies.splice(0)) spy.mockRestore();
});

function stub(input: {
  call?: db.CallRecordingSummary | null;
  dictations?: db.AttachedDictation[];
}) {
  const summary = spyOn(db, "getCallRecordingSummary").mockResolvedValue(input.call ?? null);
  const attach = spyOn(db, "attachTakenDictationsToTurn").mockResolvedValue(input.dictations ?? []);
  spies.push(summary, attach);
  return { summary, attach };
}

function context(overrides: Partial<Parameters<typeof recordingMediaContextForTurn>[0]> = {}) {
  return recordingMediaContextForTurn({
    db: {} as never,
    workspaceId: "workspace",
    sessionId: "session",
    subjectId: "user:person",
    turnId: "turn",
    realtimeId: null,
    callClockMs: null,
    dictationRecordingIds: [],
    sentAt: new Date("2026-12-19T12:00:00.000Z"),
    tools: BOTH,
    earlierTexts: [],
    ...overrides,
  });
}

describe("a turn's recording context", () => {
  test("a call hand-off names its recording, with the notice the first time only", async () => {
    const { summary, attach } = stub({
      call: { recordingId: CALL, atMilliseconds: 102_000, framesRecorded: true },
    });
    const first = await context({ realtimeId: "call-1", callClockMs: 102_000 });
    expect(first!.split("\n")).toEqual([
      recordingMediaNotice(BOTH),
      expect.stringContaining(`01:42 into voice call recording ${CALL}`),
    ]);
    expect(summary.mock.calls[0]![1]).toMatchObject({
      realtimeId: "call-1",
      asOf: new Date("2026-12-19T12:00:00.000Z"),
      callClockMs: 102_000,
    });
    // A call hand-off never takes dictations.
    expect(attach).not.toHaveBeenCalled();
    const later = await context({ realtimeId: "call-1", earlierTexts: [first!] });
    expect(later!.split("\n")).toHaveLength(1);
    expect(later).not.toContain(recordingMediaNotice(BOTH));
    // Without the notice, the reference line still names the tools to use.
    expect(later!.endsWith("; fetch stretches with recording_audio or recording_frames.")).toBe(
      true,
    );
  });

  test("a hand-off from a call without a recording adds nothing", async () => {
    stub({ call: null });
    expect(await context({ realtimeId: "call-1" })).toBeUndefined();
  });

  test("a call no offered tool can use adds nothing; the notice names only what applies", async () => {
    stub({ call: { recordingId: CALL, atMilliseconds: 30_000, framesRecorded: false } });
    // Frames only, and the call recorded no frames: nothing to fetch.
    expect(
      await context({ realtimeId: "call-1", tools: [RECORDING_FRAMES_TOOL_NAME] }),
    ).toBeUndefined();
    // Both offered, no frames: the line and the notice name the audio tool alone.
    const text = await context({ realtimeId: "call-1" });
    expect(text!.split("\n")).toEqual([
      recordingMediaNotice([RECORDING_AUDIO_TOOL_NAME]),
      expect.stringMatching(/; fetch stretches with recording_audio\.$/u),
    ]);
    expect(text).not.toContain(RECORDING_FRAMES_TOOL_NAME);
  });

  test("a dictated message names its dictation when the audio tool is offered", async () => {
    const { attach } = stub({
      dictations: [{ recordingId: DICTATION, durationMilliseconds: 9_000 }],
    });
    const text = await context({ dictationRecordingIds: [DICTATION] });
    expect(text).toContain(
      `Dictation recording: ${DICTATION} (00:09); fetch stretches with recording_audio.`,
    );
    // A dictation is audio only, so its notice names only the audio tool.
    expect(text!.startsWith(recordingMediaNotice([RECORDING_AUDIO_TOOL_NAME]))).toBeTrue();
    // Only the dictations the message named are bound to it.
    expect(attach.mock.calls[0]![1]).toMatchObject({
      turnId: "turn",
      sessionId: "session",
      recordingIds: [DICTATION],
    });
  });

  test("a message that names no dictation never looks for one", async () => {
    // Taken earlier and never sent, sent by Steer, or taken while the model
    // had no audio input: a later typed message is not said to be dictated.
    const { attach } = stub({
      dictations: [{ recordingId: DICTATION, durationMilliseconds: 9_000 }],
    });
    expect(await context()).toBeUndefined();
    expect(attach).not.toHaveBeenCalled();
  });

  test("a message's dictations come from its own turn metadata", () => {
    const other = "77777777-7777-4777-8777-777777777777";
    expect(
      messageDictationIds({ dictationRecordingIds: [DICTATION, DICTATION.toUpperCase(), other] }),
    ).toEqual([DICTATION, other]);
    expect(messageDictationIds({ dictationRecordingIds: ["not-an-id", 5] })).toEqual([]);
    expect(messageDictationIds({ messageTimeZone: "Europe/Oslo" })).toEqual([]);
    expect(messageDictationIds(null)).toEqual([]);
  });

  test("without the audio tool a dictation stays plain text, and an ordinary message adds nothing", async () => {
    const { attach } = stub({
      dictations: [{ recordingId: DICTATION, durationMilliseconds: 9_000 }],
    });
    expect(
      await context({ tools: [RECORDING_FRAMES_TOOL_NAME], dictationRecordingIds: [DICTATION] }),
    ).toBeUndefined();
    expect(attach).not.toHaveBeenCalled();
    attach.mockResolvedValue([]);
    expect(await context({ dictationRecordingIds: [DICTATION] })).toBeUndefined();
  });

  test("a turn comes from a call through a delegation or the tail sent when the call ended", () => {
    expect(realtimeDelegationId({ realtimeDelegation: { realtimeId: CALL } })).toBe(CALL);
    expect(
      realtimeDelegationId({
        delivery: "steer",
        realtimeTailFlush: { source: "transcript_tail_flush", realtimeId: CALL },
      }),
    ).toBe(CALL);
    expect(realtimeDelegationId({ delivery: "steer" })).toBeNull();
    expect(realtimeDelegationId({ realtimeTailFlush: { realtimeId: "" } })).toBeNull();
    expect(realtimeDelegationId(null)).toBeNull();
  });

  test("the hand-off's time is the call-clock stamp its client sent", () => {
    expect(
      realtimeDelegationCallClockMs({
        realtimeDelegation: { realtimeId: CALL, callClockMs: 61_500.7 },
      }),
    ).toBe(61_500);
    expect(
      realtimeDelegationCallClockMs({
        realtimeTailFlush: { realtimeId: CALL, callClockMs: 90_000 },
      }),
    ).toBe(90_000);
    expect(realtimeDelegationCallClockMs({ realtimeDelegation: { realtimeId: CALL } })).toBeNull();
    expect(
      realtimeDelegationCallClockMs({ realtimeDelegation: { realtimeId: CALL, callClockMs: -5 } }),
    ).toBeNull();
  });
});
