import { describe, expect, test } from "bun:test";
import {
  RECORDING_AUDIO_TOOL_NAME,
  RECORDING_FRAMES_TOOL_NAME,
  RECORDING_MEDIA_NOTICE_MARKER,
  RECORDING_REFERENCE_MARKER,
  callRecordingReferenceLine,
  dictationReferenceLine,
  formatRecordingClock,
  parseRecordingClock,
  recordingAudioTokens,
  recordingMediaNotice,
  recordingMediaNoticeNeeded,
  recordingMediaRetention,
  recordingMediaToolsOffered,
} from "../src/recording-media";

describe("the recording clock", () => {
  test("formats minutes and hours", () => {
    expect(formatRecordingClock(0)).toBe("00:00");
    expect(formatRecordingClock(102_900)).toBe("01:42");
    expect(formatRecordingClock(3_723_000)).toBe("1:02:03");
    expect(formatRecordingClock(-5)).toBe("00:00");
  });

  test("parses m:ss, h:mm:ss and seconds, and rejects the rest", () => {
    expect(parseRecordingClock("1:42")).toBe(102_000);
    expect(parseRecordingClock("01:42.5")).toBe(102_500);
    expect(parseRecordingClock("1:02:03")).toBe(3_723_000);
    expect(parseRecordingClock("102")).toBe(102_000);
    expect(parseRecordingClock(" 7.25 ")).toBe(7_250);
    for (const bad of ["1:60", "1:61:00", "abc", "", "1:2", "-3"]) {
      expect(parseRecordingClock(bad)).toBeNull();
    }
  });

  test("round-trips what it formats", () => {
    for (const ms of [0, 59_000, 60_000, 599_000, 3_600_000, 7_265_000]) {
      expect(parseRecordingClock(formatRecordingClock(ms))).toBe(ms);
    }
  });

  test("prices audio at the measured rate, rounded up to 50 tokens", () => {
    expect(recordingAudioTokens(60_000)).toBe(1_200);
    expect(recordingAudioTokens(30_000)).toBe(600);
    expect(recordingAudioTokens(1_000)).toBe(50);
    expect(recordingAudioTokens(120_000)).toBe(2_400);
  });
});

describe("the once-per-chat notice", () => {
  const both = recordingMediaToolsOffered({ audio: true, frames: true });

  test("names exactly the offered tools", () => {
    expect(recordingMediaToolsOffered({ audio: false, frames: false })).toEqual([]);
    expect(recordingMediaToolsOffered({ audio: false, frames: true })).toEqual([
      RECORDING_FRAMES_TOOL_NAME,
    ]);
    expect(both).toEqual([RECORDING_AUDIO_TOOL_NAME, RECORDING_FRAMES_TOOL_NAME]);
    const notice = recordingMediaNotice(both);
    expect(notice.startsWith(RECORDING_MEDIA_NOTICE_MARKER)).toBeTrue();
    expect(notice).toContain(`${RECORDING_AUDIO_TOOL_NAME} and ${RECORDING_FRAMES_TOOL_NAME}`);
    expect(notice).not.toContain("\n");
    expect(notice).toContain("Voice calls and dictated messages");
    expect(notice).toContain("the exact sound or picture matters");
  });

  test("describes only what its named tools cover", () => {
    const framesOnly = recordingMediaNotice([RECORDING_FRAMES_TOOL_NAME]);
    expect(framesOnly).toContain("frames of what the caller showed");
    expect(framesOnly).toContain("the exact picture matters");
    expect(framesOnly).not.toContain("dictat");
    expect(framesOnly).not.toContain("sound");
    expect(framesOnly).not.toContain(RECORDING_AUDIO_TOOL_NAME);
    const audioOnly = recordingMediaNotice([RECORDING_AUDIO_TOOL_NAME]);
    expect(audioOnly).toContain("dictated messages");
    expect(audioOnly).toContain("the exact sound matters");
    expect(audioOnly).not.toContain("picture");
    expect(audioOnly).not.toContain(RECORDING_FRAMES_TOOL_NAME);
  });

  test("is needed once, and again only when the chat lost it or gains a tool", () => {
    expect(recordingMediaNoticeNeeded([], [])).toBeFalse();
    expect(recordingMediaNoticeNeeded(both, [])).toBeTrue();
    expect(recordingMediaNoticeNeeded(both, ["Some other context."])).toBeTrue();
    const earlier = `Earlier context.\n${recordingMediaNotice(both)}\nMore.`;
    expect(recordingMediaNoticeNeeded(both, [earlier])).toBeFalse();
    // Compaction dropped the item that carried it.
    expect(recordingMediaNoticeNeeded(both, ["A compaction summary."])).toBeTrue();
    // The chat moved to a model that also hears: the audio tool is new to it.
    const framesOnly = recordingMediaNotice([RECORDING_FRAMES_TOOL_NAME]);
    expect(recordingMediaNoticeNeeded(both, [framesOnly])).toBeTrue();
    expect(recordingMediaNoticeNeeded([RECORDING_FRAMES_TOOL_NAME], [framesOnly])).toBeFalse();
    // A tool named outside the notice does not count.
    expect(
      recordingMediaNoticeNeeded(both, [
        `${RECORDING_AUDIO_TOOL_NAME} ${RECORDING_FRAMES_TOOL_NAME}`,
      ]),
    ).toBeTrue();
  });
});

