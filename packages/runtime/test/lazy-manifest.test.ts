import { describe, expect, test } from "bun:test";
import { RunContext } from "@openai/agents";
import { ErrorCode } from "@opengeni/agent-proto";
import {
  dir,
  file,
  gitRepo,
  Manifest,
  SandboxAgent,
  type SandboxSessionLike,
} from "@openai/agents/sandbox";
import {
  recordDeliveredDirectories,
  recordLazyMaterializedDirectories,
} from "../src/lazy-manifest";
import { workspaceSkills } from "../src/workspace-skills";
import { RoutingSandboxSession, type RoutableBackendSession } from "../src/sandbox";
import { agentErrorToControlError } from "../src/sandbox/selfhosted/control-rpc";
import { UnixLocalSandboxClient } from "@openai/agents/sandbox/local";
import { mkdir, symlink } from "node:fs/promises";
import { join } from "node:path";

// Exercise the pinned SDK's real cache key and capability cloning. Do not
// replace this with a local imitation of its manifest signature algorithm.
const { SandboxRuntimeManager } = await import(
  new URL("./sandbox/runtime/manager.mjs", import.meta.resolve("@openai/agents-core")).href
);
const { applyManifestToProvidedSession } = (await import(
  new URL(
    "./sandbox/runtime/providedSessionManifest.mjs",
    import.meta.resolve("@openai/agents-core"),
  ).href
)) as {
  applyManifestToProvidedSession: (session: unknown, manifest: Manifest) => Promise<void>;
};

function backend(manifest = new Manifest()): SandboxSessionLike {
  return {
    state: { manifest },
    listDir: async ({ path }) =>
      path === "/workspace"
        ? [
            { name: "repos", type: "dir", path: "/workspace/repos" },
            { name: "repo", type: "dir", path: "/workspace/repo" },
          ]
        : [{ name: "repo", type: "dir", path: "/workspace/repos/repo" }],
    readFile: async () => "# Guidance",
  };
}

