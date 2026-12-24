import {
  type ComputerBackendActionCommand,
  ComputerBackendError,
  type ComputerBackendObservation,
} from "../../computer-backend";
import { type DateSegment, parseDateValue } from "../projection";
import { type CuaDesktopRuntime, type ValueCommit, callDesktop } from "../wire";
import { checkedState } from "./named-steps";
import type { Operation } from "./types";

export const KEY_MODIFIERS: Record<
  "macos" | "windows" | "linux",
  { aliases: Record<string, string>; allowed: string[] }
> = {
  macos: {
    aliases: {
      meta: "cmd",
      command: "cmd",
      super: "cmd",
      win: "cmd",
      control: "ctrl",
      alt: "option",
      opt: "option",
    },
    allowed: ["cmd", "ctrl", "option", "shift", "fn"],
  },
  windows: {
    aliases: { meta: "win", super: "win", cmd: "win", control: "ctrl", option: "alt" },
    allowed: ["win", "ctrl", "alt", "shift"],
  },
  linux: {
    aliases: {
      meta: "super",
      cmd: "super",
      command: "super",
      win: "super",
      control: "ctrl",
      option: "alt",
    },
    allowed: ["super", "ctrl", "alt", "shift"],
  },
};

export async function readPermissions(
  runtime: CuaDesktopRuntime,
  platform: "macos" | "windows" | "linux",
) {
  const { data } = await callDesktop(
    runtime,
    "check_permissions",
    platform !== "macos" ? {} : { prompt: false, probe_direct_capture: false },
  );
  return {
    accessibility:
      platform === "windows"
        ? data.uia === true && data.post_message === true
        : platform === "linux"
          ? data.atspi === true
          : data.accessibility === true,
    // Windows has no Screen Recording grant. Interactive-seat admission is
    // checked before opening the SDK; each target capture still must prove its
    // native capture ID, exact window identity, PNG dimensions and bytes.
    screen_recording:
      platform === "linux"
        ? data.x11 === true
        : platform === "windows" || data.screen_recording === true,
  };
}

/** What the input a set of steps sent did not do, read from the window
 * afterwards: a date field that reads another value than the one typed into
 * its parts, a text field that still reads what it did before set_value, a
 * number field or slider that reads anything but the number it was given.
 * The input ran either way, so these are not refusals. A date field reads
 * what its parts read (see projectElements). A field the reading no longer
 * shows is left to the caller's own look. */
export function inputFailures(
  observation: ComputerBackendObservation,
  steps: readonly Operation[],
): string[] {
  const failures: string[] = [];
  const read = (ref: string) => {
    const node = observation.roots.find((candidate) => candidate.ref === ref);
    return node && (node.value === undefined || typeof node.value === "string")
      ? { found: true as const, value: node.value }
      : { found: false as const };
  };
  for (const [index, step] of steps.entries()) {
    if (step.expectToggle) {
      const expected = step.expectToggle;
      // A later press or key can press it again or change it with another
      // control; a field filled after it does not.
      if (
        steps
          .slice(index + 1)
          .some((later) => later.name !== "set_value" && later.fillsField !== true)
      )
        continue;
      const node = observation.roots.find((candidate) => candidate.ref === expected.ref);
      const state = node ? checkedState(node) : undefined;
      if (state !== undefined && state !== expected.wanted)
        failures.push(
          `the checkbox or switch ${expected.ref} still reads ${
            state === "mixed" ? "mixed" : state ? "checked" : "not checked"
          } after its press; observe it before pressing it again`,
        );
    }
    if (step.expectDate) {
      const expected = step.expectDate;
      const reading = read(expected.ref);
      if (!reading.found) continue;
      const reads = reading.value ?? "";
      const want = parseDateValue(expected.value);
      const got = parseDateValue(reads);
      const zeroed = (segment: DateSegment) => segment === "seconds" || segment === "milliseconds";
      const same =
        want !== null &&
        got !== null &&
        expected.segments.every(
          (segment) =>
            segment === "meridiem" ||
            (want[segment] ?? (zeroed(segment) ? 0 : undefined)) ===
              (got[segment] ?? (zeroed(segment) ? 0 : undefined)),
        );
      if (!same)
        failures.push(
          `the date field ${expected.ref} reads ${
            reads ? `"${reads.slice(0, 64)}"` : "empty"
          } instead of the value it was given; observe it and set its value again`,
        );
    }
    if (step.expectText) {
      const expected = step.expectText;
      // A later step that may submit the form or clear the field (Enter in
      // a message box, a click on Send) leaves its reading saying nothing
      // about this write.
      if (
        steps
          .slice(index + 1)
          .some((later) => later.name !== "set_value" && later.fillsField !== true)
      )
        continue;
      const reading = read(expected.ref);
      if (!reading.found) continue;
      const now = reading.value ?? "";
      if (expected.numeric) {
        // A number field or slider reads its number back as a number ("7.50"
        // reads "7.5"). Anything else is not the value it was given: its old
        // value, nothing (a number field that refused text), or where a
        // slider's steps or range stopped it.
        const number = (text: string) => (text.trim() === "" ? Number.NaN : Number(text));
        // A slider that no longer reads a value says nothing about the write.
        if (expected.numeric === "slider" && now.trim() === "") continue;
        if (now !== expected.value && number(now) !== number(expected.value))
          failures.push(
            `the ${expected.numeric} ${expected.ref} reads ${
              now.trim() ? `"${now.slice(0, 64)}"` : "empty"
            } instead of the value it was given; ${
              expected.numeric === "slider"
                ? "give it a value within its range that its steps reach"
                : "give it a plain number, such as 42 or 7.5"
            }`,
          );
        continue;
      }
      // The value is not repeated: it may be a secret typed at dispatch.
      if (now === expected.before && now !== expected.value)
        failures.push(
          `the text field ${expected.ref} still reads ${
            now ? `"${now.slice(0, 64)}"` : "empty"
          }: the app did not take the value; invoke the field and type the text instead`,
        );
    }
  }
  return failures;
}

