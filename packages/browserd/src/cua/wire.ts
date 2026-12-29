import { z } from "zod";
import type { ToolResult } from "@trycua/cua-driver";
import {
  ComputerBackendError,
  ComputerHelperStoppedError,
  type ComputerBackendErrorCode,
} from "../computer-backend";

/** Only the desktop tool seam is exposed. Browser tools never enter this adapter. */
export interface CuaDesktopRuntime {
  listToolsJson?(): Promise<string>;
  callTool(name: string, argumentsJson: string): Promise<ToolResult>;
  shutdown(): Promise<void>;
}

const text = z.string().max(65_536);
const id = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
export const Rect = z.object({
  x: z.number().finite(),
  y: z.number().finite(),
  width: z.number().nonnegative(),
  height: z.number().nonnegative(),
});
const ElementRect = z.object({
  x: z.number().finite(),
  y: z.number().finite(),
  w: z.number().nonnegative(),
  h: z.number().nonnegative(),
});
export const Windows = z.object({
  windows: z
    .array(
      z.object({
        pid: id,
        window_id: id,
        title: text,
        app_name: text,
        bounds: Rect,
        // macOS only: false for a minimized or hidden window, or one on
        // another Space or beyond every display.
        is_on_screen: z.boolean().nullish(),
        // macOS only: the Spaces the window is on; null for a window the
        // window server keeps ordered out (one no person ever sees).
        space_ids: z.array(id).max(1_024).nullish(),
        on_current_space: z.boolean().nullish(),
        // Stacking order: the highest z_index is frontmost; null when the
        // platform cannot tell. macOS also gives the window layer, where 0
        // holds ordinary app windows and higher layers menus and overlays.
        z_index: z.number().int().nullish(),
        layer: z.number().int().nullish(),
        // macOS: "window_sharing_indicator" marks the system's screen-sharing
        // indicator, which CUA lists like a window, even on layer 0.
        kind: z.string().max(64).nullish(),
      }),
    )
    .max(4096),
});
export type ListedWindow = z.infer<typeof Windows>["windows"][number];

/** Whether a window CUA lists is one a person or an agent works in. The
 * system's screen-sharing indicator is listed like a window and can sit in
 * front of the document being shared; it is never one to act on. */
export function isWorkWindow(window: ListedWindow): boolean {
  return window.kind !== "window_sharing_indicator";
}

/** The windows of a CUA list_windows result that are work windows. */
export function workWindows(data: unknown): ListedWindow[] {
  return Windows.parse(data).windows.filter(isWorkWindow);
}

/** How far a value CUA wrote is known to have been taken by its app, when
 * that is less than CUA confirming the write itself: "not_committed" is an
 * edit CUA could not end, or one whose value the app replaced when it ended;
 * "unproven" is a value whose only evidence is the field reading it back,
 * which a field bound to the app's data does whether or not the app took it. */
export type ValueCommit = "not_committed" | "unproven";

/** The ValueCommit of a CUA result's `committed` field, or null when CUA
 * reported the edit committed or reported nothing about it. */
export function valueCommit(committed: unknown): ValueCommit | null {
  return committed === "not_committed" || committed === "unproven" ? committed : null;
}

/** The weaker of two ValueCommits: one not committed outweighs one unproven. */
export function weakerCommit(
  current: ValueCommit | null,
  next: ValueCommit | null,
): ValueCommit | null {
  return current === "not_committed" || next === "not_committed"
    ? "not_committed"
    : (current ?? next);
}
export const Element = z.object({
  element_index: id,
  element_token: z.string().max(256).optional(),
  parent_index: id.optional(),
  role: text,
  label: text.optional(),
  value: z.union([text, z.number().finite(), z.boolean()]).optional(),
  enabled: z.boolean().optional(),
  focused: z.boolean().optional(),
  // Whether a checkbox, switch, radio, tab or row is on or selected.
  selected: z.boolean().optional(),
  frame: ElementRect.optional(),
  actions: z.array(text).max(64).default([]),
});
export const WindowState = z.object({
  pid: id,
  window_id: id,
  snapshot_id: z.string().max(256).optional(),
  // macOS: the app is Chromium-based and takes AXPress on any page node,
  // though it lists the action on none of them.
  web_content_takes_press: z.boolean().optional(),
  capture_id: z.string().max(256).optional(),
  window_bounds: Rect.optional(),
  elements: z.array(Element).max(2000).default([]),
  tree_markdown: z.string().max(4_000_000).optional(),
  screenshot_width: id.optional(),
  screenshot_height: id.optional(),
  screenshot_frame_valid: z.boolean().optional(),
  screenshot_mime_type: text.optional(),
  // Walk outcome: CUA returns the partial tree it has when a budget runs out.
  truncated: z.boolean().optional(),
  truncation_reason: z.string().max(64).optional(),
  nodes_pending: z.number().int().nonnegative().optional(),
});

