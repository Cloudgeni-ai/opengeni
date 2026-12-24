import { BROWSER_CONTROL_MAX_JSON_BYTES, COMPUTER_SCREENSHOT_MAX_BYTES } from "@opengeni/contracts";
import { randomUUID } from "node:crypto";
import { posix as posixPath } from "node:path";
import { boundedStdinReadToFile, stdinStagingDirectory } from "../bounded-stdin-read";
import { parseExecResponseBanner } from "../exec-banner";
import { COMMAND_OK, PRIVATE_READ_CHUNK_BYTES, placementControllerWorkdir } from "./constants";
import { BrowserControlTransportError, BrowserControlUnsupportedError } from "./errors";
import {
  type BrowserControlPlacementSession,
  type ExecResultLike,
  checkControllerDispatch,
} from "./types";
import {
  absolutePrivatePath,
  boundedTimeout,
  parseUnsignedInteger,
  positiveSafeInteger,
} from "./value-checks";
import { shellQuote } from "@opengeni/contracts/values";

export function requirePlacementProvisioningSurface(session: BrowserControlPlacementSession): void {
  const hasPrivateWrite =
    typeof session.writePlacementPrivate === "function" ||
    typeof session.writeFile === "function" ||
    ((typeof session.exec === "function" || typeof session.execCommand === "function") &&
      typeof session.writeStdin === "function");
  if (
    (typeof session.exec !== "function" && typeof session.execCommand !== "function") ||
    !hasPrivateWrite
  ) {
    throw new BrowserControlUnsupportedError(
      "browser placement requires exec and a private file transport",
    );
  }
}

export function requirePlacementRequestSurface(session: BrowserControlPlacementSession): void {
  const hasExec = typeof session.exec === "function" || typeof session.execCommand === "function";
  const hasPrivateWrite =
    typeof session.writePlacementPrivate === "function" ||
    typeof session.writeFile === "function" ||
    (hasExec && typeof session.writeStdin === "function");
  if (
    typeof session.execWithInput !== "function" &&
    typeof session.resolveExposedPort !== "function" &&
    (!hasExec || !hasPrivateWrite)
  ) {
    throw new BrowserControlUnsupportedError(
      "browser placement requires a controller endpoint or exec and a private file transport",
    );
  }
}

function isWorkspaceConfinedWrite(error: unknown): boolean {
  return (
    error instanceof Error &&
    /must stay within|confines|workspace mount|within \/workspace|escapes? the workspace(?: root)?/iu.test(
      error.message,
    )
  );
}

