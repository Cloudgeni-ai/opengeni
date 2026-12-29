import { expect, test } from "bun:test";

test("Home reads one row per automation and can open all of its runs", async () => {
  const home = await Bun.file(`${import.meta.dir}/../app/index.tsx`).text();
  // Folded by the server, so frequent runs can't fill the page.
  expect(/listSessionPage\(workspaceId, \{ limit: \d+, \.\.\.MENU_ROWS \}\)/.test(home)).toBe(true);
  const recent = home.split("sessions={sections.recent}")[1]?.split("</View>")[0];
  expect(recent?.includes("onShowRuns={showRuns}")).toBe(true);
});
