import type { ComputerNativeCallRequest, ComputerSessionCapabilities } from "@opengeni/contracts";
import { randomUUID } from "node:crypto";
import {
  ComputerBackendError,
  type ComputerBackendObservation,
  ComputerHelperStoppedError,
} from "../../computer-backend";
import type { DesktopInputLease } from "../desktop-input-lease";
import {
  type AgentInput,
  type PersonInputReader,
  reachesHidTimers,
  recentPersonInput,
} from "../macos-person-input";
import type { MacWindows } from "../macos-windows";
import { CuaNativeTools } from "../native-tools";
import type { DateSegment } from "../projection";
import type { WindowFronting } from "../windows-foreground";
import { type CuaDesktopRuntime, callDesktop } from "../wire";
import { readPermissions } from "./input-failures";
import { CONSOLE_UNAVAILABLE, consoleHeldByAnotherUser } from "./menu-bar";
import { nativePixelWindows } from "./pixel-windows";
import type { ProgressSigns } from "./reading";
import type { ClickedAt, Frame, Target } from "./types";

/** Every CUA action waits for the agent cursor to reach its target, and the
 * default timing makes each move take at least 600 ms. Keep the cursor visible
 * but quick, without a pause after each click. */
const CURSOR_MOTION = { timing: "fixed", glide_duration_ms: 150, dwell_after_click_ms: 0 };

/** The native driver's session: starting it, running calls in order and checking what it reports. @internal */
export class CuaNativeSession {
  readonly identity: { platform: "macos" | "windows" | "linux"; adapterId: string };
  readonly initialCapabilities: ComputerSessionCapabilities;
  protected readonly session = `opengeni-${randomUUID()}`;
  private readonly nativeSession = `opengeni-${randomUUID()}`;
  private nativeSessionStarted = false;
  private readonly cursorMotionSet = new Set<string>();
  protected readonly targetsById = new Map<string, Target>();
  protected readonly observations = new Map<string, ComputerBackendObservation>();
  /** The signs of work in progress each semantic reading shows (see
   * progressSigns), read from its elements and its Markdown rows. */
  protected readonly progress = new WeakMap<ComputerBackendObservation, ProgressSigns>();
  /** The title of the document each semantic reading shows (see
   * documentTitle). */
  protected readonly documents = new WeakMap<ComputerBackendObservation, string>();
  /** Recent semantic observations per window, newest last. A ref names the
   * observation the model read it from; an action that omits its fence is
   * checked against a fresh observation, which mints new refs, so the ref is
   * resolved in the observation it came from and CUA validates its token. */
  protected readonly recentObservations = new Map<string, ComputerBackendObservation[]>();
  /** Readings the app did not answer (see unansweredObservation). They show
   * no focused element, so keys are not sent on them. */
  protected readonly unansweredReadings = new WeakSet<ComputerBackendObservation>();
  /** Readings of a window whose app is Chromium-based (CUA's
   * web_content_takes_press): its page accessibility is built lazily. */
  protected readonly webContentReadings = new WeakSet<ComputerBackendObservation>();
  /** The processes of the Chromium-based apps whose first reading was
   * already read until it settled (see FIRST_READ_SETTLE_MAX_MS). */
  protected readonly settledWebApps = new Set<number>();
  /** CUA's element token behind each ref of a window's latest reading. CUA
   * accepts only the tokens of a window's latest snapshot; a ref outlives
   * readings for as long as its element stays (see stabilizeRefs). */
  protected readonly tokens = new Map<string, Map<string, string>>();
  /** Per window, the CUA tokens of its latest reading whose invoke opens the
   * element (AXOpen) instead of pressing it. */
  protected readonly openingTokens = new Map<string, Set<string>>();
  /** Per window, the web date and time fields of its latest reading: each
   * field's parts by its CUA token, the tokens of those parts in order, the
   * field each part (or its date picker button) belongs to, and those picker
   * buttons. */
  protected readonly dateFieldTokens = new Map<
    string,
    {
      fields: Map<string, DateSegment[]>;
      parts: Map<string, string[]>;
      owners: Map<string, string>;
      pickers: Set<string>;
    }
  >();
  /** Per window, the element's own label behind each CUA token of its latest
   * reading: what CUA's lookup by name matches. An observed name can instead
   * come from the element's text or drop Chrome's live memory figure. */
  protected readonly ownLabels = new Map<string, Map<string, string>>();
  protected lastRef = 0;
  protected readonly frames = new Map<string, Frame>();
  /** Per window, the point of a click that was its latest action, in the
   * screenshot pixels of the frame the click used (with that frame's size):
   * where typing goes next when the window's content is not in its
   * accessibility tree (see typeAtClick). Any other action forgets it, and
   * it lapses after CLICKED_POINT_MS. */
  protected readonly clickedPoints = new Map<string, ClickedAt & { at: number }>();
  private tail: Promise<unknown> = Promise.resolve();
  protected closing = false;
  private closePromise: Promise<void> | null = null;
  private pending = 0;
  private nativeTools: CuaNativeTools | null = null;
  protected nativeObservations = false;
  /** Windows (`pid:windowId`) that took pointer input through this backend
   * since the native tools last read them with a screenshot. Their native
   * pixels are refused until that read: CUA keeps each session's own frame
   * of a window, so its own check no longer sees this input. */
  protected readonly pointerSinceNativeRead = new Set<string>();
  /** Windows CUA could not read because they are sheets of another window. */
  protected readonly unreadableSheets = new Set<string>();
  /** macOS windows on screen whose latest reading found no accessibility
   * window for them (a system prompt or panel some helper processes show):
   * they are read from their screenshot alone (see axlessObservation). */
  protected readonly axlessWindows = new Set<string>();
  /** macOS windows on the current Space that their app never shows. A window
   * stays this way until it comes on screen or goes away. */
  protected readonly neverShown = new Set<string>();
  /** macOS windows named by their id that the listing of every app leaves
   * out, because they sit on a level above an app's working windows (a
   * sign-in or other dialog an app raises there). CUA reads any window by its
   * id, so they stay targets while their app lists them. */
  protected readonly namedWindows = new Set<string>();

