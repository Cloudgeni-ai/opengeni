// Explicit cross-language fixture: build the native example first. Ordinary
// runtime-only jobs skip this test; native verification must run it explicitly.
import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, readdir, realpath, rm, writeFile, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { ControlRequest, ControlResponse } from "@opengeni/agent-proto";
import { applyDiff } from "@openai/agents";
import { buildSelfhostedBackendSession } from "../src/sandbox/selfhosted/session/client";
import { setSelfhostedApplyDiff } from "../src/sandbox/selfhosted/session/apply-diff";
import { NatsControlRpc } from "../src/sandbox/selfhosted/control-rpc";

const binary =
  process.env.OPENGENI_TRANSACTIONAL_FS_FIXTURE ??
  resolve(import.meta.dir, "../../../agent/target/debug/examples/transactional-fs-fixture");
if (process.env.OPENGENI_REQUIRE_NATIVE_FS_TEST === "1" && !existsSync(binary)) {
  throw new Error("Required native transactional filesystem fixture was not built");
}

for (const [lines, interrupt, raw = false, epoch = 1, create = false] of [
  [1, false],
  [1, true],
  [1000, false],
  [1000, true],
  [80000, false],
  [80000, true],
  [80000, false, true],
  [80000, true, true],
  [80000, false, true, 0],
  [80000, true, true, 0],
  [80000, false, false, 0],
  [80000, true, false, 0],
  [1, false, false, 1, true],
  [1, true, false, 1, true],
  [1, false, false, 0, true],
  [1, true, false, 0, true],
] as const) {
  test.skipIf(!["linux", "darwin"].includes(process.platform) || !existsSync(binary))(
    `TypeScript ${raw ? "raw writer" : "editor"} drives native transactional files (${lines} lines, epoch ${epoch}): ${create ? "nested create " : ""}${interrupt ? "abandoned staging cleanup" : "verified publication"}`,
    async () => {
      setSelfhostedApplyDiff(applyDiff);
      const root = await realpath(await mkdtemp(join(tmpdir(), "opengeni-native-write-")));
      const parent = create ? join(root, "new", "nested") : root;
      const path = join(parent, "synthetic.md");
      const original = "# Before\n" + "Synthetic cross-language fixture.\n".repeat(lines);
      if (!create) await writeFile(path, original, { mode: 0o640 });
      const child = Bun.spawn([binary, root, String(epoch)], {
        stdin: "pipe",
        stdout: "pipe",
        stderr: "pipe",
      });
      const stderr = new Response(child.stderr).text();
      const reader = child.stdout.getReader();
      let buffered = new Uint8Array(0);
      const take = async (length: number): Promise<Uint8Array> => {
        while (buffered.length < length) {
          const next = await reader.read();
          if (next.done) throw new Error("Native fixture ended before its response frame");
          const joined = new Uint8Array(buffered.length + next.value.length);
          joined.set(buffered);
          joined.set(next.value, buffered.length);
          buffered = joined;
        }
        const result = buffered.slice(0, length);
        buffered = buffered.slice(length);
        return result;
      };
      let chunks = 0;
      let cancels = 0;
      const rpc = new NatsControlRpc(async () => ({
        request: async (_subject, payload) => {
          if (payload.byteLength > 1024 * 1024)
            throw Object.assign(new Error("MAX_PAYLOAD_EXCEEDED"), {
              code: "MAX_PAYLOAD_EXCEEDED",
            });
          const request = ControlRequest.decode(payload);
          expect(request.epoch).toBe(epoch);
          if (request.op?.$case === "writeChunk") {
            chunks += 1;
            if (interrupt && chunks === (lines === 80000 ? 2 : 1))
              throw Object.assign(new Error("TIMEOUT"), { code: "TIMEOUT" });
          }
          if (request.op?.$case === "opCancel") cancels += 1;
          const header = new Uint8Array(4);
          new DataView(header.buffer).setUint32(0, payload.byteLength, false);
          child.stdin.write(header);
          child.stdin.write(payload);
          await child.stdin.flush();
          const responseHeader = await take(4);
          const length = new DataView(responseHeader.buffer).getUint32(0, false);
          if (length > 1024 * 1024)
            throw new Error("Native response exceeded simulated transport budget");
          const data = await take(length);
          expect(ControlResponse.decode(data).requestId).toBe(request.requestId);
          return { data };
        },
      }));
      try {
        const { session } = await buildSelfhostedBackendSession({
          workspaceId: "11111111-1111-4111-8111-111111111111",
          agentId: "synthetic-agent",
          connectionInstanceId: "22222222-2222-4222-8222-222222222222",
          workspaceRoot: root,
          relay: { host: "relay.test", port: 443, tls: true },
          epoch,
          controlRpcFactory: () => rpc,
          transactionalFsWriteSupported: true,
          transactionalFsWriteMachineSupported: epoch === 0,
        });
        const update = create
          ? session.createEditor().createFile({
              path,
              diff: "+# After\n+Synthetic cross-language fixture.\n+\n",
            })
          : raw
            ? session.writeFile({
                path,
                content: original.replace("# Before", "# After"),
                createParents: false,
              })
            : session.createEditor().updateFile({
                path,
                diff: "@@\n-# Before\n+# After\n Synthetic cross-language fixture.",
              });
        if (interrupt) await expect(update).rejects.toThrow("Cancellation");
        else await update;
        if (create && interrupt) expect(existsSync(path)).toBe(false);
        else
          expect(await readFile(path, "utf8")).toBe(
            interrupt ? original : original.replace("# Before", "# After"),
          );
        if (!create) expect((await stat(path)).mode & 0o777).toBe(0o640);
        // Check while the native registry is still alive: process exit must not
        // conceal a caller-side failure to cancel an abandoned live transfer.
        expect(await readdir(parent)).toEqual(create && interrupt ? [] : ["synthetic.md"]);
        if (create) expect(await readdir(root)).toEqual(["new"]);
        expect(cancels).toBe(interrupt ? 1 : 0);
        expect(chunks).toBeGreaterThanOrEqual(lines === 80000 ? 2 : 1);
        child.stdin.end();
        expect(await child.exited).toBe(0);
        expect(await stderr).toBe("");
      } finally {
        if (child.exitCode === null) child.kill();
        await child.exited;
        reader.releaseLock();
        await rm(root, { recursive: true, force: true });
      }
    },
    30000,
  );
}
