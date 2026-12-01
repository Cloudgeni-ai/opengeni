import { describe, expect, test } from "bun:test";
import { Glob } from "bun";
import { renderToStaticMarkup } from "react-dom/server";
import { createElement } from "react";

import { Skeleton } from "../src/ui/skeleton";

// One component per job (apps/web/DESIGN.md "Which control when"): places on a
// page are underline tabs, 2-4 short filters a SegmentedControl, a period the
// "Period" SelectMenu, and search a ToolbarSearch in a Toolbar. These guards
// keep hand-built look-alikes from coming back.
const repo = `${import.meta.dir}/../../..`;
const ROOTS = ["apps/web/src", "packages/react/src"];

async function productSources(): Promise<{ path: string; text: string }[]> {
  const files: { path: string; text: string }[] = [];
  for (const root of ROOTS) {
    for await (const path of new Glob("**/*.{ts,tsx}").scan(`${repo}/${root}`)) {
      if (/\.test\.tsx?$|(^|\/)dev\/|test-router/.test(path)) continue;
      files.push({
        path: `${root}/${path}`,
        text: await Bun.file(`${repo}/${root}/${path}`).text(),
      });
    }
  }
  return files;
}

// Search inputs that are not the shared ToolbarSearch, each with its reason.
const OWN_SEARCH_INPUTS: Record<string, string> = {
  "packages/react/src/ui/toolbar.tsx": "ToolbarSearch itself",
  "packages/react/src/connection-discovery.tsx": "unstyled embeddable widget (host styles it)",
  "packages/react/src/connect-chooser.tsx": "unstyled embeddable widget (host styles it)",
  "packages/react/src/app/components/session/conversation-find.tsx":
    "find-in-chat bar with match count and next/previous",
  "packages/react/src/app/components/session/session-search-dialog.tsx":
    "search dialog's own command-style field",
};

describe("one control per job", () => {
  test("search fields are the shared ToolbarSearch", async () => {
    const offenders = (await productSources())
      .filter(({ path, text }) => /\stype="search"/.test(text) && !(path in OWN_SEARCH_INPUTS))
      .map(({ path }) => path);
    expect(offenders).toEqual([]);
  });

  test("nothing renders the old filled tabs; places use LineTabs", async () => {
    const offenders = (await productSources())
      .filter(
        ({ path, text }) => path !== "packages/react/src/ui/tabs.tsx" && /ui\/tabs["']/.test(text),
      )
      .map(({ path }) => path);
    expect(offenders).toEqual([]);
  });

  test("the console content pane paints the app canvas, like the main and settings rails", async () => {
    const shell = await Bun.file(`${repo}/apps/web/src/routes/console/shell.tsx`).text();
    expect(shell).toMatch(/<div data-canvas /);
  });

  test("the console's period is the Period menu, not a segmented control", async () => {
    const shared = await Bun.file(`${repo}/apps/web/src/routes/console/console-shared.tsx`).text();
    const control = shared.slice(shared.indexOf("export function RangeControl"));
    expect(control).toContain("<SelectMenu");
    expect(control).toContain('aria-label="Period"');
  });
});

describe("loading placeholders never blink", () => {
  test("a skeleton stays invisible for its first 250ms, then fades into the pulse", async () => {
    const markup = renderToStaticMarkup(createElement(Skeleton, { className: "h-4" }));
    expect(markup).toContain("animate-og-skeleton");
    expect(markup).not.toContain("animate-pulse");
    const css = await Bun.file(`${repo}/packages/react/styles/index.css`).text();
    expect(css).toMatch(/--animate-og-skeleton:\s*og-skeleton-reveal \S+ \S+ 250ms backwards/);
    expect(css).toMatch(/@keyframes og-skeleton-reveal \{\s*from \{\s*opacity: 0;/);
  });
});
