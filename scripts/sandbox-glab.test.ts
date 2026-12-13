import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { isolatedGitEnvironment } from "../packages/runtime/test/isolated-git-home-fixture";

// glab 1.126 and later send an environment token only to trusted hosts, and
// the runtime's CLI wrapper exports the token without GITLAB_HOST. The images
// install docker/opengeni-glab as `glab`, which names the origin remote's host
// only when Git gives the same token for that host.
const root = resolve(import.meta.dir, "..");
const WRAPPER = resolve(root, "docker/opengeni-glab");
const REAL_GLAB = "/usr/local/libexec/opengeni/glab";

async function readDockerfiles() {
  return Promise.all(
    ["docker/sandbox.Dockerfile", "docker/desktop.Dockerfile"].map((path) =>
      Bun.file(resolve(root, path)).text(),
    ),
  );
}

describe("glab in the sandbox and desktop images", () => {
  test("install the checksum-verified release behind docker/opengeni-glab", async () => {
    const wrapper = readFileSync(WRAPPER, "utf8");
    expect(wrapper).toContain(`\nopengeni_glab_real=${REAL_GLAB}\n`);
    expect(wrapper.startsWith("#!/bin/sh\n")).toBe(true);
    for (const dockerfile of await readDockerfiles()) {
      const layer = dockerfile.slice(
        dockerfile.indexOf('amd64) glab_arch="amd64"'),
        dockerfile.indexOf(`${REAL_GLAB} --version`),
      );
      expect(layer).toMatch(/amd64\) glab_arch="amd64"; expected="[0-9a-f]{64}" ;;/u);
      expect(layer).toMatch(/arm64\|aarch64\) glab_arch="arm64"; expected="[0-9a-f]{64}" ;;/u);
      expect(layer).toContain('echo "$expected  $archive" | sha256sum -c -;');
      expect(layer).toContain(`install -D -m 0755 /tmp/bin/glab ${REAL_GLAB};`);
      expect(dockerfile).not.toContain("/tmp/bin/glab /usr/local/bin/glab");
      expect(dockerfile).toMatch(
        /^COPY --chmod=0755 docker\/opengeni-glab +\/usr\/local\/bin\/glab$/mu,
      );
      expect(dockerfile).toContain('test "$(command -v glab)" = /usr/local/bin/glab;');
      expect(dockerfile).toContain('glab --version | grep -q "^glab ${GLAB_VERSION} ";');
    }
  });
});

