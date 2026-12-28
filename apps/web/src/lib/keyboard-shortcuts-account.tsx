// A signed-in person's own keyboard shortcuts, the same in every browser and in
// the desktop app: their account holds them, this browser keeps a copy so the
// keys work from the first press.
//
// A change is used at once and saved to the account. One that doesn't reach it
// (offline, a server mid-deploy) stays marked as unsaved in the copy and is
// saved the next time the app opens or comes back into view; until then the
// account's older keys don't replace it. Each platform is saved on its own, so
// a page on a Mac never undoes a change made on Windows.
import type {
  KeyboardShortcutsResponse,
  UpdateKeyboardShortcutsRequest,
} from "@opengeni/contracts/keyboard-shortcuts";
import {
  KEYBOARD_SHORTCUT_PLATFORMS,
  NO_KEYBOARD_SHORTCUT_CHANGES,
  parseKeyboardShortcutSettings,
  type KeyboardShortcutPlatform,
  type KeyboardShortcutSettings,
  type PlatformKeyboardShortcuts,
} from "@opengeni/contracts/keyboard-shortcut-settings";
import {
  currentPlatform,
  CustomShortcutsProvider,
  type CustomShortcuts,
} from "@opengeni/react/app/lib/custom-shortcuts-context";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";

export type KeyboardShortcutsClient = {
  getKeyboardShortcuts(): Promise<KeyboardShortcutsResponse>;
  updateKeyboardShortcuts(
    request: UpdateKeyboardShortcutsRequest,
  ): Promise<KeyboardShortcutsResponse>;
};

const REFRESH_INTERVAL_MS = 60_000;

/** This browser's copy; `unsaved` lists the platforms the account doesn't have yet. */
type Copy = { shortcuts: KeyboardShortcutSettings; unsaved: KeyboardShortcutPlatform[] };

export function keyboardShortcutsKey(accountId: string | null): string {
  return `opengeni.keyboardShortcuts.${accountId ?? "local"}`;
}

function parseCopy(text: string | null): Copy {
  try {
    const value = JSON.parse(text ?? "null") as Partial<Copy> | null;
    if (value && typeof value === "object") {
      const unsaved: unknown[] = Array.isArray(value.unsaved) ? value.unsaved : [];
      return {
        shortcuts: parseKeyboardShortcutSettings(value.shortcuts),
        unsaved: KEYBOARD_SHORTCUT_PLATFORMS.filter((platform) => unsaved.includes(platform)),
      };
    }
  } catch {}
  return { shortcuts: NO_KEYBOARD_SHORTCUT_CHANGES, unsaved: [] };
}

function readCopy(key: string): Copy {
  try {
    return parseCopy(localStorage.getItem(key));
  } catch {
    return parseCopy(null);
  }
}

function writeCopy(key: string, copy: Copy) {
  try {
    localStorage.setItem(key, JSON.stringify(copy));
  } catch {}
}

function errorStatus(error: unknown): number | null {
  const status = (error as { status?: unknown } | null)?.status;
  return typeof status === "number" ? status : null;
}

