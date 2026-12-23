import { describe, expect, test } from "bun:test";
import {
  APPEARANCE_PRESETS,
  DEFAULT_APPEARANCE_SETTINGS,
  DEFAULT_APPEARANCE_THEME,
  decodeAppearanceTheme,
  encodeAppearanceTheme,
  parseAppearanceSettings,
  type AppearanceTheme,
} from "@opengeni/contracts/appearance-settings";
import {
  APPEARANCE_ACCENT_PRESETS,
  appearanceColorTokens,
  appearanceStylesheet,
  appearanceTypeTokens,
  contrastRatio,
  isDefaultAppearance,
  readableBackground,
  SIMPLIFIED_INTERFACE_TOKENS,
  themeTokens,
  uiFontFamily,
  type ThemeMode,
} from "../src/appearance-theme";
import { STOCK_COLOR_TOKENS } from "../src/lib/host-theme";

/** The ground under `--og-color-hover` (tokens.css): fg at 6% (light) or 8% (dark). */
function hoverWash(fg: string, ground: string, mode: "light" | "dark"): string {
  const share = mode === "dark" ? 0.08 : 0.06;
  const channel = (hex: string, at: number) => Number.parseInt(hex.slice(at, at + 2), 16);
  return `#${[1, 3, 5]
    .map((at) => Math.round(channel(fg, at) * share + channel(ground, at) * (1 - share)))
    .map((value) => value.toString(16).padStart(2, "0"))
    .join("")}`;
}

const MODES: ThemeMode[] = ["light", "dark"];
// The curated accents plus custom colors at every extreme a picker allows.
const ACCENTS = [
  "default",
  ...APPEARANCE_ACCENT_PRESETS.map((preset) => preset.color),
  "#ffffff",
  "#000000",
  "#ffff00",
  "#00ff00",
  "#0000ff",
  "#ff0000",
  "#808080",
  "#1a1a1a",
  "#f5f5f5",
] as const;
// Backgrounds and foregrounds at the extremes, both "wrong" for each mode.
const OWN_COLORS = [
  "default",
  "#ffffff",
  "#000000",
  "#ffff00",
  "#ff0000",
  "#0000ff",
  "#808080",
  "#16213e",
  "#fde68a",
] as const;
const STATUS = [
  "link",
  "danger",
  "status-idle",
  "status-running",
  "status-waiting",
  "status-failed",
];

function readabilityFailures(
  theme: AppearanceTheme,
  mode: ThemeMode,
  statusToo: boolean,
  base?: Record<string, string>,
) {
  const tokens = themeTokens(theme, mode, base);
  const t = (name: string) => tokens[name]!;
  const grounds = ["canvas", "bg", "surface-1", "surface-2"].map(t);
  const failures: string[] = [];
  const check = (name: string, ink: string, ground: string, minimum: number) => {
    const ratio = contrastRatio(ink, ground);
    if (ratio < minimum) failures.push(`${name} ${ink} on ${ground}: ${ratio.toFixed(2)}`);
  };
  for (const text of ["fg", "fg-label", "fg-muted", "fg-subtle"]) {
    for (const ground of grounds) check(text, t(text), ground, 4.5);
    // Raised fills; subtle text is muted there.
    if (text === "fg-subtle") continue;
    const hovered = grounds.map((ground) => hoverWash(t("fg"), ground, mode));
    for (const ground of [t("surface-3"), t("selection"), ...hovered])
      check(text, t(text), ground, 4.5);
  }
  for (const ground of [...grounds, t("selection")]) check("accent", t("accent"), ground, 3);
  for (const ground of [...grounds, t("surface-3")]) {
    check("accent-strong", t("accent-strong"), ground, 4.5);
  }
  check("primary label", t("primary-fg"), t("primary"), 4.5);
  check("highlight", t("accent-fg"), t("accent-deep"), 4.5);
  check("label on an accent fill", t("accent-fg"), t("accent"), 4.5);
  if (statusToo) {
    for (const name of STATUS) {
      for (const ground of [...grounds, t("selection")]) check(name, t(name), ground, 4.5);
    }
  }
  return failures;
}

