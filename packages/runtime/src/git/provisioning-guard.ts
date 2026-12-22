/**
 * Git credential provisioning writes `$HOME/.opengeni` and rewrites the executing
 * user's global Git configuration (`credential.helper`, `credential.useHttpPath`,
 * `include.path`). Inside a managed sandbox HOME is the sandbox's own home, so that
 * is the intended setup. Anywhere else it is destructive: executed on a developer
 * or host machine, the empty `credential.helper` reset silently removes the user's
 * own credential helpers. The generated scripts therefore refuse to run unless the
 * command explicitly targets a sandbox, and only the sandbox lifecycle hooks below
 * add that target. It is a plain, unexported shell assignment in the command text:
 * it never enters the manifest environment and child processes never inherit it.
 */
const SANDBOX_GIT_PROVISIONING_TARGET_ASSIGNMENT = "OPENGENI_GIT_PROVISIONING_TARGET=sandbox";

export function sandboxGitProvisioningGuardLines(): string[] {
  return [
    'if [ "${OPENGENI_GIT_PROVISIONING_TARGET:-}" != sandbox ]; then',
    '  echo "Refusing to provision Opengeni Git credentials into HOME=${HOME:-unset} and its global Git config: this script only runs as an Opengeni sandbox lifecycle command (OPENGENI_GIT_PROVISIONING_TARGET=sandbox)." >&2',
    "  exit 78",
    "fi",
  ];
}

/** Marks a Git provisioning script as a sandbox lifecycle command. Every caller runs
 *  the result through a sandbox session's exec, never on the host. */
export function sandboxGitProvisioningCommand(command: string): string {
  return ["set +x", SANDBOX_GIT_PROVISIONING_TARGET_ASSIGNMENT, command].join("\n");
}
