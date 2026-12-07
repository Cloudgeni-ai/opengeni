import { describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { parse, type Rule } from "postcss";

// A host may use connect.css alone, without the theme tokens. A one-colour
// mark must stay visible there too: wherever connect.css takes the light plate
// away (dark themes), it also turns a dark mark light on its own, and where it
// keeps the light plate (light themes) it turns a light mark dark.

const DARK = ':where(.dark, [data-og-theme="dark"])';
const LIGHT = ':where([data-og-theme="light"])';

async function rules(): Promise<Map<string, Record<string, string>>> {
  const css = await readFile(join(import.meta.dir, "..", "styles", "connect.css"), "utf8");
  const found = new Map<string, Record<string, string>>();
  parse(css).walkRules((rule: Rule) => {
    const declarations: Record<string, string> = {};
    rule.walkDecls((declaration) => {
      declarations[declaration.prop] = declaration.value;
    });
    found.set(rule.selector.replace(/\s+/g, " ").trim(), declarations);
  });
  return found;
}

describe("one-colour logos in connect.css alone", () => {
  test("a dark theme drops the light plate and turns a dark mark light itself", async () => {
    const css = await rules();
    expect(css.get(`${DARK} .og-connection-logo[data-ink]`)?.["--og-connection-mark-plate"]).toBe(
      "var(--og-connection-icon-background, var(--og-color-surface-2,#232323))",
    );
    // Without the tokens the filter still inverts, so the mark is never black on a dark tile.
    expect(css.get(`${DARK} .og-connection-logo[data-ink="dark"] img`)?.filter).toBe(
      "var(--og-logo-dark-ink-filter, invert(1))",
    );
  });

  test("a light theme keeps the light plate and turns a light mark dark itself", async () => {
    const css = await rules();
    expect(css.get(`${LIGHT} .og-connection-logo`)?.["--og-connection-mark-plate"]).toBe(
      "var(--og-color-surface,#ffffff)",
    );
    expect(css.get(`${LIGHT} .og-connection-logo[data-ink="light"] img`)?.filter).toBe(
      "var(--og-logo-light-ink-filter, invert(1))",
    );
  });
});
