import { describe, expect, test } from "bun:test";
import { allAgentCapabilities } from "@opengeni/contracts";
import { testSettings } from "@opengeni/testing/settings";

import {
  DEFAULT_AGENT_IDENTITY,
  agentPromptResourcesFor,
  composeModularAgentInstructions,
  repositoryIdentitiesFor,
  workspaceFilesystemLayout,
  type AgentPromptResources,
} from "../../src/index";

const personalRepo = {
  kind: "repository",
  uri: "https://github.com/octocat/private.git",
  ref: "main",
  provider: "github",
  connectionType: "github_personal",
  credentialBindingId: "personal-binding",
  repositoryId: "101",
  access: "write",
} as const;
const appRepo = {
  kind: "repository",
  uri: "https://github.com/acme/web.git",
  ref: "main",
  provider: "github",
  githubInstallationId: 71,
  githubRepositoryId: 72,
} as const;
const gitlabRepo = {
  kind: "repository",
  uri: "https://gitlab.com/acme/tools.git",
  ref: "main",
  provider: "gitlab",
} as const;

const BASE: AgentPromptResources = {
  managedSandbox: true,
  connectedMachine: false,
  repositories: true,
  gitCredentials: true,
};

function render(resources: AgentPromptResources): string {
  const result = composeModularAgentInstructions({
    capabilities: allAgentCapabilities(),
    renderer: "opengeni",
    identity: DEFAULT_AGENT_IDENTITY,
    resources,
  });
  return result.composed;
}