/** How a partial CUA walk stopped, or null when CUA read the whole tree. A
 * walk that stopped for any reason other than the node cap ran out of time
 * (including an application that did not answer before the budget). */
export function walkIncompleteness(
  state: z.infer<typeof WindowState>,
): { reason: "time_budget" | "node_budget"; unreadCount: number } | null {
  if (state.truncated !== true) return null;
  return {
    reason: state.truncation_reason === "node_budget" ? "node_budget" : "time_budget",
    unreadCount: Math.min(state.nodes_pending ?? 0, 1_000_000),
  };
}

const errorCodes: Record<string, ComputerBackendErrorCode> = {
  capture_not_found: "frame_stale",
  capture_target_mismatch: "frame_stale",
  capture_stale: "frame_stale",
  capture_out_of_bounds: "invalid_action",
  stale_snapshot: "observation_stale",
  stale_element: "observation_stale",
  stale_element_token: "observation_stale",
  window_not_found: "target_not_found",
  permission_denied: "permission_denied",
  authorization_required: "permission_denied",
  unsupported: "unsupported",
  background_delivery_unsupported: "unsupported",
  background_unavailable: "unsupported",
  // The element did not take the keyboard focus; nothing else changed.
  focus_refused: "invalid_action",
  // Background keys refused before any was sent: another window of the app
  // (a sheet, a dialog) has the keyboard focus.
  window_not_key: "invalid_action",
  // Background typing refused before any key was sent: the window's focused
  // element is not a text input, as far as accessibility shows (a Simulator
  // device or other content drawn outside it), so keys could drive the view.
  no_focused_text_input: "invalid_action",
  // Background keys refused before any was sent: the app named no focused
  // window, so where they would go is unknown.
  key_focus_unknown: "invalid_action",
  // Background keys refused before any was sent: an app's shortcuts go to its
  // main window, and the addressed window could not be made main (its app is
  // the person's front app, or the change did not take).
  window_not_main: "invalid_action",
  // Background input refused before anything was sent: the addressed element
  // could not be proven to be in the addressed window.
  element_outside_target_window: "invalid_action",
  // Input refused before anything was sent: the window is no longer one of
  // its app's windows on screen (an earlier action closed or hid it, or it is
  // on another Space).
  off_space_or_ax_unresolved: "invalid_action",
  // A step's lookup stopped before anything was sent: the window it names is
  // closed or no longer on screen, so its element will never appear.
  window_not_on_screen: "invalid_action",
  // Pointer or key input refused before anything was sent: the element is in
  // a bubble or popover attached to the window, which takes accessibility
  // actions only.
  element_in_attached_window: "invalid_action",
  // Pointer or key input refused before anything was sent: the element is an
  // item of a menu the app has open over the window, which takes
  // accessibility actions only.
  element_in_open_menu: "invalid_action",
  // A value write the control did not apply: it holds what it held before
  // (macOS set_value, effect not_applied).
  write_not_applied: "driver_failed",
  // A step that sets a checked state found an element that has none.
  not_a_toggle: "invalid_action",
  // A step's name fits several elements once the window settled; nothing ran.
  ambiguous: "locator_ambiguous",
  // A web <select> whose menu would bring the browser in front; nothing was
  // sent, and set_value chooses its options.
  select_menu_would_raise_window: "unsupported",
  // An option of a dropdown with no text to choose it by, which a press in
  // the background could open the menu with; nothing was sent.
  popup_option_without_text: "unsupported",
};

/** CUA codes for a request refused before anything ran, reported as an
 * error rather than as a refused effect. macOS launch_app names no installed
 * app this way: nothing was launched or activated. */
const refusedBeforeEffect: Record<string, ComputerBackendErrorCode> = {
  APP_NOT_INSTALLED: "invalid_action",
};

/** A failure CUA reported itself, with CUA's own code, so the backend can
 * recognize a refusal without reading CUA's wording. */
