import type { z } from "zod";
import type { ComputerLocator, InteractionSemanticNodeValue } from "@opengeni/contracts";
import { ComputerBackendError } from "../computer-backend";
import { nameContainsWords } from "../locator-name";
import { Element } from "./wire";

const roles: Record<string, string> = {
  AXWindow: "window",
  AXButton: "button",
  AXTextField: "textbox",
  AXTextArea: "textbox",
  AXSecureTextField: "textbox",
  AXStaticText: "text",
  AXCheckBox: "checkbox",
  AXRadioButton: "radio",
  AXPopUpButton: "combobox",
  AXComboBox: "combobox",
  AXSlider: "slider",
  AXGroup: "group",
  AXMenuItem: "menuitem",
  AXLink: "link",
  Window: "window",
  Button: "button",
  Edit: "textbox",
  Text: "text",
  CheckBox: "checkbox",
  RadioButton: "radio",
  ComboBox: "combobox",
  Slider: "slider",
  Group: "group",
  MenuItem: "menuitem",
  Hyperlink: "link",
};

const MARKDOWN_ROW = /^(\s*)- (?:\[(\d+)\] )?(\S+)(.*)$/u;

/** Checkbox and switch roles as observations show them on each platform. */
export const TOGGLE_ROLES: ReadonlySet<string> = new Set([
  "checkbox",
  "check box",
  "switch",
  "toggle button",
  "check menu item",
]);

/** The role an observation shows for an element CUA names by its own role. */
export function observedRole(role: string): string {
  return roles[role] ?? role;
}
const QUOTED = String.raw`"((?:[^"\\]|\\.)*)"`;
const MARKDOWN_LABEL = new RegExp(`^ ${QUOTED}`, "u");
const MARKDOWN_VALUE = new RegExp(`(?:^| )= (?:${QUOTED}|([^\\s\\[][^\\[]*?))(?: \\[|$)`, "u");
const MAX_ROW_TEXTS = 64;

type Platform = "macos" | "windows" | "linux";

/**
 * Why an element's value must never reach the model, or null. Windows Edit
 * values are protected by policy because the SDK does not publish UIA
 * IsPassword, so a password box cannot be told apart from its visible name.
 */
function protectionFor(role: string, platform: Platform): "password" | "policy" | null {
  if (/secure|password/i.test(role)) return "password";
  if (platform === "windows" && role === "Edit") return "policy";
  return null;
}

function unquote(value: string): string {
  try {
    return JSON.parse(`"${value}"`) as string;
  } catch {
    return value;
  }
}

/**
 * Text that CUA's element list leaves out. Its structured `elements` carry
 * only addressable elements, so the static text inside a table row, list item
 * or cell exists only in the Markdown tree as unindexed rows. Collect that
 * text under the nearest indexed ancestor, so a row reads as its cells
 * instead of an empty AXRow. Keyed by element_index. Rows that are, or sit
 * inside, a protected field (indexed or not) contribute nothing: their label
 * can be the field's value and their value is the protected text itself.
 *
 * Not used on Windows. CUA writes names and values into this Markdown without
 * escaping newlines, so a multi-line Edit value can contain lines shaped like
 * rows. Every Windows Edit value is protected, and its fake rows would escape
 * the protected field's indentation, so the tree cannot be read safely there.
 */
export function unindexedTextByElement(
  markdown: string | undefined,
  platform: Platform = "macos",
): Map<number, string[]> {
  const texts = new Map<number, string[]>();
  for (const row of unindexedRows(markdown, platform)) {
    const list = texts.get(row.owner) ?? [];
    if (list.length < MAX_ROW_TEXTS) list.push(row.text);
    texts.set(row.owner, list);
  }
  return texts;
}

/** One unindexed row of CUA's Markdown tree that has text: the element_index
 * of its nearest indexed ancestor, its own role, and whether it is, or sits
 * inside, a menu. Protected rows are left out, as unindexedTextByElement
 * describes. */
export type UnindexedRow = { owner: number; role: string; text: string; inMenu: boolean };

