import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import {
  APPEARANCE_KEY,
  APPEARANCE_STYLE_ELEMENT_ID,
  APPEARANCE_STYLE_KEY,
  parseAppearance,
} from "@opengeni/react/app/lib/appearance";

const html = readFileSync(new URL("../../index.html", import.meta.url), "utf8");
const bootstrap = html.match(
  /<script id="opengeni-appearance-bootstrap">([\s\S]*?)<\/script>/,
)![1]!;

describe("appearance before first paint", () => {
  for (const stored of [null, "system", "light", "dark", "invalid"]) {
    for (const systemDark of [true, false]) {
      test(`${stored} with system dark=${systemDark}`, () => {
        const root = {
          dataset: {} as Record<string, string>,
          classList: {
            toggle: (_: string, on: boolean) => {
              dark = on;
            },
          },
        };
        let dark = false;
        runInNewContext(bootstrap, {
          document: { documentElement: root },
          localStorage: {
            getItem: (key: string) => {
              expect([APPEARANCE_KEY, APPEARANCE_STYLE_KEY]).toContain(key);
              return key === APPEARANCE_KEY ? stored : null;
            },
          },
          matchMedia: () => ({ matches: systemDark }),
        });
        const preference = parseAppearance(stored);
        const expected = preference === "system" ? (systemDark ? "dark" : "light") : preference;
        expect(root.dataset.ogTheme).toBe(expected);
        expect(dark).toBe(expected === "dark");
      });
    }
  }
  test("blocked storage falls back to system without breaking startup", () => {
    const root = { dataset: {} as Record<string, string>, classList: { toggle: () => {} } };
    runInNewContext(bootstrap, {
      document: { documentElement: root },
      localStorage: {
        getItem: () => {
          throw new Error("blocked");
        },
      },
      matchMedia: () => ({ matches: false }),
    });
    expect(root.dataset.ogTheme).toBe("light");
  });
  test("the person's saved palette, accent and fonts apply before first paint", () => {
    const root = { dataset: {} as Record<string, string>, classList: { toggle: () => {} } };
    const appended: { id: string; textContent: string }[] = [];
    const css = 'html:root[data-og-theme="dark"]{--og-accent:#3b82f6}';
    runInNewContext(bootstrap, {
      document: {
        documentElement: root,
        head: { append: (element: { id: string; textContent: string }) => appended.push(element) },
        createElement: (tag: string) => {
          expect(tag).toBe("style");
          return { id: "", textContent: "" };
        },
      },
      localStorage: {
        getItem: (key: string) =>
          key === APPEARANCE_KEY ? "dark" : key === APPEARANCE_STYLE_KEY ? css : null,
      },
      matchMedia: () => ({ matches: false }),
    });
    expect(root.dataset.ogTheme).toBe("dark");
    expect(appended).toEqual([{ id: APPEARANCE_STYLE_ELEMENT_ID, textContent: css }]);
  });
});
