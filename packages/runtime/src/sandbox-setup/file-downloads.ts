import {
  type Manifest,
  type SandboxClient,
  type SandboxSessionLike,
  type SandboxSessionState,
  dir,
  file,
} from "@openai/agents/sandbox";
import type { Settings } from "@opengeni/config";
import { normalizeResourceMountPath } from "@opengeni/contracts";
import { errorMessage } from "@opengeni/contracts/values";
import { posix as posixPath } from "node:path";
import { sandboxCommandExitCode, sandboxCommandOutput } from "../sandbox/command-result";
import { withSandboxOperationPurpose } from "../sandbox/operation-purpose";
import {
  type DirectFetchSource,
  type DirectFileTransfers,
  type MachineContact,
  fetchDirectly,
} from "../sandbox/selfhosted/direct-transfer";
import {
  isConnectedMachineAbsolutePath,
  isWindowsConnectedMachinePath,
  resolveConnectedMachinePath,
} from "../sandbox/selfhosted/workspace-path";
import {
  TurnSandboxCommandCancelledError,
  type TurnToolCancellationFence,
} from "../sandbox/turn-tool-cancellation/types";
import {
  SANDBOX_LIFECYCLE_COMMAND_TIMEOUT_MS,
  type SandboxLifecycleHookContext,
  assertSandboxCommandSucceeded,
  runSandboxLifecycleCommand,
} from "./lifecycle-hooks";
import { shellQuote } from "./shell-quote";

export type SandboxFileDownload = {
  fileId: string;
  mountPath: string;
  filename: string;
  url?: string;
  content?: Uint8Array;
  expiresAt?: Date | string;
  sizeBytes?: number;
  /** Finalized lowercase SHA-256 hex for integrity verification when available. */
  sha256?: string;
  /** Sign a new address for the same content, after the first one expired. */
  renewUrl?: () => Promise<{ url: string; expiresAt: Date | string }>;
};

export type SandboxFileDownloadFailure = {
  fileId: string;
  filename: string;
  path: string;
  reason: string;
  exitCode?: number;
  output?: string;
};

export type SandboxFileDownloadMaterializationResult = {
  failures: SandboxFileDownloadFailure[];
};

export function mergePathGrants(
  current: Manifest["extraPathGrants"] | undefined,
  target: Manifest["extraPathGrants"] | undefined,
): Manifest["extraPathGrants"] {
  const merged = new Map<string, Manifest["extraPathGrants"][number]>();
  for (const grant of [...(current ?? []), ...(target ?? [])]) {
    merged.set(grant.path, grant);
  }
  return [...merged.values()];
}

export function withSandboxFileDownloads(
  client: SandboxClient,
  downloads: SandboxFileDownload[],
  context: SandboxFileDownloadMaterializationContext = {},
): SandboxClient {
  const normalizedDownloads = normalizeSandboxFileDownloads(downloads);
  if (normalizedDownloads.length === 0) {
    return client;
  }
  const completed = new WeakSet<object>();
  const wrapSession = async <T extends SandboxSessionLike>(session: T): Promise<T> => {
    if (typeof session === "object" && session !== null && !completed.has(session)) {
      await materializeSandboxFileDownloads(session, normalizedDownloads, context);
      completed.add(session);
    }
    return session;
  };
  return {
    backendId: client.backendId,
    ...(client.supportsDefaultOptions !== undefined
      ? { supportsDefaultOptions: client.supportsDefaultOptions }
      : {}),
    ...(client.create
      ? {
          create: async (...args: any[]) =>
            await wrapSession(await (client.create as any)(...args)),
        }
      : {}),
    ...(client.resume
      ? {
          resume: async (state: SandboxSessionState) =>
            await wrapSession(await client.resume!(state)),
        }
      : {}),
    ...(client.delete
      ? {
          delete: async (state: SandboxSessionState) => await client.delete!(state),
        }
      : {}),
    ...(client.serializeSessionState
      ? {
          serializeSessionState: async (state: SandboxSessionState, options) =>
            await client.serializeSessionState!(state, options),
        }
      : {}),
    ...(client.canPersistOwnedSessionState
      ? {
          canPersistOwnedSessionState: async (state: SandboxSessionState) =>
            await client.canPersistOwnedSessionState!(state),
        }
      : {}),
    ...(client.canReusePreservedOwnedSession
      ? {
          canReusePreservedOwnedSession: async (state: SandboxSessionState) =>
            await client.canReusePreservedOwnedSession!(state),
        }
      : {}),
    ...(client.deserializeSessionState
      ? {
          deserializeSessionState: async (state: Record<string, unknown>) =>
            await client.deserializeSessionState!(state),
        }
      : {}),
  };
}

