import { desktopBridge } from "./desktop";
import {
  DEFAULT_APPEARANCE_SETTINGS,
  parseAppearanceSettings,
  type AppearanceSettings,
} from "@opengeni/contracts/appearance-settings";
import {
  createContext,
  useCallback,
  useMemo,
  useContext,
  useEffect,
  useLayoutEffect,
  useState,
  type ReactNode,
} from "react";
import { appearanceStylesheet } from "../../appearance-theme";

// The theme is applied before the browser paints, so a page that changes it
// (a signed-out page following the system) never shows a frame in the old
// one. On a server render there is nothing to apply.
const useIsomorphicLayoutEffect =
  typeof window === "undefined"
    ? (_effect: () => unknown, _deps: unknown[]) => {}
    : useLayoutEffect;

export type Appearance = "light" | "dark" | "system";
export const APPEARANCE_KEY = "opengeni.appearance";
export const SYSTEM_DARK_QUERY = "(prefers-color-scheme: dark)";
/**
 * The rest of the person's appearance (palette, accent, fonts, text size) as
 * JSON, and the stylesheet it produces, which `index.html` applies before
 * the first paint. The mode keeps its own key above.
 */
export const APPEARANCE_SETTINGS_KEY = "opengeni.appearanceSettings";
export const APPEARANCE_STYLE_KEY = "opengeni.appearanceStyle";
export const APPEARANCE_STYLE_ELEMENT_ID = "opengeni-appearance-style";

/** Appearance choices other than light or dark. */
export type AppearanceCustomization = Omit<AppearanceSettings, "mode">;

export function parseAppearance(value: string | null): Appearance {
  return value === "light" || value === "dark" ? value : "system";
}

function readAppearance(): Appearance {
  try {
    return parseAppearance(window.localStorage.getItem(APPEARANCE_KEY));
  } catch {
    return "system";
  }
}

function readCustomization(): AppearanceCustomization {
  try {
    const stored = window.localStorage.getItem(APPEARANCE_SETTINGS_KEY);
    const { mode: _mode, ...rest } = parseAppearanceSettings(stored ? JSON.parse(stored) : null);
    return rest;
  } catch {
    const { mode: _mode, ...rest } = DEFAULT_APPEARANCE_SETTINGS;
    return rest;
  }
}

function writeStorage(key: string, value: string | null) {
  try {
    if (value === null) window.localStorage.removeItem(key);
    else window.localStorage.setItem(key, value);
  } catch {
    // A blocked storage area must not prevent changing this tab's appearance.
  }
}

/** Puts the stylesheet for these settings on the page (or removes it). */
export function applyAppearanceStylesheet(css: string) {
  let element = document.getElementById(APPEARANCE_STYLE_ELEMENT_ID);
  if (!css) {
    element?.remove();
    return;
  }
  if (!(element instanceof HTMLStyleElement)) {
    element?.remove();
    element = document.createElement("style");
    element.id = APPEARANCE_STYLE_ELEMENT_ID;
  }
  if (element.textContent !== css) element.textContent = css;
  // Last in <head>, so it follows every stylesheet the app loads later.
  if (element.parentNode !== document.head || element.nextElementSibling) {
    document.head.append(element);
  }
}

type AppearanceContextValue = {
  appearance: Appearance;
  resolvedTheme: "light" | "dark";
  setAppearance: (value: Appearance) => void;
  /** Every appearance choice, the mode included. */
  settings: AppearanceSettings;
  /** A person's change: applies at once and is remembered. */
  updateSettings: (change: Partial<AppearanceSettings>) => void;
  /** Settings that arrived from the person's account on another device. */
  replaceSettings: (settings: AppearanceSettings) => void;
  /**
   * Shows the system's light or dark until the returned release runs, without
   * changing or saving the person's choice (see `useSystemAppearance`).
   */
  followSystem: () => () => void;
};

const AppearanceContext = createContext<AppearanceContextValue>({
  appearance: "system",
  resolvedTheme: "dark",
  setAppearance: () => {},
  settings: DEFAULT_APPEARANCE_SETTINGS,
  updateSettings: () => {},
  replaceSettings: () => {},
  followSystem: () => () => {},
});

