// The platform's credential files (Git tokens, the Codemode bearer) live
// outside the workspace. These tests run the generated shell in a real `sh`
// against an isolated temporary HOME (the workspace) and a temporary stand-in
// for the private credential directory: the fixed /tmp path in every command
// is rewritten to it, so nothing here touches the host's /tmp or HOME.

import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { getSettings, stableSandboxEnvironmentForRun } from "@opengeni/config";

import {
  codemodeTokenSeedCommand,
  gitProviderTokenRefreshCommand,
  repositoryCloneCommand,
} from "../src/index";
import { gitSessionEnvironmentLines, gitSessionKey } from "../src/sandbox/git-session";
import {
  platformCredentialSelectionLine,
  SANDBOX_PLATFORM_CREDENTIALS_DIR,
} from "../src/sandbox/platform-credentials";
import { isolatedGitEnvironment } from "./isolated-git-home-fixture";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

type Box = {
  root: string;
  /** HOME, and the directory commands run in: the workspace. */
  home: string;
  /** Stand-in for SANDBOX_PLATFORM_CREDENTIALS_DIR. */
  credentials: string;
  legacy: string;
};

function box(): Box {
  const root = mkdtempSync(join(tmpdir(), "opengeni-platform-credentials-"));
  roots.push(root);
  const home = join(root, "workspace");
  mkdirSync(home, { recursive: true });
  return {
    root,
    home,
    credentials: join(root, "private", "opengeni-credentials"),
    legacy: join(home, ".opengeni"),
  };
}

function inCredentials(target: Box, command: string): string {
  return command.replaceAll(SANDBOX_PLATFORM_CREDENTIALS_DIR, target.credentials);
}

/** The variables a box created before this change has in its manifest. */
function oldBoxEnvironment(target: Box): Record<string, string> {
  return {
    OPENGENI_GIT_CREDENTIALS_DIR: join(target.legacy, "git-credentials"),
    OPENGENI_GIT_TOKEN_FILE: join(target.legacy, "git-token"),
    OPENGENI_GIT_CLI_WRAPPER_DIR: join(target.legacy, "bin"),
    GIT_ASKPASS: join(target.legacy, "askpass"),
  };
}

/** The variables a box created after this change has in its manifest. */
function newBoxEnvironment(target: Box): Record<string, string> {
  return {
    OPENGENI_GIT_CREDENTIALS_DIR: join(target.credentials, "git-credentials"),
    OPENGENI_GIT_TOKEN_FILE: join(target.credentials, "git-token"),
  };
}

function run(
  target: Box,
  command: string,
  env: Record<string, string | undefined> = {},
  options: { cwd?: string } = {},
) {
  return spawnSync("sh", ["-c", inCredentials(target, command)], {
    cwd: options.cwd ?? target.home,
    env: isolatedGitEnvironment({ HOME: target.home, ...env }, { sandboxGitProvisioning: true }),
    encoding: "utf8",
  });
}

function write(path: string, content: string): void {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, content);
}

const CHAT_KEY = gitSessionKey("chat-1");
const BINDING_HASH = "b".repeat(32);
const CODEMODE_HASH = "c".repeat(64);

/** The credential files an earlier release left in the workspace, plus files
 *  a person put next to them. */
function plantLegacyState(target: Box): void {
  const credentials = join(target.legacy, "git-credentials");
  write(join(target.legacy, "git-token"), "ghs-legacy");
  write(join(credentials, "github-token"), "ghs-legacy");
  write(join(credentials, "gitlab-token"), "glpat-legacy");
  write(join(credentials, `${BINDING_HASH}-token`), "binding-legacy");
  write(join(credentials, "helper"), "#!/bin/sh\n");
  write(join(credentials, "baked-git-identity"), "Bot\n");
  const chat = join(credentials, "sessions", CHAT_KEY);
  write(join(chat, `${BINDING_HASH}-token`), "pass-legacy");
  write(join(chat, "helper"), "#!/bin/sh\n");
  write(join(chat, "http-broker.gitconfig"), "[url]\n");
  write(join(chat, "cli-wrapper.sh"), "provider=\n");
  write(join(chat, `${BINDING_HASH}-token.tmp.42`), "pass-legacy");
  symlinkSync(CHAT_KEY, join(credentials, "sessions", "latest"));
  write(join(target.legacy, "codemode-token"), "ogd_legacy");
  write(join(target.legacy, "codemode-tokens", CODEMODE_HASH), "ogd_legacy_chat");
  // Not credential files: these stay.
  write(join(credentials, "notes.txt"), "mine");
  write(join(chat, "mine.txt"), "mine");
  write(join(target.legacy, "codemode-tokens", "mine.txt"), "mine");
  write(join(target.legacy, "askpass"), "#!/bin/sh\n");
}

