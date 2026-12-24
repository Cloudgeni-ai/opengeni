// The connect flows' sign-in windows on a phone: the system sign-in browser.
import type {
  ConnectAttemptHints,
  ConnectNavigation,
  ConnectWindowHost,
} from "@opengeni/react/in-chat-connect-model";

/** The system sign-in browser the host app provides (for example expo-web-browser). */
export interface NativeConnectBrowser {
  /**
   * Open `url` in the system sign-in browser. Resolve once it closes or hands
   * back to the app; the result is not read.
   */
  openAuthSession(url: string): Promise<unknown>;
  /** Close a sign-in browser that is still open, where the platform allows it. */
  dismiss?(): void;
}

function requireHttps(url: string): void {
  if (!/^https:\/\/[^/@]+(\/|$)/iu.test(url) || /^https:\/\/[^/]*@/iu.test(url))
    throw new Error("Connect authorization requires an HTTPS destination without credentials");
}

/**
 * The connect cards' sign-in windows on a phone: the system sign-in browser.
 * `closed` turns true once the browser returns, so the card rechecks the
 * attempt's durable state at once instead of waiting out its poll.
 */
export function nativeConnectWindowHost(
  browser: NativeConnectBrowser,
  hints?: ConnectAttemptHints | undefined,
): ConnectWindowHost {
  const window = () => {
    let opened = false;
    let closed = false;
    const close = () => {
      if (!opened || closed) return;
      closed = true;
      try {
        browser.dismiss?.();
      } catch {
        /* The browser may already be gone. */
      }
    };
    const open = (url: string) => {
      requireHttps(url);
      opened = true;
      void Promise.resolve()
        .then(() => browser.openAuthSession(url))
        .catch(() => undefined)
        .finally(() => {
          closed = true;
        });
    };
    const navigation: ConnectNavigation = {
      openPopup(url) {
        open(url);
        return {
          close,
          get closed() {
            return closed;
          },
        };
      },
      redirect: open,
    };
    return { navigation, close };
  };
  return { reserve: window, open: () => window().navigation, ...(hints ? { hints } : {}) };
}