export function unindexedRows(
  markdown: string | undefined,
  platform: Platform = "macos",
): UnindexedRow[] {
  const rows: UnindexedRow[] = [];
  if (!markdown || platform === "windows") return rows;
  const ancestors: Array<{
    indent: number;
    index: number | null;
    protected: boolean;
    menu: boolean;
  }> = [];
  for (const line of markdown.split("\n")) {
    const row = MARKDOWN_ROW.exec(line);
    if (!row) continue;
    const indent = row[1]!.length;
    while (ancestors.length > 0 && ancestors.at(-1)!.indent >= indent) ancestors.pop();
    const index = row[2] === undefined ? null : Number(row[2]);
    const isProtected =
      protectionFor(row[3]!, platform) !== null || (ancestors.at(-1)?.protected ?? false);
    const inMenu = /menu/iu.test(row[3]!) || (ancestors.at(-1)?.menu ?? false);
    ancestors.push({ indent, index, protected: isProtected, menu: inMenu });
    if (index !== null || isProtected) continue;
    const rest = row[4] ?? "";
    const label = MARKDOWN_LABEL.exec(rest);
    const value = MARKDOWN_VALUE.exec(label ? rest.slice(label[0].length) : rest);
    const text = (
      value
        ? value[1] !== undefined
          ? unquote(value[1])
          : (value[2] ?? "")
        : label
          ? unquote(label[1]!)
          : ""
    ).trim();
    if (!text) continue;
    const owner = ancestors
      .slice(0, -1)
      .reverse()
      .find((ancestor) => ancestor.index !== null);
    if (!owner) continue;
    rows.push({ owner: owner.index!, role: row[3]!, text, inMenu });
  }
  return rows;
}

type CuaElement = z.infer<typeof Element>;

/**
 * A macOS element activated by opening it rather than pressing it: a folder
 * or file in a file dialog's or Finder's list (AXOpen goes into the folder or
 * chooses the file, as a double-click does) and a sidebar place. Invoking it
 * opens it.
 */
export function opensOnInvoke(element: { readonly actions: readonly string[] }): boolean {
  return element.actions.includes("AXOpen") && !element.actions.includes("AXPress");
}

/**
 * The macOS roles of an item a list, table or collection view selects: a
 * row, a cell, a list item, or an icon of an icon view. CUA selects one that
 * reports AXSelected by setting it and reading it back, when it is pressed
 * without offering AXPress.
 */
const SELECTABLE_ITEM_ROLES: ReadonlySet<string> = new Set([
  "AXRow",
  "AXCell",
  "AXListItem",
  "AXImage",
]);

/** How far above a file dialog's item name its selectable row is looked
 * for: the name sits in a cell of the row. CUA looks a few levels further,
 * so the row it selects is the one found here. */
const MAX_ITEM_ANCESTORS = 3;

function selectableItem(element: CuaElement): boolean {
  return SELECTABLE_ITEM_ROLES.has(element.role) && typeof element.selected === "boolean";
}

/**
 * Whether `select` on a macOS element selects an item of a list, as a click
 * on it would: a row (or cell, list item or icon) that reports whether it is
 * selected, or the name of a file or folder in such a row of a file dialog,
 * or in a column of its column view. A file dialog's rows offer no action of
 * their own, and the name opens on invoke, so without this an Open panel's
 * file cannot be picked without opening it. In column view the item holding
 * the name (a group, often not listed at all) reports nothing selectable, so
 * the column's list above it is what selects: CUA sets the item as the
 * list's selected children and confirms it by reading them back. An element
 * that offers AXPress is pressed instead.
 */
function selectsItem(element: CuaElement, byIndex: ReadonlyMap<number, CuaElement>): boolean {
  if (element.actions.includes("AXPress")) return false;
  if (selectableItem(element)) return true;
  if (!opensOnInvoke(element)) return false;
  let parent = element.parent_index === undefined ? undefined : byIndex.get(element.parent_index);
  for (let level = 0; parent && level < MAX_ITEM_ANCESTORS; level++) {
    if (selectableItem(parent) || parent.role === "AXList") return true;
    parent = parent.parent_index === undefined ? undefined : byIndex.get(parent.parent_index);
  }
  return false;
}

