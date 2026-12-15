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
  // Run the real git, never a Git wrapper of the sandbox running this test,
  // which would point the credential variables at that sandbox's own files.
  environment.PATH = (environment.PATH ?? "")
    .split(":")
    .filter((entry) => !entry.endsWith("/.opengeni/bin"))
    .join(":");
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
  // Regression (round-2 review): a box whose environment still names the old
  // ~/.opengeni/git-token, with the token in the relocated credential
  // directory, stopped Git at the image's system-level helper before the
  // chat's askpass (which reads the relocated file) could answer.
  test("a box that still names the old token path lets the chat's askpass answer", () => {
    const { target, env } = chatWithRepository();
    expect(readFileSync(join(target.credentials, "git-token"), "utf8")).toBe("ghs-attached");
    // Only the image's system-level helper, reading this box's relocated
    // credential directory; no chat helper list.
    const helper = join(target.root, "opengeni-git-credential-missing");
    writeFileSync(
      helper,
      readFileSync(IMAGE_HELPER, "utf8").replaceAll(
        SANDBOX_PLATFORM_CREDENTIALS_DIR,
        target.credentials,
      ),
      { mode: 0o755 },
    );
    const system = join(target.root, "system.gitconfig");
    writeFileSync(system, `[credential "https://github.com"]\n\thelper = ${helper}\n`);
    writeFileSync(join(target.home, ".gitconfig"), "");
    const legacyEnvironment = {
      ...env,
      GIT_CONFIG_SYSTEM: system,
      OPENGENI_GIT_TOKEN_FILE: join(target.home, ".opengeni", "git-token"),
    };
    const result = fill(target, "acme/other.git", legacyEnvironment);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("password=ghs-attached\n");
    expect(result.stderr).not.toContain("so Git has no access");
  });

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
    // The legacy GitHub token still answers through askpass, as before; it
    // covers only the chat's repositories, so Git is told what to do if refused.
    const legacy = fill(target, "acme/other.git", env);
    expect(legacy.stderr).toBe(
      "opengeni: acme/other is not attached to this chat. If Git is refused access to it, attach it with github_repository_attach.\n",
    );
    // Without it (brokered access only), Git hears why.
    rmSync(env.OPENGENI_GIT_TOKEN_FILE);
    const other = fill(target, "acme/other.git/", env);
    expect(other.stderr).toContain("opengeni: acme/other is not attached to this chat");
    expect(other.stderr).not.toContain("could not read Username");
    expect(other.stderr).not.toContain("names it in a message");
    expect(other.status).toBe(128);
  });

  test("a helper scoped to another host or path doesn't count; one scoped to this request does", () => {
    // Regression (workspace review): a helper scoped to another host is never
    // asked for github.com, so it must not keep Git's raw error.
    const scoped = box();
    const helper = join(scoped.root, "scoped-helper");
    writeFileSync(
      helper,
      "#!/bin/sh\n[ \"$1\" = get ] && printf 'username=me\\npassword=theirs\\n'\n",
      { mode: 0o755 },
    );
    const gitlabOnly = join(scoped.root, "gitlab.gitconfig");
    writeFileSync(
      gitlabOnly,
      `[credential "https://github.com"]\n\thelper = ${IMAGE_HELPER}\n[credential "https://gitlab.com"]\n\thelper = ${helper}\n[credential "https://github.com/other-org"]\n\thelper = ${helper}\n`,
    );
    // With the path (credential.useHttpPath), a helper for another owner's
    // path is known not to apply; without it, any path scope may.
    const elsewhere = fill(scoped, "acme/private.git", {
      GIT_CONFIG_SYSTEM: gitlabOnly,
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: "credential.useHttpPath",
      GIT_CONFIG_VALUE_0: "true",
    });
    expect(elsewhere.status).toBe(128);
    expect(elsewhere.stderr).toContain("so Git has no access to it here");
    expect(elsewhere.stderr).not.toContain("could not read Username");
    // One scoped to github.com, or to this request's path, still answers.
    for (const context of ["https://github.com", "https://*.com", "https://github.com/acme"]) {
      const matching = join(scoped.root, "matching.gitconfig");
      writeFileSync(
        matching,
        `[credential "https://github.com"]\n\thelper = ${IMAGE_HELPER}\n[credential "${context}"]\n\thelper = ${helper}\n`,
      );
      const answered = fill(scoped, "acme/private.git", {
        GIT_CONFIG_SYSTEM: matching,
        GIT_CONFIG_COUNT: "1",
        GIT_CONFIG_KEY_0: "credential.useHttpPath",
        GIT_CONFIG_VALUE_0: "true",
      });
      expect({ context, status: answered.status, stdout: answered.stdout }).toEqual({
        context,
        status: 0,
        stdout: expect.stringContaining("password=theirs\n"),
      });
      expect(answered.stderr).not.toContain("opengeni:");
    }
    // Git matches a repository- or owner-scoped helper against the remote's
    // whole URL, but sends no path by default (credential.useHttpPath off).
    for (const context of [
      "https://github.com/acme/private.git",
      "https://github.com/acme",
      "https://github.com./",
    ]) {
      const matching = join(scoped.root, "path.gitconfig");
      writeFileSync(
        matching,
        `[credential "https://github.com"]\n\thelper = ${IMAGE_HELPER}\n[credential "${context}"]\n\thelper = ${helper}\n`,
      );
      const environment = isolatedGitEnvironment({ HOME: scoped.home });
      environment.PATH = (environment.PATH ?? "")
        .split(":")
        .filter((entry) => !entry.endsWith("/.opengeni/bin"))
        .join(":");
      delete environment.GIT_CONFIG_NOSYSTEM;
      environment.GIT_CONFIG_SYSTEM = matching;
      const answered = spawnSync("setsid", ["-w", "git", "credential", "fill"], {
        cwd: scoped.home,
        env: environment,
        input: "url=https://github.com/acme/private.git\n\n",
        encoding: "utf8",
      });
      expect({ context, status: answered.status, stdout: answered.stdout }).toEqual({
        context,
        status: 0,
        stdout: expect.stringContaining("password=theirs\n"),
      });
    }
    // A helper scoped to a user counts as applying (the user is ignored), so
    // a remote with that user reaches it.
    const userOnly = join(scoped.root, "user.gitconfig");
    writeFileSync(
      userOnly,
      `[credential "https://github.com"]\n\thelper = ${IMAGE_HELPER}\n[credential "https://bob@github.com"]\n\thelper = ${helper}\n`,
    );
    const environment = isolatedGitEnvironment({ HOME: scoped.home });
    environment.PATH = (environment.PATH ?? "")
      .split(":")
      .filter((entry) => !entry.endsWith("/.opengeni/bin"))
      .join(":");
    delete environment.GIT_CONFIG_NOSYSTEM;
    environment.GIT_CONFIG_SYSTEM = userOnly;
    const asBob = spawnSync("setsid", ["-w", "git", "credential", "fill"], {
      cwd: scoped.home,
      env: environment,
      input: "url=https://bob@github.com/acme/private.git\n\n",
      encoding: "utf8",
    });
    expect(asBob.status).toBe(0);
    expect(asBob.stdout).toContain("password=theirs\n");
    expect(asBob.stderr).not.toContain("opengeni:");
  });

  test("a credential helper the image or the person set up answers, with nothing said", () => {
    // The image's system helper first, then the person's own `store` helper.
    const target = box();
    const store = join(target.root, "stored-credentials");
    writeFileSync(store, "https://me:theirs@github.com\n", { mode: 0o600 });
    const system = join(target.root, "system.gitconfig");
    writeFileSync(
      system,
      `[credential "https://github.com"]\n\thelper = ${IMAGE_HELPER}\n[credential]\n\thelper = store --file ${store}\n`,
    );
    const result = fill(target, "acme/private.git", { GIT_CONFIG_SYSTEM: system });
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("password=theirs\n");
    expect(result.stderr).not.toContain("opengeni:");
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
    // The push will work, so nothing may say the repository has no access.
    expect(later.stderr).not.toContain("opengeni:");

    const tokenFile = join(target.root, "git-token");
    writeFileSync(tokenFile, "ghs-legacy");
    // A token file only answers through the chat's askpass, resolved as it does.
    const chatAskpass = join(target.home, ".opengeni", "askpass");
    mkdirSync(join(target.home, ".opengeni"), { recursive: true });
    writeFileSync(
      chatAskpass,
      readFileSync(join(import.meta.dir, "../../../docker/opengeni-git-askpass"), "utf8"),
      { mode: 0o755 },
    );
    const legacy = fill(target, "", {
      ...env,
      GIT_ASKPASS: chatAskpass,
      OPENGENI_GIT_TOKEN_FILE: tokenFile,
    });
    expect(legacy.status).toBe(0);
    expect(legacy.stdout).toContain("password=ghs-legacy\n");
    expect(legacy.stderr).not.toContain("so Git has no access");
    // Without OPENGENI_GIT_TOKEN_FILE both read ~/.opengeni/git-token.
    writeFileSync(join(target.home, ".opengeni", "git-token"), "ghs-default");
    const byDefault = fill(target, "", { ...env, GIT_ASKPASS: chatAskpass });
    expect(byDefault.status).toBe(0);
    expect(byDefault.stdout).toContain("password=ghs-default\n");
    expect(byDefault.stderr).not.toContain("so Git has no access");
    const unreadable = fill(target, "", { ...env, OPENGENI_GIT_TOKEN_FILE: tokenFile });
    expect(unreadable.status).toBe(128);
    expect(unreadable.stderr).toContain("so Git has no access to it here");

    const askpass = join(target.root, "askpass");
    writeFileSync(askpass, "#!/bin/sh\nprintf 'from-askpass\\n'\n", { mode: 0o755 });
    const asked = fill(target, "", { ...env, GIT_ASKPASS: askpass });
    expect(asked.status).toBe(0);
    expect(asked.stdout).toContain("password=from-askpass\n");
    expect(asked.stderr).not.toContain("opengeni:");
  });
});
