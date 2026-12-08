// Keeps a signed-in person's appearance the same on every device: their
// account holds it, this browser keeps a copy for the first paint.
//
// The browser also remembers the look it last agreed on with the account
// (the baseline, kept per account). When the app opens or comes back into
// view:
// - if this browser's look differs from the baseline, the person changed it
//   here and the account hasn't confirmed it yet: it is saved;
// - otherwise the account's look replaces this browser's, so a newer look
//   saved on another device wins.
// Changing something and changing it back leaves nothing to save. A look
// left by another account, or a light/dark mode chosen before sync existed,
// is never uploaded on its own.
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

/** The look this browser last agreed on with an account: `{ accountId, settings }`. */
export const APPEARANCE_BASELINE_KEY = "opengeni.appearanceBaseline";

const SAVE_DELAY_MS = 600;
const REFRESH_INTERVAL_MS = 60_000;

type Baseline = { accountId: string; settings: string };

function readBaseline(): Baseline | null {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(APPEARANCE_BASELINE_KEY) ?? "null");
    if (
      value &&
      typeof value === "object" &&
      typeof (value as Baseline).accountId === "string" &&
      typeof (value as Baseline).settings === "string"
    ) {
      return value as Baseline;
    }
  } catch {}
  return null;
}

/**
 * The baseline's settings for this account, read the way this release reads
 * settings, so a baseline written by an older release still compares equal.
 */
function baselineFor(accountId: string): string | null {
  const baseline = readBaseline();
  if (baseline?.accountId !== accountId) return null;
  try {
    return JSON.stringify(parseAppearanceSettings(JSON.parse(baseline.settings)));
  } catch {
    return null;
  }
}

function writeBaseline(accountId: string, settings: string) {
  try {
    localStorage.setItem(APPEARANCE_BASELINE_KEY, JSON.stringify({ accountId, settings }));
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
  const latest = useRef(settings);
  latest.current = settings;
  /** The look when sync started, for a browser with no baseline for this account yet. */
  const mounted = useRef(JSON.stringify(settings));
  /** loading: not yet read; failed: the read failed and is retried; off: no sync here. */
  const phase = useRef<"loading" | "failed" | "ready" | "off">("loading");
  const lastRead = useRef(0);
  const loadRef = useRef<(() => Promise<void>) | null>(null);
  const saveRef = useRef<((settings: AppearanceSettings) => Promise<void>) | null>(null);

  useEffect(() => {
    let cancelled = false;
    let reading = false;

    async function load() {
      if (reading) return;
      reading = true;
      lastRead.current = Date.now();
      let response: AppearanceResponse;
      try {
        response = await client.getAppearance();
      } catch (error) {
        reading = false;
        if (cancelled) return;
        // Older servers and deployments without accounts answer 404 or 403:
        // appearance stays in this browser. Other failures retry on the next
        // change and on refocus.
        const status = errorStatus(error);
        phase.current = status === 403 || status === 404 ? "off" : "failed";
        return;
      }
      reading = false;
      if (cancelled) return;
      phase.current = "ready";
      const remote = response.settings ? parseAppearanceSettings(response.settings) : null;
      const remoteBody = remote ? JSON.stringify(remote) : null;
      const previous = readBaseline();
      const baseline = baselineFor(accountId);
      const local = latest.current;
      const localBody = JSON.stringify(local);
      if (localBody !== (baseline ?? mounted.current)) {
        // Changed here since this browser last agreed with the account.
        if (localBody === remoteBody) writeBaseline(accountId, localBody);
        else void save(local);
        return;
      }
      if (remote && remoteBody) {
        writeBaseline(accountId, remoteBody);
        if (remoteBody !== localBody) replaceSettings(remote);
        return;
      }
      // Nothing on the account yet. Another account's look starts over from
      // today's look, keeping this device's light or dark mode.
      let start = local;
      if (previous && previous.accountId !== accountId) {
        start = { ...DEFAULT_APPEARANCE_SETTINGS, mode: local.mode };
        replaceSettings(start);
      }
      writeBaseline(accountId, JSON.stringify(start));
    }

    async function save(next: AppearanceSettings) {
      const body = JSON.stringify(next);
      try {
        await client.updateAppearance({ settings: next });
      } catch (error) {
        // A server that refuses the look (an older release mid-deploy) stops
        // syncing for this session; otherwise it still differs from the
        // baseline, so the next read saves it.
        if (!cancelled && errorStatus(error) === 400) phase.current = "off";
        return;
      }
      if (!cancelled) writeBaseline(accountId, body);
    }

    loadRef.current = load;
    saveRef.current = save;
    void load();
    const onVisible = () => {
      if (document.visibilityState !== "visible") return;
      if (Date.now() - lastRead.current < REFRESH_INTERVAL_MS) return;
      if (phase.current !== "off") void load();
    };
    document.addEventListener("visibilitychange", onVisible);
    // A window left visible behind another app comes back through focus.
    window.addEventListener("focus", onVisible);
    return () => {
      cancelled = true;
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("focus", onVisible);
    };
  }, [accountId, client, replaceSettings]);

  useEffect(() => {
    const current = phase.current;
    // Before the first read, the read itself saves what changed meanwhile.
    if (current === "off" || current === "loading") return;
    const timer = window.setTimeout(() => {
      if (current === "failed") {
        void loadRef.current?.();
        return;
      }
      if (baselineFor(accountId) === JSON.stringify(settings)) return;
      void saveRef.current?.(settings);
    }, SAVE_DELAY_MS);
    return () => window.clearTimeout(timer);
  }, [accountId, settings]);

  return null;
}
