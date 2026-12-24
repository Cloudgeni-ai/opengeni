import { gitTokenSeedExportPrefix } from "../src/git/credential-bindings";
import type { GitTokenSeeds } from "../src/git/credential-seeds";
import { sandboxGitProvisioningGuardLines } from "../src/git/provisioning-guard";
import { gitCredentialTokenWriterCommandLines } from "../src/git/token-writer";
import { platformGitCredentialSetupLines } from "../src/sandbox/platform-credentials";

/**
 * The part of the repository clone hook that writes provider tokens, on its
 * own: the credential directory's setup lines, then the token writer.
 */
export function gitProviderTokenWriteCommand(seeds: GitTokenSeeds): string {
  return [
    "set +x",
    gitTokenSeedExportPrefix(seeds),
    "set -eu",
    ...sandboxGitProvisioningGuardLines(),
    'export HOME="${HOME:-/workspace}"',
    ...platformGitCredentialSetupLines(),
    ...gitCredentialTokenWriterCommandLines(),
  ].join("\n");
}
