import { DECORATION_HELPER } from "./decorations";
import { SCROLL_PANELS_MAX_ELEMENTS } from "./scrolling";

/** Most nodes of aria-hidden content one read adds to the tree. */
const REVEALED_HIDDEN_MAX_NODES = 400;

/**
 * What a frame's accessibility tree leaves out or misstates about what a
 * person sees, in its document and that document's open shadow roots. Content
 * hidden with aria-hidden that shows and holds a control a person can press
 * at its middle (an open menu whose markup still says hidden): its visible
 * elements and text come back with a role, name and states read from the
 * page, the way Chromium computes them without aria-hidden for common
 * elements. Returns [JSON facts, ...nodes]: facts.revealed lists [node
 * index, role, name, states, parent's index in revealed or -1], and
 * facts.roots [index in revealed of a hidden root, node indexes of its
 * nearest ancestors]; null when there is nothing to reveal, so most frames
 * cost no further reads.
 */
export const PAGE_FACTS_EXPRESSION = `(() => {
  ${DECORATION_HELPER}
  const nodes = [];
  const facts = { revealed: [] };
  const scopes = [document];
  let visited = 0;
  for (let index = 0; index < scopes.length; index += 1) {
    const walker = document.createTreeWalker(scopes[index], 1);
    for (let element = walker.nextNode(); element && visited < ${SCROLL_PANELS_MAX_ELEMENTS}; element = walker.nextNode()) {
      visited += 1;
      if (element.shadowRoot) scopes.push(element.shadowRoot);
    }
  }
  const all = (selector) => scopes.flatMap((scope) => Array.from(scope.querySelectorAll(selector)));
  const clean = (value) => String(value ?? "").replace(/\\s+/g, " ").trim().slice(0, 1000);
  const hiddenByAria = (element) => String(element.getAttribute("aria-hidden") || "").trim().toLowerCase() === "true";
  const insideHidden = (element) => {
    for (let node = flatParentOf(element); node instanceof Element; node = flatParentOf(node)) {
      if (hiddenByAria(node)) return true;
    }
    return false;
  };
  const pressableAtMiddle = (element) => {
    if (!shows(element)) return false;
    const middle = middleInView(element);
    if (!middle) return false;
    const hit = hitAt(element.ownerDocument, middle[0], middle[1]);
    return Boolean(hit && holdsNode(element, hit));
  };
  // A box wholly outside the window, which a person cannot see. A box with
  // no area (a container whose content is positioned on its own) does not
  // count.
  const outsideView = (element) => {
    const box = element.getBoundingClientRect();
    return box.width > 0 && box.height > 0 && !middleInView(element);
  };
  // Where the pointer cursor starts: a control the page draws without a
  // control role or element. Not inside a real control, whose own icons
  // and labels these would otherwise be.
  const pointerStart = (element) => {
    const parent = flatParentOf(element);
    if (getComputedStyle(element).cursor !== "pointer") return false;
    if (parent instanceof Element && getComputedStyle(parent).cursor === "pointer") return false;
    for (let node = parent; node instanceof Element; node = flatParentOf(node)) {
      if (node.matches(pressableSelector)) return false;
    }
    return true;
  };
  const shown = (root) => {
    const controls = [...(root.matches(pressableSelector) ? [root] : []), ...root.querySelectorAll(pressableSelector)];
    if (controls.slice(0, 50).some(pressableAtMiddle)) return true;
    const elements = [root, ...root.querySelectorAll("*")].slice(0, 200);
    return elements.some((element) => pointerStart(element) && pressableAtMiddle(element));
  };
  const inputRoles = { checkbox: "checkbox", radio: "radio", range: "slider", number: "spinbutton", search: "searchbox", button: "button", submit: "button", reset: "button", image: "button" };
  const roleOf = (element) => {
    const explicit = String(element.getAttribute("role") || "").trim().split(/\\s+/)[0].toLowerCase();
    if (explicit) return explicit === "presentation" ? "none" : explicit;
    const tag = element.localName;
    if ((tag === "a" || tag === "area") && element.hasAttribute("href")) return "link";
    if (tag === "button" || tag === "summary") return "button";
    if (tag === "input") return inputRoles[String(element.type || "text").toLowerCase()] ?? "textbox";
    if (tag === "select") return element.multiple || element.size > 1 ? "listbox" : "combobox";
    if (tag === "textarea") return "textbox";
    if (tag === "li") return "listitem";
    if (tag === "ul" || tag === "ol" || tag === "menu") return "list";
    if (/^h[1-6]$/.test(tag)) return "heading";
    if (tag === "nav") return "navigation";
    if (tag === "img") return element.getAttribute("alt") === "" ? "none" : "image";
    if (tag === "p") return "paragraph";
    if (tag === "hr") return "separator";
    return "generic";
  };
  const fromContent = new Set(["button", "link", "menuitem", "menuitemcheckbox", "menuitemradio", "option", "tab", "treeitem", "heading", "checkbox", "radio", "switch", "cell", "gridcell", "columnheader", "rowheader", "tooltip"]);
  const nameOf = (element, role) => {
    const label = clean(element.getAttribute("aria-label"));
    if (label) return label;
    const ids = String(element.getAttribute("aria-labelledby") || "").trim();
    if (ids) {
      const root = element.getRootNode();
      const text = clean(ids.split(/\\s+/).map((id) => (typeof root.getElementById === "function" ? root.getElementById(id) : null)?.textContent ?? "").join(" "));
      if (text) return text;
    }
    const tag = element.localName;
    if (tag === "img" || (tag === "input" && element.type === "image")) {
      const alt = clean(element.getAttribute("alt"));
      if (alt) return alt;
    }
    if (tag === "input" && ["button", "submit", "reset"].includes(element.type)) return clean(element.value);
    if (fromContent.has(role)) {
      const text = clean(element.innerText ?? element.textContent);
      if (text) return text;
    }
    return clean(element.getAttribute("title")) || (["textbox", "searchbox", "combobox"].includes(role) ? clean(element.getAttribute("placeholder")) : "");
  };
  const statesOf = (element, role) => {
    const states = [];
    if (element.matches(pressableSelector) || element.tabIndex >= 0) states.push(["focusable", true]);
    if (disabledControl(element)) states.push(["disabled", true]);
    const expanded = element.getAttribute("aria-expanded");
    if (expanded === "true" || expanded === "false") states.push(["expanded", expanded === "true"]);
    const checked = element.getAttribute("aria-checked");
    if (checked === "true" || checked === "false" || checked === "mixed") states.push(["checked", checked]);
    else if (element.localName === "input" && (element.type === "checkbox" || element.type === "radio")) states.push(["checked", element.checked ? "true" : "false"]);
    const level = role === "heading" ? Number(element.getAttribute("aria-level") || element.localName.slice(1)) : NaN;
    if (Number.isSafeInteger(level) && level > 0) states.push(["level", level]);
    return states;
  };
  const add = (node, role, name, states, parent) => {
    facts.revealed.push([nodes.push(node) - 1, role, name, states, parent]);
    return facts.revealed.length - 1;
  };
  const collect = (node, parent) => {
    if (facts.revealed.length >= ${REVEALED_HIDDEN_MAX_NODES}) return;
    if (node.nodeType === 3) {
      const text = clean(node.data);
      if (text && node.parentElement && shows(node.parentElement)) add(node, "StaticText", text, [], parent);
      return;
    }
    if (!(node instanceof Element) || !shows(node)) return;
    const role = roleOf(node);
    const index = add(node, role, nameOf(node, role), statesOf(node, role), parent);
    const children = node.shadowRoot
      ? node.shadowRoot.childNodes
      : node.localName === "slot"
        ? node.assignedNodes({ flatten: true })
        : node.childNodes;
    for (const child of children) collect(child, index);
  };
  // Each hidden root with its nearest ancestors, which tell where in the
  // tree it goes when Chromium left out the root itself.
  facts.roots = [];
  for (const root of all('[aria-hidden]')) {
    if (facts.revealed.length >= ${REVEALED_HIDDEN_MAX_NODES}) break;
    if (!hiddenByAria(root) || outsideView(root) || insideHidden(root) || !shown(root)) continue;
    const ancestors = [];
    for (let node = flatParentOf(root); node instanceof Element && ancestors.length < 16; node = flatParentOf(node)) {
      ancestors.push(nodes.push(node) - 1);
    }
    facts.roots.push([facts.revealed.length, ancestors]);
    collect(root, -1);
  }
  return facts.revealed.length === 0 ? null : [JSON.stringify(facts), ...nodes];
})()`;
