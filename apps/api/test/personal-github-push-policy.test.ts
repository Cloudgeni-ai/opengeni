import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deflateSync, gunzipSync, gzipSync } from "node:zlib";
import type { PersonalGitHubGitBrokerClaims } from "@opengeni/github";
import {
  applyDelta,
  packBoundary,
  parseReceivePackRequest,
  readPackCommits,
  ZERO_OID,
} from "../src/integrations/git-receive-pack";
import {
  canonicalJson,
  inspectPersonalGitHubPush,
  PUSH_INSPECTION_MAX_BYTES,
  requestDigest,
  type GatewayDecider,
  type GatewayDecisionInput,
} from "../src/routes/personal-github-gateway-policy";

const identity = {
  claims: { connectionId: "connection-1" } as unknown as PersonalGitHubGitBrokerClaims,
  initiator: { kind: "human" as const, subjectId: "person" },
  unattended: false,
};

let root = "";
const commits: Record<string, string> = {};

function git(args: string[], input?: Buffer): Buffer {
  return execFileSync("git", ["-C", root, ...args], {
    input,
    env: {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_AUTHOR_NAME: "t",
      GIT_AUTHOR_EMAIL: "t@t",
      GIT_COMMITTER_NAME: "t",
      GIT_COMMITTER_EMAIL: "t@t",
    },
    maxBuffer: 64 * 1024 * 1024,
  });
}

function commit(name: string, parent?: string): string {
  writeFileSync(join(root, "file.txt"), `${name}\n`);
  git(["add", "file.txt"]);
  const tree = git(["write-tree"]).toString().trim();
  const oid = git(["commit-tree", tree, "-m", name, ...(parent ? ["-p", parent] : [])])
    .toString()
    .trim();
  commits[name] = oid;
  return oid;
}

function pkt(text: string): Buffer {
  const payload = Buffer.from(text, "utf8");
  return Buffer.concat([Buffer.from((payload.length + 4).toString(16).padStart(4, "0")), payload]);
}

/** A receive-pack request as `git push` sends it. */
function pushBody(
  updates: Array<{ old: string; next: string; ref: string }>,
  packRevs: string[],
): Buffer {
  const lines = updates.map((update, index) =>
    pkt(
      `${update.old} ${update.next} ${update.ref}${index === 0 ? "\0report-status side-band-64k" : ""}\n`,
    ),
  );
  const pack =
    packRevs.length > 0
      ? git(
          ["pack-objects", "--stdout", "--revs", "--thin", "-q"],
          Buffer.from(`${packRevs.join("\n")}\n`),
        )
      : Buffer.alloc(0);
  return Buffer.concat([...lines, Buffer.from("0000"), pack]);
}

function stream(bytes: Uint8Array): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      controller.enqueue(bytes);
      controller.close();
    },
  });
}

/**
 * Decides like `databaseGatewayDecider` with every GitHub action at `policy`:
 * Allow runs unless the request always asks; otherwise it waits for approval.
 */
function policyDecider(policy: "allow" | "ask") {
  const calls: GatewayDecisionInput[] = [];
  const decide: GatewayDecider = async (_identity, input) => {
    calls.push(input);
    return policy === "allow" && !input.action.sensitive
      ? { kind: "allow" }
      : {
          kind: "refuse",
          status: 403,
          waiting: true,
          message: `Waiting for approval: ${input.title}.`,
        };
  };
  return { calls, decide };
}

function recordingDecider(answer: Awaited<ReturnType<GatewayDecider>>) {
  const calls: GatewayDecisionInput[] = [];
  const decide: GatewayDecider = async (_identity, input) => {
    calls.push(input);
    return answer;
  };
  return { calls, decide };
}

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "opengeni-push-policy-"));
  execFileSync("git", ["init", "-q", root]);
  const base = commit("base");
  commit("main", base);
  commit("feature", commits.main);
  commit("rewritten", base);
});

afterAll(() => {
  if (root) rmSync(root, { recursive: true, force: true });
});

