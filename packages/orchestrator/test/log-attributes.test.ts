import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createObservability } from "@opengeni/observability";
import { parseSync } from "oxc-parser";

// Plain logs print only a message, and structured logs publish only reviewed
// attribute names (PUBLIC_TELEMETRY_ATTRIBUTE_KEYS in packages/observability):
// any other key is dropped. So every orchestrator log call passes its ids,
// counts and error descriptions in the message (orchestratorLogMessage), and
// attributes only under names the real projection keeps.

const root = join(import.meta.dir, "..", "..", "..");
const SOURCE_DIRS = [
  "packages/orchestrator/src",
  "apps/worker/src/orchestrator",
  "apps/api/src/orchestrator",
];
const LOG_METHODS = new Set(["warn", "info", "error", "debug"]);

function sourceFiles(dir: string): string[] {
  return readdirSync(join(root, dir), { recursive: true, encoding: "utf8" })
    .filter((file) => file.endsWith(".ts"))
    .map((file) => join(dir, file));
}

type Node = { type?: string; start: number; end: number; [key: string]: unknown };

/** Every log call's attributes: the literal keys, or why they can't be checked. */
function logAttributes(file: string): { at: string; keys: string[] }[] {
  const text = readFileSync(join(root, file), "utf8");
  const { program } = parseSync(file, text);
  const found: { at: string; keys: string[] }[] = [];
  const lineOf = (pos: number) => text.slice(0, pos).split("\n").length;
  const visit = (node: unknown): void => {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node)) return node.forEach(visit);
    const call = node as Node & { callee?: Node; arguments?: Node[] };
    if (call.type === "CallExpression" && call.callee?.type === "MemberExpression") {
      const property = call.callee.property as Node & { name?: string };
      const object = call.callee.object as Node & { property?: { name?: string } };
      // obs.warn(message, attributes) and obs.warn?.call(obs, message, attributes)
      const method =
        property.name === "call" && object.type === "MemberExpression"
          ? object.property?.name
          : property.name;
      const attributes = property.name === "call" ? call.arguments?.[2] : call.arguments?.[1];
      if (method && LOG_METHODS.has(method) && attributes) {
        const at = `${file}:${lineOf(call.start)}`;
        if (attributes.type !== "ObjectExpression") {
          found.push({ at, keys: [`<${text.slice(attributes.start, attributes.end)}>`] });
        } else {
          const properties = attributes.properties as (Node & {
            key?: { name?: string; value?: string };
            argument?: Node;
          })[];
          found.push({
            at,
            keys: properties.map((entry) =>
              entry.type === "SpreadElement"
                ? `<...${text.slice(entry.argument!.start, entry.argument!.end)}>`
                : (entry.key?.name ?? entry.key?.value ?? "<computed>"),
            ),
          });
        }
      }
    }
    for (const [key, value] of Object.entries(node)) if (key !== "parent") visit(value);
  };
  visit(program);
  return found;
}

let lines: string[] = [];
const original = { log: console.log, warn: console.warn, error: console.error };
beforeEach(() => {
  lines = [];
  console.log = console.warn = console.error = (message?: unknown) => lines.push(String(message));
});
afterEach(() => Object.assign(console, original));

/** Whether the structured log projection keeps `key` (for a string and a count). */
function published(key: string): boolean {
  const observability = createObservability(
    {
      serviceName: "opengeni-test",
      environment: "test",
      observabilityStructuredLogs: true,
    } as Parameters<typeof createObservability>[0],
    { component: "test" } as Parameters<typeof createObservability>[1],
  );
  return ["value", 1].every((value) => {
    lines = [];
    observability.warn("probe", { [key]: value });
    return key in (JSON.parse(lines[0] ?? "{}") as Record<string, unknown>);
  });
}

describe("orchestrator logs", () => {
  test("pass only attributes the structured log projection publishes", () => {
    const dropped: string[] = [];
    const verdicts = new Map<string, boolean>();
    for (const dir of SOURCE_DIRS) {
      for (const file of sourceFiles(dir)) {
        for (const call of logAttributes(file)) {
          const lost = call.keys.filter((key) => {
            if (key.startsWith("<")) return true;
            if (!verdicts.has(key)) verdicts.set(key, published(key));
            return !verdicts.get(key);
          });
          if (lost.length > 0) dropped.push(`${call.at} ${lost.join(", ")}`);
        }
      }
    }
    expect(dropped).toEqual([]);
  });
});
