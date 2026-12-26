import { expect, test } from "bun:test";
import { Glob } from "bun";

/*
 * Over a sheet, iOS starts a page afresh when its native header comes or goes.
 * That takes back what the page itself said, so a page that hides or shows its
 * own header there never settles, and the app stops. The layout says it instead;
 * a page may only repeat it.
 */
const app = `${import.meta.dir}/../app/`;
/** Always the first page, or for developers only and opened from it. */
const NEVER_OVER_A_SHEET = new Set(["index", "lab", "lab-call"]);

test("no page has another native header than the layout gives it", async () => {
  const layout = await Bun.file(`${app}_layout.tsx`).text();
  const hiddenInLayout = new Set(
    [...layout.matchAll(/<Stack\.Screen\s+name="([^"]+)"[^]*?\/>/gu)]
      .filter(([screen]) => screen.includes("headerShown: false"))
      .map(([, name]) => name!),
  );
  expect(hiddenInLayout).toContain("feedback");
  const differing: string[] = [];
  for await (const file of new Glob("**/*.tsx").scan(app)) {
    const name = file.replace(/\.tsx$/u, "");
    if (name.endsWith("_layout") || NEVER_OVER_A_SHEET.has(name)) continue;
    for (const [said] of (await Bun.file(app + file).text()).matchAll(/headerShown[^,}\n]*/gu))
      if (said.trim() !== "headerShown: false" || !hiddenInLayout.has(name))
        differing.push(`${name}: ${said.trim()}`);
  }
  expect(differing).toEqual([]);
});
