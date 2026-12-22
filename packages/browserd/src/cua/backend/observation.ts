import type { InteractionSemanticNodeValue } from "@opengeni/contracts";
import { createHash, randomUUID } from "node:crypto";
import {
  type ComputerBackendCaptureOptions,
  ComputerBackendError,
  type ComputerBackendFrame,
  type ComputerBackendObservation,
} from "../../computer-backend";
import {
  type DateSegment,
  dateFields,
  opensOnInvoke,
  projectElements,
  readWindowTitle,
  unindexedRows,
  unindexedTextByElement,
} from "../projection";
import { WindowState, callDesktop, walkIncompleteness } from "../wire";
import { captureFailureReason, captureReasons } from "./capture-failures";
import { READ_RETRY_DELAY_MS, RECENT_OBSERVATIONS } from "./named-steps";
import { documentTitle, progressSigns } from "./reading";
import type { Frame, Operation, Target } from "./types";
import { CuaWindows } from "./windows";

/** Reading a window: its elements, their stable references and its picture. @internal */
export class CuaObservation extends CuaWindows {
  capture(
    targetId: string,
    options?: ComputerBackendCaptureOptions,
  ): Promise<ComputerBackendFrame> {
    return this.run(() =>
      this.whileOnScreen(false, () =>
        this.readOnScreen(targetId, "picture", () => this.captureTarget(targetId, options)),
      ),
    );
  }
  captureStill(
    targetId: string,
    options: ComputerBackendCaptureOptions,
  ): Promise<ComputerBackendFrame> {
    return this.capture(targetId, options);
  }
  startCapture(targetId: string, _options: ComputerBackendCaptureOptions): Promise<void> {
    return this.run(async () => {
      await this.target(targetId);
    });
  }
  stopCapture(_targetId: string): Promise<void> {
    return this.run(async () => {});
  }

  /** The window's most recent frame: the pixels pointer input uses now. */
  protected latestFrame(targetId: string): Frame | undefined {
    return [...this.frames.values()].reverse().find((entry) => entry.targetId === targetId);
  }

  /** The window's most recent frame a caller has an image of, which an
   * observation names: the next pointer coordinates are in its pixels. The
   * capture an action takes is never named, though pointer input scales
   * into it, since nobody has seen it: a click sent on it with the pixels of
   * the screenshot last shown would land elsewhere when the two sizes differ. */
  private shownFrameId(targetId: string): string | null {
    return (
      [...this.frames.entries()]
        .reverse()
        .find(([, frame]) => frame.targetId === targetId && frame.shown)?.[0] ?? null
    );
  }

