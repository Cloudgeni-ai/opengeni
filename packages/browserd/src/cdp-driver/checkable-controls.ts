/** Why check refuses a target that is no checkbox, switch or radio button,
 * and what does work on it. */
export const NOT_CHECKABLE_MESSAGE =
  "browser locator is not a checkbox, switch or radio button; to toggle something else, click it and then look at it";

/** Finds the checkable control a node stands for, as `checkable(this)`, and
 * reads a control's own state, as `stateOf(element)`. A control is a native
 * checkbox or radio (or an element with a boolean checked property), or an
 * element with an ARIA checkable role in its role list, any case. Its state
 * is true, false, or "mixed" for an indeterminate checkbox or aria-checked
 * "mixed" (any case); any other aria-checked counts as false. `kind` names
 * it for a person, and `disabled` is a native or aria-disabled refusal on it
 * or a box around it. A node stands for the control it is or is inside (the
 * box's text or icon), up to the nearest label: a label, or a node in one,
 * stands for the control its for= names, else for the one control it holds
 * (a component library's label that wraps a box drawn with an ARIA role, or
 * a hidden input), and only when a click on the label goes to that control.
 * A label holding more than one control, or none, stands for none. */
const CHECKABLE_HELPERS = `
  const checkableRoles = ["checkbox", "switch", "radio", "menuitemcheckbox", "menuitemradio"];
  const stateOf = (element) => {
    if (!(element instanceof Element)) return null;
    const disabled = element.matches(":disabled") || element.closest('[aria-disabled="true" i]') !== null;
    const roles = (element.getAttribute("role") || "").trim().toLowerCase().split(/\\s+/);
    const role = roles.find((candidate) => checkableRoles.includes(candidate));
    if (element instanceof HTMLInputElement) {
      if (element.type !== "checkbox" && element.type !== "radio") return null;
      const radio = element.type === "radio";
      return {
        checked: !radio && element.indeterminate ? "mixed" : element.checked,
        radio,
        kind: radio ? "radio button" : role === "switch" ? "switch" : "checkbox",
        disabled,
      };
    }
    if (typeof element.checked === "boolean") {
      const radio = element.getAttribute("type") === "radio";
      return {
        checked: element.indeterminate === true ? "mixed" : element.checked,
        radio,
        kind: radio ? "radio button" : role === "switch" ? "switch" : "checkbox",
        disabled,
      };
    }
    if (!role) return null;
    const value = (element.getAttribute("aria-checked") || "").trim().toLowerCase();
    const radio = role === "radio" || role === "menuitemradio";
    return {
      checked: value === "true" ? true : value === "mixed" && !radio ? "mixed" : false,
      radio,
      kind: radio ? "radio button" : role === "switch" ? "switch" : "checkbox",
      disabled,
    };
  };
  const labelControl = (label) => {
    if (label.hasAttribute("for")) return label.control && stateOf(label.control) ? label.control : null;
    const held = Array.from(label.querySelectorAll("*")).filter(
      (element) => stateOf(element) && !element.closest('[aria-hidden="true"]'),
    );
    if (held.length !== 1) return null;
    // A click on the label goes to its first form control; one that is not
    // the box would take it.
    return !label.control || label.control === held[0] ? held[0] : null;
  };
  const checkable = (node) => {
    const start = node instanceof Element ? node : node && node.parentElement;
    if (!(start instanceof Element)) return null;
    for (let element = start; element; element = element.parentElement) {
      if (stateOf(element)) return element;
      if (element instanceof HTMLInputElement) return null;
      if (element instanceof HTMLLabelElement) return labelControl(element);
    }
    return null;
  };`;

/** The state of the checkable control a node stands for (see
 * CHECKABLE_HELPERS), or null for anything else. `radio` marks a control
 * that is turned off only by choosing another option, and `connected`
 * whether the page still shows it rather than one it put in its place. */
export const CHECKED_FUNCTION = `function() {${CHECKABLE_HELPERS}
  const element = checkable(this);
  const state = element && stateOf(element);
  return state ? { ...state, connected: element.isConnected } : null;
}`;

/** The checkable control a node stands for (see CHECKABLE_HELPERS), or null. */
export const CHECKABLE_FUNCTION = `function() {${CHECKABLE_HELPERS}
  return checkable(this);
}`;

/** Where check clicks for the control a node stands for (see
 * CHECKABLE_HELPERS), or null: the control itself, unless it is a native
 * input a person cannot see or reach (not rendered, hidden, clipped to
 * nothing, or placed off the page where no scroll reaches it, as a box a
 * label draws instead), which is clicked through its label as a person does:
 * at the located part of the label, else at a label on the page. */
