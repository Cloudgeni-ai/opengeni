import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  composeTransientExecEnvironments,
  createPersonalGitExecEnvironment,
  PERSONAL_GIT_UNAVAILABLE_ROUTE_ID,
  personalGitBrokerExecEnvironment,
  personalGitUnavailableExecEnvironment,
  personalGitUnavailableMessage,
} from "../src/activities/agent-turn/connected-machine-personal-git";
import type { GitCredentialBindingSeed } from "../src/activities/environment";

const ORIGIN = "https://api.example.test";
const ROUTE_A = `${ORIGIN}/v1/git/personal/${"a".repeat(43)}`;
const ROUTE_B = `${ORIGIN}/v1/git/personal/${"b".repeat(43)}`;
const SETUP_URL =
  "https://app.example.test/workspaces/w/plugins?open=integration%3Agithub&github=personal";

function binding(
  token: string,
  routes: Array<{ repositoryUri: string; brokerUri: string }>,
  expiresAt = new Date(Date.now() + 5 * 60_000).toISOString(),
): GitCredentialBindingSeed {
  return {
    credentialBindingId: `binding-${token}`,
    provider: "github",
    token,
    expiresAt,
    transport: { kind: "http_broker", repositories: routes },
    identity: { name: "octocat", email: "1+octocat@users.noreply.github.com" },
  };
}

