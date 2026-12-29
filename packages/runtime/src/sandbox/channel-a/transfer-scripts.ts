import { meteredBytesExpression } from "../workspace-transfer-job";
import {
  ChannelAConflictError,
  ChannelANotFoundError,
  ChannelAUnavailableError,
  ChannelAValidationError,
} from "./errors";
import { shellQuote } from "./shell-functions";
import type { WorkspaceTransferTiming } from "./transfer-messages";
import type { WorkspaceFileExportRequest } from "./types";

/** PowerShell that prints the file a Windows link leads to, with its size and
 * modification time. */
export function windowsLinkedFileScript(link: string): string {
  return [
    "$ErrorActionPreference = 'Stop'",
    `$file = Get-Item -Force -LiteralPath '${link.replaceAll("'", "''")}'`,
    "for ($left = 40; $file.LinkType -eq 'SymbolicLink'; $left -= 1) { " +
      "if ($left -eq 0) { exit 1 }; $to = @($file.Target)[0]; " +
      "if (-not [IO.Path]::IsPathRooted($to)) { $to = Join-Path $file.DirectoryName $to }; " +
      "$file = Get-Item -Force -LiteralPath $to }",
    "'{0}|{1}|{2}' -f $file.FullName, $file.Length, $file.LastWriteTimeUtc.Ticks",
  ].join("; ");
}

export function workspaceImportOperationId(value: unknown): string {
  if (
    typeof value !== "string" ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(value)
  ) {
    throw new ChannelAValidationError("workspace import operation id is invalid");
  }
  return value;
}

export function workspaceImportSha256(value: unknown): string {
  if (typeof value !== "string" || !/^[0-9a-f]{64}$/u.test(value)) {
    throw new ChannelAValidationError("workspace import checksum is invalid");
  }
  return value;
}

export function workspaceImportSource(value: unknown): { url: string; expiresAt: string } {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new ChannelAValidationError("workspace import source is invalid");
  }
  const input = value as { url?: unknown; expiresAt?: unknown };
  if (
    typeof input.url !== "string" ||
    Buffer.byteLength(input.url) > 32 * 1_024 ||
    typeof input.expiresAt !== "string"
  ) {
    throw new ChannelAValidationError("workspace import source is invalid");
  }
  let url: URL;
  try {
    url = new URL(input.url);
  } catch {
    throw new ChannelAValidationError("workspace import source URL is invalid");
  }
  if (
    (url.protocol !== "https:" && url.protocol !== "http:") ||
    url.username ||
    url.password ||
    url.hash
  ) {
    throw new ChannelAValidationError("workspace import source URL is invalid");
  }
  const expiresAtMs = Date.parse(input.expiresAt);
  if (!Number.isFinite(expiresAtMs) || expiresAtMs <= Date.now()) {
    throw new ChannelAUnavailableError("Workspace file source authority has expired.");
  }
  return { url: url.toString(), expiresAt: new Date(expiresAtMs).toISOString() };
}

export function workspaceImportCurlConfig(url: string, timing: WorkspaceTransferTiming): string {
  const quoted = url.replaceAll("\\", "\\\\").replaceAll('"', '\\"');
  return [
    `url = "${quoted}"`,
    "location",
    "fail",
    "silent",
    "show-error",
    'proto = "=http,https"',
    'proto-redir = "=http,https"',
    `connect-timeout = ${timing.connectSeconds}`,
    // No total limit: a large file on a slow connection takes as long as it
    // takes. A transfer that stops moving fails.
    ...workspaceTransferStallCurlConfig(timing.stallSeconds),
  ].join("\n");
}

export type WorkspaceFileMarkers = {
  ok: string;
  missing: string;
  notFile: string;
  escape: string;
  integrity: string;
  unavailable: string;
};

export function workspaceFileMarkers(
  kind: "DIGEST" | "EXPORT",
  frame: string,
): WorkspaceFileMarkers {
  const marker = (name: string) => `__OPENGENI_WORKSPACE_${kind}_${frame}_${name}__`;
  return {
    ok: marker("OK"),
    missing: marker("MISSING"),
    notFile: marker("NOT_FILE"),
    escape: marker("ESCAPE"),
    integrity: marker("INTEGRITY"),
    unavailable: marker("UNAVAILABLE"),
  };
}

export function throwWorkspaceFileMarkerError(
  result: { stdout: string; exitCode: number | null },
  markers: WorkspaceFileMarkers,
  path: string,
  action: "read" | "upload" = "upload",
): void {
  if (result.stdout.includes(markers.missing) || result.exitCode === 66) {
    throw new ChannelANotFoundError(`file not found: ${path}`);
  }
  if (result.stdout.includes(markers.escape) || result.exitCode === 67) {
    throw new ChannelAValidationError(`path resolves outside workspace: ${path}`);
  }
  if (result.stdout.includes(markers.notFile) || result.exitCode === 65) {
    throw new ChannelAValidationError(`path is not a regular file: ${path}`);
  }
  if (result.stdout.includes(markers.integrity) || result.exitCode === 74) {
    throw new ChannelAConflictError(
      workspaceFileChangedMessage(
        path,
        action === "read"
          ? "reading"
          : // The upload checks the file before, while (by hashing what it
            // sends) and after it sends it. Only the last check proves the
            // change happened during the upload.
            result.stdout.includes(`${markers.integrity}\tafter`)
            ? "uploading"
            : "after_read",
      ),
    );
  }
}

