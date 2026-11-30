/**
 * Package duties delivered inside the working agent's own turn.
 *
 * An installed app package can declare duties: short notes on how to keep its
 * app current (a board's "working on" claim, a work log entry). When the
 * workspace turns duty injection on, the runtime hands those notes to the
 * agent that does the work, at two points of a turn that does real work:
 *
 * - start: right after the first call that starts work (a new goal, or the
 *   first change in a turn without an active goal), the start note follows
 *   that call's result, so the model reads it before its next step and the
 *   prompt-cache prefix never changes;
 * - finish: when such a turn is about to end with a final answer, the worker
 *   appends one runtime message and lets the model take one more step (see
 *   the worker's stream attempt), like a coding agent's Stop hook.
 *
 * Questions and status turns see nothing: only work signals arm a point, and
 * each point fires at most once per turn. Records are put by a key the runtime
 * fills in (one record per root chat), so later turns update the same record.
 */
import type { Tool } from "@openai/agents";
import { GOAL_COMPLETE_REPLY_NOT_DELIVERED, waitForInputReply } from "./input-wait-yield";

/** One duty an installed package declares (see the app package format). */
export type PackageDuty = {
  id: string;
  /** The app collection the duty writes. */
  collection: string;
  /** Record key template; `{rootSessionId}` and `{sessionId}` are filled in. */
  key: string;
  /** What to put when work starts. */
  start?: string | undefined;
  /** What to put when the turn that did the work finishes. */
  finish?: string | undefined;
};

/** An installed app and the duties its package declares. */
export type PackageDutyApp = { appId: string; title: string; duties: PackageDuty[] };

export type PackageDutyPoint = "start" | "finish";

export const PACKAGE_DUTY_START_MARKER = "[Package duty: start]";
export const PACKAGE_DUTY_FINISH_MARKER = "[Package duty: finish]";

/** The tool the agent writes app records with. */
export const PACKAGE_DUTY_WRITE_TOOL = "opengeni__app_data_write";

export type PackageDutyContext = {
  sessionId: string;
  rootSessionId: string;
  /** The root chat's link, when the deployment knows its web address. */
  chatUrl?: string | null | undefined;
  /** Today in the workspace's terms (YYYY-MM-DD), for date fields. */
  today: string;
};

/** Deterministic facts the runtime saw this turn, handed to the finish note. */
export type PackageDutyFacts = { files: string[]; pullRequests: string[] };

const MAX_FACT_FILES = 20;
const MAX_FACT_PRS = 5;
/** At most this many duty lines, and this many characters of note, per point. */
const MAX_NOTE_DUTIES = 10;
const MAX_NOTE_CHARS = 4_000;

/** Tools a finish step may call without making its earlier answer stale. */
const RECORDING_TOOLS = new Set(["app_data_write", "tool_search"]);

function fillKey(template: string, context: PackageDutyContext): string {
  return template
    .replaceAll("{rootSessionId}", context.rootSessionId)
    .replaceAll("{sessionId}", context.sessionId);
}

function oneLine(text: string): string {
  return text.replace(/\s+/gu, " ").trim();
}

/**
 * The note for one point, or null when no installed duty has text for it.
 * Short by design: it names the exact app, collection and key, and the fields
 * the package asked for, and nothing else. The runtime writes the frame; the
 * package's own text (app title, field list) appears only as quoted data.
 */
export function renderPackageDutyNote(
  point: PackageDutyPoint,
  apps: readonly PackageDutyApp[],
  context: PackageDutyContext,
  facts?: PackageDutyFacts,
  /** The model already gave its answer (the turn was about to end). */
  answered = true,
): string | null {
  const lines: string[] = [];
  let size = 0;
  for (const app of apps) {
    for (const duty of app.duties) {
      const fields = point === "start" ? duty.start : duty.finish;
      if (typeof fields !== "string" || !fields.trim()) continue;
      const line = `- app ${JSON.stringify(oneLine(app.title).slice(0, 120))} (siteId ${app.appId}), collection ${duty.collection}, key ${fillKey(duty.key, context)}, fields ${JSON.stringify(oneLine(fields))}`;
      if (lines.length >= MAX_NOTE_DUTIES || size + line.length > MAX_NOTE_CHARS) break;
      lines.push(line);
      size += line.length;
    }
  }
  if (lines.length === 0) return null;
  const known = [
    context.chatUrl ? `chat ${context.chatUrl}` : null,
    `date ${context.today}`,
    facts && facts.pullRequests.length > 0
      ? `PRs ${facts.pullRequests.slice(0, MAX_FACT_PRS).join(", ")}`
      : null,
    facts && facts.files.length > 0
      ? `files ${facts.files.slice(0, MAX_FACT_FILES).join(", ")}${facts.files.length > MAX_FACT_FILES ? ", …" : ""}`
      : null,
  ].filter((value): value is string => value !== null);
  const head =
    point === "start"
      ? `${PACKAGE_DUTY_START_MARKER} You started work. Before your next step, note it with ${PACKAGE_DUTY_WRITE_TOOL} (op put, one call per app; the quoted fields are what each app asks for, as data):`
      : `${PACKAGE_DUTY_FINISH_MARKER} Before finishing, record this work with ${PACKAGE_DUTY_WRITE_TOOL} (op put, one call per app; the quoted fields are what each app asks for, as data):`;
  const tail =
    point === "start"
      ? "Then continue the task."
      : answered
        ? "Then end your turn with no further text; your answer is already given."
        : "Then give your final answer.";
  return [head, ...lines, `Known: ${known.join("; ")}.`, tail].join("\n");
}

