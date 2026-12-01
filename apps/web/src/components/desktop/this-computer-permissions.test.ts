import { describe, expect, mock, test } from "bun:test";

import { permissionListRows, type PermissionReport } from "./this-computer-permissions";

function report(
  id: PermissionReport["id"],
  usedBy: string,
  granted: boolean,
  request = mock(() => undefined),
): PermissionReport {
  return { id, usedBy, granted, request };
}

describe("This computer's macOS permissions", () => {
  test("each permission is listed once, naming every feature that uses it", () => {
    const rows = permissionListRows([
      report("accessibility", "computer use", true),
      report("screenRecording", "computer use", true),
      report("screenRecording", "App-shots", true),
      report("accessibility", "App-shots", true),
      report("accessibility", "dictation", true),
      report("microphone", "dictation, voice chats and meetings", true),
    ]);
    expect(rows.map((row) => row.label)).toEqual([
      "Screen Recording",
      "Accessibility",
      "Microphone",
    ]);
    expect(rows.map((row) => row.description)).toEqual([
      "For computer use and App-shots.",
      "For computer use, App-shots and dictation.",
      "For dictation, voice chats and meetings.",
    ]);
  });

  test("allowed only when every feature says so; Allow asks the first one still missing it", () => {
    const computerUse = mock(() => undefined);
    const appShots = mock(() => undefined);
    const [row] = permissionListRows([
      report("screenRecording", "computer use", true, computerUse),
      report("screenRecording", "App-shots", false, appShots),
    ]);
    expect(row?.granted).toBe(false);
    row?.request();
    expect(appShots).toHaveBeenCalledTimes(1);
    expect(computerUse).not.toHaveBeenCalled();
  });

  test("nothing to list when no feature reports a permission", () => {
    expect(permissionListRows([])).toEqual([]);
  });
});
