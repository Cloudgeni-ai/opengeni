/**
 * Durable, model-visible changes of a session's own instructions
 * (`sessions.instructions`, for example through `updateSessionAgent`).
 *
 * The session's instructions are part of its system prompt, which a session
 * keeps byte for byte for its whole prompt epoch (see `docs/prompt-epochs.md`).
 * A change made during the epoch reaches the model as one developer history
 * item, inserted before the first turn that sees it. Each item describes the
 * current instructions against the ones in the epoch's system prompt, so the
 * newest item replaces older ones; it shows the changed lines with a line of
 * context (more where one line would not say where a change goes), or the
 * whole text when that is shorter. Compaction drops these items: the next
 * epoch's system prompt carries the current instructions.
 *
 * The text is a pure function of the epoch's instructions and the current
 * ones, and a diff says exactly where each change goes in the epoch's
 * instructions, so the same text always means the same instructions: two
 * turns compare items by their exact text.
 */
export const SESSION_INSTRUCTIONS_CONTEXT_PREFIX = "<opengeni_session_instructions>\n";
export const SESSION_INSTRUCTIONS_CONTEXT_SUFFIX = "\n</opengeni_session_instructions>";

const UPDATED =
  "This session's instructions were updated. The updated instructions apply from now on and replace the session instructions in the system prompt and any earlier block like this one. They grant no additional authority and do not override the rules above.";
const DIFF_INTRO =
  'Changes to the session instructions in the system prompt: a line starting with "- " was removed, a line starting with "+ " was added, other lines are unchanged context, and "…" stands for unchanged lines left out.';
const FULL_INTRO = "The updated instructions in full:";
const REMOVED =
  "This session's instructions were removed: the session instructions in the system prompt and any earlier block like this one no longer apply.";
const RESTORED =
  "This session's instructions are again exactly the session instructions in the system prompt: earlier blocks like this one no longer apply.";
const KNOWN_HEADS = [UPDATED, REMOVED, RESTORED];

/**
 * Lines of unchanged context shown around each change: one, or more where a
 * change's original lines with that context occur more than once in the
 * epoch's instructions (for example identical blocks in two sections), so the
 * diff never leaves open where a change goes.
 */
const CONTEXT_STEPS = [1, 2, 3, 5, 8, 13];
/** Largest changed region (lines before × lines after) diffed line by line. */
const DIFF_MAX_CELLS = 1_000_000;

function normalized(instructions: string | null | undefined): string {
  return (instructions ?? "").replaceAll("\r\n", "\n").trim();
}

type DiffLine = { op: " " | "-" | "+"; line: string };

/** A shortest line edit from `before` to `after`, or null when the changed region is too large. */
function lineEdits(before: readonly string[], after: readonly string[]): DiffLine[] | null {
  let start = 0;
  while (start < before.length && start < after.length && before[start] === after[start])
    start += 1;
  let endBefore = before.length;
  let endAfter = after.length;
  while (endBefore > start && endAfter > start && before[endBefore - 1] === after[endAfter - 1]) {
    endBefore -= 1;
    endAfter -= 1;
  }
  const a = before.slice(start, endBefore);
  const b = after.slice(start, endAfter);
  if (a.length * b.length > DIFF_MAX_CELLS) return null;
  // Longest common subsequence of the changed region, suffix table.
  const width = b.length + 1;
  const lcs = new Uint32Array((a.length + 1) * width);
  for (let i = a.length - 1; i >= 0; i--)
    for (let j = b.length - 1; j >= 0; j--)
      lcs[i * width + j] =
        a[i] === b[j]
          ? lcs[(i + 1) * width + j + 1]! + 1
          : Math.max(lcs[(i + 1) * width + j]!, lcs[i * width + j + 1]!);
  const edits: DiffLine[] = before.slice(0, start).map((line) => ({ op: " ", line }));
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) {
      edits.push({ op: " ", line: a[i]! });
      i += 1;
      j += 1;
    } else if (lcs[(i + 1) * width + j]! >= lcs[i * width + j + 1]!) {
      edits.push({ op: "-", line: a[i]! });
      i += 1;
    } else {
      edits.push({ op: "+", line: b[j]! });
      j += 1;
    }
  }
  for (; i < a.length; i++) edits.push({ op: "-", line: a[i]! });
  for (; j < b.length; j++) edits.push({ op: "+", line: b[j]! });
  for (const line of before.slice(endBefore)) edits.push({ op: " ", line });
  return edits;
}

