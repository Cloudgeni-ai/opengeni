import type { Page } from "playwright";

/**
 * The app's dock shows only the tabs a chat has content for; the rest sit in
 * its empty view or behind "+". The app's one-tool panel lists its tools when
 * none is open and switches by the open tool's name. Open a tab whichever way
 * it is offered.
 */
export async function openDockTab(page: Page, name: string): Promise<void> {
  const dock = page.locator("[data-dock-chrome]").filter({ visible: true }).first();
  await dock.waitFor();
  const tab = dock.getByRole("tab", { name, exact: true });
  if (await tab.isVisible()) return tab.click();
  const choice = dock.locator("[data-dock-landing-tab]").filter({ hasText: name });
  if (await choice.isVisible()) return choice.click();
  const tool = dock.locator("[data-dock-tool-current]");
  if (await tool.isVisible()) {
    if ((await tool.innerText()).trim() === name) return;
    await tool.click();
    // Its items carry the tool's shortcut too, so match on the name.
    await page.locator("[data-dock-menu-tab]").filter({ hasText: name }).first().click();
    return;
  }
  await dock.getByRole("button", { name: "More", exact: true }).click();
  await page.getByRole("menuitem", { name, exact: true }).click();
}

/**
 * Desktop hides the dock from the header toggle. A phone's overlay has its own
 * one ×: "Hide workspace", or "Close <tool>" in the app's tool list, which also
 * closes the open tool so the panel comes back on its list.
 */
export async function hideWorkspace(page: Page): Promise<void> {
  const phone = (page.viewportSize()?.width ?? 1280) < 1024;
  const target = phone
    ? page.locator("[data-dock-chrome] [data-dock-close]").filter({ visible: true })
    : page.getByRole("button", { name: "Hide workspace", exact: true });
  await target.first().click();
}
