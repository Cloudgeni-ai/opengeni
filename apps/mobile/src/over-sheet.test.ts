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
const options = (open: ReturnType<typeof pages>, key: string, goBack = () => undefined) =>
  pageOptions({ navigation: { getState: () => open, goBack }, route: { key } });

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

test("such a page gets Close, which leaves that page; other pages keep Back", () => {
  let left = 0;
  const open = pages("index", "feedback", "session/[id]");
  const close = options(open, "session/[id]", () => void (left += 1)).unstable_headerLeftItems!();
  expect(close).toMatchObject([{ accessibilityLabel: "Close" }]);
  close[0]!.onPress();
  expect(left).toBe(1);
  expect(options(pages("index", "session/[id]"), "session/[id]")).toEqual({ headerShown: true });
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
