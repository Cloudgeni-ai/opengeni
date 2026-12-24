import {
  CredentialProviderMcpMaterial,
  type CredentialProviderMcpMaterial as McpMaterial,
  type RunCredentialAuthNeeded,
  type RunCredentialFile,
  type RunCredentialsResolution,
} from "@opengeni/contracts";
import type {
  ExecCommandArgs,
  SandboxClient,
  SandboxSessionLike,
  SandboxSessionState,
} from "@openai/agents/sandbox";
import { withSandboxOperationPurpose } from "./operation-purpose";
import {
  isModalShellStartFailureMessage,
  sanitizeModalShellStartFailureMessage,
} from "./providers/modal-process-start";
import { runWithSecretCarryForRewrittenCommand } from "./secret-delivery";
import { isRecord } from "@opengeni/contracts/values";
import {
  AZURE_CLI_FEDERATED_TOKEN_VARIABLE,
  azureCliConfigDirectory,
  azureCliSignInWrapper,
  AZURE_CLI_WRAPPER_PROBE,
  runCredentialCommandDirectory,
  runCredentialHomeCommandDirectory,
} from "./azure-cli-sign-in";
import { GOOGLE_CLOUD_CLI_CREDENTIAL_VARIABLE, googleCloudCliWrapper } from "./google-cloud-cli";

const MAX_ENVIRONMENT_ENTRIES = 256;
const MAX_ENVIRONMENT_VALUE_BYTES = 64 * 1024;
const MAX_CREDENTIAL_FILES = 64;
const MAX_CREDENTIAL_FILE_BYTES = 1024 * 1024;
const MAX_TOTAL_MATERIAL_BYTES = 4 * 1024 * 1024;
const MAX_AUTH_NEEDED_NOTICES = 32;
// Encoded chunks must leave room for both the cancellation shell and the SDK
// run-as wrapper, each of which repeats and quotes the command. Keep chunks
// base64-aligned and bounded without dropping any credential bytes.
const WRITE_CHUNK_BYTES = 1536;
// One generation is a sequence of small shell steps. Steps are packed into as
// few sandbox commands as this bound allows, so an ordinary generation is one
// round trip instead of several per file. Each step runs in its own subshell,
// so umask and variables behave exactly as when every step was its own command.
const COMMAND_STEP_BUDGET_BYTES = 12 * 1024;
const COMMAND_OK_MARKER = "__OPENGENI_RUN_CREDENTIAL_COMMAND_OK__";
const AUTH_NEEDED_REASONS = new Set([
  "missing_connection",
  "expired",
  "insufficient_scope",
  "refresh_failed",
]);
const PORTABLE_LOCK_STALE_MINUTES = 2;

export type RunCredentialExpectedScope = {
  accountId: string;
  workspaceId: string;
  sessionId: string;
};

export type NormalizedRunCredentialMaterial = {
  environment: Record<string, string>;
  files: RunCredentialFile[];
  fileEnvironment: Record<string, string>;
  expiresAt: Date | null;
  authNeeded: RunCredentialAuthNeeded[];
  mcp?: McpMaterial;
  /**
   * Host-side renewal schedule, when the resolver sets it: renew at this
   * time, whatever the expiries. Never written to the sandbox.
   */
  renewAt?: Date;
};

export type RunCredentialCommandSession = Pick<SandboxSessionLike, "exec" | "execCommand">;
export type RunCredentialCommandRunner = (
  session: RunCredentialCommandSession,
  args: ExecCommandArgs,
) => Promise<unknown>;
export type RunCredentialSessionReady = (
  session: RunCredentialCommandSession,
) => Promise<void> | void;

export class RunCredentialValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RunCredentialValidationError";
  }
}

function byteLength(value: string): number {
  return new TextEncoder().encode(value).byteLength;
}

function assertBoundedString(value: unknown, label: string, maxBytes: number): void {
  if (value === undefined) return;
  if (typeof value !== "string") {
    throw new RunCredentialValidationError(`${label} must be a string`);
  }
  if (byteLength(value) > maxBytes) {
    throw new RunCredentialValidationError(`${label} exceeds ${maxBytes} bytes`);
  }
  if (value?.includes("\0")) {
    throw new RunCredentialValidationError(`${label} contains a NUL byte`);
  }
}

function requiredBoundedString(value: unknown, label: string, maxBytes: number): string {
  if (typeof value !== "string") {
    throw new RunCredentialValidationError(`${label} must be a string`);
  }
  assertBoundedString(value, label, maxBytes);
  return value;
}

function assertOptionalNonEmptyString(value: unknown, label: string, maxBytes: number): void {
  assertBoundedString(value, label, maxBytes);
  if (typeof value === "string" && !value.trim()) {
    throw new RunCredentialValidationError(`${label} must not be empty`);
  }
}

function normalizeAuthNeeded(notices: unknown, required: boolean): RunCredentialAuthNeeded[] {
  if (notices !== undefined && !Array.isArray(notices)) {
    throw new RunCredentialValidationError("authNeeded must be an array");
  }
  const rawNotices = notices ?? [];
  const normalized: RunCredentialAuthNeeded[] = [];
  if (required && rawNotices.length === 0) {
    throw new RunCredentialValidationError("auth_needed resolution must contain a notice");
  }
  if (rawNotices.length > MAX_AUTH_NEEDED_NOTICES) {
    throw new RunCredentialValidationError(
      `auth-needed notice count exceeds ${MAX_AUTH_NEEDED_NOTICES}`,
    );
  }
  for (const [index, notice] of rawNotices.entries()) {
    if (!isRecord(notice)) {
      throw new RunCredentialValidationError(`authNeeded[${index}] must be an object`);
    }
    const reason = notice.reason;
    if (typeof reason !== "string" || !AUTH_NEEDED_REASONS.has(reason)) {
      throw new RunCredentialValidationError(`authNeeded[${index}].reason is invalid`);
    }
    assertOptionalNonEmptyString(notice.providerDomain, `authNeeded[${index}].providerDomain`, 512);
    assertOptionalNonEmptyString(notice.connectionId, `authNeeded[${index}].connectionId`, 512);
    assertOptionalNonEmptyString(notice.resource, `authNeeded[${index}].resource`, 2_048);
    assertOptionalNonEmptyString(notice.message, `authNeeded[${index}].message`, 2_048);
    if (notice.scopes !== undefined && !Array.isArray(notice.scopes)) {
      throw new RunCredentialValidationError(`authNeeded[${index}].scopes must be an array`);
    }
    const scopes = notice.scopes ?? [];
    if (scopes.length > 128) {
      throw new RunCredentialValidationError(`authNeeded[${index}].scopes exceeds 128 entries`);
    }
    for (const scope of scopes) {
      requiredBoundedString(scope, `authNeeded[${index}].scope`, 512);
      if (!scope.trim()) {
        throw new RunCredentialValidationError(`authNeeded[${index}].scope must not be empty`);
      }
    }
    if (notice.authorizationUrl !== undefined) {
      const authorizationUrl = requiredBoundedString(
        notice.authorizationUrl,
        `authNeeded[${index}].authorizationUrl`,
        4_096,
      );
      let url: URL;
      try {
        url = new URL(authorizationUrl);
      } catch {
        throw new RunCredentialValidationError(`authNeeded[${index}].authorizationUrl is invalid`);
      }
      if (url.protocol !== "https:" && url.protocol !== "http:") {
        throw new RunCredentialValidationError(
          `authNeeded[${index}].authorizationUrl must use http or https`,
        );
      }
    }
    normalized.push({
      reason: reason as RunCredentialAuthNeeded["reason"],
      ...(typeof notice.providerDomain === "string"
        ? { providerDomain: notice.providerDomain }
        : {}),
      ...(typeof notice.connectionId === "string" ? { connectionId: notice.connectionId } : {}),
      ...(scopes.length > 0 ? { scopes: scopes as string[] } : {}),
      ...(typeof notice.resource === "string" ? { resource: notice.resource } : {}),
      ...(typeof notice.authorizationUrl === "string"
        ? { authorizationUrl: notice.authorizationUrl }
        : {}),
      ...(typeof notice.message === "string" ? { message: notice.message } : {}),
    });
  }
  return normalized;
}

