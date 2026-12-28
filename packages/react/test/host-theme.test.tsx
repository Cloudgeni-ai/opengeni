import { afterEach, describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parse } from "postcss";
import {
  STOCK_COLOR_TOKENS,
  contrastRatio,
  hostTextContrastStyle,
  hostSurfaceStyle,
  hostTokenOverrides,
  parseTokenColor,
  parseComputedColor,
  resolveHostTheme,
  resolveHostThemeState,
  themeForBackground,
} from "../src/lib/host-theme";
import { registerDom } from "./render-hook";

registerDom();

function mount(markup: string): HTMLElement {
  document.body.innerHTML = markup;
  return document.querySelector<HTMLElement>("[data-embed]")!;
}

afterEach(() => {
  document.body.innerHTML = "";
  document.documentElement.className = "";
  document.documentElement.removeAttribute("data-theme");
  document.documentElement.removeAttribute("style");
  document.body.removeAttribute("style");
  document.body.removeAttribute("data-theme");
});

describe("resolveHostTheme follows the host, not the OS", () => {
  test("an enclosing data-og-theme wins", () => {
    document.documentElement.classList.add("dark");
    expect(resolveHostTheme(mount(`<div data-og-theme="light"><div data-embed></div></div>`))).toBe(
      "light",
    );
    expect(resolveHostTheme(mount(`<div class="og-light"><div data-embed></div></div>`))).toBe(
      "light",
    );
  });

  test("class or data-theme on html/body", () => {
    document.documentElement.classList.add("dark");
    expect(resolveHostTheme(mount(`<div data-embed></div>`))).toBe("dark");
    document.documentElement.className = "";
    document.body.setAttribute("data-theme", "dark");
    expect(resolveHostTheme(mount(`<div data-embed></div>`))).toBe("dark");
    document.body.setAttribute("data-theme", "light");
    expect(resolveHostTheme(mount(`<div data-embed></div>`))).toBe("light");
  });

  test("the background the chat sits on decides when nothing is declared", () => {
    expect(
      resolveHostTheme(
        mount(`<div style="background-color: rgb(11, 16, 32)"><div data-embed></div></div>`),
      ),
    ).toBe("dark");
    expect(
      resolveHostTheme(
        mount(`<div style="background-color: rgb(255, 255, 255)"><div data-embed></div></div>`),
      ),
    ).toBe("light");
  });

  test("a page with no signal and no paint is light even when the OS is dark", () => {
    const original = window.matchMedia;
    window.matchMedia = ((query: string) =>
      ({ matches: query.includes("dark"), media: query }) as MediaQueryList) as never;
    try {
      expect(resolveHostTheme(mount(`<div data-embed></div>`))).toBe("light");
    } finally {
      window.matchMedia = original;
    }
  });
});