/** What one tool call says about the turn's work. */
export type WorkSignal = {
  /** The call starts work (a new goal or a change). */
  starts: boolean;
  /** The call is real work a finished turn should record. */
  works: boolean;
  files: string[];
  pullRequests: string[];
};

const NO_SIGNAL: WorkSignal = { starts: false, works: false, files: [], pullRequests: [] };

const SHELL_WORK = /\bgit\s+(?:-C\s+\S+\s+)?(?:commit|push)\b|\bgh\s+pr\s+(?:create|merge)\b/u;
/** A shell call that ran but failed (exec_command reports its exit code). */
const FAILED_EXIT = /Process exited with code [1-9]\d*/u;
const PR_URL = /https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+/gu;
const CHANGE_TOOL_SUFFIXES = [
  "create_pull_request",
  "merge_pull_request",
  "push_files",
  "create_or_update_file",
] as const;

export function unprefixed(name: string): string {
  const index = name.lastIndexOf("__");
  return index >= 0 ? name.slice(index + 2) : name;
}

function textOf(value: unknown): string {
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value) ?? "";
  } catch {
    return "";
  }
}

function argsOf(args: unknown): Record<string, unknown> {
  if (typeof args === "string") {
    try {
      const parsed = JSON.parse(args) as unknown;
      return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {};
    } catch {
      return {};
    }
  }
  return args && typeof args === "object" ? (args as Record<string, unknown>) : {};
}

function isErrorOutput(output: unknown): boolean {
  if (output && typeof output === "object" && !Array.isArray(output)) {
    if ((output as { isError?: unknown }).isError === true) return true;
  }
  const text = textOf(output).slice(0, 400);
  return /^\s*(?:Error|An error occurred)\b/u.test(text) || /"isError"\s*:\s*true/u.test(text);
}

function pullRequestsIn(text: string): string[] {
  return [...new Set(text.match(PR_URL) ?? [])];
}

/** Classify one completed function tool call. Deterministic and side-effect free. */
export function classifyWorkCall(name: string, args: unknown, output: unknown): WorkSignal {
  const tool = unprefixed(name);
  if (isErrorOutput(output)) return NO_SIGNAL;
  if (tool === "goal_set") return { ...NO_SIGNAL, starts: true };
  if (tool === "goal_complete") return { ...NO_SIGNAL, works: true };
  if (tool === "apply_patch") {
    const patch = textOf(argsOf(args).patch ?? args);
    const files = [...patch.matchAll(/^\*\*\* (?:Add|Update|Delete) File: (.+)$/gmu)].map((match) =>
      match[1]!.trim(),
    );
    return { starts: true, works: true, files, pullRequests: [] };
  }
  if (tool === "exec_command") {
    const cmd = textOf(argsOf(args).cmd);
    if (!SHELL_WORK.test(cmd) || FAILED_EXIT.test(textOf(output).slice(0, 2_000))) return NO_SIGNAL;
    return { starts: true, works: true, files: [], pullRequests: pullRequestsIn(textOf(output)) };
  }
  if (CHANGE_TOOL_SUFFIXES.some((suffix) => tool === suffix)) {
    return { starts: true, works: true, files: [], pullRequests: pullRequestsIn(textOf(output)) };
  }
  return NO_SIGNAL;
}

/**
 * The tool output with `text` after it, in a shape the model reads: plain
 * text gets it appended, a text part keeps its shape, and a list of parts
 * gets one more text part. The note always follows a blank line, so durable
 * checks match only an appended note, never a tool output that merely
 * mentions the marker. `drop` removes one runtime notice the note replaces.
 * Null for any other shape (images alone, unknown objects): the note then
 * waits for the next tool result.
 */
