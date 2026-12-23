import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import type { SandboxClient } from "@openai/agents/sandbox";
import { assertDockerMetadataBlocked } from "../src/sandbox/docker-metadata-guard";
import { withDockerNetwork } from "../src/sandbox/docker-network";

function fakeClient() {
  const closed: string[] = [];
  const session = (containerId: string) => ({
    state: { containerId },
    close: async () => void closed.push(containerId),
  });
  const client = {
    backendId: "docker",
    create: async () => session("new"),
    resume: async (state: { containerId: string }) =>
      session(state.containerId === "gone" ? "replacement" : state.containerId),
    resumeExact: async (state: { containerId: string }) => session(state.containerId),
  } as unknown as SandboxClient;
  return { client, closed };
}

function guarded(blocked: boolean) {
  const { client, closed } = fakeClient();
  const checked: unknown[] = [];
  const removed: string[] = [];
  const wrapped = withDockerNetwork(client, undefined, {
    requireMetadataBlocked: true,
    assertMetadataBlocked: async (id, networks) => {
      checked.push([id, networks]);
      if (!blocked) throw new Error("reachable");
    },
    removeContainer: async (id) => void removed.push(id),
  }) as unknown as Record<
    "create" | "resume" | "resumeExact",
    (state?: unknown) => Promise<{ state: { containerId: string } }>
  >;
  return { wrapped, checked, removed, closed };
}

describe("Docker sandboxes and the host's metadata service", () => {
  test("without the requirement or a network the client is untouched", () => {
    const { client } = fakeClient();
    expect(withDockerNetwork(client, " ")).toBe(client);
  });

  test("every way to get a session is checked", async () => {
    const { wrapped, checked, removed } = guarded(true);
    expect((await wrapped.create()).state.containerId).toBe("new");
    await wrapped.resume({ containerId: "kept" });
    await wrapped.resumeExact({ containerId: "live" });
    expect(checked).toEqual([
      ["new", ["bridge"]],
      ["kept", ["bridge"]],
      ["live", ["bridge"]],
    ]);
    expect(removed).toEqual([]);
  });

  test("a refused new container is removed, an existing one is left alone", async () => {
    const { wrapped, removed, closed } = guarded(false);
    await expect(wrapped.create()).rejects.toThrow("reachable");
    expect([closed, removed]).toEqual([["new"], ["new"]]);
    // Only the replacement container goes; closing would delete the workspace.
    await expect(wrapped.resume({ containerId: "gone" })).rejects.toThrow("reachable");
    expect([closed, removed]).toEqual([["new"], ["new", "replacement"]]);
    await expect(wrapped.resume({ containerId: "kept" })).rejects.toThrow("reachable");
    await expect(wrapped.resumeExact({ containerId: "live" })).rejects.toThrow("reachable");
    expect([closed, removed]).toEqual([["new"], ["new", "replacement"]]);
  });

  test("the error says what to do, and an answer that proves nothing is a refusal", async () => {
    await expect(
      assertDockerMetadataBlocked("a", ["bridge", "apps"], async () => "reachable\n"),
    ).rejects.toThrow(/bridge, apps.*iptables -I DOCKER-USER -i docker0 -d 169\.254\.169\.254/u);
    for (const answer of ["no-tool\n", ""]) {
      await expect(
        assertDockerMetadataBlocked("a", ["bridge"], async () => answer),
      ).rejects.toThrow(/Could not check/u);
    }
    let runs = 0;
    const blocked = async () => (runs++, "blocked\n");
    await assertDockerMetadataBlocked("once", ["bridge"], blocked);
    await assertDockerMetadataBlocked("once", ["bridge"], blocked);
    expect(runs).toBe(1);
  });

  const docker = spawnSync("docker", ["info"], { stdio: "ignore" }).status === 0;
  const IMAGE = "debian:trixie-slim";
  test.skipIf(!docker)(
    "in a real container the check follows what the network allows",
    async () => {
      const run = (...args: string[]) => {
        const result = spawnSync("docker", args, { encoding: "utf8" });
        if (result.status !== 0) throw new Error(result.stderr);
        return result.stdout.trim();
      };
      const started: string[] = [];
      const start = (...args: string[]) => {
        const id = run("run", "-d", ...args);
        started.push(id);
        return id;
      };
      try {
        // A web server on the address itself, in the sandbox's own network
        // namespace: the answer does not depend on where this test runs.
        const answering = () => {
          const id = start(IMAGE, "sleep", "300");
          const inside = ["--network", `container:${id}`, "--cap-add", "NET_ADMIN", "busybox:1.37"];
          run("run", "--rm", ...inside, "ip", "addr", "add", "169.254.169.254/32", "dev", "lo");
          start(...inside, "httpd", "-f", "-p", "169.254.169.254:80");
          return { id, inside };
        };
        await expect(assertDockerMetadataBlocked(answering().id, ["bridge"])).rejects.toThrow(
          /can reach the host's instance metadata service/u,
        );
        const fenced = answering();
        run(
          "run",
          "--rm",
          ...fenced.inside,
          "ip",
          "addr",
          "del",
          "169.254.169.254/32",
          "dev",
          "lo",
        );
        run("run", "--rm", ...fenced.inside, "ip", "route", "add", "blackhole", "169.254.169.254");
        await assertDockerMetadataBlocked(fenced.id, ["bridge"]);
      } finally {
        for (const id of started) spawnSync("docker", ["rm", "-f", id], { stdio: "ignore" });
      }
    },
    120_000,
  );

  // Without a network nothing answers on the address, so only the image's
  // tools decide. Each stand-in fails the way such a tool does.
  const replace = (path: string, says: string) =>
    `rm -f ${path}; printf '#!/bin/sh\\necho "${says}" >&2\\nexit 1\\n' > ${path}; chmod +x ${path}`;
  for (const [name, image, prepare, proven] of [
    ["a working bash and timeout", IMAGE, "true", true],
    ["only a busybox nc, which fails without a word", "busybox:1.37", "true", false],
    ["a bash that fails without a word", IMAGE, replace("/usr/bin/bash", ""), false],
    [
      "a bash without /dev/tcp",
      IMAGE,
      replace("/usr/bin/bash", "bash: /dev/tcp/127.0.0.1/1: No such file or directory"),
      false,
    ],
    [
      "a timeout with other options",
      IMAGE,
      replace("/usr/bin/timeout", "timeout: unrecognized option"),
      false,
    ],
  ] as const) {
    test.skipIf(!docker)(
      `an image with ${name} ${proven ? "proves the block" : "is refused"}`,
      async () => {
        const script = `${prepare}; touch /ready; sleep 300`;
        const started = spawnSync(
          "docker",
          ["run", "-d", "--network", "none", image, "/bin/sh", "-c", script],
          { encoding: "utf8" },
        );
        if (started.status !== 0) throw new Error(started.stderr);
        const id = started.stdout.trim();
        try {
          while (spawnSync("docker", ["exec", id, "test", "-e", "/ready"]).status !== 0) {
            await Bun.sleep(100);
          }
          const check = assertDockerMetadataBlocked(id, ["none"]);
          if (proven) await check;
          else await expect(check).rejects.toThrow(/Could not check/u);
        } finally {
          spawnSync("docker", ["rm", "-f", id], { stdio: "ignore" });
        }
      },
      120_000,
    );
  }
});
