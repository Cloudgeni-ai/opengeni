/**
 * The model's text view of browser tool results.
 *
 * A browser tool result keeps its complete typed value in `structuredContent`
 * for Code Mode, the API and the UI. What the model reads is this text: an
 * outline with one line per page element, in the role/name vocabulary that
 * locators use. It repeats no envelope keys, quoting or bookkeeping ids the
 * model never sends back, which makes a page view about half the tokens of
 * the same value as JSON.
 */

export type BrowserTextNode = {
  ref: string;
  role: string;
  depth: number;
  name?: string | undefined;
  description?: string | undefined;
  value?: string | { redacted: true; reason: string } | undefined;
  states?: readonly string[] | undefined;
  actions?: readonly string[] | undefined;
  /** Full lengths of a name, description or value the view clipped. */
  nameChars?: number | undefined;
  descriptionChars?: number | undefined;
  valueChars?: number | undefined;
};

/** A page request that failed: a network error or an HTTP error status. */
export type BrowserTextFailedRequest = {
  method: string | null;
  url: string | null;
  message: string;
};

/**
 * A request's URL without its query and fragment, which can carry tokens and
 * are rarely what tells requests apart; a URL that does not parse is cut.
 */
export function failedRequestUrl(url: string | null): string | null {
  if (!url) return null;
  try {
    const parsed = new URL(url);
    if (parsed.protocol === "data:" || parsed.protocol === "blob:") return `${parsed.protocol}…`;
    parsed.search = "";
    parsed.hash = "";
    parsed.username = "";
    parsed.password = "";
    const text = parsed.toString();
    return text.length > 300 ? `${text.slice(0, 300)}…` : text;
  } catch {
    return url.length > 300 ? `${url.slice(0, 300)}…` : url;
  }
}

function failedRequestLine(request: BrowserTextFailedRequest): string {
  const what = [request.method, request.url].filter(Boolean).join(" ") || "a request";
  return `- failed request: ${what}: ${request.message.slice(0, 300)}`;
}

export type BrowserTextTarget = {
  id: string;
  kind: string;
  title: string;
  url: string;
  selected?: boolean | undefined;
  controllerGeneration?: string | undefined;
  targetGeneration?: string | undefined;
  documentGeneration?: string | null | undefined;
};

export type BrowserTextObservation = {
  target: BrowserTextTarget;
  viewport?:
    | {
        width: number;
        height: number;
        deviceScaleFactor?: number | undefined;
        maxTouchPoints?: number | undefined;
      }
    | null
    | undefined;
  focusedRef?: string | null | undefined;
  changedRegions?: readonly unknown[] | undefined;
  diagnostics?:
    | {
        consoleErrorCount: number;
        failedRequestCount: number;
        downloadCount: number;
        pageErrorCount: number;
      }
    | null
    | undefined;
  /** The counts are those since the model's last reading of the tab, not
   * since the tab opened. */
  diagnosticsSinceLastReading?: boolean | undefined;
  /** The most recent of the failed requests the counts report. */
  failedRequests?: readonly BrowserTextFailedRequest[] | undefined;
  dialog?: { type: string; message: string; defaultPrompt?: string | undefined } | null | undefined;
  screenshot?: unknown;
  notice?: string | undefined;
  agentView: {
    sourceKind: string;
    nodes: readonly BrowserTextNode[];
    omittedNodeCount?: number | undefined;
    omittedRegions?:
      | readonly { role: string; name?: string | undefined; count: number }[]
      | undefined;
    removedRefCount?: number | undefined;
    clippedFieldCount?: number | undefined;
    unreadNodeCount?: number | undefined;
  };
};

/** Text, structure and table-layout roles. Locate these by text or role and
 * name; listing their refs would cost every page view several tokens per line
 * for nodes that are almost never acted on. A complete view, a focused read,
 * and any node that reports actions still show every ref. */
const REFLESS_ROLES: ReadonlySet<string> = new Set([
  "article",
  "banner",
  "blockquote",
  "caption",
  "cell",
  "code",
  "columnheader",
  "complementary",
  "contentinfo",
  "definition",
  "deletion",
  "document",
  "emphasis",
  "figure",
  "form",
  "generic",
  "group",
  "heading",
  "insertion",
  "LabelText",
  "LineBreak",
  "list",
  "listitem",
  "log",
  "main",
  "mark",
  "navigation",
  "none",
  "note",
  "paragraph",
  "presentation",
  "region",
  "row",
  "rowgroup",
  "rowheader",
  "Section",
  "separator",
  "status",
  "strong",
  "subscript",
  "superscript",
  "table",
  "term",
  "text",
  "time",
]);

