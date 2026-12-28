import { afterAll, describe, expect, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import { gzipSync } from "node:zlib";
import { mkdtempSync } from "node:fs";
import {
  chmod,
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, resolve } from "node:path";
import {
  createAttemptToolEnvironment,
  parseVerifiedAttemptToolCatalog,
  AttemptToolCatalogIntegrityError,
} from "@opengeni/codemode";
import {
  installManagedCodemodeClient as installReleaseClient,
  managedCodemodeClientDirectory as releaseClientDirectory,
  managedCodemodeClientEnvironment,
  type ManagedCodemodeClient,
} from "../src/sandbox/codemode-client";
import { withCodemodeTokenEnvironment } from "../src/sandbox/codemode-token";
import { ModalCommandStartPreDispatchUnavailableError } from "../src/sandbox/providers/modal-command-router-wire";
import { RoutingMutationOutcomeUnknownError } from "../src/sandbox/routing/routing-session/errors";

// Emulate the managed workspace beneath a private host directory. CI runners
// are intentionally unprivileged and must never need to create /workspace.
const sandboxRoot = mkdtempSync(resolve(tmpdir(), "opengeni-codemode-delivery-"));
afterAll(async () => {
  await rm(sandboxRoot, { recursive: true, force: true });
});
function managedCodemodeClientDirectory(client: ManagedCodemodeClient): string {
  return releaseClientDirectory(client, sandboxRoot);
}
async function installManagedCodemodeClient(
  session: Parameters<typeof installReleaseClient>[0],
  client: ManagedCodemodeClient,
  run: Parameters<typeof installReleaseClient>[2],
): Promise<void> {
  await installReleaseClient(session, client, run, undefined, sandboxRoot);
}

async function shell(cmd: string, environment: Record<string, string> = {}) {
  const child = Bun.spawn(["sh", "-c", cmd], {
    env: { ...process.env, ...environment },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { stdout, stderr, exitCode };
}

function fileSession(
  corrupt = false,
  failDelete = false,
  staged: string[] = [],
  deleted: string[] = [],
) {
  return {
    createEditor: () => ({
      createFile: async ({ path, diff }: { path: string; diff: string }) => {
        staged.push(path);
        await mkdir(dirname(path), { recursive: true });
        await writeFile(path, diff.slice(1) + (corrupt ? "corrupt" : "\n"));
      },
      deleteFile: async ({ path }: { path: string }) => {
        deleted.push(path);
        if (failDelete) throw new Error("provider delete unavailable");
        await rm(path, { force: true });
      },
    }),
  };
}

function cleanupClient(release: string): ManagedCodemodeClient {
  return {
    version: 1,
    files: {
      ogtool: `#!/usr/bin/env node\nconsole.log(${JSON.stringify(release)});\n`,
      "client.mjs": `export const release = ${JSON.stringify(release)};\n`,
      "package.json": '{"type":"commonjs"}\n',
    },
  };
}

describe("managed Codemode client download", () => {
  function serve(body: () => string | Uint8Array | null) {
    return Bun.serve({
      port: 0,
      fetch: () => {
        const value = body();
        return value === null ? new Response("missing", { status: 404 }) : new Response(value);
      },
    });
  }

  test("a fresh box installs from the signed URL in one command, and warm reuse is one command", async () => {
    const client = cleanupClient("download-one");
    const directory = managedCodemodeClientDirectory(client);
    const server = serve(() => JSON.stringify(client));
    const commands: string[] = [];
    const run = async (cmd: string) => {
      commands.push(cmd);
      return await shell(cmd);
    };
    const download = { url: `http://127.0.0.1:${server.port}/client.json?sig=secret` };
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      // No file ingress at all: the box fetches the bytes itself.
      await installReleaseClient({} as never, client, run, undefined, sandboxRoot, download);
      expect(commands).toHaveLength(1);
      expect(await readFile(`${directory}/ogtool`, "utf8")).toBe(client.files.ogtool);
      await installReleaseClient({} as never, client, run, undefined, sandboxRoot, download);
      expect(commands).toHaveLength(2);
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
      server.stop(true);
      await rm(directory, { recursive: true, force: true });
    }
  });

  test("compressed transfer installs the same release and warm reuse does not fetch again", async () => {
    const client = cleanupClient("compressed-transfer");
    const directory = managedCodemodeClientDirectory(client);
    let requests = 0;
    const server = serve(() => {
      requests++;
      return gzipSync(JSON.stringify(client));
    });
    const commands: string[] = [];
    const run = async (cmd: string) => {
      commands.push(cmd);
      return await shell(cmd);
    };
    try {
      const download = { url: `http://127.0.0.1:${server.port}/client.json.gz` };
      await installReleaseClient({} as never, client, run, undefined, sandboxRoot, download);
      expect(commands).toHaveLength(1);
      expect(requests).toBe(1);
      for (const [name, content] of Object.entries(client.files)) {
        expect(await readFile(`${directory}/${name}`, "utf8")).toBe(content);
      }
      await installReleaseClient({} as never, client, run, undefined, sandboxRoot, download);
      expect(commands).toHaveLength(2);
      expect(requests).toBe(1);
    } finally {
      server.stop(true);
      await rm(directory, { recursive: true, force: true });
    }
  });

  test.each(["corrupt", "wrong-release", "oversized"] as const)(
    "%s compressed data falls back to verified plain staging",
    async (mode) => {
      const client = cleanupClient(`gzip-${mode}`);
      const directory = managedCodemodeClientDirectory(client);
      const invalid =
        mode === "corrupt"
          ? Buffer.from([0x1f, 0x8b, 0x00])
          : gzipSync(
              mode === "oversized" ? "x".repeat(100_000) : JSON.stringify(cleanupClient("another")),
            );
      const server = serve(() => invalid);
      const staged: string[] = [];
      const warn = spyOn(console, "warn").mockImplementation(() => {});
      try {
        await installReleaseClient(
          fileSession(false, false, staged) as never,
          client,
          shell,
          undefined,
          sandboxRoot,
          { url: `http://127.0.0.1:${server.port}/client.json.gz?sig=secret` },
        );
        expect(staged).toHaveLength(1);
        expect(await readFile(`${directory}/client.mjs`, "utf8")).toBe(client.files["client.mjs"]);
        expect(warn).toHaveBeenCalledTimes(1);
        expect(JSON.stringify(warn.mock.calls)).not.toContain("sig=secret");
      } finally {
        warn.mockRestore();
        server.stop(true);
        await rm(directory, { recursive: true, force: true });
      }
    },
  );

  test.each(["missing", "tampered"] as const)(
    "a %s download falls back to editor staging without logging the URL",
    async (mode) => {
      const client = cleanupClient(`download-${mode}`);
      const directory = managedCodemodeClientDirectory(client);
      const server = serve(() =>
        mode === "missing" ? null : JSON.stringify(cleanupClient("someone-else")),
      );
      const staged: string[] = [];
      const warn = spyOn(console, "warn").mockImplementation(() => {});
      try {
        await installReleaseClient(
          fileSession(false, false, staged) as never,
          client,
          shell,
          undefined,
          sandboxRoot,
          { url: `http://127.0.0.1:${server.port}/client.json?sig=secret` },
        );
        expect(staged).toHaveLength(1);
        expect(await readFile(`${directory}/client.mjs`, "utf8")).toBe(client.files["client.mjs"]);
        expect(warn).toHaveBeenCalledTimes(1);
        expect(JSON.stringify(warn.mock.calls)).not.toContain("sig=secret");
      } finally {
        warn.mockRestore();
        server.stop(true);
        await rm(directory, { recursive: true, force: true });
      }
    },
  );
});

describe("managed release-owned Codemode delivery", () => {
  test("installs, verifies warm reuse, repairs damaged bytes, and keeps releases separate", async () => {
    const first: ManagedCodemodeClient = {
      version: 1,
      files: {
        ogtool: "#!/usr/bin/env node\nconsole.log('release-one');\n",
        "client.mjs": "export const release = 1;\n",
        "package.json": '{"type":"commonjs"}\n',
      },
    };
    const second: ManagedCodemodeClient = {
      ...first,
      files: { ...first.files, "client.mjs": "export const release = 2;\n" },
    };
    const one = managedCodemodeClientDirectory(first);
    const two = managedCodemodeClientDirectory(second);
    expect(releaseClientDirectory(first)).toMatch(
      /^\/workspace\/\.opengeni\/codemode-clients\/[a-f0-9]{64}$/,
    );
    expect(one.startsWith(`${sandboxRoot}/`)).toBe(true);
    try {
      await installManagedCodemodeClient(fileSession() as never, first, shell);
      // A valid warm copy needs no file ingress.
      await installManagedCodemodeClient({} as never, first, shell);
      await chmod(`${one}/ogtool`, 0o644);
      await installManagedCodemodeClient(fileSession() as never, first, shell);
      await writeFile(`${one}/client.mjs`, "tampered");
      await installManagedCodemodeClient(fileSession() as never, first, shell);
      expect(await readFile(`${one}/client.mjs`, "utf8")).toBe(first.files["client.mjs"]);
      await installManagedCodemodeClient(fileSession() as never, second, shell);
      expect(two).not.toBe(one);
      const result = await shell([...managedCodemodeClientEnvironment(one), "ogtool"].join("\n"));
      expect(result.exitCode).toBe(0);
      expect(result.stdout.trim()).toBe("release-one");
      expect(await readFile(`${two}/client.mjs`, "utf8")).toBe(second.files["client.mjs"]);
      const native = await shell(
        [
          ...managedCodemodeClientEnvironment(one),
          'printf "%s" "${OPENGENI_CODEMODE_CLIENT_MODULE:-native}"',
        ].join("\n"),
        {
          OPENGENI_CODEMODE_NATIVE_CLIENT: "/connection/client",
          OPENGENI_CODEMODE_CLIENT_MODULE: "/stale/managed/module",
        },
      );
      expect(native.stdout).toBe("native");
    } finally {
      await rm(one, { recursive: true, force: true });
      await rm(two, { recursive: true, force: true });
    }
  });

  test("refuses corrupted transfer and missing ingress without falling back to a baked client", async () => {
    const client: ManagedCodemodeClient = {
      version: 1,
      files: {
        ogtool: "unique-invalid-transfer",
        "client.mjs": "",
        "package.json": '{"type":"commonjs"}\n',
      },
    };
    await expect(installManagedCodemodeClient({} as never, client, shell)).rejects.toThrow(
      "requires sandbox file ingress",
    );
    await expect(
      installManagedCodemodeClient(fileSession(true) as never, client, shell),
    ).rejects.toThrow("delivery failed");
  });

  test("cleans the exact ingress file through the command fence when editor deletion fails", async () => {
    const client: ManagedCodemodeClient = {
      version: 1,
      files: {
        ogtool: "#!/usr/bin/env node\nconsole.log('cleanup-test');\n",
        "client.mjs": "export const release = 'cleanup';\n",
        "package.json": '{"type":"commonjs"}\n',
      },
    };
    const directory = managedCodemodeClientDirectory(client);
    const staged: string[] = [];
    try {
      await installManagedCodemodeClient(fileSession(false, true, staged) as never, client, shell);
      expect(staged).toHaveLength(1);
      expect(await Bun.file(staged[0]!).exists()).toBe(false);
    } finally {
      await rm(directory, { recursive: true, force: true });
      for (const path of staged) await rm(path, { force: true });
    }
  });

  test.each(["nonzero", "throw", "diagnostic-throw"] as const)(
    "verified install stays usable when both cleanup paths fail (%s)",
    async (cleanupFailure) => {
      const client = cleanupClient(`cleanup-${cleanupFailure}`);
      const directory = managedCodemodeClientDirectory(client);
      const staged: string[] = [];
      const deleted: string[] = [];
      const commands: string[] = [];
      const warning = spyOn(console, "warn").mockImplementation(() => {
        if (cleanupFailure === "diagnostic-throw") throw new Error("private logging detail");
      });
      try {
        await installManagedCodemodeClient(
          fileSession(false, true, staged, deleted) as never,
          client,
          async (cmd) => {
            commands.push(cmd);
            if (cmd.includes("rmSync")) {
              if (cleanupFailure !== "nonzero") throw new Error("private command detail");
              return { exitCode: 1, stderr: "private command output" };
            }
            return await shell(cmd);
          },
        );
        expect(staged).toHaveLength(1);
        expect(staged[0]).toMatch(new RegExp(`^${dirname(directory)}/stage-[a-f0-9-]{36}\\.json$`));
        expect(deleted).toEqual(staged);
        // Only immutable release bytes are staged, never per-attempt tokens.
        expect(JSON.parse(await readFile(staged[0]!, "utf8"))).toEqual(client);
        expect(commands).toHaveLength(3); // probe, install+verify, exact cleanup; no replay.
        const cleanupScript = `require('node:fs').rmSync(${JSON.stringify(staged[0])}, {force: true})`;
        expect(commands[2]).toBe(`node -e '${cleanupScript.replace(/'/g, "'\\''")}'`);
        expect(warning.mock.calls).toEqual([
          [
            "Managed Codemode client staging cleanup failed; installation result preserved",
            { stageFile: staged[0]!.split("/").at(-1), installation: "verified" },
          ],
        ]);
        const result = await shell(
          [...managedCodemodeClientEnvironment(directory), "ogtool"].join("\n"),
        );
        expect(result.exitCode).toBe(0);
        expect(result.stdout.trim()).toBe(`cleanup-${cleanupFailure}`);
        const warmCommands: string[] = [];
        await installManagedCodemodeClient({} as never, client, async (cmd) => {
          warmCommands.push(cmd);
          return await shell(cmd);
        });
        expect(warmCommands).toHaveLength(1); // verified warm reuse requires no ingress.
      } finally {
        warning.mockRestore();
        await rm(directory, { recursive: true, force: true });
        for (const path of staged) await rm(path, { force: true });
      }
    },
  );

  for (const phase of ["ingress", "install"] as const) {
    test.each([
      "ordinary",
      "pre-dispatch",
      "outcome-unknown",
      "undefined",
      "diagnostic-throw",
    ] as const)(
      `preserves the exact %s ${phase} failure when both cleanup paths fail`,
      async (kind) => {
        const cause = new Error("private original failure detail");
        const original =
          kind === "pre-dispatch"
            ? await ModalCommandStartPreDispatchUnavailableError.ensureReady({
                waitForReady: (_deadline: number, callback: (error: Error) => void) =>
                  callback(cause),
              } as never).catch((error) => error)
            : kind === "outcome-unknown"
              ? new RoutingMutationOutcomeUnknownError("execCommand", "uncertain install", {
                  cause,
                })
              : kind === "undefined"
                ? undefined
                : cause;
        const client = cleanupClient(`${phase}-${kind}`);
        const staged: string[] = [];
        const deleted: string[] = [];
        const commands: string[] = [];
        const editor = fileSession(false, true, staged, deleted).createEditor();
        const warning = spyOn(console, "warn").mockImplementation(() => {
          if (kind === "diagnostic-throw") throw new Error("private logging detail");
        });
        try {
          await expect(
            installManagedCodemodeClient(
              {
                createEditor: () => ({
                  ...editor,
                  createFile: async (input: Parameters<typeof editor.createFile>[0]) => {
                    if (phase === "ingress") {
                      staged.push(input.path);
                      throw original;
                    }
                    await editor.createFile(input);
                  },
                }),
              } as never,
              client,
              async (cmd) => {
                commands.push(cmd);
                if (cmd.includes("rmSync")) throw new Error("private cleanup failure detail");
                if (commands.length === 1) return { exitCode: 1 };
                throw original;
              },
            ),
          ).rejects.toBe(original);
          expect(staged).toHaveLength(1);
          expect(deleted).toEqual(staged);
          expect(commands).toHaveLength(phase === "ingress" ? 2 : 3);
          expect(commands.at(-1)).toContain(JSON.stringify(staged[0]));
          expect(warning.mock.calls).toEqual([
            [
              "Managed Codemode client staging cleanup failed; installation result preserved",
              { stageFile: staged[0]!.split("/").at(-1), installation: "failed" },
            ],
          ]);
        } finally {
          warning.mockRestore();
          for (const path of staged) await rm(path, { force: true });
        }
      },
    );
  }

  test("integrity failure stays fatal even when both cleanup paths fail", async () => {
    const client = cleanupClient("corrupted-with-cleanup-failure");
    const staged: string[] = [];
    const commands: string[] = [];
    const warning = spyOn(console, "warn").mockImplementation(() => {});
    let installOutput = "";
    try {
      await expect(
        installManagedCodemodeClient(
          fileSession(true, true, staged) as never,
          client,
          async (cmd) => {
            commands.push(cmd);
            if (cmd.includes("rmSync")) return { exitCode: 1 };
            const result = await shell(cmd);
            if (commands.length === 2) installOutput = result.stderr;
            return result;
          },
        ),
      ).rejects.toThrow("Managed Codemode client delivery failed");
      expect(installOutput).toContain("Codemode client transfer integrity failure");
      expect(await Bun.file(`${managedCodemodeClientDirectory(client)}/ogtool`).exists()).toBe(
        false,
      );
      expect(commands).toHaveLength(3);
      expect(warning).toHaveBeenCalledTimes(1);
    } finally {
      warning.mockRestore();
      for (const path of staged) await rm(path, { force: true });
    }
  });

  test("release bundle accepts canonical catalog, rejects legacy/tampered digests, and uses the same authorized journal", async () => {
    const buildRoot = await mkdtemp(resolve(tmpdir(), "opengeni-client-build-"));
    const asset = resolve(buildRoot, "client.json");
    const build = Bun.spawn([process.execPath, "scripts/build-managed-codemode-client.ts", asset], {
      cwd: resolve(import.meta.dir, "../../.."),
      stdout: "pipe",
      stderr: "pipe",
    });
    const buildError = await new Response(build.stderr).text();
    expect(buildError).toBe("");
    expect(await build.exited).toBe(0);
    const client = JSON.parse(await readFile(asset, "utf8")) as ManagedCodemodeClient;
    // Exercise the compiled loader without any source-checkout siblings. Both
    // delivered layouts carry the exact asset alongside their runtime bundle.
    const workerLayout = resolve(buildRoot, "worker");
    const loaderBuild = await Bun.build({
      entrypoints: [resolve(import.meta.dir, "../src/sandbox/codemode-client.ts")],
      outdir: workerLayout,
      naming: "loader.mjs",
      target: "bun",
      format: "esm",
    });
    expect(loaderBuild.success).toBe(true);
    const runScript = async (script: string) => {
      const child = Bun.spawn([process.execPath, "-e", script], { stdout: "pipe", stderr: "pipe" });
      const [stdout, stderr, exitCode] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ]);
      return { stdout, stderr, exitCode };
    };
    for (const layout of [workerLayout, resolve(buildRoot, "runtime/dist")]) {
      await mkdir(resolve(layout, "assets"), { recursive: true });
      if (layout !== workerLayout)
        await copyFile(resolve(workerLayout, "loader.mjs"), resolve(layout, "loader.mjs"));
      await copyFile(asset, resolve(layout, "assets/codemode-client.json"));
      const loaded = await runScript(
        `const {loadManagedCodemodeClient,managedCodemodeClientDigest}=await import(${JSON.stringify(resolve(layout, "loader.mjs"))}); console.log(managedCodemodeClientDigest(await loadManagedCodemodeClient()));`,
      );
      expect(loaded.stderr).toBe("");
      expect(loaded.exitCode).toBe(0);
      expect(loaded.stdout.trim()).toBe(managedCodemodeClientDirectory(client).split("/").at(-1)!);
    }
    await rm(resolve(workerLayout, "assets/codemode-client.json"));
    const missing = await runScript(
      `const {loadManagedCodemodeClient}=await import(${JSON.stringify(resolve(workerLayout, "loader.mjs"))}); await loadManagedCodemodeClient();`,
    );
    expect(missing.exitCode).not.toBe(0);
    expect(missing.stderr).toContain("Managed Codemode client asset missing");

    // Do not mutate /workspace/package.json: reproduce an ESM ancestor inside
    // a private test directory, using the actual emitted verified asset set.
    await writeFile(resolve(buildRoot, "package.json"), '{"type":"module"}');
    const esmCliDirectory = resolve(buildRoot, "warm/client");
    await mkdir(esmCliDirectory, { recursive: true });
    for (const [name, source] of Object.entries(client.files)) {
      await writeFile(resolve(esmCliDirectory, name), source, { mode: 0o755 });
    }
    const esmCli = await shell(`${JSON.stringify(resolve(esmCliDirectory, "ogtool"))} --version`);
    expect(esmCli.stderr).toBe("");
    expect(esmCli.exitCode).toBe(0);
    const directory = managedCodemodeClientDirectory(client);
    const environment = createAttemptToolEnvironment({
      scope: {
        accountId: "11111111-1111-4111-8111-111111111111",
        workspaceId: "22222222-2222-4222-8222-222222222222",
        sessionId: "33333333-3333-4333-8333-333333333333",
        turnId: "44444444-4444-4444-8444-444444444444",
        attemptId: "55555555-5555-4555-8555-555555555555",
        executionGeneration: 1,
      },
      generation: 1,
      definitions: [
        {
          identity: { serverId: "docs", toolName: "search" },
          modelName: "docs__search",
          inputSchema: {
            type: "object",
            properties: { Z: { type: "string" }, a: { type: "string" }, _x: { type: "string" } },
          },
          description: "canonical",
          source: "mcp",
          approval: "none",
          execute: async () => ({ content: [] }),
        },
      ],
    });
    const catalog = environment.catalog;
    const localeCanonical = (value: unknown): unknown =>
      Array.isArray(value)
        ? value.map(localeCanonical)
        : value !== null && typeof value === "object"
          ? Object.fromEntries(
              Object.entries(value)
                .sort(([a], [b]) => a.localeCompare(b))
                .map(([key, entry]) => [key, localeCanonical(entry)]),
            )
          : value;
    const { digest, createdAt: _createdAt, ...unsigned } = catalog;
    const oldDigest = createHash("sha256")
      .update(JSON.stringify(localeCanonical(unsigned)))
      .digest("hex");
    expect(oldDigest).not.toBe(digest); // Frozen reproduction of the 0.3.13 client algorithm.
    expect(() => parseVerifiedAttemptToolCatalog({ ...catalog, digest: oldDigest })).toThrow(
      AttemptToolCatalogIntegrityError,
    );
    const requests: Array<{ path: string; auth: string | null; payload?: unknown }> = [];
    let tamper = false;
    const server = Bun.serve({
      port: 0,
      async fetch(request) {
        const path = new URL(request.url).pathname;
        requests.push({ path, auth: request.headers.get("authorization") });
        if (request.headers.get("authorization") !== "Bearer delivery-test")
          return new Response("unauthorized", { status: 401 });
        if (path.endsWith("/catalog"))
          return Response.json(
            tamper
              ? { ...catalog, entries: [{ ...catalog.entries[0], description: "tampered" }] }
              : catalog,
          );
        if (path.endsWith("/calls") && request.method === "POST") {
          const payload = (await request.json()) as {
            operationId: string;
            catalogDigest: string;
            identity: unknown;
            arguments: unknown;
          };
          requests.at(-1)!.payload = payload;
          expect(payload.catalogDigest).toBe(digest);
          return Response.json({
            dispatch: "terminal",
            operation: {
              accountId: catalog.accountId,
              workspaceId: catalog.workspaceId,
              sessionId: catalog.sessionId,
              turnId: catalog.turnId,
              attemptId: catalog.attemptId,
              executionGeneration: catalog.executionGeneration,
              version: 1,
              operationId: payload.operationId,
              catalogDigest: digest,
              requestDigest: "b".repeat(64),
              identity: payload.identity,
              arguments: payload.arguments,
              caller: { kind: "codemode", subjectId: "agent:test" },
              state: "completed",
              result: { content: [{ type: "text", text: "same-journal" }] },
              errorCode: null,
              errorMessage: null,
              createdAt: catalog.createdAt,
              updatedAt: catalog.createdAt,
              claimedAt: catalog.createdAt,
              executionStartedAt: catalog.createdAt,
              completedAt: catalog.createdAt,
            },
          });
        }
        return new Response("not found", { status: 404 });
      },
    });
    try {
      await installManagedCodemodeClient(fileSession() as never, client, shell);
      const env = {
        OPENGENI_CODEMODE_URL: `http://127.0.0.1:${server.port}/codemode`,
        OPENGENI_CODEMODE_TOKEN: "delivery-test",
      };
      const exec = (cmd: string) =>
        shell(
          withCodemodeTokenEnvironment(cmd, "/unused", env.OPENGENI_CODEMODE_URL, directory),
          env,
        );
      const list = await exec("ogtool list --json");
      expect(list.exitCode).toBe(0);
      expect(JSON.parse(list.stdout).catalogDigest).toBe(digest);
      const call = await exec("ogtool call docs.search '{}'");
      expect(call.stderr).toBe("");
      expect(call.exitCode).toBe(0);
      expect(call.stdout).toContain("same-journal");
      const js = await exec(
        `bun -e 'const { CodemodeClient } = await import(process.env.OPENGENI_CODEMODE_CLIENT_MODULE); const c = new CodemodeClient({baseUrl:process.env.OPENGENI_CODEMODE_URL,token:()=>process.env.OPENGENI_CODEMODE_TOKEN}); console.log((await c.catalog()).digest)'`,
      );
      expect(js.exitCode).toBe(0);
      expect(js.stdout.trim()).toBe(digest);
      expect(requests.every((request) => request.auth === "Bearer delivery-test")).toBe(true);
      expect(requests.filter((request) => request.path.endsWith("/calls"))).toHaveLength(1);
      const unauthorized = await shell(
        withCodemodeTokenEnvironment(
          "ogtool call docs.search '{}'",
          "/unused",
          env.OPENGENI_CODEMODE_URL,
          directory,
        ),
        {
          ...env,
          OPENGENI_CODEMODE_TOKEN: "wrong-attempt",
        },
      );
      expect(unauthorized.exitCode).not.toBe(0);
      expect(requests.filter((request) => request.path.endsWith("/calls"))).toHaveLength(1);
      tamper = true;
      const rejected = await exec("ogtool list --json");
      expect(rejected.exitCode).not.toBe(0);
      expect(requests.filter((request) => request.path.endsWith("/calls"))).toHaveLength(1);
    } finally {
      server.stop(true);
      await rm(directory, { recursive: true, force: true });
      await rm(buildRoot, { recursive: true, force: true });
    }
  }, 60_000);
});

