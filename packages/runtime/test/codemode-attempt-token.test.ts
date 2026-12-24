import { afterEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import {
  codemodeTokenFileFromEnvironment,
  refreshCodemodeTokenFile,
  runCodemodeTokenSeedHook,
  withCodemodeTokenSession,
} from "../src/index";
import { hostShellSession } from "./isolated-git-home-fixture";

const CLIENT_MODULE = resolve(import.meta.dir, "../../codemode/src/environment.ts");
const STALE_CODE = "agent_attempt_caller_stale";

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()!();
});

/** A Codemode API that serves only the live attempt's bearer. */
function fakeCodemodeApi(bearers: Readonly<Record<string, string>>) {
  const state = { liveAttempt: "", seen: [] as string[] };
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(request) {
      const bearer = (request.headers.get("authorization") ?? "").replace(/^Bearer /u, "");
      state.seen.push(bearer);
      if (bearers[bearer] !== state.liveAttempt) {
        return Response.json(
          {
            error: {
              message: "The agent attempt that holds this credential is no longer live",
              details: { code: STALE_CODE },
            },
          },
          { status: 403 },
        );
      }
      return Response.json(
        { error: { message: "catalog not served by this fixture" } },
        {
          status: 500,
        },
      );
    },
  });
  cleanups.push(() => server.stop(true));
  return { state, url: `http://127.0.0.1:${server.port}/v1/workspaces/ws/codemode` };
}

/** Wait for the process to end, however long a busy runner takes to start it. */
async function waitForExitCode(path: string): Promise<string> {
  while (true) {
    if (existsSync(path)) {
      const content = readFileSync(path, "utf8");
      if (content.endsWith("\n")) return content.trim();
    }
    await Bun.sleep(20);
  }
}