/**
 * The roles of a page's controls. Chromium performs AXPress on any node of a
 * page, but with the accessibility mode CUA turns on it lists AXPress on
 * none of them (a button lists only AXShowMenu and AXScrollToVisible), so a
 * web control is invoked by its role rather than its listed actions where
 * CUA reports that the app takes the press. A select is not here: CUA
 * refuses to open its menu in the background and points to set_value.
 */
const WEB_PRESS_ROLES: ReadonlySet<string> = new Set([
  "AXButton",
  "AXLink",
  "AXCheckBox",
  "AXRadioButton",
  "AXMenuItem",
  "AXMenuButton",
  "AXDisclosureTriangle",
  "AXTab",
]);

/**
 * Whether a macOS element is a number field that takes a value: an
 * AXIncrementor (Chrome's `<input type=number>`, a native stepper) that is
 * not one part of a date or time field. A part takes neither the focus nor
 * a value on its own (see dateFields).
 */
function isNumberField(element: CuaElement, byIndex: ReadonlyMap<number, CuaElement>): boolean {
  if (element.role !== "AXIncrementor") return false;
  const parent = element.parent_index === undefined ? undefined : byIndex.get(element.parent_index);
  return parent?.role !== "AXDateField" && parent?.role !== "AXTimeField";
}

/**
 * The macOS elements that belong to web content, by element_index: an
 * AXWebArea and everything CUA lists under it. WebKit and Chromium report
 * AXShowMenu on every element of a page; it opens the page's context menu,
 * not a menu of the control, so offering it there names an action on every
 * line and makes a page's plain text look operable.
 */
function webContentIndexes(elements: readonly CuaElement[]): Set<number> {
  const byIndex = new Map(elements.map((element) => [element.element_index, element]));
  const known = new Map<number, boolean>();
  const inWeb = (start: CuaElement): boolean => {
    const path: number[] = [];
    let current: CuaElement | undefined = start;
    let result = false;
    while (current && path.length <= elements.length) {
      const cached = known.get(current.element_index);
      if (cached !== undefined) {
        result = cached;
        break;
      }
      path.push(current.element_index);
      if (current.role === "AXWebArea") {
        result = true;
        break;
      }
      current = current.parent_index === undefined ? undefined : byIndex.get(current.parent_index);
    }
    for (const index of path) known.set(index, result);
    return result;
  };
  return new Set(elements.filter(inWeb).map((element) => element.element_index));
}

/**
 * Static text that only repeats the label of the element it sits in (a
 * link's or button's own text). The label already reads it, and the second
 * copy doubles every link of a page.
 */
function repeatsParentLabel(
  element: CuaElement,
  byIndex: ReadonlyMap<number, CuaElement>,
): boolean {
  if (element.role !== "AXStaticText" || element.focused || element.actions.includes("AXPress"))
    return false;
  const text = (element.label ?? (typeof element.value === "string" ? element.value : "")).trim();
  if (!text || element.parent_index === undefined) return false;
  return byIndex.get(element.parent_index)?.label?.trim() === text;
}

/**
 * Chrome names each tab with the memory its page uses ("Inbox - Memory usage
 * - 85.2 MB"). The figure changes all the time and would make every tab
 * read as changed after each action, so a tab is named by its page alone.
 */
function withoutLiveMemoryUsage(label: string): string {
  return label.replace(/ - (?:High )?[Mm]emory usage - [\d.,]+\s?[KMGT]?B(?= - |$)/u, "");
}

/**
 * The title a reading's window element carries: its own label, not the page
 * text an unlabeled element is named by, and clipped to a target title's
 * bounds. Undefined when the reading has no labeled window element.
 */
export function readWindowTitle(
  elements: readonly CuaElement[],
  platform: Platform,
): string | undefined {
  const window = elements.find(
    (element) => observedRole(element.role) === "window" && element.label?.trim(),
  );
  if (!window?.label) return undefined;
  const title = platform === "macos" ? withoutLiveMemoryUsage(window.label) : window.label;
  return title.trim() ? title.slice(0, 4_096) : undefined;
}

/** One part of a web page's date or time field, in the order the page shows
 * them (the locale's order: day, month, year in much of the world). */
