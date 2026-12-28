import { z } from "zod";
import { defineSchema } from "../define-schema";
import {
  containsSecretReference,
  referenceKey,
  replaceReferencesDeep,
  tokenizeSecretText,
} from "../secret-references";
import type { BrowserAction, BrowserActionBatch, BrowserActionCommand } from "./browser-actions";
import type {
  ComputerAction,
  ComputerActionBatch,
  ComputerActionCommand,
} from "./computer-actions";
import type { ComputerNativeCommand } from "./computer-native";

/** Upper bound on distinct secret references one interaction command may carry. */
export const INTERACTION_MAX_SECRET_VALUES = 64;

/** Controller-private plaintext for the `{{secret:…}}` references in one
 * interaction command, keyed by `referenceKey(reference)`. TOTP references
 * carry the code computed at dispatch, never the seed. */
export const InteractionSecretValues = /* @__PURE__ */ defineSchema(() =>
  z
    .record(z.string().min(1).max(4_096), z.string().max(1_000_000))
    .refine((values) => Object.keys(values).length <= INTERACTION_MAX_SECRET_VALUES, {
      message: "too many secret values",
    }),
);

export type InteractionSecretValues = z.infer<typeof InteractionSecretValues>;

// ---------------------------------------------------------------------------
// Secret references in interaction commands (design §10B.4, BR-1..3).
//
// The API resolves `{{secret:…}}` references for agent callers and sends the
// plaintext beside the command in `secretValues`. The controller materializes
// the action with these helpers immediately before driver dispatch, so the
// digest, journal, receipts and observations only ever see references.
// ---------------------------------------------------------------------------

export class InteractionSecretValueError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InteractionSecretValueError";
  }
}

/** Replace each reference with its value from `values` and remove escapes.
 * Throws when a reference has no value or a candidate is malformed; the
 * message never contains a value. */
export function substituteSecretText(text: string, values: InteractionSecretValues): string {
  if (!containsSecretReference(text)) return text;
  return tokenizeSecretText(text)
    .map((token) => {
      if (token.type === "text") return token.value;
      if (token.type === "invalid") {
        throw new InteractionSecretValueError(`invalid secret reference: ${token.reason}`);
      }
      const value = values[referenceKey(token.reference)];
      if (value === undefined) {
        throw new InteractionSecretValueError(
          `no value was supplied for secret reference ${token.reference.raw}`,
        );
      }
      return value;
    })
    .join("");
}

/** The text fields of a browser action that may carry secret references. */
export function browserActionSecretTexts(action: BrowserAction | BrowserActionBatch): string[] {
  if (action.type === "batch") return action.actions.flatMap(browserActionSecretTexts);
  switch (action.type) {
    case "fill":
      return [action.value];
    case "type":
      return [action.text];
    case "clipboard":
      return action.operation === "write" && action.text !== undefined ? [action.text] : [];
    default:
      return [];
  }
}

function materializeBrowserAction(
  action: BrowserAction,
  values: InteractionSecretValues,
): BrowserAction {
  switch (action.type) {
    case "fill":
      return { ...action, value: substituteSecretText(action.value, values) };
    case "type":
      return { ...action, text: substituteSecretText(action.text, values) };
    case "clipboard":
      return action.operation === "write" && action.text !== undefined
        ? { ...action, text: substituteSecretText(action.text, values) }
        : action;
    default:
      return action;
  }
}

/** The action to dispatch: references replaced when the command carries
 * `secretValues`; otherwise the action exactly as written (literal text). */
export function materializeBrowserActionSecrets(
  command: Pick<BrowserActionCommand, "action" | "secretValues">,
): BrowserAction | BrowserActionBatch {
  const values = command.secretValues;
  if (values === undefined) return command.action;
  const action = command.action;
  if (action.type === "batch") {
    return {
      ...action,
      actions: action.actions.map((entry) => materializeBrowserAction(entry, values)),
    };
  }
  return materializeBrowserAction(action, values);
}

/** The text fields of a computer action that may carry secret references. */
export function computerActionSecretTexts(action: ComputerAction | ComputerActionBatch): string[] {
  switch (action.type) {
    case "batch":
      return action.actions.flatMap((entry) => computerActionSecretTexts(entry));
    case "keyboard":
      return action.action === "type" ? [action.value] : [];
    case "semantic":
      return action.action === "set_value" && typeof action.value === "string"
        ? [action.value]
        : [];
    case "clipboard":
      return action.operation === "write" && action.text !== undefined ? [action.text] : [];
    default:
      return [];
  }
}

export function materializeComputerActionSecrets(
  command: Pick<ComputerActionCommand, "action" | "secretValues">,
): ComputerAction | ComputerActionBatch {
  const values = command.secretValues;
  const action = command.action;
  if (values === undefined) return action;
  switch (action.type) {
    case "batch":
      return {
        ...action,
        actions: action.actions.map(
          (entry) =>
            materializeComputerActionSecrets({
              action: entry,
              secretValues: values,
            }) as (typeof action.actions)[number],
        ),
      };
    case "keyboard":
      return action.action === "type"
        ? { ...action, value: substituteSecretText(action.value, values) }
        : action;
    case "semantic":
      return action.action === "set_value" && typeof action.value === "string"
        ? { ...action, value: substituteSecretText(action.value, values) }
        : action;
    case "clipboard":
      return action.operation === "write" && action.text !== undefined
        ? { ...action, text: substituteSecretText(action.text, values) }
        : action;
    default:
      return action;
  }
}

/** Native desktop call arguments with every reference in every string replaced. */
export function materializeComputerNativeSecrets(
  command: Pick<ComputerNativeCommand, "arguments" | "secretValues">,
): Record<string, unknown> {
  const values = command.secretValues;
  if (values === undefined) return command.arguments;
  return replaceReferencesDeep(command.arguments, (reference) => {
    const value = values[referenceKey(reference)];
    if (value === undefined) {
      throw new InteractionSecretValueError(
        `no value was supplied for secret reference ${reference.raw}`,
      );
    }
    return value;
  });
}

/** The command without its private side map: what digests and journals bind. */
export function withoutInteractionSecretValues<T extends { secretValues?: unknown }>(
  command: T,
): Omit<T, "secretValues"> {
  if (!("secretValues" in command)) return command;
  const { secretValues: _omitted, ...rest } = command;
  return rest;
}
