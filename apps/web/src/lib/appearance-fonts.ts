// The optional interface and code faces. Each loads only when someone picks
// it, so the default bundle and first paint stay as they are; until a face
// arrives, text keeps the default stack.
import {
  parseAppearanceSettings,
  type AppearanceSettings,
} from "@opengeni/contracts/appearance-settings";
import { APPEARANCE_SETTINGS_KEY } from "@opengeni/react/app/lib/appearance";

const FONT_STYLESHEETS: Record<string, () => Promise<unknown>> = {
  geist: () => import("@fontsource-variable/geist/wght.css"),
  atkinson: () => import("@fontsource-variable/atkinson-hyperlegible-next/wght.css"),
  "geist-mono": () => import("@fontsource-variable/geist-mono/wght.css"),
  "fira-code": () => import("@fontsource-variable/fira-code/wght.css"),
};

const requested = new Set<string>();

export function loadAppearanceFonts(settings: AppearanceSettings): void {
  for (const font of [settings.uiFont, settings.codeFont]) {
    const load = FONT_STYLESHEETS[font];
    if (!load || requested.has(font)) continue;
    requested.add(font);
    void load().catch(() => requested.delete(font));
  }
}

/** Start the saved faces before the app renders, so text doesn't swap later. */
export function preloadSavedAppearanceFonts(): void {
  try {
    const stored = localStorage.getItem(APPEARANCE_SETTINGS_KEY);
    if (stored) loadAppearanceFonts(parseAppearanceSettings(JSON.parse(stored)));
  } catch {}
}