describe("receive-pack reading", () => {
  test("reads commands and the commits of the pack", async () => {
    const body = pushBody(
      [{ old: commits.main!, next: commits.feature!, ref: "refs/heads/main" }],
      [commits.feature!, `^${commits.main!}`],
    );
    const request = (await parseReceivePackRequest(body))!;
    expect(request.commands).toEqual([
      { oldOid: commits.main!, newOid: commits.feature!, ref: "refs/heads/main" },
    ]);
    expect(request.capabilities).toContain("report-status");
    const pack = (await readPackCommits(body.subarray(request.packOffset)))!;
    expect(pack.commits.get(commits.feature!)).toEqual([commits.main!]);
    expect((await packBoundary(pack.commits, commits.feature!, commits.main!)).reachedOld).toBe(
      true,
    );
  });

  test("is not a receive-pack request", async () => {
    expect(await parseReceivePackRequest(Buffer.from("garbage"))).toBeNull();
  });

  test("a push of very many refs lets other work run while it is read", async () => {
    const zero = "0".repeat(40);
    const count = 60_000;
    const body = Buffer.concat([
      ...Array.from({ length: count }, (_, index) =>
        pkt(`${commits.main} ${zero} refs/heads/b${index}\0side-band-64k c${index}\n`),
      ),
      Buffer.from("0000"),
    ]);
    let turns = 0;
    let reading = true;
    const turn = () => {
      turns += 1;
      if (reading) setImmediate(turn);
    };
    setImmediate(turn);
    const request = (await parseReceivePackRequest(body))!;
    reading = false;
    expect(turns).toBeGreaterThan(1);
    expect(request.commands).toHaveLength(count);
    expect(request.capabilities).toHaveLength(count + 1);
  });

  test("the approval of a push keeps the digest and title it always had", async () => {
    const updates = Array.from({ length: 400 }, (_, index) => ({
      old: commits.main!,
      next: ZERO_OID,
      ref: `refs/heads/topic-${index}`,
    }));
    const { calls, decide } = policyDecider("ask");
    await inspectPersonalGitHubPush({
      body: stream(pushBody(updates, [])),
      gzip: false,
      repositoryFullName: "Acme/Widgets",
      identity,
      decide,
      isAncestor: async () => null,
    });
    expect(calls[0]!.digest).toBe(
      requestDigest([
        "git-push",
        "acme/widgets",
        updates.map((update) => [update.old, update.next, update.ref]),
      ]),
    );
    const refs = updates.map((_, index) => `delete topic-${index}`).join(", ");
    expect(calls[0]!.title).toBe(`D${refs.slice(1)} on Acme/Widgets`.slice(0, 240));
  });

  test("a pack cut short still gives the commits before the cut", async () => {
    writeFileSync(join(root, "large.bin"), randomBytes(256 * 1024));
    git(["add", "large.bin"]);
    const tree = git(["write-tree"]).toString().trim();
    const large = git(["commit-tree", tree, "-m", "large", "-p", commits.main!]).toString().trim();
    git(["rm", "-q", "--cached", "large.bin"]);
    const body = pushBody(
      [{ old: commits.main!, next: large, ref: "refs/heads/main" }],
      [large, `^${commits.main!}`],
    );
    const request = (await parseReceivePackRequest(body))!;
    rmSync(join(root, "large.bin"));
    const cut = (await readPackCommits(body.subarray(request.packOffset, body.byteLength - 1024)))!;
    expect(cut.commits.get(large)).toEqual([commits.main!]);
  });

  test("only the parent lines right after the tree are parents, as in Git", async () => {
    // Git accepts this header (`git fsck --strict` too) but reads one
    // parent: a `parent` line after `author` is not one.
    const tree = git(["write-tree"]).toString().trim();
    const crafted = git(
      ["hash-object", "-t", "commit", "-w", "--stdin"],
      Buffer.from(
        `tree ${tree}\nparent ${commits.rewritten!}\nauthor t <t@t> 0 +0000\n` +
          `committer t <t@t> 0 +0000\nparent ${commits.main!}\n\ncrafted\n`,
      ),
    )
      .toString()
      .trim();
    commits.crafted = crafted;
    const body = pushBody(
      [{ old: commits.main!, next: crafted, ref: "refs/heads/main" }],
      [crafted, `^${commits.main!}`],
    );
    const request = (await parseReceivePackRequest(body))!;
    const pack = (await readPackCommits(body.subarray(request.packOffset)))!;
    expect(pack.commits.get(crafted)).toEqual([commits.rewritten!]);
    expect((await packBoundary(pack.commits, crafted, commits.main!)).reachedOld).toBe(false);
  });
});

/**
 * Exactly what git 2.47.3 sent for `git push -u origin test/gh-gateway-e2e`
 * of a new branch from a `--depth 1` clone, the way managed sandboxes clone:
 * a `shallow` line first, then the command carrying the capabilities.
 */
const CAPTURED_SHALLOW_NEW_BRANCH_PUSH = Buffer.from(
  "MDAzNXNoYWxsb3cgNDZlZGIyOTkwOWFkNTUzN2YwZDY3YmMzMTY3OTMzNjNiMDdiZGJmZgowMGJlMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMCBiNjY3NGRlN2RmNTE2MjIxODJhOTA4MjJiYjYwMGNhYzkwMGUzNTk2IHJlZnMvaGVhZHMvdGVzdC9naC1nYXRld2F5LWUyZQAgcmVwb3J0LXN0YXR1cy12MiBzaWRlLWJhbmQtNjRrIHF1aWV0IG9iamVjdC1mb3JtYXQ9c2hhMSBhZ2VudD1naXQvMi40Ny4zMDAwMFBBQ0sAAAACAAAAA5QKeJx9ykEOAiEMAMA7r+DuhVIoNDFmvwK0jR7WNWv9v77AOY+fqlGFjFbNiZooi2YoGQxWF9PcszHQEOsjvMapT4+FVGZmTjykVmyWhNpcCNQYkXCmNmWahfHx+3FGj1ff/BahcUkVGTBe0k9Yx74/3PVPCe/wBVJbLTKqA3icMzQwMDMxUUhkqJghqZRorfU7QZVF/9ve9q6DM/1aDSGSxQxbKiLD98zIPTwnae7LXyfvu03XYfgDAE9GF7MyeJwr5gIAAPIAfknW7Ijalv21IeNXM0bsMGV+Z7By",
  "base64",
);

describe("pushes from a shallow clone", () => {
  test("read the capabilities from the first command, after the shallow lines", async () => {
    const request = (await parseReceivePackRequest(CAPTURED_SHALLOW_NEW_BRANCH_PUSH))!;
    expect(request.commands).toEqual([
      {
        oldOid: ZERO_OID,
        newOid: "b6674de7df51622182a90822bb600cac900e3596",
        ref: "refs/heads/test/gh-gateway-e2e",
      },
    ]);
    expect(request.capabilities).toEqual([
      "report-status-v2",
      "side-band-64k",
      "quiet",
      "object-format=sha1",
      "agent=git/2.47.3",
    ]);
    const pack = (await readPackCommits(
      CAPTURED_SHALLOW_NEW_BRANCH_PUSH.subarray(request.packOffset),
    ))!;
    expect(pack.commits.get("b6674de7df51622182a90822bb600cac900e3596")).toEqual([
      "46edb29909ad5537f0d67bc316793363b07bdbff",
    ]);
  });

  for (const gzip of [false, true]) {
    test(`a captured new branch goes through without asking${gzip ? " (gzip)" : ""}`, async () => {
      const { calls, decide } = recordingDecider({ kind: "allow" });
      const result = await inspectPersonalGitHubPush({
        body: stream(
          gzip ? gzipSync(CAPTURED_SHALLOW_NEW_BRANCH_PUSH) : CAPTURED_SHALLOW_NEW_BRANCH_PUSH,
        ),
        gzip,
        repositoryFullName: "Cloudgeni-ai/opengeni",
        isAncestor: async () => {
          throw new Error("not needed");
        },
        identity,
        decide,
      });
      expect(result).toMatchObject({ kind: "forward", requestId: null });
      expect(calls).toEqual([]);
    });
  }
});

/**
 * A smart-HTTP Git server (`git http-backend`) that records every
 * receive-pack request body exactly as the Git client sent it.
 */
