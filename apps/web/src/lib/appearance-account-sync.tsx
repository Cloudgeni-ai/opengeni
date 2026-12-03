// Keeps a signed-in person's appearance the same on every device: their
// account holds it, this browser keeps a copy for the first paint.
//
// - The account wins when the app opens or comes back into view, unless this
//   browser has a change the account hasn't confirmed yet; then that change
//   is saved instead, so nothing the person chose is lost to a failed save.
// - Only changes made while this account is signed in are saved. A look left
//   in the browser by another account, or a light/dark mode chosen before
//   sync existed, is never uploaded on its own.
import type { AppearanceResponse } from "@opengeni/contracts/appearance";
import {
  DEFAULT_APPEARANCE_SETTINGS,
  parseAppearanceSettings,
  type AppearanceSettings,
} from "@opengeni/contracts/appearance-settings";
import { useAppearance } from "@opengeni/react/app/lib/appearance";
import { useEffect, useRef } from "react";

export type AppearanceAccountClient = {
  getAppearance(): Promise<AppearanceResponse>;
  updateAppearance(request: { settings: AppearanceSettings }): Promise<AppearanceResponse>;
};

/** Which account this browser's appearance belongs to. */
export const APPEARANCE_ACCOUNT_KEY = "opengeni.appearanceAccount";
/** Set while this browser holds a change its account hasn't confirmed. */
export const APPEARANCE_UNSAVED_KEY = "opengeni.appearanceUnsaved";

const SAVE_DELAY_MS = 600;
const REFRESH_INTERVAL_MS = 60_000;

type SyncState =
  /** Reading the account; a change made meanwhile is kept and saved after. */
  | { kind: "loading" }
  /** In step with the account as of `saved` (null: the account has none). */
  | { kind: "ready"; saved: string | null }
  /** This deployment or session cannot keep appearance on the account. */
  | { kind: "off" };

function read(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function write(key: string, value: string | null) {
  try {
    if (value === null) localStorage.removeItem(key);
    else localStorage.setItem(key, value);
  } catch {}
}

function errorStatus(error: unknown): number | null {
  const status = (error as { status?: unknown } | null)?.status;
  return typeof status === "number" ? status : null;
}

export function AppearanceAccountSync({
  client,
  accountId,
}: {
  client: AppearanceAccountClient;
  /** The signed-in person; the component remounts when it changes. */
  accountId: string;
}) {
  const { settings, replaceSettings } = useAppearance();
  const state = useRef<SyncState>({ kind: "loading" });
  const latest = useRef(settings);
  latest.current = settings;
  const mounted = useRef(JSON.stringify(settings));
  const lastRead = useRef(0);
  const saveRef = useRef<((settings: AppearanceSettings) => Promise<void>) | null>(null);

  useEffect(() => {
    let cancelled = false;
    const owned = () => read(APPEARANCE_ACCOUNT_KEY) === accountId;

    async function load() {
      lastRead.current = Date.now();
      let response: AppearanceResponse;
      try {
        response = await client.getAppearance();
      } catch (error) {
        // Older servers and deployments without accounts answer 404 or 403:
        // appearance stays in this browser. Other failures retry on refocus
        // and on the next change.
        const status = errorStatus(error);
        if (!cancelled && (status === 403 || status === 404)) state.current = { kind: "off" };
        return;
      }
      if (cancelled) return;
      const unsaved =
        (owned() && read(APPEARANCE_UNSAVED_KEY) === "1") ||
        JSON.stringify(latest.current) !== mounted.current;
      const remote = response.settings ? parseAppearanceSettings(response.settings) : null;
      let local = latest.current;
      if (!owned() && read(APPEARANCE_ACCOUNT_KEY) !== null && !remote) {
        // Another account's look: start this account from today's look,
        // keeping this device's light or dark mode.
        local = { ...DEFAULT_APPEARANCE_SETTINGS, mode: local.mode };
        replaceSettings(local);
      }
      write(APPEARANCE_ACCOUNT_KEY, accountId);
      const saved = remote ? JSON.stringify(remote) : null;
      state.current = { kind: "ready", saved };
      mounted.current = JSON.stringify(local);
      if (unsaved && saved !== mounted.current) {
        void save(local);
      } else if (remote && saved !== mounted.current) {
        replaceSettings(remote);
        // This device now shows the account's look, so it has nothing unsaved.
        mounted.current = JSON.stringify(remote);
        write(APPEARANCE_UNSAVED_KEY, null);
      } else {
        write(APPEARANCE_UNSAVED_KEY, null);
      }
    }

    async function save(next: AppearanceSettings) {
      const body = JSON.stringify(next);
      write(APPEARANCE_UNSAVED_KEY, "1");
      try {
        const response = await client.updateAppearance({ settings: next });
        if (cancelled) return;
        state.current = {
          kind: "ready",
          saved: response.settings
            ? JSON.stringify(parseAppearanceSettings(response.settings))
            : body,
        };
        // This look is now the account's: a newer one from another device
        // replaces it on the next read instead of being overwritten.
        mounted.current = body;
        if (JSON.stringify(latest.current) === body) write(APPEARANCE_UNSAVED_KEY, null);
      } catch {
        // Kept in this browser and marked unsaved; the next read saves it.
      }
    }

    saveRef.current = save;
    void load();
    const onVisible = () => {
      if (document.visibilityState !== "visible") return;
      if (Date.now() - lastRead.current < REFRESH_INTERVAL_MS) return;
      if (state.current.kind !== "off") void load();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      cancelled = true;
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [accountId, client, replaceSettings]);

  useEffect(() => {
    const current = state.current;
    if (current.kind === "off") return;
    const body = JSON.stringify(settings);
    if (current.kind === "loading") {
      // Remember the change now, so a reload before the account answers
      // still saves it rather than replacing it.
      if (body !== mounted.current) write(APPEARANCE_UNSAVED_KEY, "1");
      return;
    }
    if (current.saved === body) return;
    // Nothing on the account and still today's look: nothing to keep.
    if (current.saved === null && body === mounted.current) return;
    write(APPEARANCE_UNSAVED_KEY, "1");
    const timer = window.setTimeout(() => void saveRef.current?.(settings), SAVE_DELAY_MS);
    return () => window.clearTimeout(timer);
  }, [settings]);

  return null;
}
