import { afterAll, afterEach, beforeEach, expect, mock, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import {
  Outlet,
  RouterProvider,
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
} from "@tanstack/react-router";
import {
  PersonalSecurityProvider,
  type PersonalSecurityContextValue,
} from "@/lib/personal-security-context";

const page = "https://app.example.com/settings/security";
GlobalRegistrator.register({ url: page });
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
// React DOM loads after the DOM is registered.
const { act, useState } = await import("react");
const { createRoot } = await import("react-dom/client");
mock.module("@/components/use-browser-account-popup", () => ({
  useBrowserAccountPopup: () => ({ open() {} }),
}));
mock.module("@opengeni/react/accounts", () => ({ useBrowserAccounts: () => ({}) }));
const actualApi = await import("@/api");
mock.module("@/api", () => ({ ...actualApi, apiBaseUrl: "https://app.example.com" }));
const actualSonner = await import("sonner");
const toastError = mock((_title: string, _options?: unknown) => undefined);
mock.module("sonner", () => ({ ...actualSonner, toast: { error: toastError } }));
const { PersonalSecurityRoute } = await import("./personal-security");

const RETURN_KEY = "opengeni:account-deletion-return";
const originalFetch = globalThis.fetch;
const originalAssign = window.location.assign;
const assign = mock((_url: string) => undefined);
let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

beforeEach(() => {
  window.location.href = page;
  window.sessionStorage.clear();
  assign.mockClear();
  toastError.mockClear();
  Object.defineProperty(window.location, "assign", { configurable: true, value: assign });
  globalThis.fetch = (async (input) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url.endsWith("/v1/me/account-deletion")) {
      return Response.json({
        closeOrganizations: [],
        leaveOrganizations: [],
        blockers: [],
        request: null,
        signInAgainRequired: true,
      });
    }
    return Response.json({
      email: "human@example.com",
      emailVerified: true,
      identityRevision: 1,
      identityId: "00000000-0000-4000-8000-000000000003",
      freshAuthenticationRequired: false,
      methods: [],
    });
  }) as typeof fetch;
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  globalThis.fetch = originalFetch;
  Object.defineProperty(window.location, "assign", { configurable: true, value: originalAssign });
});
afterAll(() => {
  mock.restore();
  GlobalRegistrator.unregister();
});

const button = (label: string) =>
  [...document.querySelectorAll("button")].find((each) => each.textContent === label);
async function click(label: string) {
  await act(async () => {
    button(label)!.click();
    await new Promise((resolve) => setTimeout(resolve, 20));
  });
}

/** Opens deletion and presses "Sign in again". As in the app, signing out takes the page down. */
async function signInAgain(signOut: (takePageDown: (down: boolean) => void) => Promise<void>) {
  const handleManagedSignOut = mock(signOut);
  function App() {
    const [down, setDown] = useState(false);
    if (down) return null;
    return (
      <PersonalSecurityProvider
        value={
          {
            clientConfig: {
              auth: { mode: "managedSession", session: "cookie" },
              managedAuthSessionSetMode: "legacy",
            },
            authSession: { user: { id: "human", name: "Human", email: "human@example.com" } },
            accessKeyVersion: 1,
            handleManagedSignOut: () => handleManagedSignOut(setDown),
            revalidatePrincipalAccess() {},
          } as unknown as PersonalSecurityContextValue
        }
      >
        <Outlet />
      </PersonalSecurityProvider>
    );
  }
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  const rootRoute = createRootRoute({ component: App });
  const router = createRouter({
    routeTree: rootRoute.addChildren([
      createRoute({
        getParentRoute: () => rootRoute,
        path: "/settings/security",
        component: PersonalSecurityRoute,
      }),
    ]),
    history: createMemoryHistory({ initialEntries: ["/settings/security"] }),
  });
  await router.load();
  await act(async () => root.render(<RouterProvider router={router} />));
  await click("Review deletion");
  await click("Sign in again");
  expect(handleManagedSignOut).toHaveBeenCalledTimes(1);
}

const pause = () => new Promise((resolve) => setTimeout(resolve, 20));

test("signing in again from the deletion dialog signs out, then opens sign-in", async () => {
  await signInAgain(async (takePageDown) => {
    takePageDown(true);
    await pause();
  });
  await act(pause);
  expect(assign).toHaveBeenCalledWith("/settings/security");
  expect(window.sessionStorage.getItem(RETURN_KEY)).toContain("human");
  expect(toastError).not.toHaveBeenCalled();
});

test("staying signed in for an upload leaves the page alone", async () => {
  await signInAgain(async () => undefined);
  await act(pause);
  expect(assign).not.toHaveBeenCalled();
  expect(window.sessionStorage.getItem(RETURN_KEY)).toBeNull();
  expect(toastError).not.toHaveBeenCalled();
});

test("a sign-out that fails says so, though the page was replaced meanwhile", async () => {
  await signInAgain(async (takePageDown) => {
    takePageDown(true);
    await pause();
    takePageDown(false);
    throw new Error("offline");
  });
  await act(pause);
  expect(toastError).toHaveBeenCalledWith("Couldn't sign out", {
    description: "Try again, then sign in to continue.",
  });
  expect(assign).not.toHaveBeenCalled();
});
