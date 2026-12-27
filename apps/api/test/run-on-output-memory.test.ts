import { expect, test } from "bun:test";
import { boundMcpResponseBody, MCP_MAX_RESPONSE_BYTES } from "@opengeni/runtime/mcp-network";
import type { RunOnResult } from "@opengeni/core";
import { fileURLToPath } from "node:url";

// One `run_on` command may print any amount, and the API process serves
// everyone. It must not hold more of the output than a caller can receive.
const MIB = 1024 * 1024;
const LINE = "made-up output line, one of very many 0123456789\n";
const fixture = fileURLToPath(new URL("./fixtures/run-on-output-memory.ts", import.meta.url));

/** The result as its caller reads it, within the caller's own response limit. */
async function runOnPrinting(
  outputBytes: number,
): Promise<{ result: RunOnResult; peakGrowthBytes: number }> {
  const api = Bun.spawn([process.execPath, fixture, String(outputBytes)], {
    stdout: "pipe",
    stderr: "inherit",
  });
  try {
    const { value } = await api.stdout.getReader().read();
    const url = `http://127.0.0.1:${new TextDecoder().decode(value).trim()}`;
    const response = await fetch(url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "run_on", arguments: {} },
      }),
    });
    const body = (await boundMcpResponseBody(response, MCP_MAX_RESPONSE_BYTES).json()) as {
      result: { content: [{ text: string }] };
    };
    const { peakGrowthBytes } = (await (await fetch(url)).json()) as { peakGrowthBytes: number };
    return { result: JSON.parse(body.result.content[0].text) as RunOnResult, peakGrowthBytes };
  } finally {
    api.kill();
    await api.exited;
  }
}

const printed = (bytes: number) => LINE.repeat(bytes / LINE.length + 1).slice(0, bytes);

test("run_on returns output its caller can receive whole", async () => {
  const { result } = await runOnPrinting(7 * MIB);
  expect(result).toMatchObject({ ok: true, exitCode: 0, stderr: "" });
  // Each 128 KiB frame repeats the same bytes.
  expect(result.stdout === printed(128 * 1024).repeat(56)).toBe(true);
}, 30_000);

test.each([8, 12, 256])(
  "run_on shortens %p MiB of output, which its caller could not receive",
  async (mib) => {
    const { result, peakGrowthBytes } = await runOnPrinting(mib * MIB);
    expect(result).toMatchObject({ ok: true, exitCode: 0, timedOut: false, stderr: "" });
    const frame = printed(128 * 1024);
    expect(result.stdout).toStartWith("Total output lines: ");
    expect(result.stdout).toMatch(/\.\.\.\d+ tokens truncated\.\.\./);
    expect(result.stdout).toContain(frame.slice(0, 19_000));
    expect(result.stdout).toEndWith(frame.slice(-19_000));
    expect(Buffer.byteLength(result.stdout!)).toBeLessThanOrEqual(40_000);
    // Holding all of it took four to nine times its size.
    if (process.platform === "linux") expect(peakGrowthBytes).toBeLessThan(400 * MIB);
  },
  60_000,
);