  /** A window that is not on screen (minimized, hidden, on another Space or
   * beyond every display) has neither pixels nor, often, controls CUA can
   * read, and CUA can take half a minute to find that out. A minimized window
   * or a hidden app's window is first brought back on screen, behind the
   * person's front window and without activating its app. Any other window
   * listed off screen is refused at once, and a failed read of a window that
   * left the screen since says so instead of reporting a driver failure. A
   * failed read of a window still listed on screen is tried once more a
   * moment later (CUA can fail the first read of a window that is changing
   * size, and read it at once afterwards); only a read was asked, so nothing
   * is sent twice. A second failure is refused as unsupported for this window
   * now, with what to do next: it is the window's state, not an outage, so
   * callers are shown the message instead of a generic "unavailable". */
  protected async readOnScreen<T>(
    targetId: string,
    reading: "elements" | "picture",
    read: () => Promise<T>,
  ): Promise<T> {
    const offScreen = () =>
      new ComputerBackendError(
        "unsupported",
        "This window is not on screen (it is on another Space, such as a full-screen app, or otherwise not shown), so it can be neither captured nor read. Observe a window that is on screen instead.",
        false,
        false,
      );
    // Windows reads a window's elements wherever it is, but has a picture
    // only of a window it shows: not of a minimized one, nor of one it keeps
    // cloaked (on another virtual desktop, or a suspended app's old frame).
    const windowsHidden = (target: Target | undefined) =>
      reading === "picture" && this.identity.platform === "windows" && target?.parked === true;
    const notShown = () =>
      new ComputerBackendError(
        "unsupported",
        `${targetId} is minimized, or Windows is not showing it on this screen (it is on another virtual desktop, or its app is suspended), so it has no picture. Its elements can still be read and used with semantic actions. To see it, it has to be shown on screen again, for example by the person from the taskbar; then observe it again.`,
        false,
        false,
      );
    if (windowsHidden(await this.target(targetId))) {
      // The listing may predate the window coming back on screen.
      await this.discover();
      if (windowsHidden(await this.target(targetId))) throw notShown();
    }
    if (!(await this.target(targetId)).onScreen) {
      // The listing may predate the window coming back on screen.
      await this.discover();
      const target = await this.target(targetId);
      if (!target.onScreen && !(await this.restore(target))) throw offScreen();
    }
    try {
      return await read();
    } catch (error) {
      if (
        !(error instanceof ComputerBackendError) ||
        error.dispatched ||
        (error.code !== "driver_failed" && error.code !== "target_stale")
      )
        throw error;
      // The listing may predate the window leaving the screen.
      await this.discover().catch(() => undefined);
      const target = this.targetsById.get(targetId);
      if (!target)
        throw new ComputerBackendError(
          "target_not_found",
          "CUA window is no longer present",
          false,
          false,
        );
      if (!target.onScreen) throw offScreen();
      if (windowsHidden(target)) throw notShown();
      if (error.code !== "driver_failed") throw error;
      await new Promise((resolve) => setTimeout(resolve, READ_RETRY_DELAY_MS));
      try {
        return await read();
      } catch (again) {
        if (
          !(again instanceof ComputerBackendError) ||
          again.dispatched ||
          again.code !== "driver_failed"
        )
          throw again;
        const why = reading === "picture" ? captureReasons.get(again) : undefined;
        throw new ComputerBackendError(
          "unsupported",
          reading === "picture"
            ? `${targetId} is still open, but no usable picture of it could be taken, even when tried again a moment later${why ? ` (the screen capture reported: ${why})` : ""}, for example while a dialog sticks out past it. Its elements can still be read and used with semantic actions; observe it again for pixels once the dialog is closed.`
            : `${targetId} is still open, but it could not be read, even when tried again a moment later. Its app may be busy or changing the window: observe it once more in a few seconds, and if it still cannot be read, use another way the app offers or ask the person to finish it at the computer.`,
          // Not retryable: it was tried again already, and a frame stream
          // must not replace the helper for one window's failed read.
          false,
          false,
        );
      }
    }
  }

  /** A sheet has a window id of its own, but CUA reads its controls only
   * through the window it is attached to, as an AXSheet with the sheet's
   * bounds. Geometry cannot tell which window that is (or whether this is a
   * sheet at all), so read the windows it lies within and name a parent only
   * when exactly one of them shows it now. */
  protected async sheetError(target: Target): Promise<ComputerBackendError> {
    const inner = target.native.bounds!;
    const hosts = this.sheetHosts(target).slice(0, 4);
    const near = (a: number, b: number) => Math.abs(a - b) <= 2;
    const shown: Target[] = [];
    let unread = 0;
    for (const host of hosts) {
      const reading = await this.observeTarget(host.native.id).catch(() => null);
      if (!reading) unread += 1;
      if (
        reading?.roots.some(
          (node) =>
            node.role === "AXSheet" &&
            !!node.bounds &&
            near(node.bounds.x, inner.x) &&
            near(node.bounds.y, inner.y) &&
            near(node.bounds.width, inner.width) &&
            near(node.bounds.height, inner.height),
        )
      )
        shown.push(host);
    }
    const hostList = hosts.map((host) => host.native.id).join(", ");
    // Every window it lies within was read and none shows it: pointing at
    // them again would only lead back here.
    if (!shown.length && hosts.length && !unread)
      return new ComputerBackendError(
        "target_stale",
        `${target.native.id} cannot be read through accessibility, so its controls cannot be used from here: use another way the app offers, or ask the person to finish it at the computer`,
        false,
        false,
      );
    return new ComputerBackendError(
      "target_stale",
      shown.length === 1
        ? `${target.native.id} is a sheet attached to the window ${shown[0]!.native.id}, and its controls are read and used through that window: observe ${shown[0]!.native.id} and act on its refs`
        : `${target.native.id} cannot be read on its own. If it is a sheet or panel of another window of this app, its controls are in that window's observation: observe the window it belongs to (one of ${hostList}) and act on its refs`,
      false,
      false,
    );
  }

