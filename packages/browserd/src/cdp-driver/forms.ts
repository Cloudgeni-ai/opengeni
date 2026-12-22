import { isRecord } from "@opengeni/contracts/values";
import {
  InteractionDefiniteDriverError,
  InteractionOutcomeUnknownDriverError,
} from "@opengeni/interaction";
import { CdpProtocolError } from "../cdp";
import type { CdpAccessibilityEntry } from "../cdp-accessibility";
import {
  CHOOSE_DROPDOWN_OPTION_FUNCTION,
  DROPDOWN_OPTION_FUNCTION,
  POPUP_EXPANDED_FUNCTION,
  POPUP_OPTION_FUNCTION,
  POPUP_OPTION_WAIT_MS,
  optionList,
  sameOptionLabel,
  stringList,
} from "./dropdowns";
import {
  AFTER_KEY_EFFECTS_EXPRESSION,
  type KeyEventPacer,
  MODIFIER_KEYS,
  type ParsedKey,
  parseKey,
} from "./keys";
import { delay } from "./limits";
import {
  INSPECT_NATIVE_DATE_TIME_FILL_FUNCTION,
  NATIVE_DATE_TIME_FORMATS,
  SET_NATIVE_DATE_TIME_VALUE_FUNCTION,
} from "./native-date-time";
import { BrowserPointer } from "./pointer";
import {
  SET_RANGE_VALUE_FUNCTION,
  SLIDER_HORIZONTAL_KEYS,
  SLIDER_MAX_KEY_PRESSES,
  SLIDER_OPPOSITE_KEY,
  SLIDER_STATE_FUNCTION,
  SLIDER_VERTICAL_KEYS,
  type SliderState,
  sameSliderValue,
  sliderState,
} from "./sliders";
import { FILL_TARGET_FUNCTION, LIGHTPANDA_CLEAR_EDITABLE_FUNCTION } from "./text-input";
import type { TargetState } from "./types";

/** Keyboard input and form controls: text, dates, sliders, checkboxes and dropdowns. @internal */
export class BrowserForms extends BrowserPointer {
  /**
   * The options of a native dropdown (a single-choice select shown as a
   * button) have no box on the page: the browser draws its list itself, so a
   * pointer cannot reach them. A person who clicks one chooses it, so choose
   * it the same way the select action does. Returns false for any other
   * element, which is clicked as usual.
   */
  protected async chooseDropdownOption(
    state: TargetState,
    node: CdpAccessibilityEntry,
  ): Promise<boolean> {
    // Only an option, or an element a DOM locator found (its role is not
    // known), costs the extra read; every other click goes straight on.
    const synthetic = node.nodeId === "";
    if (
      node.backendDOMNodeId === null ||
      this.engine === "lightpanda" ||
      (!synthetic && !/option/iu.test(node.role))
    )
      return false;
    const option = await this.callOnNode(
      state,
      node.backendDOMNodeId,
      DROPDOWN_OPTION_FUNCTION,
      [],
    );
    if (!isRecord(option) || option.kind === "other") return false;
    if (option.kind === "unavailable") {
      throw new InteractionDefiniteDriverError(
        "invalid_action",
        "this option of a native dropdown is disabled or hidden and cannot be chosen",
      );
    }
    // As for a person: the option is chosen (the page sees input and change
    // only when that changes the value), and then the open list closes.
    if (option.kind === "choosable") {
      const chosen = await this.changeSelection(
        state,
        node.backendDOMNodeId,
        CHOOSE_DROPDOWN_OPTION_FUNCTION,
        [],
      );
      if (chosen !== true) {
        throw new InteractionDefiniteDriverError(
          "invalid_action",
          "this option of a native dropdown is disabled or hidden and cannot be chosen",
        );
      }
    }
    if (option.open === true) await this.closeDropdownList(state);
    return true;
  }

  /**
   * Runs a page function that changes a select's value and then dispatches
   * input and change, returning true, or returns false before any change.
   * The page's handlers run inside the call, and one of them may open a
   * JavaScript dialog that holds the call open, so the call counts as an
   * effect from the moment it is sent; only a false reply undoes that.
   */
  protected async changeSelection(
    state: TargetState,
    backendDOMNodeId: number | null,
    functionDeclaration: string,
    args: Array<{ value?: unknown }>,
  ): Promise<unknown> {
    const effectsBefore = state.actionEffectCount;
    const result = await this.callOnNode(state, backendDOMNodeId, functionDeclaration, args, {
      potentialEffect: true,
    });
    if (result !== true) state.actionEffectCount = effectsBefore;
    return result;
  }

