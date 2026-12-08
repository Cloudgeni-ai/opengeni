// Run with Electron after bundling (external: electron), not with the Bun unit runner:
//   (cd apps/web && bun run vite dev . --config test/desktop-rail-preview.vite.config.ts --port 4317)
//   bun build test/electron/sidebar-context-menu.ts --target=node --format=cjs --external electron --outfile /tmp/sidebar-context-menu.cjs
//   OPENGENI_RAIL_URL='http://127.0.0.1:4317/test/desktop-rail.html?platform=macos&layout=customized' \
//     xvfb-run -a electron --no-sandbox /tmp/sidebar-context-menu.cjs
// The real rail in a real Electron window, with the app window's own
// `context-menu` hook (window.ts): a right-click on a sidebar entry opens
// Opengeni's menu and never the shell's "Open Link in Browser", while a plain
// link elsewhere still gets the shell's menu.
import { app, BrowserWindow } from "electron";
import assert from "node:assert/strict";

app.on("window-all-closed", () => {});
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function until(check: () => Promise<boolean> | boolean, ms: number): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (!(await check()) && Date.now() < deadline) await sleep(50);
  return check();
}

async function main() {
  const url = process.env.OPENGENI_RAIL_URL;
  assert.ok(url, "OPENGENI_RAIL_URL names the rail preview");
  await app.whenReady();
  const window = new BrowserWindow({ width: 1100, height: 760, show: true });
  const shellMenus: string[] = [];
  // What window.ts listens to: the shell shows its link menu from this event.
  window.webContents.on("context-menu", (_event, params) => shellMenus.push(params.linkURL));
  try {
    await window.loadURL(url);
    const js = <T>(code: string) => window.webContents.executeJavaScript(code) as Promise<T>;
    assert.ok(
      await until(
        () =>
          js<boolean>(
            `Boolean(document.querySelector('[data-sidebar-entry="item:app-incidents"] a'))`,
          ),
        60_000,
      ),
      "the rail shows the Incidents app",
    );
    // A plain link outside the sidebar, to show the hook does fire.
    await js(`(() => {
      const link = document.createElement("a");
      link.id = "plain-link";
      link.href = "https://example.com/";
      link.textContent = "Plain link";
      link.style.cssText = "position:fixed;right:40px;top:40px;padding:8px;z-index:99999";
      document.body.append(link);
    })()`);
    const rightClick = async (selector: string) => {
      const box = JSON.parse(
        await js<string>(
          `JSON.stringify(document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect())`,
        ),
      ) as { x: number; y: number; width: number; height: number };
      const x = Math.round(box.x + Math.min(40, box.width / 2));
      const y = Math.round(box.y + box.height / 2);
      window.webContents.sendInputEvent({ type: "mouseMove", x, y });
      window.webContents.sendInputEvent({
        type: "mouseDown",
        x,
        y,
        button: "right",
        clickCount: 1,
      });
      window.webContents.sendInputEvent({ type: "mouseUp", x, y, button: "right", clickCount: 1 });
    };

    await rightClick('[data-sidebar-entry="item:app-incidents"] a');
    assert.ok(
      await until(
        () =>
          js<boolean>(
            `Boolean(document.querySelector('[data-sidebar-entry-menu="item:app-incidents"]'))`,
          ),
        5_000,
      ),
      "Opengeni's menu opens on the app",
    );
    const items = await js<string[]>(
      `[...document.querySelectorAll('[data-sidebar-entry-menu] [role=menuitem]')].map((item) => item.textContent)`,
    );
    assert.ok(items.includes("Remove from sidebar"), `menu items: ${items.join(", ")}`);
    await sleep(500);
    assert.deepEqual(shellMenus, [], "the shell's link menu stays closed on a sidebar entry");

    window.webContents.sendInputEvent({ type: "keyDown", keyCode: "Escape" });
    await sleep(300);
    await rightClick("#plain-link");
    assert.ok(
      await until(() => shellMenus.length === 1, 5_000),
      "a plain link still gets the shell's menu",
    );
    console.log(
      `PASS: sidebar entries open Opengeni's menu (${items.join(", ")}); plain links keep the shell's`,
    );
  } catch (error) {
    console.error(error);
    process.exitCode = 1;
  } finally {
    window.destroy();
    app.exit(Number(process.exitCode ?? 0));
  }
}
void main();
