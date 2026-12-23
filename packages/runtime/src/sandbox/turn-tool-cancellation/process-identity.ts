import { parseExecBannerExitCode } from "../exec-banner";
import { execOutput } from "./command-results";
import { processInspectionCommandLines, singleQuote } from "./shell-scripts";
import type { ActiveShellSession, ShellProcessIdentity } from "./types";

export function safeProcessIdentity(raw: string): ShellProcessIdentity | null {
  if (parseExecBannerExitCode(raw) !== 0) return null;
  const match = execOutput(raw)
    .trim()
    .match(/^(\d+)\s+(\d+)$/);
  if (!match) return null;
  const pid = Number.parseInt(match[1]!, 10);
  const processGroupId = Number.parseInt(match[2]!, 10);
  return Number.isSafeInteger(pid) &&
    Number.isSafeInteger(processGroupId) &&
    pid > 1 &&
    processGroupId > 1
    ? { pid, processGroupId }
    : null;
}

export function identityGuardScript(
  state: ActiveShellSession,
  body: string,
  missingIdentityExitCode: number,
): string {
  const identity = state.identity;
  if (!identity || !state.token) return `exit ${missingIdentityExitCode}`;
  const token = singleQuote(state.token);
  return [
    ...processInspectionCommandLines(),
    `__opengeni_pid=${identity.pid}`,
    `__opengeni_pgid=${identity.processGroupId}`,
    `__opengeni_token=${token}`,
    // The randomized token lands late in the wrapped command line. Procps needs
    // `-ww` to avoid terminal-width truncation; minimal Linux images may omit ps,
    // so the same exact command line is read from /proc instead.
    `__opengeni_args="$(__opengeni_process_args "$__opengeni_pid")" || exit ${missingIdentityExitCode}`,
    'case "$__opengeni_args" in *"$__opengeni_token"*) ;; *) exit 0 ;; esac',
    `__opengeni_live_pgid="$(__opengeni_process_group_id "$__opengeni_pid")" || exit ${missingIdentityExitCode}`,
    '[ "$__opengeni_live_pgid" = "$__opengeni_pgid" ] || exit 0',
    body,
  ].join("\n");
}
