import { createHash } from "node:crypto";
import { posix as posixPath } from "node:path";
import type { Settings } from "@opengeni/config";

import { managedCodemodeClientEnvironment } from "./codemode-client";
import { defaultCodemodeManifestTokenFile } from "./platform-credentials";
import { runWithSecretCarryForRewrittenCommand } from "./secret-delivery";

import type {
  ExecCommandArgs,
  SandboxClient,
  SandboxSessionLike,
  SandboxSessionState,
} from "@openai/agents/sandbox";

const MAX_CODEMODE_SESSION_ID_BYTES = 512;

/**
 * Attempt files carry this prefix. The earlier release named its per-chat
 * files with the bare digest in the same directory; the expired-file sweep
 * matches only this prefix, so it never races a worker of that release
 * rewriting its own per-chat file during a rolling upgrade.
 */
export const CODEMODE_ATTEMPT_TOKEN_FILE_PREFIX = "attempt-";

/**
 * The exact turn attempt a managed box's Codemode bearer file belongs to.
 * Commands started by that attempt carry this file's path in their own
 * environment, so it is the only bearer they ever read.
 */
export type CodemodeTokenOwner = {
  sessionId: string;
  attemptId: string;
};

export class CodemodeTokenPathError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CodemodeTokenPathError";
  }
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

function assertCodemodeIdentity(value: string, label: string): string {
  if (
    typeof value !== "string" ||
    !value ||
    value.trim() !== value ||
    new TextEncoder().encode(value).byteLength > MAX_CODEMODE_SESSION_ID_BYTES ||
    value.includes("\0")
  ) {
    throw new CodemodeTokenPathError(`Codemode ${label} is invalid`);
  }
  return value;
}

function assertCodemodeFilePath(value: string, label: string): string {
  if (!value || value.includes("\0") || !posixPath.isAbsolute(value)) {
    throw new CodemodeTokenPathError(`${label} must be absolute`);
  }
  return posixPath.normalize(value);
}

export function shellCodemodePath(value: string): string {
  return shellQuote(assertCodemodeFilePath(value, "Codemode token file"));
}

/**
 * Derive one attempt's token file beside the legacy manifest pointer.
 *
 * The manifest pointer stays box-global so an already-warm shared sandbox does
 * not receive an illegal environment delta. Every Opengeni command overrides
 * that pointer with this deterministic path, and the attempt seeds and renews
 * only this file. A process the attempt started (a background poller, a
 * long-lived preview server) keeps reading this file after the attempt ends:
 * it holds that attempt's own bearer, which the API refuses as a stale caller
 * once the attempt is no longer live. A later turn in the same chat
 * writes its own file and never renews this one, so an older process never
 * reads a later attempt's bearer.
 *
 * The hash is path hygiene and avoids disclosing host/session ids in
 * filenames; filesystem paths are not an authorization boundary. The delegated
 * bearer's session and attempt claims remain the authority boundary.
 */
export function codemodeTokenFileForAttempt(
  manifestTokenFile: string,
  owner: CodemodeTokenOwner,
): string {
  const normalizedManifestFile = assertCodemodeFilePath(
    manifestTokenFile,
    "Codemode manifest token file",
  );
  const digest = createHash("sha256")
    .update("opengeni:codemode-attempt-token:v1\0")
    .update(assertCodemodeIdentity(owner.sessionId, "session id"))
    .update("\0")
    .update(assertCodemodeIdentity(owner.attemptId, "attempt id"))
    .digest("hex");
  return posixPath.join(
    posixPath.dirname(normalizedManifestFile),
    "codemode-tokens",
    `${CODEMODE_ATTEMPT_TOKEN_FILE_PREFIX}${digest}`,
  );
}

/**
 * One attempt's token file for a command environment. Where the environment
 * names no OPENGENI_CODEMODE_TOKEN_FILE, a managed `sandboxBackend` keeps the
 * bearer outside the workspace and `local`, Connected Machines or an unknown
 * backend under HOME (sandbox/platform-credentials.ts).
 */
export function codemodeTokenFileFromEnvironment(
  environment: Readonly<Record<string, string>>,
  owner: CodemodeTokenOwner,
  sandboxBackend?: Settings["sandboxBackend"],
): string {
  const manifestTokenFile =
    environment.OPENGENI_CODEMODE_TOKEN_FILE ??
    defaultCodemodeManifestTokenFile(environment, sandboxBackend);
  return codemodeTokenFileForAttempt(manifestTokenFile, owner);
}

/**
 * The token pointer for commands no agent attempt started (a person's file,
 * Git or terminal operations). They carry no agent authority, exactly like
 * the box's terminal server.
 */
