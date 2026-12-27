import { MCP_MAX_RESPONSE_BYTES, mcpSerializedSizeBytes } from "@opengeni/runtime/mcp-network";
import { truncateOutput } from "@opengeni/runtime/sandbox";
import type { RunOnResult } from "./fleet";

/**
 * What a `run_on` exec holds at each end of a stream. A result reaches its
 * caller only within `MCP_MAX_RESPONSE_BYTES`, so every output that can come
 * back whole is held whole, and a longer one costs no more than this.
 */
export const RUN_ON_KEEP_OUTPUT_UNITS = MCP_MAX_RESPONSE_BYTES / 2;

/** What is shown of a stream too long to return, cut as `exec_command` cuts it. */
export const RUN_ON_SHOWN_OUTPUT_TOKENS = 10_000;

/** Room for the JSON-RPC envelope around the tool result. */
const RESPONSE_ENVELOPE_BYTES = 1_024;

/** Refused rather than shortened: a caller could write a shortened file back. */
export function runOnFileTooLarge(target: string): RunOnResult {
  return {
    target,
    kind: "read",
    ok: false,
    reason:
      "The file is too large for run_on to return (a result holds at most 8 MiB), so none of it is shown. Read the part you need with an exec op.",
  };
}

/**
 * The tool result for one `run_on` op: whole when its caller can receive it,
 * otherwise with long command output shortened. A result over the limit would
 * reach the caller as a failed call, although the command ran.
 */
export function runOnToolResult<T>(result: RunOnResult, render: (result: RunOnResult) => T): T {
  const whole = render(result);
  if (mcpSerializedSizeBytes(whole) <= MCP_MAX_RESPONSE_BYTES - RESPONSE_ENVELOPE_BYTES) {
    return whole;
  }
  if (result.content !== undefined) {
    const { targetName } = result;
    return render({
      ...runOnFileTooLarge(result.target),
      ...(targetName === undefined ? {} : { targetName }),
    });
  }
  const shorten = (output: string) => truncateOutput(output, RUN_ON_SHOWN_OUTPUT_TOKENS).text;
  return render({
    ...result,
    ...(result.stdout === undefined ? {} : { stdout: shorten(result.stdout) }),
    ...(result.stderr === undefined ? {} : { stderr: shorten(result.stderr) }),
  });
}
