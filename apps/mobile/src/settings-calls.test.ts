import { describe, expect, test } from "bun:test";

import {
  ACCOUNT_ROW_TITLE,
  callsSettingsSection,
  ORGANIZATION_SETTINGS_SUBTITLE,
} from "./settings-calls";

const targets = [
  { id: "last", title: "Continue your last session", subtitle: "" },
  { id: "new", title: "Start a new session", subtitle: "" },
] as const;

describe("phone settings", () => {
  test("calls and the wake phrase are one Calls section", () => {
    const section = callsSettingsSection({
      targets,
      selected: "new",
      onChoose: () => undefined,
      wakePhraseName: "Geni",
      onSetUpWakePhrase: () => undefined,
    });
    expect(section.title).toBe("Calls");
    expect(section.rows.map((row) => row.id)).toEqual(["calls-last", "calls-new", "wake-phrase"]);
    expect(section.footer).toContain("“Hey Geni”");
  });

  test("without a wake phrase, Calls only chooses where calls go", () => {
    const section = callsSettingsSection({
      targets,
      selected: "last",
      onChoose: () => undefined,
      wakePhraseName: null,
      onSetUpWakePhrase: () => undefined,
    });
    expect(section.rows.map((row) => row.id)).toEqual(["calls-last", "calls-new"]);
    expect(section.footer).not.toContain("Hey");
  });

  test("rows use the same names as the web settings", () => {
    expect(ORGANIZATION_SETTINGS_SUBTITLE).toBe("Members, models and billing");
    expect(ACCOUNT_ROW_TITLE).toBe("Account");
  });
});