function recordingGitServer(projectRoot: string) {
  const pushes: Array<{ body: Buffer; gzip: boolean }> = [];
  const server = Bun.serve({
    port: 0,
    fetch: async (request) => {
      const url = new URL(request.url);
      const body = Buffer.from(await request.arrayBuffer());
      const gzip = request.headers.get("content-encoding")?.toLowerCase() === "gzip";
      if (url.pathname.endsWith("/git-receive-pack")) pushes.push({ body, gzip });
      const child = Bun.spawn(["git", "http-backend"], {
        env: {
          PATH: process.env.PATH ?? "/usr/bin:/bin",
          GIT_CONFIG_NOSYSTEM: "1",
          GIT_CONFIG_GLOBAL: "/dev/null",
          GIT_PROJECT_ROOT: projectRoot,
          GIT_HTTP_EXPORT_ALL: "1",
          PATH_INFO: url.pathname,
          QUERY_STRING: url.searchParams.toString(),
          REQUEST_METHOD: request.method,
          CONTENT_TYPE: request.headers.get("content-type") ?? "",
          CONTENT_LENGTH: String(body.byteLength),
          HTTP_CONTENT_ENCODING: gzip ? "gzip" : "",
          HTTP_GIT_PROTOCOL: request.headers.get("git-protocol") ?? "",
        },
        stdin: "pipe",
        stdout: "pipe",
        stderr: "ignore",
      });
      child.stdin.write(body);
      child.stdin.end();
      const output = Buffer.from(await new Response(child.stdout).arrayBuffer());
      await child.exited;
      const split = output.indexOf("\r\n\r\n");
      const headers = new Headers();
      let status = 200;
      for (const line of output.subarray(0, split).toString("latin1").split("\r\n")) {
        const colon = line.indexOf(":");
        if (colon < 1) continue;
        const name = line.slice(0, colon).trim();
        const value = line.slice(colon + 1).trim();
        if (name.toLowerCase() === "status") status = Number.parseInt(value, 10);
        else headers.append(name, value);
      }
      return new Response(output.subarray(split + 4), { status, headers });
    },
  });
  return { server, pushes };
}

