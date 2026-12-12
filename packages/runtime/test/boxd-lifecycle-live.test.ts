import { createHash, randomBytes } from "node:crypto";
import { expect, test } from "bun:test";
import { Manifest } from "@openai/agents/sandbox";
import {
  BoxdSandboxClient,
  SandboxExactResumeInstanceUnavailableError,
  setBoxdApplyDiff,
} from "../src/sandbox";
import { executeSynchronousCommand } from "../src/sandbox/synchronous-command";

// Opt in explicitly: OPENGENI_LIVE_BOXD=1 with OPENGENI_BOXD_API_KEY (and
// optionally OPENGENI_BOXD_ORG, OPENGENI_BOXD_REGION, OPENGENI_BOXD_NAME_PREFIX).
// The test creates one machine and deletes it through the adapter when it
// passes. A failed run leaves the machine (named with the prefix) to inspect.
const live = process.env.OPENGENI_LIVE_BOXD === "1";

function liveClient(): BoxdSandboxClient {
  return new BoxdSandboxClient({
    apiKey: process.env.OPENGENI_BOXD_API_KEY ?? "",
    ...(process.env.OPENGENI_BOXD_ORG ? { org: process.env.OPENGENI_BOXD_ORG } : {}),
    region: process.env.OPENGENI_BOXD_REGION ?? "fra",
    namePrefix: process.env.OPENGENI_BOXD_NAME_PREFIX ?? "opengeni-live-",
    environment: { OPENGENI_LIVE_MARKER: "from-client" },
  });
}

test.skipIf(!live)(
  "a boxd machine runs commands, keeps files, archives and restores /workspace, then deletes",
  async () => {
    setBoxdApplyDiff((input, diff) => `${input}${diff}`);
    const boxd = liveClient();
    const session = await boxd.create({
      manifest: new Manifest({ entries: { "seed.txt": { type: "file", content: "seed\n" } } }),
    });
    console.info("boxd live test machine", session.state.machineId, session.state.machineName);
    const echoed = await session.exec({
      cmd: 'printf "%s" "$OPENGENI_LIVE_MARKER"; echo oops >&2; exit 4',
    });
    expect(echoed).toMatchObject({ stdout: "from-client", stderr: "oops\n", exitCode: 4 });

    const page = await executeSynchronousCommand(session as never, { cmd: "cat seed.txt" });
    expect(page).toMatchObject({ stdout: "seed\n", stderr: "", exitCode: 0 });

    const payload = randomBytes(5 * 1024 * 1024);
    await session.writeFile({ path: "big/blob.bin", content: payload });
    const back = await session.readFile({ path: "big/blob.bin" });
    expect(createHash("sha256").update(back).digest("hex")).toBe(
      createHash("sha256").update(payload).digest("hex"),
    );

    await session.exec({ cmd: "nohup sleep 300 >/dev/null 2>&1 & echo $! > bg.pid" });
    const alive = await session.exec({ cmd: 'kill -0 "$(cat bg.pid)" && echo alive' });
    expect(alive.stdout.trim()).toBe("alive");

    const archive = await session.persistWorkspaceTar();
    await session.exec({ cmd: "rm -rf big seed.txt && echo changed > seed.txt" });
    await session.hydrateWorkspace(archive);
    const restored = await session.exec({ cmd: "cat seed.txt && sha256sum big/blob.bin" });
    expect(restored.stdout).toContain("seed\n");
    expect(restored.stdout).toContain(createHash("sha256").update(payload).digest("hex"));

    const serialized = await boxd.serializeSessionState(session.state);
    const resumed = await boxd.resumeExact(await boxd.deserializeSessionState(serialized));
    expect((await resumed.exec({ cmd: "cat seed.txt" })).stdout).toBe("seed\n");

    await boxd.delete(session.state);
    await expect(boxd.resumeExact(session.state)).rejects.toBeInstanceOf(
      SandboxExactResumeInstanceUnavailableError,
    );
  },
  600_000,
);