export const NO_CODEMODE_TOKEN_FILE = "/dev/null";

/**
 * Another attempt's token file is removed once nothing has written it for this
 * long. A bearer lives one hour and a live attempt rewrites its file before
 * that, so an older file holds only an expired bearer. Until then it stays:
 * a process that attempt started gets the API's explicit stale-caller refusal
 * rather than a missing file.
 */
export const CODEMODE_EXPIRED_TOKEN_FILE_MINUTES = 65;

/**
 * Shell lines, run right after `$token_file` (an attempt file named by
 * codemodeTokenFileForAttempt) was written, that remove the expired files of
 * other attempts and chats in the same directory. Only regular attempt files
 * (CODEMODE_ATTEMPT_TOKEN_FILE_PREFIX) go; links are never followed. The
 * earlier release's per-chat files are left alone: a worker of that release
 * may replace one at any moment, and a sweep that selected it before the
 * replacement would otherwise unlink the fresh bearer.
 */
export function expiredCodemodeTokenFileCleanupLines(): string[] {
  const name = `${CODEMODE_ATTEMPT_TOKEN_FILE_PREFIX}${"?".repeat(64)}`;
  return [
    'token_dir="$(dirname "$token_file")"',
    'if [ "${token_dir##*/}" = codemode-tokens ] && [ -d "$token_dir" ] && [ ! -L "$token_dir" ]; then',
    `  find "$token_dir" -maxdepth 1 -type f \\( -name '${name}' -o -name '${name}.tmp.*' \\) ! -name "\${token_file##*/}" -mmin +${CODEMODE_EXPIRED_TOKEN_FILE_MINUTES} -exec rm -f -- {} + 2>/dev/null || true`,
    "fi",
  ];
}

/**
 * Prefix one sandbox command with its attempt-current Codemode routing.
 *
 * The token pointer is attempt-specific. The URL is deliberately projected on
 * every exec too: a warm managed box keeps its baked manifest environment, but
 * the externally reachable deployment/tunnel origin may change between turns.
 * Per-command export makes a resumed box use the current route without an
 * illegal live-manifest environment mutation.
 */
export function withCodemodeTokenEnvironment(
  cmd: string,
  tokenFile: string,
  codemodeUrl?: string,
  clientDirectory?: string,
): string {
  return [
    `export OPENGENI_CODEMODE_TOKEN_FILE=${shellCodemodePath(tokenFile)}`,
    ...(codemodeUrl ? [`export OPENGENI_CODEMODE_URL=${shellQuote(codemodeUrl)}`] : []),
    ...(clientDirectory ? managedCodemodeClientEnvironment(clientDirectory) : []),
    cmd,
  ].join("\n");
}

/** Decorate command creation without changing identity, capabilities or trailing options. */
export function withCodemodeTokenSession<T extends object>(
  session: T,
  tokenFile: string,
  codemodeUrl?: string,
  clientDirectory?: string,
): T {
  return new Proxy(session, {
    get(target, property, receiver) {
      if (property === "exec" || property === "execCommand") {
        const command = Reflect.get(target, property, target) as
          | ((args: ExecCommandArgs, ...callArgs: unknown[]) => Promise<unknown>)
          | undefined;
        if (!command) return undefined;
        return async (args: ExecCommandArgs, ...callArgs: unknown[]) => {
          const cmd = withCodemodeTokenEnvironment(
            args.cmd,
            tokenFile,
            codemodeUrl,
            clientDirectory,
          );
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

/** Decorate every client-created/resumed session with one session pointer. */
export function withCodemodeTokenClient(
  client: SandboxClient,
  tokenFile: string,
  codemodeUrl?: string,
  clientDirectory?: string,
): SandboxClient {
  const decorated = new WeakMap<object, SandboxSessionLike>();
  const wrap = <T extends SandboxSessionLike>(session: T): T => {
    const existing = decorated.get(session);
    if (existing) return existing as T;
    const wrapped = withCodemodeTokenSession(session, tokenFile, codemodeUrl, clientDirectory);
    decorated.set(session, wrapped);
    return wrapped;
  };
  return {
    backendId: client.backendId,
    ...(client.supportsDefaultOptions !== undefined
      ? { supportsDefaultOptions: client.supportsDefaultOptions }
      : {}),
    ...(client.create
      ? { create: async (...args: any[]) => wrap(await (client.create as any)(...args)) }
      : {}),
    ...(client.resume
      ? { resume: async (...args: any[]) => wrap(await (client.resume as any)(...args)) }
      : {}),
    ...(client.delete
      ? { delete: async (state: SandboxSessionState) => await client.delete!(state) }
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
  } as SandboxClient;
}