export type SandboxFileDownloadMaterializationContext = Pick<
  SandboxLifecycleHookContext,
  "onRuntimeEvent" | "runAs" | "commandRunner"
> & {
  /** The turn's effective sandbox backend. Only `selfhosted` (a Connected
   * Machine) receives working-directory guidance on a failed staging command. */
  sandboxBackend?: Settings["sandboxBackend"] | undefined;
  /** Lets Stop reach the downloads a machine runs itself. */
  runCancellable?: TurnToolCancellationFence["runCancellable"] | undefined;
};

export async function materializeSandboxFileDownloads(
  session: SandboxSessionLike,
  downloads: SandboxFileDownload[],
  context: SandboxFileDownloadMaterializationContext = {},
): Promise<SandboxFileDownloadMaterializationResult> {
  return await withSandboxOperationPurpose("file_resources", () =>
    materializeSandboxFileDownloadsUnscoped(session, downloads, context),
  );
}

async function materializeSandboxFileDownloadsUnscoped(
  session: SandboxSessionLike,
  downloads: SandboxFileDownload[],
  context: SandboxFileDownloadMaterializationContext,
): Promise<SandboxFileDownloadMaterializationResult> {
  const normalizedDownloads = normalizeSandboxFileDownloads(downloads);
  if (normalizedDownloads.length === 0) {
    return { failures: [] };
  }
  const workspaceRoot = sandboxSessionWorkspaceRoot(session);
  const direct = await fetchFilesDirectly(session, normalizedDownloads, workspaceRoot, context);
  if (direct) return direct;
  return await runDownloadLanes(
    normalizedDownloads,
    SANDBOX_FILE_DOWNLOAD_CONCURRENCY,
    async (download) =>
      await materializeOneSandboxFileDownload(session, download, workspaceRoot, context),
  );
}

async function runDownloadLanes(
  normalizedDownloads: SandboxFileDownload[],
  concurrency: number,
  materialize: (download: SandboxFileDownload) => Promise<SandboxFileDownloadFailure | undefined>,
): Promise<SandboxFileDownloadMaterializationResult> {
  // Each download is one sandbox command whose cost is dominated by the
  // provider's per-command round trip, not by the transfer. Run independent
  // targets concurrently; downloads that share a target path stay ordered in
  // their own lane so the last one written is still the last one listed.
  // Failures are reported in input order regardless of completion order.
  const failuresByIndex: (SandboxFileDownloadFailure | undefined)[] = [];
  const lanes = new Map<string, number[]>();
  normalizedDownloads.forEach((download, index) => {
    const key = sandboxDownloadRelativePath(download);
    const lane = lanes.get(key);
    if (lane) lane.push(index);
    else lanes.set(key, [index]);
  });
  const pending = [...lanes.values()];
  let cancellation: { error: unknown } | undefined;
  const runLanes = async (): Promise<void> => {
    for (let lane = pending.shift(); lane && !cancellation; lane = pending.shift()) {
      for (const index of lane) {
        if (cancellation) return;
        try {
          failuresByIndex[index] = await materialize(normalizedDownloads[index]!);
        } catch (error) {
          cancellation ??= { error };
          return;
        }
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, lanes.size) }, runLanes));
  if (cancellation) throw cancellation.error;
  return {
    failures: failuresByIndex.filter(
      (failure): failure is SandboxFileDownloadFailure => failure !== undefined,
    ),
  };
}