const scratch = mkdtempSync(join(tmpdir(), "personal-git-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

/**
 * Real Git, as on a machine whose owner has their own credential helper: a
 * store holding a different password for both github.com and the broker host,
 * and (dotfiles-style) pushes to GitHub rewritten to SSH.
 */
function git(args: string[], env: Record<string, string>, input?: string, cwd?: string) {
  const home = mkdtempSync(join(scratch, "home-"));
  const store = join(home, "machine-credentials");
  writeFileSync(
    store,
    "https://owner:machine-github-secret@github.com\nhttps://owner:machine-broker-secret@api.example.test\n",
  );
  writeFileSync(
    join(home, ".gitconfig"),
    `[credential]\n\thelper = store --file=${store}\n[url "git@github.com:"]\n\tpushInsteadOf = https://github.com/\n`,
  );
  const result = Bun.spawnSync(["git", ...args], {
    // Outside any repository, so the checkout running the tests adds no config.
    cwd: cwd ?? scratch,
    env: {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      HOME: home,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_TERMINAL_PROMPT: "0",
      ...env,
    },
    ...(input !== undefined ? { stdin: new TextEncoder().encode(input) } : {}),
  });
  return {
    exitCode: result.exitCode,
    stdout: result.stdout.toString(),
    stderr: result.stderr.toString(),
  };
}

function hasPassValue(environment: Readonly<Record<string, string>>): boolean {
  return Object.keys(environment).some((name) => name.startsWith("OPENGENI_PERSONAL_GIT_PASS"));
}

/** The push URL Git uses for a clone whose origin is `remote`. */
function pushUrl(remote: string, env: Record<string, string>): string {
  const repository = mkdtempSync(join(scratch, "clone-"));
  expect(git(["init", "-q", repository], {}).exitCode).toBe(0);
  expect(git(["remote", "add", "origin", remote], {}, undefined, repository).exitCode).toBe(0);
  return git(["remote", "get-url", "--push", "origin"], env, undefined, repository).stdout.trim();
}

describe("Your GitHub for Git on a Connected Machine", () => {
  const environment = personalGitBrokerExecEnvironment([
    binding("pass-A", [
      { repositoryUri: "https://github.com/octocat/private", brokerUri: ROUTE_A },
    ]),
  ]);

  test("the person's repository, in both spellings, goes to its broker route", () => {
    for (const remote of [
      "https://github.com/octocat/private",
      "https://github.com/octocat/private.git",
    ]) {
      expect(git(["ls-remote", "--get-url", remote], environment).stdout.trim()).toBe(ROUTE_A);
    }
  });

  test("sibling and other repositories keep the machine's own remotes", () => {
    for (const remote of [
      "https://github.com/octocat/private-ops",
      "https://github.com/octocat/private.github.io",
      "https://github.com/octocat/privateer",
      "https://github.com/acme/web",
    ]) {
      expect(git(["ls-remote", "--get-url", remote], environment).stdout.trim()).toBe(remote);
    }
  });

  test("pushes go to the broker too, even when the machine rewrites GitHub pushes to SSH", () => {
    expect(pushUrl("https://github.com/octocat/private", environment)).toBe(ROUTE_A);
    expect(pushUrl("https://github.com/octocat/private.git", environment)).toBe(ROUTE_A);
    // Without this chat's values the machine's own push rewrite applies.
    expect(pushUrl("https://github.com/octocat/private", {})).toBe(
      "git@github.com:octocat/private",
    );
    // A sibling is never sent to a broker route.
    expect(pushUrl("https://github.com/octocat/private-ops", environment)).not.toContain(ORIGIN);
  });

  test("the person's commit identity rides the command's environment, not Git config", () => {
    expect(environment.OPENGENI_PERSONAL_GIT_NAME).toBe("octocat");
    expect(environment.OPENGENI_PERSONAL_GIT_EMAIL).toBe("1+octocat@users.noreply.github.com");
    expect(git(["config", "--get", "user.email"], environment, undefined, scratch).stdout).toBe("");
  });

  test("Git before 2.31 (no GIT_CONFIG_COUNT) still routes and authenticates through the broker", () => {
    const legacy = Object.fromEntries(
      Object.entries(environment).filter(
        ([name]) => !/^GIT_CONFIG_(?:COUNT|KEY_|VALUE_)/u.test(name),
      ),
    );
    expect(legacy.GIT_CONFIG_PARAMETERS).toBeTruthy();
    expect(
      git(
        ["ls-remote", "--get-url", "https://github.com/octocat/private.git"],
        legacy,
      ).stdout.trim(),
    ).toBe(ROUTE_A);
    expect(pushUrl("https://github.com/octocat/private", legacy)).toBe(ROUTE_A);
    const filled = git(["credential", "fill"], legacy, `url=${ROUTE_A}\n\n`);
    expect(filled.stdout).toContain("password=pass-A\n");
    expect(filled.stdout).not.toContain("machine-broker-secret");
    // GIT_CONFIG_PARAMETERS is one variable: it holds no sibling rules, so it stays small.
    expect(legacy.GIT_CONFIG_PARAMETERS!.length).toBeLessThan(4_096);
  });

  test("a pass the broker refuses (expired during a long command) tells the agent what to do", () => {
    // Git sends `erase` to the helper after the broker answers 401 to the pass.
    const rejected = git(
      ["credential", "reject"],
      environment,
      `url=${ROUTE_A}\nusername=x-access-token\npassword=pass-A\n\n`,
    );
    expect(rejected.stderr).toContain("were refused");
    expect(rejected.stderr).toContain("run the git command again on its own");
  });

  test("routes use the origin the machine reaches, not the one the worker minted for sandboxes", () => {
    const local = personalGitBrokerExecEnvironment(
      [
        binding("pass-A", [
          {
            repositoryUri: "https://github.com/octocat/private",
            brokerUri: `http://host.docker.internal:8080/v1/git/personal/${"a".repeat(43)}`,
          },
        ]),
      ],
      ORIGIN,
    );
    expect(
      git(["ls-remote", "--get-url", "https://github.com/octocat/private"], local).stdout.trim(),
    ).toBe(ROUTE_A);
    expect(git(["credential", "fill"], local, `url=${ROUTE_A}\n\n`).stdout).toContain(
      "password=pass-A\n",
    );
  });

  test("Git gets the pass only from the command's environment, never the machine's helpers", () => {
    const filled = git(["credential", "fill"], environment, `url=${ROUTE_A}\n\n`);
    expect(filled.exitCode).toBe(0);
    expect(filled.stdout).toContain("username=x-access-token\n");
    expect(filled.stdout).toContain("password=pass-A\n");
    expect(filled.stdout).not.toContain("machine-broker-secret");
    // The pass rides an environment variable; no Git config value holds it.
    expect(
      Object.entries(environment).filter(
        ([name, value]) => name.startsWith("GIT_CONFIG_") && value.includes("pass-A"),
      ),
    ).toEqual([]);
    // The machine's own credentials still serve its other remotes.
    const other = git(["credential", "fill"], environment, "url=https://github.com/acme/web\n\n");
    expect(other.stdout).toContain("password=machine-github-secret");
  });

  test("several bindings each answer only for their own routes", () => {
    const two = personalGitBrokerExecEnvironment([
      binding("pass-A", [
        { repositoryUri: "https://github.com/octocat/private", brokerUri: ROUTE_A },
      ]),
      binding("pass-B", [{ repositoryUri: "https://github.com/hubot/notes", brokerUri: ROUTE_B }]),
    ]);
    expect(git(["credential", "fill"], two, `url=${ROUTE_A}\n\n`).stdout).toContain(
      "password=pass-A\n",
    );
    expect(git(["credential", "fill"], two, `url=${ROUTE_B}\n\n`).stdout).toContain(
      "password=pass-B\n",
    );
    expect(
      git(["ls-remote", "--get-url", "https://github.com/hubot/notes.git"], two).stdout.trim(),
    ).toBe(ROUTE_B);
  });

  test("without a broker binding the environment is empty", () => {
    expect(personalGitBrokerExecEnvironment([])).toEqual({});
    expect(
      personalGitBrokerExecEnvironment([
        { credentialBindingId: "app", provider: "github", token: "app-token" },
      ]),
    ).toEqual({});
  });

  test("when the identity is unavailable Git stops with the reason and the connect link", () => {
    const message = personalGitUnavailableMessage(
      new Error("personal GitHub Git connection is unavailable"),
      SETUP_URL,
    );
    const unavailable = personalGitUnavailableExecEnvironment({
      repositoryUris: ["https://github.com/octocat/private"],
      brokerOrigin: ORIGIN,
      message,
    });
    const target = `${ORIGIN}/v1/git/personal/${PERSONAL_GIT_UNAVAILABLE_ROUTE_ID}`;
    expect(PERSONAL_GIT_UNAVAILABLE_ROUTE_ID).toMatch(/^[A-Za-z0-9_-]{43}$/u);
    expect(
      git(
        ["ls-remote", "--get-url", "https://github.com/octocat/private.git"],
        unavailable,
      ).stdout.trim(),
    ).toBe(target);
    const filled = git(["credential", "fill"], unavailable, `url=${target}\n\n`);
    expect(filled.exitCode).not.toBe(0);
    expect(filled.stdout).not.toContain("password=");
    expect(filled.stderr).toContain("the person’s GitHub connection needs to be reconnected");
    expect(filled.stderr).toContain(SETUP_URL);
    expect(filled.stderr).toContain("does not fall back to another GitHub identity");
    // Other repositories are untouched.
    expect(
      git(["ls-remote", "--get-url", "https://github.com/acme/web"], unavailable).stdout.trim(),
    ).toBe("https://github.com/acme/web");
    // Pushes stop the same way rather than going over the machine's SSH.
    expect(pushUrl("https://github.com/octocat/private", unavailable)).toBe(target);
  });

  test("the message says what fixes it, with the link only where connecting helps", () => {
    const cases: Array<[string, string, boolean]> = [
      [
        "personal GitHub Git connection is unavailable",
        "the person’s GitHub connection needs to be reconnected",
        true,
      ],
      [
        "personal GitHub Git request does not match the accepted repository set",
        "this repository is no longer one this chat may use as the person",
        true,
      ],
      [
        "personal GitHub Git delegation is unavailable",
        "this chat was not given the person’s Your GitHub access",
        false,
      ],
      ["personal GitHub Git credential authority is no longer current", "retry the command", false],
      [
        "personal GitHub Git broker configuration is unavailable",
        "Your GitHub is not available on this deployment",
        false,
      ],
    ];
    for (const [error, reason, link] of cases) {
      const message = personalGitUnavailableMessage(new Error(error), SETUP_URL);
      expect(message).toContain(reason);
      expect(message.includes(SETUP_URL)).toBe(link);
    }
  });

  test("a hostile message can't escape the helper's quoting", () => {
    const unavailable = personalGitUnavailableExecEnvironment({
      repositoryUris: ["https://github.com/octocat/private"],
      brokerOrigin: ORIGIN,
      message: "x'; touch /tmp/pwned; echo '\nnext",
    });
    const target = `${ORIGIN}/v1/git/personal/${PERSONAL_GIT_UNAVAILABLE_ROUTE_ID}`;
    const helper = git(["config", "--get-all", `credential.${target}.helper`], unavailable).stdout;
    expect(helper).toContain("'x’; touch /tmp/pwned; echo ’ next'");
    const filled = git(["credential", "fill"], unavailable, `url=${target}\n\n`);
    expect(filled.stderr).toContain("x’; touch /tmp/pwned; echo ’ next");
  });
});

describe("the per-command provider", () => {
  const routes = [{ repositoryUri: "https://github.com/octocat/private", brokerUri: ROUTE_A }];

  test("mints once for concurrent commands, reuses the pass, and re-mints before it expires", async () => {
    let clock = 1_000_000;
    let mints = 0;
    let release: (() => void) | undefined;
    const provider = createPersonalGitExecEnvironment({
      mint: async () => {
        mints += 1;
        if (mints > 1) await new Promise<void>((resolve) => (release = resolve));
        else await new Promise((resolve) => setTimeout(resolve, 5));
        return [binding(`pass-${mints}`, routes, new Date(clock + 5 * 60_000).toISOString())];
      },
      repositoryUris: ["https://github.com/octocat/private"],
      brokerOrigin: ORIGIN,
      setupUrl: SETUP_URL,
      now: () => clock,
    });
    const [first, second] = await Promise.all([provider(), provider()]);
    expect(mints).toBe(1);
    expect(first.OPENGENI_PERSONAL_GIT_PASS_0).toBe("pass-1");
    expect(second).toBe(first);
    clock += 60_000;
    expect((await provider()).OPENGENI_PERSONAL_GIT_PASS_0).toBe("pass-1");
    clock += 70_000; // under three minutes left: refresh in the background, don't wait
    expect((await provider()).OPENGENI_PERSONAL_GIT_PASS_0).toBe("pass-1");
    expect((await provider()).OPENGENI_PERSONAL_GIT_PASS_0).toBe("pass-1");
    expect(mints).toBe(2);
    release!();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect((await provider()).OPENGENI_PERSONAL_GIT_PASS_0).toBe("pass-2");
    expect(mints).toBe(2);
    // Under a minute left with no fresher pass: the command waits for one.
    clock += 4 * 60_000 + 10_000;
    const waiting = provider();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(mints).toBe(3);
    release!();
    expect((await waiting).OPENGENI_PERSONAL_GIT_PASS_0).toBe("pass-3");
  });

  test("a failed mint yields the unavailable environment, never an error", async () => {
    const errors: unknown[] = [];
    const provider = createPersonalGitExecEnvironment({
      mint: async () => {
        throw new Error("personal GitHub repository authority changed");
      },
      repositoryUris: ["https://github.com/octocat/private"],
      brokerOrigin: ORIGIN,
      setupUrl: SETUP_URL,
      onError: (error) => errors.push(error),
    });
    const environment = await provider();
    expect(errors).toHaveLength(1);
    expect(
      Object.keys(environment).some((name) => name.startsWith("OPENGENI_PERSONAL_GIT_PASS")),
    ).toBe(false);
    expect(Object.values(environment).join("\n")).toContain(PERSONAL_GIT_UNAVAILABLE_ROUTE_ID);
    expect(Object.values(environment).join("\n")).toContain(
      "this repository is no longer one this chat may use as the person",
    );
    // Without a broker origin Git still stops, on a host that never resolves.
    const bare = createPersonalGitExecEnvironment({
      mint: async () => {
        throw new Error("boom");
      },
      repositoryUris: ["https://github.com/octocat/private"],
      brokerOrigin: null,
      setupUrl: null,
    });
    expect(
      git(["ls-remote", "--get-url", "https://github.com/octocat/private"], await bare()).stdout,
    ).toContain(".invalid/v1/git/personal/");
  });

  test("a repository detached during the turn stops Git instead of using the machine's credentials", async () => {
    const accepted = ["https://github.com/octocat/private", "https://github.com/hubot/notes"];
    const target = `${ORIGIN}/v1/git/personal/${PERSONAL_GIT_UNAVAILABLE_ROUTE_ID}`;
    // One of the two is still attached and minted.
    const one = await createPersonalGitExecEnvironment({
      mint: async () => [binding("pass-A", routes)],
      repositoryUris: accepted,
      brokerOrigin: ORIGIN,
      setupUrl: SETUP_URL,
    })();
    expect(
      git(["ls-remote", "--get-url", "https://github.com/octocat/private"], one).stdout.trim(),
    ).toBe(ROUTE_A);
    expect(
      git(["ls-remote", "--get-url", "https://github.com/hubot/notes"], one).stdout.trim(),
    ).toBe(target);
    expect(pushUrl("https://github.com/hubot/notes", one)).toBe(target);
    expect(git(["credential", "fill"], one, `url=${ROUTE_A}\n\n`).stdout).toContain(
      "password=pass-A\n",
    );
    const denied = git(["credential", "fill"], one, `url=${target}\n\n`);
    expect(denied.exitCode).not.toBe(0);
    expect(denied.stderr).toContain("no longer one this chat may use as the person");
    // None left: every accepted repository stops.
    const none = await createPersonalGitExecEnvironment({
      mint: async () => [],
      repositoryUris: accepted,
      brokerOrigin: ORIGIN,
      setupUrl: SETUP_URL,
    })();
    for (const remote of accepted) {
      expect(git(["ls-remote", "--get-url", remote], none).stdout.trim()).toBe(target);
    }
  });

  test("without an origin the machine can reach, nothing is minted and Git stops", async () => {
    let mints = 0;
    const environment = await createPersonalGitExecEnvironment({
      mint: async () => {
        mints += 1;
        return [binding("pass-A", routes)];
      },
      repositoryUris: ["https://github.com/octocat/private"],
      brokerOrigin: null,
      setupUrl: SETUP_URL,
    })();
    expect(mints).toBe(0);
    expect(JSON.stringify(environment)).not.toContain("pass-A");
    expect(
      git(["ls-remote", "--get-url", "https://github.com/octocat/private"], environment).stdout,
    ).toContain(".invalid/v1/git/personal/");
  });

  test("a failed refresh keeps a pass that still has time left, then waits for a fresh mint", async () => {
    let clock = 1_000_000;
    let mints = 0;
    const provider = createPersonalGitExecEnvironment({
      mint: async () => {
        mints += 1;
        if (mints === 2) throw new Error("personal GitHub Git connection is unavailable");
        return [binding(`pass-${mints}`, routes, new Date(clock + 5 * 60_000).toISOString())];
      },
      repositoryUris: ["https://github.com/octocat/private"],
      brokerOrigin: ORIGIN,
      setupUrl: SETUP_URL,
      now: () => clock,
    });
    expect((await provider()).OPENGENI_PERSONAL_GIT_PASS_0).toBe("pass-1");
    clock += 130_000; // refresh due; the background refresh fails
    expect((await provider()).OPENGENI_PERSONAL_GIT_PASS_0).toBe("pass-1");
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(mints).toBe(2);
    expect((await provider()).OPENGENI_PERSONAL_GIT_PASS_0).toBe("pass-1");
    clock += 60_000; // under two minutes left: wait for a fresh pass
    expect((await provider()).OPENGENI_PERSONAL_GIT_PASS_0).toBe("pass-3");
  });

  test("many repositories never put one environment string past the kernel's limit", () => {
    const many = Array.from({ length: 150 }, (_, index) => ({
      repositoryUri: `https://github.com/octocat/repository-${index}`,
      brokerUri: `${ORIGIN}/v1/git/personal/${String(index).padStart(43, "x")}`,
    }));
    const environment = personalGitBrokerExecEnvironment([binding("pass-A", many)]);
    for (const [name, value] of Object.entries(environment)) {
      expect(Buffer.byteLength(`${name}=${value}`)).toBeLessThan(128 * 1024);
    }
    const started = Bun.spawnSync(["sh", "-c", "true"], {
      env: { PATH: process.env.PATH ?? "/usr/bin:/bin", ...environment },
    });
    expect(started.exitCode).toBe(0);
    expect(
      git(
        ["ls-remote", "--get-url", "https://github.com/octocat/repository-149"],
        environment,
      ).stdout.trim(),
    ).toBe(many[149]!.brokerUri);
  });

  test("following the prompt, commits in the clone are authored by the person", () => {
    const environment = personalGitBrokerExecEnvironment([binding("pass-A", routes)]);
    const repository = mkdtempSync(join(scratch, "commit-"));
    expect(git(["init", "-q", repository], {}).exitCode).toBe(0);
    const home = mkdtempSync(join(scratch, "owner-"));
    writeFileSync(
      join(home, ".gitconfig"),
      "[user]\n\tname = Machine Owner\n\temail = owner@example.test\n",
    );
    const run = (script: string) =>
      Bun.spawnSync(["sh", "-c", script], {
        cwd: repository,
        env: {
          PATH: process.env.PATH ?? "/usr/bin:/bin",
          HOME: home,
          GIT_CONFIG_NOSYSTEM: "1",
          ...environment,
        },
      });
    expect(
      run(
        'git -c user.name="$OPENGENI_PERSONAL_GIT_NAME" -c user.email="$OPENGENI_PERSONAL_GIT_EMAIL" commit -q --allow-empty -m change',
      ).exitCode,
    ).toBe(0);
    expect(run("git log -1 --format=%an/%ae/%cn/%ce").stdout.toString().trim()).toBe(
      "octocat/1+octocat@users.noreply.github.com/octocat/1+octocat@users.noreply.github.com",
    );
    // Nothing was written to the clone's config, which other worktrees share.
    expect(run("git config --local --get user.email").stdout.toString()).toBe("");
  });

  test("a stalled mint times out to the unavailable environment", async () => {
    const provider = createPersonalGitExecEnvironment({
      mint: () => new Promise(() => undefined),
      repositoryUris: ["https://github.com/octocat/private"],
      brokerOrigin: ORIGIN,
      setupUrl: null,
      timeoutMs: 10,
    });
    expect(Object.values(await provider()).join("\n")).toContain(
      "the person’s GitHub credentials could not be prepared",
    );
  });

  test("a mint that outlives its timeout is joined by the recheck, not repeated", async () => {
    let clock = 1_000_000;
    let mints = 0;
    const provider = createPersonalGitExecEnvironment({
      mint: () => {
        mints += 1;
        return new Promise(() => undefined);
      },
      repositoryUris: ["https://github.com/octocat/private"],
      brokerOrigin: ORIGIN,
      setupUrl: null,
      now: () => clock,
      timeoutMs: 10,
    });
    expect(hasPassValue(await provider())).toBe(false);
    clock += 11_000;
    expect(hasPassValue(await provider())).toBe(false);
    clock += 11_000;
    expect(hasPassValue(await provider())).toBe(false);
    expect(mints).toBe(1);
  });

  test("a quick failure is rechecked in line; a slow one never holds later commands", async () => {
    let clock = 1_000_000;
    let mints = 0;
    let slow = false;
    let healthy = false;
    let stalled = false;
    const provider = createPersonalGitExecEnvironment({
      mint: async () => {
        mints += 1;
        if (stalled) return await new Promise<never>(() => undefined);
        if (slow) clock += 15_000; // the mint took as long as the timeout
        if (!healthy) throw new Error("personal GitHub Git connection is unavailable");
        return [binding(`pass-${mints}`, routes, new Date(clock + 5 * 60_000).toISOString())];
      },
      repositoryUris: ["https://github.com/octocat/private"],
      brokerOrigin: ORIGIN,
      setupUrl: SETUP_URL,
      now: () => clock,
      timeoutMs: 60_000,
    });
    expect(hasPassValue(await provider())).toBe(false);
    // Quick failure: after the recheck window the next command waits for it,
    // so retrying after connecting works on the first try.
    healthy = true;
    clock += 11_000;
    expect((await provider()).OPENGENI_PERSONAL_GIT_PASS_0).toBe("pass-2");

    // Slow failure: later commands get the cached reason at once while the
    // recheck runs in the background.
    healthy = false;
    slow = true;
    clock += 5 * 60_000;
    expect(hasPassValue(await provider())).toBe(false);
    expect(mints).toBe(3);
    stalled = true;
    clock += 11_000;
    const served = await Promise.race([
      provider(),
      new Promise<"waited">((resolve) => setTimeout(() => resolve("waited"), 20)),
    ]);
    expect(served).not.toBe("waited");
    expect(hasPassValue(served as Readonly<Record<string, string>>)).toBe(false);
    expect(mints).toBe(4);
  });

  test("two chats on one machine each carry only their own person's pass", async () => {
    const chat = (pass: string) =>
      createPersonalGitExecEnvironment({
        mint: async () => [binding(pass, routes)],
        repositoryUris: ["https://github.com/octocat/private"],
        brokerOrigin: ORIGIN,
        setupUrl: null,
      });
    const [bendik, jorgen] = await Promise.all([chat("pass-bendik")(), chat("pass-jorgen")()]);
    expect(bendik.OPENGENI_PERSONAL_GIT_PASS_0).toBe("pass-bendik");
    expect(jorgen.OPENGENI_PERSONAL_GIT_PASS_0).toBe("pass-jorgen");
    expect(JSON.stringify(bendik)).not.toContain("pass-jorgen");
  });

  test("composition keeps the Codemode values and adds the Git config", async () => {
    const composed = composeTransientExecEnvironments(
      () => ({ OPENGENI_CODEMODE_TOKEN: "codemode" }),
      async () => personalGitBrokerExecEnvironment([binding("pass-A", routes)]),
      async () => {
        throw new Error("never fails the command");
      },
    )!;
    const environment = await composed();
    expect(environment.OPENGENI_CODEMODE_TOKEN).toBe("codemode");
    expect(environment.OPENGENI_PERSONAL_GIT_PASS_0).toBe("pass-A");
    expect(Number(environment.GIT_CONFIG_COUNT)).toBeGreaterThan(2);
    expect(composeTransientExecEnvironments(undefined)).toBeUndefined();
  });
});
