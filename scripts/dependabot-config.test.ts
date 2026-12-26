import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { parse } from "yaml";

type Update = {
  "package-ecosystem": string;
  directory?: string;
  directories?: string[];
  "exclude-paths"?: string[];
  schedule: { interval: string; day?: string; time?: string; timezone?: string };
  cooldown?: Record<string, unknown>;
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
    expect(bun.map((update) => update["open-pull-requests-limit"])).toEqual([5, 3]);
    expect(bun.map((update) => update.schedule)).toEqual([
      { interval: "weekly", day: "sunday", time: "03:00", timezone: "Europe/Oslo" },
      { interval: "weekly", day: "saturday", time: "03:00", timezone: "Europe/Oslo" },
    ]);
  });

  // Dependabot puts a package in the group with the most specific pattern. While a
  // group's PR is open it skips every package in that group, so only one may use "*".
  test("keeps held packages out of the weekly root group", () => {
    const { "bun-held": held, ...others } = bun[0]?.groups ?? {};
    // Dependabot opens group PRs in this order, so the weekly one gets a place first.
    expect(Object.keys(bun[0]?.groups ?? {})).toEqual([
      "bun-security",
      "bun-minor-and-patch",
      "bun-held",
    ]);
    // No update types: the reminder also takes the majors of these packages.
    expect(Object.keys(held ?? {}).sort()).toEqual(["applies-to", "patterns"]);
    expect(held?.["applies-to"]).toBe("version-updates");
    expect(held?.patterns).toContain("@openai/agents*");
    expect(held?.patterns).toContain("openai");
    expect(held?.patterns).not.toContain("*");
    expect(Object.entries(others)).toEqual([
      ["bun-security", { "applies-to": "security-updates", patterns: ["*"] }],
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

  // Bun only warns when a patch no longer matches, and an override wins over the
  // version a PR asks for, so neither may move in the weekly PR.
  test("holds every direct dependency that is patched or pinned by an override", () => {
    const root = new URL("..", import.meta.url).pathname;
    const manifest = (path: string) => JSON.parse(readFileSync(`${root}/${path}`, "utf8"));
    const { workspaces, patchedDependencies, overrides } = manifest("package.json");
    const globs: string[] = workspaces.packages ?? workspaces;
    const excluded = globs.filter((glob) => glob.startsWith("!")).map((glob) => glob.slice(1));
    const paths = globs
      .filter((glob) => !glob.startsWith("!"))
      .flatMap((glob) => [...new Bun.Glob(`${glob}/package.json`).scanSync(root)])
      .filter((path) => !excluded.includes(path.replace(/\/package\.json$/, "")));
    const direct = new Set(
      ["package.json", ...paths].map(manifest).flatMap((entry) =>
        Object.keys({
          ...entry.dependencies,
          ...entry.devDependencies,
          ...entry.optionalDependencies,
          ...entry.peerDependencies,
        }),
      ),
    );
    const fixed = [
      ...Object.keys(patchedDependencies).map((key) => key.slice(0, key.lastIndexOf("@"))),
      ...Object.keys(overrides).filter((name) => typeof overrides[name] === "string"),
    ].filter((name) => direct.has(name));
    const held = (bun[0]?.groups?.["bun-held"]?.patterns ?? []).map(
      (pattern) => new Bun.Glob(pattern),
    );

    expect(fixed).toContain("zod");
    expect(fixed).toContain("@grpc/grpc-js");
    expect(fixed.filter((name) => !held.some((glob) => glob.match(name)))).toEqual([]);
  });

  // Dependabot opens nothing more once the limit is reached, so the root needs places
  // for its groups and for a few single majors.
  test("leaves room under the root limit for single majors", () => {
    const groups = Object.values(bun[0]?.groups ?? {}).filter(
      (group) => group["applies-to"] === "version-updates",
    );
    expect(groups).toHaveLength(2);
    expect(bun[0]?.["open-pull-requests-limit"]).toBeGreaterThan(groups.length);
  });

  test("waits 7 days before a version update of an action or package", () => {
    const updated = updates.filter((update) =>
      ["bun", "github-actions"].includes(update["package-ecosystem"]),
    );
    expect(updated.map((update) => update.cooldown)).toEqual([
      { "default-days": 7 },
      { "default-days": 7 },
      { "default-days": 7 },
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
