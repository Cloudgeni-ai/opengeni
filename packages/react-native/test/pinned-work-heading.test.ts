import { expect, test } from "bun:test";
import { pinnedWorkHeading } from "../src/timeline/pinned-work-heading";

const frames = new Map([["active", { top: 180, height: 300, headerHeight: 40 }]]);

test("the default pins and unpins at the existing timeline edge", () => {
  expect(pinnedWorkHeading(frames, 180, 0)).toBeNull();
  expect(pinnedWorkHeading(frames, 181, 0)).toEqual({ key: "active", offset: 0, height: 40 });
  expect(pinnedWorkHeading(frames, 440, 0)).toBeNull();
});

test("the host bar moves the pin line down and clips the heading as its group scrolls away", () => {
  expect(pinnedWorkHeading(frames, 100, 80)).toBeNull();
  expect(pinnedWorkHeading(frames, 101, 80)).toEqual({ key: "active", offset: 0, height: 40 });
  expect(pinnedWorkHeading(frames, 385, 80)).toEqual({ key: "active", offset: -25, height: 40 });
  expect(pinnedWorkHeading(frames, 400, 80)).toBeNull();
});
