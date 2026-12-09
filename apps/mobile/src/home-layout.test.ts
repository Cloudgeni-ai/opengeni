import { expect, test } from "bun:test";
import {
  HOME_LIST_COMPOSER_GAP,
  homeListBottomPadding,
  homeListsFromCache,
  homeListsOnScreen,
  homeWelcomeVisible,
} from "./home-layout";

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

test("right after a workspace switch Home shows the new workspace, never the last one", () => {
  const empty: string[] = [];
  const loadedEmptyA = { workspaceId: "A", lists: empty, known: true };
  // B has nothing cached: no chats from A and no welcome until B's list arrives.
  const unknownB = homeListsOnScreen(loadedEmptyA, "B", () =>
    homeListsFromCache("B", undefined, empty),
  );
  expect(unknownB).toEqual({ workspaceId: "B", lists: [], known: false });
  expect(homeWelcomeVisible({ listKnown: unknownB.known, chatCount: unknownB.lists.length })).toBe(
    false,
  );
  // B has a cached list: it shows at once.
  const withChatsA = { workspaceId: "A", lists: ["A-chat"], known: true };
  expect(
    homeListsOnScreen(withChatsA, "B", () => homeListsFromCache("B", ["B-chat"], empty)),
  ).toEqual({ workspaceId: "B", lists: ["B-chat"], known: true });
  // The snapshot already belongs to the workspace in use: it is kept as is.
  expect(homeListsOnScreen(withChatsA, "A", () => homeListsFromCache("A", [], empty))).toBe(
    withChatsA,
  );
});
