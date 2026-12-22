import {
  boundedStdinReadLimitSeconds,
  boundedStdinReadToFile,
  stdinStagingDirectory,
} from "../../bounded-stdin-read";
import type { ChannelASession } from "../../channel-a/types";
import { parseExecResponseBanner } from "../../exec-banner";
import {
  shareNativeSynchronousCollection,
  withNativeSynchronousCommandCollection,
} from "../../native-synchronous-collection";
import { withoutProviderCommandHandle } from "../../provider-command-session";
import {
  executeSynchronousCommand,
  observeSynchronousCommand,
  synchronousCommandPage,
} from "../../synchronous-command";
import { RoutingUnsupportedError } from "./errors";
import { providerSessionIdFromResult } from "./retained-process-records";
import type { RoutableBackendSession } from "./types";

export function shellSingleQuote(value: string): string {
  return `'${value.replaceAll("'", `'"'"'`)}'`;
}

export function placementPrivatePath(value: unknown): string {
  if (
    typeof value !== "string" ||
    value.length < "/tmp/opengeni-private/x".length ||
    value.length > 4_096 ||
    !value.startsWith("/tmp/opengeni-private/") ||
    /[\u0000-\u001f\u007f]/u.test(value) ||
    value.split("/").some((segment) => segment === "." || segment === "..")
  ) {
    throw new TypeError("placement-private path is invalid");
  }
  return value;
}

export function placementPrivateWrite(value: unknown): {
  path: string;
  content: string | Uint8Array;
  createParents: boolean;
  runAs?: string;
} {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new TypeError("placement-private write is invalid");
  }
  const input = value as {
    path?: unknown;
    content?: unknown;
    createParents?: unknown;
    runAs?: unknown;
  };
  const content = input.content;
  if (
    (typeof content !== "string" && !(content instanceof Uint8Array)) ||
    (typeof content === "string" ? Buffer.byteLength(content) : content.byteLength) > 128 * 1_024
  ) {
    throw new TypeError("placement-private content is invalid");
  }
  if (input.createParents !== undefined && typeof input.createParents !== "boolean") {
    throw new TypeError("placement-private createParents is invalid");
  }
  if (
    input.runAs !== undefined &&
    (typeof input.runAs !== "string" || input.runAs.length < 1 || input.runAs.length > 256)
  ) {
    throw new TypeError("placement-private runAs is invalid");
  }
  return {
    path: placementPrivatePath(input.path),
    content,
    createParents: input.createParents ?? false,
    ...(typeof input.runAs === "string" ? { runAs: input.runAs } : {}),
  };
}

/** Preserve private staging on the already resolved provider. Calling the
 * routing proxy here would re-resolve between staging, import and cleanup. */
