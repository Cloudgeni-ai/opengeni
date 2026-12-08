import { describe, expect, test } from "bun:test";
import { createLiveReconnectTracker } from "./live-reconnect";

describe("createLiveReconnectTracker", () => {
  test("the first live state is not a reconnect", () => {
    const track = createLiveReconnectTracker();
    expect(track("connecting")).toBe(false);
    expect(track("live")).toBe(false);
    expect(track("live")).toBe(false);
  });

  test("live again after a drop is a reconnect, once", () => {
    const track = createLiveReconnectTracker();
    track("connecting");
    track("live");
    expect(track("reconnecting")).toBe(false);
    expect(track("connecting")).toBe(false);
    expect(track("live")).toBe(true);
    expect(track("live")).toBe(false);
    track("reconnecting");
    expect(track("live")).toBe(true);
  });

  test("retries before the first live state are not reconnects", () => {
    const track = createLiveReconnectTracker();
    track("connecting");
    track("reconnecting");
    expect(track("live")).toBe(false);
  });
});