export class CuaFailure extends ComputerBackendError {
  constructor(
    code: ComputerBackendErrorCode,
    message: string,
    dispatched: boolean,
    readonly cuaCode: string | undefined,
  ) {
    super(code, message, false, dispatched);
  }
}

const RunStepsReport = z.object({
  ok: z.boolean().optional(),
  total: z.number().int().nonnegative().optional(),
  executed: z.number().int().nonnegative(),
  failed_step: z.number().int().nonnegative().nullish(),
  /** invalid_batch: CUA refused the whole batch before running a step. */
  code: z.string().max(256).optional(),
  detail: z.string().max(65_536).optional(),
  steps: z
    .array(
      z.object({
        ok: z.boolean().optional(),
        message: z.string().max(65_536).optional(),
        /** Where a failed step stopped: wait_for, find, action, expect or time_budget. */
        phase: z.string().max(64).optional(),
        code: z.string().max(256).optional(),
        hint: z.unknown().optional(),
        /** The window-change report lines of the step's action. */
        window_changes: z.array(z.string().max(65_536)).max(16).optional(),
        /** What the step's tool could confirm about its effect: "unverifiable"
         * is input it sent with nothing confirming the app took it. */
        effect: z.string().max(64).optional(),
        /** Whether the value the step wrote was taken by its app (see
         * ValueCommit); absent when the step wrote no value. */
        committed: z.string().max(64).nullish(),
        /** The element the step's lookup found. `stand_in` is set when no
         * element had the role named and the one element of a role pressed
         * alike with that exact name was used: its own role and label. */
        target: z
          .object({
            stand_in: z
              .object({ role: z.string().max(256), name: z.string().max(65_536).nullish() })
              .optional(),
          })
          .optional(),
      }),
    )
    .max(64)
    .default([]),
});

/** A step of a run_steps call whose lookup used an element of another role,
 * by the step's index in the call: the element's own role and label. */
export type RunStepsStandIn = { step: number; role: string; name: string };

/** How a CUA run_steps batch ended. */
export type RunStepsOutcome =
  | {
      kind: "completed";
      windowChanges: string;
      standIns: RunStepsStandIn[];
      /** The steps, by index in the call, whose input CUA sent with nothing
       * confirming the app took it. */
      unconfirmed: number[];
      /** Each step's ValueCommit, by index in the call: null for a step
       * that wrote no value or whose value CUA reported committed. */
      commits: (ValueCommit | null)[];
    }
  | {
      kind: "stopped";
      /** The actions that completed before the one the batch stopped at. */
      completed: number;
      /** CUA proves the stopped action did nothing: it was refused, or the
       * batch stopped before acting. Otherwise it may have taken effect. */
      definite: boolean;
      code: ComputerBackendErrorCode | null;
      /** CUA's own code for the stopped action, when it gave one. */
      cuaCode: string | null;
      message: string;
      /** Of the steps that ran before the one the batch stopped at. */
      standIns: RunStepsStandIn[];
    };

/** Run actions in one CUA run_steps call: in order, stopping at the first
 * that fails. A reply that does not say how far the batch got is ambiguous. */