  protected async observeTarget(targetId: string): Promise<ComputerBackendObservation> {
    const target = await this.target(targetId);
    if (this.initialCapabilities.windowCapture && this.shownFrameId(targetId) === null)
      await this.captureTarget(targetId).catch((error: unknown) => {
        // A picture CUA cannot verify (a sheet's own window, or a window
        // whose sheet sticks out past it) leaves the elements readable: the
        // observation goes on without a frame, and the tree read below says
        // what else is wrong with the window.
        if (this.sheetHosts(target).length) return;
        if (
          error instanceof ComputerBackendError &&
          !error.dispatched &&
          error.code === "driver_failed"
        )
          return;
        throw error;
      });
    // Viewer polling must never retire a native CUA element-token snapshot.
    // Once native tools own observations, the legacy viewer receives geometry
    // and pixels only. The native result carries its exact tree unchanged.
    if (this.nativeObservations) {
      const observation: ComputerBackendObservation = {
        observationId: this.session + ":viewer",
        target: target.native,
        frameId: this.shownFrameId(targetId),
        roots: [],
        nodeCount: 0,
        readByNativeTools: true,
        focusedRef: null,
        changedRegions: [],
      };
      this.observations.set(targetId, observation);
      return observation;
    }
    const { data } = await callDesktop(this.runtime, "get_window_state", {
      ...this.args(target),
      include_screenshot: false,
      include_accessibility_tree: true,
      // Both: the elements carry tokens and frames; the Markdown tree also has
      // the unindexed text inside rows and cells, which the elements omit. CUA
      // returns only Markdown when tree_format is omitted, on every platform.
      tree_format: "both",
      // UIA answers ordinary windows (Notepad, the Run dialog) in about two
      // seconds; CUA's one-second default returned zero nodes for them.
      ...(this.identity.platform === "windows" ? { timeout_ms: 5_000 } : {}),
      max_elements: 2000,
      max_depth: 25,
    });
    const state = WindowState.parse(data);
    if (
      state.pid === target.pid &&
      state.window_id === target.windowId &&
      !state.snapshot_id &&
      String(data.degraded_reason ?? "").startsWith("ax_app_unresponsive")
    )
      return this.unansweredObservation(targetId, target, state);
    if (state.pid !== target.pid || state.window_id !== target.windowId || !state.snapshot_id) {
      if (
        this.sheetHosts(target).length &&
        String(data.degraded_reason ?? "").startsWith("ax_window_unresolved")
      ) {
        this.unreadableSheets.add(targetId);
        throw await this.sheetError(target);
      }
      // A window macOS lists on screen for its app, which accessibility does
      // not show (some system prompts and panels): its screenshot is still
      // what the person sees, so it is the reading, with no elements. A
      // locked screen hides every window from accessibility the same way, so
      // that is ruled out first (see assertOnScreen).
      if (
        this.identity.platform === "macos" &&
        state.pid === target.pid &&
        state.window_id === target.windowId &&
        !state.snapshot_id &&
        target.onScreen &&
        String(data.degraded_reason ?? "").startsWith("ax_window_unresolved")
      ) {
        await this.assertOnScreen(true);
        return this.axlessObservation(targetId, target);
      }
      throw new ComputerBackendError(
        "target_stale",
        `CUA observation did not bind the requested window (snapshot=${state.snapshot_id ?? "missing"}, reason=${data.degraded_reason ?? "none"})`,
        false,
        false,
      );
    }
    // It read, so it is no longer a sheet that cannot be.
    this.unreadableSheets.delete(targetId);
    this.axlessWindows.delete(targetId);
    const projected = projectElements(
      state.elements,
      this.identity.platform,
      unindexedTextByElement(state.tree_markdown, this.identity.platform),
      state.web_content_takes_press === true,
    );
    const shownTitle = readWindowTitle(state.elements, this.identity.platform);
    const document = documentTitle(shownTitle, target.native.title);
    const roots = this.stabilizeRefs(targetId, document, projected);
    // The rows folded into a field are its text, typed by the person.
    const refTokens = this.tokens.get(targetId);
    const fieldTokens = new Set(
      roots.filter((node) => node.actions.includes("set_value")).map((n) => refTokens?.get(n.ref)),
    );
    const fieldIndexes = new Set(
      state.elements
        .filter((element) => element.element_token && fieldTokens.has(element.element_token))
        .map((element) => element.element_index),
    );
    const signs = progressSigns(
      roots,
      unindexedRows(state.tree_markdown, this.identity.platform).filter(
        (row) => !fieldIndexes.has(row.owner),
      ),
    );
    this.openingTokens.delete(targetId);
    this.openingTokens.set(
      targetId,
      new Set(
        this.identity.platform === "macos"
          ? state.elements
              .filter((element) => element.element_token && opensOnInvoke(element))
              .map((element) => element.element_token!)
          : [],
      ),
    );
    while (this.openingTokens.size > 32)
      this.openingTokens.delete(this.openingTokens.keys().next().value!);
    this.ownLabels.delete(targetId);
    this.ownLabels.set(
      targetId,
      new Map(
        state.elements
          .filter((element) => element.element_token && element.label)
          .map((element) => [element.element_token!, element.label!]),
      ),
    );
    while (this.ownLabels.size > 32) this.ownLabels.delete(this.ownLabels.keys().next().value!);
    this.dateFieldTokens.delete(targetId);
    if (this.identity.platform === "macos") {
      const byIndex = new Map(state.elements.map((element) => [element.element_index, element]));
      const fields = new Map<string, DateSegment[]>();
      const parts = new Map<string, string[]>();
      const owners = new Map<string, string>();
      const pickers = new Set<string>();
      const dateFieldByIndex = new Map<number, string>();
      for (const [index, field] of dateFields(state.elements)) {
        const token = byIndex.get(index)!.element_token!;
        fields.set(token, field.segments);
        dateFieldByIndex.set(index, token);
        const partTokens = field.parts.map((part) => byIndex.get(part)?.element_token);
        for (const partToken of partTokens) if (partToken) owners.set(partToken, token);
        if (partTokens.every((partToken) => partToken !== undefined))
          parts.set(token, partTokens as string[]);
      }
      // Chrome shows a "Show date picker" button inside the field. Its menu
      // would bring the browser in front, so it is refused, as a <select> is.
      for (const element of state.elements) {
        const field =
          element.parent_index === undefined
            ? undefined
            : dateFieldByIndex.get(element.parent_index);
        if (field && element.role === "AXPopUpButton" && element.element_token) {
          owners.set(element.element_token, field);
          pickers.add(element.element_token);
        }
      }
      if (fields.size) this.dateFieldTokens.set(targetId, { fields, parts, owners, pickers });
      while (this.dateFieldTokens.size > 32)
        this.dateFieldTokens.delete(this.dateFieldTokens.keys().next().value!);
    }
    const incomplete = walkIncompleteness(state);
    const observation: ComputerBackendObservation = {
      observationId: `${this.session}:${state.snapshot_id}`,
      // Named as the reading shows the window: its listed title is the one it
      // had when the windows were last listed, the page before an action.
      target: {
        ...target.native,
        title: shownTitle ?? target.native.title,
        bounds: state.window_bounds ?? target.native.bounds,
        // Which window is in front is known only when windows are listed;
        // a reading after an action or a switch would show it stale.
        focused: false,
      },
      frameId: this.shownFrameId(targetId),
      roots,
      nodeCount: roots.length,
      ...(incomplete ? { incomplete } : {}),
      focusedRef: roots.find((node) => node.states.includes("focused"))?.ref ?? null,
      changedRegions: [],
    };
    this.observations.delete(targetId);
    this.observations.set(targetId, observation);
    this.progress.set(observation, signs);
    this.documents.set(observation, document);
    if (state.web_content_takes_press === true) this.webContentReadings.add(observation);
    while (this.observations.size > 32)
      this.observations.delete(this.observations.keys().next().value!);
    const recent = (this.recentObservations.get(targetId) ?? []).slice(-(RECENT_OBSERVATIONS - 1));
    this.recentObservations.delete(targetId);
    this.recentObservations.set(targetId, [...recent, observation]);
    while (this.recentObservations.size > 32)
      this.recentObservations.delete(this.recentObservations.keys().next().value!);
    return observation;
  }