const SANDBOX_FILE_DOWNLOAD_CONCURRENCY = 6;
/** A machine's own line is shared by everything the person does on it. */
const DIRECT_FILE_DOWNLOAD_CONCURRENCY = 2;

type DirectDownloadSession = {
  withDirectFileFetches?<T>(
    work: (transfers: DirectFileTransfers) => Promise<T>,
  ): Promise<{ result: T } | null>;
};

/** Have the machine download the files itself, straight from storage and
 * without a shell. Null when this session or its agent cannot, or when a file
 * lacks the size or SHA-256 the agent verifies: nothing has been done then. */
async function fetchFilesDirectly(
  session: SandboxSessionLike,
  downloads: SandboxFileDownload[],
  workspaceRoot: string,
  context: SandboxFileDownloadMaterializationContext,
): Promise<SandboxFileDownloadMaterializationResult | null> {
  const machine = session as SandboxSessionLike & DirectDownloadSession;
  if (!machine.withDirectFileFetches) return null;
  if (
    !downloads.every(
      (download) => download.url && download.sizeBytes !== undefined && download.sha256,
    )
  )
    return null;
  // Every outcome is carried out as a value: a failed file is not an
  // interrupted write to the workspace.
  const finished = await machine.withDirectFileFetches(async (transfers) => {
    const contact: MachineContact = { answeredAt: Date.now() };
    try {
      const result = await runDownloadLanes(
        downloads,
        DIRECT_FILE_DOWNLOAD_CONCURRENCY,
        async (download) =>
          await fetchOneFileDirectly(transfers, download, workspaceRoot, context, contact),
      );
      return { result };
    } catch (error) {
      return { error };
    }
  });
  if (!finished) return null;
  if ("error" in finished.result) throw finished.result.error;
  return finished.result.result;
}

function directFetchSource(signed: {
  url: string;
  expiresAt?: Date | string | undefined;
}): DirectFetchSource {
  const expiresAt = signed.expiresAt ? new Date(signed.expiresAt).getTime() : Infinity;
  return { url: signed.url, expiresAt };
}

async function fetchOneFileDirectly(
  transfers: DirectFileTransfers,
  download: SandboxFileDownload,
  workspaceRoot: string,
  context: SandboxFileDownloadMaterializationContext,
  contact: MachineContact,
): Promise<SandboxFileDownloadFailure | undefined> {
  const targetPath = sandboxDownloadLogicalPath(download, workspaceRoot);
  const payload = downloadEventPayload(download, targetPath);
  await context.onRuntimeEvent?.({ type: "sandbox.operation.started", payload });
  const { renewUrl } = download;
  const transfer = async (signal?: AbortSignal) =>
    await fetchDirectly(
      transfers,
      {
        path: targetPath,
        size: String(download.sizeBytes!),
        sha256: download.sha256!,
        replace: true,
        createParents: true,
        within: workspaceRoot,
        runAs: context.runAs ?? "",
      },
      directFetchSource({ url: download.url!, expiresAt: download.expiresAt }),
      {
        contact,
        ...(renewUrl ? { renew: async () => directFetchSource(await renewUrl()) } : {}),
        ...(signal ? { signal } : {}),
      },
    );
  try {
    await (context.runCancellable ? context.runCancellable(transfer) : transfer());
  } catch (error) {
    if (error instanceof TurnSandboxCommandCancelledError) throw error;
    const failure = explainConnectedMachineRootDownloadFailure(
      sandboxFileDownloadFailure(download, targetPath, error),
      {
        sandboxBackend: context.sandboxBackend,
        workspaceRoot,
        targetRelativePath: sandboxDownloadRelativePath(download),
      },
    );
    await context.onRuntimeEvent?.({
      type: "sandbox.operation.failed",
      payload: { ...payload, error: failure.reason },
    });
    return failure;
  }
  await context.onRuntimeEvent?.({ type: "sandbox.operation.completed", payload });
  return undefined;
}

function downloadEventPayload(download: SandboxFileDownload, targetPath: string) {
  return {
    name: "file-resource-download",
    fileId: download.fileId,
    path: targetPath,
    sizeBytes: download.sizeBytes ?? null,
    expiresAt: download.expiresAt ? new Date(download.expiresAt).toISOString() : null,
  };
}