describe("pushes a real Git client sends from a shallow clone", () => {
  let workRoot = "";
  let server: ReturnType<typeof Bun.serve> | null = null;
  const captured: Record<string, { body: Buffer; gzip: boolean }> = {};
  let provider = "";
  const branchTips: Record<string, string> = {};

  beforeAll(async () => {
    workRoot = mkdtempSync(join(tmpdir(), "opengeni-push-capture-"));
    const projectRoot = join(workRoot, "provider");
    provider = join(projectRoot, "acme", "widgets.git");
    mkdirSync(provider, { recursive: true });
    const environment = {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_TERMINAL_PROMPT: "0",
      GIT_AUTHOR_NAME: "t",
      GIT_AUTHOR_EMAIL: "t@t",
      GIT_COMMITTER_NAME: "t",
      GIT_COMMITTER_EMAIL: "t@t",
    };
    // Asynchronous: the recording server runs in this process.
    const run = async (cwd: string, args: string[]) => {
      const child = Bun.spawn(["git", ...args], {
        cwd,
        env: environment,
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
      });
      const [stdout, stderr, exitCode] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ]);
      if (exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${stderr}`);
      return stdout.trim();
    };
    await run(provider, ["init", "-q", "--bare", "--initial-branch=main"]);
    await run(provider, ["config", "http.receivepack", "true"]);
    // Push options add a capability the pack offset depends on.
    await run(provider, ["config", "receive.advertisePushOptions", "true"]);
    // Some history, so the clone below is genuinely shallow.
    const seed = join(workRoot, "seed");
    await run(workRoot, ["init", "-q", "--initial-branch=main", seed]);
    for (const text of ["one", "two", "three"]) {
      writeFileSync(join(seed, "file.txt"), `${text}\n`);
      await run(seed, ["add", "file.txt"]);
      await run(seed, ["commit", "-q", "-m", text]);
    }
    await run(seed, ["push", "-q", provider, "main"]);
    const recording = recordingGitServer(projectRoot);
    server = recording.server;
    const remote = `http://127.0.0.1:${server.port}/acme/widgets.git`;
    const client = join(workRoot, "client");
    await run(workRoot, ["clone", "-q", "--depth", "1", remote, client]);
    expect(await run(client, ["rev-parse", "--is-shallow-repository"])).toBe("true");
    const push = async (name: string, args: string[]) => {
      const before = recording.pushes.length;
      await run(client, ["push", "-q", "origin", ...args]);
      expect(recording.pushes.length).toBe(before + 1);
      captured[name] = recording.pushes[before]!;
    };
    const commitText = async (text: string) => {
      writeFileSync(join(client, "file.txt"), `${text}\n`);
      await run(client, ["add", "file.txt"]);
      await run(client, ["commit", "-q", "-m", text]);
      return await run(client, ["rev-parse", "HEAD"]);
    };
    await run(client, ["checkout", "-q", "-b", "topic"]);
    branchTips.topic = await commitText("topic");
    await push("newBranch", ["-u", "topic"]);
    await run(client, ["checkout", "-q", "main"]);
    branchTips.main = await commitText("four");
    await push("fastForward", ["--push-option=ci.skip", "main"]);
    await run(client, ["checkout", "-q", "topic"]);
    await run(client, ["commit", "-q", "--amend", "-m", "topic rewritten"]);
    await push("forcePush", ["--force", "topic"]);
    await push("deletion", [":topic"]);
    await run(client, ["checkout", "-q", "main"]);
    await run(client, ["commit", "-q", "--amend", "-m", "four rewritten"]);
    await push("defaultForcePush", ["--force", "main"]);
    await run(client, ["tag", "v1"]);
    await push("tag", ["v1"]);
    await push("tagDeletion", [":refs/tags/v1"]);
  }, 60_000);

  afterAll(() => {
    server?.stop(true);
    if (workRoot) rmSync(workRoot, { recursive: true, force: true });
  });

  /** The provider repository answers ancestry, as GitHub's compare does. */
  const isAncestor = async (base: string, head: string) => {
    try {
      execFileSync("git", ["-C", provider, "merge-base", "--is-ancestor", base, head], {
        stdio: "ignore",
      });
      return true;
    } catch {
      return false;
    }
  };

  const inspectCaptured = async (
    name: string,
    gzip: boolean,
    decide: GatewayDecider,
    defaultBranch: string | null = null,
    pushFloor?: () => Promise<"allow" | "ask" | "block" | null>,
  ) => {
    const sent = captured[name]!;
    const plain = sent.gzip ? gunzipSync(sent.body) : sent.body;
    expect(plain.subarray(4, 12).toString("latin1")).toBe("shallow ");
    return await inspectPersonalGitHubPush({
      body: stream(gzip ? gzipSync(plain) : plain),
      gzip,
      repositoryFullName: "acme/widgets",
      defaultBranch,
      isAncestor,
      identity,
      decide,
      ...(pushFloor ? { pushFloor } : {}),
    });
  };

  for (const gzip of [false, true]) {
    const label = gzip ? " (gzip)" : "";

    test(`a new branch and a fast-forward go through without asking${label}`, async () => {
      const { calls, decide } = recordingDecider({ kind: "allow" });
      expect(await inspectCaptured("newBranch", gzip, decide)).toMatchObject({
        kind: "forward",
        requestId: null,
      });
      expect(await inspectCaptured("fastForward", gzip, decide)).toMatchObject({
        kind: "forward",
        requestId: null,
      });
      // Outside an agent setup's chat (no floor), still without asking.
      expect(
        await inspectCaptured("fastForward", gzip, decide, null, async () => null),
      ).toMatchObject({ kind: "forward", requestId: null });
      expect(calls).toEqual([]);
    });

    test(`an agent setup's chat can't push a new branch or a fast-forward${label}`, async () => {
      const { calls, decide } = recordingDecider({
        kind: "refuse",
        status: 403,
        waiting: false,
        message: "Blocked by this agent's Can use: Push.",
      });
      for (const name of ["newBranch", "fastForward"]) {
        const result = await inspectCaptured(name, gzip, decide, null, async () => "block");
        expect(result.kind).toBe("respond");
        if (result.kind !== "respond") continue;
        const text = Buffer.from(await result.response.arrayBuffer()).toString("latin1");
        expect(text).toContain("refused by the GitHub gateway");
      }
      expect(calls.map((call) => call.action.tools)).toEqual([["ref_create"], ["ref_create"]]);
      expect(calls.every((call) => call.title.startsWith("Push "))).toBe(true);
      expect(calls.every((call) => !call.action.sensitive)).toBe(true);
    });

    test(`a force push and a deletion ask when the default branch is unknown${label}`, async () => {
      const { calls, decide } = recordingDecider({
        kind: "refuse",
        status: 403,
        waiting: true,
        message: "Waiting for approval.",
      });
      const forced = await inspectCaptured("forcePush", gzip, decide);
      const deleted = await inspectCaptured("deletion", gzip, decide);
      expect(calls.map((call) => call.title)).toEqual([
        "Force-push topic on acme/widgets",
        "Delete topic on acme/widgets",
      ]);
      expect(calls.every((call) => call.action.sensitive)).toBe(true);
      for (const result of [forced, deleted]) {
        expect(result.kind).toBe("respond");
        if (result.kind !== "respond") continue;
        const text = Buffer.from(await result.response.arrayBuffer()).toString("latin1");
        expect(text).toContain("ng refs/heads/topic waiting for approval");
      }
    });
  }

  test("with Allow, force-pushing and deleting another branch go through", async () => {
    const { calls, decide } = policyDecider("allow");
    for (const name of ["forcePush", "deletion"]) {
      expect(await inspectCaptured(name, false, decide, "main")).toMatchObject({
        kind: "forward",
        requestId: null,
      });
    }
    expect(calls.map((call) => [call.title, call.action.sensitive])).toEqual([
      ["Force-push topic on acme/widgets", false],
      ["Delete topic on acme/widgets", false],
    ]);
  });

  test("with Ask first, force-pushing and deleting another branch ask", async () => {
    const { calls, decide } = policyDecider("ask");
    for (const name of ["forcePush", "deletion"]) {
      const result = await inspectCaptured(name, true, decide, "main");
      expect(result.kind).toBe("respond");
      if (result.kind !== "respond") continue;
      const text = Buffer.from(await result.response.arrayBuffer()).toString("latin1");
      expect(text).toContain("ng refs/heads/topic waiting for approval");
    }
    expect(calls).toHaveLength(2);
  });

  test("with Allow, force-pushing the default branch and deleting a tag still ask", async () => {
    const { calls, decide } = policyDecider("allow");
    const forced = await inspectCaptured("defaultForcePush", false, decide, "main");
    const tagDeleted = await inspectCaptured("tagDeletion", false, decide, "main");
    expect(calls.map((call) => [call.title, call.action.sensitive])).toEqual([
      ["Force-push main on acme/widgets", true],
      ["Delete tag v1 on acme/widgets", true],
    ]);
    for (const [result, ref] of [
      [forced, "refs/heads/main"],
      [tagDeleted, "refs/tags/v1"],
    ] as const) {
      expect(result.kind).toBe("respond");
      if (result.kind !== "respond") continue;
      const text = Buffer.from(await result.response.arrayBuffer()).toString("latin1");
      expect(text).toContain(`ng ${ref} waiting for approval`);
    }
    // A default branch spelled in another case is still the default branch.
    expect((await inspectCaptured("defaultForcePush", false, decide, "MAIN")).kind).toBe("respond");
  });

  test("the captured commands are the pushes that were made", async () => {
    const plainOf = (name: string) => {
      const sent = captured[name]!;
      return sent.gzip ? gunzipSync(sent.body) : sent.body;
    };
    const commandsOf = async (name: string) =>
      (await parseReceivePackRequest(plainOf(name)))!.commands;
    expect(await commandsOf("newBranch")).toEqual([
      { oldOid: ZERO_OID, newOid: branchTips.topic!, ref: "refs/heads/topic" },
    ]);
    expect((await commandsOf("fastForward"))[0]!.newOid).toBe(branchTips.main!);
    expect((await parseReceivePackRequest(plainOf("fastForward")))!.capabilities).toContain(
      "push-options",
    );
    expect((await commandsOf("deletion"))[0]!.newOid).toBe(ZERO_OID);
  });
});

