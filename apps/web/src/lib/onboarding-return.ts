import { useEffect, useRef } from "react";

/** The part of the app router that onboarding needs to leave a path with no page. */
export type OnboardingReturnRouter = {
  getMatchedRoutes(pathname: string): readonly [unknown, unknown, unknown];
  state: { location: { pathname: string } };
  navigate(options: { to: "/"; replace: true }): Promise<unknown>;
};

/** Whether the app has a page for `pathname`, so a reload or revalidation there shows it. */
export function pathHasAppPage(router: OnboardingReturnRouter, pathname: string): boolean {
  return router.getMatchedRoutes(pathname)[2] !== undefined;
}

/**
 * Signed-out visitors see sign-in and onboarding on whatever path they opened
 * (for example a `/sign-in` link from a website). Onboarding that finishes
 * without its own destination stays where it is, which is right for a deep
 * link but shows Page not found on a path the app has no page for. Go home
 * in that case; it opens the person's workspace.
 */
export async function leaveOnboardingPathWithoutPage(
  router: OnboardingReturnRouter,
): Promise<void> {
  if (pathHasAppPage(router, router.state.location.pathname)) return;
  await router.navigate({ to: "/", replace: true });
}

/**
 * Paths people are sent to for signing in or up (website links, bookmarks).
 * The app has no page for them: sign-in shows on whatever path was opened.
 */
const SIGN_IN_ENTRY_PATHS = new Set([
  "/sign-in",
  "/signin",
  "/log-in",
  "/login",
  "/sign-up",
  "/signup",
  "/register",
]);

function isSignInEntryPath(pathname: string): boolean {
  return SIGN_IN_ENTRY_PATHS.has(pathname.replace(/\/+$/, "").toLowerCase());
}

/**
 * Sign-in also shows on whatever path a signed-out visitor opened. Once the
 * person is signed in the app renders that path, so a path without a page
 * (such as `/sign-in`) would end on Page not found. Go home instead, which
 * opens their workspace. `signedInHere` says the person just signed in or up
 * on this path in this tab; otherwise (already signed in when the page
 * loaded) only the sign-in entry paths go home, and a mistyped address still
 * shows Page not found. Paths with a page, including deep links and sign-in
 * handoffs, are kept.
 */
export async function leaveSignInPathWithoutPage(
  router: OnboardingReturnRouter,
  { signedInHere }: { signedInHere: boolean },
): Promise<void> {
  const { pathname } = router.state.location;
  if (pathHasAppPage(router, pathname)) return;
  if (!signedInHere && !isSignInEntryPath(pathname)) return;
  await router.navigate({ to: "/", replace: true });
}

/**
 * Leaves a path without a page once the person is signed in: always after
 * they signed in here (the sign-in surface was shown in this tab), and for
 * the sign-in entry paths when they were already signed in.
 */
export function useLeaveSignInPathWithoutPage(
  router: OnboardingReturnRouter,
  { signedOut, signedIn }: { signedOut: boolean; signedIn: boolean },
): void {
  const sawSignedOut = useRef(false);
  useEffect(() => {
    if (signedOut) {
      sawSignedOut.current = true;
      return;
    }
    if (!signedIn) return;
    const signedInHere = sawSignedOut.current;
    sawSignedOut.current = false;
    void leaveSignInPathWithoutPage(router, { signedInHere });
  }, [signedOut, signedIn, router]);
}
