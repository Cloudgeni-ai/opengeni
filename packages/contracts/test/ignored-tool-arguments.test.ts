import { expect, test } from "bun:test";
import {
  FIRST_PARTY_TOOL_IGNORED_ARGUMENTS_META_KEY as KEY,
  boundedIgnoredToolArguments,
  ignoredToolArgumentsNote,
  isIgnoredToolArgumentsNote,
} from "../src/index";

const note = (names: string[]) =>
  ignoredToolArgumentsNote({ [KEY]: boundedIgnoredToolArguments(names) });

test("at most five names, each short, on one line, without control characters", () => {
  expect(note(["limt"])).toBe("Ignored, not arguments of this tool: limt.");
  expect(note(["a", "b", "c", "d", "e", "f", "g"])).toBe(
    "Ignored, not arguments of this tool: a, b, c, d, e and 2 more.",
  );
  expect(note(["x".repeat(500)])).toBe(`Ignored, not arguments of this tool: ${"x".repeat(40)}….`);
  expect(note(["a\nb\u0000\u202e\u2028c", "\u0007"])).toBe(
    "Ignored, not arguments of this tool: abc, (unnamed).",
  );
});

test("a missing, empty or malformed mark says nothing", () => {
  for (const meta of [undefined, null, {}, { [KEY]: null }, { [KEY]: { names: [] } }]) {
    expect(ignoredToolArgumentsNote(meta)).toBeNull();
  }
  expect(ignoredToolArgumentsNote({ [KEY]: { names: [1], more: 0 } })).toBeNull();
  expect(isIgnoredToolArgumentsNote(note(["limt"]))).toBe(true);
  expect(isIgnoredToolArgumentsNote('{"ignored":true}')).toBe(false);
});