describe("push approvals", () => {
  const inspect = (
    body: Uint8Array,
    decide: GatewayDecider,
    isAncestor: (base: string, head: string) => Promise<boolean | null> = async () => null,
    gzip = false,
  ) =>
    inspectPersonalGitHubPush({
      body: stream(gzip ? gzipSync(body) : body),
      gzip,
      repositoryFullName: "acme/widgets",
      identity,
      decide,
      isAncestor,
    });

  test("a new branch and a fast-forward push go through unchanged", async () => {
    const { calls, decide } = recordingDecider({ kind: "allow" });
    const created = await inspect(
      pushBody(
        [{ old: ZERO_OID, next: commits.feature!, ref: "refs/heads/new" }],
        [commits.feature!],
      ),
      decide,
    );
    expect(created.kind).toBe("forward");
    const body = pushBody(
      [{ old: commits.main!, next: commits.feature!, ref: "refs/heads/main" }],
      [commits.feature!, `^${commits.main!}`],
    );
    const forwarded = await inspect(body, decide, async () => {
      throw new Error("not needed");
    });
    expect(forwarded.kind).toBe("forward");
    if (forwarded.kind === "forward") {
      expect(Buffer.from(forwarded.body as Uint8Array).equals(body)).toBe(true);
    }
    expect(calls).toEqual([]);
  });

  test("a force push waits for approval with Git's own rejection", async () => {
    const { calls, decide } = recordingDecider({
      kind: "refuse",
      status: 403,
      waiting: true,
      message: "Waiting for approval: Force-push main on acme/widgets.",
    });
    const result = await inspect(
      pushBody(
        [{ old: commits.feature!, next: commits.rewritten!, ref: "refs/heads/main" }],
        [commits.rewritten!, `^${commits.base!}`],
      ),
      decide,
      async (base, head) => base === commits.base && head === commits.base,
    );
    expect(calls).toHaveLength(1);
    expect(calls[0]!.action).toMatchObject({
      kind: "write",
      sensitive: true,
      tools: ["ref_create"],
    });
    expect(calls[0]!.title).toBe("Force-push main on acme/widgets");
    expect(result.kind).toBe("respond");
    if (result.kind !== "respond") return;
    const text = Buffer.from(await result.response.arrayBuffer()).toString("latin1");
    expect(text).toContain("ng refs/heads/main waiting for approval");
    expect(text).toContain("GitHub gateway: Waiting for approval");
  });

  test("moving a branch to a commit GitHub has asks unless it is a fast-forward", async () => {
    const { calls, decide } = recordingDecider({ kind: "run", requestId: "request-1" });
    const backwards = await inspect(
      pushBody([{ old: commits.feature!, next: commits.main!, ref: "refs/heads/main" }], []),
      decide,
      async () => false,
    );
    expect(backwards).toMatchObject({ kind: "forward", requestId: "request-1" });
    expect(calls).toHaveLength(1);
    const forward = await inspect(
      pushBody([{ old: commits.main!, next: commits.feature!, ref: "refs/heads/main" }], []),
      decide,
      async () => true,
    );
    expect(forward).toMatchObject({ kind: "forward", requestId: null });
    expect(calls).toHaveLength(1);
  });

  test("a commit naming the old tip outside its parents is still a force push", async () => {
    const { calls, decide } = recordingDecider({ kind: "allow" });
    await inspect(
      pushBody(
        [{ old: commits.main!, next: commits.crafted!, ref: "refs/heads/main" }],
        [commits.crafted!, `^${commits.main!}`],
      ),
      decide,
      async () => false,
    );
    expect(calls.map((call) => call.title)).toEqual(["Force-push main on acme/widgets"]);
  });

  test("deleting a branch or tag asks, and the same push has the same digest", async () => {
    const { calls, decide } = recordingDecider({ kind: "allow" });
    const body = pushBody(
      [
        { old: commits.main!, next: ZERO_OID, ref: "refs/heads/old" },
        { old: commits.main!, next: ZERO_OID, ref: "refs/tags/v1" },
      ],
      [],
    );
    await inspect(body, decide);
    await inspect(body, decide, undefined, true);
    expect(calls).toHaveLength(2);
    expect(calls[0]!.title).toBe("Delete old, delete tag v1 on acme/widgets");
    expect(calls[0]!.digest).toBe(calls[1]!.digest);
  });
});

