import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import {
  ACTION_CATALOG,
  type ActionCatalogEntry,
  findAppAction,
} from "@opengeni/contracts/app-actions";
import { z } from "zod";
import { actionDescription } from "../mcp/action-descriptions";
import { ACTION_REQUEST_SCHEMAS } from "../mcp/action-schema-imports.gen";
import { browserOnly } from "./caller";
import { failure, json } from "./results";

function words(value: string): string[] {
  return value
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9]+/u)
    .filter(Boolean);
}

/** Actions an MCP caller can complete: browser-only ones are left out. */
const CALLABLE_ACTIONS = ACTION_CATALOG.filter((entry) => !entry.browserOnly);

const DESCRIPTIONS = new Map(
  CALLABLE_ACTIONS.map((entry) => [entry.id, actionDescription(entry)] as const),
);

export function searchActions(input: {
  query: string;
  limit: number;
  offset: number;
  /** Only actions the caller can reach at all, when they can reach fewer than all. */
  reachable?: (entry: ActionCatalogEntry) => boolean;
}) {
  // Singular and plural match ("workspace" finds listWorkspaces), and so do a
  // verb and its noun ("invite" finds createOrganizationInvitation). Only
  // longer words lose a final "e", so short words such as "note", "line" or
  // "theme" don't turn into other words' prefixes ("not", "lin", "them").
  const stem = (word: string) => {
    const singular = word.endsWith("ies") ? `${word.slice(0, -3)}y` : word.replace(/(?<!s)s$/u, "");
    const verb = singular.replace(/(?<=\w{3})ation$/u, "");
    return verb.length > 5 ? verb.replace(/e$/u, "") : verb;
  };
  const wanted = words(input.query).map(stem);
  // "workspaces" asks for a list; prefer list actions on a plural query.
  const plural = words(input.query).some((word) => /[^s]s$/u.test(word));
  const scored = CALLABLE_ACTIONS.map((entry) => {
    // A word in the action's name matters far more than one in its path:
    // nearly every path contains "workspaces".
    const name = words(entry.id).map(stem);
    const path = [...words(entry.path.replace(/:\w+/g, "")), entry.method.toLowerCase()].map(stem);
    // A described action also matches the words people use for it
    // ("pause", "primary", "reset"), below a name match.
    const described = words(DESCRIPTIONS.get(entry.id) ?? "").map(stem);
    const score = wanted.reduce(
      (total, word) =>
        total +
        (name.includes(word)
          ? 4
          : name.some((token) => token.startsWith(word))
            ? 3
            : path.includes(word)
              ? 1
              : path.some((token) => token.startsWith(word))
                ? 0.5
                : described.includes(word)
                  ? 0.5
                  : 0),
      0,
    );
    return {
      entry,
      score: score + (plural && score > 0 && name[0] === "list" ? 0.5 : 0),
      size: name.length,
    };
  }).filter(
    (candidate) =>
      (input.reachable?.(candidate.entry) ?? true) && (wanted.length === 0 || candidate.score > 0),
  );
  scored.sort(
    (left, right) =>
      right.score - left.score ||
      left.size - right.size ||
      // On a tie, reads come before writes.
      Number(left.entry.method !== "GET") - Number(right.entry.method !== "GET") ||
      left.entry.id.localeCompare(right.entry.id),
  );
  return {
    total: scored.length,
    offset: input.offset,
    actions: scored.slice(input.offset, input.offset + input.limit).map(({ entry }) => {
      const description = DESCRIPTIONS.get(entry.id);
      return {
        id: entry.id,
        method: entry.method,
        path: entry.path,
        ...(description ? { description } : {}),
      };
    }),
  };
}

export function pathParameters(path: string): string[] {
  return [...path.matchAll(/:(\w+)/g)].map((match) => match[1]!);
}

function schemaFor(name: string): unknown {
  const candidate = ACTION_REQUEST_SCHEMAS[name];
  if (!(candidate instanceof z.ZodType)) return null;
  try {
    return z.toJSONSchema(candidate, { io: "input", unrepresentable: "any" });
  } catch {
    return null;
  }
}

/** The describe tool's answer for an action id, or why it can't be used. */
export function describeActionResult(id: string): CallToolResult {
  const entry = findAppAction(id);
  if (!entry) return failure(`No action "${id}". Search for it first.`);
  if (entry.browserOnly) return browserOnly(entry);
  return json(describeAction(entry));
}

export function describeAction(entry: ActionCatalogEntry) {
  const reads = entry.method === "GET" || entry.method === "HEAD";
  const description = actionDescription(entry);
  return {
    id: entry.id,
    method: entry.method,
    path: entry.path,
    ...(description ? { description } : {}),
    pathParameters: pathParameters(entry.path),
    ...(entry.query ? { queryParameters: entry.query } : {}),
    input: entry.request.map((name) => ({
      name,
      in: reads ? "query" : "body",
      schema: schemaFor(name),
    })),
    response: entry.response,
  };
}