function assertResolutionScope(
  resolution: Record<string, unknown>,
  expected: RunCredentialExpectedScope,
): void {
  if (
    resolution.accountId !== expected.accountId ||
    resolution.workspaceId !== expected.workspaceId ||
    resolution.sessionId !== expected.sessionId
  ) {
    throw new RunCredentialValidationError("run credential provider returned a scope mismatch");
  }
}

function normalizeRelativeFilePath(path: string): string {
  if (
    path.length === 0 ||
    path.length > 240 ||
    path.startsWith("/") ||
    path.includes("\\") ||
    path.includes("\0")
  ) {
    throw new RunCredentialValidationError(`invalid run credential file path: ${path}`);
  }
  const segments = path.split("/");
  if (segments.some((segment) => segment.length === 0 || segment === "." || segment === "..")) {
    throw new RunCredentialValidationError(`invalid run credential file path: ${path}`);
  }
  return path;
}

function assertEnvironmentName(name: string, label: string): void {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
    throw new RunCredentialValidationError(`invalid ${label}: ${name}`);
  }
}

/**
 * Validate the untrusted host-port response before any secret is written to a
 * box. The host owns credential selection; Opengeni owns scope checks, bounds,
 * path safety, and the transport lifecycle.
 */
export function normalizeRunCredentialsResolution(
  resolution: Extract<RunCredentialsResolution, { status: "not_applicable" }>,
  expected: RunCredentialExpectedScope,
  now?: Date,
): null;
export function normalizeRunCredentialsResolution(
  resolution: Exclude<RunCredentialsResolution, { status: "not_applicable" }>,
  expected: RunCredentialExpectedScope,
  now?: Date,
): NormalizedRunCredentialMaterial;
export function normalizeRunCredentialsResolution(
  resolution: RunCredentialsResolution,
  expected: RunCredentialExpectedScope,
  now?: Date,
): NormalizedRunCredentialMaterial | null;
export function normalizeRunCredentialsResolution(
  resolution: RunCredentialsResolution,
  expected: RunCredentialExpectedScope,
  now: Date = new Date(),
): NormalizedRunCredentialMaterial | null {
  if (!isRecord(resolution)) {
    throw new RunCredentialValidationError("run credential resolution must be an object");
  }
  const candidate = resolution as unknown as Record<string, unknown>;
  if (
    candidate.status !== "ok" &&
    candidate.status !== "auth_needed" &&
    candidate.status !== "not_applicable"
  ) {
    throw new RunCredentialValidationError("run credential resolution status is invalid");
  }
  assertResolutionScope(candidate, expected);
  if (candidate.status === "not_applicable") return null;
  const authNeeded = normalizeAuthNeeded(candidate.authNeeded, candidate.status === "auth_needed");
  if (candidate.status === "auth_needed") {
    return {
      environment: {},
      files: [],
      fileEnvironment: {},
      expiresAt: null,
      authNeeded,
    };
  }

  if (!isRecord(candidate.environment)) {
    throw new RunCredentialValidationError("run credential environment must be an object");
  }
  const environmentEntries = Object.entries(candidate.environment);
  if (environmentEntries.length > MAX_ENVIRONMENT_ENTRIES) {
    throw new RunCredentialValidationError(
      `run credential environment exceeds ${MAX_ENVIRONMENT_ENTRIES} entries`,
    );
  }
  let totalBytes = 0;
  const environment: Record<string, string> = {};
  for (const [name, rawValue] of environmentEntries) {
    assertEnvironmentName(name, "run credential environment name");
    const value = requiredBoundedString(
      rawValue,
      `run credential environment value: ${name}`,
      MAX_ENVIRONMENT_VALUE_BYTES,
    );
    const valueBytes = byteLength(value);
    totalBytes += valueBytes;
    Object.defineProperty(environment, name, {
      value,
      enumerable: true,
      configurable: true,
      writable: true,
    });
  }

  if (candidate.files !== undefined && !Array.isArray(candidate.files)) {
    throw new RunCredentialValidationError("run credential files must be an array");
  }
  const files = candidate.files ?? [];
  if (files.length > MAX_CREDENTIAL_FILES) {
    throw new RunCredentialValidationError(
      `run credential file count exceeds ${MAX_CREDENTIAL_FILES}`,
    );
  }
  const paths = new Map<string, string>();
  const normalizedFiles = files.map((file, index) => {
    if (!isRecord(file)) {
      throw new RunCredentialValidationError(`run credential file ${index} must be an object`);
    }
    const path = normalizeRelativeFilePath(
      requiredBoundedString(file.path, `run credential file ${index} path`, 240),
    );
    const folded = path.toLocaleLowerCase("en-US");
    const collision = paths.get(folded);
    if (collision !== undefined) {
      throw new RunCredentialValidationError(
        `run credential file path collision: ${collision} and ${path}`,
      );
    }
    paths.set(folded, path);
    const content = requiredBoundedString(
      file.content,
      `run credential file content: ${path}`,
      MAX_CREDENTIAL_FILE_BYTES,
    );
    const contentBytes = byteLength(content);
    if (file.mode !== undefined && file.mode !== "0400" && file.mode !== "0600") {
      throw new RunCredentialValidationError(`run credential file mode is invalid: ${path}`);
    }
    totalBytes += contentBytes;
    return {
      path,
      content,
      mode: file.mode ?? "0600",
      ...(file.renewable === true ? { renewable: true } : {}),
    } as RunCredentialFile;
  });

  if (candidate.fileEnvironment !== undefined && !isRecord(candidate.fileEnvironment)) {
    throw new RunCredentialValidationError("run credential fileEnvironment must be an object");
  }
  const fileEnvironment: Record<string, string> = {};
  for (const [name, unresolvedPath] of Object.entries(candidate.fileEnvironment ?? {})) {
    assertEnvironmentName(name, "run credential file environment name");
    if (Object.prototype.hasOwnProperty.call(environment, name)) {
      throw new RunCredentialValidationError(
        `run credential environment name is declared twice: ${name}`,
      );
    }
    const path = normalizeRelativeFilePath(
      requiredBoundedString(unresolvedPath, `run credential file environment path: ${name}`, 240),
    );
    if (!paths.has(path.toLocaleLowerCase("en-US"))) {
      throw new RunCredentialValidationError(
        `run credential file environment references an unknown file: ${path}`,
      );
    }
    Object.defineProperty(fileEnvironment, name, {
      value: path,
      enumerable: true,
      configurable: true,
      writable: true,
    });
  }
  if (environmentEntries.length + Object.keys(fileEnvironment).length > MAX_ENVIRONMENT_ENTRIES) {
    throw new RunCredentialValidationError(
      `combined run credential environment exceeds ${MAX_ENVIRONMENT_ENTRIES} entries`,
    );
  }
  if (totalBytes > MAX_TOTAL_MATERIAL_BYTES) {
    throw new RunCredentialValidationError(
      `run credential material exceeds ${MAX_TOTAL_MATERIAL_BYTES} bytes`,
    );
  }

  let expiresAt: Date | null = null;
  if (candidate.expiresAt !== undefined && candidate.expiresAt !== null) {
    const expiry = requiredBoundedString(candidate.expiresAt, "run credential expiry", 128);
    expiresAt = new Date(expiry);
    if (!Number.isFinite(expiresAt.getTime()) || expiresAt.getTime() <= now.getTime()) {
      throw new RunCredentialValidationError("run credential expiry is invalid or already expired");
    }
  }
  const parsedMcp = CredentialProviderMcpMaterial.safeParse(
    candidate.mcp === undefined ? [] : candidate.mcp,
  );
  if (!parsedMcp.success) {
    // Zod issues can contain untrusted inputs. Never expose credential values
    // through errors that a worker may publish or log.
    throw new RunCredentialValidationError("run MCP credential material is invalid");
  }
  // Per-target expiry is enforced by the attempt-local MCP controller. A
  // stale or unselected entry must not prevent unrelated sandbox material.
  return {
    environment,
    files: normalizedFiles,
    fileEnvironment,
    expiresAt,
    authNeeded,
    ...(parsedMcp.data.length ? { mcp: parsedMcp.data } : {}),
  };
}