/** Download one file into the sandbox. Resolves to its failure (or undefined on
 * success); rejects only for turn cancellation or a runtime-event publication
 * failure, either of which aborts the whole batch as it did when sequential. */
async function materializeOneSandboxFileDownload(
  session: SandboxSessionLike,
  download: SandboxFileDownload,
  workspaceRoot: string,
  context: SandboxFileDownloadMaterializationContext,
): Promise<SandboxFileDownloadFailure | undefined> {
  const targetRelativePath = sandboxDownloadRelativePath(download);
  const targetPath = sandboxDownloadLogicalPath(download, workspaceRoot);
  const payload = {
    fileId: download.fileId,
    path: targetPath,
    sizeBytes: download.sizeBytes ?? null,
    expiresAt: download.expiresAt ? new Date(download.expiresAt).toISOString() : null,
  };
  await context.onRuntimeEvent?.({
    type: "sandbox.operation.started",
    payload: { name: "file-resource-download", ...payload },
  });
  if (!session.exec && !session.execCommand) {
    const failure = sandboxFileDownloadFailure(
      download,
      targetPath,
      "Sandbox file download materialization requires command execution support",
    );
    await context.onRuntimeEvent?.({
      type: "sandbox.operation.failed",
      payload: {
        name: "file-resource-download",
        ...payload,
        error: failure.reason,
      },
    });
    return failure;
  }
  let result: unknown;
  try {
    if (isWindowsConnectedMachinePath(workspaceRoot)) {
      // The download command below is written for a POSIX shell.
      throw new Error("Files can't be copied to a Windows machine yet");
    }
    result = await runSandboxLifecycleCommand(
      session,
      {
        cmd: sandboxFileDownloadCommand(download, targetRelativePath),
        workdir: workspaceRoot,
        ...(context.runAs ? { runAs: context.runAs } : {}),
        yieldTimeMs: SANDBOX_LIFECYCLE_COMMAND_TIMEOUT_MS,
        maxOutputTokens: 20_000,
      },
      context.commandRunner,
    );
    assertSandboxCommandSucceeded(result, `Sandbox file resource download ${download.fileId}`);
    await context.onRuntimeEvent?.({
      type: "sandbox.operation.completed",
      payload: { name: "file-resource-download", ...payload },
    });
    return undefined;
  } catch (error) {
    if (error instanceof TurnSandboxCommandCancelledError) throw error;
    const failure = explainConnectedMachineRootDownloadFailure(
      sandboxFileDownloadFailure(download, targetPath, error, result),
      { sandboxBackend: context.sandboxBackend, workspaceRoot, targetRelativePath },
    );
    await context.onRuntimeEvent?.({
      type: "sandbox.operation.failed",
      payload: {
        name: "file-resource-download",
        ...payload,
        error: failure.reason,
        ...(failure.exitCode !== undefined ? { exitCode: failure.exitCode } : {}),
        ...(failure.output ? { output: failure.output } : {}),
      },
    });
    return failure;
  }
}

function sandboxFileDownloadFailure(
  download: SandboxFileDownload,
  targetPath: string,
  error: unknown,
  result?: unknown,
): SandboxFileDownloadFailure {
  const exitCode = sandboxCommandExitCode(result);
  const output = sandboxCommandOutput(result);
  return {
    fileId: download.fileId,
    filename: download.filename,
    path: targetPath,
    reason: errorMessage(error),
    ...(exitCode !== null ? { exitCode } : {}),
    ...(output ? { output } : {}),
  };
}

/**
 * A Connected Machine session whose working directory is the filesystem root
 * (an older macOS LaunchAgent started by launchd at `/`, persisted on the
 * session at attach time) usually cannot stage Opengeni-owned files there: `/`
 * is a read-only system volume on macOS and unwritable for ordinary users
 * elsewhere. The raw command error tells neither the model nor the user what to
 * do, so prepend conditional guidance. The condition is structural (effective
 * backend + root), never a match on localized command output, so the wording
 * stays conditional. The raw output and exit code are kept unchanged, and
 * nothing is redirected to another host location: the cwd-relative
 * `.opengeni/...` contract stays intact.
 */
