import AxeBuilder from "@axe-core/playwright";
import type { Page } from "playwright";

export async function assertAccessibility(page: Page): Promise<void> {
  // Bun currently resolves Axe's Playwright peer to a second declaration copy.
  // The runtime Page is the same protocol object; erase only that duplicate-type
  // identity at this boundary instead of weakening the script's Page type.
  const report = await new AxeBuilder({ page: page as never })
    .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"])
    .analyze();
  const manuallyAuditedContrastTargets = new Set(
    await markIncompleteContrastTargetsForManualAudit(
      page,
      report.incomplete
        .filter((rule) => rule.id === "color-contrast")
        .flatMap((rule) => rule.nodes.map((node) => node.target)),
    ),
  );
  const manuallyAuditedSessionListTargets = new Set(
    await markIncompleteSessionListsForManualAudit(
      page,
      report.incomplete
        .filter((rule) => rule.id === "aria-required-children")
        .flatMap((rule) => rule.nodes.map((node) => node.target)),
    ),
  );
  const manual = await manualAccessibilityAudit(page);
  if (report.violations.length > 0) {
    throw new Error(
      `axe violations: ${report.violations.map((item) => `${item.id}:${item.nodes.length}`).join(",")}`,
    );
  }
  const unexpectedIncomplete = report.incomplete.flatMap((rule) =>
    rule.nodes
      .filter((node) => {
        const target = JSON.stringify(node.target);
        if (rule.id === "aria-valid-attr-value") return false;
        if (rule.id === "aria-required-children") {
          return !manuallyAuditedSessionListTargets.has(target);
        }
        if (rule.id === "color-contrast") {
          return (
            !manuallyAuditedContrastTargets.has(target) &&
            !target.includes("diffs-container") &&
            !target.includes("data-line-number-content") &&
            !target.includes("data-contrast-audited") &&
            !node.html.includes("data-contrast-audited")
          );
        }
        return true;
      })
      .map((node) => ({ id: rule.id, target: node.target })),
  );
  if (unexpectedIncomplete.length > 0) {
    throw new Error(
      `axe incomplete checks require resolution: ${JSON.stringify(unexpectedIncomplete)}`,
    );
  }
  if (manual.missingAriaControls.length > 0) {
    throw new Error(
      `aria-controls references missing elements: ${JSON.stringify(manual.missingAriaControls)}`,
    );
  }
  if (
    manual.minimumContrast === null &&
    report.incomplete.some((rule) => rule.id === "color-contrast")
  ) {
    throw new Error("manual contrast audit produced no measurements for axe-incomplete content");
  }
  if (manual.minimumContrast !== null && manual.minimumContrast < 4.5) {
    throw new Error(`manual text contrast ${manual.minimumContrast} is below WCAG AA 4.5:1`);
  }
}

export function axeManualContrastSelector(target: unknown): string | null {
  if (!Array.isArray(target) || target.length !== 1 || typeof target[0] !== "string") return null;
  const selector = target[0].trim();
  return selector.length > 0 ? selector : null;
}

async function markIncompleteContrastTargetsForManualAudit(
  page: Page,
  targets: readonly unknown[],
): Promise<string[]> {
  const candidates = targets.flatMap((target) => {
    const selector = axeManualContrastSelector(target);
    return selector ? [{ selector, serializedTarget: JSON.stringify(target) }] : [];
  });
  return page.evaluate((browserCandidates) => {
    const audited: string[] = [];
    for (const { selector, serializedTarget } of browserCandidates) {
      try {
        const visibleMatches = Array.from(document.querySelectorAll<HTMLElement>(selector)).filter(
          (element) => {
            const style = getComputedStyle(element);
            const rect = element.getBoundingClientRect();
            return (
              style.display !== "none" &&
              style.visibility !== "hidden" &&
              rect.width > 0 &&
              rect.height > 0
            );
          },
        );
        if (visibleMatches.length === 0) continue;
        for (const element of visibleMatches) {
          element.setAttribute("data-contrast-audited", "");
        }
        audited.push(serializedTarget);
      } catch {
        // Invalid or non-DOM Axe target paths remain unresolved and fail below.
      }
    }
    return audited;
  }, candidates);
}

