import { describe, expect, test } from "bun:test";
import {
  nextSessionRealtimeVideoIntervals,
  SESSION_REALTIME_MAX_VIDEO_INTERVALS,
} from "../src/session-realtime";

const at = (seconds: number) => new Date(Date.UTC(2026, 11, 19, 10, 0, seconds));
const iso = (seconds: number) => at(seconds).toISOString();

describe("nextSessionRealtimeVideoIntervals", () => {
  test("a client that reports nothing leaves the record as it was", () => {
    expect(nextSessionRealtimeVideoIntervals(null, undefined, at(0))).toBeNull();
    const record = [{ from: iso(0), to: null }];
    expect(nextSessionRealtimeVideoIntervals(record, undefined, at(5))).toEqual(record);
  });

  test("on opens an interval at server time; repeated on keeps it; off closes it", () => {
    const opened = nextSessionRealtimeVideoIntervals(null, true, at(10));
    expect(opened).toEqual([{ from: iso(10), to: null }]);
    expect(nextSessionRealtimeVideoIntervals(opened, true, at(20))).toEqual(opened);
    const closed = nextSessionRealtimeVideoIntervals(opened, false, at(30));
    expect(closed).toEqual([{ from: iso(10), to: iso(30) }]);
    expect(nextSessionRealtimeVideoIntervals(closed, false, at(40))).toEqual(closed);
    expect(nextSessionRealtimeVideoIntervals(closed, true, at(50))).toEqual([
      { from: iso(10), to: iso(30) },
      { from: iso(50), to: null },
    ]);
  });

  test("off with no video ever shared stays null, so voice-only calls write nothing", () => {
    expect(nextSessionRealtimeVideoIntervals(null, false, at(0))).toBeNull();
  });

  test("past the limit the oldest intervals merge, so billed video time only grows", () => {
    let record: ReturnType<typeof nextSessionRealtimeVideoIntervals> = null;
    for (let index = 0; index < SESSION_REALTIME_MAX_VIDEO_INTERVALS + 3; index++) {
      record = nextSessionRealtimeVideoIntervals(record, true, at(index * 2));
      record = nextSessionRealtimeVideoIntervals(record, false, at(index * 2 + 1));
    }
    expect(record).toHaveLength(SESSION_REALTIME_MAX_VIDEO_INTERVALS);
    // The first interval now covers the merged oldest ones.
    expect(record![0]!.from).toBe(iso(0));
    expect(record!.at(-1)).toEqual({
      from: iso((SESSION_REALTIME_MAX_VIDEO_INTERVALS + 2) * 2),
      to: iso((SESSION_REALTIME_MAX_VIDEO_INTERVALS + 2) * 2 + 1),
    });
  });
});
