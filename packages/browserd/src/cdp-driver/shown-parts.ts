import { HIT_HELPERS, PROTECTED_CONTENT_FUNCTION } from "./hit-testing";

// Describes an element by its nearest labelled ancestor: role (or tag) and
// accessible label. Text content is read only from non-editable elements and
// bounded by code points, so a cut never splits a character; input values
// never are read, and an element that is, sits in or holds a protected
// field is described by its role or tag alone. The driver bounds the whole by bytes (coverName).
export const DESCRIBE_HELPER = `
  const describe = (hit) => {
    const clean = (value) => String(value || "").replace(/\\s+/g, " ").trim();
    const head = (value, count) => {
      let kept = "";
      let taken = 0;
      for (const character of value) {
        if (taken === count) break;
        kept += character;
        taken += 1;
      }
      return kept;
    };
    let node = hit instanceof Element ? hit : hit && hit.parentElement;
    if (!(node instanceof Element)) return "another element";
    const start = node;
    const withheld = (${PROTECTED_CONTENT_FUNCTION})(start, null) !== null;
    for (let depth = 0; node instanceof Element && depth < 6; depth += 1) {
      const role = node.getAttribute("role");
      const label = withheld ? "" : clean(node.getAttribute("aria-label") || node.getAttribute("title"));
      if (role || label) {
        const kind = role || node.tagName.toLowerCase();
        return label ? kind + " " + JSON.stringify(head(label, 80)) : kind;
      }
      node = node.parentElement;
    }
    const editable = start.closest("input, textarea, select, [contenteditable]");
    const text = editable || withheld ? "" : head(clean(start.textContent), 60);
    return start.tagName.toLowerCase() + (text ? " " + JSON.stringify(text) : "");
  };`;

