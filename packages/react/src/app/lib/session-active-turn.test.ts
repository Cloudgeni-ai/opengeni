import { expect, test } from "bun:test";

import { activeTurnAfterEvents } from "./session-active-turn";

test("a turn that ended after the read is no longer active", () => {
  // The header reads "Done" from the newer status event; Pause must go with it.
  const events = [
    { type: "turn.started", sequence: 4, turnId: "t1" },
    { type: "message.completed", sequence: 9, turnId: "t1" },
    { type: "turn.completed", sequence: 10, turnId: "t1" },
    { type: "session.status.changed", sequence: 11, turnId: null },
  ];
  expect(activeTurnAfterEvents("t1", 5, events)).toBeNull();
  expect(activeTurnAfterEvents("t1", 5, [{ type: "turn.failed", sequence: 6, turnId: "t1" }])).toBe(
    null,
  );
  expect(
    activeTurnAfterEvents("t1", 5, [{ type: "turn.cancelled", sequence: 6, turnId: "t1" }]),
  ).toBeNull();
});

test("the read's active turn stands until its own end arrives after the read", () => {
  // Still running.
  expect(
    activeTurnAfterEvents("t1", 5, [{ type: "message.delta", sequence: 6, turnId: "t1" }]),
  ).toBe("t1");
  // An end the read already covered cannot belong to this activation.
  expect(
    activeTurnAfterEvents("t1", 10, [{ type: "turn.completed", sequence: 10, turnId: "t1" }]),
  ).toBe("t1");
  // Another turn's end says nothing about this one.
  expect(
    activeTurnAfterEvents("t2", 5, [{ type: "turn.completed", sequence: 8, turnId: "t1" }]),
  ).toBe("t2");
  expect(activeTurnAfterEvents(null, 5, [])).toBeNull();
});
