import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { parse } from "yaml";

type Update = { "package-ecosystem": string; directory?: string; directories?: string[] };

describe("Dependabot", () => {
  test("updates each separately locked Bun project on its own", () => {
    const { updates } = parse(
      readFileSync(new URL("../.github/dependabot.yml", import.meta.url), "utf8"),
    ) as { updates: Update[] };
    const bun = updates.filter((update) => update["package-ecosystem"] === "bun");
    expect(bun.map(({ directory, directories }) => directories ?? directory)).toEqual([
      "/",
      "/apps/mobile",
    ]);
  });
});
