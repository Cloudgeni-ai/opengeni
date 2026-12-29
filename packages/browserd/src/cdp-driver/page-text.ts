import { INTERACTION_MAX_CLIPBOARD_BYTES } from "@opengeni/contracts";
import { InteractionDefiniteDriverError } from "@opengeni/interaction";
import {
  PROTECTED_CONTENT_FUNCTION,
  SENSITIVE_CANDIDATE_SELECTOR,
  SENSITIVE_REASON_FUNCTION,
} from "./hit-testing";

/**
 * The text a container shows without its protected descendants, for a DOM
 * read of a container that holds some (a page's body nearly always holds a
 * hidden field). Subtrees that hold none are read whole as innerText; only
 * the elements on the way to a protected one are walked, and a protected
 * element contributes nothing. Form fields (`input`, `textarea`) are skipped
 * as innerText skips their values. Returns the text and the reason of the
 * first element withheld (null when none showed text), or null when the
 * container is not rendered, so innerText would be its raw source text and
 * the read refuses it whole instead. Call it only for an element that is
 * neither protected itself nor inside a protected element.
 */
const PUBLIC_TEXT_FUNCTION = `function(element) {
  const sensitiveReason = ${SENSITIVE_REASON_FUNCTION};
  const view = element.ownerDocument.defaultView;
  if (!view || element.getClientRects().length === 0) return null;
  const withheld = [];
  let reason = null;
  for (const node of element.querySelectorAll(${JSON.stringify(SENSITIVE_CANDIDATE_SELECTOR)})) {
    const found = sensitiveReason(node);
    if (!found || withheld.some((root) => root.contains(node))) continue;
    const tag = String(node.tagName || "").toLowerCase();
    if (tag === "input" || tag === "textarea") continue;
    withheld.push(node);
    reason ??= found;
  }
  if (withheld.length === 0) return { text: String(element.innerText ?? ""), reason: null };
  const holds = (node) => withheld.some((root) => node.contains(root));
  const blockLike = (display) =>
    display !== "none" && display !== "contents" && !display.startsWith("inline");
  const parts = [];
  const range = element.ownerDocument.createRange();
  const walk = (parent) => {
    const parentStyle = view.getComputedStyle(parent);
    for (const child of parent.childNodes) {
      if (child.nodeType === 3) {
        if (parentStyle.visibility !== "visible") continue;
        // Text the page does not lay out (loose text in a closed details)
        // shows nothing; spaces only separate what does.
        range.selectNodeContents(child);
        if (/\\S/.test(child.data) && range.getClientRects().length === 0) continue;
        const space = parentStyle.whiteSpace;
        if (space.startsWith("pre") || space === "break-spaces") {
          parts.push(child.data);
          continue;
        }
        // Collapsed as rendered: a space after a space or line start shows none.
        let collapsed = child.data.replace(/\\s+/g, " ");
        if (collapsed.startsWith(" ") && (parts.length === 0 || /\\s$/.test(parts[parts.length - 1])))
          collapsed = collapsed.slice(1);
        parts.push(collapsed);
        continue;
      }
      if (child.nodeType !== 1) continue;
      const style = view.getComputedStyle(child);
      if (style.display === "none") continue;
      const block = blockLike(style.display);
      if (block) parts.push("\\n");
      if (withheld.includes(child)) {
        // Withheld: nothing of it is read.
      } else if (String(child.tagName).toLowerCase() === "br") {
        parts.push("\\n");
      } else if (style.display === "contents") {
        // Without a box of its own, innerText would be its source text,
        // hidden parts included; its children are walked.
        walk(child);
      } else if (child.getClientRects().length === 0) {
        // Not laid out (inside a closed details, or content-visibility:
        // hidden): the page shows none of it.
      } else if (holds(child)) {
        walk(child);
      } else {
        parts.push(String(child.innerText ?? ""));
      }
      if (block) parts.push("\\n");
    }
  };
  walk(element);
  const text = parts
    .join("")
    .replace(/[ \\t]*\\n[ \\t]*/g, "\\n")
    .replace(/\\n{3,}/g, "\\n\\n")
    .trim();
  return { text, reason };
}`;

/** Fixed browser-side projection. Every field shares one character budget, so
 * a huge page cannot turn a focused query into an unbounded CDP payload. */
