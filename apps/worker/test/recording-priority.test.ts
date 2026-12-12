import { describe, expect, test } from "bun:test";
import {
  inBackground,
  isBackground,
  recordingNiceness,
} from "../src/activities/recording-priority";
import { diarizerRun } from "../src/activities/recording-speakers";

describe("recording work priority", () => {
  test("what someone waits for runs above background work, through every await", async () => {
    expect(isBackground()).toBe(false);
    expect(recordingNiceness("ffmpeg")).toBe(0);
    expect(recordingNiceness("speakers")).toBe(10);
    const inside = await inBackground(async () => {
      await new Promise((resolve) => setTimeout(resolve, 1));
      const later = await Promise.resolve().then(() => recordingNiceness("ffmpeg"));
      return { later, speakers: recordingNiceness("speakers") };
    });
    expect(inside).toEqual({ later: 19, speakers: 19 });
    // Background work started beside it never lowers the transcript's own.
    const beside = inBackground(async () => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      return recordingNiceness("speakers");
    });
    expect(recordingNiceness("speakers")).toBe(10);
    expect(await beside).toBe(19);
  });
});

describe("diarizerRun", () => {
  test("reads what the speaker models carried on from and went through", () => {
    expect(
      diarizerRun(
        JSON.stringify({
          turns: [],
          speakers: [],
          audioMs: 4_600_000,
          chunks: 16,
          reusedMs: 4_200_000,
          elapsedMs: 14_300,
        }),
        { waitedMilliseconds: 2.4, ranMilliseconds: 15_100.6 },
      ),
    ).toEqual({
      audioMilliseconds: 4_600_000,
      reusedMilliseconds: 4_200_000,
      modelChunks: 16,
      waitedMilliseconds: 2,
      ranMilliseconds: 15_101,
    });
  });

  test("a report without the figures counts as nothing reused", () => {
    expect(diarizerRun("not json", { waitedMilliseconds: 0, ranMilliseconds: 10 })).toEqual({
      audioMilliseconds: 0,
      reusedMilliseconds: 0,
      modelChunks: 0,
      waitedMilliseconds: 0,
      ranMilliseconds: 10,
    });
  });
});