export type DateSegment =
  | "year"
  | "month"
  | "day"
  | "week"
  | "hours"
  | "minutes"
  | "seconds"
  | "milliseconds"
  | "meridiem";

const DATE_SEGMENT_NAMES: Record<string, DateSegment> = {
  year: "year",
  month: "month",
  day: "day",
  week: "week",
  hours: "hours",
  minutes: "minutes",
  seconds: "seconds",
  milliseconds: "milliseconds",
  "am/pm": "meridiem",
};

/**
 * The date and time fields of web content (Chrome's and Safari's date, time,
 * month, week and datetime-local inputs), by element_index, with their parts
 * in the order shown. macOS reads such a field as an AXDateField or
 * AXTimeField whose parts are AXIncrementors named "<part> <field label>"
 * ("Day Date of birth"). A part cannot take the focus or a value on its own,
 * and the field takes no value through accessibility, so it is filled by
 * typing each part's digits. A field with a part this does not know (a
 * browser in another language names them differently) is left out.
 */
export function dateFields(
  elements: readonly CuaElement[],
  webContent: ReadonlySet<number> = webContentIndexes(elements),
): Map<number, { segments: DateSegment[]; parts: number[] }> {
  const fields = new Map<number, { segments: DateSegment[]; parts: number[] }>();
  const children = new Map<number, CuaElement[]>();
  for (const element of elements)
    if (element.parent_index !== undefined && element.role === "AXIncrementor")
      children.set(element.parent_index, [...(children.get(element.parent_index) ?? []), element]);
  for (const element of elements) {
    if (
      (element.role !== "AXDateField" && element.role !== "AXTimeField") ||
      !element.element_token ||
      !webContent.has(element.element_index)
    )
      continue;
    const parts = children.get(element.element_index) ?? [];
    const fieldLabel = (element.label ?? "").trim();
    const segments = parts.map((part) => {
      const label = (part.label ?? "").trim();
      const name =
        fieldLabel && label.endsWith(` ${fieldLabel}`)
          ? label.slice(0, -fieldLabel.length - 1)
          : label;
      return DATE_SEGMENT_NAMES[name.trim().toLowerCase()];
    });
    if (segments.length === 0 || segments.some((segment) => segment === undefined)) continue;
    if (new Set(segments).size !== segments.length) continue;
    fields.set(element.element_index, {
      segments: segments as DateSegment[],
      parts: parts.map((part) => part.element_index),
    });
  }
  return fields;
}

/** The ISO form a date or time field with these parts takes and shows. */
export function dateFieldFormat(segments: readonly DateSegment[]): string {
  const has = (segment: DateSegment) => segments.includes(segment);
  const date = has("week")
    ? "YYYY-Www"
    : has("day")
      ? "YYYY-MM-DD"
      : has("month")
        ? "YYYY-MM"
        : has("year")
          ? "YYYY"
          : "";
  const time = has("hours")
    ? `HH:MM${has("seconds") ? ":SS" : ""}${has("milliseconds") ? ".mmm" : ""}`
    : "";
  return date && time ? `${date}T${time}` : date || time;
}

/**
 * The ISO value a date or time field's parts read, in the parts' order, or
 * null when a part reads no number (an empty part reads its placeholder,
 * "dd" or "--") or the date reads zero. Chrome on macOS does not keep the
 * field's own value current: after typing it still reads the value the page
 * gave it first, or none, while its parts read what was typed.
 */