function assertPathIdentity(value: string, label: string): string {
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(value)) {
    throw new RunCredentialValidationError(`${label} is not safe for a credential path`);
  }
  return value;
}

const RUN_CREDENTIALS_DIRECTORY = "/tmp/opengeni-run-credentials";

/**
 * True when the shared parent belongs to the user running the command. `/tmp`
 * is world-writable, so on a computer with several users someone else could
 * have placed the parent, or a link to one. This holds for root too: it would run
 * what the other user wrote.
 */
const RUN_CREDENTIALS_DIRECTORY_IS_TRUSTED = `[ ! -L ${RUN_CREDENTIALS_DIRECTORY} ] && [ -O ${RUN_CREDENTIALS_DIRECTORY} ]`;
const RUN_CREDENTIALS_DIRECTORY_REFUSAL = `${RUN_CREDENTIALS_DIRECTORY} belongs to another user of this computer`;

export function runCredentialRoot(sessionId: string): string {
  return `${RUN_CREDENTIALS_DIRECTORY}/${assertPathIdentity(sessionId, "sessionId")}`;
}

export function runCredentialPointerFile(sessionId: string): string {
  return `${runCredentialRoot(sessionId)}/current`;
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

function base64(value: string): string {
  return Buffer.from(value, "utf8").toString("base64");
}

function portableBase64DecodeCommand(): string {
  return [
    "{",
    "if printf %s QQ== | base64 -d >/dev/null 2>&1; then base64 -d",
    "elif printf %s QQ== | base64 -D >/dev/null 2>&1; then base64 -D",
    "elif command -v openssl >/dev/null 2>&1; then openssl base64 -d -A",
    "else exit 69",
    "fi",
    "}",
  ].join("\n");
}

/** Prefer util-linux flock; fall back to an atomic, stale-reaped mkdir lock. */
function pointerLockAcquireCommands(root: string): string[] {
  const lockFile = shellQuote(`${root}/.pointer.lock`);
  const lockDirectory = shellQuote(`${root}/.pointer.lockdir`);
  return [
    `if command -v flock >/dev/null 2>&1; then`,
    `  exec 9>${lockFile}`,
    "  flock -w 30 9",
    "  _opengeni_pointer_lock_kind=flock",
    "else",
    `  _opengeni_pointer_lock_dir=${lockDirectory}`,
    "  _opengeni_pointer_lock_deadline=$(($(date +%s) + 30))",
    '  while ! mkdir "$_opengeni_pointer_lock_dir" 2>/dev/null; do',
    `    if find "$_opengeni_pointer_lock_dir" -prune -mmin +${PORTABLE_LOCK_STALE_MINUTES} -print 2>/dev/null | grep -q .; then`,
    '      _opengeni_stale_lock="${_opengeni_pointer_lock_dir}.stale.$$"',
    '      if mv "$_opengeni_pointer_lock_dir" "$_opengeni_stale_lock" 2>/dev/null; then',
    '        rm -rf -- "$_opengeni_stale_lock"',
    "        continue",
    "      fi",
    "    fi",
    '    [ "$(date +%s)" -lt "$_opengeni_pointer_lock_deadline" ] || exit 73',
    "    sleep 0.1",
    "  done",
    "  _opengeni_pointer_lock_kind=directory",
    `  trap 'rmdir ${lockDirectory} 2>/dev/null || :' EXIT HUP INT TERM`,
    "fi",
  ];
}

function pointerLockReleaseCommands(): string[] {
  return [
    'if [ "${_opengeni_pointer_lock_kind:-}" = directory ]; then',
    '  rmdir "$_opengeni_pointer_lock_dir" 2>/dev/null || :',
    "  trap - EXIT HUP INT TERM",
    "fi",
  ];
}

function outputOf(result: unknown): string {
  if (typeof result === "string") return result;
  if (!result || typeof result !== "object") return "";
  const candidate = result as {
    output?: unknown;
    stdout?: unknown;
    stderr?: unknown;
  };
  return [candidate.output, candidate.stdout, candidate.stderr]
    .filter((value): value is string => typeof value === "string")
    .join("\n");
}

/**
 * The sandbox answered, but the credential command did not succeed. No answer
 * (or a machine that cannot start programs) is never this error.
 */
export class RunCredentialCommandFailedError extends Error {
  override readonly name = "RunCredentialCommandFailedError";
}

const BOX_DISK_FAILURE = /no space left on device|disk quota exceeded|read-only file system/i;

async function runCredentialCommand(
  session: RunCredentialCommandSession,
  cmd: string,
  commandRunner?: RunCredentialCommandRunner,
  /**
   * The box kills the command after this many seconds. A box without
   * `timeout` runs nothing and the command fails.
   */
  deadlineSeconds?: number,
  /** For a POSIX script that must also run on an image without `bash`. */
  posixShell = false,
): Promise<string> {
  const marked = `set +x\nset -eu\n${cmd}\nprintf '\\n${COMMAND_OK_MARKER}\\n'`;
  const shell = 'env -u BASH_ENV bash --noprofile --norc -c "$_opengeni_command"';
  const args: ExecCommandArgs = {
    cmd:
      deadlineSeconds === undefined
        ? `set +x\n${posixShell ? "sh" : "env -u BASH_ENV bash --noprofile --norc"} -c ${shellQuote(marked)}`
        : [
            "set +x",
            `_opengeni_command=${shellQuote(marked)}`,
            // Without `timeout` the deadline can't hold: nothing runs.
            `if command -v timeout >/dev/null 2>&1; then timeout -s KILL ${boxDeadline(deadlineSeconds)} ${shell}; else exit 75; fi`,
          ].join("\n"),
    yieldTimeMs: 120_000,
    maxOutputTokens: 4_000,
  };
  const result = commandRunner
    ? await commandRunner(session, args)
    : session.exec
      ? await session.exec(args)
      : session.execCommand
        ? await session.execCommand(args)
        : undefined;
  const output = outputOf(result);
  // On a line of its own: a failure can repeat the command, marker included.
  if (!output.split(/\r?\n/u).includes(COMMAND_OK_MARKER)) {
    // The output can hold credential text, so only known phrases are kept:
    // the refusal below, or a disk failure, so setup can tell a full box
    // (which the model can fix) from other failures.
    if (output.split(/\r?\n/u).includes(RUN_CREDENTIALS_DIRECTORY_REFUSAL)) {
      throw new RunCredentialCommandFailedError(
        `run credentials were not written: ${RUN_CREDENTIALS_DIRECTORY_REFUSAL}. Remove it, or run Opengeni as the user who owns it`,
      );
    }
    // Modal's answer when the box cannot start a shell, without the command it
    // repeats: setup replaces such a box (sandbox-setup-agent-failure.ts).
    if (isModalShellStartFailureMessage(output)) {
      throw new Error("run credential materialization command failed", {
        cause: new Error(sanitizeModalShellStartFailureMessage(output)),
      });
    }
    const disk = BOX_DISK_FAILURE.exec(output);
    throw new RunCredentialCommandFailedError(
      "run credential materialization command failed",
      disk ? { cause: new Error(disk[0]) } : undefined,
    );
  }
  return output;
}

/** Run ordered steps in as few commands as the bound allows. Every step keeps
 * its own subshell, so a packed command behaves like the separate commands. */
async function runCredentialSteps(
  session: RunCredentialCommandSession,
  steps: readonly string[],
  commandRunner?: RunCredentialCommandRunner,
  deadlineSeconds?: number,
): Promise<string> {
  let batch: string[] = [];
  let batchBytes = 0;
  let output = "";
  const flush = async () => {
    if (batch.length === 0) return;
    const cmd = batch.map((step) => `(\n${step}\n)`).join("\n");
    batch = [];
    batchBytes = 0;
    output = await runCredentialCommand(session, cmd, commandRunner, deadlineSeconds);
  };
  for (const step of steps) {
    const stepBytes = byteLength(step) + 5;
    if (batch.length > 0 && batchBytes + stepBytes > COMMAND_STEP_BUDGET_BYTES) await flush();
    batch.push(step);
    batchBytes += stepBytes;
  }
  await flush();
  // The output of the last command, which holds the generation's final step.
  return output;
}

function credentialFileWriteSteps(
  directory: string,
  relativePath: string,
  content: string,
): string[] {
  const steps = [
    credentialFileCommand(directory, relativePath, ': > "$_opengeni_credential_path"'),
  ];
  const encoded = base64(content);
  for (let offset = 0; offset < encoded.length; offset += WRITE_CHUNK_BYTES) {
    const chunk = encoded.slice(offset, offset + WRITE_CHUNK_BYTES);
    steps.push(
      credentialFileCommand(
        directory,
        relativePath,
        `printf %s ${shellQuote(chunk)} | ${portableBase64DecodeCommand()} >> "$_opengeni_credential_path"`,
      ),
    );
  }
  steps.push(
    credentialFileCommand(
      directory,
      relativePath,
      `[ "$(wc -c < "$_opengeni_credential_path" | tr -d '[:space:]')" = ${shellQuote(String(byteLength(content)))} ]`,
    ),
  );
  return steps;
}

function credentialFileCommand(directory: string, relativePath: string, command: string): string {
  // Avoid multiplying accepted path quotes through nested shell wrappers. The
  // existing outer Bash decodes only literal UTF-8 bytes, including trailing
  // newlines, without evaluating host-provided text or invoking a path decoder.
  const escapedPath = [...Buffer.from(relativePath, "utf8")]
    .map((byte) => `\\x${byte.toString(16).padStart(2, "0")}`)
    .join("");
  return [
    `printf -v _opengeni_credential_path %b ${shellQuote(escapedPath)}`,
    `_opengeni_credential_path=${shellQuote(directory)}/"$_opengeni_credential_path"`,
    command,
  ].join("\n");
}

export type MaterializeRunCredentialsOptions = {
  sessionId: string;
  attemptId: string;
  executionGeneration: number;
  /** Initial provision after recovery may prune generations from older attempts. */
  pruneOtherAttempts?: boolean;
  /** An all-auth-needed replacement removes every prior readable generation. */
  prunePreviousGenerations?: boolean;
  /** Renewal keeps the active and immediately prior same-attempt generations. */
  pruneSupersededGenerations?: boolean;
  commandRunner?: RunCredentialCommandRunner;
  /**
   * The box kills each command after this many seconds, so a caller that
   * stops waiting knows when none still runs. A box without `timeout` runs
   * nothing and the write fails.
   */
  boxDeadlineSeconds?: number;
  /**
   * Directories under `live/files` (for example `gcp/<binding>`) carried over
   * from the generation `live` names into this one, when this one does not
   * write them and their expiry file ({@link RUN_CREDENTIAL_EXPIRY_FILE}) says
   * at least `keepLiveMinRemainingSeconds` are left by the box's clock.
   * `onKept` is told which were carried and how many seconds they had left.
   */
  keepLiveDirectories?: readonly string[];
  keepLiveMinRemainingSeconds?: number;
  onKept?: (kept: RunCredentialKeptDirectory[]) => void;
};

/** A directory a write carried over, and the seconds its files had left. */
export type RunCredentialKeptDirectory = { directory: string; remainingSeconds: number };

/**
 * The file in a renewable directory (for example `azure/<binding>`) that
 * holds, as Unix seconds, when the credentials in it expire. Written with
 * them, so a rewrite of the same credentials keeps their expiry; only a
 * directory with one can be carried over (keepLiveDirectories).
 */
export const RUN_CREDENTIAL_EXPIRY_FILE = "expires-at";

const KEPT_MARKER = "__OPENGENI_RUN_CREDENTIAL_KEPT__";

/** Shell lines that carry kept directories into the staged generation. */
function keptDirectorySteps(options: MaterializeRunCredentialsOptions): string[] {
  const directories = options.keepLiveDirectories ?? [];
  if (directories.length === 0) return [];
  const minimum = options.keepLiveMinRemainingSeconds;
  if (minimum === undefined || !Number.isSafeInteger(minimum) || minimum <= 0) {
    throw new RunCredentialValidationError(
      "keepLiveMinRemainingSeconds must be a positive integer",
    );
  }
  return directories.flatMap((directory) => {
    if (!KEPT_DIRECTORY.test(directory)) {
      throw new RunCredentialValidationError(`kept directory is invalid: ${directory}`);
    }
    const from = `"$_opengeni_credential_root/live/files/"${shellQuote(directory)}`;
    const to = `"$_opengeni_credential_root/versions/.stage-$_opengeni_credential_version_name/files/"${shellQuote(directory)}`;
    return [
      `if [ -d ${from} ] && [ ! -e ${to} ]; then`,
      `  _opengeni_expires=$(cat -- ${from}/${RUN_CREDENTIAL_EXPIRY_FILE} 2>/dev/null || :)`,
      '  case "$_opengeni_expires" in ""|*[!0-9]*) _opengeni_expires=0 ;; esac',
      "  _opengeni_remaining=$((_opengeni_expires - $(date +%s)))",
      `  if [ "$_opengeni_remaining" -ge ${minimum} ]; then`,
      `    _opengeni_kept=${to}`,
      '    mkdir -p -- "${_opengeni_kept%/*}"',
      `    cp -pR -- ${from} "$_opengeni_kept"`,
      `    printf '\n%s %s %s\n' ${KEPT_MARKER} ${shellQuote(directory)} "$_opengeni_remaining"`,
      "  fi",
      "fi",
    ];
  });
}

function reportKept(options: MaterializeRunCredentialsOptions, output: string): void {
  if (!options.onKept || !options.keepLiveDirectories?.length) return;
  const wanted = new Set(options.keepLiveDirectories);
  // A box can report its output more than once (as output and as stdout).
  const kept = new Map<string, number>();
  for (const line of output.split("\n")) {
    const [marker, directory, remaining] = line.trim().split(" ");
    if (marker !== KEPT_MARKER || !directory || !wanted.has(directory)) continue;
    const remainingSeconds = Number(remaining);
    if (Number.isSafeInteger(remainingSeconds) && remainingSeconds >= 0) {
      kept.set(directory, Math.min(remainingSeconds, kept.get(directory) ?? remainingSeconds));
    }
  }
  options.onKept(
    [...kept].map(([directory, remainingSeconds]) => ({ directory, remainingSeconds })),
  );
}

function boxDeadline(seconds: number): number {
  if (!Number.isSafeInteger(seconds) || seconds <= 0 || seconds > 3_600) {
    throw new RunCredentialValidationError("boxDeadlineSeconds must be 1 to 3600");
  }
  return seconds;
}

const KEPT_DIRECTORY = /^[A-Za-z0-9_-][A-Za-z0-9._-]*(\/[A-Za-z0-9_-][A-Za-z0-9._-]*)*$/;

/**
 * In a renewable credential file's content, this text becomes the stable
 * directory of the renewable files, so one can name another (a GCP credential
 * configuration names its token file).
 */
export const RUN_CREDENTIAL_FILES_DIRECTORY = "${OPENGENI_RUN_CREDENTIAL_FILES}";

/** Materialize one complete immutable generation, then atomically flip current. */
export async function materializeRunCredentials(
  session: RunCredentialCommandSession,
  material: NormalizedRunCredentialMaterial,
  options: MaterializeRunCredentialsOptions,
): Promise<void> {
  await withSandboxOperationPurpose("run_credentials", () =>
    materializeRunCredentialsUnscoped(session, material, options, false),
  );
}

const SUPERSEDED_MARKER = "__OPENGENI_RUN_CREDENTIAL_SUPERSEDED__";

/**
 * After its turn, an attempt keeps serving renewable files (`live/files`) to
 * the session's background commands that are still running. Only renewable
 * files are kept: the material is narrowed with
 * {@link renewableRunCredentialMaterial}. The generation is written only while
 * `live` still names one of this attempt's generations, checked under the
 * pointer lock, so a successor attempt's generation always wins
 * (`superseded`). `current` is never written and is removed when it names this
 * attempt, so new commands never start with these credentials. Every other
 * generation of this attempt is pruned; {@link clearRunCredentialsForAttempt}
 * withdraws the rest.
 */
export async function materializeBackgroundRunCredentials(
  session: RunCredentialCommandSession,
  material: NormalizedRunCredentialMaterial,
  options: Pick<
    MaterializeRunCredentialsOptions,
    | "sessionId"
    | "attemptId"
    | "executionGeneration"
    | "commandRunner"
    | "boxDeadlineSeconds"
    | "keepLiveDirectories"
    | "keepLiveMinRemainingSeconds"
    | "onKept"
  >,
): Promise<"written" | "superseded"> {
  return await withSandboxOperationPurpose("run_credentials", () =>
    materializeRunCredentialsUnscoped(session, material, options, true),
  );
}

/**
 * The part of a generation that background commands can keep using after
 * their turn: renewable files (read through `live/files`) and the file
 * variables naming them. Environment values are captured when a process
 * starts, so they are left out. Null when nothing renewable remains.
 */
export function renewableRunCredentialMaterial(
  material: NormalizedRunCredentialMaterial | null,
): NormalizedRunCredentialMaterial | null {
  const files = material?.files.filter((file) => file.renewable === true) ?? [];
  if (!material || files.length === 0) return null;
  const paths = new Set(files.map((file) => file.path));
  return {
    environment: {},
    files,
    fileEnvironment: Object.fromEntries(
      Object.entries(material.fileEnvironment).filter(([, path]) => paths.has(path)),
    ),
    expiresAt: material.expiresAt,
    authNeeded: [],
  };
}

async function materializeRunCredentialsUnscoped(
  session: RunCredentialCommandSession,
  material: NormalizedRunCredentialMaterial,
  options: MaterializeRunCredentialsOptions,
  background: true,
): Promise<"written" | "superseded">;
async function materializeRunCredentialsUnscoped(
  session: RunCredentialCommandSession,
  material: NormalizedRunCredentialMaterial,
  options: MaterializeRunCredentialsOptions,
  background: false,
): Promise<void>;
async function materializeRunCredentialsUnscoped(
  session: RunCredentialCommandSession,
  material: NormalizedRunCredentialMaterial,
  options: MaterializeRunCredentialsOptions,
  background: boolean,
): Promise<"written" | "superseded" | void> {
  const root = runCredentialRoot(options.sessionId);
  const attemptId = assertPathIdentity(options.attemptId, "attemptId");
  if (!Number.isSafeInteger(options.executionGeneration) || options.executionGeneration < 0) {
    throw new RunCredentialValidationError("executionGeneration must be a non-negative integer");
  }
  const nonce = crypto.randomUUID();
  const prefix = `${attemptId}-${options.executionGeneration}-`;
  const versionName = `${attemptId}-${options.executionGeneration}-${nonce}`;
  const stage = `${root}/versions/.stage-${versionName}`;
  const version = `${root}/versions/${versionName}`;
  // Renewable files go through `live`, which always names the active
  // generation, so a long-running process keeps reading renewed tokens after
  // the generation it started with is pruned. Other files stay pinned to the
  // generation whose environment names them.
  const liveFiles = `${root}/live/files`;
  const renewable = new Set(
    material.files.filter((file) => file.renewable === true).map((file) => file.path),
  );
  for (const file of material.files) {
    const mode = file.mode ?? "0600";
    if (mode !== "0400" && mode !== "0600") {
      throw new RunCredentialValidationError(`run credential file mode is invalid: ${file.path}`);
    }
  }
  const steps: string[] = [
    [
      "umask 077",
      `mkdir -p -- ${RUN_CREDENTIALS_DIRECTORY}`,
      `if ${RUN_CREDENTIALS_DIRECTORY_IS_TRUSTED}; then :; else echo "${RUN_CREDENTIALS_DIRECTORY_REFUSAL}" >&2; exit 77; fi`,
      `mkdir -p -- ${shellQuote(`${root}/versions`)}`,
      `chmod -- 0700 ${shellQuote(root)} ${shellQuote(`${root}/versions`)}`,
      `rm -rf -- ${shellQuote(stage)}`,
      `mkdir -p -- ${shellQuote(`${stage}/files`)}`,
    ].join("\n"),
  ];

  const environmentLines = [
    ...Object.entries(material.environment).map(
      ([name, value]) => `export ${name}=${shellQuote(value)}`,
    ),
    ...Object.entries(material.fileEnvironment).map(
      ([name, path]) =>
        `export ${name}=${shellQuote(`${renewable.has(path) ? liveFiles : `${version}/files`}/${path}`)}`,
    ),
  ];
  // An Azure federated token file signs the Azure CLI in by itself: the
  // runtime's own `az` goes first on PATH (see azure-cli-sign-in.ts).
  const azureCliSignIn = Object.prototype.hasOwnProperty.call(
    material.fileEnvironment,
    AZURE_CLI_FEDERATED_TOKEN_VARIABLE,
  );
  // A GCP identity puts the runtime's `gcloud` there too, which installs the
  // CLI on first use when the box has none (see google-cloud-cli.ts).
  const googleCloudCli = Object.prototype.hasOwnProperty.call(
    material.fileEnvironment,
    GOOGLE_CLOUD_CLI_CREDENTIAL_VARIABLE,
  );
  const wrappers = [
    ...(azureCliSignIn ? [{ tool: "az", content: () => azureCliSignInWrapper(root) }] : []),
    ...(googleCloudCli ? [{ tool: "gcloud", content: googleCloudCliWrapper }] : []),
  ];
  const commandDirectory = runCredentialCommandDirectory(root);
  const homeCommandDirectory = runCredentialHomeCommandDirectory(options.sessionId);
  if (
    azureCliSignIn &&
    !Object.prototype.hasOwnProperty.call(material.environment, "AZURE_CONFIG_DIR") &&
    !Object.prototype.hasOwnProperty.call(material.fileEnvironment, "AZURE_CONFIG_DIR")
  ) {
    environmentLines.push(`export AZURE_CONFIG_DIR=${shellQuote(azureCliConfigDirectory(root))}`);
  }
  if (wrappers.length > 0) {
    // The wrappers sit in whichever of the two directories the box can
    // execute from (see below).
    const inCommandDirectory = wrappers
      .map(({ tool }) => `[ -f ${shellQuote(`${commandDirectory}/${tool}`)} ]`)
      .join(" || ");
    environmentLines.push(
      `if ${inCommandDirectory}; then _opengeni_az_bin=${shellQuote(commandDirectory)}; else _opengeni_az_bin=${homeCommandDirectory}; fi`,
      'case ":$PATH:" in *":$_opengeni_az_bin:"*) ;; *) PATH="$_opengeni_az_bin:$PATH" ;; esac',
      "unset _opengeni_az_bin",
    );
  }
  steps.push(
    ...credentialFileWriteSteps(
      stage,
      "env",
      environmentLines.length > 0 ? `${environmentLines.join("\n")}\n` : "",
    ),
    `chmod -- 0600 ${shellQuote(`${stage}/env`)}`,
  );
  // Moves a written wrapper (`.<tool>-<nonce>` in the command directory, or
  // `source` first) to where `az` runs from: the command directory, or HOME
  // when the box mounts /tmp noexec, like the box's other CLI wrappers.
  const installCliWrapper = (tool: string, source?: string): string[] => {
    const wrapperName = `.${tool}-${nonce}`;
    return [
      ...(source
        ? [
            `mkdir -p -- ${shellQuote(commandDirectory)}`,
            `chmod -- 0700 ${shellQuote(commandDirectory)}`,
            `mv -f -- ${source} ${shellQuote(`${commandDirectory}/${wrapperName}`)}`,
          ]
        : []),
      `chmod -- 0700 ${shellQuote(`${commandDirectory}/${wrapperName}`)}`,
      `if ${shellQuote(`${commandDirectory}/${wrapperName}`)} ${AZURE_CLI_WRAPPER_PROBE} 2>/dev/null; then`,
      `  mv -f -- ${shellQuote(`${commandDirectory}/${wrapperName}`)} ${shellQuote(`${commandDirectory}/${tool}`)}`,
      `  rm -f -- ${homeCommandDirectory}/${tool}`,
      `  rmdir -- ${homeCommandDirectory} 2>/dev/null || :`,
      "else",
      `  mkdir -p -- ${homeCommandDirectory}`,
      `  chmod -- 0700 ${homeCommandDirectory}`,
      `  mv -f -- ${shellQuote(`${commandDirectory}/${wrapperName}`)} ${homeCommandDirectory}/${wrapperName}`,
      `  mv -f -- ${homeCommandDirectory}/${wrapperName} ${homeCommandDirectory}/${tool}`,
      `  rm -f -- ${shellQuote(`${commandDirectory}/${tool}`)}`,
      "fi",
    ];
  };
  // The turn installs the wrappers. A background generation keeps them, and
  // puts one back at the same path when an earlier generation without its
  // cloud removed it (a renewal that failed past its cutoff, then recovered):
  // it stages one and moves it in only once it owns `live` (see below).
  const restoreCliWrappers: string[] = [];
  for (const { tool, content } of wrappers) {
    if (!background) {
      steps.push(
        `mkdir -p -- ${shellQuote(commandDirectory)}\nchmod -- 0700 ${shellQuote(commandDirectory)}`,
        ...credentialFileWriteSteps(commandDirectory, `.${tool}-${nonce}`, content()),
        installCliWrapper(tool).join("\n"),
      );
      continue;
    }
    const stagedWrapper = `${stage}/${tool}-wrapper`;
    steps.push(...credentialFileWriteSteps(stage, `${tool}-wrapper`, content()));
    restoreCliWrappers.push(
      `if [ ! -f ${shellQuote(`${commandDirectory}/${tool}`)} ] && [ ! -f ${homeCommandDirectory}/${tool} ]; then`,
      ...installCliWrapper(tool, shellQuote(stagedWrapper)).map((line) => `  ${line}`),
      "fi",
      `rm -f -- ${shellQuote(stagedWrapper)}`,
    );
  }

  for (const file of material.files) {
    const directory = `${stage}/files`;
    steps.push(
      credentialFileCommand(directory, file.path, 'mkdir -p -- "${_opengeni_credential_path%/*}"'),
      ...credentialFileWriteSteps(
        directory,
        file.path,
        file.renewable === true
          ? file.content.replaceAll(RUN_CREDENTIAL_FILES_DIRECTORY, liveFiles)
          : file.content,
      ),
      credentialFileCommand(
        directory,
        file.path,
        `chmod -- ${shellQuote(file.mode ?? "0600")} "$_opengeni_credential_path"`,
      ),
    );
  }

  // The Azure CLI's sign-in holds the identity's tokens: it goes when the
  // credentials no longer carry that identity or replace every earlier one.
  // Kept Azure files (see keepLiveDirectories) keep the CLI's sign-in too:
  // the cleanup then runs only if none was carried over.
  const keep = keptDirectorySteps(options);
  const keepsAzure = (options.keepLiveDirectories ?? []).some(
    (directory) => directory === "azure" || directory.startsWith("azure/"),
  );
  // A wrapper goes with its cloud; the directories go once they are empty.
  const removeCliWrapper = (tool: string) =>
    `rm -f -- ${shellQuote(`${commandDirectory}/${tool}`)} ${homeCommandDirectory}/${tool}; rmdir -- ${shellQuote(commandDirectory)} ${homeCommandDirectory} 2>/dev/null || :`;
  const azureCliRemoval = `rm -rf -- ${shellQuote(azureCliConfigDirectory(root))}${azureCliSignIn ? "" : `; ${removeCliWrapper("az")}`}`;
  const cliWrapperCleanup =
    !azureCliSignIn || options.prunePreviousGenerations === true
      ? keepsAzure
        ? [
            `if [ ! -d "$_opengeni_credential_root/versions/$_opengeni_credential_version_name/files/azure" ]; then ${azureCliRemoval}; fi`,
          ]
        : [azureCliRemoval]
      : [];
  // Kept GCP files keep gcloud the same way.
  const keepsGcp = (options.keepLiveDirectories ?? []).some(
    (directory) => directory === "gcp" || directory.startsWith("gcp/"),
  );
  if (!googleCloudCli) {
    cliWrapperCleanup.push(
      keepsGcp
        ? `if [ ! -d "$_opengeni_credential_root/versions/$_opengeni_credential_version_name/files/gcp" ]; then ${removeCliWrapper("gcloud")}; fi`
        : removeCliWrapper("gcloud"),
    );
  }
  if (background) {
    steps.push(
      [
        `_opengeni_credential_root=${shellQuote(root)}`,
        `_opengeni_credential_version_name=${shellQuote(versionName)}`,
        `_opengeni_credential_prefix=${shellQuote(prefix)}`,
        ...pointerLockAcquireCommands(root),
        'live=$(readlink -- "$_opengeni_credential_root/live" 2>/dev/null || :)',
        'case "$live" in "versions/$_opengeni_credential_prefix"*) owned=1 ;; *) owned= ;; esac',
        'if [ -z "$owned" ]; then',
        // Another attempt's generation (or none) is live: it wins.
        '  rm -rf -- "$_opengeni_credential_root/versions/.stage-$_opengeni_credential_version_name"',
        `  printf '\n%s\n' ${SUPERSEDED_MARKER}`,
        "else",
        // Carried over from the generation `live` names, which is this attempt's.
        ...keep.map((line) => `  ${line}`),
        ...restoreCliWrappers.map((line) => `  ${line}`),
        '  mv -- "$_opengeni_credential_root/versions/.stage-$_opengeni_credential_version_name" "$_opengeni_credential_root/versions/$_opengeni_credential_version_name"',
        '  rm -f -- "$_opengeni_credential_root/.live-next"',
        '  ln -s -- "versions/$_opengeni_credential_version_name" "$_opengeni_credential_root/.live-next"',
        '  mv -fT -- "$_opengeni_credential_root/.live-next" "$_opengeni_credential_root/live" 2>/dev/null || { rm -f -- "$_opengeni_credential_root/live"; mv -f -- "$_opengeni_credential_root/.live-next" "$_opengeni_credential_root/live"; }',
        '  current=$(cat -- "$_opengeni_credential_root/current" 2>/dev/null || :)',
        '  case "$current" in "$_opengeni_credential_prefix"*) rm -f -- "$_opengeni_credential_root/current" ;; esac',
        '  for candidate in "$_opengeni_credential_root/versions/$_opengeni_credential_prefix"* "$_opengeni_credential_root/versions/.stage-$_opengeni_credential_prefix"*; do',
        '    [ -e "$candidate" ] || continue',
        '    [ "${candidate##*/}" = "$_opengeni_credential_version_name" ] || rm -rf -- "$candidate"',
        "  done",
        ...cliWrapperCleanup.map((line) => `  ${line}`),
        "fi",
        ...pointerLockReleaseCommands(),
      ].join("\n"),
    );
    const output = await runCredentialSteps(
      session,
      steps,
      options.commandRunner,
      options.boxDeadlineSeconds,
    );
    if (output.includes(SUPERSEDED_MARKER)) return "superseded";
    reportKept(options, output);
    return "written";
  }
  steps.push(
    [
      // Bind validated identifiers once rather than repeatedly expanding long
      // paths through cancellation and SDK run-as shell quoting.
      `_opengeni_credential_root=${shellQuote(root)}`,
      `_opengeni_credential_version_name=${shellQuote(versionName)}`,
      `_opengeni_credential_prefix=${shellQuote(prefix)}`,
      ...pointerLockAcquireCommands(root),
      'previous=$(cat -- "$_opengeni_credential_root/current" 2>/dev/null || :)',
      // Carried over from the generation `live` names (an earlier attempt's,
      // for its background commands, when this one could not renew it).
      ...keep,
      'mv -- "$_opengeni_credential_root/versions/.stage-$_opengeni_credential_version_name" "$_opengeni_credential_root/versions/$_opengeni_credential_version_name"',
      // Switch `live` atomically where mv supports -T; otherwise replace it.
      'rm -f -- "$_opengeni_credential_root/.live-next"',
      'ln -s -- "versions/$_opengeni_credential_version_name" "$_opengeni_credential_root/.live-next"',
      'mv -fT -- "$_opengeni_credential_root/.live-next" "$_opengeni_credential_root/live" 2>/dev/null || { rm -f -- "$_opengeni_credential_root/live"; mv -f -- "$_opengeni_credential_root/.live-next" "$_opengeni_credential_root/live"; }',
      'printf \'%s\\n\' "$_opengeni_credential_version_name" > "$_opengeni_credential_root/.next"',
      'mv -f -- "$_opengeni_credential_root/.next" "$_opengeni_credential_root/current"',
      ...(options.prunePreviousGenerations
        ? [
            'find "$_opengeni_credential_root/versions" -mindepth 1 -maxdepth 1 ! -name "$_opengeni_credential_version_name" -exec rm -rf -- {} +',
          ]
        : options.pruneOtherAttempts
          ? [
              'find "$_opengeni_credential_root/versions" -mindepth 1 -maxdepth 1 ! -name "${_opengeni_credential_prefix}*" -exec rm -rf -- {} +',
            ]
          : options.pruneSupersededGenerations
            ? [
                'for candidate in "$_opengeni_credential_root/versions/$_opengeni_credential_prefix"*; do',
                `  [ -e "$candidate" ] || continue`,
                `  name=\${candidate##*/}`,
                '  [ "$name" = "$_opengeni_credential_version_name" ] || [ "$name" = "$previous" ] || rm -rf -- "$candidate"',
                "done",
              ]
            : []),
      ...cliWrapperCleanup,
      ...pointerLockReleaseCommands(),
    ].join("\n"),
  );
  reportKept(
    options,
    await runCredentialSteps(session, steps, options.commandRunner, options.boxDeadlineSeconds),
  );
}

const NONE_REMAIN_MARKER = "__OPENGENI_RUN_CREDENTIALS_NONE_REMAIN__";

/**
 * Give this user back the folders a clear must open. A command could have
 * taken its own access away, which would hide the files from the check and
 * make every later removal fail. Another user's folder stays as it is.
 */
function reopenCredentialFolders(root: string): string[] {
  return [
    `if [ -O ${RUN_CREDENTIALS_DIRECTORY} ] && [ ! -x ${RUN_CREDENTIALS_DIRECTORY} ]; then chmod u+rwx ${RUN_CREDENTIALS_DIRECTORY}; fi`,
    `if [ -d ${shellQuote(root)} ]; then find ${shellQuote(root)} -type d ! -perm -700 -exec chmod u+rwx {} \\; 2>/dev/null || :; fi`,
  ];
}

/**
 * Whether any attempt's credential files, or an Azure CLI sign-in made with
 * them, are in this session's folder. Read-only and without the pointer lock.
 * A folder that can't be opened or listed counts as holding some, and so does
 * any answer that doesn't say none remain. The CLI wrappers and pointers hold no
 * credential and don't count. Runs on an image without `bash`.
 */
export async function runCredentialFilesRemain(
  session: RunCredentialCommandSession,
  sessionId: string,
  commandRunner?: RunCredentialCommandRunner,
): Promise<boolean> {
  const root = runCredentialRoot(sessionId);
  const folder = shellQuote(root);
  const versions = shellQuote(`${root}/versions`);
  const output = await withSandboxOperationPurpose("run_credentials", () =>
    runCredentialCommand(
      session,
      [
        "remain=",
        // A parent that belongs to another user never held files of ours.
        `if [ -O ${RUN_CREDENTIALS_DIRECTORY} ] && [ ! -x ${RUN_CREDENTIALS_DIRECTORY} ]; then remain=1; fi`,
        `if [ -d ${folder} ] && [ ! -x ${folder} ]; then remain=1; fi`,
        `if [ -d ${versions} ]; then`,
        `  entries=$(ls -A -- ${versions} 2>/dev/null) || remain=1`,
        '  [ -z "$entries" ] || remain=1',
        "fi",
        `[ ! -e ${shellQuote(azureCliConfigDirectory(root))} ] || remain=1`,
        `[ -n "$remain" ] || printf '\\n%s\\n' ${NONE_REMAIN_MARKER}`,
      ].join("\n"),
      commandRunner,
      undefined,
      true,
    ),
  );
  return !output.split(/\r?\n/u).includes(NONE_REMAIN_MARKER);
}

export async function clearRunCredentials(
  session: RunCredentialCommandSession,
  sessionId: string,
  commandRunner?: RunCredentialCommandRunner,
): Promise<void> {
  const root = runCredentialRoot(sessionId);
  await runCredentialCommand(
    session,
    [
      ...reopenCredentialFolders(root),
      `if [ -d ${shellQuote(root)} ]; then`,
      ...pointerLockAcquireCommands(root).map((line) => `  ${line}`),
      `  rm -f -- ${shellQuote(`${root}/current`)} ${shellQuote(`${root}/.next`)} ${shellQuote(`${root}/live`)} ${shellQuote(`${root}/.live-next`)}`,
      `  rm -rf -- ${shellQuote(`${root}/versions`)} ${shellQuote(runCredentialCommandDirectory(root))} ${shellQuote(azureCliConfigDirectory(root))} ${runCredentialHomeCommandDirectory(sessionId)}`,
      ...pointerLockReleaseCommands().map((line) => `  ${line}`),
      "fi",
    ].join("\n"),
    commandRunner,
  );
}

/**
 * Like {@link clearRunCredentials}, but for a session whose background command
 * still runs: keeps only what a normal turn end hands over to such a command,
 * which is the Azure and GCP sign-in files with an expiry in the generation
 * `live` names, and the Azure CLI sign-in. Environment values, all other files
 * and every other attempt's generations go, and so does `current`. The kept
 * attempt's staged generations are reduced the same way, not removed: its
 * background renewal stages without the lock and must not publish a partly
 * deleted copy. With no such file in `live`, everything goes.
 */
export async function clearRunCredentialsExceptLive(
  session: RunCredentialCommandSession,
  sessionId: string,
  commandRunner?: RunCredentialCommandRunner,
): Promise<void> {
  const root = runCredentialRoot(sessionId);
  await runCredentialCommand(
    session,
    [
      ...reopenCredentialFolders(root),
      `if [ -d ${shellQuote(root)} ]; then`,
      `  root=${shellQuote(root)}`,
      `  expiry_file=${RUN_CREDENTIAL_EXPIRY_FILE}`,
      ...pointerLockAcquireCommands(root).map((line) => `  ${line}`),
      '  live=$(readlink -- "$root/live" 2>/dev/null || :)',
      "  live=${live#versions/}",
      // `<attempt>-<generation>-<nonce>`, where the nonce is a UUID.
      '  prefix="${live%-????????-????-????-????-????????????}-"',
      '  case "$live" in ""|*[!A-Za-z0-9_-]*) live= ;; esac',
      "  signin=",
      '  for expiry in "$root/versions/$live/files/azure/"*"/$expiry_file" "$root/versions/$live/files/gcp/"*"/$expiry_file"; do',
      '    [ ! -f "$expiry" ] || signin=1',
      "  done",
      '  if [ -n "$live" ] && [ "$prefix" != "$live-" ] && [ -n "$signin" ]; then',
      '    rm -f -- "$root/current" "$root/.next"',
      '    find "$root/versions" -mindepth 1 -maxdepth 1 ! -name "$live" ! -name ".stage-$prefix*" -exec rm -rf -- {} +',
      '    for version in "$root/versions/$live" "$root/versions/.stage-$prefix"*; do',
      '      [ -d "$version" ] || continue',
      '      rm -f -- "$version/env"',
      '      [ -d "$version/files" ] || continue',
      '      find "$version/files" -mindepth 1 -maxdepth 1 ! -name azure ! -name gcp -exec rm -rf -- {} +',
      "    done",
      // A staged sign-in may not have its expiry file yet.
      '    for signin in "$root/versions/$live/files/azure/"* "$root/versions/$live/files/gcp/"*; do',
      '      [ -f "$signin/$expiry_file" ] || rm -rf -- "$signin"',
      "    done",
      "  else",
      '    rm -f -- "$root/current" "$root/.next" "$root/live" "$root/.live-next"',
      `    rm -rf -- "$root/versions" ${shellQuote(runCredentialCommandDirectory(root))} ${shellQuote(azureCliConfigDirectory(root))} ${runCredentialHomeCommandDirectory(sessionId)}`,
      "  fi",
      ...pointerLockReleaseCommands().map((line) => `  ${line}`),
      "fi",
    ].join("\n"),
    commandRunner,
  );
}

/**
 * Remove only generations owned by one attempt. A successor may already have
 * atomically activated its own pointer after queue admission; this cleanup must
 * never clear or overwrite that newer generation.
 */
export async function clearRunCredentialsForAttempt(
  session: RunCredentialCommandSession,
  options: Pick<
    MaterializeRunCredentialsOptions,
    "sessionId" | "attemptId" | "executionGeneration" | "boxDeadlineSeconds"
  >,
  commandRunner?: RunCredentialCommandRunner,
): Promise<void> {
  const root = runCredentialRoot(options.sessionId);
  const attemptId = assertPathIdentity(options.attemptId, "attemptId");
  if (!Number.isSafeInteger(options.executionGeneration) || options.executionGeneration < 0) {
    throw new RunCredentialValidationError("executionGeneration must be a non-negative integer");
  }
  const prefix = `${attemptId}-${options.executionGeneration}-`;
  await runCredentialCommand(
    session,
    [
      `if [ -d ${shellQuote(root)} ]; then`,
      ...pointerLockAcquireCommands(root).map((line) => `  ${line}`),
      `  if [ -r ${shellQuote(`${root}/current`)} ]; then`,
      `    current=$(cat -- ${shellQuote(`${root}/current`)} 2>/dev/null || :)`,
      // The Azure CLI sign-in made with this attempt's token goes with it.
      `    case "$current" in ${shellQuote(prefix)}*) rm -f -- ${shellQuote(`${root}/current`)}; rm -rf -- ${shellQuote(azureCliConfigDirectory(root))} ;; esac`,
      "  fi",
      `  live=$(readlink -- ${shellQuote(`${root}/live`)} 2>/dev/null || :)`,
      // A background generation (see materializeBackgroundRunCredentials) is
      // named only by `live`; its Azure CLI sign-in goes with it too.
      `  case "$live" in ${shellQuote(`versions/${prefix}`)}*) rm -f -- ${shellQuote(`${root}/live`)}; rm -rf -- ${shellQuote(azureCliConfigDirectory(root))} ;; esac`,
      `  if [ -d ${shellQuote(`${root}/versions`)} ]; then`,
      `    find ${shellQuote(`${root}/versions`)} -mindepth 1 -maxdepth 1 -name ${shellQuote(`${prefix}*`)} -exec rm -rf -- {} +`,
      `    find ${shellQuote(`${root}/versions`)} -mindepth 1 -maxdepth 1 -name ${shellQuote(`.stage-${prefix}*`)} -exec rm -rf -- {} +`,
      "  fi",
      ...pointerLockReleaseCommands().map((line) => `  ${line}`),
      "fi",
    ].join("\n"),
    commandRunner,
    options.boxDeadlineSeconds,
  );
}

/** Prefix one sandbox command so every new process observes the active generation. */
export function withRunCredentialEnvironment(cmd: string, sessionId: string): string {
  const root = runCredentialRoot(sessionId);
  const pointerFile = runCredentialPointerFile(sessionId);
  return [
    `if [ -r ${shellQuote(pointerFile)} ] && { ${RUN_CREDENTIALS_DIRECTORY_IS_TRUSTED}; }; then`,
    `  _opengeni_credential_version=$(cat -- ${shellQuote(pointerFile)} 2>/dev/null || :)`,
    '  case "$_opengeni_credential_version" in',
    "    ''|*[!A-Za-z0-9_-]*) ;;",
    "    *)",
    `      _opengeni_credential_env=${shellQuote(`${root}/versions`)}/"$_opengeni_credential_version/env"`,
    '      if [ -r "$_opengeni_credential_env" ]; then',
    "        set -a",
    '        . "$_opengeni_credential_env"',
    "        set +a",
    "      fi",
    "      unset _opengeni_credential_env",
    "      ;;",
    "  esac",
    "  unset _opengeni_credential_version",
    "fi",
    cmd,
  ].join("\n");
}

/**
 * Preserve the provider session identity/capabilities while decorating only
 * command creation. Trailing invocation options stay unchanged; non-command
 * methods stay bound to the original instance.
 */
export function withRunCredentialsSession<T extends object>(session: T, sessionId: string): T {
  return new Proxy(session, {
    get(target, property, receiver) {
      if (property === "exec" || property === "execCommand") {
        const command = Reflect.get(target, property, target) as
          | ((args: ExecCommandArgs, ...callArgs: unknown[]) => Promise<unknown>)
          | undefined;
        if (!command) return undefined;
        return async (args: ExecCommandArgs, ...callArgs: unknown[]) => {
          const cmd = withRunCredentialEnvironment(args.cmd, sessionId);
          // A credential profile bound to exactly this command follows it.
          return await runWithSecretCarryForRewrittenCommand(args.cmd, cmd, () =>
            command.call(target, { ...args, cmd }, ...callArgs),
          );
        };
      }
      const value = Reflect.get(target, property, receiver) as unknown;
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

/** Decorate every client-created/resumed session after the host seeds it. */
export function withRunCredentialsClient(
  client: SandboxClient,
  sessionId: string,
  onSessionReady?: RunCredentialSessionReady,
): SandboxClient {
  const decorated = new WeakMap<object, SandboxSessionLike>();
  const wrap = async <T extends SandboxSessionLike>(session: T): Promise<T> => {
    const existing = decorated.get(session);
    if (existing) return existing as T;
    await onSessionReady?.(session);
    const wrapped = withRunCredentialsSession(session, sessionId);
    decorated.set(session, wrapped);
    return wrapped;
  };
  return {
    backendId: client.backendId,
    ...(client.supportsDefaultOptions !== undefined
      ? { supportsDefaultOptions: client.supportsDefaultOptions }
      : {}),
    ...(client.create
      ? {
          create: async (...args: any[]) => await wrap(await (client.create as any)(...args)),
        }
      : {}),
    ...(client.resume
      ? {
          resume: async (...args: any[]) => await wrap(await (client.resume as any)(...args)),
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