describe("Codemode bearer files belong to the attempt that started a process", () => {
  test("a process started in attempt A is refused as a stale caller once a later attempt B runs", async () => {
    const home = mkdtempSync(join(tmpdir(), "opengeni-codemode-attempts-"));
    cleanups.push(() => rmSync(home, { recursive: true, force: true }));
    const manifestFile = join(home, ".opengeni", "codemode-token");
    const environment = { HOME: home, OPENGENI_CODEMODE_TOKEN_FILE: manifestFile };
    const chat = "shared-chat";
    const attemptAFile = codemodeTokenFileFromEnvironment(environment, {
      sessionId: chat,
      attemptId: "attempt-a",
    });
    const attemptBFile = codemodeTokenFileFromEnvironment(environment, {
      sessionId: chat,
      attemptId: "attempt-b",
    });
    const api = fakeCodemodeApi({
      ogd_attempt_a: "attempt-a",
      ogd_attempt_b: "attempt-b",
      ogd_attempt_b_renewed: "attempt-b",
    });
    const box = hostShellSession(home);

    // Attempt A seeds its file and starts a background poller.
    api.state.liveAttempt = "attempt-a";
    await runCodemodeTokenSeedHook(box as never, {
      environment,
      codemodeTokenSeed: "ogd_attempt_a",
      codemodeTokenFile: attemptAFile,
    });
    const go = join(home, "go");
    const result = join(home, "result.json");
    const poller = join(home, "poller.ts");
    const exitCode = join(home, "poller.exit");
    writeFileSync(
      poller,
      [
        `import { existsSync, writeFileSync } from "node:fs";`,
        `import { environmentCodemodeClient } from ${JSON.stringify(CLIENT_MODULE)};`,
        `while (!existsSync(${JSON.stringify(go)})) await Bun.sleep(20);`,
        `let outcome;`,
        `try {`,
        `  await environmentCodemodeClient().catalog();`,
        `  outcome = { ok: true };`,
        `} catch (error) {`,
        `  outcome = { ok: false, status: error.status, code: error.remoteCode ?? null };`,
        `}`,
        `writeFileSync(${JSON.stringify(result)}, JSON.stringify(outcome) + "\\n");`,
      ].join("\n"),
    );
    const attemptA = withCodemodeTokenSession(box, attemptAFile, api.url);
    await attemptA.exec({
      cmd: `(TMPDIR=${JSON.stringify(home)} nohup ${JSON.stringify(process.execPath)} ${JSON.stringify(poller)} > ${JSON.stringify(join(home, "poller.log"))} 2>&1; echo $? > ${JSON.stringify(exitCode)}) > /dev/null 2>&1 &`,
    });

    // Attempt A ends and a later turn starts in the same chat: attempt B seeds and
    // renews its own file while A's poller is still running.
    api.state.liveAttempt = "attempt-b";
    await runCodemodeTokenSeedHook(box as never, {
      environment,
      codemodeTokenSeed: "ogd_attempt_b",
      codemodeTokenFile: attemptBFile,
    });
    await refreshCodemodeTokenFile(box as never, "ogd_attempt_b_renewed", {
      tokenFile: attemptBFile,
      legacyTokenFile: manifestFile,
    });
    writeFileSync(go, "");

    expect({
      exitCode: await waitForExitCode(exitCode),
      log: readFileSync(join(home, "poller.log"), "utf8"),
    }).toEqual({ exitCode: "0", log: "" });
    const outcome = JSON.parse(readFileSync(result, "utf8"));
    expect(outcome).toEqual({ ok: false, status: 403, code: STALE_CODE });
    // The poller only ever presented A's own bearer, never B's.
    expect(api.state.seen).toEqual(["ogd_attempt_a"]);
    expect(readFileSync(attemptAFile, "utf8")).toBe("ogd_attempt_a");
    expect(readFileSync(attemptBFile, "utf8")).toBe("ogd_attempt_b_renewed");

    // A command B's attempt starts reads B's renewed bearer.
    const attemptB = withCodemodeTokenSession(box, attemptBFile, api.url);
    const fromB = await attemptB.exec({ cmd: 'cat "$OPENGENI_CODEMODE_TOKEN_FILE"' });
    expect(fromB.stdout).toBe("ogd_attempt_b_renewed");
  }, 120_000);

  test("one chat's attempts get distinct, stable, opaque files", () => {
    const environment = {
      OPENGENI_CODEMODE_TOKEN_FILE: "/tmp/opengeni-credentials/codemode-token",
    };
    const a = codemodeTokenFileFromEnvironment(environment, { sessionId: "chat", attemptId: "a" });
    expect(a).toBe(
      codemodeTokenFileFromEnvironment(environment, { sessionId: "chat", attemptId: "a" }),
    );
    expect(a).not.toBe(
      codemodeTokenFileFromEnvironment(environment, { sessionId: "chat", attemptId: "b" }),
    );
    expect(a).not.toBe(
      codemodeTokenFileFromEnvironment(environment, { sessionId: "other", attemptId: "a" }),
    );
    // The separator keeps (session, attempt) pairs unambiguous.
    expect(
      codemodeTokenFileFromEnvironment(environment, { sessionId: "ab", attemptId: "c" }),
    ).not.toBe(codemodeTokenFileFromEnvironment(environment, { sessionId: "a", attemptId: "bc" }));
    expect(a).toMatch(/^\/tmp\/opengeni-credentials\/codemode-tokens\/attempt-[0-9a-f]{64}$/u);
    expect(() =>
      codemodeTokenFileFromEnvironment(environment, { sessionId: "chat", attemptId: " a" }),
    ).toThrow("Codemode attempt id is invalid");
    expect(() =>
      codemodeTokenFileFromEnvironment(environment, { sessionId: "", attemptId: "a" }),
    ).toThrow("Codemode session id is invalid");
  });

  test("a seed removes other attempts' expired files and keeps everything else, including earlier-release chat files", async () => {
    const home = mkdtempSync(join(tmpdir(), "opengeni-codemode-expired-"));
    cleanups.push(() => rmSync(home, { recursive: true, force: true }));
    const manifestFile = join(home, ".opengeni", "codemode-token");
    const environment = { HOME: home, OPENGENI_CODEMODE_TOKEN_FILE: manifestFile };
    const tokens = join(home, ".opengeni", "codemode-tokens");
    mkdirSync(tokens, { recursive: true });
    const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60_000);
    const expired = join(tokens, `attempt-${"a".repeat(64)}`);
    const expiredTmp = join(tokens, `attempt-${"b".repeat(64)}.tmp.123`);
    const fresh = join(tokens, `attempt-${"c".repeat(64)}`);
    // An earlier release's per-chat file: its worker may replace it at any
    // moment during a rolling upgrade, so the sweep never selects it.
    const legacyChat = join(tokens, "d".repeat(64));
    const legacyChatTmp = join(tokens, `${"e".repeat(64)}.tmp.7`);
    const unrelated = join(tokens, "notes.txt");
    for (const [path, old] of [
      [expired, true],
      [expiredTmp, true],
      [fresh, false],
      [legacyChat, true],
      [legacyChatTmp, true],
      [unrelated, true],
    ] as const) {
      writeFileSync(path, "x", { mode: 0o600 });
      if (old) utimesSync(path, twoHoursAgo, twoHoursAgo);
    }
    const own = codemodeTokenFileFromEnvironment(environment, {
      sessionId: "chat",
      attemptId: "attempt-c",
    });
    await runCodemodeTokenSeedHook(hostShellSession(home) as never, {
      environment,
      codemodeTokenSeed: "ogd_current",
      codemodeTokenFile: own,
    });
    expect(readdirSync(tokens).sort()).toEqual(
      [
        `attempt-${"c".repeat(64)}`,
        "d".repeat(64),
        `${"e".repeat(64)}.tmp.7`,
        own.slice(tokens.length + 1),
        "notes.txt",
      ].sort(),
    );
    expect(readFileSync(own, "utf8")).toBe("ogd_current");
  });
});