  /**
   * Closes the list a native dropdown shows while it is open. The browser
   * draws that list itself and gives it the keyboard, so an Escape key press
   * closes it and the list consumes it. Only the press is sent: the release
   * would arrive after the list closed and reach the page, and a person's
   * choice makes no key events at all. Nor is there a blur or focus on the
   * select, which keeps its focus. Best effort: a list that stays open
   * changes nothing about the choice already made.
   */
  private async closeDropdownList(state: TargetState): Promise<void> {
    await this.sendActionTarget(state, "Input.dispatchKeyEvent", {
      type: "rawKeyDown",
      key: "Escape",
      code: "Escape",
      windowsVirtualKeyCode: 27,
      nativeVirtualKeyCode: 27,
    });
  }

  protected async focusNode(state: TargetState, backendDOMNodeId: number | null): Promise<void> {
    if (backendDOMNodeId === null) {
      throw new InteractionDefiniteDriverError("invalid_action", "browser node cannot be focused");
    }
    if (this.engine === "lightpanda") {
      const focused = await this.callOnNode(
        state,
        backendDOMNodeId,
        "function () { this.focus(); return document.activeElement === this; }",
        [],
      );
      if (focused !== true) {
        throw new InteractionDefiniteDriverError(
          "invalid_action",
          "browser node cannot be focused",
        );
      }
      return;
    }
    const effectsBeforeFocus = state.actionEffectCount;
    try {
      if (state.nodeRoute) {
        state.actionEffectCount += 1;
        await this.focusFrameOwners(state, state.nodeRoute);
      }
      await this.sendActionTarget(state, "DOM.focus", {
        backendNodeId: backendDOMNodeId,
      });
    } catch (error) {
      // Chromium validates the node (an Element that can take focus) before
      // moving focus, so a protocol refusal changed nothing. Report it as a
      // definite refusal instead of letting it surface as an unknown outcome.
      if (error instanceof CdpProtocolError && error.method === "DOM.focus") {
        state.actionEffectCount = effectsBeforeFocus;
        throw new InteractionDefiniteDriverError(
          "invalid_action",
          "browser node cannot be focused",
        );
      }
      throw error;
    }
  }

  /**
   * Native date, time, month, week and datetime-local inputs render their
   * editable parts as spin buttons inside a user-agent shadow root, and they
   * ignore text insertion. Select-all plus Backspace would only clear the
   * focused part. Fill such a control, or any of its parts, by setting the
   * host input's value in the input's own format, the way a date picker
   * commits a choice. Returns false for every other element so the ordinary
   * text path still applies.
   */
  protected async fillNativeDateTimeInput(
    state: TargetState,
    backendDOMNodeId: number | null,
    value: string,
  ): Promise<boolean> {
    const inspected = await this.callOnNode(
      state,
      backendDOMNodeId,
      INSPECT_NATIVE_DATE_TIME_FILL_FUNCTION,
      [{ value }],
    );
    if (!isRecord(inspected) || inspected.kind === "other") return false;
    const type = typeof inspected.type === "string" ? inspected.type : "date";
    if (inspected.kind === "not_editable") {
      throw new InteractionDefiniteDriverError(
        "invalid_action",
        `browser ${type} input is disabled or read-only`,
      );
    }
    if (inspected.kind === "invalid_value") {
      const part = inspected.part === true ? "this field is one part of a native " : "a native ";
      throw new InteractionDefiniteDriverError(
        "invalid_action",
        `${part}${type} input; fill the whole input with a value in its format (${NATIVE_DATE_TIME_FORMATS[type] ?? "its value format"}), or an empty string to clear it`,
      );
    }
    const retained = await this.callOnNode(
      state,
      backendDOMNodeId,
      SET_NATIVE_DATE_TIME_VALUE_FUNCTION,
      [{ value }],
      { potentialEffect: true },
    );
    if (retained !== true) {
      throw new InteractionOutcomeUnknownDriverError(
        "outcome_unknown",
        `browser set the ${type} input's value but the page did not keep it; check the current page before continuing`,
      );
    }
    return true;
  }

