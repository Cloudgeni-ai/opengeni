import { expect, mock, test } from "bun:test";

let os = "ios";
mock.module("react-native", () => ({
  Platform: {
    get OS() {
      return os;
    },
  },
}));
mock.module("expo-router", () => ({ useNavigation: () => null, useRoute: () => null }));
const { isOverSheet, pageOptions, SHEETS } = await import("./over-sheet");
const { StackRouter } = await import("expo-router/build/react-navigation/routers/StackRouter");

const pages = (...names: string[]) => ({ routes: names.map((name) => ({ key: name, name })) });
const options = (open: ReturnType<typeof pages>, key: string) =>
  pageOptions({ navigation: { getState: () => open, dispatch: () => undefined }, route: { key } });

test("a page is over a sheet when one is open anywhere below it", () => {
  const open = pages("index", "session/[id]", "session-cards/[id]", "artifact/[id]", "inbox");
  expect(open.routes.map(({ key }) => isOverSheet(open, key))).toEqual([
    false,
    false,
    false,
    true,
    true,
  ]);
  expect(isOverSheet(open, "gone")).toBe(false);
  expect(isOverSheet(undefined, "index")).toBe(false);
});

test("such a page gets Close; other pages keep Back", () => {
  const open = pages("index", "feedback", "session/[id]");
  expect(options(open, "session/[id]").unstable_headerLeftItems!()).toMatchObject([
    { accessibilityLabel: "Close" },
  ]);
  expect(options(pages("index", "session/[id]"), "session/[id]")).toEqual({ headerShown: true });
});

test("Close pressed twice leaves the sheet below", () => {
  const names = ["index", "feedback", "session/[id]"];
  const router = StackRouter({});
  const known = { routeNames: names, routeParamList: {}, routeGetIdList: {} };
  let open = router.getRehydratedState(
    { index: 2, routes: names.map((name) => ({ key: name, name })) },
    known,
  );
  const [close] = pageOptions({
    navigation: {
      getState: () => open,
      // As the navigator does it: the action says which page it came from.
      dispatch: (action) => {
        const next = router.getStateForAction(
          open,
          { ...action(open), source: "session/[id]" } as Parameters<
            typeof router.getStateForAction
          >[1],
          known,
        );
        if (next) open = next as typeof open;
      },
    },
    route: { key: "session/[id]" },
  }).unstable_headerLeftItems!();
  close!.onPress();
  expect(open.routes.map(({ name }) => name)).toEqual(["index", "feedback"]);
  close!.onPress();
  expect(open.routes.map(({ name }) => name)).toEqual(["index", "feedback"]);
});

test("on Android such a page has its Back as anywhere else", () => {
  os = "android";
  expect(options(pages("index", "feedback", "session/[id]"), "session/[id]")).toEqual({
    headerShown: true,
  });
  os = "ios";
});

test("the sheets here are the layout's", async () => {
  const layout = await Bun.file(`${import.meta.dir}/../app/_layout.tsx`).text();
  const sheets = [...layout.matchAll(/<Stack\.Screen\s+name="([^"]+)"[^]*?\/>/gu)]
    .filter(([page]) => /presentation: "(?:modal|formSheet)"/u.test(page))
    .map(([, name]) => name!);
  expect(sheets.sort()).toEqual([...SHEETS].sort());
});
