/** Disabled natively (including inside a disabled fieldset) or with aria-disabled. */
export const NODE_DISABLED_FUNCTION = `function() {
  const element = this instanceof Element ? this : this.parentElement;
  if (!(element instanceof Element)) return false;
  return element.matches(":disabled") || element.closest('[aria-disabled="true"]') !== null;
}`;

export const SELECT_OPTIONS_FUNCTION = `function(values) {
  if (!(this instanceof HTMLSelectElement) || this.matches(":disabled")) return false;
  const selected = new Set(values.map(String));
  const choices = Array.from(this.options).filter(option => selected.has(option.value) || selected.has(option.label));
  if (values.some(value => !choices.some(option => option.value === String(value) || option.label === String(value)))) return false;
  if ((!this.multiple && choices.length > 1) || choices.some(option => !option.selected && (option.disabled || option.closest("optgroup[disabled]")))) return false;
  for (const option of this.options) option.selected = selected.has(option.value) || selected.has(option.label);
  this.dispatchEvent(new Event("input", { bubbles: true }));
  this.dispatchEvent(new Event("change", { bubbles: true }));
  return true;
}`;

// Whether the option (this) is hidden from a dropdown's list, which never
// shows it: hidden itself or by its group, by attribute or by style.
const HIDDEN_OPTION_SOURCE = `[this, this.parentElement instanceof HTMLOptGroupElement ? this.parentElement : null].some((element) => element !== null && (element.hidden || getComputedStyle(element).display === "none"))`;

// What a click on an option of a native dropdown (whose options are never
// laid out on the page) does, read without changing anything: kind
// "choosable", "selected" when it is already chosen, "unavailable" when it is
// disabled or hidden, or "other" for anything else (including an option a
// pointer can reach); open says whether the dropdown's list is showing.
export const DROPDOWN_OPTION_FUNCTION = `function() {
  if (!(this instanceof HTMLOptionElement) || this.getClientRects().length > 0) return { kind: "other" };
  const select = this.closest("select");
  if (!(select instanceof HTMLSelectElement) || select.multiple || select.getClientRects().length === 0) return { kind: "other" };
  let open = false;
  try { open = select.matches(":open"); } catch {}
  if (select.matches(":disabled") || this.matches(":disabled") || ${HIDDEN_OPTION_SOURCE}) return { kind: "unavailable", open };
  return { kind: this.selected ? "selected" : "choosable", open };
}`;

// Chooses that option, as the browser does when a person picks it from the
// list; false, before any change, when it cannot be chosen.
export const CHOOSE_DROPDOWN_OPTION_FUNCTION = `function() {
  const select = this instanceof HTMLOptionElement ? this.closest("select") : null;
  if (!(select instanceof HTMLSelectElement) || select.matches(":disabled") || this.matches(":disabled") || ${HIDDEN_OPTION_SOURCE}) return false;
  if (this.selected) return true;
  this.selected = true;
  select.dispatchEvent(new Event("input", { bubbles: true }));
  select.dispatchEvent(new Event("change", { bubbles: true }));
  return true;
}`;

/** How long select waits for a custom popup's option to show after opening it. */
export const POPUP_OPTION_WAIT_MS = 2_000;

// A custom popup control's options: the elements its aria-controls or
// aria-owns name (or the listbox itself), else every option in the document.
// Labels are the accessible label or collapsed text.
const POPUP_SOURCE = `
  const popupLabel = (element) => {
    const label = element.getAttribute("aria-label");
    return String(label && label.trim() ? label : element.textContent || "").replace(/\\s+/g, " ").trim();
  };
  const popupRoots = (control) => {
    if (String(control.getAttribute("role") || "").toLowerCase() === "listbox") return { roots: [control], explicit: true };
    const root = control.getRootNode();
    const lookup = (id) => (typeof root.getElementById === "function" && root.getElementById(id)) || control.ownerDocument.getElementById(id);
    const ids = [control.getAttribute("aria-controls"), control.getAttribute("aria-owns")].join(" ").split(/\\s+/).filter(Boolean);
    const roots = ids.map(lookup).filter(Boolean);
    return roots.length > 0 ? { roots, explicit: true } : { roots: [control.ownerDocument], explicit: false };
  };
  const popupOptions = (control) => {
    const { roots, explicit } = popupRoots(control);
    const options = [];
    for (const root of roots) {
      if (root !== control.ownerDocument && root.getAttribute("role") === "option") options.push(root);
      for (const option of root.querySelectorAll('[role="option"]')) if (!options.includes(option)) options.push(option);
    }
    return { roots, options, explicit };
  };
  const optionShowing = (option) => {
    if (!option.isConnected || option.getAttribute("aria-disabled") === "true") return false;
    if (typeof option.checkVisibility === "function" && !option.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) return false;
    const rect = option.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  };
`;

// What select acts on: a native select, a custom popup control (with the
// options its popup already holds, when it names one), or neither.
export const SELECT_TARGET_FUNCTION = `function() {
  ${POPUP_SOURCE}
  if (!(this instanceof Element) || !this.isConnected) return { kind: "other" };
  if (String(this.tagName || "").toLowerCase() === "select") return { kind: "native" };
  const role = String(this.getAttribute("role") || "").toLowerCase();
  const popup = String(this.getAttribute("aria-haspopup") || "").toLowerCase();
  if (role !== "combobox" && role !== "listbox" && popup !== "listbox") return { kind: "other" };
  const { roots, options, explicit } = popupOptions(this);
  const multiple = roots.some((root) => root !== this.ownerDocument && root.getAttribute("aria-multiselectable") === "true");
  return {
    kind: "popup",
    role: role || "button",
    disabled: this.matches(":disabled") || this.getAttribute("aria-disabled") === "true",
    multiple,
    options: explicit ? options.filter((option) => option.getAttribute("aria-disabled") !== "true").map(popupLabel).slice(0, 500) : [],
  };
}`;

// With a label: the first showing option with that label (exact, then
// case-insensitive), or null. With null: the showing options' labels.
export const POPUP_OPTION_FUNCTION = `function(label) {
  ${POPUP_SOURCE}
  const showing = popupOptions(this).options.filter(optionShowing);
  if (label === null) return showing.map(popupLabel).slice(0, 500);
  const wanted = String(label);
  return showing.find((option) => popupLabel(option) === wanted) ||
    showing.find((option) => popupLabel(option).toLowerCase() === wanted.trim().toLowerCase()) ||
    null;
}`;

export const POPUP_EXPANDED_FUNCTION = `function() {
  return this instanceof Element && this.getAttribute("aria-expanded") === "true";
}`;

export function sameOptionLabel(label: string, value: string): boolean {
  return label === value || label.toLowerCase() === value.trim().toLowerCase();
}

export function stringList(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string")
    : [];
}

export function optionList(labels: readonly string[]): string {
  const shown = labels
    .slice(0, 25)
    .map((label) => JSON.stringify(label))
    .join(", ");
  return labels.length > 25 ? `${shown} and ${labels.length - 25} more` : shown;
}
