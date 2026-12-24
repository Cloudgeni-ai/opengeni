import { describe, expect, test } from "bun:test";
import {
  resolveWorkspaceSessionArchiveIdleDays,
  UpdateWorkspaceSettingsRequest,
  WorkspaceSettingsSchema,
} from "../src/index";

const deployment = { idleDays: 14, maxIdleDays: 90 };
const days = (value: unknown, on: { idleDays: number; maxIdleDays?: number } = deployment) =>
  resolveWorkspaceSessionArchiveIdleDays({ sessionArchiveIdleDays: value }, on);

describe("a workspace's idle time before archiving", () => {
  test("unset follows the deployment's standard, whatever that becomes", () => {
    for (const settings of [undefined, null, {}, { sessionArchiveIdleDays: null }]) {
      expect(resolveWorkspaceSessionArchiveIdleDays(settings, deployment)).toBe(14);
      expect(resolveWorkspaceSessionArchiveIdleDays(settings, { idleDays: 30 })).toBe(30);
    }
  });

  test("its own time counts up to the maximum in force now", () => {
    expect(days(3)).toBe(3);
    expect(days(60)).toBe(60);
    expect(days(365)).toBe(90);
    // An older server reports no maximum and gives no workspace more.
    expect(days(60, { idleDays: 14 })).toBe(14);
  });

  test("an unreadable stored value is unset, and a new one is refused", () => {
    for (const value of [0, -1, 1.5, "7", 4000]) {
      expect(days(value)).toBe(14);
      expect(WorkspaceSettingsSchema.safeParse({ sessionArchiveIdleDays: value }).success).toBe(
        true,
      );
      expect(
        UpdateWorkspaceSettingsRequest.safeParse({ sessionArchiveIdleDays: value }).success,
      ).toBe(false);
    }
    expect(UpdateWorkspaceSettingsRequest.parse({ sessionArchiveIdleDays: null })).toEqual({
      sessionArchiveIdleDays: null,
    });
  });
});