async function markIncompleteSessionListsForManualAudit(
  page: Page,
  targets: readonly unknown[],
): Promise<string[]> {
  return page.evaluate((candidates) => {
    const audited: string[] = [];
    for (const target of candidates) {
      if (!Array.isArray(target) || target.length !== 1 || typeof target[0] !== "string") {
        continue;
      }
      try {
        const matches = Array.from(document.querySelectorAll<HTMLElement>(target[0]));
        if (matches.length !== 1) continue;
        const element = matches[0]!;
        const isVisible = (candidate: HTMLElement): boolean => {
          const style = getComputedStyle(candidate);
          const rect = candidate.getBoundingClientRect();
          return (
            style.display !== "none" &&
            style.visibility !== "hidden" &&
            rect.width > 0 &&
            rect.height > 0
          );
        };
        const label = element.getAttribute("aria-label") ?? "";
        const children = Array.from(element.children);
        const owner = element.parentElement;
        const expectedOwnerLabel = label.endsWith(" sessions")
          ? label.slice(0, -" sessions".length)
          : "";
        const populatedListIsValid =
          children.length > 0 &&
          isVisible(element) &&
          children.every((child) => child.getAttribute("role") === "listitem");
        const emptyListHasVisibleOwner =
          children.length === 0 &&
          owner instanceof HTMLElement &&
          owner.getAttribute("role") === "group" &&
          owner.getAttribute("aria-label") === expectedOwnerLabel &&
          isVisible(owner);
        if (
          element.getAttribute("role") !== "list" ||
          !label.endsWith(" sessions") ||
          (!populatedListIsValid && !emptyListHasVisibleOwner)
        ) {
          continue;
        }
        element.setAttribute("data-session-list-owner-audited", "");
        audited.push(JSON.stringify(target));
      } catch {
        // Invalid, ambiguous, orphaned, or malformed targets remain unresolved.
      }
    }
    return audited;
  }, targets);
}

export async function assertTouchTargets(page: Page, mobile: boolean): Promise<void> {
  if (!mobile) return;
  const undersized = await page.evaluate(findUndersizedTouchTargets);
  if (undersized.length > 0)
    throw new Error(`undersized touch targets: ${JSON.stringify(undersized)}`);
}

/** Runs in the page, so it must stay self-contained. A compact control may
 * extend its tap area beyond its painted box, for example with a pseudo-element
 * over its row's padding. Judge what a tap actually reaches: every probe at the
 * edges and corners of the 44 px square around the control's centre must hit
 * the control itself, so clipping or an overlapping neighbour still fails.
 * Inert content takes no taps or focus, so it holds no touch targets: on a
 * narrow screen the open workspace covers the chat and makes it inert, and only
 * the workspace's own controls can be tapped. Those are still checked. */
export function findUndersizedTouchTargets(): Array<{
  label: string | undefined;
  width: number;
  height: number;
}> {
  const minimum = 44;
  const reachesMinimum = (element: HTMLElement, rect: DOMRect) => {
    const half = minimum / 2 - 1;
    const x = rect.left + rect.width / 2;
    const y = rect.top + rect.height / 2;
    const probes: Array<[number, number]> = [
      [x, y - half],
      [x, y + half],
      [x - half, y],
      [x + half, y],
      [x - half, y - half],
      [x + half, y - half],
      [x - half, y + half],
      [x + half, y + half],
    ];
    return probes.every(([probeX, probeY]) => {
      const hit = document.elementFromPoint(probeX, probeY);
      return hit !== null && (hit === element || element.contains(hit));
    });
  };
  return Array.from(
    document.querySelectorAll<HTMLElement>(
      'button:not([disabled]),select:not([disabled]),input:not([disabled]):not([type="hidden"]),textarea:not([disabled]),a[href],[role=button],[role=tab]',
    ),
  )
    .filter((element) => {
      if (element.closest("[inert]")) return false;
      const style = getComputedStyle(element);
      const rect = element.getBoundingClientRect();
      return (
        style.display !== "none" &&
        style.visibility !== "hidden" &&
        rect.width > 0 &&
        rect.height > 0
      );
    })
    .flatMap((element) => {
      const rect = element.getBoundingClientRect();
      if (rect.width >= minimum && rect.height >= minimum) return [];
      if (reachesMinimum(element, rect)) return [];
      return [
        {
          label: element.getAttribute("aria-label") ?? element.textContent?.trim().slice(0, 60),
          width: Math.round(rect.width),
          height: Math.round(rect.height),
        },
      ];
    });
}

