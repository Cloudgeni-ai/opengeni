// Fonts installed on this device, through the Local Font Access API where
// the browser has it (Chromium, after the person allows it). Asked for only
// from a click, as the API requires; elsewhere the curated list is all there
// is. Only names the appearance settings can store safely are offered.
import { APPEARANCE_LOCAL_FONT_PATTERN } from "@opengeni/contracts/appearance-settings";

type LocalFontData = { family: string };
type LocalFontWindow = Window & { queryLocalFonts?: () => Promise<LocalFontData[]> };

export function localFontsSupported(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof (window as LocalFontWindow).queryLocalFonts === "function"
  );
}

let families: Promise<string[]> | null = null;

/** Installed font families, sorted and safe to store; empty when unavailable or refused. */
export function queryLocalFontFamilies(): Promise<string[]> {
  if (!localFontsSupported()) return Promise.resolve([]);
  families ??= (window as LocalFontWindow).queryLocalFonts!()
    .then((fonts) =>
      [...new Set(fonts.map((font) => font.family))]
        .filter((family) => APPEARANCE_LOCAL_FONT_PATTERN.test(`local:${family}`))
        .sort((a, b) => a.localeCompare(b)),
    )
    .catch(() => {
      // Refused or failed: ask again on a later click.
      families = null;
      return [];
    });
  return families;
}