export const DOM_READ_FUNCTION = `function(maxChars, requestedAttributes, includeSelect, offset) {
  const element = this && this.nodeType === 1 ? this : this?.parentElement;
  if (!element || element.nodeType !== 1 || !element.isConnected) return { ok: false };
  const tag = String(element.tagName || "").toLowerCase();
  const field = tag === "input" || tag === "textarea" || tag === "select";
  const protectedReason = (${PROTECTED_CONTENT_FUNCTION})(element, null);
  // A container that only holds protected elements is read around them; a
  // field, or anything that is or sits in a protected element, is refused.
  let shownText = null;
  let redacted = null;
  if (protectedReason) {
    const sensitiveReason = ${SENSITIVE_REASON_FUNCTION};
    let inside = false;
    for (let node = element; !inside && node; node = node.parentElement) inside = Boolean(sensitiveReason(node));
    const partial = field || inside ? null : (${PUBLIC_TEXT_FUNCTION})(element);
    if (!partial) {
      return { ok: true, text: null, value: null, attributes: {}, redacted: protectedReason, truncated: false };
    }
    shownText = partial.text;
    redacted = partial.reason;
  }
  const allowed = new Set(["href", "src", "alt", "title", "role", "aria-label", "aria-expanded",
    "aria-checked", "aria-selected", "placeholder", "type", "name", "data-testid"]);
  let remaining = maxChars;
  let truncated = false;
  const bounded = (raw, skip = 0) => {
    if (raw === null || raw === undefined) return null;
    const value = String(raw).slice(skip);
    let kept = value.slice(0, remaining);
    // Never end a page between the two halves of a character outside the
    // basic plane; the next page starts with the whole character instead.
    if (kept.length > 1 && kept.length < value.length) {
      const last = kept.charCodeAt(kept.length - 1);
      if (last >= 0xd800 && last <= 0xdbff) kept = kept.slice(0, -1);
    }
    remaining -= kept.length;
    if (kept.length < value.length) {
      truncated = true;
      remaining = 0;
    }
    return kept;
  };
  const skip = Number(offset) || 0;
  const text = bounded(shownText ?? element.innerText ?? element.textContent ?? "", skip);
  const value = tag === "input" || tag === "textarea" || tag === "select"
    ? bounded(element.value ?? "", skip) : null;
  const attributes = {};
  for (const attribute of requestedAttributes) {
    if (allowed.has(attribute)) attributes[attribute] = bounded(element.getAttribute(attribute));
  }
  let select = null;
  if (includeSelect && element instanceof HTMLSelectElement && element.options.length <= 200) {
    select = { kind: "native-select", multiple: element.multiple, disabled: element.matches(":disabled"),
      options: Array.from(element.options, (option) => ({
        value: bounded(option.value), label: bounded(option.label), selected: option.selected,
        disabled: option.disabled || Boolean(option.closest("optgroup[disabled]"))
      })) };
  }
  return { ok: true, text, value, attributes, redacted, truncated, select };
}`;

/** Attribute and pseudo selectors would turn count/not-found into a secret-value oracle. */
export function assertSafeDomReadSelector(selector: string): void {
  if (!/^[A-Za-z0-9_#.,\s>*-]+$/u.test(selector)) {
    throw new InteractionDefiniteDriverError(
      "invalid_action",
      "browser DOM read supports only tag, class, id, descendant, and child selectors",
    );
  }
}

// What a clipboard copy takes from an element. "value" is a form field's
// value, or the text of an element whose accessible value is its text
// (editable content, custom text boxes, combo boxes and spin buttons);
// "text" is what the element shows, which for a text field is its value;
// "selection" is the selected text inside it; "whole" (content omitted) is
// the selection when there is one, otherwise all of what it shows.
export const COPY_BROWSER_TEXT_FUNCTION = `function(content) {
  const element = this && this.nodeType === 1 ? this : this?.parentElement;
  if (!element || element.nodeType !== 1 || !element.isConnected) return { ok: false, error: "detached" };
  const tag = String(element.tagName || "").toLowerCase();
  const textField = tag === "input" || tag === "textarea";
  const shown = () => textField
    ? String(element.value ?? "")
    : String(element.innerText ?? element.textContent ?? "");
  // Size is checked here, before the text crosses to the controller. Each
  // UTF-16 unit is at most three UTF-8 bytes, so most text needs no encoding.
  const copied = (text) => {
    if (text.length > ${INTERACTION_MAX_CLIPBOARD_BYTES} || (text.length * 3 > ${INTERACTION_MAX_CLIPBOARD_BYTES}
      && new TextEncoder().encode(text).length > ${INTERACTION_MAX_CLIPBOARD_BYTES})) {
      return { ok: false, error: "too_large" };
    }
    return { ok: true, text };
  };
  // An explicit copy is never refused: the agent asked for this text.
  const whole = () => copied(shown());
  if (content === "value") {
    if (textField || tag === "select") return copied(String(element.value ?? ""));
    const role = String(element.getAttribute("role") || "").toLowerCase();
    if (element.isContentEditable === true || ["textbox", "searchbox", "combobox", "spinbutton"].includes(role)) {
      return whole();
    }
    return { ok: false, error: "no_value" };
  }
  if (content === "text") return whole();
  if (textField) {
    const start = element.selectionStart;
    const end = element.selectionEnd;
    if (typeof start === "number" && typeof end === "number" && end > start) {
      return copied(String(element.value).slice(start, end));
    }
  } else {
    const selection = element.ownerDocument.defaultView?.getSelection();
    if (selection && selection.rangeCount > 0 && !selection.isCollapsed) {
      const range = selection.getRangeAt(0);
      if (element === range.commonAncestorContainer || element.contains(range.commonAncestorContainer)) {
        const selected = selection.toString();
        if (selected !== "") return copied(selected);
      }
    }
  }
  if (content === "whole") return whole();
  return { ok: false, error: "no_selection" };
}`;

export const COPY_ACTIVE_BROWSER_TEXT_FUNCTION = `function(content) {
  let element = document.activeElement || document.body;
  for (let depth = 0; depth < 16 && ["iframe", "frame"].includes(String(element?.tagName || "").toLowerCase()); depth += 1) {
    try {
      const nested = element.contentDocument?.activeElement;
      if (!nested) return { ok: false, error: "unavailable" };
      element = nested;
    } catch {
      return { ok: false, error: "unavailable" };
    }
  }
  return (${COPY_BROWSER_TEXT_FUNCTION}).call(element, content);
}`;