export const CHECK_CLICK_FUNCTION = `function() {${CHECKABLE_HELPERS}
  const control = checkable(this);
  if (!control) return null;
  if (!(control instanceof HTMLInputElement) || !control.labels) return control;
  const style = getComputedStyle(control);
  const box = control.getBoundingClientRect();
  const offPage = box.right + window.scrollX <= 0 || box.bottom + window.scrollY <= 0;
  const reachable = control.getClientRects().length > 0 && style.visibility === "visible" &&
    box.width > 1 && box.height > 1 && (style.clip === "auto" || style.clip === "") &&
    style.clipPath === "none" && !offPage;
  if (reachable) return control;
  const start = this instanceof Element ? this : this.parentElement;
  const labels = Array.from(control.labels);
  const own = labels.find((label) => label.contains(start));
  if (own) return start === control ? own : start;
  return labels.find((label) => label.getClientRects().length > 0 &&
    getComputedStyle(label).visibility === "visible") || control;
}`;

/** For a native input in view, what of its own label is on top of it at its
 * center (a box the label draws over it), or null when the input itself, or
 * anything not in one of its labels, is there. */
export const CHECK_COVERING_LABEL_FUNCTION = `function() {
  if (!(this instanceof HTMLInputElement) || !this.labels || this.labels.length === 0) return null;
  const box = this.getBoundingClientRect();
  if (box.width <= 0 || box.height <= 0) return null;
  const root = this.getRootNode();
  const hit = (typeof root.elementFromPoint === "function" ? root : document).elementFromPoint(
    box.left + box.width / 2, box.top + box.height / 2);
  if (!hit || hit === this || this.contains(hit)) return null;
  return Array.from(this.labels).some((label) => label.contains(hit)) ? hit : null;
}`;

/** Whether a form control takes no pointer input itself (pointer-events:
 * none) but has a label that does. A disabled control keeps its refusal. */
export const POINTER_LABELLED_FUNCTION = `function() {
  return this instanceof HTMLElement && !!this.labels && this.labels.length > 0 &&
    !this.matches(":disabled") && getComputedStyle(this).pointerEvents === "none" &&
    Array.from(this.labels).some((label) => label.getClientRects().length > 0 && getComputedStyle(label).pointerEvents !== "none");
}`;

/** What inside a label takes a click on it instead of the label's control. */
const LABEL_INTERACTIVE_SELECTOR =
  'a[href], area[href], button, input, select, textarea, summary, iframe, object, embed, [contenteditable]:not([contenteditable="false"]), [tabindex]:not([tabindex="-1"]), [role=link], [role=button], [role=checkbox], [role=switch], [role=radio], [role=menuitem], [role=tab], [role=option], [role=combobox], [role=textbox], [role=slider]';

/** For a control that takes no pointer input, the part of its label a person
 * clicks instead, or null: the box the label draws over the control, else the
 * label itself, and only when a click at its center lands on the label's own
 * plain content. A link, button, field or other control inside the label
 * would take that click instead, so then there is none. Run with the control
 * in view. */
export const POINTER_LABEL_FUNCTION = `function() {
  if (!(this instanceof HTMLElement) || !this.labels) return null;
  const interactive = ${JSON.stringify(LABEL_INTERACTIVE_SELECTOR)};
  const center = (element) => {
    const box = element.getBoundingClientRect();
    return [box.left + box.width / 2, box.top + box.height / 2];
  };
  // What a click at the point reaches, when it is the label or plain content of it.
  const plainAt = (label, [x, y]) => {
    const root = label.getRootNode();
    const hit = (typeof root.elementFromPoint === "function" ? root : document).elementFromPoint(x, y);
    if (!hit || !label.contains(hit)) return null;
    for (let node = hit; node && node !== label; node = node.parentElement) {
      if (node.matches(interactive)) return null;
    }
    return hit;
  };
  for (const label of this.labels) {
    if (label.getClientRects().length === 0 || getComputedStyle(label).pointerEvents === "none") continue;
    const drawn = plainAt(label, center(this));
    for (const candidate of [drawn, label]) {
      const hit = candidate && plainAt(label, center(candidate));
      if (hit && candidate.contains(hit)) return candidate;
    }
  }
  return null;
}`;

/** Whether a click at the center of a part of a label (or the label) lands
 * on the label's own content rather than a link or other control in it.
 * Run with the part in view. */
export const CHECK_LABEL_SPOT_FUNCTION = `function() {
  const interactive = ${JSON.stringify(LABEL_INTERACTIVE_SELECTOR)};
  const part = this instanceof Element ? this : this.parentElement;
  const label = part && part.closest("label");
  if (!label) return false;
  const box = part.getBoundingClientRect();
  if (box.width <= 0 || box.height <= 0) return false;
  const root = part.getRootNode();
  const hit = (typeof root.elementFromPoint === "function" ? root : document).elementFromPoint(
    box.left + box.width / 2, box.top + box.height / 2);
  if (!hit || !label.contains(hit)) return false;
  for (let node = hit; node && node !== label; node = node.parentElement) {
    if (node.matches(interactive)) return false;
  }
  return true;
}`;
