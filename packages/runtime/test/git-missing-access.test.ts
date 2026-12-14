// Regression (production, December 2026): an agent cloned a public repository
// the chat didn't have, and its push ended with Git's raw prompt failure
// ("fatal: could not read Username for 'https://github.com': No such device or
// address"). Git asking for github.com credentials the chat lacks now says the
// repository isn't attached and what attaches it, and stops asking when
// nothing else could answer.

import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { repositoryCloneCommand, SANDBOX_GIT_CREDENTIAL_MISSING_HELPER } from "../src/index";
import { SANDBOX_PLATFORM_CREDENTIALS_DIR } from "../src/sandbox/platform-credentials";
import { isolatedGitEnvironment } from "./isolated-git-home-fixture";

const IMAGE_HELPER = join(import.meta.dir, "../../../docker/opengeni-git-credential-missing");

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function box() {
  const root = mkdtempSync(join(tmpdir(), "opengeni-git-missing-access-"));
  roots.push(root);
  const home = join(root, "workspace");
  mkdirSync(home, { recursive: true });
  return { root, home, credentials: join(root, "private") };
}

type Box = ReturnType<typeof box>;

/** `git credential fill` as git push asks, with no terminal (as in a sandbox command). */
function fill(target: Box, path: string, env: Record<string, string | undefined> = {}) {
  const environment = isolatedGitEnvironment({ HOME: target.home, ...env });
  if (env.GIT_CONFIG_SYSTEM) {
    delete environment.GIT_CONFIG_NOSYSTEM;
    environment.GIT_CONFIG_SYSTEM = env.GIT_CONFIG_SYSTEM;
  }
  return spawnSync("setsid", ["-w", "git", "credential", "fill"], {
    cwd: target.home,
    env: environment,
    input: `protocol=https\nhost=github.com\npath=${path}\n\n`,
    encoding: "utf8",
  });
}

/** A chat without repositories: only the image's system-level helper. */
function systemHelperBox() {
  const target = box();
  const system = join(target.root, "system.gitconfig");
  writeFileSync(system, `[credential "https://github.com"]\n\thelper = ${IMAGE_HELPER}\n`);
  return {
    target,
    env: { GIT_CONFIG_SYSTEM: system } as Record<string, string | undefined>,
  };
}

/** A chat with one attached GitHub App repository: its own session helper. */
function chatWithRepository() {
  const target = box();
  const setup = repositoryCloneCommand(
    [
      {
        kind: "repository",
        uri: "https://github.com/acme/attached.git",
        ref: "main",
        githubInstallationId: 123,
        githubRepositoryId: 456,
        mountPath: "repos/github.com/acme/attached",
      },
    ],
    [],
  )
    .split("\n")
    .filter(
      (line) =>
        !line.startsWith("start_repository_clone '") && line !== "wait_repository_clone_batch",
    )
    .join("\n")
    .replaceAll(SANDBOX_PLATFORM_CREDENTIALS_DIR, target.credentials)
    .replaceAll(SANDBOX_GIT_CREDENTIAL_MISSING_HELPER, IMAGE_HELPER);
  const env = {
    OPENGENI_GIT_CREDENTIALS_DIR: join(target.credentials, "git-credentials"),
    OPENGENI_GIT_TOKEN_FILE: join(target.credentials, "git-token"),
    GIT_ASKPASS: join(target.home, ".opengeni", "askpass"),
    GIT_TERMINAL_PROMPT: "0",
  };
  const result = spawnSync("sh", ["-c", setup], {
    cwd: target.home,
    env: isolatedGitEnvironment(
      { HOME: target.home, ...env, OPENGENI_GIT_TOKEN_SEED: "ghs-attached" },
      { sandboxGitProvisioning: true },
    ),
    encoding: "utf8",
  });
  expect(result.stderr).toBe("");
  expect(result.status).toBe(0);
  return { target, env };
}

describe("Git without access to a github.com repository", () => {
  test("both images install the helper where the chat's own helper looks for it", () => {
    expect(spawnSync("sh", ["-n", IMAGE_HELPER]).status).toBe(0);
    for (const image of ["sandbox", "desktop"]) {
      const dockerfile = readFileSync(
        join(import.meta.dir, `../../../docker/${image}.Dockerfile`),
        "utf8",
      );
      expect(dockerfile).toContain(
        `COPY --chmod=0755 docker/opengeni-git-credential-missing ${SANDBOX_GIT_CREDENTIAL_MISSING_HELPER}`,
      );
      expect(dockerfile).toContain(
        `git config --system credential.https://github.com.helper ${SANDBOX_GIT_CREDENTIAL_MISSING_HELPER}`,
      );
    }
  });

  test("a chat without repositories says the repository isn't attached and stops asking", () => {
    const { target, env } = systemHelperBox();
    const result = fill(target, "", env);
    expect(result.status).toBe(128);
    expect(result.stderr).toContain(
      "opengeni: This GitHub repository is not attached to this chat, so Git has no access to it here.",
    );
    expect(result.stderr).toContain("github_repository_attach");
    expect(result.stderr).not.toContain("could not read Username");
    // With the path (credential.useHttpPath) it names the repository.
    const named = fill(target, "codefreezefi/registration.git", {
      ...env,
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: "credential.useHttpPath",
      GIT_CONFIG_VALUE_0: "true",
    });
    expect(named.stderr).toContain("opengeni: codefreezefi/registration is not attached");
  });

  test("a chat with repositories says the same for one it doesn't have, and still answers for its own", () => {
    const { target, env } = chatWithRepository();
    const own = fill(target, "acme/attached.git", env);
    expect(own.status).toBe(0);
    expect(own.stdout).toContain("password=ghs-attached\n");
    expect(own.stderr).toBe("");
    // The legacy GitHub token still answers through askpass, as before.
    expect(fill(target, "acme/other.git", env).stderr).not.toContain("opengeni:");
    // Without it (brokered access only), Git hears why.
    rmSync(env.OPENGENI_GIT_TOKEN_FILE);
    const other = fill(target, "acme/other.git/", env);
    expect(other.stderr).toContain("opengeni: acme/other is not attached to this chat");
    expect(other.stderr).not.toContain("could not read Username");
    expect(other.status).toBe(128);
  });

  test("another helper, an askpass or a token file still gets its turn", () => {
    const { target, env } = systemHelperBox();
    const helper = join(target.root, "other-helper");
    writeFileSync(
      helper,
      "#!/bin/sh\n[ \"$1\" = get ] && printf 'username=me\\npassword=theirs\\n'\n",
      { mode: 0o755 },
    );
    const later = fill(target, "", {
      ...env,
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: "credential.helper",
      GIT_CONFIG_VALUE_0: helper,
    });
    expect(later.status).toBe(0);
    expect(later.stdout).toContain("password=theirs\n");

    const tokenFile = join(target.root, "git-token");
    writeFileSync(tokenFile, "ghs-legacy");
    const legacy = fill(target, "", { ...env, OPENGENI_GIT_TOKEN_FILE: tokenFile });
    expect(legacy.stderr).not.toContain("opengeni:");

    const askpass = join(target.root, "askpass");
    writeFileSync(askpass, "#!/bin/sh\nprintf 'from-askpass\\n'\n", { mode: 0o755 });
    const asked = fill(target, "", { ...env, GIT_ASKPASS: askpass });
    expect(asked.status).toBe(0);
    expect(asked.stdout).toContain("password=from-askpass\n");
  });
});