/** What a transfer reports when the file changed under it. `after_read` is a
 * change found between reading (hashing) the file and sending it. */
export function workspaceFileChangedMessage(
  path: string,
  when: "reading" | "uploading" | "after_read",
): string {
  const phase =
    when === "reading"
      ? "while it was being read"
      : when === "uploading"
        ? "while it was being uploaded"
        : "after it was read";
  return `file changed ${phase}: ${path}; publish it again once it stops changing`;
}

/** Bytes an upload job has sent: the parts it finished and the one moving. */
export const workspaceExportProgress =
  `d=$(cat "$dir/done" 2>/dev/null); m=$( ${meteredBytesExpression('"$dir/meter"')} ); ` +
  "echo $(( ${d:-0} + ${m:-0} ))";

/** curl fails a transfer that moves less than a byte a second for this long
 * (by default two minutes); there is no total time limit. */
export const WORKSPACE_TRANSFER_STALL_SECONDS = 120;

/** Shell steps, after a curl run that wrote `-w '%{time_pretransfer}'` to
 * `$dir/curl.w` and exited 28 (a timeout): a transfer that never began timed
 * out reaching storage (the connect timeout), one that began stopped moving
 * (the stall timeout). Each prints its marker and exits. */
export function workspaceTransferTimeoutSteps(input: {
  stalledMarker: string;
  unreachableMarker: string;
  cleanup?: string;
}): string {
  const cleanup = input.cleanup ?? "";
  return `case "$(cat "$dir/curl.w" 2>/dev/null)" in ''|*[1-9]*) ${cleanup}printf %s ${shellQuote(input.stalledMarker)}; exit 75 ;; *) ${cleanup}printf %s ${shellQuote(input.unreachableMarker)}; exit 76 ;; esac`;
}

/** curl options that record when its transfer began, for
 * {@link workspaceTransferTimeoutSteps}. */
export const CURL_TIMING_OUTPUT = `-w '%{time_pretransfer}' >"$dir/curl.w" 2>/dev/null`;

function workspaceTransferStallCurlConfig(seconds: number): string[] {
  return ["speed-limit = 1", `speed-time = ${seconds}`];
}

export function workspaceExportCurlConfig(
  target: { url: string; requiredHeaders?: Readonly<Record<string, string>> },
  expiresAt: string,
  timing: WorkspaceTransferTiming,
): string {
  const source = workspaceImportSource({ url: target.url, expiresAt });
  const quote = (value: string) => value.replaceAll("\\", "\\\\").replaceAll('"', '\\"');
  const headers = Object.entries(target.requiredHeaders ?? {}).map(([name, value]) => {
    if (
      !/^[A-Za-z0-9!#$%&'*+.^_`|~-]{1,128}$/u.test(name) ||
      typeof value !== "string" ||
      value.length > 4_096 ||
      /[\u0000-\u001f\u007f]/u.test(value)
    ) {
      throw new ChannelAValidationError("workspace export upload header is invalid");
    }
    return `header = "${quote(`${name}: ${value}`)}"`;
  });
  return [
    `url = "${quote(source.url)}"`,
    ...headers,
    "fail",
    "silent",
    "show-error",
    'proto = "=http,https"',
    `connect-timeout = ${timing.connectSeconds}`,
    ...workspaceTransferStallCurlConfig(timing.stallSeconds),
  ].join("\n");
}

/** The private file a part upload reads: each part's curl configuration
 * after a `#part <number> <offset> <length>` line. */
export function workspaceExportPartsConfig(
  upload: Extract<WorkspaceFileExportRequest["upload"], { parts: unknown }>,
  sizeBytes: number,
  timing: WorkspaceTransferTiming,
): string {
  let next = 0;
  const blocks = upload.parts.map((part, index) => {
    if (
      part.partNumber !== index + 1 ||
      part.offset !== next ||
      !Number.isSafeInteger(part.sizeBytes) ||
      part.sizeBytes <= 0
    ) {
      throw new ChannelAValidationError("workspace export upload parts are invalid");
    }
    next += part.sizeBytes;
    return [
      `#part ${part.partNumber} ${part.offset} ${part.sizeBytes}`,
      workspaceExportCurlConfig(part, upload.expiresAt, timing),
    ].join("\n");
  });
  if (blocks.length === 0 || next !== sizeBytes) {
    throw new ChannelAValidationError("workspace export upload parts do not cover the file");
  }
  return `${blocks.join("\n")}\n`;
}