export async function writePrivateFile(
  session: BrowserControlPlacementSession,
  input: {
    path: string;
    content: string | Uint8Array;
    createParents?: boolean;
  },
  timeoutMs = 60_000,
): Promise<void> {
  // Each write is a dispatch: a stopped tracked request starts no new one.
  checkControllerDispatch();
  if (session.writePlacementPrivate) {
    await session.writePlacementPrivate(input);
    return;
  }
  if (session.writeFile) {
    try {
      await session.writeFile(input);
      return;
    } catch (error) {
      if (
        !isWorkspaceConfinedWrite(error) ||
        (!session.exec && !session.execCommand) ||
        !session.writeStdin
      ) {
        throw error;
      }
    }
  }
  if ((!session.exec && !session.execCommand) || !session.writeStdin) {
    throw new BrowserControlUnsupportedError("browser placement has no private file transport");
  }
  const path = absolutePrivatePath(input.path, "browser private file path");
  const bytes = typeof input.content === "string" ? Buffer.from(input.content) : input.content;
  if (bytes.byteLength > BROWSER_CONTROL_MAX_JSON_BYTES) {
    throw new RangeError("browser private file is too large");
  }
  const parent = posixPath.dirname(path);
  if (input.createParents) {
    await runChecked(
      session,
      `umask 077; install -d -m 0700 -- ${shellQuote(parent)}; printf '%s\n' ${shellQuote(COMMAND_OK)}`,
      timeoutMs,
    );
  }
  if (bytes.byteLength === 0) {
    await runChecked(
      session,
      `umask 077; : > ${shellQuote(path)}; chmod 0600 -- ${shellQuote(path)}; printf '%s\n' ${shellQuote(COMMAND_OK)}`,
      timeoutMs,
    );
    return;
  }

  // SandboxSession deliberately has no generic writeFile capability. Stream a
  // bounded base64 payload over the provider's stdin channel into an exact-byte
  // decoder. Secret material never appears in a shell command, argv, env, URL,
  // workspace, or provider process listing.
  const payload = Buffer.from(bytes).toString("base64");
  const command = privateFileDecoderCommand({
    path,
    encodedLength: payload.length,
    readLimitSeconds:
      Math.ceil(boundedTimeout(timeoutMs) / 1_000) + PRIVATE_FILE_DECODER_READ_MARGIN_SECONDS,
  });
  checkControllerDispatch();
  const started = session.exec
    ? await session.exec({
        cmd: command,
        workdir: placementControllerWorkdir(session),
        yieldTimeMs: 250,
        maxOutputTokens: 2_000,
      })
    : await session.execCommand!({
        cmd: command,
        workdir: placementControllerWorkdir(session),
        yieldTimeMs: 250,
        maxOutputTokens: 2_000,
      });
  const startedSessionId =
    typeof started === "string"
      ? (() => {
          const banner = parseExecResponseBanner(started);
          return banner.kind === "running" ? banner.sessionId : null;
        })()
      : Number.isSafeInteger(started.sessionId) && (started.sessionId ?? -1) >= 0
        ? started.sessionId!
        : null;
  if (startedSessionId === null) {
    throw new BrowserControlTransportError(
      "browser private file transport did not yield an input session",
    );
  }
  // The decoder may start after the request stopped. Then it never gets the
  // payload: an equally long filler (base64 of zero bytes) ends its exact-byte
  // read at once, and the request still stops. If even the filler is not
  // delivered, the decoder's own read limit ends it.
  try {
    checkControllerDispatch();
  } catch (error) {
    await session
      .writeStdin({
        sessionId: startedSessionId,
        chars: "A".repeat(payload.length),
        yieldTimeMs: 1_000,
        maxOutputTokens: 200,
      })
      .catch(() => undefined);
    throw error;
  }
  const output = await session.writeStdin({
    sessionId: startedSessionId,
    chars: payload,
    yieldTimeMs: boundedTimeout(timeoutMs),
    maxOutputTokens: 2_000,
  });
  const terminal = parseExecResponseBanner(output);
  if (
    terminal.kind === "invalid" ||
    terminal.kind === "running" ||
    (terminal.kind === "exited" && terminal.exitCode !== 0) ||
    !output.includes(COMMAND_OK)
  ) {
    throw new BrowserControlTransportError("browser private file transport failed");
  }
}

const PRIVATE_FILE_DECODER_READ_MARGIN_SECONDS = 60;

/**
 * Shell that reads exactly `encodedLength` base64 bytes from stdin into `path`.
 * The read is bounded: if the bytes do not all arrive within
 * `readLimitSeconds` (for example the writer stopped or its write failed), a
 * watchdog ends the reader and the command fails, so no process is left
 * waiting on stdin.
 */
export function privateFileDecoderCommand(input: {
  path: string;
  encodedLength: number;
  readLimitSeconds: number;
}): string {
  const target = shellQuote(input.path);
  // A fresh directory per transfer: staging never writes into or removes
  // anything it did not create.
  const staging = stdinStagingDirectory(input.path);
  const read = boundedStdinReadToFile({
    directory: staging,
    length: positiveSafeInteger(input.encodedLength, "encoded length"),
    readLimitSeconds: positiveSafeInteger(input.readLimitSeconds, "read limit"),
  });
  return [
    "umask 077;",
    "if base64 --help 2>&1 | grep -q -- '--decode'; then decode_flag=--decode;",
    "elif printf '' | base64 -d >/dev/null 2>&1; then decode_flag=-d;",
    "elif printf '' | base64 -D >/dev/null 2>&1; then decode_flag=-D;",
    "else exit 69; fi;",
    `${read.script};`,
    `base64 "$decode_flag" < ${shellQuote(read.file)} > ${target};`,
    `rm -rf -- ${shellQuote(staging)};`,
    `chmod 0600 -- ${target};`,
    `printf '%s\n' ${shellQuote(COMMAND_OK)}`,
  ].join(" ");
}

export async function runChecked(
  session: BrowserControlPlacementSession,
  command: string,
  timeoutMs = 60_000,
): Promise<void> {
  const bounded = boundedTimeout(timeoutMs);
  checkControllerDispatch();
  const result = session.exec
    ? await session.exec({
        cmd: command,
        workdir: placementControllerWorkdir(session),
        yieldTimeMs: bounded,
        maxOutputTokens: 2_000,
      })
    : await session.execCommand!({
        cmd: command,
        workdir: placementControllerWorkdir(session),
        yieldTimeMs: bounded,
        maxOutputTokens: 2_000,
      });
  const output = commandOutput(result);
  const exitCode = typeof result === "object" && result ? result.exitCode : undefined;
  if ((typeof exitCode === "number" && exitCode !== 0) || !output.includes(COMMAND_OK)) {
    throw new BrowserControlTransportError("browser placement command failed");
  }
}