describe("pushes over the inspection limit", () => {
  const fakeOid = (seed: string) => createHash("sha1").update(seed).digest("hex");
  const objectHeader = (type: number, size: number) => {
    const bytes = [(type << 4) | (size & 0x0f)];
    let rest = Math.floor(size / 16);
    while (rest > 0) {
      bytes[bytes.length - 1]! |= 0x80;
      bytes.push(rest & 0x7f);
      rest = Math.floor(rest / 128);
    }
    return Buffer.from(bytes);
  };
  const packObject = (type: number, content: Buffer, level?: number) =>
    Buffer.concat([
      objectHeader(type, content.length),
      deflateSync(content, level === undefined ? {} : { level }),
    ]);
  const commitObject = (parent: string, message: string) => {
    const content = Buffer.from(
      `tree ${fakeOid("tree")}\nparent ${parent}\nauthor t <t@t> 0 +0000\n` +
        `committer t <t@t> 0 +0000\n\n${message}\n`,
    );
    const oid = createHash("sha1")
      .update(`commit ${content.length}\0`)
      .update(content)
      .digest("hex");
    return { oid, object: packObject(1, content) };
  };
  /** A push whose pack has a blob that runs past the inspection limit. */
  const largePush = (oldOid: string, objects: Buffer[], tip: string) => {
    const header = Buffer.alloc(12);
    header.write("PACK", 0, "latin1");
    header.writeUInt32BE(2, 4);
    header.writeUInt32BE(objects.length, 8);
    const pack = Buffer.concat([header, ...objects, Buffer.alloc(20)]);
    return Buffer.concat([
      pkt(`${oldOid} ${tip} refs/heads/topic\0report-status side-band-64k\n`),
      Buffer.from("0000"),
      pack,
    ]);
  };
  const largeBlob = () =>
    packObject(3, Buffer.alloc(PUSH_INSPECTION_MAX_BYTES + 1024 * 1024, 7), 0);
  const chunked = (bytes: Buffer): ReadableStream<Uint8Array> => {
    let offset = 0;
    return new ReadableStream({
      pull(controller) {
        if (offset >= bytes.length) {
          controller.close();
          return;
        }
        controller.enqueue(bytes.subarray(offset, offset + 1024 * 1024));
        offset += 1024 * 1024;
      },
    });
  };
  const inspectLarge = (body: Buffer, decide: GatewayDecider) =>
    inspectPersonalGitHubPush({
      body: chunked(body),
      gzip: false,
      repositoryFullName: "acme/widgets",
      identity,
      decide,
      // GitHub's compare does not know commits that are only in the push.
      isAncestor: async () => null,
    });

  test("a fast-forward goes through with the commits read before the cut", async () => {
    const oldTip = fakeOid("old tip");
    const tip = commitObject(oldTip, "tip");
    const body = largePush(oldTip, [tip.object, largeBlob()], tip.oid);
    expect(body.byteLength).toBeGreaterThan(PUSH_INSPECTION_MAX_BYTES);
    const { calls, decide } = recordingDecider({ kind: "allow" });
    const result = await inspectLarge(body, decide);
    expect(calls).toEqual([]);
    expect(result).toMatchObject({ kind: "forward", requestId: null });
    if (result.kind !== "forward") return;
    const forwarded = Buffer.from(await new Response(result.body as BodyInit).arrayBuffer());
    expect(forwarded.equals(body)).toBe(true);
  }, 60_000);

  test("a force push whose history continues past the cut asks", async () => {
    const oldTip = fakeOid("old tip");
    const middle = commitObject(oldTip, "middle");
    const tip = commitObject(middle.oid, "tip");
    const body = largePush(oldTip, [tip.object, largeBlob(), middle.object], tip.oid);
    const { calls, decide } = recordingDecider({
      kind: "refuse",
      status: 403,
      waiting: true,
      message: "Waiting for approval.",
    });
    const result = await inspectLarge(body, decide);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.title).toBe("Force-push topic on acme/widgets");
    expect(result.kind).toBe("respond");
  }, 60_000);
});