/** The earlier release's Git token files. */
function legacyCredentialFiles(target: Box): string[] {
  const credentials = join(target.legacy, "git-credentials");
  const chat = join(credentials, "sessions", CHAT_KEY);
  return [
    join(target.legacy, "git-token"),
    join(credentials, "github-token"),
    join(credentials, "gitlab-token"),
    join(credentials, `${BINDING_HASH}-token`),
    join(chat, `${BINDING_HASH}-token`),
    join(chat, `${BINDING_HASH}-token.tmp.42`),
  ];
}

/** Files of the earlier release there that hold no credential. */
function legacyNonCredentialFiles(target: Box): string[] {
  const credentials = join(target.legacy, "git-credentials");
  const chat = join(credentials, "sessions", CHAT_KEY);
  return [
    join(credentials, "helper"),
    join(credentials, "baked-git-identity"),
    join(credentials, "sessions", "latest"),
    join(chat, "helper"),
    join(chat, "http-broker.gitconfig"),
    join(chat, "cli-wrapper.sh"),
    join(target.legacy, "askpass"),
  ];
}

function exists(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
}

/** Every regular file under `directory` whose content contains `secret`. */
function filesContaining(directory: string, secret: string): string[] {
  const found: string[] = [];
  const walk = (current: string) => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const path = join(current, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (entry.isFile() && readFileSync(path, "utf8").includes(secret)) found.push(path);
    }
  };
  walk(directory);
  return found;
}

function mode(path: string): number {
  return statSync(path).mode & 0o777;
}

