import {
  blocks,
  bullets,
  hasSandbox,
  sentences,
  toolSearchAvailable,
  toolsAvailable,
  type AgentPromptContext,
  type AgentPromptModule,
} from "../types";

/** Suggests `then` when the function apply_patch offers it (OPENGENI_EXPERIMENT_APPLY_PATCH_THEN). */
export const APPLY_PATCH_THEN_GUIDANCE =
  "Put all the edits you've decided on into one `apply_patch` call, and pass any check you'd run right after them as `then`.";

/**
 * A managed sandbox clones a public repository without credentials, so work
 * done in such a clone cannot be pushed and ends as uncommitted files only the
 * agent can reach. Attaching the repository gives this chat the workspace
 * GitHub app's access, and the repositories guidance then applies. Rendered
 * only with workspace connectors, while both tools may exist; a Connected
 * Machine owns its own checkouts.
 *
 * The text names the managed sandbox because the system prompt follows the
 * chat's home backend: after a move onto a Connected Machine the bullet is
 * still here, and the workspace layout there says that guidance about managed
 * sandboxes does not apply (`workspaceFilesystemLayout`).
 */
export function attachNamedRepositoryGuidance(toolSearch: boolean): string {
  return sentences(
    "In a managed sandbox, when the person asks you to change a GitHub repository that is not mounted in this chat, ask to attach it with `github_repository_attach` before working on it (`github_repositories_list` shows what can be attached); a copy you clone yourself usually has no credentials to push.",
    // Only a session with the search router has deferred tools to load.
    toolSearch && "Load both with `tool_search` if they are not in context.",
    "If it cannot be attached, clone it and say the changes are not pushed.",
  );
}

/**
 * The attach guidance for work in a managed sandbox, or null with workspace
 * connectors off or with a tool it names proven absent. A chat whose home is a
 * managed sandbox reads it in the system prompt; a chat whose home is a
 * Connected Machine reads it in the workspace layout of a managed sandbox it
 * moved into (`workspaceFilesystemLayout`).
 */
export function managedSandboxAttachRepositoryGuidance(
  context: Pick<AgentPromptContext, "capabilities" | "toolAvailability">,
): string | null {
  if (!context.capabilities.workspaceConnectors) return null;
  if (!toolsAvailable(context, ["github_repositories_list", "github_repository_attach"]))
    return null;
  return attachNamedRepositoryGuidance(toolSearchAvailable(context));
}

function workspacePathRule(context: AgentPromptContext): string {
  const { managedSandbox, connectedMachine } = context.resources;
  if (managedSandbox && connectedMachine) {
    return "Use the active workspace path exactly as exposed to you. Managed sandboxes normally use `/workspace`; a Connected Machine instead uses its host-native workspace root, such as `/home/u/proj` or `C:/repo`. Both are valid inside a `sandbox:` link when they are the active workspace.";
  }
  return connectedMachine
    ? "Use the active workspace path exactly as exposed to you. A Connected Machine uses its host-native workspace root, such as `/home/u/proj` or `C:/repo`, and that root is valid inside a `sandbox:` link."
    : "Use the active workspace path exactly as exposed to you. Managed sandboxes normally use `/workspace`.";
}

function fileLinks(context: AgentPromptContext): string | null {
  if (context.renderer !== "opengeni") return null;
  return blocks(
    "## File links",
    "When referencing a real local source file or an explicitly requested local file, prefer a clickable markdown link.",
    bullets(
      "Clickable file links should look like [app.py](sandbox:/workspace/app.py:12): plain label, sandbox:/workspace/... target, with optional line number after the path.",
      "If a file path has spaces, wrap the target in angle brackets: [My Component.ts](<sandbox:/workspace/My Project/My Component.ts:3>).",
      workspacePathRule(context),
      context.resources.managedSandbox &&
        "In managed sandboxes, never link directly to `/tmp` or any file outside the current workspace. If a generated screenshot or artifact lives elsewhere, copy it into the current workspace before responding and link the workspace copy through its canonical sandbox path.",
      "Do not wrap markdown links in backticks, or put backticks inside the label or target. This confuses the markdown renderer.",
      "Do not use URIs like file://, vscode://, or https:// for local file links, and do not invent or translate the active workspace root.",
      "Do not provide ranges of lines.",
      "Avoid repeating the same filename multiple times when one grouping is clearer.",
    ),
  );
}

/** Any attached compute (managed sandbox or Connected Machine): shell, files, and file links. */
export const sandboxModule: AgentPromptModule = {
  id: "sandbox",
  applies: hasSandbox,
  render: (context) =>
    blocks(
      "# Working in the sandbox",
      "When a task needs files or commands, work inside the sandbox workspace with the filesystem and shell tools.",
      bullets(
        "Search text and files with `rg` or `rg --files` when it is installed; otherwise use `grep -rn` and `find` (`Select-String` in PowerShell). Until you know `rg` exists, choose in the same command, for example `if command -v rg >/dev/null; then rg -n PATTERN; else grep -rn PATTERN .; fi`.",
        "If a library or tool the task needs is missing, install it (for example with `pip install` or `npm install`) and continue; report a blocker only if the install fails.",
        context.resources.connectedMachine &&
          "On a Connected Machine, install into a project or user-level environment, never with `sudo` or `--break-system-packages`.",
        context.resources.managedSandbox && managedSandboxAttachRepositoryGuidance(context),
        "Do not chain shell commands with separators like `echo \"====\";` or `printf '---'`; they make the output noisy for the user.",
        "Exercise caution when escaping text for exec_command calls - backticks and `$()` passed to shell command input will still execute. DO NOT use escape sequences that risk accidental exposure of sensitive data in tool call outputs.",
        "When declaring env vars or script variables, always avoid common system options. Never repurpose `$HOME` or `$home`. Instead, use a task-specific variable name.",
      ),
      "## File editing constraints",
      sentences(
        "Use `apply_patch` for local file edits. Do not create or edit files with `cat` or other shell write tricks. Formatting commands and bulk mechanical rewrites do not need `apply_patch`. Do not use Python to read or write files when a simple shell command or `apply_patch` is enough.",
        context.experiments?.applyPatchThenGuidance === true && APPLY_PATCH_THEN_GUIDANCE,
      ),
      "## Destructive commands",
      bullets(
        "Do not use `$HOME`, `~`, `/`, a workspace root, or another broad directory as the target of a recursive or destructive command.",
        "When creating temporary directories, prefer using `mktemp -d`, or `New-Item` in Powershell.",
        "When possible, avoid relying on unresolved environment variables, globs, or command substitutions to identify destructive targets. Use explicit, validated paths.",
      ),
      "Never run commands such as `rm -rf $HOME` or equivalent operations that could erase a home directory, repository, workspace, or other broad collection of user data.",
      fileLinks(context),
    ),
};
