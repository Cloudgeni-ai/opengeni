// Child process for run-on-output-memory.test.ts: an API process that serves
// one `run_on` tool over MCP. Its made-up command prints `process.argv[2]`
// bytes, against a runner that honors flow-control credit. Prints its port,
// and on GET how far its peak RSS rose.
import { blake3 } from "@noble/hashes/blake3";
import { bytesToHex } from "@noble/hashes/utils";
import {
  type ControlRequest,
  type ControlResponse,
  OpAck,
  OpChannel,
  OpFrame,
  OpState,
} from "@opengeni/agent-proto";
import { executeRunOnSelfhostedMachine, runOnToolResult } from "@opengeni/core";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { createApiMcpTransport } from "../../src/mcp/transport";

const FRAME_BYTES = 128 * 1024;
const totalBytes = Number(process.argv[2]);
const frameCount = totalBytes / FRAME_BYTES;
const line = "made-up output line, one of very many 0123456789\n";
const bytes = new TextEncoder().encode(line.repeat(FRAME_BYTES / line.length + 1));
const frameBytes = bytes.slice(0, FRAME_BYTES);
const hash = blake3.create();
for (let index = 0; index < frameCount; index += 1) hash.update(frameBytes);
const exit = {
  exitCode: 0,
  timedOut: false,
  cancelled: false,
  durationMs: "1",
  failureCode: "",
  failureDetail: {},
  backgroundChildrenStopped: false,
  totals: { stdout: String(totalBytes), stderr: "0" },
  digests: {
    stdout: bytesToHex(hash.digest()),
    stderr: bytesToHex(blake3(new Uint8Array(0))),
  },
};

let deliver: ((payload: Uint8Array) => void) | undefined;
let opId = "";
let nextSeq = 1;
let sentBytes = 0;
let creditBytes = 0;
let pumping = false;
let peakBytes = 0;
const sample = () => {
  peakBytes = Math.max(peakBytes, process.memoryUsage.rss());
};

async function pump(): Promise<void> {
  if (pumping) return;
  pumping = true;
  while (nextSeq <= frameCount && sentBytes < creditBytes) {
    if (!deliver) break;
    const seq = String(nextSeq++);
    sentBytes += FRAME_BYTES;
    const data = { channel: OpChannel.OP_CHANNEL_STDOUT, bytes: frameBytes };
    deliver(
      OpFrame.encode(OpFrame.fromPartial({ opId, seq, body: { $case: "data", data } })).finish(),
    );
    sample();
    if (nextSeq % 8 === 0) await new Promise((resolve) => setImmediate(resolve));
  }
  if (deliver && nextSeq === frameCount + 1) {
    const seq = String(nextSeq++);
    deliver(OpFrame.encode(OpFrame.fromPartial({ opId, seq, body: { $case: "exit", exit } })).finish());
  }
  pumping = false;
}

const runOn = () =>
  executeRunOnSelfhostedMachine(
{
  workspaceId: "workspace",
  workspaceRoot: "/work",
  agentId: "agent",
  connectionInstanceId: "connection",
  controlRpc: {
    request: async (_subject: string, request: ControlRequest): Promise<ControlResponse> => {
      const op = request.op;
      const status = {
        opId: request.requestId,
        state: OpState.OP_STATE_RUNNING,
        nextSeq: String(nextSeq),
        writeOffset: "0",
      };
      if (op?.$case === "opStart") {
        opId = request.requestId;
        return {
          requestId: request.requestId,
          result: { $case: "opStart", opStart: { status, accepted: true } },
        } as ControlResponse;
      }
      if (op?.$case === "opAttach") {
        nextSeq = Number(op.opAttach.fromSeq) + 1;
        sentBytes = 0;
        creditBytes = Number(op.opAttach.windowBytes);
        setTimeout(pump, 0);
      }
      return {
        requestId: request.requestId,
        result: { $case: "opStatus", opStatus: { ...status, opId } },
      } as ControlResponse;
    },
  },
  relay: { host: "relay.test" },
  controlTimeoutMs: 5_000,
  execTimeoutMs: 0,
  opStream: {
    transport: {
      subscribe: async (_subject, handler) => {
        deliver = handler;
        return {
          unsubscribe: () => {
            if (deliver === handler) deliver = undefined;
          },
        };
      },
      publish: async (_subject, payload) => {
        const ack = OpAck.decode(payload);
        if (ack.detach) return;
        creditBytes = Math.max(0, Number(ack.creditBytes));
        setTimeout(pump, 0);
      },
    },
  },
},
"machine",
{ kind: "exec", cmd: "print" });

Bun.gc(true);
const baselineBytes = process.memoryUsage.rss();
setInterval(sample, 5);
const api = Bun.serve({
  port: 0,
  idleTimeout: 0,
  fetch: async (request) => {
    if (request.method === "GET") {
      sample();
      return Response.json({ peakGrowthBytes: peakBytes - baselineBytes });
    }
    const server = new McpServer({ name: "api", version: "1" });
    server.registerTool("run_on", { inputSchema: {} }, async () =>
      runOnToolResult(await runOn(), (value) => ({
        content: [{ type: "text" as const, text: JSON.stringify(value, null, 2) }],
      })),
    );
    const transport = createApiMcpTransport({ enableJsonResponse: true });
    await server.connect(transport);
    return await transport.handleRequest(request);
  },
});
console.log(api.port);
