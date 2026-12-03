// Keeps a signed-in person's appearance the same on every device: their
// account holds it, this browser keeps a copy for the first paint. The
// account wins when the app opens or comes back into view; a change made
// here is saved to the account shortly after it is made.
import type { AppearanceResponse } from "@opengeni/contracts/appearance";
import {
  parseAppearanceSettings,
  type AppearanceSettings,
} from "@opengeni/contracts/appearance-settings";
import { isDefaultAppearance } from "@opengeni/react/appearance-theme";
import { useAppearance } from "@opengeni/react/app/lib/appearance";
import { useEffect, useRef } from "react";

export type AppearanceAccountClient = {
  getAppearance(): Promise<AppearanceResponse>;
  updateAppearance(request: { settings: AppearanceSettings }): Promise<AppearanceResponse>;
};

const SAVE_DELAY_MS = 600;
const REFRESH_INTERVAL_MS = 60_000;

type SyncState =
  /** Reading the account; local changes wait. */
  | { kind: "loading" }
  /** In step with the account as of `saved` (null: the account has none). */
  | { kind: "ready"; saved: string | null }
  /** This deployment or session cannot keep appearance on the account. */
  | { kind: "off" };

export function AppearanceAccountSync({ client }: { client: AppearanceAccountClient }) {
  const { settings, replaceSettings } = useAppearance();
  const state = useRef<SyncState>({ kind: "loading" });
  const latest = useRef(settings);
  latest.current = settings;
  const lastRead = useRef(0);
  const saveRef = useRef<((settings: AppearanceSettings) => Promise<void>) | null>(null);

  useEffect(() => {
    let cancelled = false;
    async function read() {
      lastRead.current = Date.now();
      try {
        const response = await client.getAppearance();
        if (cancelled) return;
        if (response.settings) {
          const remote = parseAppearanceSettings(response.settings);
          const saved = JSON.stringify(remote);
          state.current = { kind: "ready", saved };
          if (JSON.stringify(latest.current) !== saved) replaceSettings(remote);
        } else if (state.current.kind !== "ready" || state.current.saved !== null) {
          // Nothing on the account yet: this browser's choices become the
          // account's when they differ from the default look.
          state.current = { kind: "ready", saved: null };
          if (!isDefaultAppearance(latest.current)) void save(latest.current);
        }
      } catch {
        // Older servers, deployments without accounts and sign-in hiccups
        // leave appearance in this browser only.
        if (!cancelled && state.current.kind === "loading") state.current = { kind: "off" };
      }
    }
    async function save(next: AppearanceSettings) {
      const body = JSON.stringify(next);
      try {
        const response = await client.updateAppearance({ settings: next });
        if (!cancelled && response.settings) {
          state.current = {
            kind: "ready",
            saved: JSON.stringify(parseAppearanceSettings(response.settings)),
          };
        } else if (!cancelled) {
          state.current = { kind: "ready", saved: body };
        }
      } catch {
        // Kept in this browser; the next change or refresh tries again.
      }
    }
    saveRef.current = save;
    void read();
    const onVisible = () => {
      if (document.visibilityState !== "visible") return;
      if (Date.now() - lastRead.current < REFRESH_INTERVAL_MS) return;
      if (state.current.kind === "ready") void read();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      cancelled = true;
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [client, replaceSettings]);

  useEffect(() => {
    const current = state.current;
    if (current.kind !== "ready" || current.saved === JSON.stringify(settings)) return;
    if (current.saved === null && isDefaultAppearance(settings)) return;
    const timer = window.setTimeout(() => void saveRef.current?.(settings), SAVE_DELAY_MS);
    return () => window.clearTimeout(timer);
  }, [settings]);

  return null;
}