  /** A reading the app did not answer in time (CUA's ax_app_unresponsive):
   * its main thread was busy, as while it shows a menu, so nothing was read.
   * That says nothing about the window, and CUA keeps its last snapshot, so
   * the refs of the last reading stay the ones actions resolve. The reading
   * itself lists no elements and says it stopped because the app answered
   * too slowly, beside the screenshot, instead of failing. It shows no
   * focused element, so keys are refused on it (see unansweredReadings). */
  private unansweredObservation(
    targetId: string,
    target: Target,
    state: ReturnType<typeof WindowState.parse>,
  ): ComputerBackendObservation {
    const observation: ComputerBackendObservation = {
      observationId: `${this.session}:unanswered:${randomUUID()}`,
      target: {
        ...target.native,
        bounds: state.window_bounds ?? target.native.bounds,
        focused: false,
      },
      frameId: this.shownFrameId(targetId),
      roots: [],
      nodeCount: 0,
      incomplete: {
        reason: "time_budget",
        unreadCount: Math.min(state.nodes_pending ?? 0, 1_000_000),
      },
      focusedRef: null,
      changedRegions: [],
    };
    const last = this.observations.get(targetId);
    // An action naming this reading acts on the last one's elements.
    const actedOn = last ? { ...last, observationId: observation.observationId } : observation;
    this.unansweredReadings.add(actedOn);
    if (last) {
      const signs = this.progress.get(last);
      if (signs) this.progress.set(actedOn, signs);
      const document = this.documents.get(last);
      if (document !== undefined) this.documents.set(actedOn, document);
    }
    this.observations.delete(targetId);
    this.observations.set(targetId, actedOn);
    const recent = (this.recentObservations.get(targetId) ?? []).slice(-(RECENT_OBSERVATIONS - 1));
    this.recentObservations.delete(targetId);
    this.recentObservations.set(targetId, [...recent, actedOn]);
    return observation;
  }