export function KeyboardShortcutsAccount({
  client,
  accountId,
  children,
}: {
  client: KeyboardShortcutsClient;
  /** The signed-in person; null where nobody signs in, and keys stay in this browser. */
  accountId: string | null;
  children: ReactNode;
}) {
  const key = keyboardShortcutsKey(accountId);
  const [state, setState] = useState(() => ({ key, copy: readCopy(key) }));
  // Another person signed in: their keys, from the first render.
  const copy = state.key === key ? state.copy : readCopy(key);
  if (state.key !== key) setState({ key, copy });
  const latest = useRef(copy);
  latest.current = copy;
  const [saveFailed, setSaveFailed] = useState(false);
  const [onAccount, setOnAccount] = useState(accountId !== null);
  const syncRef = useRef<(() => Promise<void>) | null>(null);

  const keep = useCallback(
    (next: Copy) => {
      latest.current = next;
      writeCopy(key, next);
      setState({ key, copy: next });
    },
    [key],
  );

  useEffect(() => {
    setSaveFailed(false);
    setOnAccount(accountId !== null);
    if (accountId === null) {
      syncRef.current = null;
      return;
    }
    let cancelled = false;
    let off = false;
    let busy = false;
    let again = false;
    let lastSync = 0;

    /** Saves what the account doesn't have yet; false when that failed. */
    async function saveUnsaved(): Promise<boolean> {
      for (;;) {
        const [platform] = latest.current.unsaved;
        if (!platform || cancelled) return true;
        const sent = latest.current.shortcuts[platform];
        await client.updateKeyboardShortcuts({
          platform,
          shortcuts: sent as UpdateKeyboardShortcutsRequest["shortcuts"],
        });
        if (cancelled) return false;
        // Changed again while saving: go round once more.
        if (latest.current.shortcuts[platform] !== sent) continue;
        keep({
          ...latest.current,
          unsaved: latest.current.unsaved.filter((each) => each !== platform),
        });
      }
    }

    async function sync() {
      if (off) return;
      if (busy) {
        again = true;
        return;
      }
      busy = true;
      try {
        do {
          again = false;
          lastSync = Date.now();
          await saveUnsaved();
          if (cancelled) return;
          setSaveFailed(false);
          const response = await client.getKeyboardShortcuts();
          if (cancelled) return;
          const { unsaved } = latest.current;
          const remote = parseKeyboardShortcutSettings(response.shortcuts);
          // Changed while reading: that platform's newer keys stay.
          const shortcuts = { ...remote };
          for (const platform of unsaved) shortcuts[platform] = latest.current.shortcuts[platform];
          if (JSON.stringify(shortcuts) !== JSON.stringify(latest.current.shortcuts)) {
            keep({ shortcuts, unsaved });
          }
        } while (again || latest.current.unsaved.length > 0);
      } catch (error) {
        if (cancelled) return;
        // Older servers and deployments without accounts answer 404 or 403:
        // shortcuts stay in this browser. Anything else is tried again.
        const status = errorStatus(error);
        if (status === 403 || status === 404) {
          off = true;
          setOnAccount(false);
        } else {
          setSaveFailed(latest.current.unsaved.length > 0);
        }
      } finally {
        busy = false;
      }
    }

    syncRef.current = sync;
    void sync();
    const onVisible = () => {
      if (document.visibilityState !== "visible") return;
      if (latest.current.unsaved.length === 0 && Date.now() - lastSync < REFRESH_INTERVAL_MS)
        return;
      void sync();
    };
    const onOnline = () => void sync();
    document.addEventListener("visibilitychange", onVisible);
    // A window left visible behind another app comes back through focus.
    window.addEventListener("focus", onVisible);
    window.addEventListener("online", onOnline);
    return () => {
      cancelled = true;
      syncRef.current = null;
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("focus", onVisible);
      window.removeEventListener("online", onOnline);
    };
  }, [accountId, client, keep]);

  // Another tab changed them.
  useEffect(() => {
    const onStorage = (event: StorageEvent) => {
      if (event.key !== key) return;
      const next = parseCopy(event.newValue);
      latest.current = next;
      setState({ key, copy: next });
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, [key]);

  const platform = useMemo(() => currentPlatform(), []);
  const changes = copy.shortcuts[platform];
  const save = useCallback(
    (next: PlatformKeyboardShortcuts) => {
      const { shortcuts, unsaved } = latest.current;
      keep({
        shortcuts: { ...shortcuts, [platform]: next },
        unsaved:
          accountId === null || unsaved.includes(platform) ? unsaved : [...unsaved, platform],
      });
      void syncRef.current?.();
    },
    [accountId, keep, platform],
  );
  const value = useMemo<CustomShortcuts>(
    () => ({ changes, save, keptIn: onAccount ? "account" : "browser", saveFailed }),
    [changes, save, onAccount, saveFailed],
  );
  return <CustomShortcutsProvider value={value}>{children}</CustomShortcutsProvider>;
}
