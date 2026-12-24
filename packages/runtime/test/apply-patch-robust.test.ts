import { describe, expect, test } from "bun:test";
import { applyDiff } from "@openai/agents";
import type { Tool } from "@openai/agents";
import type { Settings } from "@opengeni/config";
import { testSettings } from "@opengeni/testing/settings";
import {
  closestContextRegion as closestContextRegionSteps,
  PARTIAL_APPLY_NOTE,
  parseRobustPatch,
  reorderHunksByFile,
} from "../src/apply-patch-robust";
import { applyPatchSucceeded } from "../src/apply-patch-then";
import { buildAgentCapabilities } from "../src/index";

type FunctionTool = Extract<Tool<unknown>, { type: "function" }>;
type Operation = { type: string; path: string; diff?: string; moveTo?: string };

function closestContextRegion(content: string, context: readonly string[], path: string): string {
  const steps = closestContextRegionSteps(content, context, path);
  for (;;) {
    const step = steps.next();
    if (step.done) return step.value;
  }
}

/** The region as it is defined: every start compared in full, one pair of lines at a time. */
function closestRegionByDefinition(content: string, context: readonly string[], path: string) {
  const bigrams = (text: string) => {
    const grams = new Map<string, number>();
    for (let index = 0; index < text.length - 1; index += 1) {
      const gram = text.slice(index, index + 2);
      grams.set(gram, (grams.get(gram) ?? 0) + 1);
    }
    return grams;
  };
  const similarity = (left: string, right: string) => {
    const a = left.trim();
    const b = right.trim();
    if (a === b) return 1;
    if (a.length < 2 || b.length < 2) return 0;
    const gramsA = bigrams(a);
    let shared = 0;
    for (const [gram, count] of bigrams(b)) shared += Math.min(count, gramsA.get(gram) ?? 0);
    return (2 * shared) / (a.length - 1 + (b.length - 1));
  };
  const none = `No close match for these context lines in ${path}.`;
  const file = content.split("\n");
  if (file.at(-1) === "") file.pop();
  const probe = context.slice(0, 40);
  const compared = probe.filter((line) => line.trim() !== "").length;
  if (!file.length || !compared) return none;
  const fuzzy = file.length * probe.length <= 400_000;
  let best = -1;
  let bestScore = 0;
  for (let start = 0; start < file.length; start += 1) {
    let score = 0;
    for (let offset = 0; offset < probe.length; offset += 1) {
      const wanted = probe[offset]!;
      if (wanted.trim() === "") continue;
      const line = file[start + offset];
      if (line === undefined) break;
      score += fuzzy ? similarity(wanted, line) : wanted.trim() === line.trim() ? 1 : 0;
    }
    score /= compared;
    if (score > bestScore) [bestScore, best] = [score, start];
  }
  if (best < 0 || bestScore < 0.5) return none;
  let from = Math.max(0, best - 5);
  let to = Math.min(file.length, best + probe.length + 5);
  if (to - from > 40) {
    from = Math.max(0, best - 2);
    to = Math.min(file.length, from + 40);
  }
  const width = String(to).length;
  const body = file
    .slice(from, to)
    .map(
      (line, offset) =>
        `${String(from + offset + 1).padStart(width)}| ${line.length > 240 ? `${line.slice(0, 240)}…` : line}`,
    );
  return [`Closest match in ${path} (lines ${from + 1}-${to}):`, ...body].join("\n");
}

const PY = [
  "def a():",
  "    return 1",
  "",
  "def b():",
  "    return 2",
  "",
  "def c():",
  "    return 3",
  "",
].join("\n");

/** A session whose editor applies V4A diffs with the SDK's applyDiff over an in-memory tree. */
function memorySession(initial: Record<string, string> = {}) {
  const files = new Map(Object.entries(initial));
  const reads: string[] = [];
  const commands: string[] = [];
  const editor = {
    createFile: async (operation: Operation) => {
      if (files.has(operation.path)) throw new Error(`${operation.path} already exists`);
      files.set(operation.path, applyDiff("", operation.diff ?? "", "create"));
      return {};
    },
    updateFile: async (operation: Operation) => {
      const current = files.get(operation.path);
      if (current === undefined) throw new Error(`${operation.path} not found`);
      const next = applyDiff(current, operation.diff ?? "");
      files.delete(operation.path);
      files.set(operation.moveTo ?? operation.path, next);
      return {};
    },
    deleteFile: async (operation: Operation) => {
      files.delete(operation.path);
      return {};
    },
  };
  const session = {
    createEditor: () => editor,
    readFile: async ({ path }: { path: string }) => {
      reads.push(path);
      const content = files.get(path);
      if (content === undefined) throw new Error(`${path} not found`);
      return new TextEncoder().encode(content);
    },
    execCommand: async ({ cmd }: { cmd: string }) => {
      commands.push(cmd);
      return "Chunk ID: c1\nWall time: 0.0100 seconds\nProcess exited with code 0\nOutput:\nok\n";
    },
  };
  return { session, files, reads, commands };
}