async function manualAccessibilityAudit(page: Page): Promise<{
  missingAriaControls: string[];
  minimumContrast: number | null;
}> {
  return page.evaluate(() => {
    const missingAriaControls = Array.from(
      document.querySelectorAll<HTMLElement>("[aria-controls]"),
    )
      .map((element) => element.getAttribute("aria-controls"))
      .filter((id): id is string => Boolean(id && !document.getElementById(id)));

    type Rgba = [red: number, green: number, blue: number, alpha: number];
    const toRgba = (color: string): Rgba => {
      const probe = document.createElement("span");
      probe.style.color = `rgb(from ${color} r g b / alpha)`;
      document.body.append(probe);
      const resolved = getComputedStyle(probe).color;
      probe.remove();
      const values = resolved.match(/[\d.]+/g)?.map(Number) ?? [];
      const channels = resolved.startsWith("rgb")
        ? values.slice(0, 3).map((value) => value / 255)
        : values.slice(0, 3);
      return [channels[0] ?? 0, channels[1] ?? 0, channels[2] ?? 0, values[3] ?? 1];
    };
    const luminance = (color: readonly number[]) => {
      const channels = color
        .slice(0, 3)
        .map((value) => (value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4));
      return 0.2126 * channels[0]! + 0.7152 * channels[1]! + 0.0722 * channels[2]!;
    };
    const blend = (foreground: Rgba, background: Rgba): Rgba => {
      const alpha = foreground[3] + background[3] * (1 - foreground[3]);
      if (alpha === 0) return [0, 0, 0, 0];
      return [
        (foreground[0] * foreground[3] + background[0] * background[3] * (1 - foreground[3])) /
          alpha,
        (foreground[1] * foreground[3] + background[1] * background[3] * (1 - foreground[3])) /
          alpha,
        (foreground[2] * foreground[3] + background[2] * background[3] * (1 - foreground[3])) /
          alpha,
        alpha,
      ];
    };
    const backgroundBehind = (element: Element): Rgba => {
      const layers: Rgba[] = [];
      let current: Element | null = element;
      while (current) {
        layers.push(toRgba(getComputedStyle(current).backgroundColor));
        const root = current.getRootNode();
        current =
          current.parentElement ?? (root instanceof ShadowRoot ? (root.host as Element) : null);
      }
      const darkCanvas = getComputedStyle(document.documentElement).colorScheme.includes("dark");
      let composite: Rgba = darkCanvas ? [0, 0, 0, 1] : [1, 1, 1, 1];
      for (let index = layers.length - 1; index >= 0; index -= 1) {
        composite = blend(layers[index]!, composite);
      }
      return composite;
    };
    const contrast = (element: Element) => {
      const background = backgroundBehind(element);
      const foreground = blend(toRgba(getComputedStyle(element).color), background);
      const first = luminance(foreground);
      const second = luminance(background);
      return (Math.max(first, second) + 0.05) / (Math.min(first, second) + 0.05);
    };

    const ratios: number[] = [];
    for (const host of document.querySelectorAll("diffs-container")) {
      for (const textLeaf of host.shadowRoot?.querySelectorAll("*") ?? []) {
        const hasDirectText = Array.from(textLeaf.childNodes).some(
          (node) => node.nodeType === Node.TEXT_NODE && Boolean(node.textContent?.trim()),
        );
        const style = getComputedStyle(textLeaf);
        const rect = textLeaf.getBoundingClientRect();
        if (
          hasDirectText &&
          style.display !== "none" &&
          style.visibility !== "hidden" &&
          rect.width > 0 &&
          rect.height > 0
        ) {
          ratios.push(contrast(textLeaf));
        }
      }
    }
    for (const audited of document.querySelectorAll("[data-contrast-audited]")) {
      ratios.push(contrast(audited));
    }
    return {
      missingAriaControls,
      minimumContrast: ratios.length > 0 ? Math.min(...ratios) : null,
    };
  });
}