describe("recording references", () => {
  test("a call hand-off names its recording and its place on the call clock", () => {
    const line = callRecordingReferenceLine({
      recordingId: "11111111-1111-4111-8111-111111111111",
      atMilliseconds: 102_000,
      framesRecorded: true,
      tools: ["recording_audio", "recording_frames"],
    });
    expect(line.startsWith(RECORDING_REFERENCE_MARKER)).toBeTrue();
    expect(line).toContain("01:42 into voice call recording 11111111-1111-4111-8111-111111111111");
    expect(line).toContain("frames");
    // Each line names the tools it can be fetched with, so it stands on its own.
    expect(line.endsWith("; fetch stretches with recording_audio or recording_frames.")).toBeTrue();
    expect(
      callRecordingReferenceLine({
        recordingId: "11111111-1111-4111-8111-111111111111",
        atMilliseconds: 0,
        framesRecorded: false,
        tools: ["recording_frames"],
      }),
    ).toBe(
      `${RECORDING_REFERENCE_MARKER} This hand-off came 00:00 into voice call recording 11111111-1111-4111-8111-111111111111; ` +
        "times in the hand-off are on the call's clock; fetch stretches with recording_frames.",
    );
  });

  test("a dictated message names each dictation and its length", () => {
    expect(
      dictationReferenceLine(
        [{ recordingId: "22222222-2222-4222-8222-222222222222", durationMilliseconds: 14_000 }],
        ["recording_audio", "recording_frames"],
      ),
    ).toBe(
      `${RECORDING_REFERENCE_MARKER} The person dictated this message and may have edited the text before sending, so the recording is what they actually said. ` +
        "Dictation recording: 22222222-2222-4222-8222-222222222222 (00:14); fetch stretches with recording_audio.",
    );
    expect(
      dictationReferenceLine(
        [
          { recordingId: "a", durationMilliseconds: 1_000 },
          { recordingId: "b", durationMilliseconds: 61_000 },
        ],
        ["recording_audio"],
      ),
    ).toContain(
      "Dictation recordings: a (00:01), b (01:01); fetch stretches with recording_audio.",
    );
  });
});

describe("recording media retention", () => {
  test("follows the workspace's recording audio retention", () => {
    expect(recordingMediaRetention({})).toEqual({
      record: true,
      excerptRetentionMilliseconds: null,
    });
    expect(recordingMediaRetention(null)).toEqual({
      record: true,
      excerptRetentionMilliseconds: null,
    });
    expect(recordingMediaRetention({ recordings: { retention: { audioDays: 0 } } })).toEqual({
      record: false,
      excerptRetentionMilliseconds: null,
    });
    expect(
      recordingMediaRetention({ recordings: { retention: { audioDays: 7, transcriptDays: 30 } } }),
    ).toEqual({ record: true, excerptRetentionMilliseconds: 7 * 86_400_000 });
    // Transcript retention alone says nothing about audio.
    expect(recordingMediaRetention({ recordings: { retention: { transcriptDays: 30 } } })).toEqual({
      record: true,
      excerptRetentionMilliseconds: null,
    });
  });
});