  /**
   * Sets a slider to a number. A native range input takes the value
   * directly, the way dragging its handle commits one. A custom slider
   * (role slider) only moves the way its page lets a person move it, so press
   * the arrow keys toward the value, reading its aria-valuenow after each
   * press. Returns false for every other element.
   */
  protected async fillSlider(
    state: TargetState,
    backendDOMNodeId: number | null,
    value: string,
  ): Promise<boolean> {
    if (backendDOMNodeId === null) return false;
    const target = value.trim() === "" ? Number.NaN : Number(value.trim());
    const read = async (): Promise<SliderState | null> =>
      sliderState(
        await this.callOnNode(state, backendDOMNodeId, SLIDER_STATE_FUNCTION, [
          { value: Number.isFinite(target) ? target : null },
        ]),
      );
    const initial = await read();
    if (initial === null) return false;
    if (initial.disabled) {
      throw new InteractionDefiniteDriverError("invalid_action", "this slider is disabled");
    }
    const range = `${initial.min ?? "its minimum"} to ${initial.max ?? "its maximum"}`;
    if (
      !Number.isFinite(target) ||
      (initial.min !== null && target < initial.min) ||
      (initial.max !== null && target > initial.max)
    ) {
      throw new InteractionDefiniteDriverError(
        "invalid_action",
        `this slider takes a number from ${range}; it is at ${initial.value ?? "an unknown value"}`,
      );
    }
    if (initial.kind === "range") {
      if (initial.nearest !== null && initial.nearest !== target) {
        throw new InteractionDefiniteDriverError(
          "invalid_action",
          `this slider moves in steps; the nearest value it takes is ${initial.nearest}`,
        );
      }
      const result = await this.callOnNode(
        state,
        backendDOMNodeId,
        SET_RANGE_VALUE_FUNCTION,
        [{ value: target }],
        { potentialEffect: true },
      );
      if (!isRecord(result) || result.kind !== "set") {
        if (isRecord(result) && result.kind === "disabled") {
          throw new InteractionDefiniteDriverError("invalid_action", "this slider is disabled");
        }
        throw new InteractionOutcomeUnknownDriverError(
          "outcome_unknown",
          "browser set the slider's value but the page did not keep it; check the current page before continuing",
        );
      }
      return true;
    }
    if (initial.value === null) {
      throw new InteractionDefiniteDriverError(
        "invalid_action",
        "this slider does not report its value; drag its handle or press its keys and check the page",
      );
    }
    if (sameSliderValue(initial.value, target)) return true;
    await this.focusNode(state, backendDOMNodeId);
    let current = initial.value;
    let presses = 0;
    const press = async (key: string): Promise<number | null> => {
      presses += 1;
      await this.pressKey(state, this.parseActionKey(key));
      let next = (await read())?.value ?? null;
      if (next !== null && sameSliderValue(next, current)) {
        await this.evaluateAction(state, AFTER_KEY_EFFECTS_EXPRESSION);
        next = (await read())?.value ?? null;
      }
      return next !== null && sameSliderValue(next, current) ? null : next;
    };
    // Which arrow raises the value depends on the slider: a vertical one may
    // listen only for up and down, and a right-to-left one lowers with the
    // right arrow. Learn it from the first press that moves the slider.
    const [primary, secondary] = initial.vertical
      ? [SLIDER_VERTICAL_KEYS, SLIDER_HORIZONTAL_KEYS]
      : [SLIDER_HORIZONTAL_KEYS, SLIDER_VERTICAL_KEYS];
    let keys: { raise: string; lower: string } | null = null;
    while (!sameSliderValue(current, target)) {
      if (presses >= SLIDER_MAX_KEY_PRESSES) {
        throw new InteractionOutcomeUnknownDriverError(
          "outcome_unknown",
          `the slider moved from ${initial.value} to ${current} in ${presses} arrow key presses without reaching ${target}; drag its handle the rest of the way`,
        );
      }
      const up = current < target;
      let next: number | null = null;
      if (keys === null) {
        const candidates = up
          ? [primary.raise, secondary.raise, primary.lower]
          : [primary.lower, secondary.lower, primary.raise];
        for (const key of candidates) {
          next = await press(key);
          if (next === null) continue;
          const opposite = SLIDER_OPPOSITE_KEY[key] ?? key;
          keys = next > current ? { raise: key, lower: opposite } : { raise: opposite, lower: key };
          break;
        }
        if (next === null) {
          throw new InteractionOutcomeUnknownDriverError(
            "outcome_unknown",
            `this slider did not move when its arrow keys were pressed (it is at ${current}); drag its handle or click its track instead`,
          );
        }
        // A first press the wrong way only taught which key is which.
        if (up ? next < current : next > current) {
          current = next;
          continue;
        }
      } else {
        next = await press(up ? keys.raise : keys.lower);
        if (next === null) {
          throw new InteractionOutcomeUnknownDriverError(
            "outcome_unknown",
            `this slider did not move when its arrow key was pressed (it is at ${current}); drag its handle or click its track instead`,
          );
        }
        if (up ? next < current : next > current) {
          throw new InteractionOutcomeUnknownDriverError(
            "outcome_unknown",
            `this slider moved away from ${target} when its arrow keys were pressed; it is now at ${next}`,
          );
        }
      }
      if (!sameSliderValue(next, target) && (up ? next > target : next < target)) {
        throw new InteractionOutcomeUnknownDriverError(
          "outcome_unknown",
          `this slider moves in steps of ${Number(Math.abs(next - current).toPrecision(12))} and cannot be set to ${target}; it is now at ${next}`,
        );
      }
      current = next;
    }
    return true;
  }