export function dateFieldValueFromParts(
  segments: readonly DateSegment[],
  values: readonly unknown[],
): string | null {
  if (values.length !== segments.length) return null;
  const parts: DateParts = {};
  let pm: boolean | null = null;
  for (const [index, segment] of segments.entries()) {
    const text = String(values[index] ?? "").trim();
    if (segment === "meridiem") {
      if (/^p/iu.test(text)) pm = true;
      else if (/^a/iu.test(text)) pm = false;
      else return null;
      continue;
    }
    if (!/^\d{1,6}$/u.test(text)) return null;
    parts[segment] = Number(text);
  }
  // A time of 00:00 is a time; a date of all zeros is not a date.
  const dateParts = (["year", "month", "day", "week"] as const)
    .filter((segment) => parts[segment] !== undefined)
    .map((segment) => parts[segment]);
  if (dateParts.length > 0 && dateParts.every((part) => part === 0)) return null;
  if (pm !== null) {
    if (parts.hours === undefined || parts.hours < 1 || parts.hours > 12) return null;
    parts.hours = (parts.hours % 12) + (pm ? 12 : 0);
  }
  const pad = (part: number | undefined, width: number) => String(part).padStart(width, "0");
  const has = (segment: DateSegment) => segments.includes(segment);
  const date = has("week")
    ? `${pad(parts.year, 4)}-W${pad(parts.week, 2)}`
    : has("day")
      ? `${pad(parts.year, 4)}-${pad(parts.month, 2)}-${pad(parts.day, 2)}`
      : has("month")
        ? `${pad(parts.year, 4)}-${pad(parts.month, 2)}`
        : has("year")
          ? pad(parts.year, 4)
          : "";
  const time = has("hours")
    ? `${pad(parts.hours, 2)}:${pad(parts.minutes, 2)}${
        has("seconds") ? `:${pad(parts.seconds, 2)}` : ""
      }${has("milliseconds") ? `.${pad(parts.milliseconds, 3)}` : ""}`
    : "";
  const value = date && time ? `${date}T${time}` : date || time;
  return value && !value.includes("undefined") && parseDateValue(value) ? value : null;
}

type DateParts = Partial<Record<Exclude<DateSegment, "meridiem">, number>>;

/** The parts of an ISO date, time, month, week or local date-time, or null. */
export function parseDateValue(value: string): DateParts | null {
  const text = value.trim();
  if (!text) return null;
  const [datePart, timePart] = /^\d{4,6}-.*[T ]/u.test(text)
    ? (text.split(/[T ]/u, 2) as [string, string])
    : text.includes(":")
      ? ["", text]
      : [text, ""];
  const parts: DateParts = {};
  if (datePart) {
    const week = /^(\d{4,6})-W(\d{1,2})$/iu.exec(datePart);
    const date = /^(\d{4,6})(?:-(\d{1,2})(?:-(\d{1,2}))?)?$/u.exec(datePart);
    if (week) Object.assign(parts, { year: Number(week[1]), week: Number(week[2]) });
    else if (date) {
      parts.year = Number(date[1]);
      if (date[2] !== undefined) parts.month = Number(date[2]);
      if (date[3] !== undefined) parts.day = Number(date[3]);
    } else return null;
  }
  if (timePart) {
    const time = /^(\d{1,2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?$/u.exec(timePart);
    if (!time) return null;
    parts.hours = Number(time[1]);
    parts.minutes = Number(time[2]);
    if (time[3] !== undefined) parts.seconds = Number(time[3]);
    if (time[4] !== undefined) parts.milliseconds = Number(time[4].padEnd(3, "0"));
  }
  const ranges: Record<keyof DateParts, [number, number]> = {
    year: [1, 275760],
    month: [1, 12],
    day: [1, 31],
    week: [1, 53],
    hours: [0, 23],
    minutes: [0, 59],
    seconds: [0, 59],
    milliseconds: [0, 999],
  };
  for (const [key, part] of Object.entries(parts) as [keyof DateParts, number][]) {
    const [low, high] = ranges[key];
    if (part < low || part > high) return null;
  }
  // A real calendar date: the 31st of February is not one.
  if (parts.day !== undefined && parts.month !== undefined) {
    const year = parts.year;
    const leap = year === undefined || (year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0));
    const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][parts.month - 1]!;
    if (parts.day > days) return null;
  }
  return parts;
}

/**
 * The text to type into each part of a date or time field to give it this
 * ISO value, in the parts' order, or why the value does not fit the field.
 * Seconds and milliseconds the value leaves out are zero.
 */