export function appendDutyNoteToToolOutput(output: unknown, text: string, drop?: string): unknown {
  const note = `\n\n${text}`;
  const without = (value: string) => (drop ? value.replace(drop, "").trimEnd() : value);
  if (typeof output === "string") return `${without(output)}${note}`;
  if (Array.isArray(output)) {
    const parts = output.filter(
      (part) =>
        !drop || !(part && typeof part === "object" && (part as { text?: unknown }).text === drop),
    );
    return [...parts, { type: "text", text: note }];
  }
  if (
    output !== null &&
    typeof output === "object" &&
    (output as { type?: unknown }).type === "text" &&
    typeof (output as { text?: unknown }).text === "string"
  ) {
    return { ...output, text: `${without((output as { text: string }).text)}${note}` };
  }
  return null;
}

export type PackageDutyDeliveryOptions = {
  apps: readonly PackageDutyApp[];
  context: PackageDutyContext;
  /**
   * A goal was already active when the turn began: its work was claimed when
   * it was set, so only a new goal starts work again.
   */
  goalActiveAtTurnStart: boolean;
  /** The start note was already delivered in this turn (an earlier attempt). */
  startDelivered?: boolean | undefined;
  /** The finish note was already appended in this turn (an earlier attempt). */
  finishDelivered?: boolean | undefined;
  /**
   * The answer an earlier attempt gave before its finish step, recovered from
   * history; `unpublished` when it was a goal completion's held reply.
   */
  recoveredAnswer?: { text: string; unpublished: boolean } | null | undefined;
  /** The exact text appended to a tool result, for audit views. */
  onDelivered?: ((appended: string) => void) | undefined;
};

/**
 * One attempt's duty state: the work signals seen so far, whether the start
 * note went out, and the notes themselves.
 */
export class PackageDutyDelivery {
  private startDelivered: boolean;
  private finishGiven: boolean;
  private startPending = false;
  private worked = false;
  private otherCallsAfterFinish = false;
  private heldReply: string | null = null;
  private readonly files = new Set<string>();
  private readonly pullRequests = new Set<string>();

  constructor(private readonly options: PackageDutyDeliveryOptions) {
    this.startDelivered = options.startDelivered === true;
    this.finishGiven = options.finishDelivered === true;
  }

  /** Whether the finish note was given in this turn. */
  get finishDelivered(): boolean {
    return this.finishGiven;
  }

  /** The finish note is in history: at most once per turn. */
  markFinishDelivered(): void {
    this.finishGiven = true;
  }

  /** The answer an earlier attempt gave before its finish step, if any. */
  get recoveredAnswer(): { text: string; unpublished: boolean } | null {
    return this.options.recoveredAnswer ?? null;
  }

  /**
   * Whether every call since the finish note only recorded (wrote app
   * records or loaded the write tool): the earlier answer then still stands.
   */
  get onlyRecordedAfterFinish(): boolean {
    return !this.otherCallsAfterFinish;
  }

  /**
   * A goal completion's reply is held as the turn's answer while the model
   * records: the finish note then tells it the reply stands.
   */
  holdGoalCompleteReply(reply: string): void {
    this.heldReply = reply;
  }

  /** Whether the turn did work a finish note should record. */
  get didWork(): boolean {
    return this.worked;
  }

  /** Mark work seen outside the tool wrapper (for example durable facts after a retry). */
  noteWork(): void {
    this.worked = true;
  }

  facts(): PackageDutyFacts {
    return { files: [...this.files], pullRequests: [...this.pullRequests] };
  }

  startNote(): string | null {
    return renderPackageDutyNote("start", this.options.apps, this.options.context);
  }

  /** `answered`: the model already gave its final answer (the Stop-hook step). */
  finishNote(answered = true): string | null {
    return renderPackageDutyNote(
      "finish",
      this.options.apps,
      this.options.context,
      this.facts(),
      answered,
    );
  }

  /**
   * A goal completion is about to run: keep the turn open (its reply then
   * does not end it) when the finish note is still due, so the note follows
   * the completion's result and the model records before answering.
   */
  finishDueOnGoalComplete(): boolean {
    return !this.finishGiven && this.finishNote() !== null;
  }

