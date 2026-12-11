import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  BACKFILL_DIST_TAG,
  registryLatest,
  releaseDistTag,
  wouldMoveLatestBack,
} from "./npm-latest-guard";
import { repoRoot } from "./publishable-workspaces";

const latestOf =
  (tags: Record<string, string | null>) =>
  async (name: string): Promise<string | null> =>
    tags[name] ?? null;

describe("npm latest never moves back", () => {
  test("compares versions by semver, not by text", () => {
    expect(wouldMoveLatestBack("6.44.0", "6.48.0")).toBe(true);
    expect(wouldMoveLatestBack("6.9.0", "6.10.0")).toBe(true);
    expect(wouldMoveLatestBack("6.10.0", "6.9.0")).toBe(false);
    expect(wouldMoveLatestBack("6.48.0", "6.48.0")).toBe(false);
    expect(wouldMoveLatestBack("6.49.0", "6.48.0")).toBe(false);
    expect(wouldMoveLatestBack("6.48.0-canary.1", "6.48.0")).toBe(true);
    expect(wouldMoveLatestBack("1.0.0", null)).toBe(false);
    expect(() => wouldMoveLatestBack("6.48", "6.48.0")).toThrow("not a semver version");
    expect(() => wouldMoveLatestBack("6.48.0", "latest")).toThrow("not a semver version");
  });

  test("a stale publication is tagged backfill for every package and says why", async () => {
    const logs: string[] = [];
    const tag = await releaseDistTag(
      [
        { name: "@opengeni/sdk", version: "6.44.0" },
        { name: "@opengeni/contracts", version: "6.44.0" },
        { name: "@opengeni/new-package", version: "6.44.0" },
      ],
      latestOf({ "@opengeni/sdk": "6.48.0", "@opengeni/contracts": "6.44.0" }),
      (message) => logs.push(message),
    );
    expect(tag).toBe(BACKFILL_DIST_TAG);
    expect(logs).toEqual([
      "@opengeni/sdk@6.44.0 is lower than npm latest 6.48.0",
      "Publishing under dist-tag backfill; npm latest stays unchanged because 1 of 3 packages would move it back.",
    ]);
  });

  test("a current or newer publication, or a new package, keeps latest", async () => {
    const logs: string[] = [];
    const tag = await releaseDistTag(
      [
        { name: "@opengeni/sdk", version: "6.49.0" },
        { name: "@opengeni/contracts", version: "6.49.0" },
        { name: "opengeni", version: "6.49.0" },
      ],
      latestOf({ "@opengeni/sdk": "6.48.0", "@opengeni/contracts": "6.49.0" }),
      (message) => logs.push(message),
    );
    expect(tag).toBe("latest");
    expect(logs).toEqual([]);
  });

  test("an unreadable latest fails instead of publishing as latest", async () => {
    await expect(
      releaseDistTag(
        [{ name: "@opengeni/sdk", version: "6.49.0" }],
        async () => {
          throw new Error("registry unreachable");
        },
        () => {},
      ),
    ).rejects.toThrow("registry unreachable");
  });

  test("reads latest uncached, and a missing scoped package has none", async () => {
    const urls: string[] = [];
    const request = async (url: string) => {
      urls.push(url);
      if (url.includes("/-/package/%40opengeni%2Fsdk/")) {
        return Response.json({ latest: "6.48.0", canary: "6.49.1-canary.1" });
      }
      if (url.includes("/-/package/")) return new Response('"Unauthorized"', { status: 401 });
      return Response.json({ error: "Not found" }, { status: 404 });
    };
    expect(await registryLatest("@opengeni/sdk", request)).toBe("6.48.0");
    expect(await registryLatest("@opengeni/new-package", request)).toBeNull();
    expect(urls).toEqual([
      "https://registry.npmjs.org/-/package/%40opengeni%2Fsdk/dist-tags?write=true",
      "https://registry.npmjs.org/-/package/%40opengeni%2Fnew-package/dist-tags?write=true",
      "https://registry.npmjs.org/%40opengeni%2Fnew-package?write=true",
    ]);
  });

  test("registry errors are retried, then fail", async () => {
    let calls = 0;
    const flaky = async () => {
      calls += 1;
      return calls < 3 ? new Response("", { status: 503 }) : Response.json({ latest: "6.48.0" });
    };
    expect(await registryLatest("opengeni", flaky, async () => {})).toBe("6.48.0");
    await expect(
      registryLatest(
        "opengeni",
        async () => new Response("", { status: 500 }),
        async () => {},
      ),
    ).rejects.toThrow("Could not read npm latest for opengeni");
  });

  test("every stable publication path decides its dist-tag with the guard", () => {
    const script = readFileSync(join(repoRoot, "scripts/release-publish.sh"), "utf8");
    const guard = script.indexOf('release_dist_tag="$(bun scripts/npm-latest-guard.ts)"');
    expect(guard).toBeGreaterThan(script.indexOf("bun scripts/publish-unscoped-first.ts"));
    expect(guard).toBeLessThan(script.indexOf("bun node_modules/@changesets/cli/bin.js publish"));
    expect(script).toContain("bun node_modules/@changesets/cli/bin.js publish --tag backfill");
    const stable = readFileSync(join(repoRoot, "scripts/publish-stable.ts"), "utf8");
    expect(stable).toContain("await releaseDistTag(");
    expect(stable).toContain(
      'run("npm", ["publish", "--tag", tag, "--access", "public"], pkg.dir);',
    );
    expect(stable).not.toContain('"--tag", "latest"');
  });
});