  /**
   * Fill replaces the text of an editable field. Refuse any other element
   * before focusing or typing, with the action that does work on it: typing
   * into a select or a custom combobox would at best do nothing and at worst
   * pick an option through type-ahead, leaving an unknown outcome.
   */
  protected async assertFillableTarget(
    state: TargetState,
    backendDOMNodeId: number | null,
  ): Promise<void> {
    if (backendDOMNodeId === null) {
      throw new InteractionDefiniteDriverError(
        "invalid_action",
        "browser fill needs a text input, textarea or editable element",
      );
    }
    const inspected = await this.callOnNode(state, backendDOMNodeId, FILL_TARGET_FUNCTION, []);
    if (!isRecord(inspected) || inspected.kind === "editable") return;
    const role = typeof inspected.role === "string" && inspected.role ? inspected.role : "element";
    const type = typeof inspected.type === "string" ? inspected.type : "";
    const message =
      inspected.kind === "read_only"
        ? "browser fill target is disabled or read-only"
        : inspected.kind === "select"
          ? "this is a native select, not a text field; use the select action with the option's value or label"
          : inspected.kind === "input"
            ? `this is a ${type} input, not a text field; use ${
                type === "checkbox" || type === "radio"
                  ? "check"
                  : type === "file"
                    ? "upload"
                    : "click"
              } instead`
            : inspected.kind === "popup"
              ? `this ${role} is not a text field; use the select action with the option's label`
              : `browser fill needs a text input, textarea or editable element, and this ${role} is not one`;
    throw new InteractionDefiniteDriverError("invalid_action", message);
  }

  /**
   * Chooses options of a custom combobox, listbox or listbox button by their
   * visible label, as a person would: open the popup when the option is not
   * showing, then click the option. A popup already in the document that has
   * no such option is refused before any input.
   */
  protected async selectPopupOptions(
    state: TargetState,
    node: CdpAccessibilityEntry,
    inspected: Readonly<Record<string, unknown>>,
    values: readonly string[],
  ): Promise<void> {
    const role = typeof inspected.role === "string" ? inspected.role : "combobox";
    if (inspected.disabled === true) {
      throw new InteractionDefiniteDriverError("invalid_action", `this ${role} is disabled`);
    }
    if (values.length > 1 && inspected.multiple !== true) {
      throw new InteractionDefiniteDriverError(
        "invalid_action",
        `this ${role} takes one option; pass a single value`,
      );
    }
    const listed = stringList(inspected.options);
    if (listed.length > 0) {
      const missing = values.find(
        (value) => !listed.some((label) => sameOptionLabel(label, value)),
      );
      if (missing !== undefined) {
        throw new InteractionDefiniteDriverError(
          "invalid_action",
          `this ${role} has no option labeled ${JSON.stringify(missing)}; its options are ${optionList(listed)}`,
        );
      }
    }
    const frameId = node.frameId ?? state.frame.id;
    for (const value of values) {
      let option = await this.popupOptionNode(state, node.backendDOMNodeId, value);
      if (
        option === null &&
        role !== "listbox" &&
        (await this.callOnNode(state, node.backendDOMNodeId, POPUP_EXPANDED_FUNCTION, [])) !== true
      ) {
        await this.clickNode(state, node.backendDOMNodeId, "left", 1, frameId);
        const deadline = Date.now() + POPUP_OPTION_WAIT_MS;
        while (option === null && Date.now() < deadline) {
          await delay(50);
          option = await this.popupOptionNode(state, node.backendDOMNodeId, value);
        }
      }
      if (option === null) {
        const showing = stringList(
          await this.callOnNode(state, node.backendDOMNodeId, POPUP_OPTION_FUNCTION, [
            { value: null },
          ]),
        );
        throw new InteractionDefiniteDriverError(
          "invalid_action",
          showing.length > 0
            ? `no option labeled ${JSON.stringify(value)} is showing; the showing options are ${optionList(showing)}`
            : `no option labeled ${JSON.stringify(value)} appeared after opening this ${role}; if it filters as you type, type part of the label first, then select`,
        );
      }
      await this.clickNode(state, option, "left", 1, frameId);
    }
  }