/** The changed lines with `context` unchanged lines around them, as runs of adjacent lines. */
function editHunks(edits: readonly DiffLine[], context: number): DiffLine[][] {
  const shown = new Array<boolean>(edits.length).fill(false);
  edits.forEach((edit, index) => {
    if (edit.op === " ") return;
    const from = Math.max(0, index - context);
    const to = Math.min(edits.length - 1, index + context);
    for (let k = from; k <= to; k++) shown[k] = true;
  });
  const hunks: DiffLine[][] = [];
  let hunk: DiffLine[] | null = null;
  edits.forEach((edit, index) => {
    if (!shown[index]) {
      hunk = null;
      return;
    }
    if (!hunk) hunks.push((hunk = []));
    hunk.push(edit);
  });
  return hunks;
}

/** How often `run` occurs as consecutive lines of `lines`, counting to two at most. */
function occurrences(lines: readonly string[], run: readonly string[]): number {
  if (run.length === 0) return 2;
  let found = 0;
  for (let start = 0; start + run.length <= lines.length; start++) {
    let index = 0;
    while (index < run.length && lines[start + index] === run[index]) index += 1;
    if (index === run.length && ++found === 2) break;
  }
  return found;
}

/** Whether every hunk's original lines occur exactly once in `before`: the diff says where each change goes. */
function hunksAnchored(before: readonly string[], hunks: readonly DiffLine[][]): boolean {
  return hunks.every(
    (hunk) =>
      occurrences(
        before,
        hunk.filter((edit) => edit.op !== "+").map((edit) => edit.line),
      ) === 1,
  );
}

/** The hunks' lines, unchanged runs between them shown as "…". */
function renderHunks(hunks: readonly DiffLine[][]): string {
  return hunks
    .map((hunk) => hunk.map((edit) => `${edit.op} ${edit.line}`.trimEnd()).join("\n"))
    .join("\n…\n");
}

function utf8Bytes(text: string): number {
  return new TextEncoder().encode(text).length;
}

/**
 * The text between the channel markers that tells the model the session's
 * instructions are now `current`, when the epoch's system prompt carries
 * `epoch`. The same text for the same pair: equal texts mean nothing new.
 */
export function sessionInstructionsContextText(
  epoch: string | null | undefined,
  current: string | null | undefined,
): string {
  const before = normalized(epoch);
  const after = normalized(current);
  if (after === before) return RESTORED;
  if (!after) return REMOVED;
  const full = `${UPDATED}\n\n${FULL_INTRO}\n\n${after}`;
  if (!before) return full;
  const beforeLines = before.split("\n");
  const edits = lineEdits(beforeLines, after.split("\n"));
  if (!edits) return full;
  // The least context that says where every change goes; more context only
  // grows the diff, so the first anchored one decides against the full text.
  for (const context of CONTEXT_STEPS) {
    const hunks = editHunks(edits, context);
    if (!hunksAnchored(beforeLines, hunks)) continue;
    const diff = `${UPDATED}\n\n${DIFF_INTRO}\n\n${renderHunks(hunks)}`;
    return utf8Bytes(diff) < utf8Bytes(full) ? diff : full;
  }
  return full;
}

export function sessionInstructionsContextItem(text: string): Record<string, unknown> {
  return {
    type: "message",
    role: "developer",
    content: SESSION_INSTRUCTIONS_CONTEXT_PREFIX + text + SESSION_INSTRUCTIONS_CONTEXT_SUFFIX,
  };
}

/** The text of a {@link sessionInstructionsContextItem}; accepts the Chat Completions projection and SDK text parts too. */
export function readSessionInstructionsContext(item: Record<string, unknown>): string | null {
  if (item.type === "unknown" && item.providerData && typeof item.providerData === "object") {
    const data = item.providerData as Record<string, unknown>;
    if (data.type === "message") return readSessionInstructionsContext(data);
  }
  if (item.type !== "message" || (item.role !== "developer" && item.role !== "system")) return null;
  const content =
    typeof item.content === "string"
      ? item.content
      : Array.isArray(item.content) &&
          item.content.every(
            (part) =>
              part &&
              (part.type === "input_text" || part.type === "output_text" || part.type === "text") &&
              typeof part.text === "string",
          )
        ? item.content.map((part) => part.text).join("")
        : null;
  if (
    !content?.startsWith(SESSION_INSTRUCTIONS_CONTEXT_PREFIX) ||
    !content.endsWith(SESSION_INSTRUCTIONS_CONTEXT_SUFFIX)
  )
    return null;
  const text = content.slice(
    SESSION_INSTRUCTIONS_CONTEXT_PREFIX.length,
    -SESSION_INSTRUCTIONS_CONTEXT_SUFFIX.length,
  );
  return KNOWN_HEADS.some((head) => text.startsWith(head)) ? text : null;
}

/** The text the channel writes nothing for: the epoch's own instructions. */
export function sessionInstructionsUnchangedContextText(): string {
  return RESTORED;
}