/** Why a batch stops before a press or key that could submit what a
 * set_value step wrote, when CUA could not confirm the app took that value. */
export function uncommittedWrite(value: string, commit: ValueCommit): string {
  return commit === "not_committed"
    ? `the app did not keep ${value}: its edit could not be ended, or the app replaced the value when it did; observe the window before setting it again`
    : `nothing shows the app took ${value} beyond the field reading it back; check what the app shows before setting it again`;
}

/** The failure of one action that set a value CUA could not confirm its app
 * took: dispatched, its outcome unknown. */
export function uncommittedSet(
  command: ComputerBackendActionCommand,
  commit: ValueCommit,
  after: ComputerBackendObservation | null,
): ComputerBackendError {
  const ref =
    command.action.type === "semantic" && command.action.locator.kind === "ref"
      ? command.action.locator.ref
      : undefined;
  return withReading(
    new ComputerBackendError(
      "driver_failed",
      `The value was written, but ${uncommittedWrite(ref ? `the value set on ${ref}` : "the value set", commit)}`,
      false,
      true,
    ),
    after,
  );
}

/** A dispatched action's failure with the reading taken after it, kept so the
 * caller sees the window without reading it again. */
export function withReading(
  error: ComputerBackendError,
  after: ComputerBackendObservation | null,
): ComputerBackendError {
  if (after) error.observation = after;
  return error;
}

/** Where a batch pauses midway: the end (exclusive) of each part of `steps`,
 * the last part ending with the batch. A part ends after a set_value step, or
 * a step whose write is checked (a text, number or date field, a checkbox or
 * switch), once a step follows that can submit the form or clear the field:
 * anything but another field's fill. The batch stops there when CUA reported
 * a value written in the part as not taken by its app. A part with a checked
 * write is also read (`read`), and its writes checked, before that step runs,
 * as inputFailures would not judge them after it; one without is not, so the
 * steps after it keep the tokens they were checked with. A part also ends
 * after each action with a set_value step when another action follows, unread,
 * so a value its app is not known to have taken stops the batch at that action
 * and the batch never runs past it to a later action. */
export function checkedParts(
  steps: readonly Operation[],
  actionOf: readonly number[],
): { end: number; read: boolean }[] {
  const parts: { end: number; read: boolean }[] = [];
  let checks = false;
  let writes = false;
  for (const [index, step] of steps.entries()) {
    if (step.expectText || step.expectDate || step.expectToggle) checks = true;
    if (step.name === "set_value") writes = true;
    const next = steps[index + 1];
    if ((checks || writes) && next && next.name !== "set_value" && next.fillsField !== true) {
      parts.push({ end: index + 1, read: checks });
      checks = false;
      writes = false;
    } else if (writes && next && actionOf[index + 1] !== actionOf[index]) {
      // Its writes are judged by what CUA reported, so this pause reads
      // nothing; checked writes wait for the next read, or the batch's end.
      parts.push({ end: index + 1, read: false });
      writes = false;
    }
  }
  parts.push({ end: steps.length, read: false });
  return parts;
}
