// An app's own address survives the page URL: through the web app's real
// router to the address the app page hands the app (escaped paths included).
import { expect, test } from "bun:test";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
} from "@tanstack/react-router";
import { appPageLocation, matchAppPage } from "@opengeni/react/app/routes/app-page";

const WORKSPACE = "0f1e2d3c-4b5a-4968-8776-655443322110";
const APP = "4d5e6f7a-8b9c-4d4e-9f5a-6b7c8d9e0f1a";

test("an app's address comes back as it was after a trip through the router", async () => {
  const root = createRootRoute();
  const app = createRoute({
    getParentRoute: () => root,
    path: "/workspaces/$workspaceId/apps/$appId/$",
  });
  const router = createRouter({
    routeTree: root.addChildren([app]),
    history: createMemoryHistory({ initialEntries: ["/"] }),
  });
  await router.load();
  // The same address once normalised, as the app's frame would load it.
  const same = (href: string) => new URL(href, "https://app.example").href;
  for (const href of [
    "/",
    "/releases/2?tab=1#top",
    "/team%20reports?tab=2",
    "/files/team%2Freports?tab=2#top",
    "/caf%C3%A9/menu",
    "/100%25",
  ]) {
    await router.navigate(appPageLocation(WORKSPACE, APP, href) as never);
    const { pathname, search } = router.state.location;
    expect(router.state.matches.at(-1)?.routeId).toBe(app.id);
    const match = matchAppPage(pathname, (search as { at?: unknown }).at);
    expect(match?.appId).toBe(APP);
    expect(same(match!.siteHref)).toBe(same(href));
  }
  // What the router would read as a parameter arrives escaped: the same path.
  await router.navigate(appPageLocation(WORKSPACE, APP, "/files/$id/{name}") as never);
  expect(router.state.matches.at(-1)?.routeId).toBe(app.id);
  const escaped = matchAppPage(router.state.location.pathname, undefined)!.siteHref;
  expect(decodeURIComponent(escaped)).toBe("/files/$id/{name}");
  // A stray `%`, or an escape that doesn't decode, still lands on the app page.
  for (const [href, expected] of [
    ["/discount/50%", "/discount/50%25"],
    ["/%E0%A4%A/ok%20x", "/%25E0%25A4%25A/ok%20x"],
    ["/%FF", "/%25FF"],
  ] as const) {
    await router.navigate(appPageLocation(WORKSPACE, APP, href) as never);
    expect(router.state.matches.at(-1)?.routeId).toBe(app.id);
    const shown = matchAppPage(router.state.location.pathname, undefined)?.siteHref;
    expect(same(shown!)).toBe(same(expected));
  }
  // `..`, encoded or not, never leaves the app.
  for (const href of ["/a/../../settings", "/%2E%2E/%2e%2e/settings"]) {
    const location = appPageLocation(WORKSPACE, APP, href);
    expect(location.to).toBe(`/workspaces/${WORKSPACE}/apps/${APP}/settings`);
  }
});