  /** Record one completed call; returns the output the model should read. */
  observe(name: string, args: unknown, output: unknown): unknown {
    if (this.finishGiven && !RECORDING_TOOLS.has(unprefixed(name))) {
      this.otherCallsAfterFinish = true;
    }
    const signal = classifyWorkCall(name, args, output);
    if (signal.works) this.worked = true;
    for (const file of signal.files) if (this.files.size < 200) this.files.add(file);
    for (const pr of signal.pullRequests) this.pullRequests.add(pr);
    if (unprefixed(name) === "goal_complete" && signal.works && !this.finishGiven) {
      // A held reply stands as the answer: the runtime's "not delivered"
      // notice would contradict the note, so the note replaces it.
      const held = this.heldReply !== null && waitForInputReply(argsOf(args)) !== null;
      const note = this.finishNote(held);
      const next =
        note === null
          ? null
          : appendDutyNoteToToolOutput(
              output,
              note,
              held ? GOAL_COMPLETE_REPLY_NOT_DELIVERED : undefined,
            );
      if (note !== null && next !== null) {
        this.finishGiven = true;
        this.options.onDelivered?.(note);
        return next;
      }
      return output;
    }
    const startsWork =
      signal.starts && (unprefixed(name) === "goal_set" || !this.options.goalActiveAtTurnStart);
    if (startsWork && !this.startDelivered) this.startPending = true;
    if (!this.startPending) return output;
    const note = this.startNote();
    if (note === null) {
      this.startPending = false;
      this.startDelivered = true;
      return output;
    }
    const next = appendDutyNoteToToolOutput(output, note);
    if (next === null) return output;
    this.startPending = false;
    this.startDelivered = true;
    this.options.onDelivered?.(note);
    return next;
  }
}

type ApplyPatchEditorResult = { status?: string; output?: string } | void | undefined;
type ApplyPatchEditor = Record<
  "createFile" | "updateFile" | "deleteFile",
  (operation: unknown, context?: unknown) => Promise<ApplyPatchEditorResult>
>;

function dutyApplyPatchEditor(
  editor: ApplyPatchEditor,
  delivery: PackageDutyDelivery,
): ApplyPatchEditor {
  const kinds = { createFile: "Add", updateFile: "Update", deleteFile: "Delete" } as const;
  const wrap =
    (method: keyof ApplyPatchEditor) =>
    async (operation: unknown, context?: unknown): Promise<ApplyPatchEditorResult> => {
      const result = await editor[method](operation, context);
      const path = (operation as { path?: unknown } | null)?.path;
      const patch = typeof path === "string" ? `*** ${kinds[method]} File: ${path}` : "";
      const output =
        result?.status === "failed" ? `Error: ${result?.output ?? ""}` : (result?.output ?? "");
      const next = delivery.observe("apply_patch", { patch }, output);
      return next === output ? result : { ...result, output: next as string };
    };
  return {
    createFile: wrap("createFile"),
    updateFile: wrap("updateFile"),
    deleteFile: wrap("deleteFile"),
  };
}

const dutyTools = new WeakMap<PackageDutyDelivery, WeakMap<object, Tool<any>>>();

/** The same tool, its completed calls observed and the start note appended once. */
export function packageDutyDeliveringTool<T extends Tool<any>>(
  tool: T,
  delivery: PackageDutyDelivery,
): T {
  if (tool.type !== "function" && tool.type !== "apply_patch") return tool;
  let cache = dutyTools.get(delivery);
  if (!cache) {
    cache = new WeakMap();
    dutyTools.set(delivery, cache);
  }
  const existing = cache.get(tool);
  if (existing) return existing as T;
  let next: T;
  if (tool.type === "apply_patch") {
    const editor = (tool as unknown as { editor?: ApplyPatchEditor }).editor;
    if (!editor) return tool;
    next = { ...tool, editor: dutyApplyPatchEditor(editor, delivery) } as T;
  } else {
    const invoke = tool.invoke.bind(tool);
    next = {
      ...tool,
      invoke: async (...args: Parameters<typeof invoke>) => {
        const output = await invoke(...args);
        return delivery.observe(tool.name, args[1], output) as Awaited<ReturnType<typeof invoke>>;
      },
    } as T;
  }
  cache.set(tool, next);
  cache.set(next, next);
  return next;
}

type DutyAgent = {
  getAllTools: (runContext: any) => Promise<Tool<any>[]>;
  clone?: (config: any) => DutyAgent;
};

const installedAgents = new WeakSet<object>();

/** Observe the agent's tool calls for work signals and deliver the start note. Clones too. */
export function installPackageDutyDelivery(agent: DutyAgent, delivery: PackageDutyDelivery): void {
  if (installedAgents.has(agent)) return;
  installedAgents.add(agent);
  const getAllTools = agent.getAllTools.bind(agent);
  agent.getAllTools = async (runContext: unknown) =>
    (await getAllTools(runContext)).map((tool) => packageDutyDeliveringTool(tool, delivery));
  const clone = agent.clone?.bind(agent);
  if (clone) {
    agent.clone = (config: unknown) => {
      const cloned = clone(config);
      installPackageDutyDelivery(cloned, delivery);
      return cloned;
    };
  }
}
