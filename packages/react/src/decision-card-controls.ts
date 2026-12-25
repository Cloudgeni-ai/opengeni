// What the controls in a card's own HTML say (docs/decision-cards.md), checked
// and put in words. The page itself is built in `decision-card-html.ts`, which
// only a card with HTML loads.
import type { OpenGeniText } from "./messages/runtime";

/** What each named control says, as the agent gets it. */
export type DecisionCardFieldValues = Record<string, string | string[]>;

/** One name in the HTML, as its page tells it. */
export type DecisionCardControl = {
  name: string;
  /** `many`: any number of them can be on. `one`: one is picked. `value`: a number, date or option. `text`: words. */
  kind: "many" | "one" | "value" | "text";
  /** What the control is called; for `one`, what is picked. */
  label: string;
  value: string | string[];
  /** The value for a person to read; empty when there is nothing to say. */
  says: string;
  /** For `many`: what is on, and what isn't. */
  on: string[];
  off: string[];
  /** The person changed it. */
  edited: boolean;
};

/** What a card's own controls say now. */
export type DecisionCardFilled = {
  fields: DecisionCardFieldValues;
  /** The same in words, for the person to see beside the button and the agent to read. */
  said: string;
  /** Those words, one control at a time. */
  lines: string[];
  /** Why they can't go with a yes yet; null when they can. */
  problem: string | null;
  /** The person changed something. */
  edited: boolean;
};

const SAID_MAX_CHARS = 10_000;
const FIELDS_MAX = 60;
const FIELDS_MAX_CHARS = 20_000;
const NAME_MAX_CHARS = 60;
const PICKED_MAX = 200;
/** From here a list of what is on is told by what is left out, or the other way around. */
const TELLS_ALL_BELOW = 4;

const text = (value: unknown): string => (typeof value === "string" ? value : "");
const texts = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((each) => typeof each === "string") : [];

/** What the page sent, checked: it is the agent's page, and any script in it can send anything. */
export function readDecisionCardControls(
  message: unknown,
  t: OpenGeniText,
): DecisionCardFilled | null {
  if (!message || typeof message !== "object") return null;
  const { controls, problem } = message as { controls?: unknown; problem?: unknown };
  if (!Array.isArray(controls)) return null;
  const read: DecisionCardControl[] = [];
  // What the server wouldn't take is said, never left out.
  let tooMuch = controls.length > FIELDS_MAX;
  for (const each of controls.slice(0, FIELDS_MAX) as unknown[]) {
    if (!each || typeof each !== "object") continue;
    const control = each as Record<string, unknown>;
    const name = text(control["name"]);
    const kind = control["kind"];
    if (!name || (kind !== "many" && kind !== "one" && kind !== "value" && kind !== "text")) {
      continue;
    }
    const value = Array.isArray(control["value"])
      ? texts(control["value"])
      : text(control["value"]);
    tooMuch ||= name.length > NAME_MAX_CHARS || (Array.isArray(value) && value.length > PICKED_MAX);
    read.push({
      name,
      kind,
      label: text(control["label"]),
      value,
      says: text(control["says"]),
      on: texts(control["on"]),
      off: texts(control["off"]),
      edited: control["edited"] === true,
    });
  }
  const fields = Object.fromEntries(read.map(({ name, value }) => [name, value]));
  const lines = decisionCardControlsWords(read, t);
  const said = lines.join(". ");
  tooMuch ||= JSON.stringify(fields).length > FIELDS_MAX_CHARS || said.length > SAID_MAX_CHARS;
  return {
    fields,
    said,
    lines,
    problem: tooMuch
      ? t("decisionCards.controlsTooMuch")
      : Object.keys(fields).length < read.length
        ? t("decisionCards.controlsShareAName")
        : text(problem).trim().slice(0, 200) || null,
    edited: read.some((control) => control.edited),
  };
}

function listed(names: readonly string[], t: OpenGeniText): string {
  if (names.length < 2) return names.join("");
  return t("decisionCards.listAnd", {
    first: names.slice(0, -1).join(", "),
    last: names.at(-1)!,
  });
}

/** "send_to: everyone": a control that has no words of its own still says what it sends. */
function nameAndValue({ label, name, value }: DecisionCardControl): string {
  const plain = Array.isArray(value) ? value.join(", ") : value;
  return plain.trim() ? `${label || name}: ${plain}` : "";
}

/** "8 of 10. Not Bergen and Oslo", "Deposit 40 %": what goes along with a yes, by control. */
export function decisionCardControlsWords(
  controls: readonly DecisionCardControl[],
  t: OpenGeniText,
): string[] {
  return controls
    .map((control) => {
      const { edited, kind, label, name, off, on, says, value } = control;
      if (kind === "one") return says || label || nameAndValue(control);
      if (kind === "value" || kind === "text") {
        if (!label && says === value) return nameAndValue(control);
        if (says) return label ? `${label}${kind === "text" ? ":" : ""} ${says}` : says;
        if (kind === "value") return nameAndValue(control);
        // A longer text stands in its field, so it isn't said over again.
        if (edited) return t("decisionCards.withYourChanges");
        return value.length ? t("decisionCards.textAsWritten", { label: label || name }) : "";
      }
      if (says) return says;
      const count = on.length + off.length;
      if (count === 0) return nameAndValue(control);
      if (count === 1) {
        return on.length ? on[0]! : t("decisionCards.controlOff", { label: off[0]! });
      }
      if (on.length === 0) return t("decisionCards.noneOf", { count });
      if (count < TELLS_ALL_BELOW) return listed(on, t);
      if (off.length === 0) return t("decisionCards.allOf", { count });
      return off.length <= on.length
        ? t("decisionCards.someNot", { on: on.length, count, names: listed(off, t) })
        : t("decisionCards.someOnly", { on: on.length, count, names: listed(on, t) });
    })
    .map((words) => words.replace(/\s+/gu, " ").replace(/[.\s]+$/u, ""))
    .filter(Boolean);
}