function explainConnectedMachineRootDownloadFailure(
  failure: SandboxFileDownloadFailure,
  input: {
    sandboxBackend: Settings["sandboxBackend"] | undefined;
    workspaceRoot: string;
    targetRelativePath: string;
  },
): SandboxFileDownloadFailure {
  if (input.sandboxBackend !== "selfhosted") return failure;
  if (posixPath.normalize(input.workspaceRoot) !== "/") return failure;
  return {
    ...failure,
    reason: [
      `The session's working directory is the filesystem root (/), which is often not writable (it is read-only on macOS), so staging the file at ${input.targetRelativePath} may have failed for that reason.`,
      "This session keeps that folder; start a new session on this machine with a writable working folder (for example the home directory). An updated agent defaults new sessions to the home directory.",
      `Underlying error: ${failure.reason}`,
    ].join(" "),
  };
}

export function sandboxFileDownloadFailureNote(failures: SandboxFileDownloadFailure[]): string {
  if (failures.length === 0) {
    return "";
  }
  return [
    "These attached files could not be copied into the sandbox and are not in their mountDirectory:",
    ...failures.map(
      (failure) => `- ${failure.filename} (fileId=${failure.fileId}): ${failure.reason}`,
    ),
    "If you need one, call files__files_get_download_url with its fileId and download it with the shell, or tell the user.",
  ].join("\n");
}

export function sandboxDownloadDirectory(download: SandboxFileDownload, mountPath: string): any {
  if (download.mountPath !== mountPath) {
    throw new Error(
      `File download materialization path mismatch for ${download.fileId}: expected ${mountPath}, got ${download.mountPath}`,
    );
  }
  assertSafeSandboxFilename(download.filename, download.fileId);
  if (download.content) {
    return dir({
      children: {
        [download.filename]: file({ content: download.content }),
      },
    });
  }
  return dir();
}

function normalizeManifestPath(path: string): string {
  return normalizeResourceMountPath(path);
}

export function normalizeSandboxFileDownloads(
  downloads: SandboxFileDownload[],
): SandboxFileDownload[] {
  return downloads.map((download) => {
    const mountPath = normalizeManifestPath(download.mountPath);
    assertSafeSandboxFilename(download.filename, download.fileId);
    if (!download.content && !download.url?.trim()) {
      throw new Error(
        `File download materialization requires content or a URL for ${download.fileId}`,
      );
    }
    if (
      download.sizeBytes !== undefined &&
      (!Number.isSafeInteger(download.sizeBytes) || download.sizeBytes < 0)
    ) {
      throw new Error(`Invalid sandbox file size for ${download.fileId}: ${download.sizeBytes}`);
    }
    const sha256 = download.sha256?.trim().toLowerCase();
    if (sha256 !== undefined && !/^[a-f0-9]{64}$/.test(sha256)) {
      throw new Error(`Invalid sandbox file SHA-256 for ${download.fileId}`);
    }
    return {
      ...download,
      mountPath,
      ...(sha256 ? { sha256 } : {}),
    };
  });
}

/**
 * One path segment inside the file's own mount directory. Separators, NUL and
 * the `.`/`..` segments are what can leave that directory; a name that only
 * contains two dots (`notes..txt`, `v1..2.csv`) is an ordinary file name.
 */
function isSafeSandboxFilename(filename: string): boolean {
  return (
    filename.length > 0 &&
    filename !== "." &&
    filename !== ".." &&
    !filename.includes("/") &&
    !filename.includes("\\") &&
    !filename.includes("\0")
  );
}

function assertSafeSandboxFilename(filename: string, fileId: string): void {
  if (!isSafeSandboxFilename(filename)) {
    throw new Error(`Invalid sandbox file name for ${fileId}`);
  }
}

function sandboxDownloadRelativePath(download: SandboxFileDownload): string {
  return posixPath.join(download.mountPath, download.filename);
}

