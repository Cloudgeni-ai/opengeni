import { describe, expect, test } from "bun:test";

// The sharp, high-contrast palette (DESIGN.md "Colour"). Pins the agreed values and
// keeps every text step AA-readable on every surface it sits on, in both themes.
const tokens = await Bun.file(`${import.meta.dir}/../styles/tokens.css`).text();

function block(selector: string): Map<string, string> {
  const start = tokens.indexOf(`\n${selector} {`);
  expect(start).toBeGreaterThanOrEqual(0);
  const end = tokens.indexOf("\n}", start + 1);
  const values = new Map<string, string>();
  for (const match of tokens
    .slice(start, end)
    .matchAll(/--og-color-([a-z0-9-]+):\s*(#[0-9a-f]{6})\s*;/gi)) {
    values.set(match[1]!, match[2]!.toLowerCase());
  }
  return values;
}

/** An `oklch()` colour as sRGB hex. */
function oklchHex(lightness: number, chroma: number, hue: number): string {
  const a = chroma * Math.cos((hue * Math.PI) / 180);
  const b = chroma * Math.sin((hue * Math.PI) / 180);
  const l = (lightness + 0.3963377774 * a + 0.2158037573 * b) ** 3;
  const m = (lightness - 0.1055613458 * a - 0.0638541728 * b) ** 3;
  const s = (lightness - 0.0894841775 * a - 1.291485548 * b) ** 3;
  return `#${[
    4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
    -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
    -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s,
  ]
    .map((linear) => {
      const value = linear <= 0.0031308 ? 12.92 * linear : 1.055 * linear ** (1 / 2.4) - 0.055;
      return Math.round(255 * Math.min(1, Math.max(0, value)))
        .toString(16)
        .padStart(2, "0");
    })
    .join("")}`;
}

/** Every solid colour of a theme as hex, with the `oklch()` ones converted. */
function colors(selector: string): Map<string, string> {
  const values = block(selector);
  const start = tokens.indexOf(`\n${selector} {`);
  for (const [, token, l, c, h] of tokens
    .slice(start, tokens.indexOf("\n}", start + 1))
    .matchAll(/--og-color-([a-z0-9-]+):\s*oklch\(([\d.]+) ([\d.]+) ([\d.]+)\)\s*;/g)) {
    values.set(token!, oklchHex(Number(l), Number(c), Number(h)));
  }
  return values;
}

function luminance(hex: string): number {
  const channels = [1, 3, 5].map((index) => {
    const value = Number.parseInt(hex.slice(index, index + 2), 16) / 255;
    return value <= 0.03928 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * channels[0]! + 0.7152 * channels[1]! + 0.0722 * channels[2]!;
}

function contrast(first: string, second: string): number {
  const [hi, lo] = [luminance(first), luminance(second)].sort((x, y) => y - x) as [number, number];
  return (hi + 0.05) / (lo + 0.05);
}

/** Composites `top` at `alpha` over the opaque `bottom`, as sRGB hex. */
function over(top: string, alpha: number, bottom: string): string {
  return `#${[1, 3, 5]
    .map((index) => {
      const mixed =
        Number.parseInt(top.slice(index, index + 2), 16) * alpha +
        Number.parseInt(bottom.slice(index, index + 2), 16) * (1 - alpha);
      return Math.round(mixed).toString(16).padStart(2, "0");
    })
    .join("")}`;
}

const themes = { dark: block(":root"), light: block(".og-light") };

const spec = {
  dark: {
    fg: "#f5f5f5",
    "fg-muted": "#a6a6a6",
    "fg-subtle": "#8c8c8c",
    border: "#363636",
    primary: "#f2f2f2",
    "primary-fg": "#171717",
  },
  light: {
    fg: "#171717",
    "fg-muted": "#525252",
    "fg-subtle": "#6b6b6b",
    border: "#e4e4e4",
    "border-strong": "#c9c9c9",
    primary: "#171717",
    "primary-fg": "#ffffff",
  },
} as const;

const textTokens = ["fg", "fg-label", "fg-muted", "fg-subtle"];
const grounds = ["canvas", "bg", "surface-1", "surface-2"];

for (const [name, values] of Object.entries(themes)) {
  const read = (token: string) => {
    const value = values.get(token);
    expect([token, value === undefined]).toEqual([token, false]);
    return value!;
  };

  describe(`${name} design tokens`, () => {
    test("match the agreed palette", () => {
      for (const [token, value] of Object.entries(spec[name as keyof typeof spec])) {
        expect([token, read(token)]).toEqual([token, value]);
      }
    });

    test("every text step meets WCAG AA on every surface", () => {
      for (const text of textTokens) {
        for (const ground of grounds) {
          const ratio = contrast(read(text), read(ground));
          expect([text, ground, ratio >= 4.5]).toEqual([text, ground, true]);
        }
      }
      // Raised fills: Surface 3, the selected row, and the hover wash over any
      // surface. Subtle text takes the muted step there (raised-surface-text).
      const wash = name === "dark" ? 0.08 : 0.06;
      const raised = {
        "surface-3": read("surface-3"),
        selection: read("selection"),
        ...Object.fromEntries(
          grounds.map((ground) => [`hovered ${ground}`, over(read("fg"), wash, read(ground))]),
        ),
      };
      for (const text of ["fg", "fg-label", "fg-muted"]) {
        for (const [where, ground] of Object.entries(raised)) {
          expect([text, where, contrast(read(text), ground) >= 4.5]).toEqual([text, where, true]);
        }
      }
    });

    test("the solid primary reads clearly", () => {
      expect(contrast(read("primary-fg"), read("primary"))).toBeGreaterThanOrEqual(7);
    });

    test("titles, body and subtle text are distinct steps", () => {
      const surface = read("surface-1");
      const title = contrast(read("fg"), surface);
      const body = contrast(read("fg-muted"), surface);
      const subtle = contrast(read("fg-subtle"), surface);
      expect(title).toBeGreaterThanOrEqual(15);
      expect(title / body).toBeGreaterThanOrEqual(1.9);
      expect(body / subtle).toBeGreaterThanOrEqual(1.15);
    });

    test("page, card and raised surfaces step apart", () => {
      const order = ["canvas", "bg", "surface-2", "surface-3"].map((token) =>
        luminance(read(token)),
      );
      if (name === "dark") {
        expect(luminance(read("canvas"))).toBeLessThan(luminance(read("bg")));
        expect(luminance(read("bg"))).toBeLessThan(luminance(read("surface-1")));
        expect(luminance(read("surface-1"))).toBeLessThan(luminance(read("surface-2")));
        expect(luminance(read("surface-2"))).toBeLessThan(luminance(read("surface-3")));
      } else {
        expect(order[1]!).toBeLessThan(order[0]!);
        expect(order[2]!).toBeLessThan(order[1]!);
        expect(order[3]!).toBeLessThan(order[2]!);
      }
    });
  });
}

// Text on a wash of a tone, such as a status badge or the red confirm button.
// Reads the classes the components really use, so a stronger wash or a fainter
// ink fails here.
describe("text on a tinted fill", async () => {
  const tones = "accent|danger|status-[a-z]+";
  const root = `${import.meta.dir}/../src`;
  const pairs = new Map<string, { ink: string; tone: string; alpha: number }>();
  const faded: string[] = [];
  // Icons only: WCAG asks 3:1 of them.
  const icons = new Set(["realtime/realtime-control/call-buttons.tsx"]);
  for await (const path of new Bun.Glob("**/*.{ts,tsx}").scan({ cwd: root })) {
    for (const [, classes] of (await Bun.file(`${root}/${path}`).text()).matchAll(
      /"([^"\n]*\bog-[^"\n]*)"/g,
    )) {
      const names = classes!.split(/\s+/);
      const inks = names.flatMap(
        (name) =>
          name.match(new RegExp(`^text-og-(fg|fg-label|fg-muted|fg-subtle|${tones})$`))?.[1] ?? [],
      );
      faded.push(
        ...names
          .filter((name) => new RegExp(`^text-og-(${tones})/\\d+$`).test(name))
          .map((name) => `${path}: ${name}`),
      );
      if (icons.has(path)) continue;
      for (const name of names) {
        const wash = name.match(new RegExp(`^(?:hover:)?bg-og-(${tones})/(\\d+)$`));
        if (!wash) continue;
        for (const ink of inks) {
          const pair = { ink, tone: wash[1]!, alpha: Number(wash[2]) / 100 };
          pairs.set(`${ink} on ${pair.tone}/${wash[2]}`, pair);
        }
      }
    }
  }

  test("finds the washes the components use", () => {
    expect([...pairs.keys()]).toEqual(
      expect.arrayContaining([
        "status-failed on status-failed/15",
        "status-waiting on status-waiting/10",
        "fg-muted on status-cancelled/10",
      ]),
    );
  });

  test("never fades a coloured text, which also sits on washes of its colour", () => {
    expect(faded).toEqual([]);
  });

  for (const [theme, selector] of [
    ["dark", ":root"],
    ["light", ".og-light"],
  ] as const) {
    test(`${theme}: meets WCAG AA on every surface`, () => {
      const values = colors(selector);
      const tooFaint = [...pairs].flatMap(([label, { ink, tone, alpha }]) =>
        grounds.flatMap((ground) => {
          const fill = over(values.get(tone)!, alpha, values.get(ground)!);
          const ratio = contrast(values.get(ink)!, fill);
          return ratio >= 4.5 ? [] : [`${label}, ${ground}: ${ratio.toFixed(2)}`];
        }),
      );
      expect(tooFaint).toEqual([]);
    });
  }
});

// The workspace switcher's initial (ScopeSwitcherTrigger's AvatarFallback) sits
// on a 25% `bg-og-accent-deep` tile inside a tinted trigger. Axe cannot judge
// one-letter text, so live acceptance measures it by hand and fails it below
// 4.5:1. Check the ink the component actually uses, in every theme and on
// every trigger it can sit in: the rail (`bg-og-surface-2/50`, hovered
// `bg-og-surface-2`) and SETTINGS_SWITCHER_CLASS (`bg-og-accent-deep/10`, hovered
// `/15`) on the bg or canvas.
describe("workspace switcher initial", async () => {
  const source = await Bun.file(`${import.meta.dir}/../src/ui/scope-switcher-trigger.tsx`).text();
  const index = await Bun.file(`${import.meta.dir}/../styles/index.css`).text();
  const app = await Bun.file(`${import.meta.dir}/../../../apps/web/src/styles.css`).text();

  const utilityToken = (utility: string) =>
    index.match(new RegExp(`--color-${utility}:\\s*var\\(--og-color-([a-z0-9-]+)\\)`))?.[1];
  const fallbackClasses =
    source.match(/<AvatarFallback className="([^"]+)"/)?.[1]?.split(/\s+/) ?? [];
  const ink = fallbackClasses
    .filter((name) => name.startsWith("text-"))
    .map((name) => utilityToken(name.slice("text-".length)))
    .find((token) => token !== undefined);
  const tile = fallbackClasses
    .map((name) => name.match(/^bg-([a-z-]+)\/(\d+)$/))
    .find((match) => match !== null && match !== undefined);

  const simplified = (theme: string) => {
    const start = app.indexOf(`[data-og-simplified-interface][data-og-theme="${theme}"]`);
    const values = new Map<string, string>();
    for (const match of app
      .slice(start, app.indexOf("\n}", start))
      .matchAll(/--og-color-([a-z0-9-]+):\s*(#[0-9a-f]{6})\s*;/gi)) {
      values.set(match[1]!, match[2]!.toLowerCase());
    }
    return values;
  };
  const variants = {
    dark: themes.dark,
    light: themes.light,
    "simplified dark": new Map([...themes.dark, ...simplified("dark")]),
    "simplified light": new Map([...themes.light, ...simplified("light")]),
  };

  test("uses a theme ink on a brand tile", () => {
    expect(ink).toBeDefined();
    expect(tile?.[1]).toBe("og-accent-deep");
  });

  for (const [name, values] of Object.entries(variants)) {
    test(`${name}: meets WCAG AA, resting and hovered, in the rail and in settings`, () => {
      const read = (token: string) => values.get(token)!;
      const tileToken = utilityToken(tile![1]!)!;
      const tileAlpha = Number(tile![2]) / 100;
      const triggers = {
        rail: over(read("surface-2"), 0.5, read("bg")),
        "rail hovered": read("surface-2"),
        ...Object.fromEntries(
          ["bg", "canvas"].flatMap((page) => [
            [`settings on ${page}`, over(read(tileToken), 0.1, read(page))],
            [`settings on ${page} hovered`, over(read(tileToken), 0.15, read(page))],
          ]),
        ),
      };
      for (const [where, trigger] of Object.entries(triggers)) {
        const ground = over(read(tileToken), tileAlpha, trigger);
        const ratio = contrast(read(ink!), ground);
        expect([where, ink, ratio >= 4.5]).toEqual([where, ink, true]);
      }
    });
  }
});