  protected constructor(
    protected readonly runtime: CuaDesktopRuntime,
    permissions: { accessibility: boolean; screen_recording: boolean },
    platform: "macos" | "windows" | "linux",
    protected readonly parentPid: (pid: number) => number | null,
    actionBatches: boolean,
    protected readonly launchWindowWaitMs: number,
    protected readonly macWindows: MacWindows | null,
    private readonly frontWindow: WindowFronting | null,
    private readonly personInput: PersonInputReader | null,
    private readonly agentInput: AgentInput,
    protected readonly desktopInput: DesktopInputLease | null,
    private readonly cursorIdentity?: import("@opengeni/contracts").ComputerCursorIdentity,
  ) {
    this.identity = { platform, adapterId: `opengeni.cua.${platform}.v1` };
    this.initialCapabilities = {
      semanticObservation: permissions.accessibility,
      appDiscovery: true,
      // CUA launches apps in the background without taking focus.
      appLaunch: true,
      windowCapture: permissions.screen_recording,
      screenCapture: false,
      semanticActions: permissions.accessibility,
      pointerInput: permissions.accessibility && permissions.screen_recording,
      keyboardInput: permissions.accessibility,
      clipboard: false,
      backgroundActions: permissions.accessibility,
      backgroundInput: platform === "macos" && permissions.accessibility,
      // CUA runs a batch as one run_steps call where that call can stop at a
      // stale token (see dispatchBatch); elsewhere each action is its own.
      actionBatches,
      parallelApps: false,
      // Only macOS brings a window to the front (see dispatchFocus).
      targetFocus: platform === "macos" && permissions.accessibility,
    };
  }

