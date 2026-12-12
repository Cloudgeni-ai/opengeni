import { describe, expect, test } from "bun:test";
import {
  resolveWorkspaceAgentHumanInputEnabled,
  UpdateWorkspaceSettingsRequest,
  WorkspaceSettingsSchema,
} from "../src/index";

// The retired `earlierTurnToolOutput` workspace setting: callers may still send
// it and stored values stay, but nothing reads it.
describe("the retired earlierTurnToolOutput setting", () => {
  test("the settings API still accepts keep, clear and null, and only those", () => {
    for (const value of ["keep", "clear", null]) {
      expect(
        UpdateWorkspaceSettingsRequest.safeParse({ earlierTurnToolOutput: value }).success,
      ).toBe(true);
    }
    expect(UpdateWorkspaceSettingsRequest.safeParse({ earlierTurnToolOutput: "x" }).success).toBe(
      false,
    );
  });

  test("a stored value never fails the rest of the workspace settings", () => {
    for (const value of ["clear", "keep", null, "summarize"]) {
      const settings = { earlierTurnToolOutput: value, agentHumanInputEnabled: false };
      expect(WorkspaceSettingsSchema.safeParse(settings).success).toBe(true);
      expect(resolveWorkspaceAgentHumanInputEnabled(settings)).toBe(false);
    }
  });
});