describe("pushes the gateway cannot read", () => {
  test("ask instead of going through unchecked", async () => {
    const { calls, decide } = recordingDecider({
      kind: "refuse",
      status: 403,
      waiting: true,
      message: "Waiting for approval: Push to acme/widgets.",
    });
    const result = await inspectPersonalGitHubPush({
      body: stream(Buffer.from("not a receive-pack request")),
      gzip: false,
      repositoryFullName: "acme/widgets",
      isAncestor: async () => null,
      identity,
      decide,
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.action).toMatchObject({ sensitive: true });
    expect(result.kind).toBe("respond");
    if (result.kind === "respond") {
      expect(result.response.status).toBe(200);
      const text = await result.response.text();
      expect(text.slice(4)).toStartWith("ERR GitHub gateway: Waiting for approval");
      expect(Number.parseInt(text.slice(0, 4), 16)).toBe(Buffer.byteLength(text));
    }
    const sideBand = await inspectPersonalGitHubPush({
      body: stream(Buffer.from("garbage report-status side-band-64k")),
      gzip: false,
      repositoryFullName: "acme/widgets",
      isAncestor: async () => null,
      identity,
      decide,
    });
    if (sideBand.kind === "respond") {
      expect((await sideBand.response.text()).slice(4)).toStartWith(
        "\u0003GitHub gateway: Waiting",
      );
    }
    // A compressed push it cannot inflate whole still answers on side-band.
    const compressed = gzipSync(
      pushBody(
        [{ old: commits.main!, next: commits.feature!, ref: "refs/heads/main" }],
        [commits.feature!, `^${commits.main!}`],
      ),
    );
    const truncated = await inspectPersonalGitHubPush({
      body: stream(compressed.subarray(0, compressed.byteLength - 12)),
      gzip: true,
      repositoryFullName: "acme/widgets",
      isAncestor: async () => null,
      identity,
      decide,
    });
    expect(truncated.kind).toBe("respond");
    if (truncated.kind === "respond") {
      expect((await truncated.response.text()).slice(4)).toStartWith(
        "\u0003GitHub gateway: Waiting",
      );
    }
  });

  test("a compressed push that inflates past the limit asks, without inflating it all", async () => {
    const { calls, decide } = recordingDecider({
      kind: "refuse",
      status: 403,
      waiting: true,
      message: "Waiting for approval: Push to acme/widgets.",
    });
    const head = pushBody(
      [{ old: commits.main!, next: commits.feature!, ref: "refs/heads/main" }],
      [commits.feature!, `^${commits.main!}`],
    );
    // About 256 KiB on the wire, 256 MiB once inflated.
    const body = gzipSync(Buffer.concat([head, Buffer.alloc(4 * PUSH_INSPECTION_MAX_BYTES)]));
    const result = await inspectPersonalGitHubPush({
      body: stream(body),
      gzip: true,
      repositoryFullName: "acme/widgets",
      isAncestor: async () => true,
      identity,
      decide,
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.action).toMatchObject({ sensitive: true });
    expect(calls[0]!.reviewArguments).toMatchObject({ bytes: body.byteLength });
    expect(result.kind).toBe("respond");
    if (result.kind === "respond")
      expect((await result.response.text()).slice(4)).toStartWith("\u0003GitHub gateway: Waiting");
  });

  test("a compressed push within the limit is read like a plain one", async () => {
    const { calls, decide } = recordingDecider({ kind: "allow" });
    const result = await inspectPersonalGitHubPush({
      body: stream(
        gzipSync(
          pushBody(
            [{ old: commits.main!, next: commits.feature!, ref: "refs/heads/main" }],
            [commits.feature!, `^${commits.main!}`],
          ),
        ),
      ),
      gzip: true,
      repositoryFullName: "acme/widgets",
      isAncestor: async () => true,
      identity,
      decide,
    });
    expect(result.kind).toBe("forward");
    expect(calls).toEqual([]);
  });

  test("a delta that declares a huge result is not allocated", () => {
    const varint = (value: number) => {
      const bytes: number[] = [];
      do {
        bytes.push((value % 128) | (value >= 128 ? 0x80 : 0));
        value = Math.floor(value / 128);
      } while (value > 0);
      return bytes;
    };
    const base = Buffer.from("tree");
    for (const declared of [2 ** 32, 2 ** 45])
      expect(
        applyDelta(base, Buffer.from([...varint(base.length), ...varint(declared)])),
      ).toBeNull();
  });

  test.each([
    ["commits", 1, 48, 6],
    ["files", 3, 63, 17],
  ])(
    "a pack of large compressible %s is read only up to a total",
    async (_name, type, mebibytes, repeats) => {
      const small = (name: string) =>
        Buffer.concat([
          Buffer.from([0x10]),
          deflateSync(Buffer.from(`tree ${"a".repeat(40)}\n\n${name}`)),
        ]);
      const large = Buffer.concat([
        Buffer.from([type << 4]),
        deflateSync(
          Buffer.concat([
            Buffer.from(`tree ${"a".repeat(40)}\n`),
            Buffer.alloc(mebibytes * 1024 * 1024),
          ]),
        ),
      ]);
      const read = async (count: number) => {
        const header = Buffer.alloc(12);
        header.write("PACK");
        header.writeUInt32BE(2, 4);
        header.writeUInt32BE(count + 2, 8);
        const objects = Array.from({ length: count }, () => large);
        const pack = await readPackCommits(
          Buffer.concat([header, small("first"), ...objects, small("last")]),
        );
        const oid = (name: string) => {
          const body = `tree ${"a".repeat(40)}\n\n${name}`;
          return createHash("sha1").update(`commit ${body.length}\0${body}`).digest("hex");
        };
        return { first: pack!.commits.has(oid("first")), last: pack!.commits.has(oid("last")) };
      };
      expect(await read(1)).toEqual({ first: true, last: true });
      expect(await read(repeats)).toEqual({ first: true, last: false });
    },
    60_000,
  );

  test("a flush with nothing to push goes on", async () => {
    const { calls, decide } = recordingDecider({ kind: "allow" });
    const result = await inspectPersonalGitHubPush({
      body: stream(Buffer.from("0000")),
      gzip: false,
      repositoryFullName: "acme/widgets",
      isAncestor: async () => null,
      identity,
      decide,
    });
    expect(result.kind).toBe("forward");
    expect(calls).toEqual([]);
  });

  const packOf = (count: number, objects: Buffer[]) => {
    const header = Buffer.alloc(12);
    header.write("PACK");
    header.writeUInt32BE(2, 4);
    header.writeUInt32BE(count, 8);
    return Buffer.concat([header, ...objects]);
  };
  const varint = (value: number) => {
    const bytes: number[] = [];
    do {
      bytes.push((value % 128) | (value >= 128 ? 0x80 : 0));
      value = Math.floor(value / 128);
    } while (value > 0);
    return bytes;
  };
  const commitObject = (body: Buffer) => Buffer.concat([Buffer.from([0x10]), deflateSync(body)]);
  const deltaObject = (base: Buffer, delta: Buffer) =>
    Buffer.concat([Buffer.from([0x70]), Buffer.from(commitOid(base), "hex"), deflateSync(delta)]);
  const commitOid = (body: Buffer) =>
    createHash("sha1").update(`commit ${body.length}\0`).update(body).digest("hex");
  /** Reads a pack while counting how often other work got a turn. */
  const readWithOtherWork = async (pack: Buffer) => {
    let turns = 0;
    const timer = setInterval(() => {
      turns += 1;
    }, 1);
    try {
      return { read: (await readPackCommits(pack))!, turns };
    } finally {
      clearInterval(timer);
    }
  };
  const lastCommit = Buffer.from(`tree ${"a".repeat(40)}\n\nlast`);

  test("deltas that fail count toward the total, and other work goes on meanwhile", async () => {
    const mebibyte = 1024 * 1024;
    const base = Buffer.concat([
      Buffer.from(`tree ${"a".repeat(40)}\n`),
      Buffer.alloc(16 * mebibyte),
    ]);
    // Declares 63 MB, copies most of it, then ends with an invalid instruction.
    const copy = [0xf0, 0xff, 0xff, 0xff];
    const failing = deltaObject(
      base,
      Buffer.from([...varint(base.length), ...varint(63 * mebibyte), ...copy, ...copy, ...copy, 0]),
    );
    const count = 60;
    const { read, turns } = await readWithOtherWork(
      packOf(count + 2, [
        commitObject(base),
        ...Array.from({ length: count }, () => failing),
        commitObject(lastCommit),
      ]),
    );
    expect(read.commits.has(commitOid(base))).toBe(true);
    expect(read.unresolvedDeltas).toBeLessThan(5);
    expect(read.commits.has(commitOid(lastCommit))).toBe(false);
    expect(turns).toBeGreaterThan(0);
  }, 60_000);

  test("many empty objects count toward the total, and other work goes on meanwhile", async () => {
    const empty = Buffer.concat([Buffer.from([0x30]), deflateSync(Buffer.alloc(0))]);
    const count = 270_000;
    const { read, turns } = await readWithOtherWork(
      packOf(count + 1, [Buffer.alloc(count * empty.length, empty), commitObject(lastCommit)]),
    );
    expect(read.commits.has(commitOid(lastCommit))).toBe(false);
    expect(turns).toBeGreaterThan(10);
  }, 60_000);

  test("a delta whose size never ends is refused", async () => {
    const base = Buffer.from(`tree ${"a".repeat(40)}\n\nbase`);
    const endless = Buffer.from([...varint(base.length), ...Buffer.alloc(400, 0x80), 0]);
    expect(applyDelta(base, endless)).toBeNull();
    const read = (await readPackCommits(
      packOf(3, [commitObject(base), deltaObject(base, endless), commitObject(lastCommit)]),
    ))!;
    expect(read.unresolvedDeltas).toBe(1);
    expect(read.commits.has(commitOid(lastCommit))).toBe(true);
  });

  test("the history read for many branches in one push is limited in all", async () => {
    // One long history, and many branches that each move to its tip.
    const start = "b".repeat(40);
    const bodies: Buffer[] = [];
    let parent = start;
    for (let index = 0; index < 60_000; index += 1) {
      const body = Buffer.from(`tree ${"a".repeat(40)}\nparent ${parent}\n\n${index}`);
      bodies.push(body);
      parent = commitOid(body);
    }
    const branches = 20;
    const lines = Array.from({ length: branches }, (_value, index) => {
      const line = `${start} ${parent} refs/heads/b${index}${index === 0 ? "\0report-status" : ""}\n`;
      return (line.length + 4).toString(16).padStart(4, "0") + line;
    });
    const { calls, decide } = recordingDecider({ kind: "allow" });
    await inspectPersonalGitHubPush({
      body: stream(
        Buffer.concat([
          Buffer.from(`${lines.join("")}0000`),
          packOf(bodies.length, bodies.map(commitObject)),
        ]),
      ),
      gzip: false,
      repositoryFullName: "acme/widgets",
      isAncestor: async () => false,
      identity,
      decide,
    });
    // Past the limit a branch is not known to be a fast-forward: the person decides.
    const asked = (calls[0]!.reviewArguments as { updates: { ref: string }[] }).updates;
    expect(asked.map((update) => update.ref)).toEqual(
      ["b16", "b17", "b18", "b19"].map((name) => `refs/heads/${name}`),
    );
  }, 60_000);

  test("every parent of a commit counts toward the total", async () => {
    const withParents = (index: number) =>
      Buffer.from(
        `tree ${"a".repeat(40)}\n${`parent ${"b".repeat(40)}\n`.repeat(1_300)}\n${index}`,
      );
    const many = Array.from({ length: 800 }, (_value, index) => withParents(index));
    const read = (await readPackCommits(
      packOf(many.length + 1, [...many.map(commitObject), commitObject(lastCommit)]),
    ))!;
    expect(read.commits.get(commitOid(many[0]!))).toHaveLength(1_300);
    expect(read.commits.has(commitOid(lastCommit))).toBe(false);
  }, 60_000);

  test("a history with many parents is walked to a limit while other work goes on", async () => {
    const names = Array.from({ length: 1_000 }, (_value, index) => `commit-${index}`);
    const history = new Map(names.map((name) => [name, [...names, `outside-${name}`]]));
    let turns = 0;
    const timer = setInterval(() => {
      turns += 1;
    }, 1);
    try {
      const whole = await packBoundary(history, names[0]!, "old");
      expect(whole.reachedOld).toBe(false);
      expect(whole.boundary).toHaveLength(1_000);
      expect(turns).toBeGreaterThan(0);
    } finally {
      clearInterval(timer);
    }
    const limited = await packBoundary(history, names[0]!, "old", { maxWork: 50_000 });
    expect(limited.work).toBeGreaterThanOrEqual(50_000);
    expect(limited.work).toBeLessThan(52_000);
  }, 60_000);

  test("pushes are read one at a time, people taking turns", async () => {
    const start = "b".repeat(40);
    const checked: string[] = [];
    const push = async (name: string, ownerSubjectId: string, blobs: number) => {
      const body = Buffer.from(`tree ${"a".repeat(40)}\nparent ${"c".repeat(40)}\n\n${name}`);
      const blob = Buffer.concat([
        Buffer.from([0x30]),
        deflateSync(Buffer.alloc(32 * 1024 * 1024)),
      ]);
      const line = `${start} ${commitOid(body)} refs/heads/${name}\0report-status\n`;
      await inspectPersonalGitHubPush({
        body: stream(
          Buffer.concat([
            pkt(line),
            Buffer.from("0000"),
            packOf(blobs + 1, [commitObject(body), ...Array.from({ length: blobs }, () => blob)]),
          ]),
        ),
        gzip: false,
        repositoryFullName: "acme/widgets",
        isAncestor: async () => {
          checked.push(name);
          return true;
        },
        identity: {
          ...identity,
          claims: { ...identity.claims, ownerSubjectId } as PersonalGitHubGitBrokerClaims,
        },
        decide: recordingDecider({ kind: "allow" }).decide,
      });
    };
    await Promise.all([
      push("large", "user:one", 12),
      push("small", "user:one", 0),
      push("other", "user:two", 0),
    ]);
    expect(checked).toEqual(["large", "other", "small"]);
  }, 60_000);

  test("a push reports when its wait starts, and is not read once its client left", async () => {
    const events: string[] = [];
    const inspect = (signal: AbortSignal) =>
      inspectPersonalGitHubPush({
        body: stream(Buffer.from("0000")),
        gzip: false,
        repositoryFullName: "acme/widgets",
        isAncestor: async () => true,
        identity,
        decide: recordingDecider({ kind: "allow" }).decide,
        turn: {
          signal,
          waiting: () => events.push("waiting"),
        },
      });
    expect((await inspect(new AbortController().signal)).kind).toBe("forward");
    expect(events).toEqual(["waiting"]);
    await expect(inspect(AbortSignal.abort(new Error("gone")))).rejects.toThrow("gone");
    expect(events).toEqual(["waiting", "waiting"]);
  });
});

describe("request digests", () => {
  test("ignore key order and differ by content", () => {
    expect(canonicalJson({ b: 1, a: [2, { d: 1, c: 2 }] })).toBe('{"a":[2,{"c":2,"d":1}],"b":1}');
    expect(requestDigest(["api", "POST", { a: 1, b: 2 }])).toBe(
      requestDigest(["api", "POST", { b: 2, a: 1 }]),
    );
    expect(requestDigest(["api", "POST", { a: 1 }])).not.toBe(
      requestDigest(["api", "POST", { a: 2 }]),
    );
  });
});
