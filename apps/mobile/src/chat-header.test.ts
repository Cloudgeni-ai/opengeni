import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  CALL_ACTION,
  chatHeaderShowsReturnToCall,
  chatHeaderTitleInset,
  chatMenuCallActions,
} from "./chat-header";

test("the header shows a call button only on a call, as the way back to it", () => {
  expect(chatHeaderShowsReturnToCall(true)).toBe(true);
  expect(chatHeaderShowsReturnToCall(false)).toBe(false);
});

test("off a call, Call leads the ⋯ menu so any chat can still start one", () => {
  expect(chatMenuCallActions(false)).toEqual([{ id: CALL_ACTION, title: "Call", image: "phone" }]);
  expect(chatMenuCallActions(true)).toEqual([]);
});

test("the title gets the room the call button frees, and gives it back on a call", () => {
  expect(chatHeaderTitleInset(false)).toBeLessThan(chatHeaderTitleInset(true));
  // On a call it keeps clear of the green button and ⋯, as before.
  expect(chatHeaderTitleInset(true)).toBe(116);
  // At 390pt a centred title then gets 246pt instead of 158pt.
  expect(390 - 2 * chatHeaderTitleInset(false)).toBe(246);
});

test("the chat header shows no run status under the title", () => {
  const screen = readFileSync(join(import.meta.dir, "../app/session/[id].tsx"), "utf8");
  const title = screen.slice(screen.indexOf("<SessionHeaderTitle"));
  const props = title.slice(0, title.indexOf("/>"));
  expect(props).toContain("status={null}");
  expect(props).not.toContain("statusLabel");
});
