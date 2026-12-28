import {
  GIT_UNTRACKED_CAPTURE_FRAME,
  untrackedSnapshotReaderInvocation,
} from "../git-capture-reads";
import { GIT_CHUNK_FRAME, GIT_CHUNK_FRAME_END } from "./framing";
import type { HostPressure } from "./git-types";
import {
  PORTABLE_DESCRIPTOR_FUNCTIONS,
  PORTABLE_REALPATH_EXISTING_FUNCTION,
} from "./shell-functions";

/**
 * Capture every untracked after-image in one provider operation. The frame is
 * length-delimited, so arbitrary file bytes cannot be mistaken for control
 * data. Regular files keep descriptor/inode confinement; symlinks expose only
 * their link text.
 *
 * `auto` reads all files in one interpreter process; the shell loop below
 * starts about twenty programs per file and is kept, byte-identical, where
 * that interpreter cannot run (and as `shell` for tests).
 */
export function untrackedSnapshotCommand(
  pathspec: string,
  maxBytesPerFile: number,
  reader: "auto" | "shell" = "auto",
): string {
  return [
    PORTABLE_REALPATH_EXISTING_FUNCTION,
    PORTABLE_DESCRIPTOR_FUNCTIONS,
    'list=$(mktemp "${TMPDIR:-/tmp}/opengeni-untracked-list.XXXXXX") || exit 70',
    'snap=""',
    'cleanup_untracked() { rm -f "$list"; if [ -n "$snap" ]; then rm -f "$snap"; fi; }',
    "trap cleanup_untracked EXIT",
    `git -c core.quotePath=false ls-files --others --exclude-standard -z${pathspec} >"$list" || exit 66`,
    ...(reader === "auto" ? untrackedSnapshotReaderInvocation(maxBytesPerFile) : []),
    `printf '${GIT_UNTRACKED_CAPTURE_FRAME}\\0'`,
    'while IFS= read -r -d "" target; do',
    '  file="./$target"',
    '  snap=$(mktemp "${TMPDIR:-/tmp}/opengeni-untracked-snapshot.XXXXXX") || exit 70',
    '  if [ -L "$file" ]; then',
    "    kind=L",
    '    readlink -n "$file" >"$snap" || exit 66',
    '    size=$(wc -c <"$snap" | tr -d " \\n")',
    "    line_count=0",
    '  elif [ -f "$file" ]; then',
    "    kind=F",
    '    exec 3<"$file" || exit 66',
    '    exec 4<"$file" || exit 66',
    '    exec 5<"$file" || exit 66',
    "    root=$(pwd -P) || exit 66",
    '    target_path=$(opengeni_realpath_existing "$file") || exit 66',
    '    case "$target_path" in "$root"|"${root%/}/"*) ;; *) exit 67 ;; esac',
    '    test ! -L "$file" && test -f "$file" || exit 66',
    "    opened3_identity=$(opengeni_fd_identity 3) || exit 66",
    "    opened4_identity=$(opengeni_fd_identity 4) || exit 66",
    "    opened5_identity=$(opengeni_fd_identity 5) || exit 66",
    '    path_identity=$(opengeni_path_identity "$target_path") || exit 66',
    '    test "$opened3_identity" = "$opened4_identity" || exit 66',
    '    test "$opened3_identity" = "$opened5_identity" || exit 66',
    '    test "$opened3_identity" = "$path_identity" || exit 66',
    "    size=$(opengeni_fd_size 3) || exit 66",
    "    line_count=$(wc -l <&3) || exit 66",
    '    if [ "$size" -gt 0 ]; then last_byte=$(tail -c 1 <&4 | od -An -tu1 | tr -d " \\n") || exit 66; if [ "$last_byte" != "10" ]; then line_count=$((line_count + 1)); fi; fi',
    `    capture_bytes="$size"; if [ "$size" -gt ${maxBytesPerFile} ]; then capture_bytes=8192; if [ "$size" -lt "$capture_bytes" ]; then capture_bytes="$size"; fi; fi`,
    '    if [ "$capture_bytes" -gt 0 ]; then head -c "$capture_bytes" <&5 >"$snap" || exit 66; else : >"$snap"; fi',
    "    exec 3<&- 4<&- 5<&-",
    "  else",
    "    exit 66",
    "  fi",
    '  body_bytes=$(wc -c <"$snap" | tr -d " \\n")',
    '  printf "%s\\0%s\\0%s\\0%s\\0%s\\0" "$kind" "$target" "$size" "$line_count" "$body_bytes"',
    '  cat "$snap"',
    '  rm -f "$snap"',
    '  snap=""',
    'done <"$list"',
    'printf "E\\0"',
  ].join("\n");
}

export const HOST_PRESSURE_PREFIX = "__OPENGENI_HOST_PRESSURE__:";

/** Read box load into "$host_pressure" without starting a program per file:
 * only shell builtins over /proc, plus one `getconf`. Missing files are
 * skipped, so macOS and restricted containers report nothing. */
