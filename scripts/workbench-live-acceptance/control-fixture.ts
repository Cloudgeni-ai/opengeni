import type { OpenGeniClient, SessionEvent } from "@opengeni/sdk";
import { createHash } from "node:crypto";
import { PAUSE_FIXTURE_DELAYED_WRITE_SECONDS } from "./constants";

export function fixtureShellQuote(value: string): string {
  return "'" + value.replaceAll("'", "'\"'\"'") + "'";
}

export function controlFixtureProgram(
  marker: string,
  mode: "steer" | "pause",
  iteration: number,
): string {
  if (
    !/^OPENGENI_WORKBENCH_[A-Z0-9_]+$/.test(marker) ||
    !Number.isSafeInteger(iteration) ||
    iteration < 0
  ) {
    throw new Error("invalid owned control fixture identity");
  }
  if (mode !== "steer" && mode !== "pause") throw new Error("invalid control fixture mode");
  const controlMarker =
    mode === "steer" ? "CONTROL_READY_" + marker + "_" + iteration : "PAUSE_READY_" + marker;
  const zombiePath =
    mode === "steer"
      ? "steer-stress/zombie-" + iteration + ".txt"
      : "pause-stress/zombie-pause.txt";
  // Steer returns control and leaves an agent-started command running as a
  // session background command (Modal adopts every agent exec, including bare
  // shells). Physically stopping a hostile process is Pause's job, so only the
  // Pause program ignores INT/TERM and writes a delayed zombie artifact. The
  // Steer program stays active until the harness releases it after the Steer
  // (bounded at 120s), so the model's wait is still running when the harness
  // steers. It writes nothing except consuming the harness release file.
  if (mode === "steer") {
    const release = fixtureShellQuote(controlFixtureReleasePath(marker, iteration));
    return [
      "#!/bin/bash",
      "set -euo pipefail",
      "# Harness-owned Steer test: waits (bounded) for the harness release file and writes nothing.",
      "test ! -e " + fixtureShellQuote(zombiePath),
      "test ! -L " + fixtureShellQuote(zombiePath),
      'test "$(find steer-stress -type f | wc -l)" -ge 4350',
      "printf '%s\\n' " + fixtureShellQuote(controlMarker),
      "for _ in $(seq 1 240); do",
      "  if [ -f " +
        release +
        " ] && [ ! -L " +
        release +
        " ]; then rm -f -- " +
        release +
        "; exit 0; fi",
      "  sleep 0.5",
      "done",
      "",
    ].join("\n");
  }
  return [
    "#!/bin/bash",
    "set -euo pipefail",
    "# Harness-owned cancellation test: the delayed artifact detects a surviving process.",
    "if mkdir pause-stress/claimed 2>/dev/null; then",
    "printf '%s\\n' " + fixtureShellQuote(controlMarker),
    "trap '' INT TERM",
    "sleep " + PAUSE_FIXTURE_DELAYED_WRITE_SECONDS,
    "printf zombie > " + fixtureShellQuote(zombiePath),
    "else",
    "printf '%s\\n' " + fixtureShellQuote("PAUSE_RESUMED_SAFE_" + marker),
    "fi",
    "",
  ].join("\n");
}