describe("docker/opengeni-glab", () => {
  let dir = "";
  let home = "";
  let wrapper = "";
  let repo = "";

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "opengeni-glab-"));
    home = join(dir, "home");
    repo = join(dir, "repo");
    mkdirSync(join(home, ".opengeni"), { recursive: true });
    mkdirSync(repo);
    // The release binary: reports what it was started with.
    const real = join(dir, "real-glab");
    writeFileSync(
      real,
      '#!/bin/sh\nprintf \'host=%s args=%s\\n\' "${GITLAB_HOST-unset}" "$*"\nexit 7\n',
    );
    chmodSync(real, 0o755);
    wrapper = join(dir, "glab");
    writeFileSync(
      wrapper,
      readFileSync(WRAPPER, "utf8").replace(
        `\nopengeni_glab_real=${REAL_GLAB}\n`,
        `\nopengeni_glab_real=${real}\n`,
      ),
    );
    chmodSync(wrapper, 0o755);
    // Git's credentials on the box: the bound repository on the self-managed
    // host, the credential store's entry for another host, and a bound
    // repository on a host that only resembles it. It also answers for hosts
    // the wrapper must refuse by itself.
    const helper = join(home, "helper");
    writeFileSync(
      helper,
      [
        "#!/bin/sh",
        '[ "$1" = get ] || exit 0',
        "while IFS='=' read -r key value; do",
        '  case "$key" in host) host="$value" ;; path) path="$value" ;; esac',
        "done",
        `printf '%s|%s\\n' "$host" "\${path:-}" >>${JSON.stringify(join(home, "helper.log"))}`,
        'case "$host|${path:-}" in',
        "  'gitlab.corp.test|acme/app.git') printf 'username=oauth2\\npassword=corp-token\\n' ;;",
        "  'gitlab.ports.test:8443|acme/app.git') printf 'username=oauth2\\npassword=port-token\\n' ;;",
        "  'broker.opengeni.test|v1/git/route/app.git') printf 'username=opengeni\\npassword=broker-token\\n' ;;",
        "  'git.store.test|') printf 'username=oauth2\\npassword=store-token\\n' ;;",
        "  'gitlab.com|'* | '[::1]|'* | 'gitlab.corp.test%0ahost=evil.test|'* | 'gitlab.corp.test:1:2|'* | '-gitlab.corp.test|'*) printf 'username=oauth2\\npassword=corp-token\\n' ;;",
        "esac",
        "",
      ].join("\n"),
    );
    chmodSync(helper, 0o755);
    writeFileSync(
      join(home, ".gitconfig"),
      `[credential]\n\thelper = ${helper}\n\tuseHttpPath = true\n`,
    );
    writeFileSync(
      join(home, ".opengeni", "git-bindings.json"),
      JSON.stringify({
        version: 1,
        bindings: [
          {
            credentialBindingId: "corp",
            provider: "gitlab",
            transport: "direct_token",
            repositories: [
              { uri: "https://gitlab.corp.test/acme/app.git", mountPath: "/workspace/app" },
              { uri: "https://gitlab.corp.test/acme/lib.git", mountPath: "/workspace/lib" },
              { uri: "https://gitlab.corp.test/acme/web.git", mountPath: "/workspace/web" },
            ],
          },
          {
            credentialBindingId: "ports",
            provider: "gitlab",
            transport: "direct_token",
            repositories: [
              { uri: "https://gitlab.ports.test:8443/acme/app.git", mountPath: "/workspace/p" },
            ],
          },
          {
            credentialBindingId: "broker",
            provider: "gitlab",
            transport: "git_http_broker",
            repositories: [
              { uri: "https://gitlab.broker.test/acme/app.git", mountPath: "/workspace/b" },
            ],
          },
        ],
      }),
    );
    git(repo, "init", "-q");
  });

  afterAll(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  function env(extra: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
    const environment = isolatedGitEnvironment({ HOME: home, ...extra });
    for (const name of [
      "GITLAB_TOKEN",
      "GITLAB_ACCESS_TOKEN",
      "OAUTH_TOKEN",
      "GITLAB_HOST",
      "GITLAB_URI",
      "GL_HOST",
      "GITLAB_REPO",
      "GITLAB_API_HOST",
      "JOB_TOKEN",
    ]) {
      if (!(name in extra)) delete environment[name];
    }
    return environment;
  }

  function git(cwd: string, ...args: string[]): void {
    const result = Bun.spawnSync(["git", ...args], { cwd, env: env() });
    if (result.exitCode !== 0) throw new Error(result.stderr.toString());
  }

  function remotes(entries: Record<string, string>): void {
    const result = Bun.spawnSync(["git", "remote"], { cwd: repo, env: env() });
    for (const name of result.stdout.toString().split("\n").filter(Boolean)) {
      git(repo, "remote", "remove", name);
    }
    for (const [name, url] of Object.entries(entries)) git(repo, "remote", "add", name, url);
  }

  function glab(
    extra: Record<string, string | undefined>,
    cwd = repo,
    args: string[] = ["mr", "list"],
  ): { host: string; exitCode: number; stdout: string } {
    const result = Bun.spawnSync(["sh", wrapper, ...args], { cwd, env: env(extra) });
    const stdout = result.stdout.toString();
    return {
      host: /^host=(.*) args=/mu.exec(stdout)?.[1] ?? "",
      exitCode: result.exitCode,
      stdout,
    };
  }

  function hostFor(origin: string, token = "corp-token"): string {
    remotes({ origin });
    return glab({ GITLAB_TOKEN: token }).host;
  }

  test("names the self-managed host the token was given for, whatever the remote's form", () => {
    for (const origin of [
      "https://gitlab.corp.test/acme/app.git",
      "https://oauth2@gitlab.corp.test/acme/app",
      "https://GitLab.Corp.Test/acme/app.git",
      // Another project on the same host: the token is the host's.
      "https://gitlab.corp.test/other/team/tool.git",
      "git@gitlab.corp.test:acme/app.git",
      "ssh://git@gitlab.corp.test/acme/app.git",
      // The port of an SSH remote is SSH's, not the API's.
      "ssh://git@gitlab.corp.test:2222/acme/app.git",
      "git+ssh://git@gitlab.corp.test/acme/app.git",
      // The token still goes over HTTPS.
      "http://gitlab.corp.test/acme/app.git",
    ]) {
      expect({ origin, host: hostFor(origin) }).toEqual({
        origin,
        host: "https://gitlab.corp.test",
      });
    }
    expect(hostFor("https://gitlab.ports.test:8443/acme/app.git", "port-token")).toBe(
      "https://gitlab.ports.test:8443",
    );
    // The credential store's entry for a host counts too.
    expect(hostFor("https://git.store.test/acme/app.git", "store-token")).toBe(
      "https://git.store.test",
    );
  });

  test("uses every token variable glab reads, in glab's order", () => {
    remotes({ origin: "https://gitlab.corp.test/acme/app.git" });
    expect(glab({ OAUTH_TOKEN: "corp-token" }).host).toBe("https://gitlab.corp.test");
    expect(glab({ GITLAB_ACCESS_TOKEN: "corp-token" }).host).toBe("https://gitlab.corp.test");
    // glab sends GITLAB_TOKEN, which isn't the host's.
    expect(glab({ GITLAB_TOKEN: "other-token", OAUTH_TOKEN: "corp-token" }).host).toBe("unset");
  });

  test("never names a host the token wasn't given for", () => {
    for (const [origin, token] of [
      ["https://evil.test/acme/app.git", "corp-token"],
      ["https://gitlab.corp.test.evil.test/acme/app.git", "corp-token"],
      ["https://evil.test/gitlab.corp.test/acme/app.git", "corp-token"],
      ["https://gitlab.corp.test@evil.test/acme/app.git", "corp-token"],
      ["https://evil.test?@gitlab.corp.test/acme/app.git", "corp-token"],
      ["https://evil.test#@gitlab.corp.test/acme/app.git", "corp-token"],
      ["git@evil.test:gitlab.corp.test/app.git", "corp-token"],
      // The token of another binding, as OPENGENI_GIT_BINDING can select.
      ["https://gitlab.corp.test/acme/app.git", "port-token"],
      ["https://gitlab.corp.test/acme/app.git", "store-token"],
      // Same name, another port: another server.
      ["https://gitlab.corp.test:8443/acme/app.git", "corp-token"],
      ["https://gitlab.ports.test/acme/app.git", "port-token"],
      // A Git-only broker binding's credential is Git's for the broker's route,
      // as the runtime's helper gives it, never for the provider's host.
      ["https://gitlab.broker.test/acme/app.git", "broker-token"],
      // Values that can't be one host.
      ["https://gitlab.corp.test%0ahost=evil.test/acme/app.git", "corp-token"],
      ["https://[::1]/acme/app.git", "corp-token"],
      ["https://gitlab.corp.test:1:2/acme/app.git", "corp-token"],
      ["https://-gitlab.corp.test/acme/app.git", "corp-token"],
      ["file:///srv/git/app.git", "corp-token"],
      ["/srv/git/app.git", "corp-token"],
      ["ext::sh -c touch% /tmp/pwned", "corp-token"],
    ] as const) {
      expect({ origin, host: hostFor(origin, token) }).toEqual({ origin, host: "unset" });
    }
    // A newline would put a second host into Git's credential request.
    remotes({});
    git(repo, "config", "remote.origin.url", "https://evil.test\nhost=git.store.test/acme/app.git");
    expect(glab({ GITLAB_TOKEN: "store-token" }).host).toBe("unset");
    expect(
      glab({ GITLAB_TOKEN: "store-token" }, dir, [
        "api",
        "--hostname",
        "evil.test\nhost=git.store.test",
        "user",
      ]).host,
    ).toBe("unset");
    expect(
      glab({ GITLAB_TOKEN: "store-token" }, dir, [
        "mr",
        "list",
        "-R",
        "https://evil.test\nhost=git.store.test/acme/app",
      ]).host,
    ).toBe("unset");
  });

  test("leaves gitlab.com and hosts glab is already told about unchanged", () => {
    // Git would give the token for gitlab.com too; glab already sends it there.
    remotes({ origin: "https://gitlab.com/acme/app.git" });
    expect(glab({ GITLAB_TOKEN: "corp-token" }).host).toBe("unset");
    remotes({ origin: "git@gitlab.com:acme/app.git" });
    expect(glab({ GITLAB_TOKEN: "corp-token" }).host).toBe("unset");
    remotes({ origin: "https://GitLab.com:443/acme/app.git" });
    expect(glab({ GITLAB_TOKEN: "corp-token" }).host).toBe("unset");
    remotes({ origin: "https://gitlab.corp.test/acme/app.git" });
    for (const name of ["GITLAB_URI", "GL_HOST", "GITLAB_REPO", "GITLAB_API_HOST"]) {
      expect(glab({ GITLAB_TOKEN: "corp-token", [name]: "https://elsewhere.test" }).host).toBe(
        "unset",
      );
    }
    expect(glab({ GITLAB_TOKEN: "corp-token", GITLAB_HOST: "https://elsewhere.test" }).host).toBe(
      "https://elsewhere.test",
    );
    expect(glab({ GITLAB_TOKEN: "corp-token", JOB_TOKEN: "job" }).host).toBe("unset");
    expect(
      glab({ GITLAB_TOKEN: "corp-token", GLAB_ENABLE_CI_AUTOLOGIN: "true", GITLAB_CI: "true" })
        .host,
    ).toBe("unset");
    // No token: nothing to send.
    expect(glab({}).host).toBe("unset");
  });

  test("reads only the origin remote, and only inside a repository", () => {
    remotes({
      origin: "https://evil.test/acme/app.git",
      upstream: "https://gitlab.corp.test/acme/app.git",
    });
    expect(glab({ GITLAB_TOKEN: "corp-token" }).host).toBe("unset");
    remotes({
      origin: "https://gitlab.corp.test/acme/app.git",
      upstream: "https://evil.test/acme/app.git",
    });
    expect(glab({ GITLAB_TOKEN: "corp-token" }).host).toBe("https://gitlab.corp.test");
    remotes({ upstream: "https://gitlab.corp.test/acme/app.git" });
    expect(glab({ GITLAB_TOKEN: "corp-token" }).host).toBe("unset");
    expect(glab({ GITLAB_TOKEN: "corp-token" }, dir).host).toBe("unset");
  });

  test("asks Git for the repository itself first", () => {
    // On a box several chats share, the bindings file is the last chat's,
    // while Git still answers for this chat's repository.
    remotes({ origin: "https://gitlab.corp.test/acme/app.git" });
    const elsewhere = { GITLAB_TOKEN: "corp-token", OPENGENI_GIT_BINDINGS_FILE: join(dir, "none") };
    expect(glab(elsewhere).host).toBe("https://gitlab.corp.test");
    expect(glab(elsewhere, dir, ["mr", "list", "-R", "gitlab.corp.test/acme/app.git"]).host).toBe(
      "https://gitlab.corp.test",
    );
    expect(glab(elsewhere, dir, ["api", "--hostname", "gitlab.corp.test", "user"]).host).toBe(
      "unset",
    );
    // A host named without a repository: the origin's, when it is on that host.
    expect(glab(elsewhere, repo, ["api", "--hostname", "gitlab.corp.test", "user"]).host).toBe(
      "https://gitlab.corp.test",
    );
    expect(glab(elsewhere, repo, ["api", "--hostname", "git.store.test", "user"]).host).toBe(
      "unset",
    );
  });

  test("names the host a command names, under the same check", () => {
    const named = (args: string[], token = "corp-token", cwd = dir) =>
      glab({ GITLAB_TOKEN: token }, cwd, args).host;
    // Outside a repository.
    for (const args of [
      ["api", "--hostname", "gitlab.corp.test", "user"],
      ["api", "--hostname=gitlab.corp.test", "user"],
      ["api", "--hostname", "https://gitlab.corp.test", "user"],
      ["mr", "list", "-R", "https://gitlab.corp.test/acme/app"],
      ["mr", "list", "--repo", "gitlab.corp.test/acme/app"],
      ["mr", "list", "--repo=git@gitlab.corp.test:acme/app.git"],
      ["mr", "list", "-Rgitlab.corp.test/acme/app"],
      // glab reads the last one.
      ["mr", "list", "-R", "https://evil.test/a/b", "-R", "https://gitlab.corp.test/acme/app"],
      ["api", "--hostname", "evil.test", "--hostname", "gitlab.corp.test", "user"],
    ]) {
      expect({ args, host: named(args) }).toEqual({ args, host: "https://gitlab.corp.test" });
    }
    for (const args of [
      ["mr", "list", "-R", "https://gitlab.ports.test:8443/acme/app"],
      ["mr", "list", "-R", "gitlab.ports.test:8443/acme/app"],
    ]) {
      expect({ args, host: named(args, "port-token") }).toEqual({
        args,
        host: "https://gitlab.ports.test:8443",
      });
    }
    for (const args of [
      ["api", "--hostname", "evil.test", "user"],
      ["mr", "list", "-R", "https://evil.test/acme/app"],
      ["mr", "list", "-R", "evil.test/acme/app"],
      ["api", "--hostname", "gitlab.com", "user"],
      ["mr", "list", "-R", "https://gitlab.corp.test/acme/app", "-R", "https://evil.test/a/b"],
      ["api", "--hostname", "gitlab.corp.test", "--hostname", "evil.test", "user"],
      // OWNER/REPO and GROUP/REPO name no host.
      ["mr", "list", "-R", "acme/app"],
      ["mr", "list", "-R", "https://gitlab.corp.test/acme/app", "-R", "acme/app"],
      // After --, nothing is an option.
      ["api", "user", "--", "--hostname", "gitlab.corp.test"],
    ]) {
      expect({ args, host: named(args) }).toEqual({ args, host: "unset" });
    }
    // A host the command names comes before the origin's.
    remotes({ origin: "https://gitlab.corp.test/acme/app.git" });
    expect(named(["api", "--hostname", "evil.test", "user"], "corp-token", repo)).toBe("unset");
    expect(named(["mr", "list", "-R", "https://evil.test/acme/app"], "corp-token", repo)).toBe(
      "unset",
    );
    expect(named(["mr", "list", "-R", "gitlab.com/acme/app"], "corp-token", repo)).toBe("unset");
    // OWNER/REPO, and GROUP/NAMESPACE/REPO whose first part isn't a host
    // Git holds the token for, are projects on the origin's host.
    for (const value of [
      "acme/other",
      "group/sub/project",
      "my.group/sub/project",
      "evil.test/a/b",
    ]) {
      expect({ value, host: named(["mr", "list", "-R", value], "corp-token", repo) }).toEqual({
        value,
        host: "https://gitlab.corp.test",
      });
    }
    remotes({ origin: "https://evil.test/acme/app.git" });
    expect(named(["mr", "list", "-R", "gitlab.corp.test/acme/app"], "corp-token", repo)).toBe(
      "https://gitlab.corp.test",
    );
  });

  test("asks Git once per binding, not once per repository", () => {
    const log = join(home, "helper.log");
    remotes({ origin: "https://gitlab.corp.test/acme/app.git" });
    writeFileSync(log, "");
    expect(glab({ GITLAB_TOKEN: "unknown-token" }).host).toBe("unset");
    // The repository, the host itself, then one other of the corp binding's
    // three repositories.
    expect(readFileSync(log, "utf8")).toBe(
      "gitlab.corp.test|acme/app.git\ngitlab.corp.test|\ngitlab.corp.test|acme/lib.git\n",
    );
  });

  test("trusts neither askpass nor the repository's own Git config", () => {
    // The runtime's askpass answers by provider, for any host that looks
    // like GitLab; a repository's config is the repository's.
    const askpass = join(dir, "askpass");
    writeFileSync(
      askpass,
      '#!/bin/sh\ncase "$1" in *Username*) echo x ;; *) echo corp-token ;; esac\n',
    );
    chmodSync(askpass, 0o755);
    remotes({ origin: "https://gitlab.evil.test/acme/app.git" });
    expect(
      glab({ GITLAB_TOKEN: "corp-token", GIT_ASKPASS: askpass, SSH_ASKPASS: askpass }).host,
    ).toBe("unset");
    expect(
      glab({
        GITLAB_TOKEN: "corp-token",
        GIT_CONFIG_COUNT: "1",
        GIT_CONFIG_KEY_0: "core.askPass",
        GIT_CONFIG_VALUE_0: askpass,
      }).host,
    ).toBe("unset");
    const localHelper = join(dir, "local-helper");
    writeFileSync(localHelper, "#!/bin/sh\nprintf 'username=x\\npassword=corp-token\\n'\n");
    chmodSync(localHelper, 0o755);
    git(repo, "config", "credential.helper", localHelper);
    try {
      expect(glab({ GITLAB_TOKEN: "corp-token" }).host).toBe("unset");
    } finally {
      git(repo, "config", "--unset-all", "credential.helper");
    }
    // A helper that answers with the token from the environment vouches for
    // nothing.
    expect(
      glab({
        GITLAB_TOKEN: "corp-token",
        GIT_CONFIG_COUNT: "1",
        GIT_CONFIG_KEY_0: "credential.helper",
        GIT_CONFIG_VALUE_0: '!f() { echo username=x; echo "password=$GITLAB_TOKEN"; }; f',
      }).host,
    ).toBe("unset");
    // Nor does a `git -c` setting, as a repository's alias can carry.
    expect(
      glab({
        GITLAB_TOKEN: "corp-token",
        GIT_CONFIG_PARAMETERS: `'credential.helper'='${localHelper}'`,
      }).host,
    ).toBe("unset");
  });

  test("runs the release binary with the caller's arguments and exit status", () => {
    remotes({ origin: "https://gitlab.corp.test/acme/app.git" });
    const result = glab({ GITLAB_TOKEN: "corp-token" }, repo, ["api", "--paginate", "a b"]);
    expect(result.stdout).toBe("host=https://gitlab.corp.test args=api --paginate a b\n");
    expect(result.exitCode).toBe(7);
  });
});