function applyPatchTool(session: object, settings: Settings): FunctionTool {
  const caps = buildAgentCapabilities(settings, [], { structuredToolTransport: false });
  const tools = caps
    .filter((cap) => cap.type === "filesystem" || cap.type === "shell")
    .flatMap((cap) =>
      cap
        .clone()
        .bind(session as never)
        .tools(),
    );
  const found = tools.find(
    (candidate): candidate is FunctionTool =>
      candidate.type === "function" && candidate.name === "apply_patch",
  );
  if (!found) throw new Error("no apply_patch");
  return found;
}

const robust = () => testSettings();
const call = (tool: FunctionTool, args: Record<string, unknown>) =>
  tool.invoke({} as never, JSON.stringify(args), {
    toolCall: { type: "function_call", callId: "c1", name: "apply_patch", arguments: "{}" },
  } as never) as Promise<string>;

describe("parseRobustPatch", () => {
  test("parses like the SDK and reads an empty Add File as an empty file", () => {
    expect(
      parseRobustPatch(
        "*** Begin Patch\n*** Add File: empty.txt\n*** Add File: a.txt\n+a\n*** Update File: b.py\n*** Move to: c.py\n@@\n-x\n+y\n*** Delete File: d.txt\n*** End Patch\n",
      ),
    ).toEqual([
      { type: "create_file", path: "empty.txt", diff: "" },
      { type: "create_file", path: "a.txt", diff: "+a\n" },
      { type: "update_file", path: "b.py", diff: "@@\n-x\n+y\n", moveTo: "c.py" },
      { type: "delete_file", path: "d.txt" },
    ]);
  });

  test("leaves input the SDK rejects for other reasons to the SDK", () => {
    expect(parseRobustPatch("*** Add File: a.txt\n+a\n*** End Patch")).toBeNull();
    expect(parseRobustPatch("*** Begin Patch\n*** Update File: a.txt\n*** End Patch")).toBeNull();
    expect(parseRobustPatch("*** Begin Patch\n*** Delete File: a\n-x\n*** End Patch")).toBeNull();
    expect(parseRobustPatch("*** Begin Patch\n*** End Patch")).toBeNull();
  });
});

describe("closestContextRegion", () => {
  test("shows the best fuzzy match with line numbers and the path", () => {
    const region = closestContextRegion(PY, ["def b():", "    return 22"], "m.py");
    expect(region.split("\n")[0]).toBe("Closest match in m.py (lines 1-8):");
    expect(region).toContain("4| def b():");
    expect(region).toContain("5|     return 2");
  });

  test("is bounded and says so when nothing is close", () => {
    const big = Array.from({ length: 500 }, (_, index) => `line ${index}`).join("\n");
    const region = closestContextRegion(
      big,
      Array.from({ length: 60 }, (_, i) => `line ${i + 100}`),
      "big",
    );
    expect(region.split("\n").length).toBeLessThanOrEqual(41);
    expect(region).toContain("101| line 100");
    expect(closestContextRegion(PY, ["zzzz qqqq"], "m.py")).toBe(
      "No close match for these context lines in m.py.",
    );
  });
});

