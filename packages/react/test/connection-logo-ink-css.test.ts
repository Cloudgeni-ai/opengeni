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

async function rules(file = "connect.css"): Promise<Map<string, Record<string, string>>> {
  const css = await readFile(join(import.meta.dir, "..", "styles", file), "utf8");
  const found = new Map<string, Record<string, string>>();
  parse(css).walkRules((rule: Rule) => {
    const declarations: Record<string, string> = {};
    rule.walkDecls((declaration) => {
      declarations[declaration.prop] = declaration.value;
    });
    // A selector repeated (say, inside @supports) adds to what it already sets.
    const selector = rule.selector.replace(/\s+/g, " ").trim();
    found.set(selector, { ...found.get(selector), ...declarations });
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

// With the theme tokens, a one-colour mark's plate and ink come from the same
// theme, including the default dark theme that has no theme marker; otherwise
// a black mark would turn white on a white plate.
describe("one-colour logos with the theme tokens", () => {
  test("each theme sets the plate beside the ink", async () => {
    const tokens = await rules("tokens.css");
    expect(tokens.get(":root")).toMatchObject({
      "--og-logo-dark-ink-filter": "invert(1)",
      "--og-logo-ink-plate": "var(--og-color-surface-2)",
    });
    expect(tokens.get(`[data-og-theme="light"], .og-light`)).toMatchObject({
      "--og-logo-dark-ink-filter": "none",
      "--og-logo-ink-plate": "var(--og-color-surface-1)",
    });
    // Without the tokens the plate var is unset, so the tile keeps its light plate.
    const connect = await rules();
    expect(connect.get(".og-connection-logo[data-ink]")?.["--og-connection-mark-plate"]).toBe(
      "var(--og-logo-ink-plate)",
    );
  });

  test("compiled.css carries the plate's dark default with no theme marker", async () => {
    const compiled = await readFile(join(import.meta.dir, "..", "styles", "compiled.css"), "utf8");
    expect(compiled).toContain(
      "--_og-logo-ink-plate: var(--og-logo-ink-plate, var(--og-color-surface-2));",
    );
    expect(compiled).toContain("--og-connection-mark-plate: var(--_og-logo-ink-plate);");
  });
});
