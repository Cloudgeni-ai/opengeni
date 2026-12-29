import { describe, expect, test } from "bun:test";

import { meetingsMatches } from "./built-in-apps";

describe("Meetings on the Apps page", () => {
  test("shows with no search, and for a search that names it", () => {
    expect(meetingsMatches("")).toBe(true);
    expect(meetingsMatches("  ")).toBe(true);
    expect(meetingsMatches("meet")).toBe(true);
    expect(meetingsMatches("Transcript")).toBe(true);
    expect(meetingsMatches("who said")).toBe(true);
  });

  test("steps aside for a search that is about something else", () => {
    expect(meetingsMatches("work summary")).toBe(false);
  });
});
