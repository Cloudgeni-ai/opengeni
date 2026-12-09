/**
 * Escape stops a chat's run, the same as its Stop button. Escape belongs first
 * to whatever else is open or in progress: a menu, dialog, popover,
 * autocomplete or an IME composition. Those handle it themselves and mark it
 * handled (`preventDefault`), so Stop only sees an Escape nothing else used.
 */

/** Overlays that may not mark Escape handled but still own it while open. */
const OPEN_OVERLAY_SELECTOR = [
  '[aria-modal="true"]',
  "dialog[open]",
  '[role="menu"]',
  '[role="alertdialog"]',
].join(",");

const EDITABLE_SELECTOR = 'input, textarea, select, [contenteditable=""], [contenteditable="true"]';

/** The person is in this chat: in its composer, its conversation, or nowhere in particular when it is the only chat on screen. */
function inThisChat(target: Element | null, root: HTMLElement): boolean {
  const doc = root.ownerDocument;
  if (!target || target === doc.body || target === doc.documentElement) {
    return doc.querySelectorAll("[data-og-composer-id]").length === 1;
  }
  if (root.contains(target)) return true;
  // Escape in another text field (a search box, an inline edit) is that field's.
  if (target.closest(EDITABLE_SELECTOR)) return false;
  const conversation = root.closest("[data-og-conversation]");
  return conversation !== null && conversation.contains(target);
}

export function escapeStopsRun(
  event: Pick<
    KeyboardEvent,
    | "key"
    | "keyCode"
    | "isComposing"
    | "defaultPrevented"
    | "target"
    | "altKey"
    | "ctrlKey"
    | "metaKey"
    | "shiftKey"
    | "repeat"
  >,
  root: HTMLElement,
): boolean {
  if (event.key !== "Escape" || event.defaultPrevented || event.repeat) return false;
  // An IME composition uses Escape to cancel itself.
  if (event.isComposing || event.keyCode === 229) return false;
  if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return false;
  if (root.ownerDocument.querySelector(OPEN_OVERLAY_SELECTOR)) return false;
  const target =
    event.target && (event.target as Node).nodeType === 1 ? (event.target as Element) : null;
  return inThisChat(target, root);
}
