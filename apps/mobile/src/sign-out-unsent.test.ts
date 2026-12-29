import { expect, test } from "bun:test";
import { forgetAccountUnsentMessages, unsentCardsWarning } from "./sign-out-unsent";

function storage(keys: string[]) {
  const held = new Set(keys);
  return {
    held,
    getAllKeys: async () => [...held],
    multiRemove: async (remove: readonly string[]) => {
      for (const key of remove) held.delete(key);
    },
  };
}

test("signing out deletes only that account's unsent messages and answers", async () => {
  const device = storage([
    "opengeni:native:a1:opengeni.optimistic-sends.v1:w%00s",
    "opengeni:native:a1:opengeni.pending-composer.v1:w%00s",
    "opengeni:native:a1:opengeni:decision-cards:unsent:user:a",
    "opengeni:native:a1:opengeni:decision-cards:drafts:user:a",
    "opengeni:native:a1:opengeni.something-else",
    "opengeni:native:b2:opengeni:decision-cards:unsent:user:b",
    "opengeni:native:a12:opengeni.optimistic-sends.v1:w%00s",
    "opengeni:native:b2:opengeni.optimistic-sends.v1:w%00s",
  ]);
  await forgetAccountUnsentMessages(device, { id: "a1", subjectId: "user:a" });
  expect(device.held).toEqual(
    new Set([
      "opengeni:native:a1:opengeni.something-else",
      "opengeni:native:b2:opengeni:decision-cards:unsent:user:b",
      "opengeni:native:a12:opengeni.optimistic-sends.v1:w%00s",
      "opengeni:native:b2:opengeni.optimistic-sends.v1:w%00s",
    ]),
  );
});

test("signing out says what on the cards would be lost, and nothing when there is none", () => {
  expect(unsentCardsWarning(0)).toBe("");
  expect(unsentCardsWarning(1)).toContain("on 1 card hasn't been sent and will be deleted");
  expect(unsentCardsWarning(3)).toContain("on 3 cards");
});

test("unreadable storage never stops a sign-out", async () => {
  await forgetAccountUnsentMessages(
    {
      getAllKeys: async () => {
        throw new Error("locked");
      },
      multiRemove: async () => undefined,
    },
    { id: "a1", subjectId: "user:a" },
  );
});