function sandboxSessionWorkspaceRoot(session: SandboxSessionLike): string {
  const root = (session as { state?: { manifest?: { root?: unknown } } }).state?.manifest?.root;
  return typeof root === "string" && isConnectedMachineAbsolutePath(root) ? root : "/workspace";
}

function sandboxDownloadLogicalPath(
  download: SandboxFileDownload,
  workspaceRoot = "/workspace",
): string {
  const relativePath = sandboxDownloadRelativePath(download);
  return isWindowsConnectedMachinePath(workspaceRoot)
    ? resolveConnectedMachinePath(workspaceRoot, relativePath)
    : posixPath.join(workspaceRoot, relativePath);
}

function sandboxFileDownloadCommand(download: SandboxFileDownload, targetPath: string): string {
  if (!download.url) {
    throw new Error(`File download materialization URL is empty for ${download.fileId}`);
  }
  const targetDir = posixPath.dirname(targetPath);
  const canVerifyExisting = download.sizeBytes !== undefined || download.sha256 !== undefined;
  const directoryCommands: string[] = [];
  let directory = "";
  for (const segment of targetDir.split("/")) {
    directory = directory ? `${directory}/${segment}` : segment;
    directoryCommands.push(
      `if [ -L ${shellQuote(directory)} ]; then echo ${shellQuote(`Refusing symlinked attachment directory: ${directory}`)} >&2; exit 73; fi`,
      `mkdir -p -- ${shellQuote(directory)}`,
    );
  }
  const verificationCommands = [
    "verify_attachment() {",
    '  candidate="$1"',
    '  [ -f "$candidate" ] && [ ! -L "$candidate" ] || return 1',
    ...(download.sizeBytes !== undefined
      ? [
          "  actual_size=$(wc -c < \"$candidate\" | tr -d '[:space:]')",
          `  [ "$actual_size" = ${shellQuote(String(download.sizeBytes))} ] || return 1`,
        ]
      : []),
    ...(download.sha256
      ? [
          "  if command -v sha256sum >/dev/null 2>&1; then",
          "    actual_sha=$(sha256sum \"$candidate\" | awk '{print $1}')",
          "  elif command -v shasum >/dev/null 2>&1; then",
          "    actual_sha=$(shasum -a 256 \"$candidate\" | awk '{print $1}')",
          "  else",
          '    echo "No SHA-256 verifier is available for attachment delivery" >&2',
          "    return 2",
          "  fi",
          `  [ "$actual_sha" = ${shellQuote(download.sha256)} ] || return 1`,
        ]
      : []),
    "  return 0",
    "}",
  ];
  return [
    "set +x",
    "set -eu",
    ...directoryCommands,
    ...verificationCommands,
    `if [ -L ${shellQuote(targetPath)} ]; then echo ${shellQuote("Refusing symlinked attachment target")} >&2; exit 73; fi`,
    `if [ -e ${shellQuote(targetPath)} ] && [ ! -f ${shellQuote(targetPath)} ]; then echo ${shellQuote("Refusing non-file attachment target")} >&2; exit 73; fi`,
    `if ${canVerifyExisting ? `verify_attachment ${shellQuote(targetPath)}` : "false"}; then`,
    "  :",
    "else",
    `  tmp=$(mktemp ${shellQuote(`${targetPath}.opengeni-download.XXXXXX`)})`,
    '  cleanup() { rm -f -- "$tmp"; }',
    "  trap cleanup EXIT",
    `  curl --fail --location --silent --show-error --connect-timeout 10 --max-time 120 --retry 3 --retry-delay 1 --retry-max-time 180 --output "$tmp" ${shellQuote(download.url)}`,
    '  if ! verify_attachment "$tmp"; then echo "Downloaded attachment failed size or SHA-256 verification" >&2; exit 74; fi',
    `  mv -f -- "$tmp" ${shellQuote(targetPath)}`,
    "  trap - EXIT",
    "fi",
    `chmod a-w -- ${shellQuote(targetPath)} 2>/dev/null || true`,
  ].join("\n");
}