export async function runSteps(
  runtime: CuaDesktopRuntime,
  args: Record<string, unknown> & { steps: { tool: string; args: Record<string, unknown> }[] },
): Promise<RunStepsOutcome> {
  let result: ToolResult | undefined;
  let report: z.infer<typeof RunStepsReport>;
  try {
    result = await runtime.callTool("run_steps", JSON.stringify(args));
    if (!result.structuredJson || result.structuredJson.length > 8 * 1024 * 1024)
      throw new Error("invalid envelope");
    report = RunStepsReport.parse(JSON.parse(result.structuredJson));
  } catch {
    const reason = result?.isError && result.text.trim() ? `: ${result.text}` : "";
    throw new ComputerBackendError(
      "outcome_unknown",
      `CUA run_steps did not return a valid result${reason}`,
      false,
      true,
    );
  }
  const reply = result!;
  if (report.code === "invalid_batch") {
    const at = report.failed_step == null ? "" : ` at action ${report.failed_step + 1}`;
    throw new ComputerBackendError(
      "invalid_action",
      `CUA refused the batch${at} before running any of it: ${report.detail ?? reply.text}`,
      false,
      false,
    );
  }
  const total = args.steps.length;
  const standIns = (before: number): RunStepsStandIn[] =>
    report.steps.slice(0, before).flatMap((step, index) => {
      const used = step.target?.stand_in;
      return used?.role && used.name ? [{ step: index, role: used.role, name: used.name }] : [];
    });
  if (report.failed_step == null) {
    if (reply.isError || report.ok === false || report.executed !== total)
      throw new ComputerBackendError(
        "outcome_unknown",
        `CUA run_steps ran ${report.executed} of ${total} actions without naming a failed one`,
        false,
        true,
      );
    return {
      kind: "completed",
      windowChanges: (report.steps.at(-1)?.window_changes ?? []).join("\n"),
      standIns: standIns(total),
      unconfirmed: report.steps.flatMap((step, index) =>
        step.effect === "unverifiable" ? [index] : [],
      ),
      commits: Array.from({ length: total }, (_, index) =>
        valueCommit(report.steps[index]?.committed),
      ),
    };
  }
  const index = report.failed_step;
  const step = report.steps[index];
  if (index >= total || !step)
    throw new ComputerBackendError(
      "outcome_unknown",
      `CUA run_steps stopped at an action it did not report`,
      false,
      true,
    );
  const mapped = step.code ? errorCodes[step.code] : undefined;
  // Waits, lookups and the time budget stop the batch before the step acts.
  // An action CUA refused with a code it uses for refusals did nothing.
  const definite =
    step.phase === "wait_for" ||
    step.phase === "find" ||
    step.phase === "time_budget" ||
    (step.phase === "action" && mapped !== undefined);
  const hint = typeof step.hint === "string" && step.hint.trim() ? ` ${step.hint}` : "";
  return {
    kind: "stopped",
    completed: index,
    definite,
    code: mapped ?? null,
    cuaCode: step.code ?? null,
    message: `${step.message?.trim() || "CUA reported no reason"}${hint}`,
    standIns: standIns(index),
  };
}

/** CUA's own explanation of a refused or unconfirmed action (why it refused,
 * what to do instead), so the failure says more than that it failed. The text
 * is kept exactly as CUA wrote it. */
function cuaFailureReason(result: ToolResult, data: Record<string, unknown>): string | null {
  const message = (entry: unknown): unknown =>
    entry !== null && typeof entry === "object"
      ? ((entry as Record<string, unknown>).message ?? (entry as Record<string, unknown>).detail)
      : undefined;
  // Raw text, kept exactly as CUA wrote it.
  const rawText = (entry: unknown): string =>
    typeof entry === "string" && entry.trim().length > 0 ? entry : "";
  const reason =
    [
      message(data.refusal),
      message(data.error),
      message(result.action?.error),
      data.message,
      data.summary,
      result.action?.summary,
      result.text,
    ]
      .map(rawText)
      .find((entry) => entry.length > 0) ?? "";
  const hint = rawText(data.hint);
  const full = hint && !reason.includes(hint) ? `${reason}${reason ? " " : ""}${hint}` : reason;
  return full.length > 0 ? full : null;
}

/** A failed/partial mutation is ambiguous unless CUA explicitly proves refusal.
 * `"caller-settles"` is a mutation whose tool reports success in its own
 * result (launch_app's pid) rather than an action disposition: failures are
 * still ambiguous, and the caller decides whether a result proves completion. */
/** Whether CUA delivered a call without confirming its effect: raw input,
 * which no app acknowledges. */
export function deliveredUnconfirmed(call: {
  data: Record<string, unknown>;
  result: ToolResult;
}): boolean {
  return (call.data.effect ?? call.result.action?.effect) === "unverifiable";
}

/** The code given to Windows CUA's refusal of set_value, which it reports
 * only as text: it neither set the element's value through UI Automation nor
 * wrote anything else. CUA says so both for an element with no value pattern
 * and for one whose value write failed (a read-only field, or one in a window
 * CUA disabled for the write). */
export const WINDOWS_SET_VALUE_REFUSED = "windows_set_value_refused";

const WINDOWS_SET_VALUE_REFUSAL =
  /^set_value: element \[\d+\] does not implement ValuePattern or RangeValuePattern\b/u;

/** Whether a CUA SDK call failed because its worker process is gone before
 * the request reached it: the SDK reports Shutdown once it knows, and
 * ActionInterrupted when the worker exited before the request was written. */
