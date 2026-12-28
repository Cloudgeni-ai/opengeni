import { expect, test } from "bun:test";

// The navigator paints light grey behind every page unless it is told the
// app's own colour, and that showed in dark mode wherever a page didn't reach.
test("the navigator paints the app's own background behind every page", async () => {
  const layout = await Bun.file(`${import.meta.dir}/../app/_layout.tsx`).text();
  expect(layout).toMatch(/<PageBackground>\s*<AppStack \/>\s*<\/PageBackground>/u);
  expect(layout).toContain("pageBackground(useColorScheme())");
});