// Page-side helpers, after HIT_HELPERS, that let the browser say where the
// target shows. holds: the target (or something in it) is in the stack of
// elements at a point. elementsFromPoint leaves an element out where it is
// clipped away (a panel's overflow edge, clip-path, containment) or hidden,
// and keeps it, under its cover, where something covers it; the top layer,
// transforms and zoom are the browser's own. So a target missing from the
// stack at its centre is cut off there, and whatever is on top there (the
// panel beside the target's own panel) is not over it. visibleArea: the part
// of the target's box inside its window, narrowed to what every same-origin
// parent frame shows and to bounds (the page's window in this frame's
// coordinates) when the driver passes them, one pixel in from every edge so
// rounding cannot put a press beside it; null when empty. shownPoints: the
// points of a grid over that area where the target shows, nearest the middle
// of the part that shows first (that middle itself when it shows); null when
// no part shows. shutOut: the page keeps the target from taking pointer input
// from outside the target itself, so it is missing from every stack without
// being cut off: it is inert or inside an inert element, an open modal (a
// showModal() dialog, or a fullscreen element) does not hold it (including
// the modal on top at its centre, stacked over its own or inside an open
// shadow root), or its
// pointer-events: none comes from a container (a modal library setting it on
// the body). What is on top over it then covers it, as #6170 reported. A
// target that sets pointer-events: none on itself is not shut out.
const SHOWN_PART_HELPER = `
  const holds = (target, x, y) => {
    const root = target.getRootNode();
    const scope = root && typeof root.elementsFromPoint === "function" ? root : document;
    return scope.elementsFromPoint(x, y).some((node) => owns(target, node));
  };
  const shutOut = (target) => {
    for (let node = target; node instanceof Element; node = flatParent(node)) {
      if (node.hasAttribute("inert")) return true;
    }
    try {
      const modals = Array.from(target.ownerDocument.querySelectorAll(":modal"));
      if (modals.length && !modals.some((modal) => owns(modal, target))) return true;
      // The modal on top, when it does not hold the target: one stacked over
      // the target's own modal (a confirm opened from a dialog), or one in an
      // open shadow root, which the document's query does not reach. The
      // stack names only the outermost host, so first follow the hit down
      // through open shadow roots (an app component wrapping a dialog
      // component) to the element really on top.
      const box = target.getBoundingClientRect();
      const ox = box.left + box.width / 2;
      const oy = box.top + box.height / 2;
      let over = topHit(target, ox, oy);
      for (let depth = 0; depth < 32 && over instanceof Element && over.shadowRoot; depth += 1) {
        const inner = over.shadowRoot.elementsFromPoint(ox, oy)[0];
        if (!inner || inner === over) break;
        over = inner;
      }
      for (let node = over; node instanceof Element; node = flatParent(node)) {
        const modal = node.matches(":modal") ? node : node.shadowRoot?.querySelector(":modal");
        if (modal && !owns(modal, target)) return true;
      }
    } catch {}
    const view = target.ownerDocument.defaultView || window;
    if (view.getComputedStyle(target).pointerEvents !== "none") return false;
    const parent = flatParent(target);
    return parent instanceof Element && view.getComputedStyle(parent).pointerEvents === "none";
  };
  const visibleArea = (target, rect, bounds) => {
    const viewport = target.ownerDocument.documentElement;
    let left = 0;
    let top = 0;
    let right = viewport.clientWidth || innerWidth;
    let bottom = viewport.clientHeight || innerHeight;
    if (bounds) {
      left = Math.max(left, bounds.left);
      top = Math.max(top, bounds.top);
      right = Math.min(right, bounds.right);
      bottom = Math.min(bottom, bounds.bottom);
    }
    try {
      let dx = 0;
      let dy = 0;
      for (let view = target.ownerDocument.defaultView; view && view.frameElement; ) {
        const frame = view.frameElement;
        const box = frame.getBoundingClientRect();
        dx += box.left + frame.clientLeft;
        dy += box.top + frame.clientTop;
        const parent = frame.ownerDocument;
        const shownRight = parent.documentElement.clientWidth || parent.defaultView.innerWidth;
        const shownBottom = parent.documentElement.clientHeight || parent.defaultView.innerHeight;
        left = Math.max(left, -dx);
        top = Math.max(top, -dy);
        right = Math.min(right, shownRight - dx);
        bottom = Math.min(bottom, shownBottom - dy);
        view = parent.defaultView;
      }
    } catch {}
    left = Math.max(rect.left, left) + 1;
    right = Math.min(rect.right, right) - 1;
    top = Math.max(rect.top, top) + 1;
    bottom = Math.min(rect.bottom, bottom) - 1;
    return right > left && bottom > top ? { left, top, right, bottom } : null;
  };
  const shownPoints = (target, area) => {
    const steps = [0, 0.125, 0.25, 0.375, 0.5, 0.625, 0.75, 0.875, 1];
    const points = [];
    let box = null;
    for (const sy of steps) {
      for (const sx of steps) {
        const x = area.left + (area.right - area.left) * sx;
        const y = area.top + (area.bottom - area.top) * sy;
        if (!holds(target, x, y)) continue;
        points.push({ x, y });
        box = box
          ? {
              left: Math.min(box.left, x),
              top: Math.min(box.top, y),
              right: Math.max(box.right, x),
              bottom: Math.max(box.bottom, y),
            }
          : { left: x, top: y, right: x, bottom: y };
      }
    }
    if (!box) return null;
    // The grid only brackets each edge of the part that shows (a long row
    // cut off at a narrow panel can show in one column of it): bisect each
    // edge along the middle line to within a fraction of a pixel.
    const edge = (inside, outside, at) => {
      for (let step = 0; step < 8; step += 1) {
        const half = (inside + outside) / 2;
        if (at(half)) inside = half;
        else outside = half;
      }
      return inside;
    };
    const stepX = (area.right - area.left) / (steps.length - 1);
    const stepY = (area.bottom - area.top) / (steps.length - 1);
    const lineY = (box.top + box.bottom) / 2;
    if (holds(target, box.left, lineY) && holds(target, box.right, lineY)) {
      const across = (x) => holds(target, x, lineY);
      if (box.left > area.left) box.left = edge(box.left, Math.max(area.left, box.left - stepX), across);
      if (box.right < area.right) box.right = edge(box.right, Math.min(area.right, box.right + stepX), across);
    }
    const lineX = (box.left + box.right) / 2;
    if (holds(target, lineX, box.top) && holds(target, lineX, box.bottom)) {
      const down = (y) => holds(target, lineX, y);
      if (box.top > area.top) box.top = edge(box.top, Math.max(area.top, box.top - stepY), down);
      if (box.bottom < area.bottom) box.bottom = edge(box.bottom, Math.min(area.bottom, box.bottom + stepY), down);
    }
    const mx = (box.left + box.right) / 2;
    const my = (box.top + box.bottom) / 2;
    points.sort((a, b) => (a.x - mx) ** 2 + (a.y - my) ** 2 - ((b.x - mx) ** 2 + (b.y - my) ** 2));
    if (holds(target, mx, my)) points.unshift({ x: mx, y: my });
    return points;
  };`;

