import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { parse } from "yaml";

type Update = {
  "package-ecosystem": string;
  directory?: string;
  directories?: string[];
  "exclude-paths"?: string[];
  schedule: { interval: string; day?: string; time?: string; timezone?: string };
  "open-pull-requests-limit"?: number;
  groups?: Record<
    string,
    { "applies-to"?: string; patterns?: string[]; "update-types"?: string[] }
  >;
  ignore?: { "dependency-name"?: string; "update-types"?: string[]; versions?: string[] }[];
};

const { updates } = parse(
  readFileSync(new URL("../.github/dependabot.yml", import.meta.url), "utf8"),
) as { updates: Update[] };
const bun = updates.filter((update) => update["package-ecosystem"] === "bun");

describe("Dependabot", () => {
  test("updates each separately locked Bun project on its own", () => {
    expect(
      bun.map((update) => [update.directories ?? update.directory, update["exclude-paths"]]),
    ).toEqual([
      ["/", ["apps/mobile/**"]],
      ["/apps/mobile", undefined],
    ]);
  });

  test("keeps Bun updates from crowding out the merge queue", () => {
    expect(bun.map((update) => update["open-pull-requests-limit"])).toEqual([3, 3]);
    expect(bun.map((update) => update.schedule)).toEqual([
      { interval: "weekly", day: "sunday", time: "03:00", timezone: "Europe/Oslo" },
      { interval: "weekly", day: "saturday", time: "03:00", timezone: "Europe/Oslo" },
    ]);
  });

  // A dependency joins the first group it matches, so the order matters.
  test("keeps the patched Agents SDK out of the weekly root group", () => {
    expect(Object.entries(bun[0]?.groups ?? {})).toEqual([
      ["bun-security", { "applies-to": "security-updates", patterns: ["*"] }],
      [
        "bun-agents-sdk",
        { "applies-to": "version-updates", patterns: ["@openai/agents*", "openai"] },
      ],
      [
        "bun-minor-and-patch",
        {
          "applies-to": "version-updates",
          patterns: ["*"],
          "update-types": ["minor", "patch"],
        },
      ],
    ]);
  });

  test("leaves Expo and React Native upgrades to an SDK upgrade", () => {
    const major = "version-update:semver-major";
    const minor = "version-update:semver-minor";
    const patch = "version-update:semver-patch";
    const expo = [
      ["expo", major],
      ["expo-*", major],
      ["@expo/*", major],
    ];
    expect(
      bun.map((update) =>
        update.ignore?.map((rule) => [rule["dependency-name"], ...(rule["update-types"] ?? [])]),
      ),
    ).toEqual([
      [
        ...expo,
        ["react-native", major, minor],
        ["react-native-*", major],
        ["react-native-reanimated", minor],
        ["react-native-worklets", minor],
        ["@react-native/*", major],
        ["@react-native-*/*", major],
      ],
      [
        ...expo,
        ["react*", major, minor, patch],
        ["@react-native*", major, minor, patch],
        ["@types/react*", major, minor],
      ],
    ]);
  });

  // GitHub applies a rule without update-types, or with versions, to security updates too.
  test("never ignores a security update", () => {
    for (const rule of updates.flatMap((update) => update.ignore ?? [])) {
      expect(Object.keys(rule).sort()).toEqual(["dependency-name", "update-types"]);
      expect(rule["update-types"]).not.toBeEmpty();
      for (const type of rule["update-types"] ?? []) expect(type).toStartWith("version-update:");
    }
  });
});
