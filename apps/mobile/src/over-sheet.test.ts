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

test("Close names its own pages, so a second press can't take the sheet below", () => {
  const sent: unknown[] = [];
  const [close] = pageOptions({
    navigation: {
      getState: () => pages("index", "feedback", "session/[id]"),
      dispatch: (action) => void sent.push(action({ key: "pages" })),
    },
    route: { key: "session/[id]" },
  }).unstable_headerLeftItems!();
  close!.onPress();
  // With a target the router takes away the page this came from, or nothing.
  expect(sent).toEqual([{ type: "GO_BACK", target: "pages" }]);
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