export async function runBestEffort(
  session: BrowserControlPlacementSession,
  command: string,
): Promise<void> {
  try {
    if (session.exec) {
      await session.exec({
        cmd: command,
        workdir: placementControllerWorkdir(session),
        yieldTimeMs: 15_000,
        maxOutputTokens: 100,
      });
    } else if (session.execCommand) {
      await session.execCommand({
        cmd: command,
        workdir: placementControllerWorkdir(session),
        yieldTimeMs: 15_000,
        maxOutputTokens: 100,
      });
    }
  } catch {
    // UUID-scoped request directories contain no durable state.
  }
}

export async function readText(
  session: BrowserControlPlacementSession,
  path: string,
  maxBytes: number,
  timeoutMs: number,
): Promise<string> {
  checkControllerDispatch();
  const privatePath = absolutePrivatePath(path, "browser private response path");
  if (
    !Number.isSafeInteger(maxBytes) ||
    maxBytes < 1 ||
    maxBytes > BROWSER_CONTROL_MAX_JSON_BYTES + 1
  ) {
    throw new RangeError("browser private response limit is invalid");
  }
  if (session.readFile) {
    try {
      const value = await session.readFile({ path: privatePath, maxBytes });
      return typeof value === "string"
        ? value
        : new TextDecoder("utf-8", { fatal: true }).decode(value);
    } catch {
      // The standard Docker SandboxSession intentionally confines readFile to
      // its workspace mount. Keep controller traffic out of that capturable
      // mount and fall back to the same placement's bounded command channel.
    }
  }

  const sizeMarker = `OPENGENI_BROWSER_PRIVATE_SIZE_${randomUUID()}`;
  const sizeOutput = await runPrivateReadCommand(
    session,
    [
      "LC_ALL=C;",
      `size=$(wc -c < ${shellQuote(privatePath)}) || exit 66;`,
      `printf '%s%s%s' ${shellQuote(sizeMarker)} "$size" ${shellQuote(sizeMarker)}`,
    ].join(" "),
    1_024,
    timeoutMs,
  );
  const sizeText = extractMarkedValue(sizeOutput, sizeMarker);
  const size = parseUnsignedInteger(sizeText, "browser private response size");
  const requestedBytes = Math.min(size, maxBytes);
  if (requestedBytes === 0) return "";

  const chunks: Buffer[] = [];
  for (let offset = 0; offset < requestedBytes; offset += PRIVATE_READ_CHUNK_BYTES) {
    const chunkIndex = Math.floor(offset / PRIVATE_READ_CHUNK_BYTES);
    const expectedBytes = Math.min(PRIVATE_READ_CHUNK_BYTES, requestedBytes - offset);
    const marker = `OPENGENI_BROWSER_PRIVATE_CHUNK_${randomUUID()}`;
    const output = await runPrivateReadCommand(
      session,
      [
        "LC_ALL=C;",
        `printf '%s' ${shellQuote(marker)};`,
        `dd if=${shellQuote(privatePath)} bs=${PRIVATE_READ_CHUNK_BYTES} skip=${chunkIndex} count=1 2>/dev/null | base64 | tr -d '\\r\\n';`,
        `printf '%s' ${shellQuote(marker)}`,
      ].join(" "),
      Math.ceil((expectedBytes * 4) / 3) + 4_096,
      timeoutMs,
    );
    const encoded = extractMarkedValue(output, marker);
    if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/u.test(encoded)) {
      throw new BrowserControlTransportError("browser private response encoding is invalid");
    }
    const decoded = Buffer.from(encoded, "base64");
    if (decoded.byteLength < expectedBytes) {
      throw new BrowserControlTransportError("browser private response changed during read");
    }
    chunks.push(decoded.subarray(0, expectedBytes));
  }
  return new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks));
}

