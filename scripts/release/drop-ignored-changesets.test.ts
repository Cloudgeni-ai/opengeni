import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  changesetPackages,
  dropIgnoredChangesets,
  ignoredOnlyChangesets,
} from "./drop-ignored-changesets";

const chart = "deploy/helm/opengeni";

async function withRepository(
  changesets: Record<string, string>,
  run: (root: string) => Promise<void>,
): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "chart-changelog-"));
  try {
    await mkdir(join(root, ".changeset"), { recursive: true });
    await mkdir(join(root, chart), { recursive: true });
    await writeFile(
      join(root, ".changeset/config.json"),
      JSON.stringify({ ignore: ["opengeni-web", "@opengeni/deployment"] }),
    );
    for (const [name, source] of Object.entries(changesets)) {
      await writeFile(join(root, ".changeset", name), source);
    }
    await run(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

const pendingNotes = async (root: string) =>
  (await readdir(join(root, ".changeset"))).filter((name) => name.endsWith(".md")).sort();
const changelog = (root: string) => readFile(join(root, chart, "CHANGELOG.md"), "utf8");
const note = (packages: string[], text: string) =>
  `---\n${packages.map((name) => `"${name}": patch\n`).join("")}---\n\n${text}\n`;

describe("ignored-package changesets", () => {
  test("parses quoted and unquoted package names", () => {
    expect(
      changesetPackages('---\n"opengeni-web": patch\n@opengeni/sdk: minor\n---\n\nNote.\n'),
    ).toEqual(["opengeni-web", "@opengeni/sdk"]);
    expect(changesetPackages("---\n---\n\nEmpty.\n")).toEqual([]);
    expect(changesetPackages("No front matter.\n")).toBeUndefined();
  });

  test("selects only changesets whose every package is ignored", async () => {
    const directory = await mkdtemp(join(tmpdir(), "ignored-changesets-"));
    try {
      await writeFile(join(directory, "README.md"), "# Changesets\n");
      await writeFile(join(directory, "config.json"), "{}\n");
      await writeFile(join(directory, "web-only.md"), '---\n"opengeni-web": patch\n---\n\nWeb.\n');
      await writeFile(
        join(directory, "mixed.md"),
        '---\n"opengeni-web": patch\n"@opengeni/sdk": patch\n---\n\nMixed.\n',
      );
      await writeFile(join(directory, "sdk.md"), '---\n"@opengeni/sdk": minor\n---\n\nSDK.\n');
      await writeFile(join(directory, "empty.md"), "---\n---\n\nEmpty.\n");
      expect(ignoredOnlyChangesets(directory, ["opengeni-web", "@opengeni/testing"])).toEqual([
        "web-only.md",
      ]);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  test("rejects front matter it cannot read instead of guessing", () => {
    expect(() => changesetPackages("---\nnot a package line\n---\n")).toThrow(
      "unrecognized changeset front matter line",
    );
  });
});

describe("chart changelog", () => {
  test("keeps the text of a chart note it removes, newest first", async () => {
    await withRepository(
      {
        "chart.md": note(
          ["@opengeni/deployment"],
          "First line.  \n\n- Restart once.\t\n\t- Tabbed.",
        ),
        "web.md": note(["opengeni-web"], "Web only."),
      },
      async (root) => {
        expect(dropIgnoredChangesets(root)).toEqual(["chart.md", "web.md"]);
        expect(await pendingNotes(root)).toEqual([]);
        const first = await changelog(root);
        expect(first).toContain("\n\n- First line.\n\n  - Restart once.\n    - Tabbed.\n");
        expect(first).not.toContain("Web only.");
        expect(first).not.toMatch(/[ \t]$/m);

        await writeFile(
          join(root, ".changeset/later.md"),
          note(["@opengeni/deployment"], "Later."),
        );
        dropIgnoredChangesets(root);
        const second = await changelog(root);
        expect(second.indexOf("- Later.")).toBeGreaterThan(0);
        expect(second.indexOf("- Later.")).toBeLessThan(second.indexOf("- First line."));
        expect(second.endsWith(first.slice(first.indexOf("<!-- changeset:")))).toBe(true);
        expect(second.match(/^# /gm)).toHaveLength(1);
      },
    );
  });

  test("a second run changes nothing, also after an interrupted removal", async () => {
    const source = note(["@opengeni/deployment"], "Chart change.");
    await withRepository({ "chart.md": source }, async (root) => {
      dropIgnoredChangesets(root);
      const once = await changelog(root);
      expect(dropIgnoredChangesets(root)).toEqual([]);
      expect(await changelog(root)).toBe(once);
      await writeFile(join(root, ".changeset/chart.md"), source);
      expect(dropIgnoredChangesets(root)).toEqual(["chart.md"]);
      expect(await changelog(root)).toBe(once);
      // A later note that reuses the file name is a different note.
      await writeFile(
        join(root, ".changeset/chart.md"),
        note(["@opengeni/deployment"], "Another change."),
      );
      dropIgnoredChangesets(root);
      expect(await changelog(root)).toContain("- Another change.");
      expect(await changelog(root)).toContain("- Chart change.");
    });
  });

  test("keeps every note when the changelog cannot be written", async () => {
    await withRepository(
      {
        "chart.md": note(["@opengeni/deployment"], "Chart change."),
        "web.md": note(["opengeni-web"], "Web."),
      },
      async (root) => {
        // The chart directory is a file here, so nothing can be written into it.
        await rm(join(root, chart), { recursive: true });
        await writeFile(join(root, chart), "not a directory");
        expect(() => dropIgnoredChangesets(root)).toThrow();
        expect(await pendingNotes(root)).toEqual(["chart.md", "web.md"]);
      },
    );
  });

  test("records a mixed note once and leaves it for its released package", async () => {
    await withRepository(
      { "mixed.md": note(["@opengeni/deployment", "@opengeni/sdk"], "Both.") },
      async (root) => {
        expect(dropIgnoredChangesets(root)).toEqual([]);
        expect(dropIgnoredChangesets(root)).toEqual([]);
        expect(await pendingNotes(root)).toEqual(["mixed.md"]);
        expect((await changelog(root)).match(/- Both\./g)).toHaveLength(1);
      },
    );
  });

  test("creates no changelog without a chart note", async () => {
    await withRepository({ "web.md": note(["opengeni-web"], "Web.") }, async (root) => {
      expect(dropIgnoredChangesets(root)).toEqual(["web.md"]);
      expect(await readdir(join(root, chart))).toEqual([]);
    });
  });
});
