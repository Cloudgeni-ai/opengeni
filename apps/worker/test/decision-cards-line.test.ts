import { expect, test } from "bun:test";
import { TURN_OPERATIONAL_NOTICE_PREFIX } from "@opengeni/runtime";
import {
  CARDS_OFF_LINE,
  CARDS_ON_LINE,
  decisionCardsLine,
} from "../src/activities/agent-turn/decision-cards-line";

const notice = (line: string, turnId = "earlier") => ({
  turnId,
  item: {
    type: "message",
    role: "system",
    content: `${TURN_OPERATIONAL_NOTICE_PREFIX}Use the latest status.\n\n${line}`,
  },
});

const line = (
  replaceNotices: boolean,
  rows: Parameters<typeof decisionCardsLine>[0]["rows"] = [],
  besideOtherNotes = false,
) => decisionCardsLine({ rows, turnId: "now", replaceNotices, besideOtherNotes });

test("a chat is told once that cards replace notifications, and once when they stop", () => {
  expect(line(true)).toBe(CARDS_ON_LINE);
  expect(line(true, [notice(CARDS_ON_LINE)])).toBeUndefined();
  expect(line(false, [notice(CARDS_ON_LINE)])).toBe(CARDS_OFF_LINE);
  expect(line(false, [notice(CARDS_ON_LINE), notice(CARDS_OFF_LINE)])).toBeUndefined();
  expect(line(true, [notice(CARDS_ON_LINE), notice(CARDS_OFF_LINE)])).toBe(CARDS_ON_LINE);
});

test("a chat that never had cards hears nothing about them", () => {
  expect(line(false)).toBeUndefined();
  expect(line(false, [], true)).toBeUndefined();
});

test("only Opengeni's own notice counts, not the words elsewhere", () => {
  const said = { turnId: "a", item: { type: "message", role: "user", content: CARDS_ON_LINE } };
  expect(line(true, [said])).toBe(CARDS_ON_LINE);
  expect(line(false, [said])).toBeUndefined();
});

test("a retry of the turn that said it repeats it only beside its other notes", () => {
  expect(line(true, [notice(CARDS_ON_LINE, "now")], true)).toBe(CARDS_ON_LINE);
  expect(line(true, [notice(CARDS_ON_LINE, "now")])).toBeUndefined();
});
