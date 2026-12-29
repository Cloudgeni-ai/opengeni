import type { Locator, Page } from "playwright";
import {
  CHANGES_LAYOUT_SELECTOR,
  FILE_TREE_DIAGNOSTIC_FIELD_LENGTH,
  FILE_TREE_MAX_DIAGNOSTIC_ROWS,
  FILE_TREE_MAX_NAVIGATION_STEPS,
  FILE_TREE_READY_SELECTOR,
  SANDBOX_FILES_VIEWER_SELECTOR,
} from "./constants";
import { openChanges, openPanelTool } from "./page";
import { waitForSandboxFileViewerText } from "./sandbox-state";

type FileTreeObservation = {
  id: string;
  label: string;
  level: number | null;
  expanded: boolean | null;
};

function normalizeFileTreeLabel(value: string | null): string {
  return (value ?? "").replace(/\s+/g, " ").trim().slice(0, FILE_TREE_DIAGNOSTIC_FIELD_LENGTH);
}

async function readActiveFileTreeItem(
  page: Page,
  tree: Locator,
): Promise<{ activeId: string; item: Locator; observation: FileTreeObservation } | undefined> {
  const activeId = await tree.getAttribute("aria-activedescendant");
  if (!activeId) return undefined;

  const item = page.locator(`[id=${JSON.stringify(activeId)}]`);
  await item.waitFor({ state: "visible", timeout: 2_000 });
  const rawLevel = await item.getAttribute("aria-level");
  const level = Number(rawLevel);
  const rawExpanded = await item.getAttribute("aria-expanded");
  return {
    activeId,
    item,
    observation: {
      id: activeId.slice(0, FILE_TREE_DIAGNOSTIC_FIELD_LENGTH),
      label: normalizeFileTreeLabel(await item.textContent()),
      level: Number.isInteger(level) && level >= 1 ? level : null,
      expanded: rawExpanded === null ? null : rawExpanded === "true",
    },
  };
}

function rememberFileTreeObservation(
  observations: FileTreeObservation[],
  observation: FileTreeObservation,
): void {
  const previous = observations[observations.length - 1];
  if (
    previous?.id === observation.id &&
    previous.label === observation.label &&
    previous.level === observation.level &&
    previous.expanded === observation.expanded
  ) {
    return;
  }
  observations.push(observation);
  if (observations.length > FILE_TREE_MAX_DIAGNOSTIC_ROWS) observations.shift();
}

function fileTreeSelectionError(
  directory: string,
  file: string,
  reason: string,
  observations: readonly FileTreeObservation[],
): Error {
  return new Error(
    `file tree could not select ${directory}/${file}: ${reason}; observations=${JSON.stringify(observations)}`,
  );
}