  /** A reading of a window accessibility does not show (see axlessWindows):
   * its screenshot and no elements, with nothing focused. Earlier readings'
   * refs are not carried over: none of them can be resolved in it. */
  private axlessObservation(targetId: string, target: Target): ComputerBackendObservation {
    const observation: ComputerBackendObservation = {
      observationId: `${this.session}:axless:${randomUUID()}`,
      target: { ...target.native, focused: false },
      frameId: this.shownFrameId(targetId),
      roots: [],
      nodeCount: 0,
      focusedRef: null,
      changedRegions: [],
    };
    this.axlessWindows.add(targetId);
    this.tokens.delete(targetId);
    this.observations.delete(targetId);
    this.observations.set(targetId, observation);
    this.recentObservations.delete(targetId);
    this.recentObservations.set(targetId, [observation]);
    return observation;
  }

  /** Gives each element of a fresh reading the ref it had in the window's
   * previous reading, so refs stay valid while their element stays and a
   * reading after an action differs from the one before only where the window
   * changed. An element keeps its ref when its role, name, description and
   * actions match. Elements alike in all of those keep theirs only when they
   * are as many as before, matched in order: one added or removed among them
   * could otherwise move a ref onto a neighbour. A window whose title changed
   * shows another document, where a button alike (Delete) acts on something
   * else, so none of its refs carry over. The title is the one each reading
   * shows (see documentTitle), so two readings of a page an action opened
   * compare alike. Every other element gets a new ref. CUA's token for each
   * ref is kept for the action that names it. */
  private stabilizeRefs(
    targetId: string,
    title: string,
    roots: InteractionSemanticNodeValue[],
  ): InteractionSemanticNodeValue[] {
    const last = this.recentObservations.get(targetId)?.at(-1);
    const previous = last && this.documents.get(last) === title ? last : undefined;
    const identity = (node: InteractionSemanticNodeValue) =>
      JSON.stringify([
        node.ref.startsWith("read-only:"),
        node.role,
        node.name ?? null,
        node.description ?? null,
        node.actions,
      ]);
    const earlier = new Map<string, string[]>();
    for (const node of previous?.roots ?? []) {
      const key = identity(node);
      earlier.set(key, [...(earlier.get(key) ?? []), node.ref]);
    }
    const current = new Map<string, number>();
    for (const node of roots) current.set(identity(node), (current.get(identity(node)) ?? 0) + 1);
    const tokens = new Map<string, string>();
    const used = new Map<string, number>();
    const stable = roots.map((node) => {
      const key = identity(node);
      const refs = earlier.get(key);
      const index = used.get(key) ?? 0;
      used.set(key, index + 1);
      const readOnly = node.ref.startsWith("read-only:");
      const ref =
        refs && refs.length === current.get(key)
          ? refs[index]!
          : `${readOnly ? "read-only:" : ""}e${++this.lastRef}`;
      if (!readOnly) tokens.set(ref, node.ref);
      return { ...node, ref };
    });
    this.tokens.delete(targetId);
    this.tokens.set(targetId, tokens);
    while (this.tokens.size > 32) this.tokens.delete(this.tokens.keys().next().value!);
    return stable;
  }