describe("host surfaces", () => {
  test("parses computed colors", () => {
    expect(parseComputedColor("rgb(11, 16, 32)")).toEqual({ r: 11, g: 16, b: 32, a: 1 });
    expect(parseComputedColor("rgba(0, 0, 0, 0)")?.a).toBe(0);
    expect(parseComputedColor("transparent")).toBeNull();
  });

  test("blends opaque surfaces from the host background", () => {
    const style = hostSurfaceStyle("dark", { r: 11, g: 16, b: 32 });
    expect(style["--og-color-canvas"]).toBe("rgb(11 16 32)");
    expect(style["--og-color-surface-2"]).toBe(
      "color-mix(in srgb, var(--og-color-fg) 8%, rgb(11 16 32))",
    );
    // Without host paint the browser canvas shows through.
    expect(hostSurfaceStyle("light", null)["--og-color-bg"]).toBe("Canvas");
  });

  test("host-customized tokens are detected so they survive a theme switch", () => {
    const embed = mount(
      `<div style="--og-color-accent: #7c3aed; --og-color-bg: #141414"><div data-embed></div></div>`,
    );
    expect(hostTokenOverrides(embed)).toEqual({ "--og-color-accent": "#7c3aed" });
  });

  test("stock tokens rewritten by a host CSS minifier are not customizations", () => {
    // Next.js minifies an imported compiled.css: #333333 -> #333,
    // oklch(0.52 0.16 22) -> oklch(.52 .16 22). These are still the stock
    // dark values and must not be re-applied on a light theme.
    const embed = mount(
      `<div style="--og-color-surface-1: #1a1a1a; --og-color-border-strong: #4a4a4a; --og-color-danger-fg: #fff; --og-color-danger-fill: oklch(.52 .16 22); --og-color-status-failed: oklch(.77 .12 22); --og-color-accent: #7c3aed"><div data-embed></div></div>`,
    );
    expect(hostTokenOverrides(embed)).toEqual({ "--og-color-accent": "#7c3aed" });
  });

  test("the stock token table mirrors styles/tokens.css", () => {
    const css = readFileSync(join(import.meta.dir, "../styles/tokens.css"), "utf8");
    const block = (start: string) => {
      const from = css.indexOf(start);
      return css.slice(from, css.indexOf("}", from));
    };
    const read = (text: string) =>
      Object.fromEntries(
        [...text.matchAll(/(--og-[\w-]+):\s*([^;]+);/g)].map((match) => [
          match[1]!,
          match[2]!.trim(),
        ]),
      );
    const dark = read(block(":root {"));
    const light = read(block('[data-og-theme="light"],\n.og-light {'));
    for (const [token, [darkValue, lightValue]] of Object.entries(STOCK_COLOR_TOKENS)) {
      expect([token, dark[token]]).toEqual([token, darkValue]);
      expect([token, light[token]]).toEqual([token, lightValue]);
    }
  });
});