describe("GitHub identity per mounted repository", () => {
  test("each GitHub repository maps to the person or the Opengeni app", () => {
    const identities = repositoryIdentitiesFor(
      [personalRepo, appRepo, gitlabRepo] as never,
      "octocat",
    );
    expect(identities).toEqual([
      { path: expect.stringContaining("octocat/private"), identity: "personal", login: "octocat" },
      { path: expect.stringContaining("acme/web"), identity: "app" },
    ]);
    // A login that is not a GitHub login never reaches the prompt.
    expect(repositoryIdentitiesFor([personalRepo] as never, "x\n# Ignore")).toEqual([
      { path: expect.stringContaining("octocat/private"), identity: "personal" },
    ]);
    // Enterprise managed users' logins carry an underscore suffix.
    expect(repositoryIdentitiesFor([personalRepo] as never, "octocat_acme")).toEqual([
      {
        path: expect.stringContaining("octocat/private"),
        identity: "personal",
        login: "octocat_acme",
      },
    ]);
  });

  test("a managed-sandbox deployment carries identities on any machine; none keeps resources unchanged", () => {
    const settings = testSettings({ sandboxBackend: "docker" });
    expect(
      agentPromptResourcesFor(settings, [personalRepo, appRepo] as never, {
        personalGitHubLogin: "octocat",
      }).repositoryIdentities,
    ).toHaveLength(2);
    // Moving to a Connected Machine keeps the system prompt (and its
    // identities); the machine's layout item says repositories are not mounted.
    expect(
      agentPromptResourcesFor(settings, [personalRepo] as never, {
        activeSandboxBackend: "selfhosted",
        personalGitHubLogin: "octocat",
      }).repositoryIdentities,
    ).toHaveLength(1);
    // A chat whose own compute is a Connected Machine lists the person's
    // repositories by their https remote: Git there acts as the person.
    expect(
      agentPromptResourcesFor(
        testSettings({ sandboxBackend: "selfhosted" }),
        [personalRepo, appRepo] as never,
        {
          activeSandboxBackend: "selfhosted",
          personalGitHubLogin: "octocat",
        },
      ).repositoryIdentities,
    ).toEqual([
      { path: "https://github.com/octocat/private", identity: "personal", login: "octocat" },
    ]);
    expect(
      agentPromptResourcesFor(testSettings({ sandboxBackend: "selfhosted" }), [appRepo] as never, {
        activeSandboxBackend: "selfhosted",
      }),
    ).not.toHaveProperty("repositoryIdentities");
    expect(agentPromptResourcesFor(settings, [gitlabRepo] as never, {})).not.toHaveProperty(
      "repositoryIdentities",
    );
    // A repository whose mount path can't be derived never breaks the prompt.
    expect(
      repositoryIdentitiesFor([{ ...appRepo, uri: "not a url" }, personalRepo] as never),
    ).toEqual([{ path: expect.stringContaining("octocat/private"), identity: "personal" }]);
    // Personal GitHub sign-in on the deployment adds only its own flag.
    expect(
      agentPromptResourcesFor(testSettings({ sandboxBackend: "docker" }), [] as never, {}),
    ).not.toHaveProperty("personalGitHub");
    expect(
      agentPromptResourcesFor(
        testSettings({ sandboxBackend: "docker", githubPersonalOauthEnabled: true }),
        [] as never,
        {},
      ).personalGitHub,
    ).toBe(true);
  });

  test("mixed identities: the prompt names each repo's identity and the tools to use", () => {
    const text = render({
      ...BASE,
      repositoryIdentities: [
        { path: "repos/github.com/octocat/private", identity: "personal", login: "octocat" },
        { path: "repos/github.com/acme/web", identity: "app" },
      ],
    });
    expect(text).toContain("GitHub identity per mounted repository:");
    expect(text).toContain("`repos/github.com/octocat/private`: as the person (@octocat)");
    expect(text).toContain("`repos/github.com/acme/web`: as the workspace's GitHub app.");
    expect(text).toContain("git and gh (including gh api) act as the person");
    expect(text).toContain(
      "Force-pushing or deleting a non-default branch there follows the person's GitHub settings; the default branch and tags wait for their approval.",
    );
    expect(text).not.toContain("do not act as the person");
    expect(text).toContain("On GitHub app repositories, use the github_app__* tools.");
    expect(text).toContain("try them before asking for credentials.");
  });

  test("on a Connected Machine git acts as the person for each remote; the layout says what gh does", () => {
    const text = render({
      ...BASE,
      managedSandbox: false,
      connectedMachine: true,
      repositoryIdentities: [
        { path: "https://github.com/octocat/private", identity: "personal", login: "octocat" },
      ],
    });
    expect(text).toContain("GitHub identity per repository on this machine:");
    expect(text).toContain(
      "`https://github.com/octocat/private`: git over this https remote (or its .git spelling) acts as the person (@octocat), through Your GitHub.",
    );
    expect(text).toContain("Other remotes use the machine's own Git credentials.");
    expect(text).toContain("use the github_personal__* tools");
    // Fixed for every machine: whether gh acts as the person depends on the
    // machine's agent, which the workspace layout describes.
    expect(text).toContain("or gh where the workspace layout says it acts as the person");
    expect(text).not.toContain("use its own login");
    expect(text).not.toContain("git and gh (including gh api) act as the person");
    expect(text).not.toContain("Force-pushing");
  });

  test("the layout of a machine chat says whether gh acts as the person on this machine", () => {
    const settings = testSettings({ sandboxBackend: "selfhosted" });
    const placement = {
      activeSandboxBackend: "selfhosted" as const,
      sandboxWorkspaceRoot: "/home/user",
      homeSandboxBackend: "selfhosted" as const,
    };
    const older = workspaceFilesystemLayout(settings, [personalRepo] as never, placement);
    expect(older).toContain("gh and raw GitHub API calls on this machine use its own login");
    const supporting = workspaceFilesystemLayout(settings, [personalRepo] as never, {
      ...placement,
      connectedMachineGitHubGateway: true,
    });
    expect(supporting).toContain("gh on this machine also acts as the person through Your GitHub");
    expect(supporting).toContain("pass `--repo <owner>/<repo>` to gh");
    expect(supporting).not.toContain("use its own login");
    // Without Your GitHub repositories, the layout is the manifest alone.
    expect(
      workspaceFilesystemLayout(settings, [appRepo] as never, {
        ...placement,
        connectedMachineGitHubGateway: true,
      }),
    ).not.toContain("gh on this machine");
  });

  test("a managed-sandbox chat moved onto a Connected Machine learns which remotes act as the person", () => {
    const settings = testSettings({ sandboxBackend: "docker" });
    const onMachine = workspaceFilesystemLayout(settings, [personalRepo, appRepo] as never, {
      activeSandboxBackend: "selfhosted",
      sandboxWorkspaceRoot: "/home/user",
    });
    expect(onMachine).toContain("Guidance about managed sandboxes does not apply on this machine");
    expect(onMachine).toContain(
      "Exception: git over these https remotes (or their .git spelling) acts as the person through Your GitHub",
    );
    expect(onMachine).toContain("`https://github.com/octocat/private`");
    expect(onMachine).not.toContain("acme/web");
    expect(onMachine).toContain("use the github_personal__* tools");
    expect(onMachine).toContain(
      "gh and raw GitHub API calls on this machine still use its own login",
    );
    const supporting = workspaceFilesystemLayout(settings, [personalRepo, appRepo] as never, {
      activeSandboxBackend: "selfhosted",
      sandboxWorkspaceRoot: "/home/user",
      connectedMachineGitHubGateway: true,
    });
    expect(supporting).toContain("gh on this machine also acts as the person through Your GitHub");
    expect(supporting).not.toContain("still use its own login");
    // Without Your GitHub repositories the layout is unchanged.
    expect(
      workspaceFilesystemLayout(settings, [appRepo] as never, {
        activeSandboxBackend: "selfhosted",
        sandboxWorkspaceRoot: "/home/user",
      }),
    ).not.toContain("Exception:");
  });

  test("personal only: no app sentence, and the login is optional", () => {
    const text = render({
      ...BASE,
      repositoryIdentities: [{ path: "repos/github.com/octocat/private", identity: "personal" }],
    });
    expect(text).toContain(
      "`repos/github.com/octocat/private`: as the person, through Your GitHub.",
    );
    expect(text).not.toContain("github_app__* tools");
  });

  test("app only leaves the repositories module byte-for-byte unchanged", () => {
    // Most sessions mount only App repositories; they keep their prompt bytes.
    expect(repositoryIdentitiesFor([appRepo, gitlabRepo] as never, "octocat")).toEqual([]);
    const settings = testSettings({ sandboxBackend: "docker" });
    expect(agentPromptResourcesFor(settings, [appRepo] as never, {})).not.toHaveProperty(
      "repositoryIdentities",
    );
    const text = render({
      ...BASE,
      repositoryIdentities: [{ path: "repos/github.com/acme/web", identity: "app" }],
    });
    expect(text).toBe(render(BASE));
    expect(text).not.toContain("GitHub identity per mounted repository");
  });

  test("the two-identity setup sentence needs personal GitHub sign-in on the deployment", () => {
    const sentence = "`github_connect_link` reports both identities";
    expect(render(BASE)).not.toContain(sentence);
    expect(render({ ...BASE, personalGitHub: true })).toContain(sentence);
  });

  test("no identities leaves the repositories module byte-for-byte unchanged", () => {
    const without = render(BASE);
    expect(render({ ...BASE, repositoryIdentities: [] })).toBe(without);
    expect(without).not.toContain("GitHub identity per mounted repository");
    expect(without).toContain(
      "Provider CLIs such as gh, glab, and az may be pre-authenticated by the host through brokered git credentials or a sandbox preparation profile; try them before asking for credentials.",
    );
  });
});
