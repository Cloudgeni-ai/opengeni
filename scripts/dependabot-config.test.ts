import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { parse } from "yaml";

type Update = {
  "package-ecosystem": string;
  directory?: string;
  directories?: string[];
  "exclude-paths"?: string[];
};

describe("Dependabot", () => {
  test("updates each separately locked Bun project on its own", () => {
    const { updates } = parse(
      readFileSync(new URL("../.github/dependabot.yml", import.meta.url), "utf8"),
    ) as { updates: Update[] };
    const bun = updates.filter((update) => update["package-ecosystem"] === "bun");
    expect(
      bun.map((update) => [update.directories ?? update.directory, update["exclude-paths"]]),
    ).toEqual([
      ["/", ["apps/mobile/**"]],
      ["/apps/mobile", undefined],
    ]);
  });
});