export function withPlacementPrivateControl(
  session: RoutableBackendSession,
  backendKind: string,
): ChannelASession {
  const view = new Proxy(session, {
    get(target, property) {
      if (property === "writePlacementPrivate") {
        return async (args: unknown) =>
          await withoutProviderCommandHandle(() =>
            writePlacementPrivateOnBackend(target, placementPrivateWrite(args), backendKind),
          );
      }
      if (property === "deletePlacementPrivate") {
        return async (path: string, runAs?: string) =>
          await withoutProviderCommandHandle(() =>
            deletePlacementPrivateOnBackend(target, placementPrivatePath(path), runAs, backendKind),
          );
      }
      const value: unknown = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  }) as ChannelASession;
  return shareNativeSynchronousCollection(view, session);
}

export async function writePlacementPrivateOnBackend(
  session: RoutableBackendSession,
  input: ReturnType<typeof placementPrivateWrite>,
  backendKind: string,
): Promise<unknown> {
  if (session.writePlacementPrivate) return await session.writePlacementPrivate(input);
  if (session.writeFile) return await session.writeFile(input);
  return await streamPlacementPrivateFile(session, input, backendKind);
}

/**
 * Write one secret file (0600 under a 0700 directory). Uses the backend's
 * private-file write, else streams the bytes over stdin; never argv, command
 * text, or the workspace `writeFile` path (which providers may record).
 */
export async function writeSecretFileOnBackend(
  session: RoutableBackendSession,
  file: { path: string; content: Uint8Array },
  backendKind: string,
): Promise<void> {
  const input = { path: file.path, content: file.content, createParents: true };
  if (session.writePlacementPrivate) {
    await session.writePlacementPrivate(input);
    return;
  }
  if (session.execCommand && session.writeStdin) {
    await streamSecretFile(session, file);
    return;
  }
  throw new RoutingUnsupportedError("writeSecretFile", backendKind);
}

function execExitCode(raw: unknown): { exitCode: number | null; sessionId: number | null } {
  if (typeof raw === "string") {
    const banner = parseExecResponseBanner(raw);
    return banner.kind === "exited"
      ? { exitCode: banner.exitCode, sessionId: null }
      : banner.kind === "running"
        ? { exitCode: null, sessionId: banner.sessionId }
        : { exitCode: null, sessionId: null };
  }
  const result = (raw ?? {}) as { exitCode?: unknown; sessionId?: unknown };
  return {
    exitCode: typeof result.exitCode === "number" ? result.exitCode : null,
    sessionId: typeof result.sessionId === "number" ? result.sessionId : null,
  };
}

/**
 * Stream one private file over a pipe: a bounded read takes exactly the base64
 * payload from stdin, which is decoded into a 0600 temp file and renamed into
 * place. Success is the authenticated exit status alone, so this works on
 * providers that cannot prove complete output collection (local, docker).
 * The bytes never appear in argv or command text. If the payload never fully
 * arrives (a failed or stopped `writeStdin`), the read ends at its limit and
 * the command fails instead of waiting on stdin until the box stops.
 */
async function streamSecretFile(
  session: RoutableBackendSession,
  file: { path: string; content: Uint8Array },
): Promise<void> {
  const payload = Buffer.from(file.content).toString("base64");
  const parent = file.path.slice(0, file.path.lastIndexOf("/")) || "/";
  const temporary = `${file.path}.partial-${crypto.randomUUID()}`;
  // A fresh directory per transfer: staging never writes into or removes
  // anything it did not create.
  const staging = stdinStagingDirectory(file.path);
  const read = boundedStdinReadToFile({
    directory: staging,
    length: payload.length,
    readLimitSeconds: boundedStdinReadLimitSeconds({
      callerWaitMs: SECRET_FILE_STDIN_WRITES * 1_000,
      length: payload.length,
    }),
    failureExitCode: 73,
  });
  const command = [
    "umask 077",
    `mkdir -p -- ${shellSingleQuote(parent)} || exit 70`,
    `chmod 0700 -- ${shellSingleQuote(parent)} || exit 70`,
    "if printf '' | base64 -d >/dev/null 2>&1; then decode_flag=-d",
    "elif printf '' | base64 -D >/dev/null 2>&1; then decode_flag=-D",
    "else exit 69; fi",
    read.script,
    `base64 "$decode_flag" < ${shellSingleQuote(read.file)} > ${shellSingleQuote(temporary)} || { rm -f -- ${shellSingleQuote(temporary)}; rm -rf -- ${shellSingleQuote(staging)}; exit 71; }`,
    `rm -rf -- ${shellSingleQuote(staging)}`,
    `chmod 0600 -- ${shellSingleQuote(temporary)} && mv -f -- ${shellSingleQuote(temporary)} ${shellSingleQuote(file.path)} || { rm -f -- ${shellSingleQuote(temporary)}; exit 72; }`,
  ].join("\n");
  const started = execExitCode(
    await session.execCommand!({
      cmd: command,
      tty: false,
      login: false,
      yieldTimeMs: payload.length === 0 ? 10_000 : 250,
      maxOutputTokens: 200,
    }),
  );
  let status = started.exitCode;
  if (status === null && started.sessionId !== null) {
    let chars = payload;
    for (let attempt = 0; attempt < SECRET_FILE_STDIN_WRITES && status === null; attempt += 1) {
      const step = execExitCode(
        await session.writeStdin!({
          sessionId: started.sessionId,
          chars,
          yieldTimeMs: 1_000,
          maxOutputTokens: 200,
        }),
      );
      chars = "";
      status = step.exitCode;
      if (status === null && step.sessionId === null) break;
    }
  }
  if (status !== 0) throw new Error(`secret file transfer failed (exit ${status ?? "unknown"})`);
}

/** Stdin writes (each yielding up to one second) a secret-file transfer makes
 * before it gives up waiting for the decoder's exit. */
const SECRET_FILE_STDIN_WRITES = 120;

export async function deletePlacementPrivateOnBackend(
  session: RoutableBackendSession,
  privatePath: string,
  runAs: string | undefined,
  backendKind: string,
): Promise<void> {
  if (session.deletePlacementPrivate) {
    await session.deletePlacementPrivate(privatePath, runAs);
    return;
  }
  const args = {
    cmd: `rm -f ${shellSingleQuote(privatePath)}`,
    ...(runAs ? { runAs } : {}),
  };
  if (session.exec || session.execCommand) {
    const result = await executeSynchronousCommand(session as ChannelASession, args);
    if (result.exitCode !== 0) throw new Error("placement-private cleanup failed");
    return;
  }
  throw new RoutingUnsupportedError("deletePlacementPrivate", backendKind);
}

/** How long the placement-private transfer's payload write may wait for the
 * decoder; its bounded stdin read allows this plus a margin. */
const PLACEMENT_PRIVATE_STDIN_WAIT_MS = 30_000;

async function streamPlacementPrivateFile(
  session: RoutableBackendSession,
  input: ReturnType<typeof placementPrivateWrite>,
  backendKind: string,
): Promise<void> {
  if ((!session.exec && !session.execCommand) || !session.writeStdin) {
    throw new RoutingUnsupportedError("writePlacementPrivate", backendKind);
  }
  const bytes = typeof input.content === "string" ? Buffer.from(input.content) : input.content;
  const parent = input.path.slice(0, input.path.lastIndexOf("/")) || "/";
  const marker = "__OPENGENI_PLACEMENT_PRIVATE_WRITE_OK__";
  const prelude = [
    "umask 077",
    ...(input.createParents ? [`install -d -m 0700 -- ${shellSingleQuote(parent)}`] : []),
  ];
  if (bytes.byteLength === 0) {
    const result = await executeSynchronousCommand(session as ChannelASession, {
      cmd: [
        ...prelude,
        `: > ${shellSingleQuote(input.path)}`,
        `chmod 0600 -- ${shellSingleQuote(input.path)}`,
        `printf %s ${shellSingleQuote(marker)}`,
      ].join("; "),
      ...(input.runAs ? { runAs: input.runAs } : {}),
      yieldTimeMs: 30_000,
      maxOutputTokens: 1_000,
    });
    if (result.exitCode !== 0 || !result.stdout.includes(marker)) {
      throw new Error("placement-private empty-file transfer failed");
    }
    return;
  }

  const payload = Buffer.from(bytes).toString("base64");
  // A fresh directory per transfer: staging never writes into or removes
  // anything it did not create (for example a neighbouring `<path>.b64`).
  const staging = stdinStagingDirectory(input.path);
  const read = boundedStdinReadToFile({
    directory: staging,
    length: payload.length,
    readLimitSeconds: boundedStdinReadLimitSeconds({
      callerWaitMs: PLACEMENT_PRIVATE_STDIN_WAIT_MS,
      length: payload.length,
    }),
  });
  const command = [
    ...prelude,
    "if base64 --help 2>&1 | grep -q -- '--decode'; then decode_flag=--decode",
    "elif printf '' | base64 -d >/dev/null 2>&1; then decode_flag=-d",
    "elif printf '' | base64 -D >/dev/null 2>&1; then decode_flag=-D",
    "else exit 69; fi",
    // Bounded: a payload that never fully arrives (a failed or stopped
    // writeStdin) ends the command at the limit instead of leaving it
    // waiting on stdin until the box stops.
    read.script,
    `base64 "$decode_flag" < ${shellSingleQuote(read.file)} > ${shellSingleQuote(input.path)}`,
    `rm -rf -- ${shellSingleQuote(staging)}`,
    `chmod 0600 -- ${shellSingleQuote(input.path)}`,
    `printf %s ${shellSingleQuote(marker)}`,
  ].join("; ");
  // The transfer is one synchronous command whose completion is proved from
  // its separate output streams. Like executeSynchronousCommand, it must opt
  // into the provider's native collection before its one Start; otherwise a
  // provider whose receipts are presentation banners (Modal's SDK) can never
  // prove the exit, and every staging write reports an unknown outcome.
  const settled = await withNativeSynchronousCommandCollection(
    session as ChannelASession,
    async () => {
      // Resolve the Start method inside the scope: some providers install
      // their collection adapter (which wraps it) on first use.
      const exec = session.exec?.bind(session) ?? session.execCommand!.bind(session);
      const started = await exec({
        cmd: command,
        ...(input.runAs ? { runAs: input.runAs } : {}),
        yieldTimeMs: 250,
        maxOutputTokens: 1_000,
      });
      const sessionId = providerSessionIdFromResult(started);
      if (sessionId === null) {
        throw new Error("placement-private transfer did not yield an input session");
      }
      const first = await session.writeStdin!({
        sessionId,
        chars: payload,
        yieldTimeMs: PLACEMENT_PRIVATE_STDIN_WAIT_MS,
        maxOutputTokens: 1_000,
      });
      return await observeSynchronousCommand(
        synchronousCommandPage(session as ChannelASession, first, sessionId),
        async () =>
          synchronousCommandPage(
            session as ChannelASession,
            await session.writeStdin!({
              sessionId,
              chars: "",
              yieldTimeMs: 1_000,
              maxOutputTokens: 1_000,
            }),
            sessionId,
          ),
      );
    },
  );
  if (settled.exitCode !== 0 || !settled.stdout.includes(marker)) {
    throw new Error("placement-private transfer exited unsuccessfully");
  }
}
