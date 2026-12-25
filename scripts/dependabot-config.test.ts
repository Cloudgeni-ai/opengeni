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

  test("leaves Expo and React Native majors to an SDK upgrade", () => {
    const names = [
      "expo",
      "expo-*",
      "@expo/*",
      "react-native",
      "react-native-*",
      "@react-native/*",
      "@react-native-*/*",
    ];
    for (const update of bun) {
      expect(update.ignore?.map((rule) => rule["dependency-name"])).toEqual(names);
    }
  });

  // GitHub applies a rule without update-types, or with versions, to security updates too.
  test("never ignores a security update", () => {
    for (const rule of updates.flatMap((update) => update.ignore ?? [])) {
      expect(rule).toEqual({
        "dependency-name": expect.any(String),
        "update-types": ["version-update:semver-major"],
      });
    }
  });
});
