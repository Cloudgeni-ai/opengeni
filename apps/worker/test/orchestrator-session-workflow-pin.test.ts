import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

// The Postgres engine runs a port of the Temporal session workflow
// (apps/worker/src/orchestrator/session-loop.ts) with the same activity
// options. A change to the workflow or to those options must reach the port
// too: this pin fails until someone has done that and updated it.

const source = (path: string) => readFileSync(new URL(`../src/${path}`, import.meta.url), "utf8");
const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

/** An exported declaration's text, from its first line to its closing line. */
function declaration(text: string, name: string): string {
  const lines = text.split("\n");
  const start = lines.findIndex((line) =>
    new RegExp(`^export (const|function) ${name}\\b`).test(line),
  );
  if (start < 0) throw new Error(`workflows/activities.ts no longer exports ${name}`);
  const end = lines.findIndex(
    (line, index) => index > start && /^(\}|\}\);|\} as const satisfies \w+;|\);)$/.test(line),
  );
  return lines.slice(start, end + 1).join("\n");
}

/** The activity options the session workflow uses (session-loop.ts and the engine's activity runner mirror them). */
const MIRRORED_ACTIVITY_OPTIONS = [
  "activity",
  "SESSION_PEEK_ACTIVITY_OPTIONS",
  "sessionPeekActivity",
  "goalActivity",
  "turnActivityForTaskQueue",
];

const PINS = {
  "workflows/session.ts": "a1604caa01f1dcbb1313513f6b0fbb1736a23230adc35826bde1db4837f764ec",
  "workflows/activities.ts (session activity options)":
    "1c97b728a0cdfb2b0cd6ceb7bafa511f4e6b127ba5b31327938a70fd9d2abccf",
};

describe("the Postgres port of the session workflow", () => {
  test("matches the Temporal session workflow it was ported from", () => {
    const actual = {
      "workflows/session.ts": sha256(source("workflows/session.ts")),
      "workflows/activities.ts (session activity options)": sha256(
        MIRRORED_ACTIVITY_OPTIONS.map((name) =>
          declaration(source("workflows/activities.ts"), name),
        ).join("\n"),
      ),
    };
    const changed = Object.entries(PINS)
      .filter(([file, pin]) => actual[file as keyof typeof actual] !== pin)
      .map(([file]) => file);
    if (changed.length > 0) {
      throw new Error(
        `${changed.join(" and ")} changed: port to session-loop.ts and update the pin ` +
          `(${changed.map((file) => `${file} ${actual[file as keyof typeof actual]}`).join(", ")})`,
      );
    }
    expect(changed).toEqual([]);
  });
});
