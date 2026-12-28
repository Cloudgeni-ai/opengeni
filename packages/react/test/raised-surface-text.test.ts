import { describe, expect, test } from "bun:test";

// What quiet text is on each surface: subtle on the page and Surface 1-2,
// muted on a raised fill (Surface 3, the selected row, the hover wash). The
// background utilities decide, so the numbers in design-token-contrast.test.ts
// and host-theme.test.tsx only hold while no raised fill escapes the rule.
const root = `${import.meta.dir}/../../..`;
const sheets = [
  { file: "packages/react/styles/index.css", prefix: "og-", surface: "surface-1" },
  { file: "packages/react/styles/app.css", prefix: "", surface: "surface" },
];

for (const { file, prefix, surface } of sheets) {
  describe(file, async () => {
    const css = await Bun.file(`${root}/${file}`).text();
    const quiet = (utility: string) =>
      new RegExp(`@utility ${utility} \\{[^}]*--_og-fg-subtle: ([^;]+);`).exec(css)?.[1];

    test("raised fills turn subtle text into muted text", () => {
      for (const name of ["surface-3", "selection", "hover"]) {
        expect([name, quiet(`bg-${prefix}${name}`)]).toEqual([name, "var(--og-color-fg-muted)"]);
      }
      expect(quiet(`${prefix}hover-layer`)).toBe("var(--og-color-fg-muted)");
    });

    test("an opaque lower surface returns to subtle", () => {
      for (const name of ["canvas", "bg", surface, "surface-2"]) {
        expect([name, quiet(`bg-${prefix}${name}`)]).toEqual([name, "initial"]);
      }
    });

    test("the text utilities follow the surface, and the public token stays", () => {
      expect(css).toContain(
        `--color-${prefix}fg-subtle: var(--_og-fg-subtle, var(--og-color-fg-subtle));`,
      );
    });
  });
}

// `/90` and `var()` fills compile to other utilities. A file that has one and
// shows subtle text says `og-raised` beside the fill, or is listed here with
// the reason its fill never holds subtle text.
const OTHER_RAISED_FILL =
  /bg-(?:og-)?(?:surface-3|selection|hover)\/\d+|bg-\[var\(--_?og-session-chrome-(?:row-hover|highlight)\)\]/;
const NO_SUBTLE_TEXT_ON_IT: Record<string, string> = {
  "packages/react/src/timeline/shared.tsx": "an empty loading pulse",
  "packages/react/src/components/session-chrome/panels.tsx":
    "chips and buttons with their own text color",
  "packages/react/src/components/session-chrome/queue-panel.tsx":
    "a button with inherited status color",
  "packages/react/src/components/session-chrome/view.tsx": "a resize handle that takes fg on focus",
  "packages/react/src/components/session-commands-panel.tsx": "a muted button that takes fg",
  "packages/react/src/components/artifacts/presentation-editor/editor-core.tsx":
    "the backdrop behind the slide",
};

test("a raised fill outside the utilities says so", async () => {
  const unmarked: string[] = [];
  for (const dir of ["packages/react/src", "apps/web/src"]) {
    for await (const path of new Bun.Glob("**/*.{ts,tsx}").scan(`${root}/${dir}`)) {
      const file = `${dir}/${path}`;
      const source = await Bun.file(`${root}/${file}`).text();
      if (!source.includes("fg-subtle") || file in NO_SUBTLE_TEXT_ON_IT) continue;
      for (const [index, line] of source.split("\n").entries()) {
        if (OTHER_RAISED_FILL.test(line) && !line.includes("og-raised")) {
          unmarked.push(`${file}:${index + 1}`);
        }
      }
    }
  }
  expect(unmarked).toEqual([]);
});
