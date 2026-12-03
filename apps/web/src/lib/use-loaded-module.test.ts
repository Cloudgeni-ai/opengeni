import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";
import { moduleLoader } from "./use-loaded-module";

describe("moduleLoader", () => {
  test("imports once and reports the loaded module", async () => {
    let calls = 0;
    const loader = moduleLoader(async () => {
      calls += 1;
      return { value: 7 };
    });
    expect(loader.loaded()).toBeNull();
    const [first, second] = await Promise.all([loader.load(), loader.load()]);
    expect(first).toBe(second);
    expect(await loader.load()).toBe(first);
    expect(loader.loaded()).toBe(first);
    expect(calls).toBe(1);
  });

  test("retries after a failed download", async () => {
    let calls = 0;
    const loader = moduleLoader(async () => {
      calls += 1;
      if (calls === 1) throw new Error("offline");
      return "ok";
    });
    await expect(loader.load()).rejects.toThrow("offline");
    expect(loader.loaded()).toBeNull();
    expect(await loader.load()).toBe("ok");
    expect(calls).toBe(2);
  });
});

describe("Console pages keep chat and YAML code off their first load", () => {
  const read = (file: string) => readFileSync(path.join(import.meta.dir, file), "utf8");
  const staticImports = (source: string) =>
    [...source.matchAll(/^import\s+(?!type\b)[^;]*?from\s+"([^"]+)"/gms)].map((m) => m[1]);

  test("organization agents load YAML only on demand", () => {
    expect(staticImports(read("organization-agents.ts"))).not.toContain("yaml");
  });

  test("the session page loads its transcript on demand", () => {
    const imports = staticImports(read("../routes/console/session-detail.tsx"));
    expect(imports).not.toContain("@opengeni/react/session-ui");
    expect(imports).not.toContain("./session-transcript");
  });

  test("the agent page loads its editor and test chat on demand", () => {
    const imports = staticImports(read("../routes/console/agent-detail.tsx"));
    expect(imports).not.toContain("./agent-editor");
    expect(imports).not.toContain("./agent-test-chat");
  });
});
