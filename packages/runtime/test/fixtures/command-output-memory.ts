// Child process for command-output-memory.test.ts: one exec_command whose
// made-up command prints `process.argv[2]` bytes, against a runner that honors
// flow-control credit. Prints how far this process's peak RSS rose.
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
import { SelfhostedSession } from "../../src/sandbox/selfhosted/session";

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

const session = new SelfhostedSession({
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
  timeoutMs: 5_000,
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
});

Bun.gc(true);
const baselineBytes = process.memoryUsage.rss();
const text = await session.execCommand({ cmd: "print", maxOutputTokens: 5_000 });
sample();
console.log(JSON.stringify({ peakGrowthBytes: peakBytes - baselineBytes, text }));
process.exit(0);