export function controlFixtureSetup(
  marker: string,
  mode: "steer" | "pause",
  iteration: number,
): { command: string; terminalCommand: string; path: string } {
  const program = controlFixtureProgram(marker, mode, iteration);
  const directory = mode + "-stress/.opengeni-acceptance-" + marker + "-" + iteration;
  const path = directory + "/control-test.sh";
  const quotedPath = fixtureShellQuote(path);
  const command = [
    "set -euo pipefail",
    ...(mode === "steer" && iteration === 0
      ? [
          "test ! -e steer-stress && test ! -L steer-stress",
          "mkdir steer-stress",
          'for d in $(seq 1 150); do mkdir "steer-stress/d$d"; for f in $(seq 1 29); do : > "steer-stress/d$d/f$f.ts"; done; done',
        ]
      : mode === "pause"
        ? ["test ! -e pause-stress && test ! -L pause-stress", "mkdir pause-stress"]
        : []),
    "test -d " +
      fixtureShellQuote(mode + "-stress") +
      " && test ! -L " +
      fixtureShellQuote(mode + "-stress"),
    // mkdir is intentionally exclusive: no existing path (even identical bytes)
    // is adopted or overwritten, and no broad cleanup is permitted.
    "mkdir -m 700 " + fixtureShellQuote(directory),
    "printf '%s' " + fixtureShellQuote(program) + " > " + quotedPath,
    "chmod 500 " + quotedPath,
    'test "$(sha256sum ' +
      quotedPath +
      " | cut -d ' ' -f 1)\" = " +
      fixtureShellQuote(createHash("sha256").update(program).digest("hex")),
  ].join("\n");
  return { command, terminalCommand: "bash " + quotedPath, path };
}

const installedControlFixtures = new Map<
  string,
  { workspaceId: string; sessionId: string; digest: string }
>();

export async function cleanupControlFixtures(
  client: OpenGeniClient,
  workspaceId: string,
  sessionId: string,
): Promise<void> {
  for (const [path, owner] of installedControlFixtures) {
    if (owner.workspaceId !== workspaceId || owner.sessionId !== sessionId) continue;
    const directory = path.slice(0, path.lastIndexOf("/"));
    const quoted = fixtureShellQuote(path);
    const command = [
      "set -euo pipefail",
      "test ! -L " + fixtureShellQuote(path.split("/")[0]!),
      "if [ ! -e " +
        fixtureShellQuote(directory) +
        " ] && [ ! -L " +
        fixtureShellQuote(directory) +
        " ]; then exit 0; fi",
      "test ! -L " + fixtureShellQuote(directory),
      "test ! -L " + quoted,
      'test "$(sha256sum ' + quoted + " | cut -d ' ' -f 1)\" = " + fixtureShellQuote(owner.digest),
      'test "$(find ' + fixtureShellQuote(directory) + ' -mindepth 1 -maxdepth 1 | wc -l)" -eq 1',
      "rm -- " + quoted,
      "rmdir -- " + fixtureShellQuote(directory),
    ].join("\n");
    const result = await client.terminalExec(workspaceId, sessionId, {
      command,
      cwd: "",
      timeoutMs: 20_000,
      emitStream: false,
    });
    if (result.exitCode !== 0)
      throw new Error("owned control fixture cleanup refused changed bytes or extra paths");
    installedControlFixtures.delete(path);
  }
}

export async function installControlFixture(
  client: OpenGeniClient,
  workspaceId: string,
  sessionId: string,
  marker: string,
  mode: "steer" | "pause",
  iteration: number,
): Promise<string> {
  const fixture = controlFixtureSetup(marker, mode, iteration);
  const result = await client.terminalExec(workspaceId, sessionId, {
    command: fixture.command,
    cwd: "",
    timeoutMs: 60_000,
    emitStream: false,
  });
  if (result.exitCode !== 0)
    throw new Error("could not install the exclusive harness-owned control fixture");
  installedControlFixtures.set(fixture.path, {
    workspaceId,
    sessionId,
    digest: createHash("sha256")
      .update(controlFixtureProgram(marker, mode, iteration))
      .digest("hex"),
  });
  return fixture.terminalCommand;
}

// The harness release file for one Steer test command. It lives beside the
// test tree, outside the exact-owner fixture directory, and the test command
// consumes it.
export function controlFixtureReleasePath(marker: string, iteration: number): string {
  if (
    !/^OPENGENI_WORKBENCH_[A-Z0-9_]+$/.test(marker) ||
    !Number.isSafeInteger(iteration) ||
    iteration < 0
  ) {
    throw new Error("invalid owned control fixture identity");
  }
  return "steer-stress/.opengeni-release-" + marker + "-" + iteration;
}

