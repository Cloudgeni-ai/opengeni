import type { EventCondition, EventSourceKind, EventTypeDescriptor } from "@opengeni/contracts";
import { GITHUB_FIELD_KINDS, githubEventTypeCatalog } from "./github-events";
import { GMAIL_FIELD_KINDS, gmailEventTypeCatalog } from "./gmail-events";
import { eventTypeMatches } from "./matching";
import { SLACK_FIELD_KINDS, slackEventTypeCatalog } from "./slack-events";
import { SLACK_PERSONAL_FIELD_KINDS, slackPersonalEventTypeCatalog } from "./slack-personal-events";
import { workspaceEventShapes } from "./workspace-events";

/**
 * What a source declares about its events' fields before any event arrives,
 * so a trigger condition that could never match is refused when the
 * automation is saved instead of being stored and never firing.
 *
 * A field is text, a number (equals and in match a number and its text
 * either way, as eventConditionHolds does), true or false, a list (contains
 * matches its entries) or an object of more fields.
 */
export type EventFieldKind = "text" | "number" | "boolean" | "list" | "object";

/** One event type's fields as its source declares them. */
export type EventTypeShape = {
  /** Fields with a known kind, as condition paths such as `data.recordedByYou`. */
  kinds: ReadonlyMap<string, EventFieldKind>;
  /** The fields the source's catalog names for this type, which an error lists. */
  listed: readonly string[];
  /** Every `data` field the type carries is in `kinds`, so no other `data` path is ever there. */
  complete: boolean;
};

export type EventSourceShapes = {
  /** The source sends no event types other than these. */
  closedTypes: boolean;
  types: ReadonlyMap<string, EventTypeShape>;
};

const NO_SHAPES: EventSourceShapes = { closedTypes: false, types: new Map() };

/** Every event has these, whatever its source: text, or null. */
const EVENT_FIELDS = new Set(["type", "subject", "summary", "url", "actor.kind", "actor.name"]);

/**
 * The shapes of a catalog whose fields are worth matching but not all the
 * fields its events carry: a field it doesn't name may still be there.
 */
export function catalogEventShapes(
  catalog: readonly EventTypeDescriptor[],
  kinds: Readonly<Record<string, EventFieldKind>>,
): EventSourceShapes {
  return {
    closedTypes: false,
    types: new Map(
      catalog.map((entry) => {
        const listed = entry.fields.map(({ field }) => field);
        const known = listed.flatMap((field) =>
          Object.hasOwn(kinds, field) ? [[field, kinds[field]!] as const] : [],
        );
        return [entry.type, { kinds: new Map(known), listed, complete: false }];
      }),
    ),
  };
}

/** What triggers on a source of this kind can know of its events' fields. */
export function eventSourceShapes(kind: EventSourceKind): EventSourceShapes {
  switch (kind) {
    case "workspace":
      return workspaceEventShapes();
    case "github":
    case "github_personal":
      return catalogEventShapes(githubEventTypeCatalog([], null), GITHUB_FIELD_KINDS);
    case "slack":
      return catalogEventShapes(slackEventTypeCatalog(), SLACK_FIELD_KINDS);
    case "slack_personal":
      return catalogEventShapes(slackPersonalEventTypeCatalog(), SLACK_PERSONAL_FIELD_KINDS);
    case "gmail":
      return catalogEventShapes(gmailEventTypeCatalog(), GMAIL_FIELD_KINDS);
    default:
      // Webhooks and MCP servers send what their apps send.
      return NO_SHAPES;
  }
}

/** A field's kind in one type: never there, or not known (null shape: a type the source doesn't describe). */
function fieldKind(
  shape: EventTypeShape | null,
  field: string,
): EventFieldKind | "absent" | "unknown" {
  if (EVENT_FIELDS.has(field)) return "text";
  if (!shape) return "unknown";
  const known = shape.kinds.get(field);
  if (known) return known;
  // Inside a declared field: anything inside an object, nothing inside anything else.
  const segments = field.split(".");
  for (let end = segments.length - 1; end > 1; end -= 1) {
    const parent = shape.kinds.get(segments.slice(0, end).join("."));
    if (parent) return parent === "object" ? "unknown" : "absent";
  }
  // The parent of declared fields is an object of them.
  const inside = `${field}.`;
  for (const declared of [...shape.kinds.keys(), ...shape.listed]) {
    if (declared.startsWith(inside)) return "object";
  }
  return shape.complete ? "absent" : "unknown";
}

