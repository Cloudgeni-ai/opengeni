import { describe, expect, test } from "bun:test";
import { Glob } from "bun";
import { renderToStaticMarkup } from "react-dom/server";
import { createElement } from "react";

import { Skeleton } from "../src/ui/skeleton";

// One component per job (apps/web/DESIGN.md "Which control when"): places on a
// page are underline tabs, up to about 5 short options a SegmentedControl, a period the
// "Period" SegmentedControl, and search a ToolbarSearch in a Toolbar. These guards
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
    expect(shell).toMatch(/<div\b[^>]*\sdata-canvas\b/);
  });

  test("the console's period is a segmented control, not a menu", async () => {
    const shared = await Bun.file(`${repo}/apps/web/src/routes/console/console-shared.tsx`).text();
    const start = shared.indexOf("export function RangeControl");
    expect(start).toBeGreaterThan(-1);
    const end = shared.indexOf("\n}\n", start);
    const control = shared.slice(start, end);
    expect(control).toContain("<SegmentedControl");
    expect(control).toContain('aria-label="Period"');
    expect(control).not.toContain("SelectMenu");
  });

  test("no period is a menu: few periods are one click away", async () => {
    const offenders = (await productSources())
      .filter(({ text }) => /<SelectMenu\b[^>]*aria-label="Period"/s.test(text))
      .map(({ path }) => path);
    expect(offenders).toEqual([]);
  });
});

describe("loading placeholders never blink", () => {
  test("a skeleton stays invisible for its first 250ms, then fades into the pulse", async () => {
    const markup = renderToStaticMarkup(createElement(Skeleton, { className: "h-4" }));
    expect(markup).toContain("animate-og-skeleton");
    expect(markup).not.toContain("animate-og-tw-pulse");
    const css = await Bun.file(`${repo}/packages/react/styles/index.css`).text();
    expect(css).toMatch(/--animate-og-skeleton:\s*og-skeleton-reveal \S+ \S+ 250ms backwards/);
    expect(css).toMatch(/@keyframes og-skeleton-reveal \{\s*from \{\s*opacity: 0;/);
  });

  test("the wait applies once inside DelayedSkeleton and also under reduced motion", async () => {
    const css = await Bun.file(`${repo}/packages/react/styles/index.css`).text();
    expect(css).toMatch(
      /\[data-og-delayed-skeleton\] \.animate-og-skeleton \{\s*animation-delay: 0ms/,
    );
    expect(css).toMatch(
      /prefers-reduced-motion: reduce\) \{\s*\.animate-og-skeleton\.animate-og-skeleton \{\s*animation: og-skeleton-reveal \S+ \S+ 250ms backwards;/,
    );
    // Motion variants would drop the wait (motion-safe:) or the reveal (motion-reduce:).
    const offenders = (await productSources())
      .filter(({ text }) =>
        /motion-(safe|reduce):animate-og-skeleton|animate-og-skeleton[^"`]*motion-reduce:animate-none/.test(
          text,
        ),
      )
      .map(({ path }) => path);
    expect(offenders).toEqual([]);
  });
});