/** States every page repeats that tell the model nothing it can act on. */
function shownState(role: string, state: string): boolean {
  if (state === "focusable" || state === "settable" || state === "editable") return false;
  if (state.startsWith("editable=") || state.startsWith("url=")) return false;
  if (state.endsWith("=")) return false;
  if (role === "document" && state === "focused") return false;
  return true;
}

export function quoted(value: string): string {
  return JSON.stringify(value);
}

/** Longest form field value shown inline; browser_read mode=dom returns more. */
const SHOWN_VALUE_MAX_CHARS = 2_000;

function shownValue(value: string, valueChars: number | undefined): string {
  if (valueChars !== undefined) return `value=${quoted(value)} valueChars=${valueChars}`;
  if (value.length <= SHOWN_VALUE_MAX_CHARS) return `value=${quoted(value)}`;
  return `value=${quoted(`${value.slice(0, SHOWN_VALUE_MAX_CHARS)}…`)} valueChars=${value.length}`;
}

/** Whether a line shows only part of a node's name, description or value. */
function clippedText(node: BrowserTextNode): boolean {
  return (
    node.nameChars !== undefined ||
    node.descriptionChars !== undefined ||
    node.valueChars !== undefined ||
    (typeof node.value === "string" && node.value.length > SHOWN_VALUE_MAX_CHARS)
  );
}

/** Said once under a view whose lines clip a name, description or value, so
 * the model knows how to read the rest. */
const CLIPPED_TEXT_NOTE = "browser_read mode=dom with an element's ref reads it in full";

function clippedNote(clippedFieldCount: number, nodes: readonly BrowserTextNode[]): string | null {
  const clipped = nodes.filter(clippedText).length;
  const count = Math.max(clippedFieldCount, clipped);
  if (count === 0) return null;
  return `${plural(count, "long field")} clipped${clipped > 0 ? `; ${CLIPPED_TEXT_NOTE}` : ""}`;
}

export function browserNodeLine(node: BrowserTextNode, allRefs: boolean, baseDepth = 0): string {
  const parts = [`${"  ".repeat(Math.max(0, node.depth - baseDepth))}- ${node.role}`];
  if (node.name) {
    parts.push(quoted(node.name));
    if (node.nameChars !== undefined) parts.push(`nameChars=${node.nameChars}`);
  }
  // A clipped line keeps its ref, which is how the rest is read.
  if (
    allRefs ||
    (node.actions?.length ?? 0) > 0 ||
    !REFLESS_ROLES.has(node.role) ||
    clippedText(node)
  ) {
    parts.push(`[${node.ref}]`);
  }
  if (node.value !== undefined && node.value !== "") {
    parts.push(
      typeof node.value === "string" ? shownValue(node.value, node.valueChars) : "value=<redacted>",
    );
  }
  if (node.description) {
    parts.push(`description=${quoted(node.description)}`);
    if (node.descriptionChars !== undefined) {
      parts.push(`descriptionChars=${node.descriptionChars}`);
    }
  }
  for (const state of node.states ?? []) if (shownState(node.role, state)) parts.push(state);
  return parts.join(" ");
}

export function browserTargetLine(target: BrowserTextTarget): string {
  const kind = target.kind === "page" ? "" : ` (${target.kind})`;
  const selected = target.selected ? " selected" : "";
  return `Tab ${target.id}${kind}${selected}: ${quoted(target.title)} ${target.url}`;
}

/** Indent relative to the shallowest listed node, so a view of a deeply
 * nested part of the page does not spend tokens on leading spaces. */
function shallowestDepth(nodes: readonly BrowserTextNode[]): number {
  let base = Number.POSITIVE_INFINITY;
  for (const node of nodes) base = Math.min(base, node.depth);
  return Number.isFinite(base) ? base : 0;
}

function plural(count: number, noun: string): string {
  if (count === 1) return `${count} ${noun}`;
  return `${count} ${noun}${/(?:s|x|ch|sh)$/.test(noun) ? "es" : "s"}`;
}

/** ": 950 in main, 40 in navigation "Menu"" for the largest omitted regions. */
function omittedRegionText(
  regions: readonly { role: string; name?: string | undefined; count: number }[] | undefined,
): string {
  if (!regions || regions.length === 0) return "";
  return `: ${regions
    .map(
      (region) =>
        `${region.count} in ${region.role}${region.name ? ` ${quoted(region.name)}` : ""}`,
    )
    .join(", ")}`;
}