// Describes the element on top at the target's centre, over the target, or
// null when nothing else is there. When the target does not show at its
// centre (cut off at a panel's edge, or outside the window), describes what
// is on top at the middle of the part that shows instead, as { shown }. bounds
// as for VISIBLE_PART_FUNCTION.
export const COVER_DESCRIPTION_FUNCTION = `function(bounds) {
  const element = this instanceof Element ? this : this.parentElement;
  if (!(element instanceof Element) || !element.isConnected) return null;
  const rect = element.getBoundingClientRect();
  ${HIT_HELPERS}
  ${DESCRIBE_HELPER}
  ${SHOWN_PART_HELPER}
  const cx = rect.left + rect.width / 2;
  const cy = rect.top + rect.height / 2;
  const hit = topHit(element, cx, cy);
  if (hit && owns(element, hit)) return null;
  if (hit && !owns(hit, element) && (holds(element, cx, cy) || shutOut(element))) {
    return describe(hit);
  }
  if (rect.width <= 0 || rect.height <= 0) return null;
  const area = visibleArea(element, rect, bounds);
  const points = area && shownPoints(element, area);
  if (!points) return null;
  const over = topHit(element, points[0].x, points[0].y);
  if (!over || owns(element, over) || owns(over, element)) return null;
  return { shown: describe(over) };
}`;

const NESTED_CONTROL_NAME_BYTES = 160;

/** A cover's description as the page reported it (`kind "label"`), at most
 * COVER_NAME_BYTES of UTF-8: cut on a code-point boundary and ending in an
 * ellipsis when cut, inside the closing quote when the cut falls in the
 * label. */
const COVER_NAME_BYTES = 160;

export function coverName(value: string): string {
  const bytes = (text: string) => Buffer.byteLength(text, "utf8");
  if (bytes(value) <= COVER_NAME_BYTES) return value;
  const quote = value.indexOf(' "');
  const tail = (kept: string) => (quote >= 0 && kept.length > quote + 1 ? '…"' : "…");
  let kept = "";
  for (const character of value) {
    const next = kept + character;
    if (bytes(next + tail(next)) > COVER_NAME_BYTES) break;
    kept = next;
  }
  // A cut between a backslash and the character it escapes drops the
  // backslash, so the quote still closes.
  const escapes = /\\+$/.exec(kept)?.[0].length ?? 0;
  if (quote >= 0 && escapes % 2 === 1) kept = kept.slice(0, -1);
  return kept + tail(kept);
}

/** `kind "label"` for a nested control the page reported, at most
 * NESTED_CONTROL_NAME_BYTES of UTF-8: the label is cut on a code-point
 * boundary and ends in an ellipsis when cut; the quote always closes. */