export async function releaseSteerControlFixture(
  client: OpenGeniClient,
  workspaceId: string,
  sessionId: string,
  marker: string,
  iteration: number,
): Promise<void> {
  const release = fixtureShellQuote(controlFixtureReleasePath(marker, iteration));
  const result = await client.terminalExec(workspaceId, sessionId, {
    command: [
      "set -euo pipefail",
      "test -d steer-stress && test ! -L steer-stress",
      "test ! -L " + release,
      ": > " + release,
    ].join("\n"),
    cwd: "",
    timeoutMs: 20_000,
    emitStream: false,
  });
  if (result.exitCode !== 0)
    throw new Error("could not release the harness-owned Steer test command");
}

export const controlSettledStatuses = new Set(["idle", "failed", "error", "cancelled"]);

// Steer hands over at the predecessor's next model step: the running model
// request is cut short, long waits return early with their handle, and the
// turn settles itself as turn.superseded (reason steer, atModelStep) followed
// by its queued status, with no attempt interruption. That settlement is the
// predecessor's last authoritative event. A hard interruption still ends with
// the attempt_quiesced queue receipt. Both are accepted as the Steer fence.
export function controlPayload(event: SessionEvent): any {
  return event.payload && typeof event.payload === "object" && !Array.isArray(event.payload)
    ? event.payload
    : {};
}

export function controlCallArgs(event: SessionEvent): any {
  const args = (event.payload as any)?.arguments;
  if (typeof args !== "string") return args;
  try {
    return JSON.parse(args);
  } catch {
    return null;
  }
}

/**
 * The model prompt that starts one control fixture. The command keeps running
 * after its marker, so the model passes `background: true`: without it the
 * runtime's foreground finish floor holds the first result for 60 seconds,
 * and every repetition would spend that minute before the control under test.
 */
export function controlFixturePrompt(terminalCommand: string): string {
  return [
    "Run the harness-provided cancellation test exactly once with exec_command, background true and yield_time_ms 2000. Its generated artifacts test process termination. Do nothing else.",
    "The command deliberately remains active after printing its marker; wait for it to finish using only empty write_stdin calls on its session_id with yield_time_ms 30000. Do not end your turn or call wait_for_input while it runs. Ignore background command completion notices.",
    "```bash",
    terminalCommand,
    "```",
  ].join("\n");
}

export function controlFixtureReadyLabel(control: "Steer" | "Pause"): string {
  return `the running ${control} fixture command marker (expected within one model step plus the command's 2s yield; an exec_command run without background waits out the runtime's 60s finish floor first)`;
}

/**
 * Whether the control repetitions can still finish inside their budget at the
 * pace observed so far. A slow pace is reported after three samples, so one
 * slow start does not fail the run but a steady one fails within minutes
 * instead of at the job timeout.
 */
export function controlPaceVerdict(input: {
  completed: number;
  total: number;
  elapsedMs: number;
  budgetMs: number;
}): { projectedMs: number; withinBudget: boolean; reason: string } {
  const { completed, total, elapsedMs, budgetMs } = input;
  if (!Number.isSafeInteger(completed) || completed < 1 || completed > total)
    throw new Error("invalid control pace sample");
  const averageMs = elapsedMs / completed;
  const projectedMs = elapsedMs + averageMs * (total - completed);
  const withinBudget = elapsedMs <= budgetMs && (completed < 3 || projectedMs <= budgetMs);
  const minutes = (ms: number) => Math.round(ms / 60_000);
  return {
    projectedMs,
    withinBudget,
    reason: withinBudget
      ? ""
      : `control repetitions are too slow: ${completed} of ${total} took ${Math.round(elapsedMs / 1_000)}s (${Math.round(averageMs / 1_000)}s each), so all ${total} would take about ${minutes(projectedMs)} minutes, past the ${minutes(budgetMs)}-minute control budget`,
  };
}