export function dateFieldTyping(
  segments: readonly DateSegment[],
  value: string,
): { texts: string[] } | { error: string } {
  const format = dateFieldFormat(segments);
  const unfit = {
    error: `This date or time field takes its whole value in the form ${format}`,
  };
  const parts = parseDateValue(value);
  if (!parts) return unfit;
  const fieldParts = new Set<string>(segments);
  if (Object.keys(parts).some((key) => !fieldParts.has(key))) return unfit;
  const texts: string[] = [];
  for (const segment of segments) {
    if (segment === "meridiem") {
      if (parts.hours === undefined) return unfit;
      texts.push(parts.hours < 12 ? "A" : "P");
      continue;
    }
    let part = parts[segment];
    if (part === undefined && (segment === "seconds" || segment === "milliseconds")) part = 0;
    if (part === undefined) return unfit;
    if (segment === "hours" && fieldParts.has("meridiem")) part = part % 12 || 12;
    texts.push(
      String(part).padStart(segment === "year" ? 4 : segment === "milliseconds" ? 3 : 2, "0"),
    );
  }
  return { texts };
}

export function projectElements(
  allElements: CuaElement[],
  platform: Platform = "macos",
  childTexts: ReadonlyMap<number, readonly string[]> = new Map(),
  webContentTakesPress = false,
): InteractionSemanticNodeValue[] {
  const byIndex = new Map(allElements.map((element) => [element.element_index, element]));
  const elements =
    platform === "macos"
      ? allElements.filter((element) => !repeatsParentLabel(element, byIndex))
      : allElements;
  const webContent = platform === "macos" ? webContentIndexes(allElements) : new Set<number>();
  const typedFields =
    platform === "macos"
      ? dateFields(allElements, webContent)
      : new Map<number, { segments: DateSegment[]; parts: number[] }>();
  // CUA may omit non-actionable parents. A flat, bounded forest preserves every
  // returned node without inventing ancestry or dropping orphaned children.
  return elements.map((element) => {
    const protectedReason = protectionFor(element.role, platform);
    const numberField = platform === "macos" && isNumberField(element, byIndex);
    const opaqueWindowsEdit = protectedReason === "policy";
    // The SDK uses value as its label fallback when the native name is absent.
    const valueLabel =
      opaqueWindowsEdit && element.value !== undefined && element.label === String(element.value);
    const actions: string[] = [];
    if (element.element_token) {
      if (
        platform === "linux"
          ? element.actions.some((action) => ["click", "press", "activate"].includes(action))
          : platform === "windows"
            ? element.actions.includes("invoke")
            : element.actions.includes("AXPress") ||
              opensOnInvoke(element) ||
              (webContentTakesPress &&
                webContent.has(element.element_index) &&
                WEB_PRESS_ROLES.has(element.role))
      )
        actions.push("invoke");
      if (
        platform === "macos" &&
        element.actions.includes("AXShowMenu") &&
        !webContent.has(element.element_index)
      )
        actions.push("show_menu");
      if (
        platform === "linux"
          ? ["text", "entry", "password text", "combo box", "slider"].includes(element.role)
          : platform === "windows"
            ? // A window's title bar reads the title as its value, which no one
              // can set.
              element.actions.includes("set_value") && element.role !== "TitleBar"
            : // An item of a file list is shown as a text field, but its text is
              // the item's name, not something to edit.
              (!opensOnInvoke(element) &&
                [
                  "AXTextField",
                  "AXTextArea",
                  "AXSecureTextField",
                  "AXSlider",
                  "AXPopUpButton",
                  "AXComboBox",
                ].includes(element.role)) ||
              numberField ||
              typedFields.has(element.element_index)
      )
        actions.push("set_value");
      // A control a person can operate can take the keyboard focus, so keys
      // can be sent to it (a field in a popover, a list to arrow through).
      // Only macOS's driver focuses an element on its own.
      if (platform === "macos" && actions.length > 0) actions.push("focus");
      if (
        platform === "macos" &&
        !webContent.has(element.element_index) &&
        selectsItem(element, byIndex)
      )
        actions.push("select");
    }
    const label =
      element.label && !valueLabel
        ? platform === "macos"
          ? withoutLiveMemoryUsage(element.label)
          : element.label
        : undefined;
    const contained = (childTexts.get(element.element_index) ?? []).filter(
      (text) => text !== label && text !== String(element.value ?? ""),
    );
    const containedText = contained.length > 0 ? contained.join(" | ").slice(0, 8_192) : undefined;
    // A web date or time field reads what its parts read whenever they read
    // a whole value: Chrome keeps the field's own value at the one the page
    // gave it first (or none) while typing changes the parts.
    const typed = typedFields.get(element.element_index);
    const role = (numberField ? "spinbutton" : (roles[element.role] ?? element.role)).slice(0, 256);
    const fieldValue =
      (typed &&
        dateFieldValueFromParts(
          typed.segments,
          typed.parts.map((part) => byIndex.get(part)?.value),
        )) ??
      element.value;
    // Linux and Windows report whether a checkbox or switch is on only as
    // CUA's `selected`; it reads as its value, "1" or "0", as on macOS.
    const value =
      fieldValue === undefined && typeof element.selected === "boolean" && TOGGLE_ROLES.has(role)
        ? element.selected
          ? "1"
          : "0"
        : fieldValue;
    return {
      ref: element.element_token ?? `read-only:${element.element_index}`,
      // Desktop labels and values can be whole documents (an editor's text
      // area). Clip to the semantic-node contract so one element cannot make
      // the entire observation invalid.
      role,
      ...(label
        ? { name: label.slice(0, 8_192) }
        : containedText && !protectedReason
          ? { name: containedText }
          : {}),
      ...(label && containedText && !protectedReason ? { description: containedText } : {}),
      ...(protectedReason
        ? { value: { redacted: true as const, reason: protectedReason } }
        : value !== undefined
          ? { value: String(value).slice(0, 32_768) }
          : {}),
      states: [
        ...(element.enabled === false ? ["disabled"] : []),
        ...(element.focused ? ["focused"] : []),
        // Which row of a macOS list is selected (the file an Open panel
        // would open).
        ...(platform === "macos" &&
        element.selected === true &&
        SELECTABLE_ITEM_ROLES.has(element.role) &&
        !webContent.has(element.element_index)
          ? ["selected"]
          : []),
      ],
      actions,
      ...(element.frame
        ? {
            bounds: {
              x: element.frame.x,
              y: element.frame.y,
              width: element.frame.w,
              height: element.frame.h,
            },
          }
        : {}),
    };
  });
}