describe("managed Codemode client warm check", () => {
  const realNode = Bun.which("node")!;
  const realPath = process.env.PATH ?? "";

  function runWithPath(path: string) {
    return async (cmd: string) => {
      const child = Bun.spawn(["/bin/sh", "-c", cmd], {
        env: { ...process.env, PATH: path },
        stdout: "pipe",
        stderr: "pipe",
      });
      const [stdout, stderr, exitCode] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ]);
      return { stdout, stderr, exitCode };
    };
  }

  /** A bin directory whose node answers --version at once and takes `delayMs`
   * to start a program, like a cold Node reading and hashing the client. */
  async function binWith(delayMs: number, tools: "all" | "none") {
    const bin = await mkdtemp(resolve(tmpdir(), "opengeni-codemode-bin-"));
    await writeFile(
      `${bin}/node`,
      [
        "#!/bin/sh",
        `if [ "$1" = "--version" ]; then exec ${realNode} --version; fi`,
        `sleep ${delayMs / 1_000}`,
        `exec ${realNode} "$@"`,
        "",
      ].join("\n"),
    );
    await chmod(`${bin}/node`, 0o755);
    if (tools === "none") {
      // Only what the check itself runs: no sha256sum, shasum or openssl.
      await symlink(Bun.which("sleep")!, `${bin}/sleep`);
    }
    return { bin, run: runWithPath(tools === "all" ? `${bin}:${realPath}` : bin) };
  }

  test("a warm box is verified without starting Node to hash the client", async () => {
    const client = cleanupClient("warm-without-node-hash");
    const directory = managedCodemodeClientDirectory(client);
    const slow = await binWith(3_000, "all");
    let requests = 0;
    const server = Bun.serve({
      port: 0,
      fetch: () => {
        requests++;
        return new Response(JSON.stringify(client));
      },
    });
    try {
      await installManagedCodemodeClient(fileSession() as never, client, shell);
      // The previous check ran `node -e` on every warm box, so each of these
      // took at least the Node start-up delay.
      for (const download of [undefined, { url: `http://127.0.0.1:${server.port}/c.json` }]) {
        const started = performance.now();
        await installReleaseClient({} as never, client, slow.run, undefined, sandboxRoot, download);
        expect(performance.now() - started).toBeLessThan(1_500);
      }
      expect(requests).toBe(0);
    } finally {
      server.stop(true);
      await rm(directory, { recursive: true, force: true });
      await rm(slow.bin, { recursive: true, force: true });
    }
  }, 20_000);

  test.each(["tampered file", "linked file", "linked directory", "not executable", "no node"])(
    "a warm copy with a %s is not reused",
    async (damage) => {
      const client = cleanupClient(`warm-damage-${damage}`);
      const directory = managedCodemodeClientDirectory(client);
      const elsewhere = await mkdtemp(resolve(tmpdir(), "opengeni-codemode-elsewhere-"));
      // A box with a hasher but no Node.
      const noNode = await mkdtemp(resolve(tmpdir(), "opengeni-codemode-no-node-"));
      await symlink(Bun.which("sha256sum")!, `${noNode}/sha256sum`);
      try {
        await installManagedCodemodeClient(fileSession() as never, client, shell);
        if (damage === "tampered file") await writeFile(`${directory}/client.mjs`, "tampered");
        if (damage === "linked file") {
          await copyFile(`${directory}/client.mjs`, `${elsewhere}/client.mjs`);
          await rm(`${directory}/client.mjs`);
          await symlink(`${elsewhere}/client.mjs`, `${directory}/client.mjs`);
        }
        if (damage === "linked directory") {
          for (const name of ["ogtool", "client.mjs", "package.json"]) {
            await copyFile(`${directory}/${name}`, `${elsewhere}/${name}`);
          }
          await chmod(`${elsewhere}/ogtool`, 0o755);
          await rm(directory, { recursive: true, force: true });
          await symlink(elsewhere, directory);
        }
        if (damage === "not executable") await chmod(`${directory}/ogtool`, 0o644);
        const run = damage === "no node" ? runWithPath(noNode) : shell;
        // The intact copy passes the same check when nothing is damaged.
        if (damage === "no node") {
          expect((await run("command -v node || echo none")).stdout.trim()).toBe("none");
          await installManagedCodemodeClient({} as never, client, shell);
        }
        // Without file ingress, only a reusable warm copy can succeed.
        await expect(installManagedCodemodeClient({} as never, client, run)).rejects.toThrow(
          "requires sandbox file ingress",
        );
      } finally {
        await rm(directory, { recursive: true, force: true });
        await rm(elsewhere, { recursive: true, force: true });
        await rm(noNode, { recursive: true, force: true });
      }
    },
  );

  test("a box without sha256sum, shasum or openssl falls back to the Node check", async () => {
    const client = cleanupClient("warm-node-fallback");
    const directory = managedCodemodeClientDirectory(client);
    const bare = await binWith(0, "none");
    try {
      expect(
        (
          await bare.run(
            "command -v sha256sum || command -v shasum || command -v openssl || echo none",
          )
        ).stdout.trim(),
      ).toBe("none");
      await installManagedCodemodeClient(fileSession() as never, client, shell);
      // Warm and intact: the Node check accepts it without ingress.
      await installReleaseClient({} as never, client, bare.run, undefined, sandboxRoot);
      await writeFile(`${directory}/client.mjs`, "tampered");
      await expect(
        installReleaseClient({} as never, client, bare.run, undefined, sandboxRoot),
      ).rejects.toThrow("requires sandbox file ingress");
    } finally {
      await rm(directory, { recursive: true, force: true });
      await rm(bare.bin, { recursive: true, force: true });
    }
  });
});