export function browserObservationText(
  observation: BrowserTextObservation,
  options: { allRefs?: boolean } = {},
): string {
  const allRefs = options.allRefs === true;
  const lines = [browserTargetLine({ ...observation.target, selected: false })];
  if (observation.notice) lines.push(observation.notice);
  const viewport = observation.viewport;
  if (viewport) {
    const extras = [
      viewport.deviceScaleFactor && viewport.deviceScaleFactor !== 1
        ? `scale ${viewport.deviceScaleFactor}`
        : null,
      viewport.maxTouchPoints ? `${viewport.maxTouchPoints} touch points` : null,
    ].filter((entry): entry is string => entry !== null);
    lines.push(
      `Viewport ${viewport.width}x${viewport.height}${extras.length ? ` (${extras.join(", ")})` : ""}`,
    );
  }
  const dialog = observation.dialog;
  if (dialog) {
    const prompt =
      dialog.type === "prompt" && dialog.defaultPrompt
        ? ` default ${quoted(dialog.defaultPrompt)}`
        : "";
    lines.push(`Open ${dialog.type} dialog: ${quoted(dialog.message)}${prompt}`);
  }
  const diagnostics = observation.diagnostics;
  if (diagnostics) {
    const reported = [
      diagnostics.consoleErrorCount ? plural(diagnostics.consoleErrorCount, "console error") : null,
      diagnostics.pageErrorCount ? plural(diagnostics.pageErrorCount, "page error") : null,
      diagnostics.failedRequestCount
        ? plural(diagnostics.failedRequestCount, "failed request")
        : null,
      diagnostics.downloadCount ? plural(diagnostics.downloadCount, "download") : null,
    ].filter((entry): entry is string => entry !== null);
    if (reported.length) {
      lines.push(
        observation.diagnosticsSinceLastReading
          ? `Since your last reading, the page reported ${reported.join(", ")}`
          : `Page reported ${reported.join(", ")}`,
      );
      const failed = observation.failedRequests ?? [];
      for (const request of failed) lines.push(failedRequestLine(request));
      const unlisted = diagnostics.failedRequestCount - failed.length;
      if (failed.length > 0 && unlisted > 0) {
        lines.push(`- and ${plural(unlisted, "more failed request")} (browser_debug lists them)`);
      }
    }
  }
  if (observation.changedRegions && observation.changedRegions.length > 0) {
    lines.push(`Changed regions: ${JSON.stringify(observation.changedRegions)}`);
  }
  if (observation.screenshot) lines.push(`Screenshot: ${JSON.stringify(observation.screenshot)}`);
  const view = observation.agentView;
  const nodes = view.nodes;
  if (
    observation.focusedRef &&
    !nodes.some(
      (node) => node.ref === observation.focusedRef && (node.states ?? []).includes("focused"),
    )
  ) {
    lines.push(`Focused element: ${observation.focusedRef}`);
  }
  if (view.sourceKind === "none") {
    lines.push("No accessibility view is available for this tab.");
  } else if (view.sourceKind === "diff") {
    lines.push(
      nodes.length === 0 && !view.removedRefCount
        ? "No element changed since your last reading of this page; its refs are still valid."
        : "Changed elements since your last reading of this page; elements not listed are unchanged and keep their refs:",
    );
    for (const node of nodes) lines.push(browserNodeLine(node, allRefs, node.depth));
  } else {
    const base = shallowestDepth(nodes);
    for (const node of nodes) lines.push(browserNodeLine(node, allRefs, base));
  }
  const notes = [
    view.omittedNodeCount && view.sourceKind !== "diff"
      ? `${plural(view.omittedNodeCount, "element")} not shown${omittedRegionText(view.omittedRegions)}`
      : null,
    view.removedRefCount
      ? `${plural(view.removedRefCount, "element")} from your last reading ${view.removedRefCount === 1 ? "is" : "are"} gone or no longer listed`
      : null,
    clippedNote(view.clippedFieldCount ?? 0, nodes),
  ].filter((entry): entry is string => entry !== null);
  if (notes.length) lines.push(`(${notes.join("; ")})`);
  if (view.unreadNodeCount && view.sourceKind !== "diff") {
    lines.push(
      `Partial outline: the page is too large to read whole, and at least ${plural(view.unreadNodeCount, "element")} ${view.unreadNodeCount === 1 ? "was" : "were"} not read. It lists the page's structure and the part on screen; scroll to bring other parts into it.`,
    );
  }
  return lines.join("\n");
}

