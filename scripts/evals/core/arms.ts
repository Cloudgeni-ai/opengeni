/** Reads `--arms`: the ways of running the agent that a run compares. */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { Arm } from "./types";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * `name=agent:<agent id>`, `name=template:<file.agent.json>` or
 * `name=file:<instructions text file>`, comma-separated. The first arm is
 * the baseline every other arm is compared with.
 */
export function parseArms(
  spec: string,
  read: (path: string) => string = (path) => readFileSync(resolve(path), "utf8"),
): Arm[] {
  const arms = spec
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean)
    .map((part): Arm => {
      const [name = "", source = ""] = part.split(/=(.*)/s);
      const [kind = "", value = ""] = source.split(/:(.*)/s);
      if (!/^[\w.-]+$/.test(name))
        throw new Error(`arm "${part}": the name must be letters, digits, . _ or -`);
      if (kind === "agent") {
        if (!UUID.test(value)) throw new Error(`arm ${name}: agent:<id> needs the agent's id`);
        return { name, kind: "agent", agentId: value };
      }
      if (kind === "template") {
        const instructions = (JSON.parse(read(value)) as { instructions?: unknown }).instructions;
        if (typeof instructions !== "string" || instructions.trim() === "") {
          throw new Error(`arm ${name}: ${value} has no instructions`);
        }
        return { name, kind: "instructions", source: value, instructions };
      }
      if (kind === "file") {
        const instructions = read(value);
        if (instructions.trim() === "") throw new Error(`arm ${name}: ${value} is empty`);
        return { name, kind: "instructions", source: value, instructions };
      }
      throw new Error(
        `arm "${part}": use name=agent:<id>, name=template:<path> or name=file:<path>`,
      );
    });
  if (arms.length === 0) throw new Error("--arms names no arm");
  if (new Set(arms.map((arm) => arm.name)).size !== arms.length) {
    throw new Error("--arms repeats an arm name");
  }
  return arms;
}
