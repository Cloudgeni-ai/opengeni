import { NotFoundPanel, RootRouteErrorPanel } from "@/components/route-error";
import { RootRouteComponent } from "@/context";
import { consoleHostRedirectPath } from "@/lib/console-route";
import {
  availableSessionStorage,
  claimVitePreloadRecovery,
  currentViteBuildId,
} from "@/lib/vite-preload-recovery";
import { restoreMissedStylesheets } from "@opengeni/react/app/lib/warm-pages";
import { createRootRoute, redirect } from "@tanstack/react-router";

export const rootRoute = createRootRoute({
  // On a Console host, an in-app link into the app (a workspace, a chat, the
  // organization settings) opens the matching Console page instead.
  beforeLoad: ({ location, preload, abortController }) => {
    if (typeof window === "undefined") return;
    const target = consoleHostRedirectPath(
      window.location.hostname,
      location.pathname,
      location.searchStr,
    );
    if (target) throw redirect({ href: target, replace: true });
    // A stylesheet a page warm-up missed is fetched again before the next page
    // draws (for a moment at most): many pages and panels share it, and Vite
    // never asks again. Which pages need it isn't known here, so an outage
    // never reloads (the page whose own warm-up missed it does that). Only a
    // stylesheet the server no longer has, from an older build, makes this
    // navigation the tab's one recovery reload.
    const { signal } = abortController;
    const restoring = restoreMissedStylesheets(preload ? undefined : { signal });
    if (!restoring) return;
    return restoring.then((outcome) => {
      // A navigation replaced by another must not spend the one reload.
      if (outcome !== "gone" || preload || signal.aborted) return;
      const storage = availableSessionStorage(window);
      if (storage && claimVitePreloadRecovery(storage, currentViteBuildId(document)))
        throw redirect({ href: location.href, reloadDocument: true });
    });
  },
  component: RootRouteComponent,
  errorComponent: RootRouteErrorPanel,
  notFoundComponent: NotFoundPanel,
});