export function AppearanceProvider({
  children,
  hostTheme,
  scope = "document",
  loadFonts,
}: {
  children: ReactNode;
  /**
   * A theme the host application dictates (Excel's Office theme, for example).
   * It wins over the stored and system appearance.
   */
  hostTheme?: "light" | "dark" | undefined;
  /**
   * `document` (the web app): the theme goes on <html>. `local` (an embed in
   * someone else's page): the page is left alone and the embed's own root
   * applies `resolvedTheme` (see `SessionApp`).
   */
  scope?: "document" | "local" | undefined;
  /**
   * Loads the font files a choice needs. Only the web app bundles the
   * optional faces; a missing face falls back to the default stack.
   */
  loadFonts?: ((settings: AppearanceSettings) => void) | undefined;
}) {
  const [appearance, updateAppearance] = useState(readAppearance);
  // An embed in someone else's page keeps the host's look: personal
  // customization applies only to the app's own document.
  const [customization, updateCustomization] = useState(readCustomization);
  // Server rendering has no window; the effect below reads the real value.
  const [systemDark, setSystemDark] = useState(
    () => typeof window !== "undefined" && window.matchMedia(SYSTEM_DARK_QUERY).matches,
  );
  // Pages that show the system's look whatever the person chose.
  const [systemFollowers, setSystemFollowers] = useState(0);
  const shownAppearance = systemFollowers > 0 ? "system" : appearance;
  const resolvedTheme =
    hostTheme ?? (shownAppearance === "system" ? (systemDark ? "dark" : "light") : shownAppearance);

  useEffect(() => {
    const media = window.matchMedia(SYSTEM_DARK_QUERY);
    const onChange = () => setSystemDark(media.matches);
    const onStorage = (event: StorageEvent) => {
      if (event.key === APPEARANCE_KEY || event.key === null) updateAppearance(readAppearance());
      if (event.key === APPEARANCE_SETTINGS_KEY || event.key === null) {
        updateCustomization(readCustomization());
      }
    };
    onChange();
    media.addEventListener("change", onChange);
    window.addEventListener("storage", onStorage);
    return () => {
      media.removeEventListener("change", onChange);
      window.removeEventListener("storage", onStorage);
    };
  }, []);

  useIsomorphicLayoutEffect(() => {
    if (scope === "local") return;
    const root = document.documentElement;
    const changed = root.dataset.ogTheme !== undefined && root.dataset.ogTheme !== resolvedTheme;
    // Flip the whole palette at once: suspend color transitions for the frame
    // that swaps the tokens, so controls never pass through low-contrast mixes.
    if (changed) root.dataset.ogThemeSwitching = "";
    root.dataset.ogTheme = resolvedTheme;
    root.classList.toggle("dark", resolvedTheme === "dark");
    if (!changed) return;
    let second = 0;
    const first = window.requestAnimationFrame(() => {
      second = window.requestAnimationFrame(() => delete root.dataset.ogThemeSwitching);
    });
    return () => {
      window.cancelAnimationFrame(first);
      window.cancelAnimationFrame(second);
      delete root.dataset.ogThemeSwitching;
    };
  }, [resolvedTheme, scope]);

  // The desktop app follows, so window materials and controls match the page.
  useEffect(() => {
    desktopBridge?.setAppearance(shownAppearance);
  }, [shownAppearance]);

  const followSystem = useCallback(() => {
    setSystemFollowers((count) => count + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      setSystemFollowers((count) => count - 1);
    };
  }, []);

  const setAppearance = useCallback((value: Appearance) => {
    updateAppearance(value);
    writeStorage(APPEARANCE_KEY, value);
  }, []);

  const settings = useMemo<AppearanceSettings>(
    () => ({ mode: appearance, ...customization }),
    [appearance, customization],
  );

  const replaceSettings = useCallback((next: AppearanceSettings) => {
    const { mode, ...rest } = parseAppearanceSettings(next);
    updateAppearance(mode);
    writeStorage(APPEARANCE_KEY, mode);
    updateCustomization((current) =>
      JSON.stringify(current) === JSON.stringify(rest) ? current : rest,
    );
    writeStorage(APPEARANCE_SETTINGS_KEY, JSON.stringify(rest));
  }, []);

  const updateSettings = useCallback(
    (change: Partial<AppearanceSettings>) => replaceSettings({ ...settings, ...change }),
    [replaceSettings, settings],
  );

  const stylesheet = useMemo(
    () =>
      scope === "document" ? appearanceStylesheet({ mode: appearance, ...customization }) : "",
    [appearance, customization, scope],
  );

  useEffect(() => {
    if (scope !== "document") return;
    applyAppearanceStylesheet(stylesheet);
    writeStorage(APPEARANCE_STYLE_KEY, stylesheet || null);
  }, [scope, stylesheet]);

  useEffect(() => {
    if (scope === "document") loadFonts?.(settings);
  }, [loadFonts, scope, settings]);

  const value = useMemo(
    () => ({
      appearance,
      resolvedTheme,
      setAppearance,
      settings,
      updateSettings,
      replaceSettings,
      followSystem,
    }),
    [
      appearance,
      resolvedTheme,
      setAppearance,
      settings,
      updateSettings,
      replaceSettings,
      followSystem,
    ],
  );

  return <AppearanceContext.Provider value={value}>{children}</AppearanceContext.Provider>;
}

export function useAppearance() {
  return useContext(AppearanceContext);
}

/**
 * While the calling page is shown, the app looks like the system (light or
 * dark, following changes). The person's saved choice is kept and comes back
 * when the page goes, for example after signing in. A host theme still wins.
 */
export function useSystemAppearance(): void {
  const { followSystem } = useContext(AppearanceContext);
  useIsomorphicLayoutEffect(() => followSystem(), [followSystem]);
}