  /** The showing option of a popup control whose label matches, or null. */
  private async popupOptionNode(
    state: TargetState,
    backendDOMNodeId: number | null,
    label: string,
  ): Promise<number | null> {
    return await this.relatedNode(state, backendDOMNodeId, POPUP_OPTION_FUNCTION, [
      { value: label },
    ]);
  }

  /** A control's checked state as the accessibility tree gives it, for one
   * whose role and state the page sets where its markup does not show them
   * (a custom element's own role and state); null when the tree has no
   * checkbox, switch or radio button for the node. A checkbox or switch can
   * be "mixed". `connected` is false for a node the page removed. */
  protected async accessibleCheckedState(
    state: TargetState,
    backendDOMNodeId: number | null,
  ): Promise<{
    checked?: boolean | "mixed";
    radio?: boolean;
    kind?: string;
    disabled?: boolean;
    connected: boolean;
  } | null> {
    if (backendDOMNodeId === null) return null;
    const connected = await this.callOnNode(
      state,
      backendDOMNodeId,
      "function() { return this.isConnected; }",
      [],
    ).catch(() => null);
    if (connected === false) return { connected: false };
    if (connected !== true) return null;
    const response = await this.sendTarget<{ nodes?: unknown }>(
      state,
      "Accessibility.getPartialAXTree",
      { backendNodeId: backendDOMNodeId, fetchRelatives: false },
    ).catch(() => null);
    const node = Array.isArray(response?.nodes)
      ? response.nodes.find(
          (candidate: unknown) =>
            isRecord(candidate) &&
            candidate.backendDOMNodeId === backendDOMNodeId &&
            candidate.ignored !== true,
        )
      : undefined;
    if (!isRecord(node) || !isRecord(node.role)) return null;
    const role = String(node.role.value);
    if (!["checkbox", "switch", "radio", "menuitemcheckbox", "menuitemradio"].includes(role)) {
      return null;
    }
    const property = (name: string): unknown => {
      const found = Array.isArray(node.properties)
        ? node.properties.find(
            (candidate: unknown) => isRecord(candidate) && candidate.name === name,
          )
        : undefined;
      return isRecord(found) && isRecord(found.value) ? found.value.value : undefined;
    };
    const value = property("checked");
    const radio = role === "radio" || role === "menuitemradio";
    return {
      checked:
        value === true || value === "true" ? true : value === "mixed" && !radio ? "mixed" : false,
      radio,
      kind: radio ? "radio button" : role === "switch" ? "switch" : "checkbox",
      disabled: property("disabled") === true,
      connected: true,
    };
  }