/** The elements of a reading with each listed once. macOS lists a table's
 * cells again under each AXColumn, as new elements with the same role, label
 * and bounds; the first of them stands for the element. */
export function distinctElements<
  Node extends Pick<InteractionSemanticNodeValue, "role" | "name" | "bounds">,
>(nodes: readonly Node[]): Node[] {
  const places = new Set<string>();
  return nodes.filter((node) => {
    if (!node.bounds || (node.bounds.width === 0 && node.bounds.height === 0)) return true;
    const { x, y, width, height } = node.bounds;
    const place = JSON.stringify([node.role, node.name ?? null, x, y, width, height]);
    if (places.has(place)) return false;
    places.add(place);
    return true;
  });
}

export function locate(
  nodes: InteractionSemanticNodeValue[],
  locator: ComputerLocator,
): InteractionSemanticNodeValue {
  const found = nodes.filter((node) => {
    // An exact name is the whole name, compared the way names are shown:
    // trimmed, runs of whitespace as one space, and in any case.
    const normalized = (value: string) => value.replace(/\s+/gu, " ").trim().toLowerCase();
    const match = (value: string | undefined, query: string, exact = false) =>
      exact
        ? value !== undefined && normalized(value) === normalized(query)
        : nameContainsWords(value, query);
    switch (locator.kind) {
      case "ref":
        return node.ref === locator.ref;
      case "role":
        return (
          node.role === locator.role &&
          (locator.name === undefined || match(node.name, locator.name, locator.exact))
        );
      case "label":
        return match(node.name, locator.text, locator.exact);
      case "text":
        return (
          match(node.name, locator.text, locator.exact) ||
          (typeof node.value === "string" && match(node.value, locator.text, locator.exact))
        );
      case "identifier":
        return node.identifier === locator.value;
    }
  });
  const matches = distinctElements(found);
  if (matches.length !== 1)
    throw new ComputerBackendError(
      matches.length ? "locator_ambiguous" : "locator_not_found",
      "CUA locator must resolve to exactly one observed element",
      false,
      false,
    );
  return matches[0]!;
}