export async function selectTreeFile(page: Page, directory: string, file: string): Promise<void> {
  const directoryItem = page.getByRole("treeitem").filter({ hasText: directory }).first();
  const directoryVisible = await directoryItem.isVisible();
  if (directoryVisible && (await directoryItem.getAttribute("aria-expanded")) !== "true") {
    await directoryItem.getByRole("button").first().click();
  }

  // The Files tree is virtualized: an expanded directory can truthfully contain
  // a file whose row is not mounted until keyboard navigation scrolls it into
  // view. Prefer the direct click when the row is already visible, then exercise
  // the tree's public composite-keyboard contract instead of assuming every
  // logical row permanently exists in the DOM.
  const fileItem = page.getByRole("treeitem").filter({ hasText: file }).first();
  if (directoryVisible && (await fileItem.isVisible())) {
    await fileItem.getByRole("button").click();
    return;
  }

  const tree = page.getByRole("tree").first();
  await tree.waitFor({ state: "visible", timeout: 20_000 });
  await tree.focus();
  await tree.press("Home");

  if (!(await tree.getAttribute("aria-activedescendant"))) {
    // A cold Files tab can mount the composite before its async capture rows
    // hydrate. Wait on the ARIA readiness contract rather than sleeping or
    // assuming the first virtual row already exists.
    await page.locator(FILE_TREE_READY_SELECTOR).first().waitFor({
      state: "visible",
      timeout: 20_000,
    });
    await tree.focus();
    await tree.press("Home");
  }

  const observations: FileTreeObservation[] = [];
  let directoryLevel: number | undefined;
  let directoryFailureReason = `directory traversal exceeded ${FILE_TREE_MAX_NAVIGATION_STEPS} steps`;
  for (let index = 0; index < FILE_TREE_MAX_NAVIGATION_STEPS; index += 1) {
    const active = await readActiveFileTreeItem(page, tree);
    if (!active) {
      directoryFailureReason = "the tree lost its active descendant during directory traversal";
      break;
    }
    rememberFileTreeObservation(observations, active.observation);
    if ((await active.item.getByText(directory, { exact: true }).count()) > 0) {
      if (active.observation.level === null) {
        throw fileTreeSelectionError(
          directory,
          file,
          `directory ${directory} has no valid aria-level`,
          observations,
        );
      }
      directoryLevel = active.observation.level;
      if (active.observation.expanded !== true) {
        await tree.press("ArrowRight");
      }
      await page
        .locator(
          `[id=${JSON.stringify(active.activeId)}][aria-expanded="true"]:not([aria-busy="true"])`,
        )
        .waitFor({ state: "visible", timeout: 20_000 });
      await tree.press("ArrowDown");
      const childId = await tree.getAttribute("aria-activedescendant");
      if (!childId) {
        throw fileTreeSelectionError(
          directory,
          file,
          `directory ${directory} lost the active descendant after expansion`,
          observations,
        );
      }
      if (childId === active.activeId) {
        throw fileTreeSelectionError(
          directory,
          file,
          `directory ${directory} exposed no navigable child after expansion`,
          observations,
        );
      }
      break;
    }

    await tree.press("ArrowDown");
    const nextActiveId = await tree.getAttribute("aria-activedescendant");
    if (!nextActiveId) {
      directoryFailureReason = "the tree lost its active descendant during directory traversal";
      break;
    }
    if (nextActiveId === active.activeId) {
      directoryFailureReason = "navigation stalled at the tree boundary";
      break;
    }
  }

  if (directoryLevel === undefined) {
    throw fileTreeSelectionError(directory, file, directoryFailureReason, observations);
  }

  let fileFailureReason = `file traversal exceeded ${FILE_TREE_MAX_NAVIGATION_STEPS} steps`;
  for (let index = 0; index < FILE_TREE_MAX_NAVIGATION_STEPS; index += 1) {
    const active = await readActiveFileTreeItem(page, tree);
    if (!active) {
      fileFailureReason = "the tree lost its active descendant during file traversal";
      break;
    }
    rememberFileTreeObservation(observations, active.observation);
    if (active.observation.level === null) {
      throw fileTreeSelectionError(
        directory,
        file,
        `tree item ${active.observation.id} has no valid aria-level`,
        observations,
      );
    }
    if (active.observation.level <= directoryLevel) {
      fileFailureReason = `navigation left the ${directory} subtree`;
      break;
    }
    if ((await active.item.getByText(file, { exact: true }).count()) > 0) {
      await tree.press("Enter");
      return;
    }

    await tree.press("ArrowDown");
    const nextActiveId = await tree.getAttribute("aria-activedescendant");
    if (!nextActiveId) {
      fileFailureReason = "the tree lost its active descendant during file traversal";
      break;
    }
    if (nextActiveId === active.activeId) {
      fileFailureReason = `navigation stalled inside the ${directory} subtree`;
      break;
    }
  }
  throw fileTreeSelectionError(directory, file, fileFailureReason, observations);
}

export async function assertColdReview(page: Page, marker: string): Promise<void> {
  await openChanges(page);
  await assertRepositoryChangesVisible(page, ["api", "web"]);

  await openPanelTool(page, "files", "Files");
  await selectTreeFile(page, "api", "server.ts");
  await waitForSandboxFileViewerText(page, "api/server.ts", marker, 15_000);

  await selectTreeFile(page, "api", "base.txt");
  await waitForSandboxFileViewerText(page, "api/base.txt", "On machine", 15_000);
  await page
    .locator(SANDBOX_FILES_VIEWER_SELECTOR)
    .getByRole("button", { name: "Open live file" })
    .waitFor();
}

export async function assertRepositoryChangesVisible(
  page: Page,
  repositoryRoots: readonly string[],
): Promise<void> {
  const layout = page.locator(CHANGES_LAYOUT_SELECTOR);
  const mode = await layout.getAttribute("data-workbench-changes-layout");
  if (mode === "rail") {
    for (const root of repositoryRoots) {
      await page.getByText(root, { exact: true }).first().waitFor();
    }
    return;
  }
  if (mode === "compact") {
    const picker = page.locator("[data-compact-file-picker]");
    await picker.waitFor({ state: "visible", timeout: 20_000 });
    assertChangedFileLabelsContainRepositoryRoots(
      await picker.locator("option").allTextContents(),
      repositoryRoots,
    );
    return;
  }
  throw new Error(`unsupported workbench changes layout: ${mode ?? "missing"}`);
}

export function assertChangedFileLabelsContainRepositoryRoots(
  labels: readonly string[],
  repositoryRoots: readonly string[],
): void {
  for (const root of repositoryRoots) {
    if (!labels.some((label) => label.includes(`${root}/`))) {
      throw new Error(`compact workbench changes omitted repository ${root}`);
    }
  }
}
