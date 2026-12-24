import { parseExecBannerExitCode, parseExecBannerSessionId } from "../exec-banner";
import { SHELL_HELPER_YIELD_MS } from "./shell-scripts";
import {
  type CommandCancellationSession,
  type TurnSandboxCommandArgs,
  TurnSandboxCommandCancelledError,
} from "./types";

export function cancellationError(reason: unknown): Error {
  return new TurnSandboxCommandCancelledError(reason);
}

export function parsedObject(input: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(input) as unknown;
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

export function execOutput(raw: string): string {
  const marker = "\nOutput:\n";
  const index = raw.indexOf(marker);
  return index >= 0 ? raw.slice(index + marker.length) : "";
}

export function nativeCommandBanner(result: unknown): string {
  if (typeof result === "string") return result;
  if (!result || typeof result !== "object") {
    throw new Error("Sandbox command returned an invalid result");
  }
  const value = result as {
    output?: unknown;
    stdout?: unknown;
    stderr?: unknown;
    exitCode?: unknown;
    exit_code?: unknown;
    sessionId?: unknown;
    session_id?: unknown;
  };
  const sessionId =
    typeof value.sessionId === "number"
      ? value.sessionId
      : typeof value.session_id === "number"
        ? value.session_id
        : null;
  const exitCode =
    typeof value.exitCode === "number"
      ? value.exitCode
      : typeof value.exit_code === "number"
        ? value.exit_code
        : null;
  const output = [value.output, value.stderr, value.stdout]
    .filter(
      (candidate): candidate is string => typeof candidate === "string" && candidate.length > 0,
    )
    .join("\n");
  if (sessionId !== null) {
    return `Process running with session ID ${sessionId}\n\nOutput:\n${output}`;
  }
  if (exitCode !== null) {
    return `Process exited with code ${exitCode}\n\nOutput:\n${output}`;
  }
  throw new Error("Sandbox command did not report a session id or exit code");
}

type NativeCommandResult = {
  stdout: string;
  stderr: string;
  exitCode: number | null;
  sessionId: number | null;
  wallTimeSeconds: number;
};

export function nativeCommandResult(result: unknown): NativeCommandResult {
  if (typeof result === "string") {
    return {
      stdout: execOutput(result),
      stderr: "",
      exitCode: parseExecBannerExitCode(result),
      sessionId: parseExecBannerSessionId(result),
      wallTimeSeconds: 0,
    };
  }
  if (!result || typeof result !== "object") {
    throw new Error("Sandbox command returned an invalid result");
  }
  const value = result as {
    output?: unknown;
    stdout?: unknown;
    stderr?: unknown;
    exitCode?: unknown;
    exit_code?: unknown;
    sessionId?: unknown;
    session_id?: unknown;
    wallTimeSeconds?: unknown;
  };
  return {
    stdout:
      typeof value.stdout === "string"
        ? value.stdout
        : typeof value.output === "string"
          ? value.output
          : "",
    stderr: typeof value.stderr === "string" ? value.stderr : "",
    exitCode:
      typeof value.exitCode === "number"
        ? value.exitCode
        : typeof value.exit_code === "number"
          ? value.exit_code
          : null,
    sessionId:
      typeof value.sessionId === "number"
        ? value.sessionId
        : typeof value.session_id === "number"
          ? value.session_id
          : null,
    wallTimeSeconds:
      typeof value.wallTimeSeconds === "number" && value.wallTimeSeconds >= 0
        ? value.wallTimeSeconds
        : 0,
  };
}

export function completedCommandBanner(exitCode: number, output: string): string {
  return `Process exited with code ${exitCode}\n\nOutput:\n${output}`;
}

export function runningCommandBanner(
  sessionId: number,
  output: string,
  commandId?: string,
): string {
  return `Process running with session ID ${sessionId}${commandId ? `\nCommand ID: ${commandId}` : ""}\n\nOutput:\n${output}`;
}

export function appendBoundedOutput(
  current: string,
  chunk: string,
  maxOutputTokens: number,
): string {
  const maxChars = Math.max(512, maxOutputTokens * 4);
  const combined = current + chunk;
  return combined.length <= maxChars ? combined : combined.slice(-maxChars);
}

export function shellHelperInput(command: string): string {
  const args = shellHelperArgs(command);
  return JSON.stringify({
    cmd: args.cmd,
    login: args.login,
    tty: args.tty,
    yield_time_ms: args.yieldTimeMs,
    max_output_tokens: args.maxOutputTokens,
  });
}

export function shellHelperArgs(command: string): TurnSandboxCommandArgs {
  return {
    cmd: command,
    login: false,
    tty: false,
    yieldTimeMs: SHELL_HELPER_YIELD_MS,
    maxOutputTokens: 128,
  };
}

export function retainedProcessSession(
  session: CommandCancellationSession | undefined,
  providerSessionId: number,
): CommandCancellationSession | null {
  return session?.hasRetainedProcess?.(providerSessionId) === true ? session : null;
}