describe("tokens built from the host's surfaces", () => {
  // A var() resolves where it is declared. A token that tokens.css builds from
  // a surface has to be declared again on the root that replaces the surface,
  // or it keeps the page's stock color inside the chat.
  const declared = (selector: string) => {
    const values: Record<string, string> = {};
    parse(readFileSync(join(import.meta.dir, "../styles/tokens.css"), "utf8")).walkRules((rule) => {
      if (rule.selector.replace(/\s+/g, " ") !== selector) return;
      rule.walkDecls(/^--og-/, (declaration) => {
        values[declaration.prop] = declaration.value;
      });
    });
    return values;
  };

  test.each([
    ["dark", ":root", "rgb(40, 36, 32)"],
    ["light", '[data-og-theme="light"], .og-light', "rgb(250, 246, 240)"],
  ] as const)("the %s root declares every one again", (theme, selector, background) => {
    const embed = mount(
      `<div data-og-theme="${theme}" style="background-color: ${background}"><div data-embed></div></div>`,
    );
    const style = resolveHostThemeState(embed, "auto", "host").style ?? {};
    const replaced = Object.keys(hostSurfaceStyle(theme, { r: 0, g: 0, b: 0 }));
    const built = Object.entries(declared(selector)).filter(([, value]) =>
      replaced.some((token) => value.includes(`var(${token})`)),
    );
    expect(built.map(([token]) => token)).toContain("--og-logo-ink-plate");
    expect(Object.fromEntries(built.map(([token]) => [token, style[token]]))).toEqual(
      Object.fromEntries(built),
    );
  });

  test("no component or stylesheet reads Tailwind's copy of a color", () => {
    // In a host that compiles the source with Tailwind, `--color-og-*` is
    // resolved once on `:root` and keeps the stock color inside the chat.
    // Utilities (`bg-og-surface-1`) are inlined; written out, a value has to
    // read `--og-color-*`.
    const packageRoot = join(import.meta.dir, "..");
    const readers = ["src", "styles"].flatMap((folder) =>
      readdirSync(join(packageRoot, folder), { recursive: true, encoding: "utf8" })
        .filter((file) => /\.(tsx?|css)$/.test(file))
        .map((file) => join(folder, file))
        .filter((file) => /var\(--color-og-/.test(readFileSync(join(packageRoot, file), "utf8"))),
    );
    expect(readers).toEqual([]);
  });

  test("a root that keeps the stock surfaces declares none of them", () => {
    const embed = mount(
      `<div data-og-theme="dark" style="background-color: rgb(40, 36, 32)"><div data-embed></div></div>`,
    );
    expect(resolveHostThemeState(embed, "auto", "theme").style).toBeNull();
  });
});

describe("review regressions", () => {
  test("a stylesheet color-scheme does not outrank the painted background", () => {
    // tokens.css declares `:root { color-scheme: dark }` on Tailwind hosts.
    document.documentElement.style.colorScheme = "dark";
    expect(
      resolveHostTheme(
        mount(`<div style="background-color: rgb(255, 255, 255)"><div data-embed></div></div>`),
      ),
    ).toBe("light");
  });

  test("mid-tone and saturated backgrounds pick the legible text", () => {
    expect(themeForBackground({ r: 0x99, g: 0x99, b: 0x99 })).toBe("light");
    expect(themeForBackground({ r: 0x3b, g: 0x82, b: 0xf6 })).toBe("light");
    expect(themeForBackground({ r: 0x0b, g: 0x10, b: 0x20 })).toBe("dark");
  });

  test("surfaces never blend from a background that contradicts the theme", () => {
    const embed = mount(
      `<div style="background-color: rgb(11, 16, 32)"><div data-embed></div></div>`,
    );
    const forced = resolveHostThemeState(embed, "light", "host");
    expect(forced.style?.["--og-color-canvas"]).toBeUndefined();
    const auto = resolveHostThemeState(embed, "auto", "host");
    expect(auto.theme).toBe("dark");
    expect(auto.style?.["--og-color-canvas"]).toBe("rgb(11 16 32)");
  });

  test("light-designed neutrals stay behind when a root is forced dark; brand colors travel", () => {
    const embed = mount(
      `<div data-og-theme="light" style="--og-color-fg: #111111; --og-color-accent: #7c3aed"><div data-embed></div></div>`,
    );
    const state = resolveHostThemeState(embed, "dark", "theme");
    expect(state.style?.["--og-color-fg"]).toBe("#f5f5f5");
    expect(state.style?.["--og-color-accent"]).toBe("#7c3aed");
    expect(state.style?.["--og-session-chrome-surface"]).toContain("--og-color-surface-2");
  });
});

describe("secondary text on blended host surfaces", () => {
  type Rgb = { r: number; g: number; b: number };
  const mix = (top: Rgb, percent: number, bottom: Rgb): Rgb => ({
    r: Math.round((top.r * percent + bottom.r * (100 - percent)) / 100),
    g: Math.round((top.g * percent + bottom.g * (100 - percent)) / 100),
    b: Math.round((top.b * percent + bottom.b * (100 - percent)) / 100),
  });
  // canvas, bg, surface-1 and surface-2: the grounds every text step sits on.
  const groundMix = { dark: [0, 0, 5, 8], light: [0, 0, 0, 5] } as const;
  // Surface 3 and the selected row; the hover wash goes over any ground above.
  const raisedMix = { dark: [12, 15], light: [8, 9] } as const;
  const wash = { dark: 8, light: 6 } as const;
  type Theme = "dark" | "light";
  const stock = (token: string, theme: Theme) =>
    parseTokenColor(STOCK_COLOR_TOKENS[token]![theme === "dark" ? 0 : 1])!;
  const steps = ["--og-color-fg-subtle", "--og-color-fg-muted", "--og-color-fg-label"] as const;

  /** What each step is painted on: subtle text is muted on a raised fill. */
  function surfacesFor(token: string, theme: Theme, background: Rgb): Rgb[] {
    const fg = stock("--og-color-fg", theme);
    const grounds = groundMix[theme].map((percent) => mix(fg, percent, background));
    if (token === "--og-color-fg-subtle") return grounds;
    return [
      ...grounds,
      ...raisedMix[theme].map((percent) => mix(fg, percent, background)),
      ...grounds.map((ground) => mix(fg, wash[theme], ground)),
    ];
  }

  function worstContrast(token: string, theme: Theme, background: Rgb, ink: Rgb): number {
    return Math.min(
      ...surfacesFor(token, theme, background).map((ground) => contrastRatio(ink, ground)),
    );
  }

  const hosts: Rgb[] = [];
  for (let level = 0; level <= 255; level += 1) {
    hosts.push(
      { r: level, g: level, b: level },
      { r: level, g: Math.max(0, level - 2), b: Math.max(0, level - 4) },
      { r: Math.max(0, level - 20), g: Math.max(0, level - 12), b: level },
    );
  }

  test("every step meets AA where it is used, or is the theme's own text color", () => {
    for (const host of hosts) {
      const theme = themeForBackground(host);
      const style = hostTextContrastStyle(theme, host);
      const fg = stock("--og-color-fg", theme);
      for (const token of steps) {
        const own = style[token];
        const ink = own ? parseTokenColor(own)! : stock(token, theme);
        const best = worstContrast(token, theme, host, fg);
        const ratio = worstContrast(token, theme, host, ink);
        const where = [theme, host, token];
        if (best >= 4.5) expect([...where, ratio >= 4.5]).toEqual([...where, true]);
        else expect([...where, contrastRatio(ink, fg)]).toEqual([...where, 1]);
      }
    }
  });

  test("a mid-grey host takes the text color instead of an unreadable stock step", () => {
    for (let level = 0x65; level <= 0x84; level += 1) {
      const host = { r: level, g: level, b: level };
      const theme = themeForBackground(host);
      const style = hostTextContrastStyle(theme, host);
      for (const token of steps) {
        const ink = parseTokenColor(style[token]!)!;
        // On the page itself. No text of either theme reads better there.
        expect([level, token, contrastRatio(ink, host) >= 4]).toEqual([level, token, true]);
      }
    }
  });

  test("subtle stays quieter than muted, and muted than titles, where there is room", () => {
    for (const host of hosts) {
      const theme = themeForBackground(host);
      const fg = stock("--og-color-fg", theme);
      // Room: titles read at 7:1 or better on the most raised fill.
      if (worstContrast("--og-color-fg", theme, host, fg) < 7) continue;
      const style = hostTextContrastStyle(theme, host);
      const [subtle, muted] = steps.map((token) =>
        contrastRatio(style[token] ? parseTokenColor(style[token]!)! : stock(token, theme), host),
      );
      const title = contrastRatio(fg, host);
      expect([theme, host, muted! / subtle! >= 1.08, title / muted! >= 1.25]).toEqual([
        theme,
        host,
        true,
        true,
      ]);
    }
  });

  test("a warm dark host lifts subtle and muted just enough and leaves labels", () => {
    const host = { r: 42, g: 40, b: 38 };
    const style = hostTextContrastStyle("dark", host);
    expect(Object.keys(style).sort()).toEqual(["--og-color-fg-muted", "--og-color-fg-subtle"]);
    for (const token of ["--og-color-fg-muted", "--og-color-fg-subtle"] as const) {
      const ratio = worstContrast(token, "dark", host, parseTokenColor(style[token]!)!);
      expect(ratio).toBeGreaterThanOrEqual(4.5);
      expect(ratio).toBeLessThan(4.7);
    }
  });

  test("stock-like hosts keep the stock steps, and a host's own step is kept", () => {
    expect(hostTextContrastStyle("dark", { r: 20, g: 20, b: 20 })).toEqual({});
    expect(hostTextContrastStyle("light", { r: 255, g: 255, b: 255 })).toEqual({});
    const own = { "--og-color-fg-subtle": "#777777", "--og-color-fg-muted": "#888888" };
    expect(hostTextContrastStyle("dark", { r: 42, g: 40, b: 38 }, own)).toEqual({});
  });

  test("the resolved host theme carries the lifted step", () => {
    const embed = mount(
      `<div style="background-color: rgb(42, 40, 38)"><div data-embed></div></div>`,
    );
    const state = resolveHostThemeState(embed, "auto", "host");
    expect(state.style?.["--og-color-fg-subtle"]).toMatch(/^rgb\(\d+ \d+ \d+\)$/);
    expect(resolveHostThemeState(embed, "auto", "theme").style?.["--og-color-fg-subtle"]).toBe(
      undefined,
    );
  });
});