describe("lazy logical manifest handoff", () => {
  for (const ancestor of [false, true]) {
    test.skipIf(process.platform === "win32")(
      `real local adapter rejects a symlink ${ancestor ? "ancestor" : "placeholder"}`,
      async () => {
        const session = await new UnixLocalSandboxClient().create(new Manifest());
        try {
          const root = session.state.workspaceRootPath;
          await mkdir(join(root, "actual/repo"), { recursive: true });
          await symlink("actual", join(root, "linked"));
          const path = ancestor ? "linked/repo" : "linked";
          const original = session.state.manifest;
          const target = new Manifest({ ...original, entries: { [path]: dir() } });
          // A direct list succeeds; neither the SDK nor the logical handoff may
          // therefore interpret list success as ordinary-directory proof.
          await session.listDir({ path });
          await expect(session.materializeEntry({ path, entry: dir() })).rejects.toThrow(
            "symbolic link",
          );
          await recordLazyMaterializedDirectories(session, target);
          expect(session.state.manifest).toBe(original);
        } finally {
          await session.delete();
        }
      },
    );
  }
  test.skipIf(process.platform === "win32")(
    "verifies placeholders through the real local adapter",
    async () => {
      const session = await new UnixLocalSandboxClient().create(new Manifest());
      try {
        await mkdir(join(session.state.workspaceRootPath, "repos/repo"), { recursive: true });
        const target = new Manifest({
          ...session.state.manifest,
          entries: { "repos/repo": dir() },
        });
        await recordLazyMaterializedDirectories(session, target);
        expect(session.state.manifest).toEqual(target);
      } finally {
        await session.delete();
      }
    },
  );

  test("records only verified directory placeholders without provider materialization", async () => {
    const target = new Manifest({ entries: { "repos/repo": dir() } });
    const session = backend();
    const paths: string[] = [];
    const listDir = session.listDir!;
    session.listDir = async ({ path }) => {
      paths.push(path);
      return listDir({ path });
    };
    session.applyManifest = async () => {
      throw new Error("must not materialize");
    };
    await recordLazyMaterializedDirectories(session, target);
    expect(session.state.manifest).toEqual(target);
    expect(paths).toEqual(["/workspace", "/workspace/repos"]);
    await recordLazyMaterializedDirectories(session, target);
    expect(paths).toHaveLength(2);
  });

  for (const [name, target] of [
    ["root", new Manifest({ root: "/other", entries: { repo: dir() } })],
    ["environment", new Manifest({ environment: { A: "new" }, entries: { repo: dir() } })],
    ["users", new Manifest({ users: [{ name: "agent" }], entries: { repo: dir() } })],
    [
      "grants",
      new Manifest({
        extraPathGrants: [{ path: "/outside", access: "read" }],
        entries: { repo: dir() },
      }),
    ],
    ["file", new Manifest({ entries: { repo: file({ content: "not materialized" }) } })],
    [
      "rich directory",
      new Manifest({ entries: { repo: dir({ children: { data: file({ content: "x" }) } }) } }),
    ],
  ] as const) {
    test(`does not conceal ${name} changes from SDK validation/cache invalidation`, async () => {
      const session = backend();
      const original = session.state.manifest;
      session.listDir = async () => {
        throw new Error("must not probe incompatible manifests");
      };
      await recordLazyMaterializedDirectories(session, target);
      expect(session.state.manifest).toBe(original);
    });
  }

  test("preserves existing entries and refuses replacements", async () => {
    const session = backend(new Manifest({ entries: { original: file({ content: "original" }) } }));
    await recordLazyMaterializedDirectories(session, new Manifest({ entries: { repo: dir() } }));
    expect(Object.keys(session.state.manifest.entries)).toEqual(["original", "repo"]);
    const original = session.state.manifest;
    await recordLazyMaterializedDirectories(
      session,
      new Manifest({ entries: { original: dir() } }),
    );
    expect(session.state.manifest).toBe(original);
  });

  test("failed verification and concurrent state replacement cannot publish a false manifest", async () => {
    const target = new Manifest({ entries: { repo: dir() } });
    const session = backend();
    const original = session.state.manifest;
    const failure = Object.assign(new Error("cancelled"), { code: "ABORT_ERR" });
    session.listDir = async () => {
      throw failure;
    };
    await expect(recordLazyMaterializedDirectories(session, target)).rejects.toBe(failure);
    expect(session.state.manifest).toBe(original);
    const replacement = new Manifest({ root: "/new-root" });
    session.listDir = async () => {
      session.state.manifest = replacement;
      return [{ name: "repo", type: "dir", path: "/workspace/repo" }];
    };
    await recordLazyMaterializedDirectories(session, target);
    expect(session.state.manifest).toBe(replacement);
  });

  test("a not-found listing leaves the entries to SDK materialization instead of failing setup", async () => {
    // The exact answer an older machine agent gives when another chat on the
    // same box removes Git's lock file between its directory read and stat.
    const vanished = agentErrorToControlError({
      code: ErrorCode.ERROR_CODE_NOT_FOUND,
      message: "stat /workspace/.gitconfig.lock: No such file or directory (os error 2)",
      detail: {},
    });
    const enoent = Object.assign(new Error("ENOENT: no such file or directory"), {
      code: "ENOENT",
    });
    for (const failure of [vanished, enoent]) {
      const target = new Manifest({ entries: { "repos/repo": dir() } });
      const session = backend();
      const original = session.state.manifest;
      session.listDir = async () => {
        throw failure;
      };
      await recordLazyMaterializedDirectories(session, target);
      expect(session.state.manifest).toBe(original);
    }
    // A miss below the root stops the walk the same way.
    const session = backend();
    const original = session.state.manifest;
    const listDir = session.listDir!;
    session.listDir = async (args) => {
      if (args.path !== "/workspace") throw vanished;
      return listDir(args);
    };
    await recordLazyMaterializedDirectories(
      session,
      new Manifest({ entries: { "repos/repo": dir() } }),
    );
    expect(session.state.manifest).toBe(original);
    // Any other agent error still fails, as before.
    const os = agentErrorToControlError({
      code: ErrorCode.ERROR_CODE_OS,
      message: "readdir /workspace: Permission denied (os error 13)",
      detail: {},
    });
    session.listDir = async () => {
      throw os;
    };
    await expect(
      recordLazyMaterializedDirectories(session, new Manifest({ entries: { repo: dir() } })),
    ).rejects.toBe(os);
  });

  for (const synchronize of [false, true]) {
    test(`SDK 0.14.3 five-request lazy transition: ${synchronize ? "one scan with handoff" : "two scans without handoff"}`, async () => {
      const manifest = new Manifest({ entries: { "repos/repo": dir() } });
      const searchRoot = "repos/repo/.agents/skills";
      const real = backend();
      let scans = 0;
      real.listDir = async ({ path }) => {
        path = path.replace(/^\/workspace\//, "");
        if (path === "/workspace") return [{ name: "repos", type: "dir", path: "repos" }];
        if (path === "repos") return [{ name: "repo", type: "dir", path: "repos/repo" }];
        if (path === searchRoot) {
          scans++;
          return [{ name: "example", type: "dir", path: `${searchRoot}/example` }];
        }
        if (path === `${searchRoot}/example`) {
          return [{ name: "SKILL.md", type: "file", path: `${searchRoot}/example/SKILL.md` }];
        }
        return [];
      };
      let epoch = 1;
      const proxy = new RoutingSandboxSession({
        defaultResolved: {
          session: { state: { manifest } },
          sandboxId: null,
          kind: "unprovisioned",
        },
        readPointer: async () => ({ activeSandboxId: null, activeEpoch: epoch }),
        resolveActiveBackend: async () => {
          if (synchronize) await recordLazyMaterializedDirectories(real, manifest);
          return {
            session: real as unknown as RoutableBackendSession,
            sandboxId: null,
            kind: "modal",
          };
        },
      });
      // The index reaches the model as a history item through the publish
      // callback; the system prompt only carries the stable notice.
      const publications: (string | null)[] = [];
      const agent = new SandboxAgent({
        name: "cache regression",
        model: "gpt-test",
        defaultManifest: manifest,
        capabilities: [
          workspaceSkills([{ path: searchRoot, source: "test" }], [], [], {
            publish: async (index) => {
              publications.push(index?.text ?? null);
            },
          }),
        ],
      });
      const manager = new SandboxRuntimeManager({ startingAgent: agent });
      const systemPrompts = new Set<string | null>();
      for (let request = 0; request < 5; request++) {
        const prepared = manager.getPreparedAgent(agent, proxy);
        systemPrompts.add(await prepared.getSystemPrompt(new RunContext({})));
      }
      expect(publications.length).toBeGreaterThan(0);
      for (const text of publications) expect(text).toContain('"name":"example"');
      // Repository skills never change the system prompt; without the handoff
      // only the SDK's filesystem layout changes once, with the second scan.
      expect(systemPrompts.size).toBe(synchronize ? 1 : 2);
      expect(scans).toBe(synchronize ? 1 : 2);
      // A real manifest/route change must still invalidate preparation.
      epoch++;
      real.state.manifest = new Manifest({ environment: { CHANGED: "1" } });
      await proxy.listDir({ path: searchRoot });
      const before = scans;
      await manager.getPreparedAgent(agent, proxy).getSystemPrompt(new RunContext({}));
      expect(scans).toBe(before + 1);
    });
  }
});

describe("delivered file directories", () => {
  /** A provided session whose SDK materialization is recorded. */
  function provided(manifest: Manifest) {
    const materialized: string[] = [];
    const session = {
      state: { manifest },
      materializeEntry: async ({ path }: { path: string }) => {
        materialized.push(path);
      },
    };
    return { session: session as unknown as SandboxSessionLike, materialized };
  }

  const base = new Manifest({ environment: { HOME: "/workspace" } });
  const target = new Manifest({
    ...base,
    entries: {
      repo: dir(),
      "files/a": dir(),
      "files/b": dir(),
      "files/inline": dir({ children: { "note.txt": file({ content: "x" }) } }),
    },
  });

  test("records only delivered plain directories; the SDK still applies the rest", async () => {
    const { session, materialized } = provided(base);
    recordDeliveredDirectories(session, target, new Set(["files/a", "files/inline", "missing"]));
    expect(Object.keys(session.state.manifest.entries).sort()).toEqual(["files/a"]);
    await applyManifestToProvidedSession(session, target);
    expect(materialized.sort()).toEqual(["files/b", "files/inline", "repo"]);
    // The end state is the one the SDK alone reaches.
    const alone = provided(base);
    await applyManifestToProvidedSession(alone.session, target);
    expect(alone.materialized.sort()).toEqual(["files/a", "files/b", "files/inline", "repo"]);
    expect(session.state.manifest.entries).toEqual(alone.session.state.manifest.entries);
  });

  test("leaves a different manifest or a conflicting entry to the SDK", async () => {
    for (const current of [
      new Manifest({ environment: { HOME: "/elsewhere" } }),
      new Manifest({ ...base, entries: { "files/a": file({ content: "conflict" }) } }),
    ]) {
      const { session } = provided(current);
      recordDeliveredDirectories(session, target, new Set(["files/a", "files/b"]));
      expect(session.state.manifest).toBe(current);
    }
    // The SDK still reports its own refusal of the conflicting entry.
    const { session } = provided(
      new Manifest({ ...base, entries: { "files/a": file({ content: "conflict" }) } }),
    );
    recordDeliveredDirectories(session, target, new Set(["files/a"]));
    await expect(applyManifestToProvidedSession(session, target)).rejects.toThrow(
      "cannot replace manifest entry types",
    );
  });

  test("a delivered path inside a new entry stays with the SDK", async () => {
    for (const parent of [dir(), gitRepo({ repo: "acme/app", ref: "main" })]) {
      const nested = new Manifest({
        ...base,
        entries: { "src/app": parent, "src/app/data": dir(), "files/a": dir() },
      });
      const { session, materialized } = provided(base);
      recordDeliveredDirectories(session, nested, new Set(["src/app/data", "files/a"]));
      expect(Object.keys(session.state.manifest.entries)).toEqual(["files/a"]);
      await applyManifestToProvidedSession(session, nested);
      expect(materialized.sort()).toEqual(["src/app", "src/app/data"]);
      const alone = provided(base);
      await applyManifestToProvidedSession(alone.session, nested);
      expect(session.state.manifest.entries).toEqual(alone.session.state.manifest.entries);
    }
    // Delivered at both levels: both are recorded and nothing is hidden.
    const both = new Manifest({
      ...base,
      entries: { "f/a": dir(), "f/a/b": dir(), "f/a/b/c": dir() },
    });
    const { session, materialized } = provided(base);
    recordDeliveredDirectories(session, both, new Set(["f/a/b", "f/a/b/c"]));
    expect(Object.keys(session.state.manifest.entries)).toEqual([]);
    await applyManifestToProvidedSession(session, both);
    expect(materialized.sort()).toEqual(["f/a", "f/a/b", "f/a/b/c"]);
    const all = provided(base);
    recordDeliveredDirectories(all.session, both, new Set(["f/a", "f/a/b", "f/a/b/c"]));
    expect(Object.keys(all.session.state.manifest.entries).sort()).toEqual([
      "f/a",
      "f/a/b",
      "f/a/b/c",
    ]);
  });

  test("nothing delivered or nothing new keeps the manifest object", () => {
    const { session } = provided(base);
    recordDeliveredDirectories(session, target, new Set());
    expect(session.state.manifest).toBe(base);
    recordDeliveredDirectories(session, target, new Set(["files/a"]));
    const recorded = session.state.manifest;
    recordDeliveredDirectories(session, target, new Set(["files/a"]));
    expect(session.state.manifest).toBe(recorded);
  });
});