  /** Select a focused field's text for a fill. A value replaces the selection
   * in one edit, as typing over selected text does; deleting it first would
   * leave the field empty for a moment, and a field that refills itself when
   * empty (a quantity that falls back to 1) would keep that text in front of
   * the value. Only an empty fill deletes the selection. */
  protected async selectFieldText(
    state: TargetState,
    backendDOMNodeId: number | null,
    deleteSelection: boolean,
  ): Promise<void> {
    if (this.engine === "lightpanda") {
      // Pinned Lightpanda ignores rawKeyDown and has no select-all/backspace
      // editing defaults. Clear through the native setter, then let insertText
      // emit the native input event (also for an empty replacement). Bypassing
      // framework-owned setters preserves controlled-input change tracking.
      const cleared = await this.callOnNode(
        state,
        backendDOMNodeId,
        LIGHTPANDA_CLEAR_EDITABLE_FUNCTION,
        [],
      );
      if (cleared !== true) {
        throw new InteractionDefiniteDriverError(
          "invalid_action",
          "Lightpanda fill requires an editable text input or textarea",
        );
      }
      return;
    }
    const meta = /Macintosh|Mac OS/u.test(this.userAgent);
    const modifiers = meta ? 4 : 2;
    await this.sendActionTarget(state, "Input.dispatchKeyEvent", {
      type: "rawKeyDown",
      key: "a",
      code: "KeyA",
      modifiers,
      windowsVirtualKeyCode: 65,
      // macOS Chromium does not derive native editing commands from CDP's
      // synthetic Command+A event. Without this, Backspace deletes one character.
      ...(meta ? { commands: ["selectAll"] } : {}),
    });
    await this.sendActionTarget(state, "Input.dispatchKeyEvent", {
      type: "keyUp",
      key: "a",
      code: "KeyA",
      modifiers,
      windowsVirtualKeyCode: 65,
    });
    if (!deleteSelection) return;
    await this.sendActionTarget(state, "Input.dispatchKeyEvent", {
      type: "rawKeyDown",
      key: "Backspace",
      code: "Backspace",
      windowsVirtualKeyCode: 8,
    });
    await this.sendActionTarget(state, "Input.dispatchKeyEvent", {
      type: "keyUp",
      key: "Backspace",
      code: "Backspace",
      windowsVirtualKeyCode: 8,
    });
  }

  protected parseActionKey(input: string): ParsedKey {
    return parseKey(input, /Macintosh|Mac OS/u.test(this.userAgent));
  }

  protected async pressKey(
    state: TargetState,
    key: ParsedKey,
    pace: KeyEventPacer = (send) => send(),
  ): Promise<void> {
    // Each modifier goes down as its own key first and comes up last, as a
    // person presses it: pages that track physical keys (remote-desktop
    // viewers sending scancodes) only see a modifier that was pressed. pace
    // spaces each event from the previous one; a release after a failure is
    // not delayed.
    const modifiers = MODIFIER_KEYS.filter((modifier) => (key.modifiers & modifier.bit) !== 0);
    const pressed: (typeof MODIFIER_KEYS)[number][] = [];
    let held = 0;
    const keyUp = { type: "keyUp", key: key.key, code: key.code, modifiers: key.modifiers };
    const releaseModifier = (modifier: (typeof MODIFIER_KEYS)[number]) => {
      held &= ~modifier.bit;
      return this.sendActionTarget(state, "Input.dispatchKeyEvent", {
        type: "keyUp",
        key: modifier.key,
        code: modifier.code,
        modifiers: held,
        windowsVirtualKeyCode: modifier.keyCode,
        location: 1,
      });
    };
    let keyDown = false;
    try {
      for (const modifier of modifiers) {
        // Counted as down before it is sent: a send that fails may still
        // have reached the page.
        pressed.push(modifier);
        held |= modifier.bit;
        await pace(() =>
          this.sendActionTarget(state, "Input.dispatchKeyEvent", {
            type: "keyDown",
            key: modifier.key,
            code: modifier.code,
            modifiers: held,
            windowsVirtualKeyCode: modifier.keyCode,
            location: 1,
          }),
        );
      }
      keyDown = true;
      await pace(() =>
        this.sendActionTarget(state, "Input.dispatchKeyEvent", {
          type: "keyDown",
          key: key.key,
          code: key.code,
          modifiers: key.modifiers,
          windowsVirtualKeyCode: key.keyCode,
          ...(key.text ? { text: key.text, unmodifiedText: key.text } : {}),
          ...(/Macintosh|Mac OS/u.test(this.userAgent) && key.modifiers === 4 && key.code === "KeyA"
            ? { commands: ["selectAll"] }
            : {}),
        }),
      );
      await pace(() =>
        this.sendActionTarget(state, "Input.dispatchKeyEvent", {
          ...keyUp,
          windowsVirtualKeyCode: key.keyCode,
        }),
      );
      keyDown = false;
      while (pressed.length) {
        const modifier = pressed.pop()!;
        await pace(() => releaseModifier(modifier));
      }
    } catch (error) {
      // Release whatever may be down, so no key stays held on the page (a
      // remote desktop would keep Ctrl or Shift pressed), then report the
      // original failure.
      if (keyDown) {
        await this.sendActionTarget(state, "Input.dispatchKeyEvent", {
          ...keyUp,
          windowsVirtualKeyCode: key.keyCode,
        }).catch(() => undefined);
      }
      while (pressed.length) await releaseModifier(pressed.pop()!).catch(() => undefined);
      throw error;
    }
  }
}