export const HOST_PRESSURE_READ = [
  "host_pressure=",
  "for host_kind in cpu io memory; do",
  '  if [ -r "/proc/pressure/$host_kind" ]; then',
  '    while read -r host_scope host_rest; do host_pressure="$host_pressure $host_kind.$host_scope $host_rest;"; done < "/proc/pressure/$host_kind"',
  "  fi",
  "done",
  "if [ -r /proc/meminfo ]; then",
  '  while read -r host_key host_value host_rest; do if [ "$host_key" = "MemAvailable:" ]; then host_pressure="$host_pressure memavailable_kb=$host_value;"; fi; done < /proc/meminfo',
  "fi",
  'if [ -r /proc/loadavg ]; then read -r host_l1 host_l5 host_rest < /proc/loadavg; host_pressure="$host_pressure load1=$host_l1 load5=$host_l5;"; fi',
  'host_cpus=$(getconf _NPROCESSORS_ONLN 2>/dev/null) && host_pressure="$host_pressure cpus=$host_cpus;"',
].join("\n");

/** Keep only known numeric fields; anything else is dropped. */
export function parseHostPressure(line: string): HostPressure | null {
  const pressure: HostPressure = {};
  const number = (text: string | undefined): number | undefined => {
    if (text === undefined || !/^\d{1,12}(?:\.\d{1,4})?$/.test(text)) return undefined;
    const value = Number(text);
    return Number.isFinite(value) ? value : undefined;
  };
  for (const part of line.split(";")) {
    const trimmed = part.trim();
    const psi = /^(cpu|io|memory)\.(some|full) avg10=(\S+) avg60=(\S+)/.exec(trimmed);
    if (psi) {
      const [, kind, scope, avg10, avg60] = psi;
      const ten = number(avg10);
      const sixty = number(avg60);
      if (kind === "cpu" && scope === "some") {
        if (ten !== undefined) pressure.cpuSome10 = ten;
        if (sixty !== undefined) pressure.cpuSome60 = sixty;
      } else if (kind === "io" && scope === "some") {
        if (ten !== undefined) pressure.ioSome10 = ten;
        if (sixty !== undefined) pressure.ioSome60 = sixty;
      } else if (kind === "io" && scope === "full") {
        if (ten !== undefined) pressure.ioFull10 = ten;
      } else if (kind === "memory" && scope === "some") {
        if (ten !== undefined) pressure.memorySome10 = ten;
      } else if (kind === "memory" && scope === "full") {
        if (ten !== undefined) pressure.memoryFull10 = ten;
      }
      continue;
    }
    for (const field of trimmed.split(" ")) {
      const [key, text] = field.split("=");
      const value = number(text);
      if (value === undefined) continue;
      if (key === "memavailable_kb") pressure.memAvailableMiB = Math.round(value / 1024);
      else if (key === "load1") pressure.load1 = value;
      else if (key === "load5") pressure.load5 = value;
      else if (key === "cpus") pressure.cpus = value;
    }
  }
  return Object.keys(pressure).length > 0 ? pressure : null;
}

/** Some provider exec streams drop newline bytes. Header, base64 body, and
 * trailer remain authoritative without the `printf` separators. */
export function parseGitChunkCapture(stdout: string): {
  producerStatus: string;
  sizeBytes: string;
  sha256: string;
  offset: string;
  capturedBytes: string;
  encoded: string;
} | null {
  const start = stdout.indexOf(GIT_CHUNK_FRAME);
  const end = stdout.lastIndexOf(GIT_CHUNK_FRAME_END);
  if (start < 0 || end < 0 || start >= end) return null;
  let body = stdout.slice(start, end);
  if (body.endsWith("\r\n")) body = body.slice(0, -2);
  else if (body.endsWith("\n")) body = body.slice(0, -1);
  const header = new RegExp(
    `^${GIT_CHUNK_FRAME}\\t(\\d+)\\t(\\d+)\\t([0-9a-f]{64})\\t(\\d+)\\t(\\d+)(?:\\r?\\n)?`,
  ).exec(body);
  if (!header) return null;
  return {
    producerStatus: header[1]!,
    sizeBytes: header[2]!,
    sha256: header[3]!,
    offset: header[4]!,
    capturedBytes: header[5]!,
    encoded: body.slice(header[0].length),
  };
}

/** Some provider exec streams drop newline bytes. The OK marker is still
 * authoritative without the trailing newline from `printf`. */
export function parseConfinedCommandStdout(
  stdout: string,
  frameId: string,
): { payload: string; exitCode: number } | null {
  const marker = `__OPENGENI_FS_CONFINED_${frameId}_OK__`;
  const successIndex = stdout.indexOf(marker);
  if (successIndex < 0) return null;
  let payloadStart = successIndex + marker.length;
  if (stdout.startsWith("\r\n", payloadStart)) payloadStart += 2;
  else if (stdout.startsWith("\n", payloadStart)) payloadStart += 1;
  const suffixPrefix = `__OPENGENI_FS_CONFINED_${frameId}_END__:`;
  const suffixTerminator = "__";
  const suffixIndex = stdout.lastIndexOf(suffixPrefix);
  if (suffixIndex < payloadStart) return null;
  const suffixEnd = stdout.indexOf(suffixTerminator, suffixIndex + suffixPrefix.length);
  if (suffixEnd < 0) return null;
  const statusText = stdout.slice(suffixIndex + suffixPrefix.length, suffixEnd);
  if (!/^(?:0|[1-9][0-9]{0,2})$/.test(statusText)) return null;
  const exitCode = Number(statusText);
  if (exitCode > 255) return null;
  return { payload: stdout.slice(payloadStart, suffixIndex), exitCode };
}