describe("appearance tokens", () => {
  test("the default settings change nothing", () => {
    expect(appearanceStylesheet(DEFAULT_APPEARANCE_SETTINGS)).toBe("");
    expect(isDefaultAppearance(DEFAULT_APPEARANCE_SETTINGS)).toBe(true);
    // Light, dark or system alone keeps the stock look.
    for (const mode of ["light", "dark"] as const) {
      expect(appearanceStylesheet({ ...DEFAULT_APPEARANCE_SETTINGS, mode })).toBe("");
    }
  });

  test("the default theme in each mode is exactly the stock tokens", () => {
    for (const mode of MODES) {
      const tokens = themeTokens(DEFAULT_APPEARANCE_THEME, mode);
      for (const [name, values] of Object.entries(STOCK_COLOR_TOKENS)) {
        const stock = values[mode === "dark" ? 0 : 1];
        if (/^#[0-9a-f]{6}$/u.test(stock))
          expect(tokens[name.replace("--og-color-", "")]).toBe(stock);
      }
    }
  });

  for (const preset of APPEARANCE_PRESETS) {
    for (const mode of MODES) {
      test(`${preset}, ${mode}: every accent stays readable`, () => {
        const failures = ACCENTS.flatMap((accent) =>
          readabilityFailures({ ...DEFAULT_APPEARANCE_THEME, preset, accent }, mode, false),
        );
        expect(failures).toEqual([]);
      });
      test(`${preset}, ${mode}: every own background and foreground stays readable, status colors too`, () => {
        const failures: string[] = [];
        for (const background of OWN_COLORS) {
          for (const foreground of OWN_COLORS) {
            for (const accent of ["default", "#ffff00", "#3b82f6", "#000000"] as const) {
              const theme = { preset, accent, background, foreground };
              failures.push(
                ...readabilityFailures(
                  theme,
                  mode,
                  background !== "default" || foreground !== "default",
                ).map((failure) => `${JSON.stringify(theme)} ${failure}`),
              );
            }
          }
        }
        expect(failures.slice(0, 5)).toEqual([]);
      });
    }
  }

  test("random themes stay readable, labels on accent fills included", () => {
    let seed = 7;
    const random = () => {
      seed = (seed * 16807) % 2147483647;
      return seed / 2147483647;
    };
    const hex = () =>
      `#${Math.floor(random() * 0xffffff)
        .toString(16)
        .padStart(6, "0")}` as AppearanceTheme["accent"];
    const failures: string[] = [];
    for (let index = 0; index < 1500; index += 1) {
      const theme: AppearanceTheme = {
        preset: APPEARANCE_PRESETS[index % APPEARANCE_PRESETS.length]!,
        accent: hex(),
        background: random() < 0.5 ? "default" : hex(),
        foreground: random() < 0.5 ? "default" : hex(),
      };
      const mode = MODES[index % 2]!;
      failures.push(
        ...readabilityFailures(theme, mode, true).map(
          (failure) => `${JSON.stringify(theme)} ${mode} ${failure}`,
        ),
      );
    }
    expect(failures.slice(0, 5)).toEqual([]);
  }, 30_000);

  test("under the simplified interface, themes start from its palette and stay readable", () => {
    const failures: string[] = [];
    for (const mode of MODES) {
      for (const background of OWN_COLORS) {
        for (const foreground of OWN_COLORS) {
          for (const accent of ["default", "#ffff00", "#3b82f6"] as const) {
            const theme = { ...DEFAULT_APPEARANCE_THEME, accent, background, foreground };
            failures.push(
              ...readabilityFailures(theme, mode, true, SIMPLIFIED_INTERFACE_TOKENS[mode]).map(
                (failure) => `${JSON.stringify(theme)} ${mode} ${failure}`,
              ),
            );
          }
        }
      }
    }
    expect(failures.slice(0, 5)).toEqual([]);
    // A background alone keeps that interface's green accent where it reads.
    const css = appearanceStylesheet({
      ...DEFAULT_APPEARANCE_SETTINGS,
      light: { ...DEFAULT_APPEARANCE_THEME, background: "#fff8f0" },
    });
    const rule = css.split("\n").find((line) => line.includes("[data-og-simplified-interface]"));
    expect(rule).toContain('html:root[data-og-simplified-interface][data-og-theme="light"]');
    const accent = /--og-color-accent: #([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2});/u.exec(rule!)!;
    const [red, green, blue] = accent.slice(1).map((channel) => Number.parseInt(channel, 16));
    expect(green!).toBeGreaterThan(Math.max(red!, blue!));
  });

  test("an own background alone leaves the accent family as it was", () => {
    const accentFamily = /^--og-color-(accent|primary|switch-thumb)/u;
    for (const [background, mode] of [
      ["#fff8f0", "light"],
      ["#f0f4ff", "light"],
      ["#1a1b26", "dark"],
      ["#0f1a14", "dark"],
    ] as const) {
      const changed = Object.keys(
        appearanceColorTokens({ ...DEFAULT_APPEARANCE_THEME, background }, mode),
      );
      expect(changed.filter((name) => accentFamily.test(name))).toEqual([]);
    }
  });

  test("small text applies only with a fine pointer; touch screens keep 16px inputs", () => {
    const small = appearanceStylesheet({ ...DEFAULT_APPEARANCE_SETTINGS, textSize: "small" });
    expect(small).toStartWith("@media (pointer: fine) { html:root {");
    expect(small).toContain("font-size: 93.75%");
    const large = appearanceStylesheet({ ...DEFAULT_APPEARANCE_SETTINGS, textSize: "large" });
    expect(large).not.toContain("@media");
    expect(large).toContain("--og-font-size-composer: 18px;");
  });

  test("a background stays dark in dark mode and light in light mode", () => {
    expect(readableBackground("#16213e", "dark")).toBe("#16213e");
    expect(contrastRatio(readableBackground("#ffffff", "dark"), "#ffffff")).toBeGreaterThan(4.5);
    expect(contrastRatio(readableBackground("#000000", "light"), "#000000")).toBeGreaterThan(10);
  });

  test("an own background moves every surface and keeps its hue", () => {
    const tokens = appearanceColorTokens(
      { ...DEFAULT_APPEARANCE_THEME, background: "#16213e" },
      "dark",
    );
    expect(tokens["--og-color-canvas"]).toBe("#16213e");
    for (const name of ["bg", "surface-1", "surface-2", "selection", "border"]) {
      const hex = tokens[`--og-color-${name}`]!;
      const [r, , b] = [1, 3, 5].map((i) => Number.parseInt(hex.slice(i, i + 2), 16));
      expect(b!).toBeGreaterThan(r!);
    }
  });

  test("a preset or accent never changes status, danger or link colors", () => {
    const theme = { ...DEFAULT_APPEARANCE_THEME, preset: "sand", accent: "#ea580c" } as const;
    for (const mode of MODES) {
      const names = Object.keys(appearanceColorTokens(theme, mode));
      expect(names.filter((name) => /status|danger|link|text-selection/u.test(name))).toEqual([]);
    }
  });

  test("light and dark each use their own theme", () => {
    const css = appearanceStylesheet({
      ...DEFAULT_APPEARANCE_SETTINGS,
      dark: { ...DEFAULT_APPEARANCE_THEME, accent: "#8b5cf6" },
    });
    expect(css).toContain('html:root[data-og-theme="dark"]');
    expect(css).not.toContain('html:root[data-og-theme="light"]');
  });

  test("custom accents keep their hue", () => {
    const accent = appearanceColorTokens(
      { ...DEFAULT_APPEARANCE_THEME, accent: "#3b82f6" },
      "light",
    )["--og-color-accent"]!;
    const [r, g, b] = [1, 3, 5].map((i) => Number.parseInt(accent.slice(i, i + 2), 16));
    expect(b!).toBeGreaterThan(r!);
    expect(b!).toBeGreaterThan(g!);
  });

  test("fonts and text size become root type tokens", () => {
    const tokens = appearanceTypeTokens({
      ...DEFAULT_APPEARANCE_SETTINGS,
      uiFont: "atkinson",
      codeFont: "fira-code",
      textSize: "large",
    });
    expect(tokens["--font-sans"]).toStartWith('"Atkinson Hyperlegible Next Variable"');
    expect(tokens["--og-font-mono"]).toStartWith('"Fira Code Variable"');
    expect(tokens["--og-font-size-base"]).toBe("15px");
    expect(appearanceTypeTokens(DEFAULT_APPEARANCE_SETTINGS)).toEqual({});
  });

  test("a font on the device is quoted by name, and a name that could break out is refused", () => {
    expect(uiFontFamily("local:Comic Sans MS")).toStartWith('"Comic Sans MS", ');
    expect(uiFontFamily('local:x"; } body { display: none' as "local:x")).toBeNull();
    expect(uiFontFamily("local:" as "local:x")).toBeNull();
    expect(parseAppearanceSettings({ uiFont: 'local:Evil\\"}' }).uiFont).toBe("default");
  });

  test("stylesheet outranks the stock theme and simplified interface selectors", () => {
    const css = appearanceStylesheet({
      ...DEFAULT_APPEARANCE_SETTINGS,
      dark: { ...DEFAULT_APPEARANCE_THEME, preset: "slate" },
      light: { ...DEFAULT_APPEARANCE_THEME, preset: "slate" },
    });
    expect(css).toContain('html:root[data-og-theme="dark"], html:root [data-og-theme="dark"]:not(');
    expect(css).toContain('html:root [data-og-theme="light"]:not(');
    // A sample of another product's look keeps its own tokens.
    expect(css).toContain(':not([data-og-appearance="none"], [data-og-appearance="none"] *)');
    // ...and gets the stock colors back instead of inheriting the page's.
    const canvas = "--og-color-canvas";
    const kept = css
      .split("\n")
      .find((rule) =>
        rule.startsWith('html:root [data-og-appearance="none"][data-og-theme="dark"]'),
      );
    expect(kept).toContain(`${canvas}: ${STOCK_COLOR_TOKENS[canvas]![0]};`);
  });

  test("accent labels sit only on accent fills, never on another fill", async () => {
    const misused: string[] = [];
    for (const dir of ["packages/react/src", "apps/web/src"]) {
      const root = `${import.meta.dir}/../../../${dir}`;
      // The web app is checked when it is in this checkout.
      if (!(await Bun.file(`${root}/main.tsx`).exists()) && dir !== "packages/react/src") continue;
      for await (const file of new Bun.Glob("**/*.tsx").scan(root)) {
        const lines = (await Bun.file(`${root}/${file}`).text()).split("\n");
        lines.forEach((line, index) => {
          if (/\btext-og-accent-fg\b/u.test(line) && /\bbg-og-(?!accent)/u.test(line)) {
            misused.push(`${dir}/${file}:${index + 1}`);
          }
        });
      }
    }
    expect(misused).toEqual([]);
  });
});

describe("parseAppearanceSettings", () => {
  test("keeps known choices and defaults unknown or damaged fields", () => {
    expect(
      parseAppearanceSettings({
        mode: "dark",
        dark: { preset: "future-preset", accent: "#3B82F6", background: "red", foreground: 7 },
        uiFont: "geist",
        codeFont: 7,
      }),
    ).toEqual({
      ...DEFAULT_APPEARANCE_SETTINGS,
      mode: "dark",
      dark: { ...DEFAULT_APPEARANCE_THEME, accent: "#3b82f6" },
      uiFont: "geist",
    });
    expect(parseAppearanceSettings("nonsense")).toEqual(DEFAULT_APPEARANCE_SETTINGS);
    expect(
      parseAppearanceSettings({ light: { accent: "red; } body { display: none" } }).light.accent,
    ).toBe("default");
  });
});

describe("sharing a theme", () => {
  test("a copied theme imports back as the same theme", () => {
    const theme = {
      preset: "sage",
      accent: "#16a34a",
      background: "#16213e",
      foreground: "default",
    } as const;
    expect(encodeAppearanceTheme(theme)).toStartWith("opengeni-theme-v1:");
    expect(decodeAppearanceTheme(`  ${encodeAppearanceTheme(theme)}\n`)).toEqual(theme);
    expect(decodeAppearanceTheme(JSON.stringify(theme))).toEqual(theme);
  });

  test("anything else is refused, and unsafe values inside fall back", () => {
    expect(decodeAppearanceTheme("hello")).toBeNull();
    expect(decodeAppearanceTheme("{}")).toBeNull();
    expect(decodeAppearanceTheme("[1,2]")).toBeNull();
    expect(decodeAppearanceTheme(`{"accent":"red;}"}`)).toEqual(DEFAULT_APPEARANCE_THEME);
  });
});
