import {
  type BrowserLocator,
  INTERACTION_MAX_RESOLVED_TARGET_TEXT,
  type InteractionSemanticNodeValue,
} from "@opengeni/contracts";
import type { CdpAccessibilityEntry, CdpAccessibilitySnapshot } from "../cdp-accessibility";
import { nameContainsWords } from "../locator-name";
import { cssString } from "./values";

export function sameAccessibleName(name: string | null, requested: string): boolean {
  const normalize = (value: string) => value.replace(/\s+/gu, " ").trim().toLocaleLowerCase();
  return name !== null && normalize(name) === normalize(requested);
}

/**
 * The element a ref named, when the page redrew it in the same document (a
 * list or inbox that re-renders its rows): the one element whose role, name
 * and frame are the ref's, when exactly one had them in the snapshot the ref
 * came from and exactly one has them now. Anything less certain leaves the
 * ref stale.
 */
export function redrawnReference(
  previous: CdpAccessibilitySnapshot,
  current: CdpAccessibilitySnapshot,
  ref: string,
): CdpAccessibilityEntry | undefined {
  const named = previous.entriesByRef.get(ref);
  if (
    !named ||
    named.backendDOMNodeId === null ||
    !named.name?.trim() ||
    named.nameWithheld === true ||
    named.role === "generic" ||
    named.role === "text" ||
    previous.incomplete ||
    current.incomplete
  )
    return undefined;
  const same = (entry: CdpAccessibilityEntry) =>
    entry.backendDOMNodeId !== null &&
    entry.role === named.role &&
    entry.frameId === named.frameId &&
    entry.name === named.name;
  if (previous.entries.filter(same).length !== 1) return undefined;
  const now = current.entries.filter(same);
  return now.length === 1 ? now[0] : undefined;
}

const AMBIGUOUS_LOCATOR_LISTED_MATCHES = 5;

/** Bounds the per-poll work of a wait whose locator matches many elements. */
export const WAIT_LOCATOR_CANDIDATE_LIMIT = 50;

/** Queries of a CSS locator when each finds its document root gone. */
export const DOM_QUERY_ATTEMPTS = 3;

export function domLocatorSelector(
  locator: Extract<BrowserLocator, { kind: "css" | "test_id" | "placeholder" }>,
): string {
  return locator.kind === "css"
    ? locator.selector
    : locator.kind === "test_id"
      ? `[data-testid="${cssString(locator.value)}"]`
      : `[placeholder="${cssString(locator.text)}"]`;
}

export function accessibilityLocatorMatches(
  entries: readonly CdpAccessibilityEntry[],
  locator: Extract<BrowserLocator, { kind: "role" | "label" | "text" }>,
): CdpAccessibilityEntry[] {
  if (locator.kind === "role") {
    return entries.filter(
      (entry) =>
        entry.backendDOMNodeId !== null &&
        entry.role.toLowerCase() === locator.role.toLowerCase() &&
        (locator.name === undefined ||
          (locator.exact
            ? sameAccessibleName(entry.name, locator.name)
            : nameContainsWords(entry.name, locator.name))),
    );
  }
  if (locator.kind === "label") {
    return entries.filter(
      (entry) =>
        entry.backendDOMNodeId !== null &&
        sameAccessibleName(entry.name, locator.text) &&
        isFormControlRole(entry.role),
    );
  }
  return entries.filter(
    (entry) =>
      entry.backendDOMNodeId !== null &&
      entry.role === "text" &&
      (locator.exact
        ? sameAccessibleName(entry.name, locator.text)
        : nameContainsWords(entry.name, locator.text)),
  );
}

/** Name the candidates so the caller can act on one ref instead of guessing. */
export function ambiguousLocatorMessage(matches: readonly CdpAccessibilityEntry[]): string {
  const byBackend = new Map<number, CdpAccessibilityEntry>();
  for (const entry of matches) {
    if (entry.backendDOMNodeId !== null && !byBackend.has(entry.backendDOMNodeId))
      byBackend.set(entry.backendDOMNodeId, entry);
  }
  const distinct = [...byBackend.values()];
  const listed = distinct
    .slice(0, AMBIGUOUS_LOCATOR_LISTED_MATCHES)
    .map((entry) => {
      const name = boundedTargetText(entry.name);
      return `${entry.role}${name ? ` ${JSON.stringify(name)}` : ""} [${entry.ref}]`;
    })
    .join(", ");
  const more =
    distinct.length > AMBIGUOUS_LOCATOR_LISTED_MATCHES
      ? ` and ${distinct.length - AMBIGUOUS_LOCATOR_LISTED_MATCHES} more`
      : "";
  return `browser locator matched ${distinct.length} elements: ${listed}${more}; act on one ref or make the locator exact`;
}

export function boundedTargetText(value: string | null): string | null {
  const text = value?.replace(/\s+/gu, " ").trim() ?? "";
  if (!text) return null;
  const codePoints = Array.from(text);
  return codePoints.length <= INTERACTION_MAX_RESOLVED_TARGET_TEXT
    ? text
    : `${codePoints.slice(0, INTERACTION_MAX_RESOLVED_TARGET_TEXT - 1).join("")}\u2026`;
}

export function boundedTargetRole(value: string): string {
  const role = value.trim().slice(0, 64);
  return role || "generic";
}

/** The outline's copy of a snapshot with scrolling panels marked: a
 * "scrollable=<directions>" state and the scroll action, which also lists the
 * panel's ref. The snapshot that resolves locators is left as it was. */
export function withScrollPanels(
  snapshot: CdpAccessibilitySnapshot,
  frameId: string,
  panels: ReadonlyMap<number, string>,
): CdpAccessibilitySnapshot {
  const marked = new Map<string, string>();
  for (const entry of snapshot.entries) {
    if (entry.frameId !== frameId || entry.backendDOMNodeId === null) continue;
    const directions = panels.get(entry.backendDOMNodeId);
    if (directions) marked.set(entry.ref, directions);
  }
  if (marked.size === 0) return snapshot;
  const mark = (nodes: InteractionSemanticNodeValue[]): InteractionSemanticNodeValue[] => {
    const next = nodes.map((node) => {
      const directions = marked.get(node.ref);
      const children = node.children ? mark(node.children) : undefined;
      if (!directions && children === node.children) return node;
      return {
        ...node,
        ...(directions
          ? {
              states: [...node.states, `scrollable=${directions}`],
              actions: node.actions.includes("scroll") ? node.actions : [...node.actions, "scroll"],
            }
          : {}),
        ...(children ? { children } : {}),
      };
    });
    return next.every((node, index) => node === nodes[index]) ? nodes : next;
  };
  return { ...snapshot, roots: mark(snapshot.roots) };
}

function isFormControlRole(role: string): boolean {
  return [
    "button",
    "checkbox",
    "combobox",
    "listbox",
    "radio",
    "searchbox",
    "slider",
    "spinbutton",
    "switch",
    "textbox",
  ].includes(role);
}