describe("platform credential directory", () => {
  test("the manifest names it on managed boxes, and Connected Machines get no credential paths", () => {
    const settings = getSettings();
    const docker = stableSandboxEnvironmentForRun({ ...settings, sandboxBackend: "docker" });
    expect(docker.OPENGENI_GIT_CREDENTIALS_DIR).toBe(
      `${SANDBOX_PLATFORM_CREDENTIALS_DIR}/git-credentials`,
    );
    expect(docker.OPENGENI_GIT_TOKEN_FILE).toBe(`${SANDBOX_PLATFORM_CREDENTIALS_DIR}/git-token`);
    // The wrappers hold no secret and stay where PATH has always found them.
    expect(docker.OPENGENI_GIT_CLI_WRAPPER_DIR).toBe("/workspace/.opengeni/bin");
    expect(SANDBOX_PLATFORM_CREDENTIALS_DIR.startsWith("/workspace")).toBe(false);
    const machine = stableSandboxEnvironmentForRun({
      ...settings,
      sandboxBackend: "selfhosted",
      firstPartyDelegationSecret: "secret",
    } as typeof settings);
    expect(Object.keys(machine).filter((name) => /^OPENGENI_(GIT|CODEMODE)_/.test(name))).toEqual(
      [],
    );
  });

  test("a command on an older box selects it only in place of the old default", () => {
    const target = box();
    const print =
      'printf "%s|%s\\n" "${OPENGENI_GIT_CREDENTIALS_DIR-unset}" "${OPENGENI_GIT_TOKEN_FILE-unset}"';
    const select = `${platformCredentialSelectionLine()}\n${print}`;
    // The old default under HOME: replaced, whether or not the directory exists yet.
    expect(run(target, select, oldBoxEnvironment(target)).stdout).toBe(
      `${target.credentials}/git-credentials|${target.credentials}/git-token\n`,
    );
    // A value someone chose, and unset variables (Connected Machines, the
    // local backend): used as given.
    expect(
      run(target, select, {
        OPENGENI_GIT_CREDENTIALS_DIR: "/srv/git-credentials",
        OPENGENI_GIT_TOKEN_FILE: "/srv/git-token",
      }).stdout,
    ).toBe("/srv/git-credentials|/srv/git-token\n");
    expect(run(target, select).stdout).toBe("unset|unset\n");
    // A link in its place is never selected.
    mkdirSync(join(target.root, "elsewhere"));
    mkdirSync(join(target.root, "private"));
    symlinkSync(join(target.root, "elsewhere"), target.credentials);
    expect(run(target, select, oldBoxEnvironment(target)).stdout).toBe(
      `${target.legacy}/git-credentials|${target.legacy}/git-token\n`,
    );
  });

  test("a chat's Git directory on an older box is in the private directory", () => {
    const target = box();
    const command = [
      ...gitSessionEnvironmentLines(CHAT_KEY),
      'printf "%s\\n" "$OPENGENI_GIT_SESSION_DIR"',
    ].join("\n");
    expect(run(target, command, oldBoxEnvironment(target)).stdout).toBe(
      `${target.credentials}/git-credentials/sessions/${CHAT_KEY}\n`,
    );
  });

  test("token renewal on an older box writes outside the workspace and removes the earlier release's files", () => {
    const target = box();
    plantLegacyState(target);
    const result = run(
      target,
      gitProviderTokenRefreshCommand({ github: "ghs-new", gitlab: "glpat-new" }),
      oldBoxEnvironment(target),
    );
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);

    expect(mode(target.credentials)).toBe(0o700);
    expect(readFileSync(join(target.credentials, "git-token"), "utf8")).toBe("ghs-new");
    expect(readFileSync(join(target.credentials, "git-credentials", "gitlab-token"), "utf8")).toBe(
      "glpat-new",
    );
    for (const file of legacyCredentialFiles(target)) expect(exists(file)).toBe(false);
    // A person's files and the platform's files that hold no credential stay.
    expect(readFileSync(join(target.legacy, "git-credentials", "notes.txt"), "utf8")).toBe("mine");
    expect(
      readFileSync(
        join(target.legacy, "git-credentials", "sessions", CHAT_KEY, "mine.txt"),
        "utf8",
      ),
    ).toBe("mine");
    for (const file of legacyNonCredentialFiles(target)) expect(exists(file)).toBe(true);
    // The Codemode files are the Codemode seed's to remove.
    expect(existsSync(join(target.legacy, "codemode-token"))).toBe(true);
    // Nothing the workspace archive saves holds a token.
    expect(filesContaining(target.home, "ghs-new")).toEqual([]);
    expect(filesContaining(target.home, "glpat-new")).toEqual([]);
    expect(filesContaining(target.home, "ghs-legacy")).toEqual([]);
    expect(filesContaining(target.home, "glpat-legacy")).toEqual([]);
    expect(filesContaining(target.home, "-legacy")).toEqual([]);
  });

  test("on a box created after the change, a workspace restored from an older archive is cleaned too", () => {
    const target = box();
    plantLegacyState(target);
    const result = run(target, gitProviderTokenRefreshCommand({ github: "ghs-new" }), {
      ...newBoxEnvironment(target),
    });
    expect(result.status).toBe(0);
    expect(readFileSync(join(target.credentials, "git-token"), "utf8")).toBe("ghs-new");
    for (const file of legacyCredentialFiles(target)) expect(exists(file)).toBe(false);
    expect(filesContaining(target.home, "ghs-")).toEqual([]);
  });

  test("the earlier files stay where they are not the workspace's or not the platform's", () => {
    // HOME is not the directory the command runs in: the local backend, where
    // HOME is the developer's own home.
    const local = box();
    plantLegacyState(local);
    const elsewhere = join(local.root, "cwd");
    mkdirSync(elsewhere);
    expect(
      run(local, gitProviderTokenRefreshCommand({ github: "ghs-new" }), oldBoxEnvironment(local), {
        cwd: elsewhere,
      }).status,
    ).toBe(0);
    for (const file of legacyCredentialFiles(local)) expect(exists(file)).toBe(true);

    // The credential directory is a link: nothing behind it is touched.
    const linked = box();
    const outside = join(linked.root, "outside-git-credentials");
    write(join(outside, "github-token"), "ghs-someone-else");
    mkdirSync(linked.legacy, { recursive: true });
    symlinkSync(outside, join(linked.legacy, "git-credentials"));
    expect(
      run(linked, gitProviderTokenRefreshCommand({ github: "ghs-new" }), oldBoxEnvironment(linked))
        .status,
    ).toBe(0);
    expect(readFileSync(join(outside, "github-token"), "utf8")).toBe("ghs-someone-else");
    expect(lstatSync(join(linked.legacy, "git-credentials")).isSymbolicLink()).toBe(true);

    // So is a chat directory that is a link.
    const linkedChat = box();
    const outsideChat = join(linkedChat.root, "outside-chat");
    write(join(outsideChat, `${BINDING_HASH}-token`), "pass-someone-else");
    mkdirSync(join(linkedChat.legacy, "git-credentials", "sessions"), { recursive: true });
    symlinkSync(outsideChat, join(linkedChat.legacy, "git-credentials", "sessions", CHAT_KEY));
    expect(
      run(
        linkedChat,
        gitProviderTokenRefreshCommand({ github: "ghs-new" }),
        oldBoxEnvironment(linkedChat),
      ).status,
    ).toBe(0);
    expect(readFileSync(join(outsideChat, `${BINDING_HASH}-token`), "utf8")).toBe(
      "pass-someone-else",
    );

    // A token file that is a link is left alone too.
    const fileLink = box();
    const personal = join(fileLink.root, "personal-token");
    write(personal, "mine");
    mkdirSync(fileLink.legacy, { recursive: true });
    symlinkSync(personal, join(fileLink.legacy, "git-token"));
    expect(
      run(
        fileLink,
        gitProviderTokenRefreshCommand({ github: "ghs-new" }),
        oldBoxEnvironment(fileLink),
      ).status,
    ).toBe(0);
    expect(lstatSync(join(fileLink.legacy, "git-token")).isSymbolicLink()).toBe(true);
    expect(readFileSync(personal, "utf8")).toBe("mine");

    // Unset variables (a Connected Machine, a direct caller): the old default
    // is still the one in use, so it is neither moved nor removed.
    const unset = box();
    plantLegacyState(unset);
    expect(run(unset, gitProviderTokenRefreshCommand({ github: "ghs-new" })).status).toBe(0);
    expect(readFileSync(join(unset.legacy, "git-token"), "utf8")).toBe("ghs-new");
    expect(existsSync(unset.credentials)).toBe(false);
    expect(existsSync(join(unset.legacy, "git-credentials", "github-token"))).toBe(true);
  });

  test("a credential directory that is a link or not a directory is refused", () => {
    const target = box();
    const planted = join(target.root, "planted");
    mkdirSync(planted);
    mkdirSync(join(target.root, "private"));
    symlinkSync(planted, target.credentials);
    const result = run(
      target,
      gitProviderTokenRefreshCommand({ github: "ghs-new" }),
      oldBoxEnvironment(target),
    );
    // On an older box and on a new one alike, the writer refuses it rather
    // than writing behind the link or falling back to the workspace.
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("is not a directory owned by this user");
    expect(existsSync(join(target.legacy, "git-token"))).toBe(false);
    const fresh = run(target, gitProviderTokenRefreshCommand({ github: "ghs-new" }), {
      ...newBoxEnvironment(target),
    });
    expect(fresh.status).not.toBe(0);
    expect(fresh.stderr).toContain("is not a directory owned by this user");
    expect(readdirSync(planted)).toEqual([]);

    const file = box();
    mkdirSync(join(file.root, "private"));
    writeFileSync(file.credentials, "");
    const codemode = run(
      file,
      `export OPENGENI_CODEMODE_TOKEN_SEED=ogd_new\n${codemodeTokenSeedCommand({
        tokenFile: `${SANDBOX_PLATFORM_CREDENTIALS_DIR}/codemode-tokens/${CODEMODE_HASH}`,
      })}`,
    );
    expect(codemode.status).not.toBe(0);
    expect(codemode.stderr).toContain("is not a directory owned by this user");
  });

  test("the Codemode bearer is written outside the workspace and the earlier copies go", () => {
    const target = box();
    plantLegacyState(target);
    const tokenFile = `${SANDBOX_PLATFORM_CREDENTIALS_DIR}/codemode-tokens/${CODEMODE_HASH}`;
    const result = run(
      target,
      `export OPENGENI_CODEMODE_TOKEN_SEED=ogd_new\n${codemodeTokenSeedCommand({
        tokenFile,
        legacyTokenFile: `${SANDBOX_PLATFORM_CREDENTIALS_DIR}/codemode-token`,
      })}`,
    );
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
    expect(mode(target.credentials)).toBe(0o700);
    expect(readFileSync(inCredentials(target, tokenFile), "utf8")).toBe("ogd_new");
    expect(exists(join(target.legacy, "codemode-token"))).toBe(false);
    expect(exists(join(target.legacy, "codemode-tokens", CODEMODE_HASH))).toBe(false);
    expect(readFileSync(join(target.legacy, "codemode-tokens", "mine.txt"), "utf8")).toBe("mine");
    expect(filesContaining(target.home, "ogd_")).toEqual([]);
    // Git's files are the Git setup's to remove.
    expect(exists(join(target.legacy, "git-token"))).toBe(true);
  });

  test("a bearer still written to the old place is not removed", () => {
    const target = box();
    const legacyFile = join(target.legacy, "codemode-tokens", CODEMODE_HASH);
    const result = run(
      target,
      `export OPENGENI_CODEMODE_TOKEN_SEED=ogd_new\n${codemodeTokenSeedCommand({ tokenFile: legacyFile })}`,
    );
    expect(result.status).toBe(0);
    expect(readFileSync(legacyFile, "utf8")).toBe("ogd_new");
    expect(existsSync(target.credentials)).toBe(false);
  });

  test("setup on an older box: the wrappers, askpass and a terminal read the new location", () => {
    const target = box();
    plantLegacyState(target);
    const realbin = join(target.root, "realbin");
    mkdirSync(realbin);
    writeFileSync(
      join(realbin, "gh"),
      "#!/usr/bin/env sh\nprintf 'GH=%s\\n' \"${GH_TOKEN-unset}\"\n",
      {
        mode: 0o755,
      },
    );
    const setup = repositoryCloneCommand([
      {
        kind: "repository",
        uri: "https://github.com/opengeni/test-fixture.git",
        ref: "main",
        githubInstallationId: 123,
        githubRepositoryId: 456,
        mountPath: "repos/test/repository",
      },
    ])
      .split("\n")
      .filter(
        (line) =>
          !line.startsWith("start_repository_clone '") && line !== "wait_repository_clone_batch",
      )
      .join("\n");
    const result = run(target, setup, {
      ...oldBoxEnvironment(target),
      OPENGENI_GIT_TOKEN_SEED: "ghs-new",
    });
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
    expect(readFileSync(join(target.credentials, "git-token"), "utf8")).toBe("ghs-new");
    for (const file of legacyCredentialFiles(target)) expect(exists(file)).toBe(false);
    expect(filesContaining(target.home, "ghs-new")).toEqual([]);

    // A terminal on that box: its environment still names the old paths.
    const terminal = isolatedGitEnvironment(
      {
        HOME: target.home,
        ...oldBoxEnvironment(target),
        PATH: `${join(target.legacy, "bin")}:${realbin}:${process.env.PATH ?? "/usr/bin:/bin"}`,
        GH_TOKEN: undefined,
      },
      {},
    );
    expect(execFileSync("gh", [], { cwd: target.home, env: terminal, encoding: "utf8" })).toBe(
      "GH=ghs-new\n",
    );
    expect(
      execFileSync(join(target.legacy, "askpass"), ["Password for 'https://github.com': "], {
        cwd: target.home,
        env: terminal,
        encoding: "utf8",
      }),
    ).toBe("ghs-new");
    // The Git credential helper the global config names is the private one.
    expect(
      execFileSync("git", ["config", "--global", "--get-all", "credential.helper"], {
        cwd: target.home,
        env: terminal,
        encoding: "utf8",
      }),
    ).toBe(`\n${target.credentials}/git-credentials/helper\n`);
  });
});