describe("closestContextRegion on many files", () => {
  test("gives the region its definition gives", () => {
    let seed = 20261222;
    const random = (below: number) => {
      seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff;
      return (seed >>> 8) % below;
    };
    const words = ["a", "if", "return", "føring", "«timer»", "😀", "=>", "", "{", "}", "値", "x1"];
    const line = () =>
      " ".repeat(random(5)) +
      Array.from({ length: random(8) }, () => words[random(words.length)]).join(" ");
    let close = 0;
    for (let round = 0; round < 1_500; round += 1) {
      const file = Array.from({ length: random(60) }, line);
      const at = random(file.length + 3);
      const context = Array.from({ length: random(50) }, (_, offset) => {
        const own = file[at + offset] ?? line();
        if (random(3) > 0) return own;
        return random(2) ? line() : `${own.slice(0, random(own.length + 1))}${line()}`;
      });
      const content = file.join("\n") + (random(2) ? "\n" : "");
      const region = closestContextRegion(content, context, "f");
      expect(region).toBe(closestRegionByDefinition(content, context, "f"));
      if (region.startsWith("Closest")) close += 1;
    }
    expect(close).toBeGreaterThan(300);
    expect(close).toBeLessThan(1_450);
  });

  test("a long context line costs a small part of comparing it afresh with every line", () => {
    const word = (index: number) => `field${(index * 7919) % 9973}`;
    const long = Array.from({ length: 180 }, (_, index) => word(index)).join(" ");
    const content = Array.from({ length: 25_000 }, (_, i) =>
      i === 23_000
        ? `${long} (old)`
        : `  ${word(i)}: ${word(i + 1)}(${word(i + 2)}, ${word(i + 3)}),`,
    ).join("\n");
    const timed = (region: typeof closestContextRegion) => {
      const startedAt = performance.now();
      expect(region(content, [long], "f")).toContain("Closest match in f (lines 22996-23006):");
      return performance.now() - startedAt;
    };
    const afresh = timed(closestRegionByDefinition);
    // The best of three: a pause elsewhere on the machine is not this search's cost.
    const once = Math.min(...[0, 1, 2].map(() => timed(closestContextRegion)));
    expect(once).toBeLessThan(afresh / 5);
    // Every line is a possible start, so the search gives others a turn on the way.
    const steps = closestContextRegionSteps(content, [long], "f");
    let turns = 0;
    while (!steps.next().done) turns += 1;
    expect(turns).toBeGreaterThan(500);
  });

  test("past 400,000 pairs of lines, only equal lines count", () => {
    const file = Array.from({ length: 40_100 }, (_, index) => `value ${index}`);
    const context = file.slice(39_000, 39_010).map((line, index) => (index < 3 ? "other" : line));
    const content = file.join("\n");
    const region = closestContextRegion(content, context, "f");
    expect(region).toBe(closestRegionByDefinition(content, context, "f"));
    expect(region).toContain("Closest match in f (lines 38996-39015):");
  });
});

describe("reorderHunksByFile", () => {
  test("puts uniquely matching hunks in file order", () => {
    const diff =
      "@@\n def c():\n-    return 3\n+    return 30\n@@\n def a():\n-    return 1\n+    return 10\n";
    const reordered = reorderHunksByFile(PY, diff);
    expect(reordered).toBe(
      "@@\n def a():\n-    return 1\n+    return 10\n@@\n def c():\n-    return 3\n+    return 30\n",
    );
    expect(applyDiff(PY, reordered!)).toContain("return 10");
  });

  test("does nothing for ordered, ambiguous or single hunks", () => {
    expect(reorderHunksByFile(PY, "@@\n def a():\n@@\n def c():\n")).toBeNull();
    expect(reorderHunksByFile(PY, "@@\n def c():\n@@\n-\n+x\n")).toBeNull();
    expect(reorderHunksByFile(PY, "@@\n def c():\n-    return 3\n+    return 4\n")).toBeNull();
  });
});

