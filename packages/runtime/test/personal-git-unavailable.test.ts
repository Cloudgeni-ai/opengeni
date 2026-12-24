import { describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  gitCredentialBindingHash,
  refreshGitCredentialBindingTokenFiles,
  repositoryCloneCommand,
  runRepositoryCloneHook,
} from "../src/index";
import { closedGitCredentialBindingHash } from "../src/git/credential-bindings";
import { ghNamedRepositoryCommandLines } from "../src/git/gh-named-repository";
import { hostShellSession } from "./isolated-git-home-fixture";

// A turn without the person's GitHub access used to fail as a whole in a
// managed sandbox. The mint now hands over an `unavailable` binding: its
// repositories get no pass and no clone, and Git and gh say why.

const REASON =
  "Opengeni: this repository is used as the person through Your GitHub, which is unavailable here: this chat was not given the person’s Your GitHub access.";
const APP_REMOTE = "https://github.com/acme/app.git";
const PERSONAL_REMOTE = "https://github.com/octocat/private";
const PERSONAL_BINDING = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const LIVE_ROUTE = `https://broker.example.test/v1/git/personal/${"a".repeat(43)}`;
const CLOSED_ROUTE = `https://broker.example.test/v1/git/personal/${"z".repeat(43)}`;

const app = {
  kind: "repository" as const,
  uri: APP_REMOTE,
  ref: "main",
  mountPath: "repos/acme/app",
  githubInstallationId: 42,
  githubRepositoryId: 43,
};
const personal = {
  kind: "repository" as const,
  uri: PERSONAL_REMOTE,
  ref: "main",
  mountPath: "repos/octocat/private",
  provider: "github" as const,
  connectionType: "github_personal" as const,
  credentialBindingId: PERSONAL_BINDING,
  repositoryId: "101",
  access: "write" as const,
};
const appBinding = {
  credentialBindingId: "github-installation:42",
  provider: "github" as const,
  token: "app-token",
  providerBindingCount: 2,
};
const personalBinding = {
  credentialBindingId: PERSONAL_BINDING,
  provider: "github" as const,
  token: "person-pass",
  providerBindingCount: 2,
  transport: {
    kind: "http_broker" as const,
    repositories: [{ repositoryUri: PERSONAL_REMOTE, brokerUri: LIVE_ROUTE }],
  },
};
const unavailableBinding = {
  ...personalBinding,
  token: "",
  unavailable: REASON,
  transport: {
    kind: "http_broker" as const,
    repositories: [{ repositoryUri: PERSONAL_REMOTE, brokerUri: CLOSED_ROUTE }],
  },
};