/**
 * The part of a page reading that differs from the reading of the same page
 * the model last saw, for the outline an action returns. A ref names the same
 * element for as long as its document lives, so the model keeps acting on the
 * refs it holds and reads only what the action changed: filling one field
 * returns that field, not the whole form again, and an action that changed
 * nothing says so. The whole outline is kept whenever a diff would not help
 * or could mislead: another tab, page or document, a page without an outline,
 * or a reading in which most of what the model saw changed.
 */
export function browserObservationDiff<Observation extends BrowserTextObservation>(
  base: BrowserTextObservation,
  next: Observation,
): Observation | null {
  if (
    base.agentView.sourceKind !== "snapshot" ||
    next.agentView.sourceKind !== "snapshot" ||
    base.target.id !== next.target.id ||
    base.target.url !== next.target.url ||
    base.target.controllerGeneration !== next.target.controllerGeneration ||
    base.target.targetGeneration !== next.target.targetGeneration ||
    (base.target.documentGeneration ?? null) !== (next.target.documentGeneration ?? null)
  )
    return null;
  // Indentation is relative to the view it was listed in, not the element.
  const content = ({ depth: _depth, ...node }: BrowserTextNode) => JSON.stringify(node);
  const earlier = new Map(base.agentView.nodes.map((node) => [node.ref, content(node)]));
  const changed = next.agentView.nodes.filter((node) => earlier.get(node.ref) !== content(node));
  const listed = new Set(next.agentView.nodes.map((node) => node.ref));
  const gone = base.agentView.nodes.filter((node) => !listed.has(node.ref)).length;
  const size = Math.max(base.agentView.nodes.length, next.agentView.nodes.length);
  if ((changed.length + gone) * 2 > size) return null;
  const { omittedRegions: _regions, ...view } = next.agentView;
  return {
    ...next,
    agentView: {
      ...view,
      sourceKind: "diff",
      nodes: changed.map((node) => ({ ...node, depth: 0 })),
      ...(gone > 0 ? { removedRefCount: gone } : {}),
    },
  };
}

export type BrowserTextResolvedTarget = {
  actionIndex: number;
  ref: string | null;
  role: string;
  name: string | null;
  container: { role: string; name: string | null } | null;
};

function resolvedTargetText(target: BrowserTextResolvedTarget): string {
  const parts = [`#${target.actionIndex} ${target.role}`];
  if (target.name) parts.push(quoted(target.name));
  if (target.ref) parts.push(`[${target.ref}]`);
  if (target.container) {
    parts.push(
      `in ${target.container.role}${target.container.name ? ` ${quoted(target.container.name)}` : ""}`,
    );
  }
  return parts.join(" ");
}

export function browserActionText(receipt: {
  targetId: string;
  state: string;
  error?:
    | ({ code: string; message: string; retryable: boolean } & Record<string, unknown>)
    | null
    | undefined;
  targets?: readonly BrowserTextResolvedTarget[] | undefined;
  notes?: readonly { message: string }[] | undefined;
  observation?: BrowserTextObservation | null | undefined;
  allRefs?: boolean | undefined;
}): string {
  const lines = [`Action ${receipt.state} on tab ${receipt.targetId}.`];
  if (receipt.error) {
    const { code, message, retryable, ...details } = receipt.error;
    lines.push(
      `Error ${code}${retryable ? " (retryable)" : ""}: ${message}${
        Object.keys(details).length ? ` ${JSON.stringify(details)}` : ""
      }`,
    );
  }
  if (receipt.targets && receipt.targets.length > 0) {
    lines.push(`Acted on: ${receipt.targets.map(resolvedTargetText).join("; ")}`);
  }
  for (const note of receipt.notes ?? []) lines.push(`Note: ${note.message}.`);
  if (receipt.observation) {
    lines.push(browserObservationText(receipt.observation, { allRefs: receipt.allRefs === true }));
  }
  return lines.join("\n");
}

const PLACEMENT_LABELS: Record<string, string> = {
  sandbox_group: "the managed sandbox",
  connected_machine: "a Connected Machine",
  external_provider: "a remote browser provider",
  attached_device: "the user's own Chrome",
};