export function nestedControlName(reported: Record<string, unknown>): string {
  const bytes = (value: string) => Buffer.byteLength(value, "utf8");
  const kind =
    typeof reported.kind === "string" && /^[a-z][a-z0-9-]{0,39}$/.test(reported.kind)
      ? reported.kind
      : "control";
  const label = typeof reported.label === "string" ? reported.label : "";
  if (!label) return kind;
  const quoted = (text: string) => `${kind} ${JSON.stringify(text)}`;
  const whole = quoted(label);
  if (reported.cut !== true && bytes(whole) <= NESTED_CONTROL_NAME_BYTES) return whole;
  let kept = "";
  for (const character of label) {
    if (bytes(quoted(`${kept}${character}…`)) > NESTED_CONTROL_NAME_BYTES) break;
    kept += character;
  }
  return quoted(`${kept}…`);
}

// A point on the part of the target that shows, as its offset from the
// target's border box (with that box's size, which can be empty), that
// reaches the target itself, nearest the middle of that part. A
// point whose hit lies in a separate control nested in the target (a card's
// own Delete button) does not count: when only such controls show, returns
// { nested } naming the first. Null when no point qualifies, or when the
// target is covered: something else is on top over it at its centre, or,
// when it does not show at its centre, at the middle of the part that shows.
// The window is narrowed as visibleArea says.
export const VISIBLE_PART_FUNCTION = `function(bounds) {
  const element = this instanceof Element ? this : this.parentElement;
  if (!(element instanceof Element) || !element.isConnected) return null;
  const rect = element.getBoundingClientRect();
  ${HIT_HELPERS}
  ${SHOWN_PART_HELPER}
  const cx = rect.left + rect.width / 2;
  const cy = rect.top + rect.height / 2;
  const centre = topHit(element, cx, cy);
  // Something else on top at the centre, where the target shows under it or
  // the page shuts it out (behind a modal), covers it. Where the target does
  // not show at its centre (a row running past its side panel's edge, with
  // the next panel on top there), what is on top there is not over it.
  if (centre && !owns(centre, element) && (holds(element, cx, cy) || shutOut(element))) {
    return null;
  }
  const shown = (box) => {
    if (box.width <= 0 || box.height <= 0) return null;
    const area = visibleArea(element, box, bounds);
    return area && shownPoints(element, area);
  };
  let points = shown(rect);
  // Where its own box shows nothing, the target's content can still show
  // outside that box, which is where a person clicks it: a link whose text
  // is positioned elsewhere, or whose box does not grow to hold its floated
  // children (no box at all). Only boxes that reach past its own are new.
  // Bounded, so a large element (a whole list or table) is not measured
  // descendant by descendant. A subtree that is not rendered (a closed
  // submenu) is skipped whole and does not count toward the bound.
  if (!points) {
    const outside = (box) =>
      box.left < rect.left || box.top < rect.top || box.right > rect.right || box.bottom > rect.bottom;
    // The element after node in document order, within the target; past
    // node's own descendants when they are skipped.
    const following = (node, descend) => {
      if (descend && node.firstElementChild) return node.firstElementChild;
      for (let at = node; at && at !== element; at = at.parentElement) {
        if (at.nextElementSibling) return at.nextElementSibling;
      }
      return null;
    };
    let descendant = element.firstElementChild;
    let tried = 0;
    for (let visited = 0; descendant && visited < 500 && tried < 50 && !points; visited += 1) {
      const unrendered =
        descendant.getClientRects().length === 0 && getComputedStyle(descendant).display === "none";
      const box = descendant.getBoundingClientRect();
      if (!unrendered && box.width > 0 && box.height > 0 && outside(box)) {
        tried += 1;
        points = shown(box);
      }
      descendant = following(descendant, !unrendered);
    }
  }
  if (!points) return null;
  // What is on top at the middle of the part that shows covers the target
  // there, as at its centre.
  const middle = topHit(element, points[0].x, points[0].y);
  if (middle && !owns(element, middle) && !owns(middle, element)) return null;
  const controlRoles = new Set([
    "button", "checkbox", "combobox", "link", "listbox", "menuitem", "menuitemcheckbox",
    "menuitemradio", "option", "radio", "searchbox", "slider", "spinbutton", "switch", "tab",
    "textbox", "treeitem",
  ]);
  const isControl = (node) => {
    if (!(node instanceof Element)) return false;
    const roles = String(node.getAttribute("role") || "").trim().split(/\\s+/);
    if (roles.some((role) => controlRoles.has(role))) return true;
    const tag = node.localName;
    if (["button", "select", "textarea", "summary", "label"].includes(tag)) return true;
    if (tag === "input") return node.type !== "hidden";
    if ((tag === "a" || tag === "area") && node.hasAttribute("href")) return true;
    if (node.hasAttribute("tabindex") && node.tabIndex >= 0) return true;
    const editable = node.getAttribute("contenteditable");
    return editable !== null && editable !== "false";
  };
  // The nearest control between the hit and the target, or null.
  const nestedControl = (hit) => {
    for (let node = hit; node && node !== element; node = flatParent(node)) {
      if (isControl(node)) return node;
    }
    return null;
  };
  // The control's matched role (or tag) and its label; the driver bounds
  // and quotes them.
  const name = (control) => {
    const clean = (value) => String(value || "").replace(/\\s+/g, " ").trim();
    const roles = String(control.getAttribute("role") || "").trim().split(/\\s+/);
    const kind = roles.find((role) => controlRoles.has(role)) || control.localName;
    const editable = control.matches("input, textarea, select, [contenteditable]");
    // A protected field keeps its label; other protected text is withheld.
    const withheld = (${PROTECTED_CONTENT_FUNCTION})(control, null) !== null;
    const label = Array.from(
      clean(
        withheld && !editable
          ? ""
          : control.getAttribute("aria-label") ||
              control.getAttribute("title") ||
              (editable ? "" : control.textContent),
      ),
    );
    return { kind, label: label.slice(0, 200).join(""), cut: label.length > 200 };
  };
  // Nearest the middle of the part that shows first: away from its edges,
  // whose exact position hit testing and the box model can round apart.
  let nested = null;
  for (const point of points) {
    const hit = topHit(element, point.x, point.y);
    if (!hit || !owns(element, hit)) continue;
    const control = nestedControl(hit);
    if (control) {
      nested = nested ?? control;
      continue;
    }
    return { x: point.x - rect.left, y: point.y - rect.top, width: rect.width, height: rect.height };
  }
  return nested ? { nested: name(nested) } : null;
}`;

