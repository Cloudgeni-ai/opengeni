import { cloneElement, createElement, Fragment, isValidElement } from "react";
import type { ReactElement, ReactNode } from "react";

/**
 * The label of a button whose icon changes, such as into a spinner while it
 * works. Its own element gives React a node it owns to insert the new icon
 * before: something outside React (a page translator, for example) may replace
 * a bare label text node, and inserting before that detached node throws.
 */
export function StableLabel({ children }: { children: string }) {
  return <span>{children}</span>;
}

type WithChildren = ReactElement<{ children?: ReactNode }>;

/**
 * Gives every bare text among a control's children a `StableLabel`, so the
 * shared buttons and menu items are safe whatever icon their caller changes.
 * Adjacent text stays one label: in a flex row, two would gain a gap.
 * Text that is the only child needs none, as React sets it on the parent.
 * It sees strings and numbers passed directly, or in one outer fragment. Text
 * in a nested fragment or list, or returned by a component, needs its own
 * `StableLabel` where the icon beside it changes.
 */
export function stableLabels(children: ReactNode): ReactNode {
  if (Array.isArray(children)) {
    return createElement(Fragment, null, ...wrapTextRuns(children));
  }
  if (isValidElement(children) && children.type === Fragment) {
    const fragment = children as WithChildren;
    if (Array.isArray(fragment.props.children)) {
      return cloneElement(fragment, undefined, ...wrapTextRuns(fragment.props.children));
    }
  }
  return children;
}

/** `stableLabels` for an `asChild` control, whose content is its child's. */
export function stableSlotLabels(children: ReactNode): ReactNode {
  if (!isValidElement(children)) return children;
  const child = children as WithChildren;
  const content = child.props.children;
  const stable = stableLabels(content);
  return stable === content ? child : cloneElement(child, undefined, stable);
}

/**
 * Same length as `items`, so every element keeps its position (and state).
 * Text runs may skip over what renders nothing; elements and lists end them.
 */
function wrapTextRuns(items: readonly ReactNode[]): ReactNode[] {
  const slots = [...items];
  let start = -1;
  let text = "";
  const close = () => {
    // Whitespace alone takes no space in a flex row; an element would.
    if (/[^ \t\n\r\f]/.test(text)) slots[start] = <StableLabel>{text}</StableLabel>;
    else if (start >= 0) slots[start] = text;
    start = -1;
    text = "";
  };
  items.forEach((item, index) => {
    if (typeof item === "string" || typeof item === "number") {
      if (start < 0) start = index;
      else slots[index] = null;
      text += item;
    } else if (item !== null && item !== undefined && typeof item !== "boolean") {
      close();
    }
  });
  close();
  return slots;
}
