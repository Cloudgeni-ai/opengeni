import type { ModalRouterProviderCommand } from "@opengeni/contracts";
import type { ProviderCommandOutput } from "../provider-command-session";

// A provider batch may end halfway through a UTF-8 character. Keep only that
// unfinished suffix in protected cursor state; invalid complete bytes still
// use the usual replacement-character decoding policy.
function decodePage(prior: string, input: Uint8Array[], terminal: boolean) {
  const bytes = Buffer.concat([Buffer.from(prior, "base64"), ...input]);
  let boundary = bytes.length;
  if (!terminal) {
    for (let start = Math.max(0, bytes.length - 3); start < bytes.length; start++) {
      const first = bytes[start]!;
      const width =
        first >= 0xc2 && first <= 0xdf
          ? 2
          : first >= 0xe0 && first <= 0xef
            ? 3
            : first >= 0xf0 && first <= 0xf4
              ? 4
              : 0;
      if (!width || bytes.length - start >= width) continue;
      const suffix = bytes.subarray(start + 1);
      if (!suffix.every((byte) => byte >= 0x80 && byte <= 0xbf)) continue;
      const second = suffix[0];
      if (
        second !== undefined &&
        ((first === 0xe0 && second < 0xa0) ||
          (first === 0xed && second > 0x9f) ||
          (first === 0xf0 && second < 0x90) ||
          (first === 0xf4 && second > 0x8f))
      )
        continue;
      boundary = start;
      break;
    }
  }
  return {
    text: bytes.subarray(0, boundary).toString("utf8"),
    remainder: bytes.subarray(boundary).toString("base64"),
  };
}

/** Bounded native RPC bytes and their exact cursor projection. The source tag
 * distinguishes a fresh poll from previously captured terminal evidence; it
 * does not authenticate an object supplied by a caller. No Start, custody,
 * database settlement or parent completion authority is conveyed. */
export type ModalRawOutputPage = {
  protocol: "modal-router-raw-page-v1";
  expected: ModalRouterProviderCommand;
  command: ModalRouterProviderCommand;
  streams: ModalRawOutputStreams;
  exit: ModalRawOutputExit;
};
type ModalRawOutputStream = { bytes: Uint8Array; eof: boolean };
export type ModalRawOutputStreams = { stdout: ModalRawOutputStream; stderr: ModalRawOutputStream };
export type ModalRawOutputExit =
  | { source: "router_poll"; code: number | null }
  | { source: "retained_terminal"; code: number };
type NativeOutput = ProviderCommandOutput & {
  expected: ModalRouterProviderCommand;
  command: ModalRouterProviderCommand;
};

function project(
  expected: ModalRouterProviderCommand,
  streams: ModalRawOutputStreams,
  exit: ModalRawOutputExit,
): NativeOutput {
  const command = structuredClone(expected);
  const chunks: ProviderCommandOutput["chunks"] = [];
  for (const stream of ["stdout", "stderr"] as const) {
    const old = expected.streams[stream];
    const page = streams[stream];
    const decoded = decodePage(old.utf8Remainder, [page.bytes], page.eof);
    const byteOffset = old.byteOffset + page.bytes.byteLength;
    if (!Number.isSafeInteger(byteOffset)) throw new Error("Modal output offset exhausted");
    command.streams[stream] = {
      byteOffset,
      utf8Remainder: decoded.remainder,
      eof: page.eof,
      exitCode: page.eof ? exit.code : null,
    };
    if (decoded.text)
      chunks.push({
        stream,
        chunkId: `modal-router:${expected.execId}:${stream}:${old.byteOffset}:${byteOffset}:${page.eof ? 1 : 0}`,
        text: decoded.text,
      });
  }
  return {
    command,
    expected: structuredClone(expected),
    chunks,
    exitCode: command.streams.stdout.eof && command.streams.stderr.eof ? exit.code : null,
    providerExited: exit.code !== null,
    streamFidelity: expected.pty ? "merged" : "separate",
  };
}

/** Provider-private construction from joined read/poll replies. Keep the SDK
 * projection unchanged; this pure helper itself is not provider proof. */
export function collectModalRawOutputPage(
  command: ModalRouterProviderCommand,
  streams: ModalRawOutputStreams,
  exit: ModalRawOutputExit,
): { raw: ModalRawOutputPage; output: NativeOutput } {
  const expected = structuredClone(command);
  const captured = {
    stdout: { bytes: Buffer.from(streams.stdout.bytes), eof: streams.stdout.eof },
    stderr: { bytes: Buffer.from(streams.stderr.bytes), eof: streams.stderr.eof },
  };
  const output = project(expected, captured, exit);
  return {
    raw: {
      protocol: "modal-router-raw-page-v1",
      expected,
      command: structuredClone(output.command),
      streams: captured,
      exit: { ...exit },
    },
    output,
  };
}
