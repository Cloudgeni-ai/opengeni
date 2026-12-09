import { expect, test } from "bun:test";
import { HOME_LIST_COMPOSER_GAP, homeListBottomPadding, homeWelcomeVisible } from "./home-layout";

test("the welcome line is only for a workspace known to have no chats", () => {
  expect(homeWelcomeVisible({ listKnown: true, chatCount: 0 })).toBe(true);
  expect(homeWelcomeVisible({ listKnown: true, chatCount: 3 })).toBe(false);
});

test("the welcome line never flashes in before the list is known", () => {
  expect(homeWelcomeVisible({ listKnown: false, chatCount: 0 })).toBe(false);
});

test("the last chat scrolls clear of the composer floating over the list", () => {
  expect(homeListBottomPadding(0)).toBe(HOME_LIST_COMPOSER_GAP);
  expect(homeListBottomPadding(118.4)).toBe(118 + HOME_LIST_COMPOSER_GAP);
  expect(homeListBottomPadding(-5)).toBe(HOME_LIST_COMPOSER_GAP);
});
