import {
  blocks,
  bullets,
  sentences,
  type AgentPromptContext,
  type AgentPromptModule,
} from "../types";

/**
 * Which GitHub identity each mounted repository acts as, and what that means
 * for tools. Absent unless a repository is mounted as the person, so App-only
 * sessions keep their prompt bytes.
 */
function repositoryIdentityBlock(context: AgentPromptContext): string | null {
  const identities = context.resources.repositoryIdentities ?? [];
  const personal = identities.some((repository) => repository.identity === "personal");
  if (!personal) return null;
  const app = identities.some((repository) => repository.identity === "app");
  if (context.resources.connectedMachine && !context.resources.managedSandbox) {
    return blocks(
      "GitHub identity per repository on this machine:",
      bullets(
        ...identities.map(
          (repository) =>
            `\`${repository.path}\`: git over this https remote (or its .git spelling) acts as the person${repository.login ? ` (@${repository.login})` : ""}, through Your GitHub.`,
        ),
      ),
      sentences(
        'So that commits to these repositories appear under the person\'s name, pass their identity on each git command that makes commits (commit, merge, rebase, cherry-pick): `git -c user.name="$OPENGENI_PERSONAL_GIT_NAME" -c user.email="$OPENGENI_PERSONAL_GIT_EMAIL" commit ...` (in PowerShell, `$env:OPENGENI_PERSONAL_GIT_NAME` and `$env:OPENGENI_PERSONAL_GIT_EMAIL`). Don\'t write it to a clone\'s config, which other worktrees of that clone share.',
        "Before pushing one, check that `git remote get-url --push --all <remote>` for the remote you push to shows only `/v1/git/personal/` routes; any other URL (an SSH remote or the machine's own rewrite) pushes with the machine's identity.",
        "Other remotes use the machine's own Git credentials.",
        // Whether gh acts as the person depends on the machine's agent, so the
        // workspace layout says it; this text stays the same for every machine.
        "For pull requests, reviews and other GitHub API work on these repositories, use the github_personal__* tools, or gh where the workspace layout says it acts as the person.",
      ),
    );
  }
  return blocks(
    "GitHub identity per mounted repository:",
    bullets(
      ...identities.map((repository) =>
        repository.identity === "personal"
          ? `\`${repository.path}\`: as the person${repository.login ? ` (@${repository.login})` : ""}, through Your GitHub. Commits, branches, pull requests and reviews appear under their name.`
          : `\`${repository.path}\`: as the workspace's GitHub app. Work appears as its bot.`,
      ),
    ),
    sentences(
      context.resources.managedSandbox
        ? "On repositories mounted as the person, git and gh (including gh api) act as the person, as on their own computer; the github_personal__* tools act as them too."
        : "On repositories mounted as the person, use plain git and the github_personal__* tools; gh and raw GitHub API calls do not act as the person and must not be used there.",
      context.resources.managedSandbox &&
        "Force-pushing or deleting a non-default branch there follows the person's GitHub settings; the default branch and tags wait for their approval.",
      app && "On GitHub app repositories, use the github_app__* tools.",
    ),
  );
}

/**
 * Repository resources, Git provider credentials, or a Connected Machine (which
 * owns its own checkouts): mount paths, provider CLIs, branch/pull-request
 * policy, and Git safety.
 */
export const repositoriesModule: AgentPromptModule = {
  id: "repositories",
  applies: (context) =>
    context.resources.repositories ||
    context.resources.gitCredentials ||
    context.resources.connectedMachine,
  render: (context) =>
    blocks(
      "# Repositories and Git",
      sentences(
        context.resources.repositories &&
          "Repository resources are mounted under repos/<host>/<owner>/<repo> unless the session specifies another collision-free mount path.",
        context.resources.managedSandbox &&
          "Provider CLIs such as gh, glab, and az may be pre-authenticated by the host through brokered git credentials or a sandbox preparation profile; try them before asking for credentials.",
        "When the Git repository you change has a remote and git provider credentials are available, work on a focused branch and open a pull request.",
        "Otherwise leave changes in the working tree and do not create or mention branches, commits, or pull requests unless the user asks; if the repository has a remote, say the changes are not pushed, and if the user asks for something you cannot make, say what blocks it.",
      ),
      repositoryIdentityBlock(context),
      "You may find yourself working in a dirty worktree. Existing or new changes belong to the user unless you know otherwise, so you preserve them, ignore unrelated edits, and work carefully with anything that overlaps your task. If you cannot work around them you escalate to the user.",
      "Never use destructive commands like `git reset --hard` or `git checkout --` unless the user has clearly asked for that operation. If the request is ambiguous, ask for approval first. You prefer non-interactive git commands.",
    ),
};
