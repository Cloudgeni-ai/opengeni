import type { Page } from "playwright";
import { safePath } from "./args";
import {
  CAPTURE_FILE_PATH,
  CHANGES_LAYOUT_SELECTOR,
  CHANNEL_A_PATH,
  MANAGED_SESSION_PATH,
  OPTIONAL_ANALYTICS_CHUNK_PATH,
  PANEL_TOOL_CURRENT_SELECTOR,
  WORKSPACE_SURFACE_SELECTOR,
} from "./constants";
import type { BrowserProblems, BrowserRequestFailure } from "./receipt";

export async function waitForUi(
  condition: () => Promise<boolean>,
  timeoutMs: number,
  label: string,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await condition())) {
    if (Date.now() >= deadline) throw new Error(`timed out waiting for ${label}`);
    await Bun.sleep(250);
  }
}

export function observePage(page: Page): BrowserProblems {
  const problems: BrowserProblems = {
    console: [],
    page: [],
    failedRequests: [],
    badResponses: [],
    channelA: [],
  };
  page.on("console", (message) => {
    if (
      (message.type() === "warning" || message.type() === "error") &&
      !isBrowserGpuDriverDiagnostic(message.text())
    ) {
      problems.console.push(message.text());
    }
  });
  page.on("pageerror", (error) => problems.page.push(String(error)));
  page.on("request", (request) => {
    const path = safePath(request.url());
    if (CHANNEL_A_PATH.test(path)) problems.channelA.push(path);
  });
  page.on("requestfailed", (request) => {
    const path = safePath(request.url());
    const errorText = request.failure()?.errorText ?? "unknown request failure";
    if (isExpectedBrowserCancellation(path, errorText)) return;
    problems.failedRequests.push({
      method: request.method(),
      errorText,
      path,
      resourceType: request.resourceType(),
    });
  });
  page.on("response", (response) => {
    if (response.status() >= 400) {
      problems.badResponses.push(`${response.status()} ${safePath(response.url())}`);
    }
  });
  return problems;
}

export function isExpectedBrowserCancellation(path: string, errorText: string): boolean {
  if (errorText !== "net::ERR_ABORTED") return false;
  return (
    CAPTURE_FILE_PATH.test(path) ||
    OPTIONAL_ANALYTICS_CHUNK_PATH.test(path) ||
    MANAGED_SESSION_PATH.test(path)
  );
}

// Chromium's GPU process reports its own driver performance hints through the
// page console, tagged with the WebGL context they concern. On the GPU-less CI
// runner, presenting a WebGL canvas (the terminal's WebGL renderer) reads its
// pixels back for software compositing, and the driver notes that stall. No
// page script wrote it and nothing failed; Chromium caps it at four messages.
// Only that exact performance hint is ignored; other GL messages still fail.
const GPU_DRIVER_READ_PIXELS_DIAGNOSTIC =
  /^\[\.WebGL-0x[0-9a-f]+\]GL Driver Message \(OpenGL, Performance, [A-Z0-9_]+, (?:High|Medium|Low)\): GPU stall due to ReadPixels(?: \(this message will no longer repeat\))?$/;

export function isBrowserGpuDriverDiagnostic(text: string): boolean {
  return GPU_DRIVER_READ_PIXELS_DIAGNOSTIC.test(text);
}

const acceptanceUuid = "[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}";

// A background GET the browser aborted is a client-side cancellation
// (navigation, unmount, superseded query). Server and transport failures
// surface as other net:: errors or as bad responses, and aborted document
// loads (pages, iframes, previews) are never benign; all still fail acceptance.
function isClientCancelledBackgroundGetV8(failure: BrowserRequestFailure): boolean {
  return (
    failure.method === "GET" &&
    failure.errorText === "net::ERR_ABORTED" &&
    failure.resourceType !== "document"
  );
}

const optionalCapabilityResponse = new RegExp(
  `^(?:403 /v1/workspaces/${acceptanceUuid}/(?:github/app|machines)|404 /v1/workspaces/${acceptanceUuid}/sessions/${acceptanceUuid}/goal)$`,
  "i",
);

function expectedResourceConsole(response: string): string | undefined {
  const status = /^(403|404) /.exec(response)?.[1];
  return status
    ? `Failed to load resource: the server responded with a status of ${status} ()`
    : undefined;
}

export function assertNoProblems(problems: BrowserProblems, requireZeroChannelA: boolean): void {
  const console = [...problems.console];
  const badResponses = problems.badResponses.filter((response) => {
    if (!optionalCapabilityResponse.test(response)) return true;
    const expectedConsole = expectedResourceConsole(response);
    const consoleIndex = expectedConsole ? console.indexOf(expectedConsole) : -1;
    if (consoleIndex >= 0) console.splice(consoleIndex, 1);
    return false;
  });
  const active = {
    console,
    page: problems.page,
    failedRequests: problems.failedRequests.filter(
      (failure) => !isClientCancelledBackgroundGetV8(failure),
    ),
    badResponses,
    channelA: requireZeroChannelA ? problems.channelA : [],
  };
  if (Object.values(active).some((items) => items.length > 0)) {
    throw new Error(`browser acceptance problems: ${JSON.stringify(active)}`);
  }
}

export async function openWorkspaceIfCollapsed(page: Page): Promise<void> {
  const workspace = page.locator(WORKSPACE_SURFACE_SELECTOR);
  if (await workspace.isVisible()) return;

  // The hosted app opens the panel from its session header's "Open workspace"
  // button; the standalone SDK dock has its own control titled the same.
  // Acceptance must exercise whichever public affordance the mounted surface
  // exposes.
  const open = page
    .getByRole("button", { name: "Open workspace", exact: true })
    .or(page.getByTitle("Open workspace"))
    .first();
  await open.waitFor({ state: "visible", timeout: 20_000 });
  await open.click();
}

/**
 * Opens a session panel tool the way a person does. The hosted app's panel
 * holds one tool: empty, it lists its tools; with one open, the tool's name
 * in its header opens a menu of the others. A panel without that (embeds)
 * keeps a tab strip, whose Changes tab name carries a count.
 */
export async function openPanelTool(page: Page, toolId: string, name: string): Promise<void> {
  const listed = page.locator(`[data-dock-launcher] [data-dock-landing-tab="${toolId}"]`);
  const current = page.locator(PANEL_TOOL_CURRENT_SELECTOR);
  const tab = page.getByRole(
    "tab",
    toolId === "changes" ? { name: /Changes/ } : { name, exact: true },
  );
  await listed.or(current).or(tab).first().waitFor({ state: "visible", timeout: 20_000 });
  if (await listed.isVisible()) {
    await listed.click();
  } else if (await current.isVisible()) {
    if ((await current.getAttribute("data-dock-tool-current")) === toolId) return;
    await current.click();
    const item = page.locator(`[data-dock-menu-tab="${toolId}"]`);
    try {
      await item.waitFor({ state: "visible", timeout: 10_000 });
    } catch {
      throw new Error(`the session panel has no ${name} tool`);
    }
    await item.click();
  } else {
    await tab.click();
  }
}

export async function openChanges(page: Page): Promise<void> {
  await openPanelTool(page, "changes", "Changes");
  await page.locator(CHANGES_LAYOUT_SELECTOR).waitFor({
    state: "visible",
    timeout: 20_000,
  });
}
