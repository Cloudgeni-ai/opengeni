import { describe, expect, test } from "bun:test";
import { mkdir, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { FunctionTool } from "@openai/agents";
import { UnixLocalSandboxClient } from "@openai/agents/sandbox/local";

import {
  Manifest,
  SandboxWorkspaceReadNotFoundError,
  type SandboxSessionLike,
} from "@openai/agents/sandbox";
import {
  NotFoundError as ModalNotFoundError,
  SandboxFilesystemError,
  SandboxFilesystemNotADirectoryError,
  SandboxFilesystemNotFoundError,
  SandboxFilesystemPermissionError,
} from "modal";
import { ErrorCode } from "@opengeni/agent-proto";
import { testSettings } from "@opengeni/testing/settings";

import { buildAgentCapabilities, repositoryWorkspaceSkillPathsOption } from "../src";
import {
  markModelPreparationFirstSandboxOperation,
  type ModelPreparationMeasurement,
  recordModelPreparationMeasurement,
  withModelPreparationObserver,
} from "../src/model-preparation-diagnostics";
import {
  agentErrorToControlError,
  offlineAgentError,
  SelfhostedControlError,
  timeoutAgentError,
} from "../src/sandbox/selfhosted/control-rpc";
import { RoutingBackendRecoveryRequiredError } from "../src/sandbox/routing/routing-session/errors";
import {
  ChannelASymlinkPathError,
  ChannelAUnavailableError,
  ChannelAValidationError,
} from "../src/sandbox/channel-a/errors";
import {
  discoverWorkspaceSkills,
  workspaceSkills,
  type RepositorySkillsIndex,
  type WorkspaceSkillsCapability,
} from "../src/workspace-skills";

/** The index a run publishes, as the model reads it; null when there is nothing to show. */
function indexText(index: RepositorySkillsIndex | null): string | null {
  return index && !index.empty ? index.text : null;
}

async function publishedIndex(capability: WorkspaceSkillsCapability): Promise<string | null> {
  return indexText(await capability.index());
}

describe("workspace repository skills", () => {
  test("bounded discovery preserves deterministic output and reduces remote critical path", async () => {
    const latency = Number(process.env.OPENGENI_SKILL_BENCHMARK_PROVIDER_MS ?? 10);
    const files = Object.fromEntries(
      Array.from({ length: 14 }, (_, index) => [
        `root${index % 8}/skill${String(index).padStart(2, "0")}/SKILL.md`,
        `# Skill ${index}`,
      ]),
    );
    const session = fakeSession(files);
    const listDir = session.listDir!;
    const readFile = session.readFile!;
    let active = 0;
    let peak = 0;
    let operations = 0;
    let providerOperations = 0;
    const delay = async <T>(op: () => Promise<T>, count: number): Promise<T> => {
      active++;
      peak = Math.max(peak, active);
      operations++;
      providerOperations += count;
      // Reads use two provider operations in the measured Modal adapter.
      await Bun.sleep(latency * count);
      try {
        return await op();
      } finally {
        active--;
      }
    };
    session.listDir = (args) => delay(() => listDir(args), 1);
    session.readFile = (args) => delay(() => readFile(args), 2);
    const started = performance.now();
    const skills = await discoverWorkspaceSkills(
      session,
      Array.from({ length: 8 }, (_, index) => ({ path: `root${index}`, source: `root${index}` })),
    );
    const elapsed = performance.now() - started;
    expect(skills.map((skill) => skill.name)).toEqual(
      Array.from({ length: 14 }, (_, index) => `skill${String(index).padStart(2, "0")}`),
    );
    expect(operations).toBe(36);
    expect(providerOperations).toBe(50);
    expect(peak).toBe(8);
    expect(active).toBe(0);
    // Measure the same fixture with a serialized transport as well. The opt-in
    // 220ms setting reproduces the reported remote latency without cloud costs.
    let tail = Promise.resolve();
    const serial = <T>(op: () => Promise<T>, count: number): Promise<T> => {
      const result = tail.then(async () => {
        await Bun.sleep(latency * count);
        return op();
      });
      tail = result.then(() => {});
      return result;
    };
    session.listDir = (args) => serial(() => listDir(args), 1);
    session.readFile = (args) => serial(() => readFile(args), 2);
    const serialStarted = performance.now();
    expect(
      await discoverWorkspaceSkills(
        session,
        Array.from({ length: 8 }, (_, index) => ({ path: `root${index}`, source: `root${index}` })),
      ),
    ).toEqual(skills);
    const serialElapsed = performance.now() - serialStarted;
    expect(elapsed).toBeLessThan(serialElapsed * 0.7);
    console.info(
      `Skill discovery fixture: 50 simulated provider ops at ${latency}ms, serial ${serialElapsed.toFixed(1)}ms, bounded ${elapsed.toFixed(1)}ms, peak ${peak}`,
    );
  }, 20_000);

  test("abort drains started reads and schedules no later roots", async () => {
    const session = fakeSession({});
    const aborted = Object.assign(new Error("cancelled"), { code: "ABORT_ERR" });
    let calls = 0;
    let active = 0;
    session.listDir = async () => {
      const index = calls++;
      active++;
      await Bun.sleep(index === 0 ? 1 : 10);
      active--;
      if (index === 0) throw aborted;
      return [];
    };
    await expect(
      discoverWorkspaceSkills(
        session,
        Array.from({ length: 30 }, (_, index) => ({ path: `root${index}`, source: "test" })),
      ),
    ).rejects.toBe(aborted);
    expect(calls).toBe(8);
    expect(active).toBe(0);
  });

  for (const [description, expected] of [
    ["|-\n  First line.\n  Second line.", "First line.\nSecond line."],
    [">-\n  First paragraph.\n\n  Second paragraph.", "First paragraph.\nSecond paragraph."],
  ]) {
    test(`capability preparation accepts multiline YAML ${description!.slice(0, 2)}`, async () => {
      const markdown = `---\nname: example\ndescription: ${description}\n---\n# Guidance`;
      const capability = workspaceSkills([{ path: ".agents/skills", source: "repository" }]).bind(
        fakeSession({ ".agents/skills/example/SKILL.md": markdown }),
      );
      const instructions = await publishedIndex(capability);
      const descriptor = JSON.parse(
        instructions!
          .split("\n")
          .find((line) => line.startsWith("- {"))!
          .slice(2),
      );
      expect(descriptor.description).toBe(expected);
      const reader = capability.tools()[0]!;
      if (reader.type !== "function") throw new Error("missing reader");
      const output = JSON.parse(
        (await reader.invoke(undefined!, JSON.stringify({ skill: descriptor.id }))) as string,
      );
      expect(output.files[0].content).toBe(markdown);
    });
  }

  test.skipIf(process.platform === "win32")(
    "Unix-local discovery excludes symlink Skill entrypoints consistently with reading",
    async () => {
      const session = await new UnixLocalSandboxClient().create(
        new Manifest({ root: "/workspace" }),
      );
      try {
        const root = session.state.workspaceRootPath;
        for (const name of ["ordinary", "linked"])
          await mkdir(join(root, ".agents/skills", name), { recursive: true });
        const markdown = "---\nname: linked\ndescription: Linked guidance.\n---\n# Linked";
        await writeFile(join(root, "shared-skill.md"), markdown);
        await symlink("../../../shared-skill.md", join(root, ".agents/skills/linked/SKILL.md"));
        await writeFile(join(root, ".agents/skills/ordinary/SKILL.md"), "# Ordinary");
        await symlink(
          "../../../shared-skill.md",
          join(root, ".agents/skills/ordinary/reference.md"),
        );
        // Actual adapter behavior: direct reads follow the symlink, listing marks it other.
        expect(
          new TextDecoder().decode(
            await session.readFile({ path: ".agents/skills/linked/SKILL.md" }),
          ),
        ).toBe(markdown);
        expect((await session.listDir({ path: ".agents/skills/linked" }))[0]?.type).toBe("other");
        const capability = workspaceSkills([{ path: ".agents/skills", source: "repository" }]).bind(
          session,
        );
        const instructions = await publishedIndex(capability);
        expect(instructions).not.toContain('"name":"linked"');
        expect(instructions).toContain('"name":"ordinary"');
        const reader = capability.tools()[0]!;
        if (reader.type !== "function") throw new Error("missing reader");
        const call = (args: object) =>
          reader.invoke(
            undefined!,
            JSON.stringify({ skill: "repository:.agents/skills/ordinary/SKILL.md", ...args }),
          );
        expect(JSON.parse((await call({ listFiles: true })) as string).paths).toEqual(["SKILL.md"]);
        expect(JSON.parse((await call({})) as string).files[0].content).toBe("# Ordinary");
        expect(await call({ paths: ["reference.md"] })).toContain("unavailable");
      } finally {
        await session.delete();
      }
    },
  );

  test("repository YAML descriptions preserve folded text", async () => {
    const session = fakeSession({
      ".agents/skills/opengeni/SKILL.md":
        "---\nname: opengeni\ndescription: >-\n  Maintain Opengeni\n  source code.\n---\n# Guidance",
    });
    const entries = await discoverWorkspaceSkills(session, [
      { path: ".agents/skills", source: "repository" },
    ]);
    expect(entries[0]?.description).toBe("Maintain Opengeni source code.");
  });

  test("a deferred index never touches the workspace before the model runs", async () => {
    const session = fakeSession({
      ".agents/skills/opengeni/SKILL.md":
        "---\nname: opengeni\ndescription: Maintain Opengeni.\n---\n# Guidance",
    });
    let operations = 0;
    const listDir = session.listDir!;
    const readFile = session.readFile!;
    session.listDir = async (args) => {
      operations++;
      return listDir(args);
    };
    session.readFile = async (args) => {
      operations++;
      return readFile(args);
    };
    const capability = workspaceSkills(
      [
        { path: ".agents/skills", source: "workspace .agents/skills" },
        { path: "repos/app/.claude/skills", source: "repos/app/.claude/skills" },
      ],
      [],
      [],
      { deferred: true },
    ).bind(session);

    const instructions = await capability.instructions();
    expect(operations).toBe(0);
    expect(await capability.index()).toBeNull();
    expect(instructions).toContain("## Repository skills");
    expect(instructions).toContain("look in those folders yourself");
    expect(instructions).toContain(".agents/skills, repos/app/.claude/skills");
    // No skill is listed, and the notice says how to name one: repository:
    // and the SKILL.md path from the workspace root, shown with a real folder.
    expect(instructions).not.toContain("repository:.agents/skills/opengeni");
    expect(instructions).toContain("(paths from the workspace root)");
    expect(instructions).toContain("such as repository:.agents/skills/<folder>/SKILL.md");

    // The reader still discovers live when a tool asks for an exact skill, and
    // its description names skills the way the notice does.
    const tool = capability
      .tools()
      .find(
        (candidate) => candidate.type === "function" && candidate.name === "repository_skill_read",
      );
    if (tool?.type !== "function") throw new Error("missing reader");
    expect(tool.description).toContain(
      "repository: followed by its SKILL.md path from the workspace root",
    );
    expect(tool.description).not.toContain("Repository skills index");
    // A wrong name is told the identifiers that exist.
    const miss = (await tool.invoke(
      undefined!,
      JSON.stringify({ skill: "repository:.agents/skills/opengeni" }),
    )) as string;
    // There is no index on these turns, so the miss does not point at one.
    expect(miss).toContain("No repository skill has this identifier.");
    expect(miss).not.toContain("index");
    expect(miss).toContain("repository:.agents/skills/opengeni/SKILL.md");
    const result = JSON.parse(
      (await tool.invoke(
        undefined!,
        JSON.stringify({ skill: "repository:.agents/skills/opengeni/SKILL.md" }),
      )) as string,
    );
    expect(result.files[0].content).toContain("# Guidance");
    expect(operations).toBeGreaterThan(0);
  });

  test("a deferred reader discovers again after a failed first attempt", async () => {
    const session = fakeSession({ ".agents/skills/opengeni/SKILL.md": "# Guidance" });
    const listDir = session.listDir!;
    let failures = 1;
    session.listDir = async (args) => {
      if (failures-- > 0) throw new Error("transient provision failure");
      return listDir(args);
    };
    const reader = deferredReader(session);
    const id = JSON.stringify({ skill: "repository:.agents/skills/opengeni/SKILL.md" });
    // The reader is often the first workspace operation; its failure surfaces
    // on that call and does not stick for the rest of the run.
    expect(String(await reader.invoke(undefined!, id))).toContain("transient provision failure");
    const result = JSON.parse((await reader.invoke(undefined!, id)) as string);
    expect(result.files[0].content).toContain("# Guidance");
  });

  test("a deferred reader says the workspace is unreachable, then reads once it answers", async () => {
    const session = fakeSession({ ".agents/skills/opengeni/SKILL.md": "# Guidance" });
    const listDir = session.listDir!;
    let failures = 1;
    session.listDir = async (args) => {
      if (failures-- > 0) throw agentErrorToControlError(offlineAgentError(undefined, true));
      return listDir(args);
    };
    const reader = deferredReader(session);
    const id = JSON.stringify({ skill: "repository:.agents/skills/opengeni/SKILL.md" });
    const miss = String(await reader.invoke(undefined!, id));
    expect(miss).toContain("the workspace is unreachable");
    expect(miss).not.toContain("No repository skills were found");
    const result = JSON.parse((await reader.invoke(undefined!, id)) as string);
    expect(result.files[0].content).toContain("# Guidance");
  });

  test("concurrent deferred reads share one discovery, and both retry after it fails", async () => {
    const session = fakeSession({ ".agents/skills/opengeni/SKILL.md": "# Guidance" });
    const listDir = session.listDir!;
    let discoveries = 0;
    let failing = true;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    session.listDir = async (args) => {
      if (args.path === ".agents/skills") discoveries++;
      if (failing) {
        await gate;
        throw new Error("transient provision failure");
      }
      return listDir(args);
    };
    const reader = deferredReader(session);
    const id = JSON.stringify({ skill: "repository:.agents/skills/opengeni/SKILL.md" });
    const pending = [reader.invoke(undefined!, id), reader.invoke(undefined!, id)];
    // Both reads are waiting on the same discovery before it fails.
    await Bun.sleep(10);
    release();
    for (const output of await Promise.all(pending))
      expect(String(output)).toContain("transient provision failure");
    expect(discoveries).toBe(1);
    failing = false;
    const results = await Promise.all([
      reader.invoke(undefined!, id),
      reader.invoke(undefined!, id),
    ]);
    for (const output of results)
      expect(JSON.parse(output as string).files[0].content).toContain("# Guidance");
    expect(discoveries).toBe(2);
  });

  test("a deferred miss names skipped skill folders and why", async () => {
    const session = fakeSession({
      ".agents/skills/release/SKILL.md":
        "---\nname: release\ndescription: Repository release instructions.\n---\n",
    });
    const reader = deferredReader(session, ["release"]);
    const miss = String(
      await reader.invoke(
        undefined!,
        JSON.stringify({ skill: "repository:.agents/skills/release/SKILL.md" }),
      ),
    );
    expect(miss).toContain("No repository skills were found.");
    expect(miss).toContain("Skipped: .agents/skills/release");
  });

  test("agent capabilities keep a deferred repository index through SDK clone and bind", async () => {
    const session = fakeSession({ ".agents/skills/example/SKILL.md": "# Example" });
    session.listDir = async () => {
      throw new Error("the workspace must not be prepared before the model runs");
    };
    const capabilities = buildAgentCapabilities(testSettings(), [], {
      ...repositoryWorkspaceSkillPathsOption([
        { kind: "repository", uri: "https://github.com/example/app", ref: "main" },
      ]),
      deferRepositorySkillIndex: true,
      structuredToolTransport: false,
    });
    const capability = capabilities.find((entry) => entry.type === "workspace-skills")!;
    const bound = capability.clone().bind(session) as WorkspaceSkillsCapability;
    const instructions = await bound.instructions();
    expect(instructions).toContain("## Repository skills");
    expect(await bound.index()).toBeNull();
  });

  test("advertised repository skills have an explicit live reader", async () => {
    const session = fakeSession({
      ".agents/skills/opengeni/SKILL.md":
        "---\nname: opengeni\ndescription: Maintain Opengeni.\n---\n# Guidance",
    });
    const capability = workspaceSkills([{ path: ".agents/skills", source: "repository" }]).bind(
      session,
    );
    const instructions = await publishedIndex(capability);
    expect(instructions).toContain('"reader":"repository_skill_read"');
    const tool = capability
      .tools()
      .find(
        (candidate) => candidate.type === "function" && candidate.name === "repository_skill_read",
      );
    expect(tool).toBeDefined();
    if (tool?.type !== "function") throw new Error("missing reader");
    expect(tool.description).toContain("Name a skill by its exact repository: identifier");
    const result = JSON.parse(
      (await tool.invoke(
        undefined!,
        JSON.stringify({ skill: "repository:.agents/skills/opengeni/SKILL.md" }),
      )) as string,
    );
    expect(result.files[0].content).toContain("# Guidance");
  });

  test("repository reader uses exact paths, reads live content, and inventories without file bodies", async () => {
    const session = fakeSession({
      ".agents/skills/example/SKILL.md": "# Example",
      ".agents/skills/example/references/readme.md": "original",
    });
    const capability = workspaceSkills([{ path: ".agents/skills", source: "repository" }])
      .bind(session)
      .bindRunAs("agent");
    await publishedIndex(capability);
    const read = session.readFile!;
    const calls: string[] = [];
    session.readFile = async (args) => {
      expect(args.runAs).toBe("agent");
      calls.push(args.path);
      return args.path.endsWith("readme.md") ? "edited" : read(args);
    };
    const tool = capability.tools()[0]!;
    if (tool.type !== "function") throw new Error("missing reader");
    const skill = "repository:.agents/skills/example/SKILL.md";
    const invoke = (args: object) => tool.invoke(undefined!, JSON.stringify({ skill, ...args }));
    expect(JSON.parse((await invoke({ listFiles: true })) as string).paths).toEqual([
      "SKILL.md",
      "references/readme.md",
    ]);
    expect(calls).toEqual([]);
    expect(JSON.parse((await invoke({ paths: ["references/readme.md"] })) as string).files).toEqual(
      [{ path: "references/readme.md", content: "edited" }],
    );
    expect(calls).toEqual([".agents/skills/example/references/readme.md"]);
    for (const args of [
      { paths: ["../outside"] },
      { paths: ["/etc/passwd"] },
      { paths: ["SKILL.md", "SKILL.md"] },
      { listFiles: true, paths: ["SKILL.md"] },
      { skill: "example" },
      { skill: "repository:other/SKILL.md" },
    ]) {
      expect(await invoke(args)).toContain("Error");
    }
    expect(calls).toHaveLength(1);
    session.readFile = async () => "x".repeat(512 * 1024);
    expect(await invoke({})).toContain("exceed");
    // Inner file output fits exactly, but source metadata must also fit the final envelope.
    const overhead = JSON.stringify({ files: [{ path: "SKILL.md", content: "" }] }).length;
    session.readFile = async () => "x".repeat(512 * 1024 - overhead);
    expect(await invoke({})).toContain("response exceeds");
    session.listDir = async () => [];
    expect(await invoke({})).toContain("unavailable");
  });

  test("repository tool authorization survives SDK clone and bind", async () => {
    let authorized = true;
    const caps = buildAgentCapabilities(testSettings(), [], {
      workspaceSkillPaths: [{ path: ".agents/skills", source: "repository" }],
      authorizeAttemptExecution: () => {
        if (!authorized) throw new Error("attempt ended");
      },
      structuredToolTransport: false,
    });
    const original = caps.find((entry) => entry.type === "workspace-skills")!;
    const bound = original
      .clone()
      .bind(fakeSession({ ".agents/skills/example/SKILL.md": "# Example" }));
    const tool = bound
      .tools()
      .find((entry) => entry.type === "function" && entry.name === "repository_skill_read")!;
    if (tool.type !== "function") throw new Error("missing reader");
    await bound.instructions(new Manifest({ root: "/workspace" }));
    expect(
      await tool.invoke(
        undefined!,
        JSON.stringify({ skill: "repository:.agents/skills/example/SKILL.md" }),
      ),
    ).toContain("# Example");
    authorized = false;
    await expect(
      tool.invoke(
        undefined!,
        JSON.stringify({ skill: "repository:.agents/skills/example/SKILL.md" }),
      ),
    ).rejects.toThrow("attempt ended");
  });

  test("rebound repository capability cannot reuse another sandbox's catalog", async () => {
    const capability = workspaceSkills([{ path: ".agents/skills", source: "repository" }]).bind(
      fakeSession({ ".agents/skills/example/SKILL.md": "# Example" }),
    );
    expect(await publishedIndex(capability)).toContain("example");
    const rebound = capability.clone().bind(fakeSession({})) as WorkspaceSkillsCapability;
    expect(await publishedIndex(rebound)).toBeNull();
  });

  for (const Missing of [SandboxFilesystemNotFoundError, SandboxWorkspaceReadNotFoundError]) {
    test(`skips optional roots and SKILL.md with real ${Missing.name}`, async () => {
      const session = fakeSession({ ".agents/skills/example/SKILL.md": "# Example" });
      const listDir = session.listDir!;
      session.listDir = async (args) => {
        if (args.path === ".claude/skills") throw new Missing("path missing");
        return await listDir(args);
      };
      session.readFile = async () => {
        throw new Missing("SKILL.md missing");
      };
      await expect(
        discoverWorkspaceSkills(session, [
          { path: ".claude/skills", source: "claude" },
          { path: ".agents/skills", source: "agents" },
        ]),
      ).resolves.toEqual([]);
    });
  }
  for (const code of ["rotation_in_progress", "EACCES", "ECONNRESET", "ABORT_ERR"]) {
    test(`propagates directory ${code} after draining the bounded in-flight roots`, async () => {
      const failure = Object.assign(new Error(code), { code });
      let calls = 0;
      const session = fakeSession({});
      session.listDir = async () => {
        calls++;
        throw failure;
      };
      await expect(
        discoverWorkspaceSkills(session, [
          { path: ".agents/skills", source: "agents" },
          { path: ".claude/skills", source: "claude" },
        ]),
      ).rejects.toBe(failure);
      expect(calls).toBe(2);
    });

    test(`propagates skill file ${code}`, async () => {
      const failure = Object.assign(new Error(code), { code });
      const session = fakeSession({ ".agents/skills/example/SKILL.md": "# Example" });
      session.readFile = async () => {
        throw failure;
      };
      await expect(
        discoverWorkspaceSkills(session, [{ path: ".agents/skills", source: "agents" }]),
      ).rejects.toBe(failure);
    });
  }

  test("does not confuse a provider not-found with a missing skill path", async () => {
    const failure = new Error("sandbox not found");
    const session = fakeSession({});
    session.listDir = async () => {
      throw failure;
    };
    await expect(
      discoverWorkspaceSkills(session, [{ path: ".agents/skills", source: "agents" }]),
    ).rejects.toBe(failure);
  });
  test("does not add workspace probes when no repository is attached", () => {
    expect(repositoryWorkspaceSkillPathsOption([])).toEqual({});
    expect(
      repositoryWorkspaceSkillPathsOption([
        {
          kind: "file",
          fileId: "6c9dc458-aa03-4543-b92f-cbcf483c4f2d",
          mountPath: "files/input",
        },
      ]),
    ).toEqual({});
  });

  test("checks both a connected-machine root and managed repository mounts", () => {
    expect(
      repositoryWorkspaceSkillPathsOption([
        {
          kind: "repository",
          uri: "https://example.com/example/project.git",
          ref: "main",
          mountPath: "repos/example/project",
        },
      ]),
    ).toEqual({
      workspaceSkillPaths: [
        { path: ".agents/skills", source: "workspace .agents/skills" },
        { path: ".claude/skills", source: "workspace .claude/skills" },
        {
          path: "repos/example/project/.agents/skills",
          source: "repos/example/project/.agents/skills",
        },
        {
          path: "repos/example/project/.claude/skills",
          source: "repos/example/project/.claude/skills",
        },
      ],
    });
  });

  test("discovers real workspace paths and deduplicates identical aliases", async () => {
    const skill = `---
name: release
description: Prepare a safe release.
---

# Release
`;
    const session = fakeSession({
      ".agents/skills/release/SKILL.md": skill,
      ".agents/skills/release/references/checklist.md": "verify\n",
      ".claude/skills/release/SKILL.md": skill,
      ".claude/skills/release/references/checklist.md": "verify\n",
    });
    const skills = await discoverWorkspaceSkills(session, [
      { path: ".agents/skills", source: ".agents/skills" },
      { path: ".claude/skills", source: ".claude/skills" },
    ]);
    expect(skills).toHaveLength(1);
    expect(skills[0]).toMatchObject({
      name: "release",
      description: "Prepare a safe release.",
      path: ".agents/skills/release/SKILL.md",
    });
  });

  test("records repository skill discovery duration and search-root count", async () => {
    const measurements: ModelPreparationMeasurement[] = [];
    const session = fakeSession({
      ".agents/skills/release/SKILL.md":
        "---\nname: release\ndescription: Prepare a safe release.\n---\n",
    });

    await withModelPreparationObserver(
      (measurement) => measurements.push(measurement),
      () =>
        discoverWorkspaceSkills(session, [
          { path: ".agents/skills", source: ".agents/skills" },
          { path: ".claude/skills", source: ".claude/skills" },
        ]),
    );

    expect(measurements).toHaveLength(1);
    expect(measurements[0]).toMatchObject({
      phase: "repository_skill_discovery",
      outcome: "completed",
      count: 2,
    });
    expect(measurements[0]!.durationSeconds).toBeGreaterThanOrEqual(0);
  });

  test("excludes a nested first routed sandbox operation from discovery attribution", async () => {
    const measurements: ModelPreparationMeasurement[] = [];
    const session = fakeSession({
      ".agents/skills/release/SKILL.md":
        "---\nname: release\ndescription: Prepare a safe release.\n---\n",
    });
    const originalList = session.listDir!;
    session.listDir = async (args) => {
      const startedAt = performance.now();
      const entries = await originalList(args);
      const durationSeconds = (performance.now() - startedAt) / 1_000;
      markModelPreparationFirstSandboxOperation(durationSeconds);
      recordModelPreparationMeasurement({
        phase: "sandbox_first_routed_provider_operation",
        outcome: "completed",
        durationSeconds,
      });
      return entries;
    };

    const startedAt = performance.now();
    await withModelPreparationObserver(
      (measurement) => measurements.push(measurement),
      () =>
        discoverWorkspaceSkills(session, [{ path: ".agents/skills", source: ".agents/skills" }]),
    );
    const wallSeconds = (performance.now() - startedAt) / 1_000;
    const discoverySeconds = measurements.find(
      ({ phase }) => phase === "repository_skill_discovery",
    )!.durationSeconds;
    const routedSandboxSeconds = measurements.find(
      ({ phase }) => phase === "sandbox_first_routed_provider_operation",
    )!.durationSeconds;

    expect(discoverySeconds).toBeGreaterThanOrEqual(0);
    expect(discoverySeconds + routedSandboxSeconds).toBeLessThanOrEqual(wallSeconds);
  });

  test("records failed repository skill discovery", async () => {
    const measurements: ModelPreparationMeasurement[] = [];
    const session = {
      state: { manifest: new Manifest({ root: "/workspace" }) },
    } as SandboxSessionLike;

    await expect(
      withModelPreparationObserver(
        (measurement) => measurements.push(measurement),
        () =>
          discoverWorkspaceSkills(session, [{ path: ".agents/skills", source: ".agents/skills" }]),
      ),
    ).rejects.toThrow(
      "Workspace skill discovery requires sandbox listDir() and readFile() support",
    );
    expect(measurements).toHaveLength(1);
    expect(measurements[0]).toMatchObject({
      phase: "repository_skill_discovery",
      outcome: "failed",
      count: 1,
      failure: { errorClass: "unsupported", handling: "degraded" },
    });
  });

  test("unique skill names do not hash helper files", async () => {
    const skill = `---
name: release
description: Prepare a safe release.
---
`;
    const session = fakeSession({
      ".agents/skills/release/SKILL.md": skill,
      ".agents/skills/release/references/checklist.md": "verify\n",
      ".agents/skills/deploy/SKILL.md":
        "---\nname: deploy\ndescription: Deploy the service.\n---\n",
      ".agents/skills/deploy/scripts/run.sh": "echo deploy\n",
    });
    const reads: string[] = [];
    const listed: string[] = [];
    const originalRead = session.readFile!;
    const originalList = session.listDir!;
    session.readFile = async (args) => {
      reads.push(normalize(args.path));
      return await originalRead(args);
    };
    session.listDir = async (args) => {
      listed.push(normalize(args.path));
      return await originalList(args);
    };
    const skills = await discoverWorkspaceSkills(session, [
      { path: ".agents/skills", source: ".agents/skills" },
    ]);
    expect(skills.map((entry) => entry.name)).toEqual(["deploy", "release"]);
    expect(listed).toEqual([".agents/skills", ".agents/skills/deploy", ".agents/skills/release"]);
    expect(reads).toEqual([".agents/skills/deploy/SKILL.md", ".agents/skills/release/SKILL.md"]);
  });

  test("skips all conflicting definitions without resurrecting a third copy", async () => {
    const session = fakeSession({
      ".agents/skills/release/SKILL.md":
        "---\nname: release\ndescription: First definition.\n---\n",
      ".claude/skills/release/SKILL.md":
        "---\nname: release\ndescription: Different definition.\n---\n",
      ".third/skills/release/SKILL.md": "---\nname: release\ndescription: First definition.\n---\n",
      ".agents/skills/good/SKILL.md": "# Valid skill",
    });
    const capability = workspaceSkills([
      { path: ".agents/skills", source: ".agents/skills" },
      { path: ".claude/skills", source: ".claude/skills" },
      { path: ".third/skills", source: ".third/skills" },
    ]).bind(session);
    const instructions = await publishedIndex(capability);
    expect(instructions).toContain('"name":"good"');
    expect(instructions).not.toContain('"id":"repository:.agents/skills/release/SKILL.md"');
    expect(instructions).not.toContain('"id":"repository:.third/skills/release/SKILL.md"');
    expect(instructions).toContain('"code":"conflicting_definitions"');
    expect(instructions).toContain(".agents/skills/release/SKILL.md");
    expect(instructions).toContain(".claude/skills/release/SKILL.md");
    const reader = capability.tools()[0]!;
    if (reader.type !== "function") throw new Error("missing reader");
    expect(
      await reader.invoke(
        undefined!,
        JSON.stringify({ skill: "repository:.agents/skills/release/SKILL.md" }),
      ),
    ).toContain("Repository Skill is not in this index");
  });

  test("same name with identical SKILL.md but different helpers still conflicts", async () => {
    const skill = `---
name: release
description: Prepare a safe release.
---
`;
    const session = fakeSession({
      ".agents/skills/release/SKILL.md": skill,
      ".agents/skills/release/helper.sh": "echo a\n",
      ".claude/skills/release/SKILL.md": skill,
      ".claude/skills/release/helper.sh": "echo b\n",
    });
    await expect(
      discoverWorkspaceSkills(session, [
        { path: ".agents/skills", source: ".agents/skills" },
        { path: ".claude/skills", source: ".claude/skills" },
      ]),
    ).resolves.toEqual([]);
  });

  test("skips repository entries instead of shadowing configured skills", async () => {
    const session = fakeSession({
      ".agents/skills/release/SKILL.md":
        "---\nname: release\ndescription: Repository release instructions.\n---\n",
    });
    await expect(
      discoverWorkspaceSkills(
        session,
        [{ path: ".agents/skills", source: ".agents/skills" }],
        new Set(["release"]),
      ),
    ).resolves.toEqual([]);
    const capability = workspaceSkills(
      [{ path: ".agents/skills", source: "agents" }],
      ["release"],
    ).bind(session);
    expect(await publishedIndex(capability)).toContain('"code":"configured_name_conflict"');
  });

  test("lets native tool-bound Skills deterministically shadow workspace copies", async () => {
    const session = fakeSession({
      ".agents/skills/documents/SKILL.md":
        "---\nname: documents\ndescription: Repository copy.\n---\n",
      ".agents/skills/release/SKILL.md":
        "---\nname: release\ndescription: Repository release instructions.\n---\n",
    });
    await expect(
      discoverWorkspaceSkills(
        session,
        [{ path: ".agents/skills", source: ".agents/skills" }],
        new Set(),
        undefined,
        new Set(["documents"]),
      ),
    ).resolves.toEqual([
      expect.objectContaining({
        name: "release",
        description: "Repository release instructions.",
      }),
    ]);
  });

  const unreachableFailures: Array<[string, () => SelfhostedControlError]> = [
    [
      "no authoritative live runner connection",
      () =>
        new SelfhostedControlError({
          message: "The Connected Machine has no authoritative live runner connection.",
          code: ErrorCode.ERROR_CODE_AGENT_OFFLINE,
          reason: "agent_offline",
          retryable: false,
          agentOffline: true,
        }),
    ],
    ["transport offline", () => agentErrorToControlError(offlineAgentError(undefined, true))],
    ["control request timeout", () => agentErrorToControlError(timeoutAgentError())],
  ];
  for (const [label, unreachable] of unreachableFailures) {
    test(`an unreachable workspace (${label}) degrades repository skills instead of failing instructions`, async () => {
      const session = fakeSession({ ".agents/skills/example/SKILL.md": "# Example" });
      let calls = 0;
      session.listDir = async () => {
        calls++;
        throw unreachable();
      };
      const capability = workspaceSkills([
        { path: ".agents/skills", source: "agents" },
        { path: ".claude/skills", source: "claude" },
      ]).bind(session);
      const instructions = await publishedIndex(capability);
      expect(instructions).toContain("Repository skills could not be indexed");
      expect(instructions).not.toContain("repository_skill_read");
      // The run memoizes the degraded index: later model requests in the same
      // binding neither re-pay the unreachable cost nor change the prefix.
      expect(await publishedIndex(capability)).toBe(instructions);
      expect(calls).toBe(2);
      const reader = capability.tools()[0]!;
      if (reader.type !== "function") throw new Error("missing reader");
      // The SDK renders the reader's refusal into the tool result.
      expect(
        await reader.invoke(
          undefined!,
          JSON.stringify({ skill: "repository:.agents/skills/example/SKILL.md" }),
        ),
      ).toContain(
        // This run keeps its index, so the text does not invite a retry.
        "the workspace was unreachable when this run started. Once workspace tools respond, read the skill's SKILL.md with file tools.",
      );
      expect(calls).toBe(2);
    });
  }

  for (const offlineIndex of [0, 1]) {
    for (const offlineSettlesFirst of [true, false]) {
      test(`a concurrent genuine failure outranks an unreachable one (offline at index ${offlineIndex}, ${offlineSettlesFirst ? "offline" : "genuine"} settles first)`, async () => {
        const genuine = Object.assign(new Error("connection reset"), { code: "ECONNRESET" });
        const offline = agentErrorToControlError(offlineAgentError(undefined, true));
        const pending = new Map<string, (error: unknown) => void>();
        let bothStarted!: () => void;
        const started = new Promise<void>((resolve) => (bothStarted = resolve));
        const session = fakeSession({});
        session.listDir = ({ path }) =>
          new Promise((_, reject) => {
            pending.set(path, reject);
            if (pending.size === 2) bothStarted();
          });
        const paths = ["root0", "root1"];
        const capability = workspaceSkills(paths.map((path) => ({ path, source: path }))).bind(
          session,
        );
        // Observe the outcome now: it may settle while the reads are released.
        const outcome = publishedIndex(capability).then(
          () => undefined,
          (error: unknown) => error,
        );
        await started;
        const offlinePath = paths[offlineIndex]!;
        const genuinePath = paths[1 - offlineIndex]!;
        const order = offlineSettlesFirst
          ? [
              [offlinePath, offline],
              [genuinePath, genuine],
            ]
          : [
              [genuinePath, genuine],
              [offlinePath, offline],
            ];
        for (const [path, error] of order) {
          pending.get(path as string)!(error);
          await Bun.sleep(0);
        }
        expect(await outcome).toBe(genuine);
      });
    }
  }

  test("only unreachable failures degrade; the lowest index still wins among genuine ones", async () => {
    const first = new Error("first");
    const second = new Error("second");
    const session = fakeSession({});
    session.listDir = async ({ path }) => {
      if (path === "root0") throw agentErrorToControlError(timeoutAgentError());
      await Bun.sleep(path === "root1" ? 5 : 1);
      throw path === "root1" ? first : second;
    };
    await expect(
      discoverWorkspaceSkills(
        session,
        ["root0", "root1", "root2"].map((path) => ({ path, source: path })),
      ),
    ).rejects.toBe(first);
  });

  test("an unreachable skill file read mid-discovery also degrades", async () => {
    const session = fakeSession({ ".agents/skills/example/SKILL.md": "# Example" });
    session.readFile = async () => {
      throw agentErrorToControlError(timeoutAgentError());
    };
    const capability = workspaceSkills([{ path: ".agents/skills", source: "agents" }]).bind(
      session,
    );
    expect(await publishedIndex(capability)).toContain("Repository skills could not be indexed");
  });

  test("a later run discovers repository skills once the workspace is reachable again", async () => {
    const session = fakeSession({ ".agents/skills/example/SKILL.md": "# Example" });
    const listDir = session.listDir!;
    let offline = true;
    session.listDir = async (args) => {
      if (offline) throw agentErrorToControlError(offlineAgentError(undefined, true));
      return await listDir(args);
    };
    const template = workspaceSkills([{ path: ".agents/skills", source: "agents" }]);
    const first = template.clone().bind(session);
    expect(await publishedIndex(first)).toContain("Repository skills could not be indexed");
    offline = false;
    // The SDK clones and rebinds capabilities for every run; the degraded
    // result must not carry over as an authoritative empty index.
    const second = first.clone().bind(session);
    const instructions = await publishedIndex(second);
    expect(instructions).toContain("repository:.agents/skills/example/SKILL.md");
    expect(instructions).not.toContain("could not be indexed");
  });

  const reachableFailures: Array<[string, () => unknown]> = [
    [
      "fenced control error",
      () =>
        new SelfhostedControlError({
          message: "fenced",
          code: ErrorCode.ERROR_CODE_FENCED,
          reason: null,
          retryable: true,
          fenced: true,
        }),
    ],
    ["untyped error mentioning offline", () => new Error("agent offline: timed out")],
    [
      "untyped error shaped like an offline control error",
      () => Object.assign(new Error("offline"), { agentOffline: true, reason: "agent_offline" }),
    ],
  ];
  for (const [label, failure] of reachableFailures) {
    test(`repository skill instructions still fail on a ${label}`, async () => {
      const error = failure();
      const session = fakeSession({});
      session.listDir = async () => {
        throw error;
      };
      const capability = workspaceSkills([{ path: ".agents/skills", source: "agents" }]).bind(
        session,
      );
      await expect(publishedIndex(capability)).rejects.toBe(error);
    });
  }

  // The workspace answered, but one search path or skill folder could not be
  // used. Only that entry is skipped, with a reason, on every backend
  // including Modal; skills from other search paths stay indexed.
  const machineAnswer = (code: ErrorCode) =>
    agentErrorToControlError({ code, message: "refused", retryable: false, detail: {} });
  const skippableFailures: Array<[string, () => unknown, string]> = [
    [
      "Modal permission error",
      () => new SandboxFilesystemPermissionError("permission denied"),
      "permission_denied",
    ],
    [
      "errno permission error from a filesystem call",
      () => Object.assign(new Error("EACCES"), { code: "EACCES", syscall: "scandir" }),
      "permission_denied",
    ],
    [
      "Modal not-a-directory error",
      () => new SandboxFilesystemNotADirectoryError("not a directory"),
      "filesystem",
    ],
    [
      "symlinked search path refused by the file API",
      () => new ChannelAValidationError("path resolves through a symlink"),
      "filesystem",
    ],
    [
      "errno not-a-directory from a filesystem call",
      () => Object.assign(new Error("ENOTDIR"), { code: "ENOTDIR", syscall: "scandir" }),
      "filesystem",
    ],
    [
      "Connected Machine consent refusal",
      () => machineAnswer(ErrorCode.ERROR_CODE_CONSENT_REQUIRED),
      "machine_refused",
    ],
    ["Connected Machine OS error", () => machineAnswer(ErrorCode.ERROR_CODE_OS), "machine_refused"],
    [
      "Connected Machine unknown run-as user",
      () => machineAnswer(ErrorCode.ERROR_CODE_RUN_AS_UNKNOWN_USER),
      "machine_refused",
    ],
    [
      "Connected Machine oversized reply",
      () => machineAnswer(ErrorCode.ERROR_CODE_PAYLOAD_TOO_LARGE),
      "machine_refused",
    ],
  ];
  for (const [label, failure, errorClass] of skippableFailures) {
    test(`${label} skips only that search path with a reason`, async () => {
      const session = fakeSession({
        ".agents/skills/example/SKILL.md": "---\nname: example\ndescription: Example\n---\n",
      });
      const listDir = session.listDir!;
      let calls = 0;
      session.listDir = async (args) => {
        calls++;
        if (args.path === ".claude/skills") throw failure();
        return listDir(args);
      };
      const capability = workspaceSkills([
        { path: ".claude/skills", source: "claude" },
        { path: ".agents/skills", source: "agents" },
      ]).bind(session);
      const instructions = await publishedIndex(capability);
      expect(instructions).toContain("repository:.agents/skills/example/SKILL.md");
      expect(instructions).toContain(
        `### Skipped repository skills\nThese repository entries were omitted because their folders could not be read or their metadata or names conflict. Other skills remain available; correct the source files to use the omitted entries.\n- {"code":"unreadable_search_path","paths":[".claude/skills"],"reason":"${errorClass}"}`,
      );
      const measurements: ModelPreparationMeasurement[] = [];
      await withModelPreparationObserver(
        (measurement) => measurements.push(measurement),
        () =>
          discoverWorkspaceSkills(session, [
            { path: ".claude/skills", source: "claude" },
            { path: ".agents/skills", source: "agents" },
          ]),
      );
      expect(measurements).toEqual([
        expect.objectContaining({ outcome: "completed", skipped: [errorClass] }),
      ]);
      const callsAfterFirst = calls;
      expect(await publishedIndex(capability)).toBe(instructions);
      expect(calls).toBe(callsAfterFirst);
    });
  }

  test("a symlinked search path is skipped without a model-visible warning", async () => {
    const session = fakeSession({
      ".agents/skills/example/SKILL.md": "---\nname: example\ndescription: Example\n---\n",
    });
    const listDir = session.listDir!;
    session.listDir = async (args) => {
      if (args.path === ".claude/skills")
        throw new ChannelASymlinkPathError("directory path must not be a symbolic link");
      return listDir(args);
    };
    const measurements: ModelPreparationMeasurement[] = [];
    const instructions = await withModelPreparationObserver(
      (measurement) => measurements.push(measurement),
      () =>
        workspaceSkills([
          { path: ".claude/skills", source: "claude" },
          { path: ".agents/skills", source: "agents" },
        ])
          .bind(session)
          .index()
          .then(indexText),
    );
    expect(instructions).toContain("repository:.agents/skills/example/SKILL.md");
    expect(instructions).not.toContain("Skipped repository skills");
    expect(measurements).toEqual([
      expect.objectContaining({
        phase: "repository_skill_discovery",
        outcome: "completed",
        skipped: ["symlink"],
      }),
    ]);
  });

  test("a symlinked search path without an indexed sibling is listed", async () => {
    const session = fakeSession({
      "repo/.claude/skills/example/SKILL.md": "---\nname: example\ndescription: Example\n---\n",
    });
    const listDir = session.listDir!;
    session.listDir = async (args) => {
      if (args.path === ".agents/skills" || args.path === "repo/.agents/skills")
        throw new ChannelASymlinkPathError("directory path must not be a symbolic link");
      return listDir(args);
    };
    const instructions = await workspaceSkills([
      { path: ".agents/skills", source: "agents" },
      { path: ".claude/skills", source: "claude" },
      { path: "repo/.agents/skills", source: "agents" },
      { path: "repo/.claude/skills", source: "claude" },
    ])
      .bind(session)
      .index()
      .then(indexText);
    expect(instructions).toContain("repository:repo/.claude/skills/example/SKILL.md");
    // The workspace root has no indexed sibling; the repository does.
    expect(instructions).toContain(
      '- {"code":"unreadable_search_path","paths":[".agents/skills"],"reason":"symlink"}',
    );
    expect(instructions).not.toContain('"paths":["repo/.agents/skills"]');
  });

  test("an unreadable skill folder skips only that skill with a reason", async () => {
    const session = fakeSession({
      ".agents/skills/locked/SKILL.md": "---\nname: locked\n---\n",
      ".agents/skills/open/SKILL.md": "---\nname: open\ndescription: Open\n---\n",
    });
    const readFile = session.readFile!;
    session.readFile = async (args) => {
      if (args.path.includes("locked")) throw new SandboxFilesystemPermissionError("denied");
      return readFile(args);
    };
    const instructions = await workspaceSkills([{ path: ".agents/skills", source: "agents" }])
      .bind(session)
      .index()
      .then(indexText);
    expect(instructions).toContain("repository:.agents/skills/open/SKILL.md");
    expect(instructions).not.toContain("repository:.agents/skills/locked/SKILL.md");
    expect(instructions).toContain(
      '- {"code":"unreadable_skill","paths":[".agents/skills/locked"],"reason":"permission_denied"}',
    );
  });

  test("too many skill directories degrade the index with a short notice", async () => {
    const files = Object.fromEntries(
      Array.from({ length: 257 }, (_, index) => [`.agents/skills/s${index}/SKILL.md`, "# S"]),
    );
    const capability = workspaceSkills([{ path: ".agents/skills", source: "agents" }]).bind(
      fakeSession(files),
    );
    const measurements: ModelPreparationMeasurement[] = [];
    const instructions = await withModelPreparationObserver(
      (measurement) => measurements.push(measurement),
      () => publishedIndex(capability),
    );
    expect(instructions).toBe(
      "Repository skills could not be indexed (too many skill folders or files). If a repository skill matters, try reading its SKILL.md directly.",
    );
    expect(measurements).toEqual([
      expect.objectContaining({
        phase: "repository_skill_discovery",
        outcome: "failed",
        failure: { errorClass: "limit_exceeded", handling: "degraded" },
      }),
    ]);
  });

  test("a session without a filesystem API degrades instead of failing the turn", async () => {
    const capability = workspaceSkills([{ path: ".agents/skills", source: "agents" }]).bind({
      state: { manifest: new Manifest({ root: "/workspace" }) },
    } as SandboxSessionLike);
    expect(await publishedIndex(capability)).toBe(
      "Repository skills could not be indexed (this workspace cannot list files).",
    );
  });

  test("a permission failure while comparing duplicate skills degrades the whole index", async () => {
    const session = fakeSession({
      "a/deploy/SKILL.md": "---\nname: deploy\n---\n",
      "a/deploy/extra.md": "a",
      "b/deploy/SKILL.md": "---\nname: deploy\n---\n",
      "b/deploy/extra.md": "b",
    });
    const readFile = session.readFile!;
    session.readFile = async (args) => {
      if (args.path.endsWith("extra.md")) throw new SandboxFilesystemPermissionError("denied");
      return readFile(args);
    };
    const instructions = await workspaceSkills([
      { path: "a", source: "a" },
      { path: "b", source: "b" },
    ])
      .bind(session)
      .index()
      .then(indexText);
    expect(instructions).toBe(
      "Repository skills could not be indexed (permission denied). If a repository skill matters, try reading its SKILL.md directly.",
    );
  });

  // The box or its route could not answer. These reach the turn's existing
  // recovery (lease loss, route re-resolution, retry, cancellation) unmasked.
  const controlError = (input: Partial<ConstructorParameters<typeof SelfhostedControlError>[0]>) =>
    new SelfhostedControlError({
      message: "control failure",
      code: ErrorCode.ERROR_CODE_UNSPECIFIED,
      reason: null,
      retryable: false,
      ...input,
    });
  const infrastructureFailures: Array<[string, () => unknown, string]> = [
    [
      "cancellation",
      () => Object.assign(new Error("cancelled"), { code: "ABORT_ERR" }),
      "cancelled",
    ],
    ["abort", () => Object.assign(new Error("aborted"), { name: "AbortError" }), "cancelled"],
    [
      "Temporal cancellation",
      () => Object.assign(new Error("cancelled"), { name: "CancelledFailure" }),
      "cancelled",
    ],
    [
      "fenced control error",
      () => controlError({ code: ErrorCode.ERROR_CODE_FENCED, retryable: true, fenced: true }),
      "fenced",
    ],
    [
      "draining Connected Machine",
      () => controlError({ code: ErrorCode.ERROR_CODE_DRAINING, retryable: true, draining: true }),
      "transport",
    ],
    [
      "replaced Connected Machine connection",
      () => controlError({ code: ErrorCode.ERROR_CODE_OS, connectionReplaced: true }),
      "transport",
    ],
    [
      "Connected Machine stream error",
      () => controlError({ code: ErrorCode.ERROR_CODE_STREAM }),
      "transport",
    ],
    [
      "Connected Machine protocol error",
      () => controlError({ code: ErrorCode.ERROR_CODE_PROTOCOL }),
      "control_error",
    ],
    ["unspecified Connected Machine error", () => controlError({}), "control_error"],
    [
      "lost home box",
      () => new RoutingBackendRecoveryRequiredError("listDir", 3, "pending"),
      "route_changed",
    ],
    [
      "terminated Modal sandbox",
      () => new Error("Modal sandbox sb-abc123 is no longer running."),
      "sandbox_gone",
    ],
    [
      "Modal filesystem API on a vanished sandbox",
      () =>
        new ModalNotFoundError(
          "The Sandbox is unavailable. This Sandbox may have already shut down.",
        ),
      "sandbox_gone",
    ],
    [
      "Channel A exec failure during a listing",
      () => new ChannelAUnavailableError("listing failed"),
      "workspace_unavailable",
    ],
    [
      "untyped Modal filesystem error (lost gRPC status or killed helper)",
      () =>
        new SandboxFilesystemError(
          "An unexpected error occurred, please contact support@modal.com",
        ),
      "provider_error",
    ],
    ["gRPC unavailable", () => Object.assign(new Error("unavailable"), { code: 14 }), "transport"],
    [
      "connection reset",
      () => Object.assign(new Error("reset"), { code: "ECONNRESET" }),
      "transport",
    ],
    [
      "socket permission error",
      () =>
        Object.assign(new Error("connect EACCES /var/run/docker.sock"), {
          code: "EACCES",
          syscall: "connect",
        }),
      "unclassified",
    ],
    ["unrecognized error", () => new Error("exec failed"), "unclassified"],
  ];
  for (const [label, failure, errorClass] of infrastructureFailures) {
    test(`${label} still fails repository skill instructions for turn recovery`, async () => {
      const error = failure();
      const session = fakeSession({});
      session.listDir = async () => {
        throw error;
      };
      const capability = workspaceSkills([{ path: ".agents/skills", source: "agents" }]).bind(
        session,
      );
      const measurements: ModelPreparationMeasurement[] = [];
      await expect(
        withModelPreparationObserver(
          (measurement) => measurements.push(measurement),
          () => publishedIndex(capability),
        ),
      ).rejects.toBe(error);
      expect(measurements).toEqual([
        expect.objectContaining({
          phase: "repository_skill_discovery",
          outcome: "failed",
          failure: { errorClass, handling: "propagated" },
        }),
      ]);
    });
  }

  test("a concurrent infrastructure failure outranks a skipped search path", async () => {
    const infrastructure = Object.assign(new Error("reset"), { code: "ECONNRESET" });
    const session = fakeSession({});
    session.listDir = async ({ path }) => {
      if (path === "root0") throw new SandboxFilesystemPermissionError("denied");
      await Bun.sleep(5);
      throw infrastructure;
    };
    const capability = workspaceSkills(
      ["root0", "root1"].map((path) => ({ path, source: path })),
    ).bind(session);
    await expect(publishedIndex(capability)).rejects.toBe(infrastructure);
  });

  test("an unreachable workspace wins over a skipped search path", async () => {
    const session = fakeSession({});
    session.listDir = async ({ path }) => {
      if (path === "root0") throw agentErrorToControlError(timeoutAgentError());
      throw new SandboxFilesystemPermissionError("denied");
    };
    const capability = workspaceSkills(
      ["root0", "root1"].map((path) => ({ path, source: path })),
    ).bind(session);
    expect(await publishedIndex(capability)).toContain("the workspace was unreachable");
  });

  test("failed discovery telemetry carries the bounded error class and handling", async () => {
    const measurements: ModelPreparationMeasurement[] = [];
    const session = fakeSession({});
    session.listDir = async () => {
      throw Object.assign(new Error("reset"), { code: "ECONNRESET" });
    };
    await expect(
      withModelPreparationObserver(
        (measurement) => measurements.push(measurement),
        () => discoverWorkspaceSkills(session, [{ path: ".agents/skills", source: "agents" }]),
      ),
    ).rejects.toThrow("reset");
    expect(measurements).toEqual([
      expect.objectContaining({
        phase: "repository_skill_discovery",
        outcome: "failed",
        failure: { errorClass: "transport", handling: "propagated" },
      }),
    ]);
  });

  test("an invalid repository skill emits a warning even when no valid skills remain", async () => {
    const capability = workspaceSkills([{ path: ".agents/skills", source: "agents" }]).bind(
      fakeSession({ ".agents/skills/bad/SKILL.md": "---\nname: bad name!\n---\n" }),
    );
    expect(await publishedIndex(capability)).toContain('"code":"invalid_name"');
  });

  test.each([
    ["---\nname: [invalid\n---\n", "invalid_name", "name must be 1-64"],
    ["---\nname: first\nname: duplicate\n---\n", "invalid_metadata", "duplicate_name"],
    ["---\n- not a mapping\n---\n", "invalid_metadata", "yaml_not_mapping_without_name"],
    [
      "---\ndescription: Use when: deploying\n---\n",
      "invalid_metadata",
      "yaml_block_as_implicit_key_without_name",
    ],
  ])(
    "still-rejected repository metadata is isolated from valid skills and names its reason: %s",
    async (markdown, code, reason) => {
      const capability = workspaceSkills([{ path: ".agents/skills", source: "agents" }]).bind(
        fakeSession({
          ".agents/skills/bad/SKILL.md": markdown,
          ".agents/skills/good/SKILL.md": "# Good",
        }),
      );
      const instructions = await publishedIndex(capability);
      expect(instructions).toContain('"name":"good"');
      expect(instructions).toContain(`"code":"${code}"`);
      expect(instructions).toContain(`"reason":"${reason}`);
      expect(instructions).toContain(".agents/skills/bad/SKILL.md");
      expect(instructions).toContain("### Skipped repository skills");
      expect(instructions).not.toContain("invalid YAML");
      expect(instructions).not.toContain("deploying");
      expect(await publishedIndex(capability)).toBe(instructions);
    },
  );

  // Hand-written frontmatter as it appears in public Claude Code and agent
  // Skill folders. Strict YAML rejects each one; the fallback recovers the
  // advertised name and description instead of skipping the skill.
  test.each([
    [
      "unquoted colon in the description",
      "---\nname: deploy\ndescription: Use when: shipping to production\n---\n",
      "Use when: shipping to production",
    ],
    [
      "tab-indented description",
      "---\nname: deploy\ndescription:\n\tShip safely.\n\tCheck the logs.\n---\n",
      "Ship safely. Check the logs.",
    ],
    [
      "unindented continuation line",
      "---\nname: deploy\ndescription: Ship the app\nto production.\nallowed-tools: Bash\n---\n",
      "Ship the app to production.",
    ],
    [
      "description starting with a bracket",
      "---\nname: deploy\ndescription: [WIP] Ship the app\n---\n",
      "[WIP] Ship the app",
    ],
    [
      "description starting with a backtick",
      "---\nname: deploy\ndescription: `kubectl` rollout helper\n---\n",
      "`kubectl` rollout helper",
    ],
    [
      "description starting with @",
      "---\nname: deploy\ndescription: @release-team helper: ship it\n---\n",
      "@release-team helper: ship it",
    ],
    [
      "quoted prefix followed by more text",
      '---\nname: deploy\ndescription: "Deploy" the app\n---\n',
      '"Deploy" the app',
    ],
    [
      "folded block with a colon and unknown keys",
      "---\nname: deploy\ndescription: >\n  Use when:\n  shipping.\nmetadata:\n\tversion: 1\nlicense: MIT\n---\n",
      "Use when: shipping.",
    ],
    [
      "CRLF line endings and a trailing name comment",
      "---\r\nname: deploy # release skill\r\ndescription: Ship: now\r\n---\r\n",
      "Ship: now",
    ],
  ])("lenient repository metadata keeps a skill with %s", async (_label, markdown, description) => {
    const warnings: unknown[][] = [];
    const info = console.info;
    console.info = (...args: unknown[]) => void warnings.push(args);
    try {
      const capability = workspaceSkills([{ path: ".claude/skills", source: "claude" }]).bind(
        fakeSession({ ".claude/skills/deploy/SKILL.md": markdown }),
      );
      const instructions = await publishedIndex(capability);
      const descriptor = JSON.parse(
        instructions!
          .split("\n")
          .find((line) => line.startsWith("- {"))!
          .slice(2),
      );
      expect(descriptor).toMatchObject({ name: "deploy", description });
      expect(instructions).not.toContain("Skipped repository skills");
    } finally {
      console.info = info;
    }
    // The parse reason is logged (info: the skill works) with key names only.
    expect(warnings).toHaveLength(1);
    expect(warnings[0]![0]).toBe("Repository skill metadata read with the lenient fallback");
    const detail = warnings[0]![1] as { path: string; reason: string; keys: string[] };
    expect(detail.path).toBe(".claude/skills/deploy/SKILL.md");
    expect(detail.reason).toMatch(/^yaml_[a-z_]+$/);
    expect(detail.keys).toContain("name");
    expect(JSON.stringify(detail)).not.toContain("production");
    expect(JSON.stringify(detail)).not.toContain("Ship");
  });

  test("strictly valid repository metadata does not log a fallback", async () => {
    const warnings: unknown[][] = [];
    const info = console.info;
    console.info = (...args: unknown[]) => void warnings.push(args);
    try {
      const capability = workspaceSkills([{ path: ".agents/skills", source: "agents" }]).bind(
        fakeSession({
          ".agents/skills/deploy/SKILL.md":
            '---\nname: deploy\ndescription: "Use when: shipping"\nallowed-tools: Bash\n---\n',
        }),
      );
      expect(await publishedIndex(capability)).toContain('"description":"Use when: shipping"');
    } finally {
      console.info = info;
    }
    expect(warnings).toEqual([]);
  });

  test("managed inline Skill metadata remains fail-closed", () => {
    expect(() =>
      buildAgentCapabilities(testSettings(), [
        sessionActivation(
          {
            name: "broken",
            files: [{ path: "SKILL.md", content: "---\nname: [broken\n---\n" }],
          },
          "broken",
        ),
      ]),
    ).toThrow("invalid YAML");
  });

  test("deduplicates identical inline session skills and rejects conflicts", () => {
    const release = {
      name: "release",
      files: [
        {
          path: "SKILL.md",
          content: "---\nname: release\ndescription: Release instructions\n---\n# Release\n",
        },
      ],
    };
    expect(() =>
      buildAgentCapabilities(testSettings(), [
        sessionActivation(release, "one"),
        sessionActivation({ ...release, files: [...release.files] }, "two"),
      ]),
    ).not.toThrow();
    expect(() =>
      buildAgentCapabilities(testSettings(), [
        sessionActivation(release, "one"),
        sessionActivation(
          {
            name: "release",
            files: [
              {
                path: "SKILL.md",
                content:
                  "---\nname: release\ndescription: Release instructions\n---\n# Different\n",
              },
            ],
          },
          "two",
        ),
      ]),
    ).toThrow('Conflicting Skill definitions for "release"');
  });
});

// The system prompt carries only a stable notice; the live index is published
// as a history item. A changed prompt invalidates the prompt cache and the
// provider's binding of earlier reasoning to it (Claude rejects replayed
// thinking once the system prompt differs).
describe("repository skills keep the system prompt stable", () => {
  const searchPaths = [
    { path: ".agents/skills", source: "agents" },
    { path: "repos/app/.claude/skills", source: "claude" },
  ];
  const skill = (name: string) =>
    `---\nname: ${name}\ndescription: ${name} guidance\n---\n# ${name}`;

  /** One run: a fresh clone bound to `session`, as the SDK prepares it. */
  async function run(
    session: SandboxSessionLike,
    options: { deferred?: boolean } = {},
  ): Promise<{ instructions: string | null; published: (RepositorySkillsIndex | null)[] }> {
    const published: (RepositorySkillsIndex | null)[] = [];
    const capability = workspaceSkills(searchPaths, [], [], {
      ...options,
      publish: async (index) => {
        published.push(index);
      },
    })
      .clone()
      .bind(session) as WorkspaceSkillsCapability;
    const instructions = await capability.instructions();
    // Every model request of the run reads the instructions again.
    expect(await capability.instructions()).toBe(instructions);
    return { instructions, published };
  }

  test("a skill added mid-chat, an unreachable or degraded workspace, and a deferred turn keep one prompt", async () => {
    const one = await run(fakeSession({ ".agents/skills/alpha/SKILL.md": skill("alpha") }));
    const two = await run(
      fakeSession({
        ".agents/skills/alpha/SKILL.md": skill("alpha"),
        "repos/app/.claude/skills/beta/SKILL.md": skill("beta"),
      }),
    );
    const offline = fakeSession({ ".agents/skills/alpha/SKILL.md": skill("alpha") });
    offline.listDir = async () => {
      throw agentErrorToControlError(offlineAgentError(undefined, true));
    };
    const unreachable = await run(offline);
    const degraded = await run({
      state: { manifest: new Manifest({ root: "/workspace" }) },
    } as SandboxSessionLike);
    const deferred = await run(fakeSession({ ".agents/skills/alpha/SKILL.md": skill("alpha") }), {
      deferred: true,
    });
    const restored = await run(fakeSession({ ".agents/skills/alpha/SKILL.md": skill("alpha") }));
    const empty = await run(fakeSession({}));

    for (const other of [two, unreachable, degraded, deferred, restored, empty])
      expect(other.instructions).toBe(one.instructions);
    expect(one.instructions).toContain("## Repository skills");
    expect(one.instructions).toContain(".agents/skills, repos/app/.claude/skills");
    expect(one.instructions).toContain("repository:.agents/skills/<folder>/SKILL.md");
    expect(one.instructions).toContain("Repository skills context message");
    expect(one.instructions).not.toContain("alpha");

    // Each run publishes once: its index, or null for a deferred run, which
    // keeps the index the model already has for the rest of the turn.
    expect(one.published).toHaveLength(1);
    expect(one.published[0]?.text).toContain("repository:.agents/skills/alpha/SKILL.md");
    expect(one.published[0]?.text).not.toContain("beta");
    expect(two.published[0]?.text).toContain("repository:repos/app/.claude/skills/beta/SKILL.md");
    expect(unreachable.published[0]?.text).toContain("the workspace was unreachable");
    expect(degraded.published[0]?.text).toContain("this workspace cannot list files");
    expect(deferred.published).toEqual([null]);
    expect(restored.published).toEqual(one.published);
    expect(empty.published).toEqual([
      { text: "No repository skills were found in the workspace.", empty: true },
    ]);
  });

  test("the reader description does not depend on the mode", async () => {
    const description = (deferred: boolean) => {
      const reader = workspaceSkills(searchPaths, [], [], deferred ? { deferred } : {})
        .tools()
        .find((tool) => tool.type === "function" && tool.name === "repository_skill_read");
      if (reader?.type !== "function") throw new Error("missing reader");
      return reader.description;
    };
    expect(description(true)).toBe(description(false));
  });

  test("a failed publication fails the run's instructions and is retried", async () => {
    let attempts = 0;
    const capability = workspaceSkills(searchPaths, [], [], {
      publish: async () => {
        if (++attempts === 1) throw new Error("history write failed");
      },
    }).bind(fakeSession({ ".agents/skills/alpha/SKILL.md": skill("alpha") }));
    await expect(capability.instructions()).rejects.toThrow("history write failed");
    expect(await capability.instructions()).toContain("## Repository skills");
    expect(attempts).toBe(2);
  });
});

function sessionActivation(
  artifact: { name: string; files: Array<{ path: string; content: string }> },
  id: string,
) {
  return {
    source: "session" as const,
    id: `session:${id}`,
    artifact,
    reason: "attached to session",
  };
}

/** The repository_skill_read tool of a deferred index bound to `session`. */
function deferredReader(
  session: SandboxSessionLike,
  reservedNames: string[] = [],
): FunctionTool<unknown> {
  const tool = workspaceSkills([{ path: ".agents/skills", source: "agents" }], reservedNames, [], {
    deferred: true,
  })
    .bind(session)
    .tools()
    .find(
      (candidate) => candidate.type === "function" && candidate.name === "repository_skill_read",
    );
  if (tool?.type !== "function") throw new Error("missing reader");
  return tool as FunctionTool<unknown>;
}

function fakeSession(files: Record<string, string>): SandboxSessionLike {
  const normalizedFiles = new Map(
    Object.entries(files).map(([path, content]) => [normalize(path), content]),
  );
  const directories = new Set<string>([""]);
  for (const path of normalizedFiles.keys()) {
    const segments = path.split("/");
    for (let index = 1; index < segments.length; index += 1) {
      directories.add(segments.slice(0, index).join("/"));
    }
  }
  return {
    state: { manifest: new Manifest({ root: "/workspace" }) },
    listDir: async ({ path }) => {
      const directory = normalize(path);
      if (!directories.has(directory))
        throw Object.assign(new Error("not found"), { code: "ENOENT" });
      const prefix = directory ? `${directory}/` : "";
      const names = new Map<string, "file" | "dir">();
      for (const candidate of directories) {
        if (!candidate.startsWith(prefix) || candidate === directory) continue;
        const remainder = candidate.slice(prefix.length);
        if (!remainder.includes("/")) names.set(remainder, "dir");
      }
      for (const candidate of normalizedFiles.keys()) {
        if (!candidate.startsWith(prefix)) continue;
        const remainder = candidate.slice(prefix.length);
        if (!remainder.includes("/")) names.set(remainder, "file");
      }
      return [...names].map(([name, type]) => ({
        name,
        type,
        path: prefix ? `${prefix}${name}` : name,
      }));
    },
    readFile: async ({ path }) => {
      const content = normalizedFiles.get(normalize(path));
      if (content === undefined) throw Object.assign(new Error("not found"), { code: "ENOENT" });
      return content;
    },
  };
}

function normalize(path: string): string {
  return path.replace(/^\/workspace\/?/, "").replace(/^\/+|\/+$/g, "");
}