async function withBox(run: (box: Awaited<ReturnType<typeof createBox>>) => Promise<void>) {
  const root = mkdtempSync(join(tmpdir(), "opengeni-personal-git-unavailable-"));
  try {
    await run(await createBox(root));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

async function createBox(root: string) {
  const home = join(root, "home");
  const workspace = join(root, "workspace");
  const realbin = join(root, "realbin");
  const origin = join(root, "origin");
  for (const directory of [workspace, realbin, origin]) mkdirSync(directory, { recursive: true });
  writeFileSync(join(realbin, "gh"), '#!/bin/sh\nprintf "GH=%s\\n" "${GH_TOKEN-unset}"\n', {
    mode: 0o755,
  });
  const shell = hostShellSession(home, {
    cwd: workspace,
    env: {
      PATH: `${join(home, ".opengeni", "bin")}:${realbin}:${process.env.PATH}`,
      GIT_TERMINAL_PROMPT: "0",
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: `url.file://${origin}.insteadOf`,
      GIT_CONFIG_VALUE_0: APP_REMOTE,
    },
    rewriteCommand: (cmd) => cmd.replaceAll("'/workspace/", `'${workspace}/`),
  });
  const seeded = await shell.exec({
    cmd: `git init -q -b main '${origin}' && git -C '${origin}' -c user.name=t -c user.email=t@example.test commit -q --allow-empty -m first`,
  });
  expect(seeded.exitCode).toBe(0);
  // The staged seeds live under the virtual /workspace, like every command path.
  const onHost = (path: string) => path.replace(/^\/workspace\//u, `${workspace}/`);
  const session = {
    ...shell,
    createEditor: () => ({
      createFile: async ({ path, diff }: { path: string; diff: string }) => {
        mkdirSync(dirname(onHost(path)), { recursive: true });
        writeFileSync(onHost(path), diff.replace(/^\+/gmu, ""), { mode: 0o600 });
      },
      updateFile: async () => undefined,
      deleteFile: async ({ path }: { path: string }) => rmSync(onHost(path), { force: true }),
    }),
  };
  const credentials = join(home, ".opengeni", "git-credentials", "sessions", "default");
  const hash = gitCredentialBindingHash(PERSONAL_BINDING);
  return {
    workspace,
    session: session as never,
    exec: shell.exec,
    credentials,
    tokenFile: join(credentials, `${hash}-token`),
    reasonFile: join(credentials, `${hash}-token-missing`),
    fill: async (url: string) => {
      const { host, pathname } = new URL(url);
      return await shell.exec({
        cmd: `printf 'protocol=https\\nhost=${host}\\npath=${pathname.slice(1)}\\n\\n' | GIT_ASKPASS=true git credential fill`,
      });
    },
  };
}

describe("a turn without the person's GitHub access in a managed sandbox", () => {
  test("other repositories clone and work; Git and gh for the person's stop with the reason", async () => {
    await withBox(async (box) => {
      // An earlier turn left a pass and a cloned folder.
      await refreshGitCredentialBindingTokenFiles(box.session, [personalBinding]);
      expect(readFileSync(box.tokenFile, "utf8")).toBe("person-pass");
      const folder = join(box.workspace, "repos/octocat/private");
      await box.exec({
        cmd: `git init -q '${folder}' && git -C '${folder}' remote add origin ${PERSONAL_REMOTE} && touch '${folder}/kept'`,
      });

      const notices: string[] = [];
      await runRepositoryCloneHook(box.session, [personal, app], {
        environment: {},
        gitCredentialBindings: [unavailableBinding, appBinding],
        onSetupNotice: (notice: string) => void notices.push(notice),
      } as never);

      expect(existsSync(join(box.workspace, "repos/acme/app/.git"))).toBe(true);
      expect(existsSync(join(folder, "kept"))).toBe(true);
      expect(notices).toEqual([
        `Not cloned or updated in this turn: /workspace/repos/octocat/private. ${REASON}`,
      ]);
      expect(existsSync(box.tokenFile)).toBe(false);
      for (const file of readdirSync(box.credentials)) {
        expect(readFileSync(join(box.credentials, file), "utf8")).not.toContain("person-pass");
      }

      for (const route of [CLOSED_ROUTE, LIVE_ROUTE]) {
        const filled = await box.fill(route);
        expect(filled.stdout).not.toMatch(/^password=./mu);
      }
      const denied = await box.fill(CLOSED_ROUTE);
      expect(denied.exitCode).not.toBe(0);
      expect(denied.stderr).toContain(REASON);
      expect((await box.fill(APP_REMOTE)).stdout).toContain("password=app-token");

      // gh in the person's repository never runs as the App.
      const gh = await box.exec({ cmd: `cd '${folder}' && gh pr list` });
      expect(gh.exitCode).toBe(2);
      expect(gh.stderr).toContain(REASON);
      expect(gh.output).not.toContain("app-token");
      const appGh = await box.exec({
        cmd: `cd '${join(box.workspace, "repos/acme/app")}' && git remote set-url origin ${APP_REMOTE} && gh pr list`,
      });
      expect(appGh.output).not.toContain(REASON);
      expect(appGh.stdout).toBe("GH=app-token\n");
    });
  }, 60_000);

  test("commits in the person's folder keep the person as author", async () => {
    await withBox(async (box) => {
      const folder = join(box.workspace, "repos/octocat/private");
      const author = async () => {
        const result = await box.exec({
          cmd: `git -C '${folder}' commit -q --allow-empty -m work && git -C '${folder}' log -1 --format='%an <%ae> %cn <%ce>'`,
        });
        return result.stdout.trim();
      };
      await box.exec({
        cmd: `git init -q '${folder}' && git -C '${folder}' remote add origin ${PERSONAL_REMOTE} && git -C '${folder}' -c user.name=t -c user.email=t@example.test commit -q --allow-empty -m first`,
      });
      const appWithIdentity = {
        ...appBinding,
        identity: { name: "app[bot]", email: "bot@example.test" },
      };
      const person = "Octo Person <person@example.test> Octo Person <person@example.test>";
      for (const [resources, other] of [
        [[personal, app], [appWithIdentity]],
        [[personal], []],
      ] as const) {
        const setup = async (binding: typeof personalBinding | typeof unavailableBinding) =>
          await runRepositoryCloneHook(box.session, [...resources], {
            environment: {},
            gitCredentialBindings: [binding, ...other],
          });
        await setup({
          ...personalBinding,
          identity: { name: "Octo Person", email: "person@example.test" },
        } as never);
        expect(await author()).toBe(person);
        await setup(unavailableBinding);
        expect(await author()).toBe(person);
      }
    });
  }, 60_000);

  test("a reason that can't be written still removes the pass and fails the write", async () => {
    await withBox(async (box) => {
      await refreshGitCredentialBindingTokenFiles(box.session, [personalBinding]);
      // A full disk, as the shell sees it.
      writeFileSync(join(box.workspace, "../realbin/mv"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
      await expect(
        refreshGitCredentialBindingTokenFiles(box.session, [unavailableBinding]),
      ).rejects.toThrow();
      expect(existsSync(box.tokenFile)).toBe(false);
    });
  }, 60_000);

  test("a pass takes the reason's place, and the reason takes the pass's", async () => {
    await withBox(async (box) => {
      await runRepositoryCloneHook(box.session, [personal], {
        environment: {},
        gitCredentialBindings: [{ ...unavailableBinding, providerBindingCount: 1 }],
      });
      expect(readFileSync(box.reasonFile, "utf8")).toBe(`${REASON}\n`);
      // The only binding is the person's: gh anywhere stops with the reason.
      const gh = await box.exec({ cmd: "gh api user" });
      expect(gh.exitCode).toBe(2);
      expect(gh.stderr).toContain(REASON);

      await refreshGitCredentialBindingTokenFiles(box.session, [personalBinding]);
      const allowed = await box.fill(CLOSED_ROUTE);
      expect(allowed.stdout).toContain("password=person-pass");
      expect(allowed.stderr).not.toContain(REASON);

      await refreshGitCredentialBindingTokenFiles(box.session, [
        { ...personalBinding, token: "", unavailable: "it's gone $(touch pwned) `x`" },
      ]);
      expect(existsSync(box.tokenFile)).toBe(false);
      const denied = await box.fill(CLOSED_ROUTE);
      expect(denied.stderr).toContain("it's gone $(touch pwned) `x`");
      expect(existsSync(join(box.workspace, "pwned"))).toBe(false);
    });
  }, 60_000);

  test("gh says why when access was lost after setup", async () => {
    await withBox(async (box) => {
      const folder = join(box.workspace, "repos/octocat/private");
      await box.exec({
        cmd: `git init -q '${folder}' && git -C '${folder}' remote add origin ${PERSONAL_REMOTE} && git -C '${folder}' -c user.name=t -c user.email=t@example.test commit -q --allow-empty -m first`,
      });
      await runRepositoryCloneHook(box.session, [personal], {
        environment: {},
        gitCredentialBindings: [{ ...personalBinding, providerBindingCount: 1 }],
      });
      await refreshGitCredentialBindingTokenFiles(box.session, [
        { ...personalBinding, token: "", unavailable: REASON },
      ]);
      const gh = await box.exec({ cmd: `cd '${folder}' && gh pr list` });
      expect(gh.exitCode).toBe(2);
      expect(gh.stderr).toContain(REASON);
      expect(gh.output).not.toContain("GH=");
    });
  }, 60_000);

  test("gh works again when access comes back after a setup without it", async () => {
    // Attaching a repository during an outage runs setup with the real routes.
    const held = { ...personalBinding, token: "", unavailable: REASON };
    for (const hadAccessBefore of [true, false]) {
      await withBox(async (box) => {
        const folder = join(box.workspace, "repos/octocat/private");
        await box.exec({
          cmd: `git init -q '${folder}' && git -C '${folder}' remote add origin ${PERSONAL_REMOTE} && git -C '${folder}' -c user.name=t -c user.email=t@example.test commit -q --allow-empty -m first`,
        });
        if (hadAccessBefore) {
          await runRepositoryCloneHook(box.session, [personal], {
            environment: {},
            gitCredentialBindings: [{ ...personalBinding, providerBindingCount: 1 }],
          });
        }
        await runRepositoryCloneHook(box.session, [personal, app], {
          environment: {},
          gitCredentialBindings: [held, appBinding],
        });
        const commands = [
          `cd '${folder}' && gh pr list`,
          "gh api user",
          `cd '${folder}' && OPENGENI_GIT_BINDING=${PERSONAL_BINDING} gh pr list`,
        ];
        for (const cmd of commands) {
          const stopped = await box.exec({ cmd });
          expect(stopped.exitCode).toBe(2);
          expect(stopped.stderr).toContain(REASON);
          expect(stopped.output).not.toContain("GH=");
        }
        await refreshGitCredentialBindingTokenFiles(box.session, [personalBinding]);
        for (const cmd of commands) {
          const allowed = await box.exec({ cmd });
          expect(allowed.stderr).not.toContain(REASON);
          expect(allowed.stdout).toBe("GH=opengeni-gateway\n");
        }
      });
    }
  }, 60_000);

  test("one account that covers one of two repositories: only the other one stops", async () => {
    const second = {
      ...personal,
      uri: "https://github.com/octocat/second",
      mountPath: "repos/octocat/second",
      repositoryId: "102",
    };
    const secondRoute = `https://broker.example.test/v1/git/personal/${"b".repeat(43)}`;
    const reason = `${REASON} It's $(touch pwned) \`x\``;
    const binding = (brokerUri: string, closed: boolean) => ({
      ...personalBinding,
      identity: { name: "Octo Person", email: "person@example.test" },
      transport: {
        kind: "http_broker" as const,
        repositories: [
          { repositoryUri: PERSONAL_REMOTE, brokerUri: LIVE_ROUTE },
          { repositoryUri: second.uri, brokerUri },
        ],
      },
      ...(closed ? { closed: { repositoryUris: [second.uri], message: reason } } : {}),
    });
    await withBox(async (box) => {
      const folder = join(box.workspace, "repos/octocat/private");
      const secondFolder = join(box.workspace, "repos/octocat/second");
      const appFolder = join(box.workspace, "repos/acme/app");
      const create = async (path: string, remote: string) =>
        await box.exec({
          cmd: `git init -q '${path}' && git -C '${path}' remote add origin ${remote} && git -C '${path}' -c user.name=t -c user.email=t@example.test commit -q --allow-empty -m first`,
        });
      await create(folder, PERSONAL_REMOTE);
      const setup = async (resources: unknown[], bindings: unknown[]) => {
        const notices: string[] = [];
        await runRepositoryCloneHook(
          box.session,
          resources as never,
          {
            environment: {},
            gitCredentialBindings: bindings,
            onSetupNotice: (notice: string) => void notices.push(notice),
          } as never,
        );
        return notices;
      };
      const all = [personal, second, app];
      const run = async (cwd: string, cmd: string) =>
        await box.exec({ cmd: `cd '${cwd}' && ${cmd}` });

      // Twice, as in two turns.
      for (let turn = 0; turn < 2; turn += 1) {
        expect(await setup(all, [binding(CLOSED_ROUTE, true), appBinding])).toEqual([
          `Not cloned or updated in this turn: /workspace/repos/octocat/second. ${reason}`,
        ]);
        expect(existsSync(secondFolder)).toBe(false);
        expect(readFileSync(box.tokenFile, "utf8")).toBe("person-pass");
        expect((await box.fill(LIVE_ROUTE)).stdout).toContain("password=person-pass");
        const denied = await box.fill(CLOSED_ROUTE);
        expect(denied.exitCode).not.toBe(0);
        expect(denied.stdout).not.toMatch(/^password=./mu);
        expect(denied.stderr).toContain(reason);
      }
      expect(existsSync(join(box.workspace, "pwned"))).toBe(false);

      // A clone from an earlier turn, or made by hand.
      await create(secondFolder, second.uri);
      await box.exec({ cmd: `git -C '${appFolder}' remote set-url origin ${APP_REMOTE}` });
      expect((await run(folder, "gh pr list")).stdout).toBe("GH=opengeni-gateway\n");
      expect((await run(appFolder, "gh pr list -R octocat/private")).stdout).toBe(
        "GH=opengeni-gateway\n",
      );
      for (const [cwd, cmd] of [
        [secondFolder, "gh pr list"],
        [appFolder, "gh pr list -R octocat/second"],
        [folder, "gh pr list -R octocat/second"],
      ] as const) {
        const stopped = await run(cwd, cmd);
        expect([cmd, stopped.exitCode === 0, stopped.stdout]).toEqual([cmd, false, ""]);
        expect(stopped.stderr).toContain(reason);
      }
      expect((await run(secondFolder, "gh pr list -R acme/app")).stdout).toBe("GH=app-token\n");

      // The next turn has access to it.
      expect(await setup(all, [binding(secondRoute, false), appBinding])).toEqual([]);
      expect((await box.fill(secondRoute)).stdout).toContain("password=person-pass");
      const allowed = await run(secondFolder, "gh pr list");
      expect(allowed.stdout).toBe("GH=opengeni-gateway\n");
      const identity = await run(secondFolder, "git config user.name");
      expect(identity.stdout).toBe("Octo Person\n");

      // And the one after that loses it again: its commits keep their author.
      await setup(all, [binding(CLOSED_ROUTE, true), appBinding]);
      expect((await run(secondFolder, "gh pr list")).stderr).toContain(reason);
      expect((await run(secondFolder, "git config user.name")).stdout).toBe("Octo Person\n");
      expect(
        readFileSync(
          join(
            box.credentials,
            `${closedGitCredentialBindingHash(PERSONAL_BINDING)}-token-missing`,
          ),
          "utf8",
        ),
      ).toBe(`${reason}\n`);

      // The person's account is the only credential of the chat.
      await setup(
        [personal, second],
        [{ ...binding(CLOSED_ROUTE, true), providerBindingCount: 1 }],
      );
      expect((await run(secondFolder, "gh pr list")).stderr).toContain(reason);
      expect((await run(folder, "gh pr list")).stdout).toBe("GH=opengeni-gateway\n");
      // The repository a command names decides, whichever folder it runs in.
      for (const cmd of ["gh pr list -R octocat/second", "gh api repos/octocat/second"]) {
        for (const cwd of [folder, box.workspace]) {
          const stopped = await run(cwd, cmd);
          expect([cmd, stopped.exitCode, stopped.stdout]).toEqual([cmd, 2, ""]);
          expect(stopped.stderr).toContain(reason);
        }
      }
      expect((await run(secondFolder, "gh pr list -R octocat/private")).stdout).toBe(
        "GH=opengeni-gateway\n",
      );
    });
  }, 120_000);

  test("two accounts: only the unavailable one stops", async () => {
    const otherRoute = `https://broker.example.test/v1/git/personal/${"b".repeat(43)}`;
    const other = {
      ...personal,
      uri: "https://github.com/hubot/private",
      mountPath: "repos/hubot/private",
      credentialBindingId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
      repositoryId: "102",
    };
    const otherBinding = {
      ...personalBinding,
      credentialBindingId: other.credentialBindingId,
      token: "other-pass",
      transport: {
        kind: "http_broker" as const,
        repositories: [{ repositoryUri: other.uri, brokerUri: otherRoute }],
      },
    };
    await withBox(async (box) => {
      // Already present, so setup needs no network for it.
      const folder = join(box.workspace, "repos/hubot/private");
      await box.exec({
        cmd: `git init -q '${folder}' && git -C '${folder}' remote add origin ${other.uri} && git -C '${folder}' -c user.name=t -c user.email=t@example.test commit -q --allow-empty -m first`,
      });
      await runRepositoryCloneHook(box.session, [personal, other], {
        environment: {},
        gitCredentialBindings: [unavailableBinding, otherBinding],
      });
      expect((await box.fill(otherRoute)).stdout).toContain("password=other-pass");
      expect((await box.fill(CLOSED_ROUTE)).stderr).toContain(REASON);
      // The reason in gh follows the pass here too.
      const gh = async (binding: string) =>
        (await box.exec({ cmd: `OPENGENI_GIT_BINDING=${binding} gh pr list` })).stderr;
      expect(await gh(PERSONAL_BINDING)).toContain(REASON);
      expect(await gh(other.credentialBindingId)).not.toContain(REASON);
      await refreshGitCredentialBindingTokenFiles(box.session, [personalBinding]);
      expect(await gh(PERSONAL_BINDING)).not.toContain(REASON);
      // By name too, from anywhere; the other account's never runs as the App.
      await refreshGitCredentialBindingTokenFiles(box.session, [unavailableBinding]);
      expect((await box.exec({ cmd: "gh pr list -R octocat/private" })).stderr).toContain(REASON);
      const named = await box.exec({ cmd: "gh pr list -R hubot/private" });
      expect(named.exitCode).toBe(2);
      expect(named.stderr).toContain("host-brokered for this repository");
    });
  }, 60_000);

  test("gh uses the credential of the repository the command names", async () => {
    await withBox(async (box) => {
      const folder = join(box.workspace, "repos/octocat/private");
      const appFolder = join(box.workspace, "repos/acme/app");
      await box.exec({
        cmd: `git init -q '${folder}' && git -C '${folder}' remote add origin ${PERSONAL_REMOTE} && git -C '${folder}' -c user.name=t -c user.email=t@example.test commit -q --allow-empty -m first`,
      });
      // Attached without a credential of its own, and already present.
      const open = {
        kind: "repository" as const,
        uri: "https://github.com/octo/open",
        ref: "main",
        mountPath: "repos/octo/open",
      };
      const openFolder = join(box.workspace, open.mountPath);
      await box.exec({
        cmd: `git init -q '${openFolder}' && git -C '${openFolder}' remote add origin ${open.uri} && git -C '${openFolder}' -c user.name=t -c user.email=t@example.test commit -q --allow-empty -m first`,
      });
      await runRepositoryCloneHook(box.session, [personal, app, open], {
        environment: {},
        gitCredentialBindings: [personalBinding, appBinding],
      });
      await box.exec({ cmd: `git -C '${appFolder}' remote set-url origin ${APP_REMOTE}` });
      const names = (repository: string) => [
        `gh pr list -R ${repository}`,
        `gh pr list -R${repository}`,
        `gh pr create -R ${repository} --title '-Remove x'`,
        `gh -R ${repository.toUpperCase()} pr list`,
        `gh pr list --repo ${repository} --web`,
        `gh pr list --repo=github.com/${repository}`,
        `gh pr list -R https://github.com/${repository}.git`,
        `gh pr list -R git@github.com:${repository}.git`,
        `GH_REPO=${repository} gh pr list`,
        `GH_REPO=${repository} gh api 'repos/{owner}/{repo}/pulls'`,
        `gh pr view https://github.com/${repository}/pull/3#issuecomment-1`,
        `gh pr view --web https://www.github.com/${repository}/pull/3?w=1`,
        `gh repo view ${repository}`,
        `gh repo clone ${repository} -- --depth 1`,
        `gh api repos/${repository}/pulls`,
        `gh api -X POST /repos/${repository}/issues -f title=x`,
        `gh api https://api.github.com/repos/${repository}`,
        `gh api -XPOST repos/${repository}/issues`,
        `gh api -i --verbose repos/${repository}`,
        `gh api --hostname github.com repos/${repository}`,
        `gh api repos/${repository} --hostname=github.com`,
        `gh pr merge --admin --squash https://github.com/${repository}/pull/3`,
        `gh pr merge -s -d https://github.com/${repository}/pull/3`,
        `gh pr review -a https://github.com/${repository}/pull/3`,
        `gh repo fork --clone ${repository}`,
        `gh pr checkout --force https://github.com:443/${repository}/pull/3`,
        `gh run view --log https://github.com/${repository}/actions/runs/3`,
        `GH_REPO=other/unrelated gh pr list -R ${repository}`,
      ];
      const run = async (cwd: string, cmd: string) =>
        await box.exec({ cmd: `cd '${cwd}' && ${cmd}` });
      const PERSON = "GH=opengeni-gateway\n";
      const APP = "GH=app-token\n";

      for (const cmd of names("octocat/private")) {
        expect([cmd, (await run(appFolder, cmd)).stdout]).toEqual([cmd, PERSON]);
      }
      for (const cwd of [folder, box.workspace]) {
        for (const cmd of names("acme/app")) {
          expect([cmd, (await run(cwd, cmd)).stdout]).toEqual([cmd, APP]);
        }
      }

      // Not a named attached repository: the folder decides, as before.
      for (const cmd of [
        "gh pr list",
        "gh pr list -R",
        "gh pr list -R other/unrelated",
        "gh pr list -R octocat/private-2",
        "gh pr list -R 'octocat/priv*'",
        "gh pr list -R ghe.example.test/octocat/private",
        "gh pr create --body https://github.com/octocat/private/pull/3",
        "gh pr create -b https://github.com/octocat/private/pull/3 --title x",
        "gh pr checks -i https://github.com/octocat/private/pull/3",
        "gh pr list -s https://github.com/octocat/private/pull/3",
        "gh api --hostname ghe.example.test repos/octocat/private",
        "gh api repos/octocat/private --hostname=ghe.example.test",
        "gh issue transfer 3 https://github.com/octocat/private",
        "gh label clone https://github.com/octocat/private",
        "gh search code octocat/private",
        "gh alias set x -- -R octocat/private",
      ]) {
        expect([cmd, (await run(appFolder, cmd)).stdout]).toEqual([cmd, APP]);
      }
      for (const cmd of [
        "gh pr list -R other/unrelated",
        "gh pr list -R octo/open",
        "gh pr create --body https://github.com/acme/app/pull/3",
      ]) {
        expect([cmd, (await run(folder, cmd)).stdout]).toEqual([cmd, PERSON]);
      }
      // An explicit binding still wins.
      const explicit = "OPENGENI_GIT_BINDING=github-installation:42 gh pr list -R octocat/private";
      expect((await run(folder, explicit)).stdout).toBe(APP);

      // Without the person's access the named repository stops, never the App.
      await runRepositoryCloneHook(box.session, [personal, app], {
        environment: {},
        gitCredentialBindings: [unavailableBinding, appBinding],
      });
      for (const kit of [true, false]) {
        if (!kit) await box.exec({ cmd: 'rm "$HOME"/.opengeni/bin/gh-gateway-*.sh' });
        for (const cmd of names("octocat/private")) {
          const stopped = await run(appFolder, cmd);
          expect([cmd, stopped.exitCode, stopped.stdout]).toEqual([cmd, 2, ""]);
          expect(stopped.stderr).toContain(REASON);
        }
        expect((await run(folder, "gh pr list -R acme/app")).stdout).toBe(APP);
      }
    });
  }, 120_000);

  test("a repository attached with two credentials isn't picked by name", () => {
    const both = {
      ...app,
      uri: "https://github.com/Octocat/Private.git",
      mountPath: "repos/both",
    };
    const lines = ghNamedRepositoryCommandLines(
      [personal, app, both],
      [personalBinding, appBinding],
    ).join("\n");
    expect(lines).toContain("github.com/acme/app");
    expect(lines).not.toContain("github.com/octocat/private");
  });

  test("setting up only the person's repository still fits one command", async () => {
    const commands: string[] = [];
    const session = {
      exec: async ({ cmd }: { cmd: string }) => {
        commands.push(cmd);
        return { output: "", stdout: "", stderr: "", exitCode: 0 };
      },
      createEditor: () => ({
        createFile: async () => undefined,
        updateFile: async () => undefined,
        deleteFile: async () => undefined,
      }),
    };
    for (const binding of [personalBinding, unavailableBinding]) {
      commands.length = 0;
      await runRepositoryCloneHook(session as never, [personal], {
        environment: {},
        gitCredentialBindings: [binding],
      });
      expect(commands).toHaveLength(1);
    }
  });

  test("a later turn without the person's access sets up in one command", async () => {
    await withBox(async (box) => {
      const kits = join(box.workspace, "..", "home", ".opengeni", "bin");
      for (const turn of [1, 2]) {
        const commands: string[] = [];
        const session = {
          ...(box.session as object),
          exec: async (args: { cmd: string }) => {
            commands.push(args.cmd);
            return await box.exec(args);
          },
        };
        await runRepositoryCloneHook(session as never, [personal], {
          environment: {},
          gitCredentialBindings: [{ ...unavailableBinding, providerBindingCount: 1 }],
        });
        if (turn > 1) expect(commands).toHaveLength(1);
        // The gateway kit still arrives, for `gh` once access is back.
        const installed = readdirSync(kits).filter((name) => name.startsWith("gh-gateway-"));
        expect(installed).toHaveLength(1);
        rmSync(join(kits, installed[0]!));
      }
    });
  }, 60_000);

  test("gh gives the reason on a box without Node.js or Bun", async () => {
    await withBox(async (box) => {
      await runRepositoryCloneHook(box.session, [personal], {
        environment: {},
        gitCredentialBindings: [{ ...unavailableBinding, providerBindingCount: 1 }],
      });
      const gh = await box.exec({
        cmd: [
          'tools="$HOME/tools"; mkdir -p "$tools"',
          'for tool in sh cat git readlink sed cut tr mkdir touch dirname basename sha256sum; do ln -s "$(command -v "$tool")" "$tools/$tool"; done',
          'printf \'#!/bin/sh\\nexit 0\\n\' > "$tools/gh"; chmod 755 "$tools/gh"',
          'PATH="$HOME/.opengeni/bin:$tools" gh api user',
        ].join("\n"),
      });
      expect(gh.stderr).toContain(REASON);
      expect(gh.exitCode).toBe(2);
    });
  }, 60_000);

  test("the same repository attached twice is covered by its one route", () => {
    const script = repositoryCloneCommand(
      [personal, { ...personal, mountPath: "repos/octocat/second" }, app],
      [unavailableBinding, appBinding],
    );
    const clones = script.split("\n").filter((line) => line.startsWith("start_repository_clone '"));
    expect(clones).toHaveLength(1);
    expect(clones[0]).toContain(APP_REMOTE);
  });
});
