export const TYPE_INSERT_NO_TEXT_FIELD_MESSAGE =
  "the target is not a text field, so inserted text would not arrive and nothing was typed; type into a text field, or use mode:'keys' for a canvas or remote desktop that reads key presses";

export const TYPE_KEYS_TEXT_ONLY_MESSAGE =
  "keys were sent, but these characters have no US keyboard key, so a canvas or remote desktop reading key presses may not have received them: ";

/** Whether inserted text can reach an element: true for a text field,
 * editable content or an EditContext element (code editors), false for an
 * element that takes no text (the page itself, a canvas, a button), null
 * for a frame, a plugin or a shadow host whose focused part this document
 * cannot see. With `focused`, `this` is a document's active element and the
 * check follows focus into open shadow roots and same-origin frames. Without
 * it, `this` is about to be focused, and an element holding a text field is
 * null: focusing it may move focus into that field. */
export const TEXT_INSERT_TARGET_FUNCTION = `function (focused) { try {
  let element = this;
  while (focused && element) {
    if (element.shadowRoot && element.shadowRoot.activeElement) element = element.shadowRoot.activeElement;
    else if ((element.localName === "iframe" || element.localName === "frame") && element.contentDocument && element.contentDocument.activeElement) element = element.contentDocument.activeElement;
    else break;
  }
  if (!element || element.nodeType !== 1) return false;
  const owner = element.ownerDocument;
  const textField = (node) => node.isContentEditable || !!node.editContext || node.localName === "textarea" || (node.localName === "input" && !["button", "checkbox", "color", "file", "hidden", "image", "radio", "range", "reset", "submit"].includes(node.type));
  const holdsTextField = (root) => [...root.querySelectorAll("*")].some((node) => textField(node) || (node.shadowRoot && holdsTextField(node.shadowRoot)));
  if (owner.designMode === "on" || textField(element)) return true;
  if (element === owner.body || element === owner.documentElement) return false;
  const tag = element.localName;
  if (tag === "input") return false;
  if (["iframe", "frame", "object", "embed"].includes(tag) || tag.includes("-") || element.shadowRoot) return null;
  if (!focused && holdsTextField(element)) return null;
  // An element focused in its own right takes no text. A shadow host focused
  // for a field inside its closed shadow root is not focusable itself.
  return element.tabIndex >= 0 || element.hasAttribute("tabindex") ? false : null;
} catch { return null; } }`;

export const TEXT_INSERT_TARGET_EXPRESSION = `(${TEXT_INSERT_TARGET_FUNCTION}).call(document.activeElement, true)`;

export const LIGHTPANDA_TYPING_TARGET_EXPRESSION = `(() => {
  const element = document.activeElement;
  if (!(element instanceof Element) || !element.isConnected || element.disabled || element.readOnly) return false;
  const tag = String(element.tagName || "").toLowerCase();
  return tag === "textarea" || (tag === "input" && ["text", "search", "url", "tel", "password", "email", "number"].includes(element.type));
})()`;

export const LIGHTPANDA_CLEAR_EDITABLE_FUNCTION = `function() {
  if (!(this instanceof Element) || !this.isConnected || document.activeElement !== this) return false;
  const tag = String(this.tagName || "").toLowerCase();
  if (tag !== "input" && tag !== "textarea") return false;
  if (this.disabled || this.readOnly) return false;
  if (tag === "input" && !["text", "search", "url", "tel", "password", "email", "number"].includes(this.type)) return false;
  const prototype = tag === "textarea" ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(prototype, "value")?.set;
  if (typeof setter !== "function") return false;
  setter.call(this, "");
  return true;
}`;

// Classifies a fill target. Text-like inputs, textareas and editable content
// are fillable; anything else reports what it is, so the refusal can name the
// action that works on it.
export const FILL_TARGET_FUNCTION = `function() {
  if (!(this instanceof Element) || !this.isConnected) return { kind: "other", role: "element" };
  const tag = String(this.tagName || "").toLowerCase();
  const role = String(this.getAttribute("role") || "").toLowerCase();
  if (tag === "textarea" || (tag === "input" && ["text", "search", "url", "tel", "password", "email", "number"].includes(String(this.type).toLowerCase()))) {
    return this.disabled || this.readOnly ? { kind: "read_only" } : { kind: "editable" };
  }
  if (this.isContentEditable === true) return { kind: "editable" };
  if (tag === "select") return { kind: "select" };
  if (tag === "input") return { kind: "input", type: String(this.type).toLowerCase() };
  const popup = String(this.getAttribute("aria-haspopup") || "").toLowerCase();
  if (role === "combobox" || role === "listbox" || (popup !== "" && popup !== "false")) {
    return { kind: "popup", role: role || "button" };
  }
  return { kind: "other", role: role || tag || "element" };
}`;

export const TAB_DISCONNECTED_UNDER_INPUT =
  "The tab disconnected while browser input was being sent. Check the current tabs before continuing; do not repeat the action automatically.";

export const CONFIRM_EDITABLE_VALUE_FUNCTION = `async function(expected) {
  await Promise.resolve();
  if (!(this instanceof Element)) return false;
  // The page removed the field in reaction to the input (a one-time-code
  // form that submits itself and re-renders): the input arrived.
  if (!this.isConnected) return "removed";
  const tag = String(this.tagName || "").toLowerCase();
  if (tag === "input" || tag === "textarea") {
    const actual = String(this.value);
    const wanted = String(expected);
    if (actual === wanted) return true;
    // A field that groups digits as they are typed (card, phone and account
    // numbers) holds the same digits. No stripping of digits, letters,
    // decimal points, slashes or other meaningful changes.
    if (/^[0-9\\s-]+$/.test(actual) && /^[0-9\\s-]+$/.test(wanted) &&
      actual.replace(/[\\s-]/g, "") === wanted.replace(/[\\s-]/g, "")) return true;
    // A phone field formats the number as it is typed: brackets around the
    // area code, or the country code put in front ("+47 412 34 567" for
    // "41234567", "+44 7700 900123" for "07700 900123"). Only phone-length
    // numbers, and a "+" the requested value had is never dropped.
    const phone = /^\\+?[0-9\\s()-]+$/;
    if (!phone.test(actual.trim()) || !phone.test(wanted.trim())) return false;
    const actualDigits = actual.replace(/[^0-9]/g, "");
    const wantedDigits = wanted.replace(/[^0-9]/g, "");
    if (wantedDigits.length < 6) return false;
    const actualInternational = actual.trim().startsWith("+");
    const wantedInternational = wanted.trim().startsWith("+");
    if (actualInternational === wantedInternational) return actualDigits === wantedDigits;
    if (!actualInternational) return false;
    return [wantedDigits, wantedDigits.replace(/^0/, "")].some((national) =>
      actualDigits.length - national.length >= 1 && actualDigits.length - national.length <= 3 &&
      actualDigits.endsWith(national));
  }
  if (this.isContentEditable === true) return String(this.textContent || "") === String(expected);
  return false;
}`;