describe("robust apply_patch", () => {
  test("an empty Add File creates an empty file and the other sections apply", async () => {
    const { session, files } = memorySession();
    const tool = applyPatchTool(session, robust());
    const output = await call(tool, {
      patch:
        "*** Begin Patch\n*** Add File: pkg/__init__.py\n*** Add File: pkg/a.py\n+x = 1\n*** End Patch",
    });
    expect(output).toBe("Added pkg/__init__.py: Patch applied.\nAdded pkg/a.py: Patch applied.");
    expect(files.get("pkg/__init__.py")).toBe("");
    expect(files.get("pkg/a.py")).toBe("x = 1\n");
  });

  test("switched off: the SDK still rejects the whole patch", async () => {
    const { session, files } = memorySession();
    const output = await call(
      applyPatchTool(session, testSettings({ experimentApplyPatchThen: false })),
      {
        patch:
          "*** Begin Patch\n*** Add File: pkg/__init__.py\n*** Add File: pkg/a.py\n+x = 1\n*** End Patch",
      },
    );
    expect(output).toContain("must include at least one + line");
    expect(files.size).toBe(0);
  });

  test("a failed create is reported, not faked", async () => {
    const { session } = memorySession({ "e.txt": "already" });
    const output = await call(applyPatchTool(session, robust()), {
      patch: "*** Begin Patch\n*** Add File: e.txt\n*** End Patch",
    });
    expect(output).toBe("Add e.txt failed: e.txt already exists");
  });

  test("an Invalid Context failure shows the closest region; other sections still apply and are named", async () => {
    const { session, files } = memorySession({ "m.py": PY });
    const output = await call(applyPatchTool(session, robust()), {
      patch:
        "*** Begin Patch\n*** Update File: m.py\n@@\n def b():\n-    return 22\n+    return 3\n*** Add File: n.txt\n+n\n*** End Patch",
    });
    const lines = output.split("\n");
    expect(lines[0]).toBe("Update m.py failed: Invalid Context 0:");
    expect(output).toContain("Closest match in m.py (lines 1-8):");
    expect(output).toContain("5|     return 2");
    expect(lines.at(-2)).toBe("Added n.txt: Patch applied.");
    expect(lines.at(-1)).toBe(PARTIAL_APPLY_NOTE);
    expect(applyPatchSucceeded(output)).toBe(false);
    expect(files.get("m.py")).toBe(PY);
    expect(files.get("n.txt")).toBe("n\n");
  });

  test("out-of-order hunks are applied in file order", async () => {
    const { session, files } = memorySession({ "m.py": PY });
    const output = await call(applyPatchTool(session, robust()), {
      patch:
        "*** Begin Patch\n*** Update File: m.py\n@@\n def c():\n-    return 3\n+    return 30\n@@\n def a():\n-    return 1\n+    return 10\n*** End Patch",
    });
    expect(output).toBe("Patch applied.");
    expect(files.get("m.py")).toBe(
      PY.replace("return 1", "return 10").replace("return 3", "return 30"),
    );
  });

  test("`then` runs after a robust patch that fully applied", async () => {
    const { session, files, commands } = memorySession();
    const output = await call(applyPatchTool(session, robust()), {
      patch: "*** Begin Patch\n*** Add File: empty.txt\n*** End Patch",
      then: "ls",
    });
    expect(files.get("empty.txt")).toBe("");
    expect(commands).toEqual(["ls"]);
    expect(output.startsWith("Patch applied.\n\nthen:\n")).toBe(true);
  });

  test("a single applied section stays plain; several are named, deletes and moves included", async () => {
    const { session, files, commands } = memorySession({ "m.py": PY, "old.txt": "x\n" });
    const tool = applyPatchTool(session, robust());
    expect(
      await call(tool, { patch: "*** Begin Patch\n*** Add File: one.txt\n+1\n*** End Patch" }),
    ).toBe("Patch applied.");
    const output = await call(tool, {
      patch:
        "*** Begin Patch\n*** Update File: m.py\n*** Move to: n.py\n@@\n def a():\n-    return 1\n+    return 10\n*** Delete File: old.txt\n*** End Patch",
      then: "pytest",
    });
    expect(output.split("\n\nthen:\n")[0]).toBe(
      "Updated m.py (moved to n.py): Patch applied.\nDeleted old.txt: Patch applied.",
    );
    expect(commands).toEqual(["pytest"]);
    expect(files.has("old.txt")).toBe(false);
    expect(files.get("n.py")).toContain("return 10");
  });

  test("`then` does not run when a section failed", async () => {
    const { session, commands } = memorySession({ "m.py": PY });
    const output = await call(applyPatchTool(session, robust()), {
      patch:
        "*** Begin Patch\n*** Add File: ok.txt\n+ok\n*** Update File: m.py\n@@\n-nope\n+yes\n*** End Patch",
      then: "pytest",
    });
    expect(commands).toEqual([]);
    expect(output).toContain("Added ok.txt: Patch applied.\nUpdate m.py failed: Invalid Context");
    expect(output).toContain(
      `${PARTIAL_APPLY_NOTE}\n\nthen: not run because the patch did not apply.`,
    );
  });

  test("applyPatchSucceeded accepts named section results only when all applied", () => {
    expect(applyPatchSucceeded("Added a: Patch applied.\nUpdated b: Patch applied.")).toBe(true);
    expect(
      applyPatchSucceeded("Added a: Patch applied.\nUpdate b failed: Invalid Context 0:"),
    ).toBe(false);
    expect(applyPatchSucceeded(`Added a: Patch applied.\n${PARTIAL_APPLY_NOTE}`)).toBe(false);
  });
});