export async function readBytes(
  session: BrowserControlPlacementSession,
  path: string,
  maxBytes: number,
  timeoutMs: number,
): Promise<Uint8Array> {
  checkControllerDispatch();
  const privatePath = absolutePrivatePath(path, "browser private binary response path");
  if (
    !Number.isSafeInteger(maxBytes) ||
    maxBytes < 1 ||
    maxBytes > Math.max(24 * 1024 * 1024, COMPUTER_SCREENSHOT_MAX_BYTES)
  ) {
    throw new RangeError("browser private binary response limit is invalid");
  }
  const sizeMarker = `OPENGENI_BROWSER_PRIVATE_SIZE_${randomUUID()}`;
  const sizeOutput = await runPrivateReadCommand(
    session,
    [
      "LC_ALL=C;",
      `size=$(wc -c < ${shellQuote(privatePath)}) || exit 66;`,
      `printf '%s%s%s' ${shellQuote(sizeMarker)} "$size" ${shellQuote(sizeMarker)}`,
    ].join(" "),
    1_024,
    timeoutMs,
  );
  const size = parseUnsignedInteger(
    extractMarkedValue(sizeOutput, sizeMarker),
    "browser private binary response size",
  );
  if (size < 1 || size > maxBytes) {
    throw new RangeError("frame exceeds its byte bound");
  }
  const chunks: Buffer[] = [];
  for (let offset = 0; offset < size; offset += PRIVATE_READ_CHUNK_BYTES) {
    const chunkIndex = Math.floor(offset / PRIVATE_READ_CHUNK_BYTES);
    const expectedBytes = Math.min(PRIVATE_READ_CHUNK_BYTES, size - offset);
    const marker = `OPENGENI_BROWSER_PRIVATE_CHUNK_${randomUUID()}`;
    const output = await runPrivateReadCommand(
      session,
      [
        "LC_ALL=C;",
        `printf '%s' ${shellQuote(marker)};`,
        `dd if=${shellQuote(privatePath)} bs=${PRIVATE_READ_CHUNK_BYTES} skip=${chunkIndex} count=1 2>/dev/null | base64 | tr -d '\\r\\n';`,
        `printf '%s' ${shellQuote(marker)}`,
      ].join(" "),
      Math.ceil((expectedBytes * 4) / 3) + 4_096,
      timeoutMs,
    );
    const encoded = extractMarkedValue(output, marker);
    if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/u.test(encoded)) {
      throw new BrowserControlTransportError("browser private binary response encoding is invalid");
    }
    const decoded = Buffer.from(encoded, "base64");
    if (decoded.byteLength !== expectedBytes) {
      throw new BrowserControlTransportError("browser private binary response changed during read");
    }
    chunks.push(decoded);
  }
  return new Uint8Array(Buffer.concat(chunks));
}

async function runPrivateReadCommand(
  session: BrowserControlPlacementSession,
  command: string,
  maxOutputTokens: number,
  timeoutMs: number,
): Promise<string> {
  const bounded = boundedTimeout(timeoutMs);
  // Every probe and chunk read is a dispatch: none starts once stopped.
  checkControllerDispatch();
  const result = session.exec
    ? await session.exec({
        cmd: command,
        workdir: placementControllerWorkdir(session),
        yieldTimeMs: bounded,
        maxOutputTokens,
      })
    : await session.execCommand!({
        cmd: command,
        workdir: placementControllerWorkdir(session),
        yieldTimeMs: bounded,
        maxOutputTokens,
      });
  const exitCode = typeof result === "object" && result ? result.exitCode : undefined;
  if (typeof result === "object" && result?.sessionId !== undefined) {
    throw new BrowserControlTransportError("browser private response read failed");
  }
  if (typeof result === "string") {
    const terminal = parseExecResponseBanner(result);
    if (
      terminal.kind === "invalid" ||
      terminal.kind === "running" ||
      (terminal.kind === "exited" && terminal.exitCode !== 0)
    ) {
      throw new BrowserControlTransportError("browser private response read failed");
    }
    return result;
  }
  if (typeof exitCode === "number" && exitCode !== 0) {
    throw new BrowserControlTransportError("browser private response read failed");
  }
  return result.stdout ?? result.output ?? "";
}

function extractMarkedValue(output: string, marker: string): string {
  const start = output.indexOf(marker);
  if (start < 0) {
    throw new BrowserControlTransportError("browser private response marker is absent");
  }
  const valueStart = start + marker.length;
  const end = output.indexOf(marker, valueStart);
  if (end < 0) {
    throw new BrowserControlTransportError("browser private response marker is incomplete");
  }
  return output.slice(valueStart, end);
}

function commandOutput(result: ExecResultLike | string): string {
  if (typeof result === "string") return result;
  return [result.output, result.stdout, result.stderr]
    .filter((part): part is string => typeof part === "string")
    .join("\n");
}
