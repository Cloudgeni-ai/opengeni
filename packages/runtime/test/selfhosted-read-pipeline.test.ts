import { expect, test } from "bun:test";
import { ControlResponse, ErrorCode, type ControlRequest } from "@opengeni/agent-proto";
import { type ControlRpc, SelfhostedSession } from "../src/sandbox";

const CHUNK = 512 * 1024;
const WS = "11111111-1111-1111-1111-111111111111";
const AGENT = "agent-read";
const INSTANCE = "22222222-2222-4222-8222-222222222222";
const RELAY = { host: "relay.test", port: 443, tls: true } as const;

function fileOf(size: number): Uint8Array {
  const bytes = new Uint8Array(size);
  for (let index = 0; index < size; index += 1) bytes[index] = (index * 31 + 7) & 0xff;
  return bytes;
}

/** A ranged fsRead responder with per-request latency that records how many
 *  reads are in flight at once and the offsets it served. */
function rangedRpc(
  file: () => Uint8Array,
  options: { latencyMs?: number; failAt?: number; shortAt?: number } = {},
) {
  const stats = { inFlight: 0, maxInFlight: 0, offsets: [] as number[] };
  const rpc: ControlRpc = {
    async request(_subject, req: ControlRequest) {
      const op = req.op;
      if (op?.$case !== "fsRead") throw new Error(`unexpected ${op?.$case}`);
      stats.inFlight += 1;
      stats.maxInFlight = Math.max(stats.maxInFlight, stats.inFlight);
      try {
        await Bun.sleep(options.latencyMs ?? 5);
        const offset = Number(op.fsRead.offset);
        stats.offsets.push(offset);
        if (offset === options.failAt) {
          return ControlResponse.fromPartial({
            requestId: req.requestId,
            error: {
              code: ErrorCode.ERROR_CODE_NOT_FOUND,
              message: "gone",
              retryable: false,
              detail: {},
            },
          });
        }
        const bytes = file();
        let length = Number(op.fsRead.length);
        if (offset === options.shortAt) length = Math.floor(length / 3);
        return ControlResponse.fromPartial({
          requestId: req.requestId,
          result: {
            $case: "fsRead",
            fsRead: {
              content: bytes.subarray(offset, offset + length),
              totalSize: String(bytes.byteLength),
            },
          },
        });
      } finally {
        stats.inFlight -= 1;
      }
    },
  };
  return { rpc, stats };
}

function session(rpc: ControlRpc, onAdmit?: () => void, revoked?: () => boolean) {
  return new SelfhostedSession({
    workspaceId: WS,
    agentId: AGENT,
    connectionInstanceId: INSTANCE,
    controlRpc: rpc,
    relay: RELAY,
    workspaceRoot: "/workspace",
    resolveOperationAdmission: async () => {
      onAdmit?.();
      if (revoked?.()) return null;
      return {
        connectionInstanceId: INSTANCE,
        workspaceRoot: "/workspace",
        operationResourcePolicy: {
          memoryMaxBytes: null,
          memoryHighBytes: null,
          cpuMaxMillicores: null,
          revision: 0,
        },
        operationResourcePolicySupported: false,
        operationCpuQuotaSupported: false,
      };
    },
  });
}

test("revocation while the penultimate chunk is in flight prevents the final request", async () => {
  const bytes = fileOf(5 * CHUNK);
  let replies = 0;
  const { rpc, stats } = rangedRpc(() => {
    replies += 1;
    return bytes;
  });
  const reader = session(rpc, undefined, () => replies >= 4);
  await expect(reader.readFile({ path: "/workspace/big.bin" })).rejects.toMatchObject({
    name: "SelfhostedControlError",
  });
  expect(stats.offsets).toEqual([0, CHUNK, 2 * CHUNK, 3 * CHUNK]);
});

test("a large read completes each chunk before admitting the next", async () => {
  const latencyMs = 40;
  const bytes = fileOf(10 * CHUNK + 1234);
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const { rpc, stats } = rangedRpc(() => bytes, { latencyMs });
    let admissions = 0;
    const read = await session(rpc, () => {
      expect(stats.inFlight).toBe(0);
      expect(stats.offsets.length).toBe(admissions);
      admissions += 1;
    }).readFile({
      path: "/workspace/big.bin",
    });
    expect(read).toEqual(bytes);
    // Authorization is unchanged: each physical chunk request is admitted.
    expect(admissions).toBe(11);
    expect(stats.maxInFlight).toBe(1);
    expect(stats.offsets).toEqual(Array.from({ length: 11 }, (_, index) => index * CHUNK));
  }
});

test("maxBytes bounds the requests and the result", async () => {
  const bytes = fileOf(6 * CHUNK);
  const { rpc, stats } = rangedRpc(() => bytes);
  const read = await session(rpc).readFile({
    path: "/workspace/big.bin",
    maxBytes: 2 * CHUNK + 10,
  });
  expect(read).toEqual(bytes.subarray(0, 2 * CHUNK + 10));
  expect(Math.max(...stats.offsets)).toBe(2 * CHUNK);
});

test("a short chunk continues from the real offset", async () => {
  const bytes = fileOf(5 * CHUNK);
  const { rpc } = rangedRpc(() => bytes, { shortAt: CHUNK });
  const read = await session(rpc).readFile({ path: "/workspace/big.bin" });
  expect(read).toEqual(bytes);
});

test("a file that grows during the read is read to its new end", async () => {
  let bytes = fileOf(3 * CHUNK);
  const grown = fileOf(5 * CHUNK + 99);
  let served = 0;
  const { rpc } = rangedRpc(() => {
    served += 1;
    if (served === 2) bytes = grown;
    return bytes;
  });
  const read = await session(rpc).readFile({ path: "/workspace/big.bin" });
  expect(read).toEqual(grown);
});

test("a failed chunk fails the read once, without an unhandled rejection", async () => {
  const bytes = fileOf(6 * CHUNK);
  const { rpc } = rangedRpc(() => bytes, { failAt: 4 * CHUNK });
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => unhandled.push(reason);
  process.on("unhandledRejection", onUnhandled);
  try {
    const failure = await session(rpc)
      .readFile({ path: "/workspace/big.bin" })
      .catch((error: unknown) => error);
    expect(failure).toMatchObject({ name: "SelfhostedControlError" });
    await Bun.sleep(50);
    expect(unhandled).toEqual([]);
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
});
