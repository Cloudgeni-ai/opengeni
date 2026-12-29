import { stripExecBanner } from "../../channel-a/framing";
import { parseExecBannerExitCode, parseExecBannerSessionId } from "../../exec-banner";
import { positiveProviderSessionId } from "./retained-process-records";

export function formatExecResult(result: unknown): string {
  if (typeof result === "string") return result;
  if (!result || typeof result !== "object") {
    throw new Error("sandbox process-control exec returned an invalid result");
  }
  const record = result as {
    output?: unknown;
    stdout?: unknown;
    stderr?: unknown;
    exitCode?: unknown;
    exit_code?: unknown;
    sessionId?: unknown;
    session_id?: unknown;
  };
  const output = [record.output, record.stderr, record.stdout]
    .filter((value): value is string => typeof value === "string" && value.length > 0)
    .join("\n");
  const sessionId =
    positiveProviderSessionId(record.sessionId) ?? positiveProviderSessionId(record.session_id);
  if (sessionId !== null) {
    return `Process running with session ID ${sessionId}\n\nOutput:\n${output}`;
  }
  const exitCode =
    typeof record.exitCode === "number"
      ? record.exitCode
      : typeof record.exit_code === "number"
        ? record.exit_code
        : null;
  if (exitCode !== null && Number.isSafeInteger(exitCode)) {
    return `Process exited with code ${exitCode}\n\nOutput:\n${output}`;
  }
  throw new Error("sandbox process-control exec reported neither session id nor exit code");
}

/** Preserve the structural `exec()` contract when the active backend exposes
 * only the SDK's banner-returning `execCommand()` surface (Modal's current
 * shape). The routing proxy itself always exposes `exec()`, so returning the
 * raw banner string from that fallback makes downstream structural consumers
 * treat a string as `SandboxExecResult` and silently lose stdout, exit status,
 * and a yielded PTY's provider session id. */
export function structuredExecResultFromBanner(result: string): {
  output: string;
  stdout: string;
  stderr: string;
  wallTimeSeconds: number;
  exitCode?: number | null;
  sessionId?: number;
} {
  const output = stripExecBanner(result);
  const sessionId = positiveProviderSessionId(parseExecBannerSessionId(result));
  if (sessionId !== null) {
    return { output, stdout: output, stderr: "", wallTimeSeconds: 0, sessionId };
  }
  return {
    output,
    stdout: output,
    stderr: "",
    wallTimeSeconds: 0,
    exitCode: parseExecBannerExitCode(result),
  };
}
