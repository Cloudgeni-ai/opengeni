import { afterAll, afterEach, beforeEach, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { act, useState } from "react";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";

if (!globalThis.document) GlobalRegistrator.register();
const { AppearanceProvider, useAppearance, useSystemAppearance, APPEARANCE_KEY } =
  await import("../src/app/lib/appearance");
afterAll(() => GlobalRegistrator.unregister());
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT =
  true;

// The system's light or dark, changeable while the page is open.
let systemDark = false;
const listeners = new Set<() => void>();
function setSystem(dark: boolean) {
  systemDark = dark;
  for (const listener of listeners) listener();
}
window.matchMedia = ((query: string) => ({
  get matches() {
    return query === "(prefers-color-scheme: dark)" && systemDark;
  },
  media: query,
  addEventListener: (_: string, listener: () => void) => listeners.add(listener),
  removeEventListener: (_: string, listener: () => void) => listeners.delete(listener),
})) as unknown as typeof window.matchMedia;

let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
beforeEach(() => {
  localStorage.clear();
  listeners.clear();
  delete document.documentElement.dataset.ogTheme;
});
afterEach(async () => {
  if (root) await act(async () => root.unmount());
  host?.remove();
});

function SignedOut() {
  useSystemAppearance();
  return <p>signed out</p>;
}

let signIn: () => void = () => {};
let chosen: () => string = () => "";
function App() {
  const [signedIn, setSignedIn] = useState(false);
  const { appearance } = useAppearance();
  signIn = () => setSignedIn(true);
  chosen = () => appearance;
  return signedIn ? <p>app</p> : <SignedOut />;
}

async function render() {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () =>
    root.render(
      <AppearanceProvider>
        <App />
      </AppearanceProvider>,
    ),
  );
}

const theme = () => document.documentElement.dataset.ogTheme;

test("the first painted frame already follows the system, not the saved Dark", () => {
  localStorage.setItem(APPEARANCE_KEY, "dark");
  document.documentElement.dataset.ogTheme = "dark"; // what index.html applied before React
  setSystem(false);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  // Right after the commit, before the browser can paint: layout effects
  // have run, passive effects have not.
  const actEnvironment = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean };
  actEnvironment.IS_REACT_ACT_ENVIRONMENT = false;
  try {
    flushSync(() =>
      root.render(
        <AppearanceProvider>
          <SignedOut />
        </AppearanceProvider>,
      ),
    );
    expect(theme()).toBe("light");
  } finally {
    actEnvironment.IS_REACT_ACT_ENVIRONMENT = true;
  }
  expect(localStorage.getItem(APPEARANCE_KEY)).toBe("dark");
});

test("a signed-out page follows the system over a saved Dark, and Dark comes back after sign-in", async () => {
  localStorage.setItem(APPEARANCE_KEY, "dark");
  setSystem(false);
  await render();
  expect(theme()).toBe("light");
  await act(async () => setSystem(true));
  expect(theme()).toBe("dark");
  await act(async () => setSystem(false));
  expect(theme()).toBe("light");
  // The saved choice is neither shown as changed nor overwritten.
  expect(chosen()).toBe("dark");
  expect(localStorage.getItem(APPEARANCE_KEY)).toBe("dark");
  await act(async () => signIn());
  expect(theme()).toBe("dark");
  expect(localStorage.getItem(APPEARANCE_KEY)).toBe("dark");
  // Signed in, the saved choice wins over the system again.
  await act(async () => setSystem(true));
  await act(async () => setSystem(false));
  expect(theme()).toBe("dark");
});

test("a saved Light comes back after a dark system's signed-out page", async () => {
  localStorage.setItem(APPEARANCE_KEY, "light");
  setSystem(true);
  await render();
  expect(theme()).toBe("dark");
  await act(async () => signIn());
  expect(theme()).toBe("light");
  expect(localStorage.getItem(APPEARANCE_KEY)).toBe("light");
});

test("with no saved choice the app keeps following the system after sign-in", async () => {
  setSystem(true);
  await render();
  expect(theme()).toBe("dark");
  await act(async () => signIn());
  await act(async () => setSystem(false));
  expect(theme()).toBe("light");
  expect(localStorage.getItem(APPEARANCE_KEY)).toBeNull();
});