  /** CUA's token for a ref of the window's latest reading. */
  protected elementToken(targetId: string, ref: string): string {
    const token = this.tokens.get(targetId)?.get(ref);
    if (!token)
      throw new ComputerBackendError(
        "observation_stale",
        `CUA ref ${ref} is not in the latest observation of this window; observe it again`,
        false,
        false,
      );
    return token;
  }

  /** The web date or time field a part (ref) belongs to, from the window's
   * latest reading, or null when the ref is not such a part. */
  protected dateFieldOf(
    targetId: string,
    ref: string,
  ): {
    ref: string;
    name: string | undefined;
    segments: DateSegment[];
    picker: boolean;
  } | null {
    const known = this.dateFieldTokens.get(targetId);
    const token = this.tokens.get(targetId)?.get(ref);
    const fieldToken = token === undefined ? undefined : known?.owners.get(token);
    if (!known || fieldToken === undefined) return null;
    const fieldRef = [...(this.tokens.get(targetId) ?? [])].find(
      ([, candidate]) => candidate === fieldToken,
    )?.[0];
    if (!fieldRef) return null;
    const name = this.observations.get(targetId)?.roots.find((node) => node.ref === fieldRef)?.name;
    return {
      ref: fieldRef,
      name,
      segments: known.fields.get(fieldToken)!,
      picker: known.pickers.has(token!),
    };
  }

  /**
   * The input that fills a web date or time field: for each part, give it
   * the keyboard focus through accessibility and type its digits. Pressing
   * the field instead focuses no part while the browser is not the active
   * app, so its keys are dropped; and a browser moves on to the next part by
   * itself after some parts only, so each part is focused on its own. Typing
   * over a part replaces what it held, so a filled field is changed the same
   * way. Without a token for every part, the field is pressed and each part
   * reached from the first one with Left and Right.
   */
  protected dateFieldInput(
    args: Record<string, unknown>,
    token: string,
    parts: readonly string[] | undefined,
    texts: readonly string[],
  ): Operation[] {
    const delivery_mode = this.inputDelivery();
    const type = (text: string): Operation => ({
      name: "type_text",
      args: { ...args, text, delivery_mode },
      fillsField: true,
    });
    if (parts?.length === texts.length)
      return texts.flatMap((text, index): Operation[] => [
        {
          name: "click",
          args: {
            ...args,
            element_token: parts[index]!,
            action: "focus",
            delivery_mode: "background",
          },
          fillsField: true,
        },
        type(text),
      ]);
    const key = (name: "left" | "right"): Operation => ({
      name: "press_key",
      args: { ...args, key: name, modifiers: [], delivery_mode },
      fillsField: true,
    });
    const input: Operation[] = [
      {
        name: "click",
        args: { ...args, element_token: token, button: "left", delivery_mode: "background" },
        fillsField: true,
      },
    ];
    texts.forEach((text, index) => {
      if (texts.length > 1)
        for (let step = 0; step < texts.length - 1; step++) input.push(key("left"));
      for (let step = 0; step < index; step++) input.push(key("right"));
      input.push(type(text));
    });
    return input;
  }