type ConditionValue = string | number | boolean | null;

/** Whether a condition with this value can hold on a field of this kind. */
function valueFits(kind: EventFieldKind, op: EventCondition["op"], value: ConditionValue): boolean {
  if (op === "contains") {
    // Text contains text; a list contains an entry, or an entry with a field of that value.
    return kind === "list" || (kind === "text" && typeof value === "string");
  }
  if (kind === "list" || kind === "object") return false;
  if (value === null) return true;
  return kind === "boolean" ? typeof value === "boolean" : typeof value !== "boolean";
}

const KIND_WORDS: Record<EventFieldKind, string> = {
  text: "text",
  number: "a number",
  boolean: "true or false",
  list: "a list",
  object: "an object of more fields",
};

function misfitText(
  field: string,
  kind: EventFieldKind,
  op: EventCondition["op"],
  value: ConditionValue,
  shapes: readonly EventTypeShape[],
): string {
  const what = `${field} is ${KIND_WORDS[kind]}`;
  if (kind === "list")
    return `${what}, so ${op} never matches it. Use contains to match one of its entries.`;
  if (kind === "object") {
    const inner = shapes
      .flatMap((shape) => [...shape.listed, ...shape.kinds.keys()])
      .find((declared) => declared.startsWith(`${field}.`));
    return `${what}, so ${op} never matches it. Match one of its fields${inner ? `, such as ${inner}` : ""}.`;
  }
  if (op === "contains") {
    return kind === "text"
      ? `${what}, so contains ${JSON.stringify(value)} never matches it. Pass the text to look for in quotes.`
      : `${what}, so contains never matches it. Use equals.`;
  }
  if (kind === "boolean") {
    return `${what}, so ${JSON.stringify(value)} never matches it. Pass true or false without quotes.`;
  }
  return `${what}, so ${JSON.stringify(value)} never matches it.`;
}

/** Why a trigger could never fire: the whole trigger, or one of its conditions (counted from 0). */
export type EventTriggerShapeProblem = { condition: number | null; message: string };

/**
 * Why a trigger on a source with these shapes could never fire, or null.
 * It names an event type the source never sends, or a condition on a field
 * none of its event types carry, or with a value that field's kind never
 * equals (such as the text "true" for a field that is true or false).
 * Types and fields the source doesn't describe are taken as they come.
 */
export function eventTriggerShapeProblem(
  trigger: { eventTypes: readonly string[]; conditions: readonly EventCondition[] },
  shapes: EventSourceShapes,
  sourceName: string,
): EventTriggerShapeProblem | null {
  const matched: Array<EventTypeShape | null> = [];
  const named = new Set<string>();
  for (const pattern of trigger.eventTypes) {
    const found = [...shapes.types].filter(([type]) => eventTypeMatches(pattern, type));
    if (shapes.closedTypes && found.length === 0) {
      return { condition: null, message: `${sourceName} doesn't offer "${pattern}" events` };
    }
    for (const [type, shape] of found) {
      named.add(type);
      matched.push(shape);
    }
    if (!shapes.closedTypes && (pattern.includes("*") || !shapes.types.has(pattern))) {
      matched.push(null);
    }
  }
  const described = matched.filter((shape): shape is EventTypeShape => shape !== null);
  for (const [index, condition] of trigger.conditions.entries()) {
    const kinds = matched.map((shape) => fieldKind(shape, condition.field));
    if (kinds.every((kind) => kind === "absent")) {
      const types = [...named];
      const listed = [...new Set(described.flatMap((shape) => shape.listed))];
      const which =
        types.length === 1 ? `"${types[0]}" events` : "any of the trigger's event types";
      return {
        condition: index,
        message: `${condition.field} is not a field of ${which}.${
          listed.length > 0 ? ` Their fields: ${listed.join(", ")}.` : ""
        }`,
      };
    }
    if (condition.op === "exists" || condition.op === "not_exists") continue;
    if (kinds.includes("unknown")) continue;
    const carried = kinds.filter((kind): kind is EventFieldKind => kind !== "absent");
    const values: ConditionValue[] = Array.isArray(condition.value)
      ? condition.value
      : [condition.value ?? null];
    const misfit = values.find((value) =>
      carried.every((kind) => !valueFits(kind, condition.op, value)),
    );
    if (misfit !== undefined) {
      return {
        condition: index,
        message: misfitText(condition.field, carried[0]!, condition.op, misfit, described),
      };
    }
  }
  return null;
}