export function browserSessionLine(session: {
  id: string;
  lifecycle: string;
  placement: { kind: string };
  engine?: string | null | undefined;
  headless?: boolean | null | undefined;
  display?: string | null | undefined;
  identityId?: string | null | undefined;
  failureCode?: string | null | undefined;
}): string {
  const engine = session.engine ?? "browser";
  // A headed browser its controller launched offscreen has no window on the
  // machine's screen; saying only "headed" would promise one.
  const mode =
    session.placement.kind === "attached_device"
      ? ""
      : session.headless
        ? " headless"
        : session.display === "offscreen"
          ? " headed, offscreen with no window,"
          : " headed";
  const placement = PLACEMENT_LABELS[session.placement.kind] ?? session.placement.kind;
  const extras = [
    session.identityId ? `identity ${session.identityId}` : null,
    session.failureCode ? `failure ${session.failureCode}` : null,
  ].filter((entry): entry is string => entry !== null);
  return `BrowserSession ${session.id} (${session.lifecycle}): ${engine}${mode} on ${placement}${
    extras.length ? `, ${extras.join(", ")}` : ""
  }`;
}

type AttachedProfileText = {
  id: string;
  name: string;
  profileLabel?: string | undefined;
  machine?: string | undefined;
  onThisMachine?: boolean | undefined;
};

/** A profile with the computer it is on, so the agent can tell when it landed
 * on another machine than the one this session runs on. */
function attachedProfileText(profile: AttachedProfileText): string {
  const machine = profile.machine
    ? ` on ${quoted(profile.machine)}${profile.onThisMachine ? " (this session's machine)" : ""}`
    : "";
  return `${quoted(profile.name)}${profile.profileLabel ? ` (${profile.profileLabel})` : ""}${machine} deviceId ${profile.id}`;
}

export function browserOpenText(output: {
  session: Parameters<typeof browserSessionLine>[0];
  targets: readonly BrowserTextTarget[];
  otherTabCount?: number | undefined;
  observation?: BrowserTextObservation | undefined;
  attachedProfile?: AttachedProfileText | undefined;
  otherAttachedProfiles?: readonly AttachedProfileText[] | undefined;
  notice?: string | undefined;
}): string {
  const lines = [browserSessionLine(output.session)];
  if (output.notice) lines.push(output.notice);
  if (output.attachedProfile) {
    lines.push(`Attached Chrome profile: ${attachedProfileText(output.attachedProfile)}`);
  }
  if (output.otherAttachedProfiles && output.otherAttachedProfiles.length > 0) {
    lines.push(
      `Other attached profiles: ${output.otherAttachedProfiles.map(attachedProfileText).join("; ")}`,
    );
  }
  const observedId = output.observation?.target.id;
  for (const target of output.targets) {
    if (target.id !== observedId) lines.push(browserTargetLine(target));
  }
  if (output.otherTabCount) {
    lines.push(`${plural(output.otherTabCount, "other tab")} (browser_tabs list shows them)`);
  }
  if (output.observation) lines.push(browserObservationText(output.observation));
  else if (output.targets.length === 0) lines.push("No tabs are open.");
  return lines.join("\n");
}

export function browserTabsText(output: {
  browserSessionId: string;
  targets: readonly BrowserTextTarget[];
  mutationObservation?: BrowserTextObservation | undefined;
}): string {
  const lines = [
    `BrowserSession ${output.browserSessionId} has ${plural(output.targets.length, "tab")}:`,
  ];
  // The observation starts with its tab's own line, so list that tab once.
  const observedId = output.mutationObservation?.target.id;
  for (const target of output.targets) {
    if (target.id !== observedId) lines.push(browserTargetLine(target));
  }
  if (output.mutationObservation) lines.push(browserObservationText(output.mutationObservation));
  return lines.join("\n");
}

export function browserReadText(output: {
  targetId: string;
  mode: string;
  scopeFound: boolean;
  nodes: readonly BrowserTextNode[];
  totalMatches: number;
  omittedMatches: number;
  clippedFieldCount: number;
}): string {
  const lines = [
    `Tab ${output.targetId}: ${plural(output.totalMatches, "match")} (${output.mode})${
      output.scopeFound ? "" : "; the scope element was not found"
    }`,
  ];
  const base = shallowestDepth(output.nodes);
  for (const node of output.nodes) lines.push(browserNodeLine(node, true, base));
  const notes = [
    output.omittedMatches ? `${plural(output.omittedMatches, "match")} not shown` : null,
    clippedNote(output.clippedFieldCount, output.nodes),
  ].filter((entry): entry is string => entry !== null);
  if (notes.length) lines.push(`(${notes.join("; ")})`);
  return lines.join("\n");
}
