import { expect, test } from "bun:test";
import { MCP_MAX_RESPONSE_BYTES } from "@opengeni/runtime/mcp-network";
import type { ControlRequest, ControlResponse } from "@opengeni/agent-proto";
import { executeRunOnSelfhostedMachine, type RunOnResult } from "../src/sandbox/fleet";
import { runOnToolResult } from "../src/sandbox/run-on-output";

const render = (value: RunOnResult) => ({
  content: [{ type: "text" as const, text: JSON.stringify(value, null, 2) }],
});
const exec = (stdout: string, stderr: string): RunOnResult => ({
  target: "machine",
  targetName: "Build machine",
  kind: "exec",
  ok: true,
  stdout,
  stderr,
  exitCode: 3,
  timedOut: false,
  deadlineMs: 0,
});
const shown = (result: RunOnResult) =>
  JSON.parse(runOnToolResult(result, render).content[0]!.text) as RunOnResult;

test("a result its caller can receive is unchanged", () => {
  const result = exec("x".repeat(4_000_000), "y".repeat(4_000_000));
  expect(runOnToolResult(result, render)).toEqual(render(result));
});

test("escaping counts: a result too large only once encoded is shortened", () => {
  // Each of these takes several bytes in the response, but one in the output.
  const result = shown(exec("\u0001".repeat(2_000_000), "warning\n"));
  expect(result).toMatchObject({ ok: true, exitCode: 3, stderr: "warning\n" });
  expect(result.stdout).toStartWith("Total output lines: 1\n\n\u0001");
  expect(result.stdout).toMatch(/\.\.\.\d+ tokens truncated\.\.\./);
  expect(result.stdout!.length).toBeLessThanOrEqual(40_000);
});

test("both streams are shortened, each on its own", () => {
  const result = shown(exec("o".repeat(5_000_000), "e".repeat(5_000_000)));
  expect(result.stdout).toEndWith("oooo");
  expect(result.stderr).toEndWith("eeee");
  expect(result.stdout!.length + result.stderr!.length).toBeLessThanOrEqual(80_000);
});

test("a file too large to return is refused, never shown in part", () => {
  const result = shown({
    target: "machine",
    targetName: "Build machine",
    kind: "read",
    ok: true,
    content: "\u0001".repeat(2_000_000),
  });
  expect(result).toMatchObject({ target: "machine", targetName: "Build machine", ok: false });
  expect(result.reason).toContain("too large for run_on to return");
  expect(result.content).toBeUndefined();
});

/** Reads one made-up file of `size` bytes through `run_on`. */
async function readFileOf(size: number) {
  let sentBytes = 0;
  const result = await executeRunOnSelfhostedMachine(
    {
      workspaceId: "workspace",
      workspaceRoot: "/work",
      agentId: "agent",
      connectionInstanceId: "connection",
      controlRpc: {
        request: async (_subject: string, request: ControlRequest) => {
          if (request.op?.$case !== "fsRead") throw new Error("unexpected request");
          const { offset, length } = request.op.fsRead;
          const content = new Uint8Array(Math.min(Number(length), size - Number(offset))).fill(97);
          sentBytes += content.byteLength;
          return {
            requestId: request.requestId,
            result: { $case: "fsRead", fsRead: { content, totalSize: String(size) } },
          } as ControlResponse;
        },
      },
      relay: { host: "relay.test" },
      controlTimeoutMs: 5_000,
      execTimeoutMs: 0,
    },
    "machine",
    { kind: "read", path: "big.log" },
  );
  return { result, sentBytes };
}

test("reading a file stops once it cannot be returned", async () => {
  const fits = await readFileOf(6_000_000);
  expect(fits.result).toMatchObject({ ok: true });
  expect(fits.result.content).toHaveLength(6_000_000);

  const huge = await readFileOf(50 * MCP_MAX_RESPONSE_BYTES);
  expect(huge.result).toMatchObject({ kind: "read", ok: false });
  expect(huge.result.reason).toContain("too large for run_on to return");
  expect(huge.sentBytes).toBe(MCP_MAX_RESPONSE_BYTES + 1);
});
