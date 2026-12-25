import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { webColorsDark, webColorsLight, webLengths } from "../src/ui/web-tokens.gen";

// The generator needs a browser, so CI can't run it. Without this check the web palette
// can change while the phone keeps the old one. Only plain hex colors are compared by
// value; mixed and oklch colors are compared by name.
const FIX =
  "the web tokens changed: run `bun scripts/generate-native-tokens.ts` against a dev web server";
const css = readFileSync(join(import.meta.dir, "../../react/styles/tokens.css"), "utf8").replace(
  /\/\*[\s\S]*?\*\//g,
  "",
);

/** The declarations of the first top-level block with this selector. */
function tokens(selector: string): Map<string, string> {
  const start = css.indexOf(`\n${selector} {`);
  expect(start).toBeGreaterThan(-1);
  const block = css.slice(css.indexOf("{", start) + 1, css.indexOf("\n}", start));
  return new Map(
    [...block.matchAll(/--og-([a-z0-9-]+):\s*([^;]+);/g)].map(([, name, value]) => [name!, value!]),
  );
}

/** `#rrggbb` as the generator writes it, or null for a color only a browser can resolve. */
function rgb(value: string): string | null {
  const hex = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(value.trim());
  return hex
    ? `rgb(${hex
        .slice(1)
        .map((part) => Number.parseInt(part, 16))
        .join(", ")})`
    : null;
}

for (const [scheme, selector, native] of [
  ["dark", ":root", webColorsDark],
  ["light", ".og-light", webColorsLight],
] as const) {
  test(`the phone's ${scheme} colors are the web's`, () => {
    const web = [...tokens(selector)].filter(([name]) => name.startsWith("color-"));
    const colors: Record<string, string> = native;
    expect(web.map(([name]) => name.slice("color-".length)).sort(), FIX).toEqual(
      Object.keys(colors).sort(),
    );
    const solid = web.flatMap(([name, value]) => {
      const color = rgb(value);
      return color ? [[name.slice("color-".length), color] as const] : [];
    });
    expect(solid.length).toBeGreaterThan(20);
    expect(Object.fromEntries(solid.map(([name]) => [name, colors[name]])), FIX).toEqual(
      Object.fromEntries(solid),
    );
  });
}

test("the phone's type sizes and corners are the web's", () => {
  const web = [...tokens(":root")].filter(([name]) => /^(font-size|radius|space)-/.test(name));
  expect(
    Object.fromEntries(web.map(([name, value]) => [name, Number.parseFloat(value)])),
    FIX,
  ).toEqual(webLengths);
});