export function cuaWorkerGone(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const { tag, inner } = error as { tag?: unknown; inner?: unknown };
  if (tag === "Shutdown") return true;
  if (tag !== "ActionInterrupted" || typeof inner !== "object" || inner === null) return false;
  const { reason } = inner as { reason?: unknown };
  return typeof reason === "string" && /\bbefore the request was written\b/u.test(reason);
}

export async function callDesktop(
  runtime: CuaDesktopRuntime,
  name: string,
  args: Record<string, unknown>,
  mode: boolean | "caller-settles" = false,
): Promise<{ data: Record<string, unknown>; result: ToolResult }> {
  const mutation = mode !== false;
  let result: ToolResult | undefined;
  let data: Record<string, unknown>;
  try {
    result = await runtime.callTool(name, JSON.stringify(args));
    if (!result.structuredJson || result.structuredJson.length > 8 * 1024 * 1024)
      throw new Error("invalid envelope");
    data = z.record(z.string(), z.unknown()).parse(JSON.parse(result.structuredJson));
  } catch (error) {
    // Nothing reached a worker that is gone, whether or not the call writes.
    if (result === undefined && cuaWorkerGone(error))
      throw new ComputerHelperStoppedError(`the CUA worker stopped before ${name}`);
    // Windows CUA reports a window that was not in front only as text, both
    // when it refused before sending anything (its text then says no input
    // was sent, or could be sent) and after a click it already sent.
    if (mutation && result?.isError && result.text.startsWith("foreground_unavailable:")) {
      if (
        /\bno (?:mouse |keyboard )?input was sent\b|\bbefore mouse input could be sent\b/u.test(
          result.text,
        )
      )
        throw new ComputerBackendError(
          "unavailable",
          "Windows did not keep this window in front for the input, so none of it was sent; try again",
          true,
          false,
        );
      throw new ComputerBackendError(
        "outcome_unknown",
        "The input was sent, but Windows did not keep this window in front afterwards, so its effect is unknown; observe the window before acting again",
        false,
        true,
      );
    }
    if (
      mutation &&
      name === "set_value" &&
      result?.isError &&
      WINDOWS_SET_VALUE_REFUSAL.test(result.text)
    )
      throw new CuaFailure(
        "unsupported",
        "Windows would not set this element's value, so nothing was changed",
        false,
        WINDOWS_SET_VALUE_REFUSED,
      );
    // A failure CUA reports only as text (Windows launch_app does) still says
    // why; keep it, as written, like any other CUA reason.
    const reason = result?.isError && result.text.trim() ? `: ${result.text}` : "";
    throw new ComputerBackendError(
      mutation ? "outcome_unknown" : "driver_failed",
      `CUA ${name} did not return a valid result${reason}`,
      false,
      mutation,
    );
  }
  const refusal = z.object({ code: z.string() }).safeParse(data.refusal);
  // SDK 0.30.4 rejects Mac background drag before posting any OS event.
  if (name === "drag" && result.isError && data.code === "background_unavailable") {
    throw new ComputerBackendError(
      "unsupported",
      "CUA does not support background drag on macOS",
      false,
      false,
    );
  }
  const error = z.object({ code: z.string() }).safeParse(data.error);
  const effect =
    data.effect ??
    (data.status === "refused" && refusal.success ? "refused" : result.action?.effect);
  if (
    result.isError ||
    effect === "refused" ||
    effect === "partial" ||
    effect === "suspected_noop"
  ) {
    // A write CUA reports as not applied changed nothing, like a refusal.
    const code = refusal.success
      ? refusal.data.code
      : error.success
        ? error.data.code
        : typeof data.code === "string"
          ? data.code
          : typeof data.error === "string"
            ? data.error
            : result.errorCode;
    const refusedEarly = code ? refusedBeforeEffect[code] : undefined;
    const refused = effect === "refused" || effect === "not_applied" || refusedEarly !== undefined;
    const mapped = code ? (refusedEarly ?? errorCodes[code]) : undefined;
    const reason = cuaFailureReason(result, data);
    throw new CuaFailure(
      mutation && !refused ? "outcome_unknown" : (mapped ?? "driver_failed"),
      `CUA ${name} ${refused ? "refused the operation" : "did not establish completion"}${
        reason ? `: ${reason}` : ""
      }`,
      mutation && !refused,
      code,
    );
  }
  if (mode === true && effect !== "confirmed" && effect !== "unverifiable") {
    throw new ComputerBackendError(
      "outcome_unknown",
      `CUA ${name} returned no action disposition`,
      false,
      true,
    );
  }
  return { data, result };
}