  protected async captureTarget(
    targetId: string,
    options?: ComputerBackendCaptureOptions,
    actionCapture = false,
  ): Promise<ComputerBackendFrame> {
    const target = await this.target(targetId);
    const bounds = target.native.bounds!;
    // PNG is intentionally retained; do not claim a JPEG encoder or scale the
    // pixels after CUA has minted its coordinate-bound capture authority.
    const longEdge = options
      ? Math.max(
          1,
          Math.floor(
            Math.max(bounds.width, bounds.height) *
              Math.min(options.maxWidth / bounds.width, options.maxHeight / bounds.height),
          ),
        )
      : 0;
    const { data, result } = await callDesktop(this.runtime, "get_window_state", {
      ...this.args(target),
      include_accessibility_tree: false,
      include_screenshot: true,
      max_image_dimension: longEdge,
      ...(this.identity.platform !== "windows" && !actionCapture ? { display_only: true } : {}),
    });
    const state = WindowState.parse(data);
    const image = result.images[0];
    if (
      state.pid !== target.pid ||
      state.window_id !== target.windowId ||
      ((actionCapture || this.identity.platform === "windows") && !state.capture_id) ||
      (this.identity.platform !== "windows"
        ? state.screenshot_frame_valid !== true
        : state.screenshot_frame_valid === false || data.screenshot_error !== undefined) ||
      !state.screenshot_width ||
      !state.screenshot_height ||
      result.images.length !== 1 ||
      image?.mimeType !== "image/png" ||
      image.dataBase64.length > 90_000_000
    ) {
      const failure = new ComputerBackendError(
        "driver_failed",
        "CUA returned no exact window capture",
        false,
        false,
      );
      const why = captureFailureReason(data.screenshot_error);
      if (why) captureReasons.set(failure, why);
      throw failure;
    }
    if (
      options &&
      (state.screenshot_width > options.maxWidth || state.screenshot_height > options.maxHeight)
    )
      throw new ComputerBackendError(
        "driver_failed",
        "CUA capture exceeded requested dimensions",
        false,
        false,
      );
    const bytes = Buffer.from(image.dataBase64, "base64");
    if (
      bytes.length < 24 ||
      bytes.length > 64 * 1024 * 1024 ||
      bytes.readUInt32BE(0) !== 0x89504e47 ||
      bytes.readUInt32BE(16) !== state.screenshot_width ||
      bytes.readUInt32BE(20) !== state.screenshot_height
    )
      throw new ComputerBackendError(
        "driver_failed",
        "CUA capture dimensions did not match its image",
        false,
        false,
      );
    const frameId = `${this.session}:${state.capture_id ?? randomUUID()}`;
    this.frames.set(frameId, {
      targetId,
      width: state.screenshot_width,
      height: state.screenshot_height,
      windowWidth: state.window_bounds?.width ?? bounds.width,
      windowHeight: state.window_bounds?.height ?? bounds.height,
      shown: !actionCapture,
    });
    while (this.frames.size > 32) this.frames.delete(this.frames.keys().next().value!);
    return {
      frameId,
      targetId,
      targetGeneration: target.native.targetGeneration,
      width: state.screenshot_width,
      height: state.screenshot_height,
      mimeType: "image/png",
      sha256: createHash("sha256").update(bytes).digest("hex"),
      data: bytes,
    };
  }

  /** Pointer and keyboard delivery. Linux owns an isolated seat, so viewer
   * input may focus within it. macOS posts events to the target process
   * without raising it. Windows delivers through SendInput after briefly
   * fronting the window and restoring the previous foreground window:
   * background PostMessage input is silently dropped by Chromium, Electron,
   * WinUI and other common surfaces, which would leave ordinary clicks and
   * typing unreliable. Semantic UIA actions stay in the background everywhere. */
  protected inputDelivery(): "foreground" | "background" {
    return this.identity.platform === "macos" ? "background" : "foreground";
  }
}