  validateNative(request: ComputerNativeCallRequest): Promise<void> {
    return this.run(async () => {
      await this.assertOnScreen(true);
      this.nativeTools ??= new CuaNativeTools(
        this.runtime,
        this.nativeSession,
        this.identity.platform,
      );
      await this.nativeTools.validate(request);
    });
  }
  callNative(request: ComputerNativeCallRequest) {
    return this.run(async () => {
      // Native tools send input and read windows directly, so they are
      // checked in full before anything runs, like actions.
      await this.assertOnScreen(true);
      this.nativeTools ??= new CuaNativeTools(
        this.runtime,
        this.nativeSession,
        this.identity.platform,
      );
      await this.nativeTools.validate(request);
      const stale = nativePixelWindows(request.tool, request.arguments).find(({ pid, windowId }) =>
        [...this.pointerSinceNativeRead].some((window) =>
          windowId === undefined ? window.startsWith(`${pid}:`) : window === `${pid}:${windowId}`,
        ),
      );
      if (stale)
        throw new ComputerBackendError(
          "frame_stale",
          `This window took pointer input outside these tools since your last get_window_state of it, so pixels read before then are not used: call get_window_state(pid:${stale.pid}${stale.windowId === undefined ? "" : `, window_id:${stale.windowId}`}) and take x,y from its new screenshot`,
          false,
          false,
        );
      // CUA reclaims idle sessions independently of ComputerSession. Reassert
      // the same owned label before dispatch; active snapshots stay intact and
      // revived sessions reject their expired tokens through CUA's own checks.
      await this.startSession(this.nativeSession);
      this.nativeSessionStarted = true;
      this.nativeObservations = true;
      this.observations.clear();
      const { delivery_mode, window_id } = request.arguments as Record<string, unknown>;
      const fronted =
        typeof window_id === "number"
          ? await this.front(window_id, [{ name: request.tool, args: { delivery_mode } }])
          : null;
      try {
        // Input the person-input reading would also see is noted, so it is
        // not reported as a person's afterwards.
        const nativeTools = this.nativeTools;
        const receipt = reachesHidTimers(request.tool, request.arguments)
          ? await this.agentInput.around(() => nativeTools.call(request))
          : await nativeTools.call(request);
        const read = request.arguments as Record<string, unknown>;
        // A read with a screenshot to act on renews the pixels of the window
        // it names, or of every window of its pid when it names none (Linux
        // reads a pid's window without window_id).
        if (
          request.tool === "get_window_state" &&
          receipt.outcome === "completed" &&
          read.include_screenshot !== false &&
          read.display_only !== true &&
          typeof read.pid === "number"
        )
          for (const window of [...this.pointerSinceNativeRead])
            if (
              typeof read.window_id === "number"
                ? window === `${read.pid}:${read.window_id}`
                : window.startsWith(`${read.pid}:`)
            )
              this.pointerSinceNativeRead.delete(window);
        return receipt;
      } finally {
        await fronted?.giveBack();
      }
    });
  }

  capabilities(): Promise<ComputerSessionCapabilities> {
    return this.run(async () => {
      const permissions = await readPermissions(this.runtime, this.identity.platform);
      const macos = this.identity.platform === "macos";
      return {
        ...this.initialCapabilities,
        semanticObservation: permissions.accessibility,
        semanticActions: permissions.accessibility,
        keyboardInput: permissions.accessibility,
        backgroundActions: permissions.accessibility,
        backgroundInput: macos && permissions.accessibility,
        targetFocus: macos && permissions.accessibility,
        windowCapture: permissions.screen_recording,
        pointerInput: permissions.accessibility && permissions.screen_recording,
      };
    });
  }

  /** Whole seconds since a person used the keyboard, mouse or trackpad, when
   * that was within the last minute and clearly after any input agents sent
   * through this process that the same reading sees. A reading that fails
   * says nothing. */
  protected recentPersonInput(): number | undefined {
    try {
      if (!this.personInput) return undefined;
      return recentPersonInput(this.agentInput.personOnly(this.personInput()));
    } catch {
      return undefined;
    }
  }

  close(): Promise<void> {
    if (this.closePromise) return this.closePromise;
    this.closing = true;
    this.closePromise = this.tail.then(async () => {
      try {
        try {
          if (this.nativeSessionStarted)
            await callDesktop(this.runtime, "end_session", { session: this.nativeSession });
          await callDesktop(this.runtime, "end_session", { session: this.session });
        } catch (error) {
          // A worker that is gone took its sessions with it.
          if (!(error instanceof ComputerHelperStoppedError)) throw error;
        }
      } finally {
        this.observations.clear();
        this.frames.clear();
        this.targetsById.clear();
        await this.runtime.shutdown();
      }
    });
    return this.closePromise;
  }

  protected run<T>(operation: () => Promise<T>): Promise<T> {
    if (this.closing)
      return Promise.reject(
        new ComputerBackendError("unavailable", "CUA backend is closed", false, false),
      );
    if (this.pending >= 64)
      return Promise.reject(
        new ComputerBackendError("unavailable", "CUA backend queue is full", true, false),
      );
    this.pending++;
    const result = this.tail
      .then(async () => {
        const data = await this.startSession(this.session);
        if (data.revived === true) {
          this.observations.clear();
          this.frames.clear();
        }
        return await operation();
      })
      .finally(() => {
        this.pending--;
      });
    this.tail = result.catch(() => undefined);
    return result;
  }

  /** Refuses to present or touch this login session's windows while they
   * are not on the Mac's screen. macOS keeps listing them while the screen
   * is locked or another user's session is on it, but reads of them come
   * back empty and input never reaches them. The full check runs a native
   * helper that reads whose session is on the console; the quick one only
   * notices that this user does not own the console device, which is when
   * another session may be on screen. */
  protected async assertOnScreen(full: boolean): Promise<void> {
    if (!this.macWindows || (!full && !consoleHeldByAnotherUser())) return;
    // A check that cannot run never blocks the computer.
    const state = await this.macWindows.console().catch(() => "available" as const);
    if (state !== "available")
      throw new ComputerBackendError("machine_locked", CONSOLE_UNAVAILABLE[state], false, false);
  }

