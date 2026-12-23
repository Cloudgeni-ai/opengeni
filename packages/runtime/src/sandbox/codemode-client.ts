import { createHash, randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, posix, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { SandboxSessionLike } from "@openai/agents/sandbox";
import { sandboxCommandExitCode, sandboxCommandOutput } from "./command-result";
import { SandboxLifecycleCommandExitError } from "./lifecycle-command-error";
import { managedShellToolsPathEnvironment, type ManagedShellToolsDownload } from "./shell-tools";
import { shellQuote } from "@opengeni/contracts/values";

/** Data shipped with the worker, never fetched from a package registry at turn time. */
export type ManagedCodemodeClient = {
  version: 1;
  files: { ogtool: string; "client.mjs": string; "package.json": string };
};

export function managedCodemodeClientDigest(client: ManagedCodemodeClient): string {
  return createHash("sha256").update(JSON.stringify(client)).digest("hex");
}

/** The exact transfer bytes: their SHA-256 is the client digest. */
export function managedCodemodeClientBytes(client: ManagedCodemodeClient): string {
  return JSON.stringify(client);
}

/**
 * A short-lived signed URL for this release's client bytes, published by the
 * worker under the client digest. The box fetches the bytes itself, so a fresh
 * box installs the client in one provider command instead of staging a large
 * file through several editor round trips.
 */
export type ManagedCodemodeClientDownload = {
  url: string;
  /** The release's rg and jq bundles, delivered beside the client. */
  shellTools?: ManagedShellToolsDownload;
};

export function managedCodemodeClientDirectory(
  client: ManagedCodemodeClient,
  workspaceRoot = "/workspace",
): string {
  if (!posix.isAbsolute(workspaceRoot) || workspaceRoot.includes("\0")) {
    throw new Error("Managed Codemode client workspace root must be absolute");
  }
  return posix.join(
    workspaceRoot,
    ".opengeni/codemode-clients",
    managedCodemodeClientDigest(client),
  );
}

export async function buildManagedCodemodeClient(root: string): Promise<ManagedCodemodeClient> {
  const bundle = async (entry: string, format: "esm" | "cjs", banner?: string) => {
    const result = await Bun.build({
      entrypoints: [join(root, entry)],
      target: "node",
      format,
      minify: true,
      sourcemap: "none",
      ...(banner ? { banner } : {}),
    });
    if (!result.success || result.outputs.length !== 1) {
      throw new Error(`Managed Codemode client build failed: ${entry}`);
    }
    return await result.outputs[0]!.text();
  };
  return {
    version: 1,
    files: {
      ogtool: await bundle("packages/ogtool/src/cli.ts", "cjs", "#!/usr/bin/env node"),
      "client.mjs": await bundle("packages/codemode/src/index.ts", "esm"),
      // The extensionless executable must not inherit a user's ESM workspace.
      "package.json": '{"type":"commonjs"}\n',
    },
  };
}

let releaseClient: Promise<ManagedCodemodeClient> | undefined;
export function loadManagedCodemodeClient(): Promise<ManagedCodemodeClient> {
  return (releaseClient ??= (async () => {
    const moduleDir = dirname(fileURLToPath(import.meta.url));
    // A checkout must not reuse stale dist assets after source changes.
    const root = resolve(moduleDir, "../../../..");
    if (
      import.meta.url.endsWith("/src/sandbox/codemode-client.ts") &&
      existsSync(join(root, "packages/ogtool/src/cli.ts"))
    ) {
      return await buildManagedCodemodeClient(root);
    }
    const candidates = [
      join(moduleDir, "assets/codemode-client.json"),
      join(moduleDir, "../assets/codemode-client.json"),
      join(moduleDir, "../../dist/assets/codemode-client.json"),
    ];
    for (const path of candidates) {
      if (!existsSync(path)) continue;
      const value = JSON.parse(readFileSync(path, "utf8")) as ManagedCodemodeClient;
      if (
        !value ||
        typeof value !== "object" ||
        value.version !== 1 ||
        Object.keys(value).sort().join(",") !== "files,version" ||
        typeof value.files?.ogtool !== "string" ||
        typeof value.files?.["client.mjs"] !== "string" ||
        value.files?.["package.json"] !== '{"type":"commonjs"}\n' ||
        Object.keys(value.files).sort().join(",") !== "client.mjs,ogtool,package.json"
      ) {
        throw new Error(
          "Invalid deployment-owned managed Codemode client asset; rebuild the worker release",
        );
      }
      return value;
    }
    // Published runtimes must carry their own exact bytes.
    throw new Error(
      "Managed Codemode client asset missing; rebuild and deploy the matching worker/runtime package (do not install latest or replace the sandbox)",
    );
  })());
}

const CLIENT_FILE_NAMES = ["ogtool", "client.mjs", "package.json"] as const;

/**
 * The warm-box check as one POSIX shell program: it succeeds only when the
 * Node check below would. Node must start, the directory and files must not be
 * links, ogtool must be executable, and each file must hash to the release
 * bytes. Hashing three files with sha256sum, shasum or openssl takes a few
 * milliseconds; starting Node to read and hash the same bytes in JavaScript
 * took a few hundred, before every first sandbox command of a turn. A box
 * without any of those tools runs the Node check itself.
 */
function warmClientCheck(client: ManagedCodemodeClient, directory: string, verify: string) {
  const nodeCheck = `node -e ${shellQuote(verify)} 2>/dev/null`;
  // The Node check reads each file as UTF-8 text. Only bytes that read back as
  // exactly the release text pass it, so the shell compares those bytes.
  const sums = CLIENT_FILE_NAMES.map((name) => {
    const text = client.files[name];
    const bytes = Buffer.from(text, "utf8");
    return bytes.toString("utf8") === text
      ? createHash("sha256").update(bytes).digest("hex")
      : null;
  });
  if (sums.some((sum) => sum === null)) return nodeCheck;
  return [
    "(",
    `root=${shellQuote(directory)}`,
    "if command -v sha256sum >/dev/null 2>&1; then hasher=sha256sum",
    "elif command -v shasum >/dev/null 2>&1; then hasher=shasum",
    "elif command -v openssl >/dev/null 2>&1; then hasher=openssl",
    `else ${nodeCheck}; exit $?`,
    "fi",
    // Read from stdin: sha256sum escapes unusual file names in its output.
    "matches() {",
    '  [ -f "$1" ] && [ ! -L "$1" ] || return 1',
    '  case "$hasher" in',
    '    sha256sum) got="$(sha256sum < "$1" 2>/dev/null)" || return 1 ;;',
    '    shasum) got="$(shasum -a 256 < "$1" 2>/dev/null)" || return 1 ;;',
    '    openssl) got="$(openssl dgst -sha256 < "$1" 2>/dev/null)" || return 1; got="${got##* }" ;;',
    "  esac",
    '  got="${got%% *}"',
    '  [ -n "$got" ] && [ "$got" = "$2" ]',
    "}",
    "node --version >/dev/null 2>&1 || exit 1",
    '[ -d "$root" ] && [ ! -L "$root" ] || exit 1',
    ...CLIENT_FILE_NAMES.map((name, index) => `matches "$root/${name}" ${sums[index]} || exit 1`),
    '[ -x "$root/ogtool" ]',
    ")",
  ].join("\n");
}

/** Immutable per-release paths permit old/new workers to share a warm box. */
export async function installManagedCodemodeClient(
  session: SandboxSessionLike,
  client: ManagedCodemodeClient,
  run: (cmd: string) => Promise<unknown>,
  runAs?: string,
  workspaceRoot = "/workspace",
  download?: ManagedCodemodeClientDownload,
): Promise<void> {
  const directory = managedCodemodeClientDirectory(client, workspaceRoot);
  const digest = managedCodemodeClientDigest(client);
  const verify = `
const fs = require('node:fs'), crypto = require('node:crypto');
const root = ${JSON.stringify(directory)};
if (!fs.lstatSync(root).isDirectory()) process.exit(1);
for (const name of ['ogtool', 'client.mjs', 'package.json']) {
  if (!fs.lstatSync(root + '/' + name).isFile()) process.exit(1);
}
fs.accessSync(root + '/ogtool', fs.constants.X_OK);
const files = {ogtool: fs.readFileSync(root + '/ogtool', 'utf8'), 'client.mjs': fs.readFileSync(root + '/client.mjs', 'utf8'), 'package.json': fs.readFileSync(root + '/package.json', 'utf8')};
if (crypto.createHash('sha256').update(JSON.stringify({version: 1, files})).digest('hex') !== ${JSON.stringify(digest)}) process.exit(1);
`;
  // The staged transfer file is the first argument, so the same program
  // installs from a fetched file and from an editor-staged one.
  const install = `
const fs = require('node:fs'), crypto = require('node:crypto');
const transferred = fs.readFileSync(process.argv[1]);
const raw = (transferred[0] === 0x1f && transferred[1] === 0x8b
  ? require('node:zlib').gunzipSync(transferred, {maxOutputLength: ${Buffer.byteLength(managedCodemodeClientBytes(client))}})
  : transferred).toString('utf8').trim();
if (crypto.createHash('sha256').update(raw).digest('hex') !== ${JSON.stringify(digest)}) throw Error('Codemode client transfer integrity failure');
const data = JSON.parse(raw), root = ${JSON.stringify(directory)};
fs.mkdirSync(root, {recursive: true});
if (!fs.lstatSync(root).isDirectory()) throw Error('Codemode client directory must not be a symlink');
for (const name of ['package.json', 'ogtool', 'client.mjs']) {
  const tmp = root + '/' + name + '.' + crypto.randomUUID();
  fs.writeFileSync(tmp, data.files[name], {mode: 0o755, flag: 'wx'});
  fs.renameSync(tmp, root + '/' + name);
}
`;
  const warm = warmClientCheck(client, directory, verify);
  if (download) {
    // One command whether the box is warm or fresh: verify, otherwise fetch the
    // digest-addressed bytes, install, and verify. Any failure (storage,
    // network, a missing curl) falls back to editor staging below.
    // A subshell scopes `exit` and the cleanup trap to this program.
    const fetchInstall = [
      "(",
      `if ${warm}; then exit 0; fi`,
      'stage="$(mktemp "${TMPDIR:-/tmp}/opengeni-codemode-client.XXXXXX")" || exit 1',
      "trap 'rm -f -- \"$stage\"' EXIT",
      `curl --fail --location --silent --show-error --connect-timeout 10 --max-time 60 --retry 2 --retry-delay 1 --output "$stage" ${shellQuote(download.url)} || exit 1`,
      `node -e ${shellQuote(install)} "$stage" && node -e ${shellQuote(verify)}`,
      ")",
    ].join("\n");
    try {
      if (sandboxCommandExitCode(await run(fetchInstall)) === 0) return;
    } catch {
      // Fall through to the editor path, which reports its own failure.
    }
    // Bounded diagnostic only: never the signed URL or command output.
    console.warn("Managed Codemode client download failed; staging the release bytes instead", {
      digest,
    });
  } else if (sandboxCommandExitCode(await run(warm)) === 0) {
    return;
  }
  const editor = session.createEditor?.(runAs);
  if (!editor)
    throw new Error(
      "Managed Codemode client delivery requires sandbox file ingress; update the sandbox provider adapter",
    );
  const stage = `${posix.dirname(directory)}/stage-${randomUUID()}.json`;
  let installationFailure: { error: unknown } | undefined;
  try {
    await editor.createFile({
      type: "create_file",
      path: stage,
      diff: `+${managedCodemodeClientBytes(client)}`,
    });
    const result = await run(
      `node -e ${shellQuote(install)} ${shellQuote(stage)} && node -e ${shellQuote(verify)}`,
    );
    const exitCode = sandboxCommandExitCode(result);
    if (exitCode !== 0) {
      // The command names only the staging file and digest. Its bounded
      // output tail is kept, so setup can tell a full or blocked /workspace
      // (which the model can fix) from other failures.
      const message =
        "Managed Codemode client delivery failed; verify Node and sandbox file ingress, then retry with the same worker release";
      if (exitCode === null) throw new Error(message);
      throw new SandboxLifecycleCommandExitError(
        message,
        exitCode,
        sandboxCommandOutput(result).slice(-1_000),
      );
    }
  } catch (error) {
    installationFailure = { error };
  }
  try {
    await editor.deleteFile({ type: "delete_file", path: stage });
  } catch {
    // A provider can support ingress but lose its delete reply. Remove only
    // this exact attempt's staging file, through the same command fence.
    try {
      const cleanup = await run(
        `node -e ${shellQuote(`require('node:fs').rmSync(${JSON.stringify(stage)}, {force: true})`)}`,
      );
      if (sandboxCommandExitCode(cleanup) !== 0) {
        throw new Error("Staging file removal failed");
      }
    } catch {
      // This file contains only immutable, non-secret release bytes. Failed
      // housekeeping cannot invalidate a verified install or wrap its original
      // delivery error (especially pre-dispatch/outcome-unknown provenance).
      // Log one bounded identity, never provider errors, output, or client bytes.
      try {
        console.warn(
          "Managed Codemode client staging cleanup failed; installation result preserved",
          {
            stageFile: posix.basename(stage),
            installation: installationFailure ? "failed" : "verified",
          },
        );
      } catch {
        // Diagnostics must not change the installation result either.
      }
    }
  }
  if (installationFailure) throw installationFailure.error;
}

export function managedCodemodeClientEnvironment(directory: string): string[] {
  return [
    // A routing proxy can switch to a Connected Machine during the attempt.
    // Its native client is projected by the connection-bound exec transport.
    'if [ -z "${OPENGENI_CODEMODE_NATIVE_CLIENT:-}" ]; then',
    `  export PATH=${shellQuote(directory)}:"$PATH"`,
    `  export OPENGENI_CODEMODE_CLIENT_MODULE=${shellQuote(`${directory}/client.mjs`)}`,
    // The release's rg and jq go last, so the box's own copies win.
    `  ${managedShellToolsPathEnvironment()}`,
    "else",
    "  unset OPENGENI_CODEMODE_CLIENT_MODULE",
    "fi",
  ];
}
