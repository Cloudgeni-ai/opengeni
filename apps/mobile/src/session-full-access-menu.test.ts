import { expect, test } from "bun:test";
import {
  FULL_ACCESS_REVOKE_ACTION,
  fullAccessGrantOf,
  fullAccessMenuAction,
} from "./session-full-access-menu";

const off = { active: false, grantedBy: null, grantedAt: null, expiresAt: null };
const state = (values: object = {}) =>
  ({ ...off, canGrant: true, canRevoke: false, workspaceAccess: off, ...values }) as never;
const here = { canRevoke: true, workspaceAccess: { ...off, active: true } };
const titles = (items: { title: string }[] | undefined) => items?.map((each) => each.title);

test("giving full access asks where first, with no time limit first in the workspace", () => {
  const [give] = fullAccessMenuAction(state());
  expect(give!.title).toBe("Give full access");
  const [workspace, everywhere] = give!.subactions!;
  expect(titles(give!.subactions)).toEqual(["In this workspace", "Everywhere"]);
  expect(titles(workspace!.subactions)).toEqual(["No limit", "1 hour", "8 hours", "1 day"]);
  expect(titles(everywhere!.subactions)).toEqual(["1 hour", "8 hours", "1 day", "No limit"]);
  expect(fullAccessGrantOf(workspace!.subactions![0]!.id!)).toEqual({
    reach: "workspace",
    duration: "none",
  });
  expect(fullAccessGrantOf(everywhere!.subactions![0]!.id!)).toEqual({
    reach: "everywhere",
    duration: "1",
  });
});

test("an older server offers access everywhere only", () => {
  const [give] = fullAccessMenuAction(state({ workspaceAccess: undefined }));
  expect(give!.subactions!.map((each) => fullAccessGrantOf(each.id!)?.reach)).toEqual([
    "everywhere",
    "everywhere",
    "everywhere",
    "everywhere",
  ]);
});

test("the menu says how far it reaches, and turns it off", () => {
  const [on] = fullAccessMenuAction(state(here));
  expect(on!.title).toBe("Full access here · No time limit");
  expect(on!.subactions!.at(-1)!.id).toBe(FULL_ACCESS_REVOKE_ACTION);
  expect(fullAccessMenuAction(state({ active: true, canRevoke: true }))[0]!.title).toBe(
    "Full access · No time limit",
  );
  // Someone who can't change it has nothing to choose.
  expect(fullAccessMenuAction(state({ ...here, canGrant: false, canRevoke: false }))).toEqual([]);
  expect(fullAccessMenuAction(state({ canGrant: false }))).toEqual([]);
  expect(fullAccessMenuAction(null)).toEqual([]);
});

test("other menu items give nothing", () => {
  for (const event of [
    "opengeni.copy-link",
    FULL_ACCESS_REVOKE_ACTION,
    "opengeni.full-access.grant:elsewhere:1",
    "opengeni.full-access.grant:workspace:99",
  ])
    expect(fullAccessGrantOf(event)).toBeNull();
});