// Why a target that nothing else covers takes no pointer input:
// "pointer-events" (pointer-events: none on it or inherited from a container),
// "outside" (nothing is at its centre, which is outside the window),
// "clipped" (its own container is on top at its centre: clipped by an
// overflow edge or hidden there), "cut-off" (it does not show at its centre,
// clipped away there by a panel or container that holds it, and something
// beside that container is on top), or null.
export const UNREACHABLE_REASON_FUNCTION = `function() {
  const element = this instanceof Element ? this : this.parentElement;
  if (!(element instanceof Element) || !element.isConnected) return null;
  ${HIT_HELPERS}
  ${SHOWN_PART_HELPER}
  if (getComputedStyle(element).pointerEvents === "none") return "pointer-events";
  const rect = element.getBoundingClientRect();
  const cx = rect.left + rect.width / 2;
  const cy = rect.top + rect.height / 2;
  const hit = topHit(element, cx, cy);
  if (!hit) return "outside";
  if (!owns(element, hit) && owns(hit, element)) return "clipped";
  if (owns(element, hit) || holds(element, cx, cy)) return null;
  // Hidden (visibility: hidden) or shut out (behind a modal) is missing from
  // the stack too, but not cut off.
  if (shutOut(element)) return null;
  if (typeof element.checkVisibility === "function" && !element.checkVisibility({ visibilityProperty: true })) return null;
  return "cut-off";
}`;
