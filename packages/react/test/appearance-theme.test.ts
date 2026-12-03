import { describe, expect, test } from "bun:test";
import {
  APPEARANCE_PALETTES,
  DEFAULT_APPEARANCE_SETTINGS,
  parseAppearanceSettings,
  type AppearanceSettings,
} from "@opengeni/contracts/appearance-settings";
import {
  APPEARANCE_ACCENT_PRESETS,
  appearanceColorTokens,
  appearanceStylesheet,
  appearanceTypeTokens,
  contrastRatio,
  isDefaultAppearance,
  type ThemeMode,
} from "../src/appearance-theme";
import { STOCK_COLOR_TOKENS } from "../src/lib/host-theme";

const MODES: ThemeMode[] = ["light", "dark"];
// The curated accents plus custom colours at every extreme a picker allows.
const ACCENTS = [
  "default",
  ...APPEARANCE_ACCENT_PRESETS.map((preset) => preset.color),
  "#ffffff",
  "#000000",
  "#ffff00",
  "#00ff00",
  "#00ffff",
  "#0000ff",
  "#ff0000",
  "#808080",
  "#7f7f00",
  "#1a1a1a",
  "#f5f5f5",
] as const;

function effective(settings: AppearanceSettings, mode: ThemeMode): (token: string) => string {
  const overrides = appearanceColorTokens(settings, mode);
  return (token) => {
    const name = `--og-color-${token}`;
    return overrides[name] ?? STOCK_COLOR_TOKENS[name]![mode === "dark" ? 0 : 1];
  };
}

describe("appearance tokens", () => {
  test("the default settings change nothing", () => {
    expect(appearanceStylesheet(DEFAULT_APPEARANCE_SETTINGS)).toBe("");
    expect(isDefaultAppearance(DEFAULT_APPEARANCE_SETTINGS)).toBe(true);
    // Light, dark or system alone keeps the stock palette.
    for (const mode of ["light", "dark"] as const) {
      expect(appearanceStylesheet({ ...DEFAULT_APPEARANCE_SETTINGS, mode })).toBe("");
    }
  });

  for (const palette of APPEARANCE_PALETTES) {
    for (const accent of ACCENTS) {
      for (const mode of MODES) {
        test(`${palette} palette, ${accent} accent, ${mode}: every pairing stays readable`, () => {
          const token = effective({ ...DEFAULT_APPEARANCE_SETTINGS, palette, accent }, mode);
          const grounds = ["canvas", "bg", "surface-1", "surface-2"].map(token);
          const failures: string[] = [];
          const check = (name: string, ink: string, ground: string, minimum: number) => {
            const ratio = contrastRatio(ink, ground);
            if (ratio < minimum) failures.push(`${name} ${ink} on ${ground}: ${ratio.toFixed(2)}`);
          };
          for (const text of ["fg", "fg-label", "fg-muted", "fg-subtle"]) {
            for (const ground of grounds) check(text, token(text), ground, 4.5);
            if (text !== "fg-subtle") check(text, token(text), token("selection"), 4.5);
          }
          for (const ground of [...grounds, token("selection")]) {
            check("accent", token("accent"), ground, 3);
          }
          for (const ground of [...grounds, token("surface-3")]) {
            check("accent-strong", token("accent-strong"), ground, 4.5);
          }
          check("primary label", token("primary-fg"), token("primary"), 4.5);
          check("highlight", token("accent-fg"), token("accent-deep"), 4.5);
          expect(failures).toEqual([]);
        });
      }
    }
  }

  test("a palette or accent never changes status, danger or link colours", () => {
    const settings = {
      ...DEFAULT_APPEARANCE_SETTINGS,
      palette: "sand",
      accent: "#ea580c",
    } as const;
    for (const mode of MODES) {
      const names = Object.keys(appearanceColorTokens(settings, mode));
      expect(names.filter((name) => /status|danger|link|text-selection/u.test(name))).toEqual([]);
    }
  });

  test("custom accents keep their hue", () => {
    const accent = appearanceColorTokens(
      { ...DEFAULT_APPEARANCE_SETTINGS, accent: "#3b82f6" },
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

  test("stylesheet outranks the stock theme and simplified interface selectors", () => {
    const css = appearanceStylesheet({ ...DEFAULT_APPEARANCE_SETTINGS, palette: "slate" });
    expect(css).toContain('html:root[data-og-theme="dark"], html:root [data-og-theme="dark"]:not(');
    expect(css).toContain('html:root [data-og-theme="light"]:not(');
    // A sample of another product's look keeps its own tokens.
    expect(css).toContain(':not([data-og-appearance="none"], [data-og-appearance="none"] *)');
  });
});

describe("parseAppearanceSettings", () => {
  test("keeps known choices and defaults unknown or damaged fields", () => {
    expect(
      parseAppearanceSettings({
        mode: "dark",
        palette: "future-palette",
        accent: "#3B82F6",
        uiFont: "geist",
        codeFont: 7,
      }),
    ).toEqual({
      ...DEFAULT_APPEARANCE_SETTINGS,
      mode: "dark",
      accent: "#3b82f6",
      uiFont: "geist",
    });
    expect(parseAppearanceSettings("nonsense")).toEqual(DEFAULT_APPEARANCE_SETTINGS);
    expect(parseAppearanceSettings({ accent: "red; } body { display: none" }).accent).toBe(
      "default",
    );
  });
});
