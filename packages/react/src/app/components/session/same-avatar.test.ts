import { describe, expect, test } from "bun:test";
import { sameAvatar } from "./session-avatar";

describe("sameAvatar", () => {
  test("treats letters the dialog upper-cases as unchanged", () => {
    expect(
      sameAvatar(
        { kind: "letters", letters: "ux", hue: 270 },
        { kind: "letters", letters: "UX", hue: 270 },
      ),
    ).toBe(true);
  });

  test("notices a real change to any field", () => {
    const emoji = { kind: "emoji", emoji: "🎨", hue: 270 } as const;
    expect(sameAvatar(emoji, { ...emoji })).toBe(true);
    expect(sameAvatar(emoji, { ...emoji, hue: 210 })).toBe(false);
    expect(sameAvatar(emoji, { ...emoji, emoji: "🐛" })).toBe(false);
    expect(
      sameAvatar(
        { kind: "letters", letters: "UX", hue: 270 },
        { kind: "letters", letters: "UI", hue: 270 },
      ),
    ).toBe(false);
    expect(sameAvatar(emoji, { kind: "icon", icon: "bug", hue: 270 })).toBe(false);
  });

  test("compares cleared avatars", () => {
    expect(sameAvatar(null, null)).toBe(true);
    expect(sameAvatar(null, { kind: "letters", letters: "UX", hue: 270 })).toBe(false);
  });
});
