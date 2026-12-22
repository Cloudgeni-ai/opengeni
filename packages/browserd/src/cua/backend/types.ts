import type { ComputerBackendTarget } from "../../computer-backend";
import type { DateSegment } from "../projection";

export type Target = {
  native: ComputerBackendTarget;
  pid: number;
  windowId: number;
  /** The window's own title and app, as CUA names them in its reports. */
  title: string;
  appName: string;
  /** False when CUA lists the window as not on screen. */
  onScreen: boolean;
  /** A macOS window that is minimized or whose app is hidden: reading it
   * first brings it back on screen, behind the person's front window. */
  restorable: boolean;
  /** A Windows window that is minimized: parked by Windows far off screen
   * until restored. A packaged app (Calculator, Settings) leaves its old
   * frame parked there while a launch shows it in a new one. */
  parked: boolean;
};

export type Frame = {
  targetId: string;
  width: number;
  height: number;
  windowWidth: number;
  windowHeight: number;
  /** False for the capture an action takes to send its input: no image of
   * it is returned, so no caller holds coordinates on it. */
  shown: boolean;
};

/** Where a pointer click landed, in the pixels of the frame it was aimed in. */
export type ClickedAt = { x: number; y: number; width: number; height: number };

export type Operation = {
  name:
    | "click"
    | "drag"
    | "scroll"
    | "set_value"
    | "type_text"
    | "press_key"
    | "hotkey"
    | "bring_to_front"
    | "invoke_menu";
  args: Record<string, unknown>;
  /** The value a date field must read once this step's input has run. */
  expectDate?: { ref: string; value: string; segments: readonly DateSegment[] };
  /** A text or number field's value before set_value wrote this one: a
   * field that still reads it afterwards did not take the write. A number
   * field (`numeric`) compares as numbers, and reading empty fails too. */
  expectText?: {
    ref: string;
    value: string;
    before: string;
    numeric?: "number field" | "slider";
  };
  /** This step only fills a field (a part of a date field's input), so it
   * cannot submit or clear another field. */
  fillsField?: true;
  /** The checked state a checkbox or switch this step presses must read
   * once the step has run. */
  expectToggle?: { ref: string; wanted: boolean };
  /** run_steps options of a step that names its element instead of carrying
   * a token: how long CUA waits for it, the check that holds first, and for
   * a checkbox or switch the checked state it is pressed into when it reads
   * the other one. */
  stepOptions?: { timeout_ms: number; wait_for: Record<string, unknown>; toggle_to?: boolean };
};