  /** Runs a read, or an action before its input is delivered. When it
   * fails, a locked screen or another user's session on it is the reason
   * given, not the empty read it caused. */
  protected async whileOnScreen<T>(full: boolean, operation: () => Promise<T>): Promise<T> {
    await this.assertOnScreen(full);
    try {
      return await operation();
    } catch (error) {
      if (
        !full &&
        (!(error instanceof ComputerBackendError) ||
          (!error.dispatched && error.code !== "machine_locked"))
      )
        await this.assertOnScreen(true);
      throw error;
    }
  }

  /** Start or reassert a CUA session, setting its cursor motion once per
   * session and again whenever CUA revives it with defaults. */
  protected async startSession(session: string): Promise<Record<string, unknown>> {
    const { data } = await callDesktop(this.runtime, "start_session", {
      session,
      cursor_identity: {
        label: this.cursorIdentity?.label ?? "Agent",
        ...(this.cursorIdentity?.avatarPng ? { avatar_png: this.cursorIdentity.avatarPng } : {}),
      },
    });
    if (data.revived === true || !this.cursorMotionSet.has(session)) {
      this.cursorMotionSet.add(session);
      // Cosmetic: a host without a cursor overlay must still act.
      await callDesktop(this.runtime, "set_agent_cursor_motion", {
        session,
        ...CURSOR_MOTION,
      }).catch(() => undefined);
    }
    return data;
  }

  /** Brings a minimized window or a hidden app's window back on screen.
   * Restoring takes effect at once, but the window server reports the window
   * on screen only a moment later, so the read that follows is trusted to
   * find it there and a failed read is checked against a fresh listing. */
  protected async restore(target: Target): Promise<boolean> {
    const bounds = target.native.bounds;
    if (!target.restorable || !this.macWindows || !bounds) return false;
    const before = await this.macWindows
      .restore({ processId: target.pid, title: target.title, bounds })
      .catch(() => null);
    if (before !== "minimized" && before !== "application_hidden") return false;
    target.onScreen = true;
    target.restorable = false;
    return true;
  }

  protected args(target: Target): Record<string, unknown> {
    return { pid: target.pid, window_id: target.windowId, session: this.session };
  }

  /** Foreground input holds the desktop's lease until it is given back, so
   * no other session's input or fronting comes in between.
   *
   * Windows sends foreground input to whichever window is in front, so the
   * window is brought there first, past a Start menu or Search left open,
   * and the input is refused, with none of it sent, while Windows keeps
   * another window in front. After keyboard input the foreground goes back to
   * the window that had it, as CUA does for input it fronts a window for.
   * After a click it deliberately stays with the clicked window, unlike CUA:
   * taking it away would close a menu or popup the click opened. */
  protected async front(
    windowId: number,
    steps: readonly { name: string; args: Record<string, unknown> }[],
  ): Promise<{ giveBack(): Promise<void> }> {
    if (!steps.some(inForeground)) return { giveBack: async () => {} };
    const release = this.desktopInput ? await this.desktopInput.acquire() : () => {};
    const releasing = { giveBack: async () => release() };
    try {
      if (!this.frontWindow) return releasing;
      const fronted = await this.frontWindow.front(windowId);
      if (!fronted.front)
        throw new ComputerBackendError(
          "unavailable",
          `Windows kept ${fronted.inFront} in front and would not bring this window forward, so none of this action's input was sent. Close or dismiss that window first, then try again`,
          false,
          false,
        );
      const frontWindow = this.frontWindow;
      const previous = fronted.previous;
      if (!previous || steps.some(clicks)) return releasing;
      return {
        giveBack: async () => {
          try {
            await frontWindow.giveBack(windowId, previous);
          } finally {
            release();
          }
        },
      };
    } catch (error) {
      release();
      throw error;
    }
  }
}

/** The CUA tools that click with the pointer. A window they clicked keeps the
 * foreground (see front). */
const CLICK_TOOLS = new Set(["click", "double_click", "right_click", "drag"]);

function clicks(step: { name: string; args: Record<string, unknown> }): boolean {
  return inForeground(step) && CLICK_TOOLS.has(step.name);
}

function inForeground(operation: { args: Record<string, unknown> }): boolean {
  return operation.args.delivery_mode === "foreground";
}
