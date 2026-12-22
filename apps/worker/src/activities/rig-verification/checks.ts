import type { RigChange, RigCheck, SandboxBackend } from "@opengeni/contracts";
import { rigProviderImageSourceImage } from "@opengeni/core";
import {
  type TurnSandboxCommandSession,
  sandboxCommandExitCode,
  sandboxCommandOutput,
} from "@opengeni/runtime/sandbox";
import type { ControlActivityServices } from "../types";
import type { SandboxLifecycleCommandRunner } from "./owned-sandbox";

type CommandResult = {
  exitCode: number | null;
  output: string;
};

export type RigPlatformCheckResult = CommandResult & RigCheck;

/**
 * Platform-owned checks run after Rig setup and independently of user-declared
 * checks. They prove that a Rig layered on the deployment image did not remove
 * or replace the Browser, Terminal, or Computer/Desktop services. The commands
 * start each enabled service on its canonical loopback port, wait for its own
 * readiness contract, probe it, and tear it down before provider snapshotting.
 */
export function rigPlatformChecksForSettings(
  settings: ControlActivityServices["settings"],
): RigCheck[] {
  const backend = settings.sandboxBackend as SandboxBackend;
  if (!rigProviderImageSourceImage(settings, backend)) return [];

  const checks: RigCheck[] = [
    {
      name: "opengeni-platform-browser",
      command: [
        "set -eu",
        "test -x /usr/local/bin/opengeni-browserd",
        "test -x /usr/local/bin/opengeni-browserd-up",
        "test -x /usr/local/bin/opengeni-browserd-down",
        "test -r /etc/opengeni/browser-engine",
        '__og_browser_engine="$(head -n 1 /etc/opengeni/browser-engine)"',
        'test -n "$__og_browser_engine"',
        'test -x "$__og_browser_engine"',
        '__og_browser_token="$(mktemp)"',
        "trap 'opengeni-browserd-down >/dev/null 2>&1 || true; rm -f \"$__og_browser_token\"' EXIT",
        "__og_browser_token_value=\"$(od -An -N32 -tx1 /dev/urandom | tr -d '[:space:]')\"",
        'test "${#__og_browser_token_value}" -eq 64',
        'printf \'%s\\n\' "$__og_browser_token_value" > "$__og_browser_token"',
        'chmod 0600 "$__og_browser_token"',
        'OPENGENI_BROWSERD_ADMIN_TOKEN_FILE="$__og_browser_token" OPENGENI_BROWSERD_PORT=7682 OPENGENI_BROWSERD_ALLOWED_ORIGINS= opengeni-browserd-up',
        "curl --noproxy '*' -fsS http://127.0.0.1:7682/healthz >/dev/null",
        "curl --noproxy '*' -fsS -H \"Authorization: Bearer $__og_browser_token_value\" http://127.0.0.1:7682/v1/browser-sessions >/dev/null",
      ].join("\n"),
    },
  ];

  if (settings.sandboxTerminalEnabled) {
    checks.push({
      name: "opengeni-platform-terminal",
      command: [
        "set -eu",
        "test -x /usr/local/bin/opengeni-terminal-up",
        "test -x /usr/local/bin/opengeni-terminal-down",
        "command -v ttyd >/dev/null",
        "trap 'opengeni-terminal-down >/dev/null 2>&1 || true' EXIT",
        "TERMINAL_PORT=7681 opengeni-terminal-up",
        "curl --noproxy '*' -fsS http://127.0.0.1:7681/ >/dev/null",
      ].join("\n"),
    });
  }

  if (settings.sandboxDesktopEnabled) {
    checks.push({
      name: "opengeni-platform-computer-desktop",
      command: [
        "set -eu",
        "test -x /usr/local/bin/opengeni-desktop-up",
        "test -x /usr/local/bin/opengeni-desktop-down",
        "command -v Xvfb >/dev/null",
        "command -v x11vnc >/dev/null",
        "test -x /opt/noVNC/utils/novnc_proxy",
        "command -v scrot >/dev/null",
        "command -v xdotool >/dev/null",
        '__og_desktop_home="$(mktemp -d)"',
        "trap 'opengeni-desktop-down >/dev/null 2>&1 || true; rm -rf \"$__og_desktop_home\"' EXIT",
        'HOME="$__og_desktop_home" STREAM_PORT=6080 DESKTOP_W=1280 DESKTOP_H=800 opengeni-desktop-up',
        "curl --noproxy '*' -fsS http://127.0.0.1:6080/vnc.html >/dev/null",
        "nc -z 127.0.0.1 5900",
      ].join("\n"),
    });
  }

  return checks;
}

export async function runCommand(
  session: TurnSandboxCommandSession,
  command: string,
  timeoutMs: number,
  commandRunner: SandboxLifecycleCommandRunner,
): Promise<CommandResult> {
  const args = {
    cmd: command,
    workdir: "/workspace",
    runAs: "root",
    yieldTimeMs: timeoutMs,
    maxOutputTokens: 40_000,
  };
  const result = await commandRunner(session, args);
  return {
    exitCode: sandboxCommandExitCode(result),
    output: sandboxCommandOutput(result),
  };
}

export async function runRigChecks(
  session: TurnSandboxCommandSession,
  checks: readonly RigCheck[],
  timeoutMs: number,
  commandRunner: SandboxLifecycleCommandRunner,
): Promise<RigPlatformCheckResult[]> {
  const results: RigPlatformCheckResult[] = [];
  for (const check of checks) {
    results.push({
      name: check.name,
      command: check.command,
      ...(await runCommand(session, check.command, timeoutMs, commandRunner)),
    });
  }
  return results;
}

export function setupAppendCommand(change: RigChange): string | null {
  if (change.kind !== "setup_append") {
    return null;
  }
  const command = (change.payload as { command?: unknown }).command;
  return typeof command === "string" ? command : null;
}
