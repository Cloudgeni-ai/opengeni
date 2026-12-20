/**
 * Answers the commands of a sandbox workspace file transfer job (see
 * src/sandbox/workspace-transfer-job.ts) for provider fakes that script
 * command output: the launch, the status poll and the job's removal. The
 * transfer itself is modelled as finishing at once; an import job puts its
 * file in place itself and reports what it did when it ends.
 */
export type WorkspaceTransferStep =
  | { step: "launch"; kind: "import" | "export"; frame: string }
  | { step: "poll"; frame: string }
  | { step: "remove" };

const LAUNCH = /__OPENGENI_WORKSPACE_(IMPORT|EXPORT)_([0-9a-f]+)_LAUNCHED__/u;
const POLL = /__OPENGENI_TRANSFER_([0-9a-f]+)_STATE__/u;

/** Classify a command as one step of a transfer job, or null. */
export function workspaceTransferStep(cmd: string): WorkspaceTransferStep | null {
  const launch = cmd.match(LAUNCH);
  if (launch && workspaceTransferStagedPath(cmd) !== null) {
    return {
      step: "launch",
      kind: launch[1] === "IMPORT" ? "import" : "export",
      frame: launch[2]!,
    };
  }
  const poll = cmd.match(POLL);
  if (poll && !launch) return { step: "poll", frame: poll[1]! };
  if (cmd.includes('rm -rf -- "$dir"') && cmd.includes("kill -TERM") && !launch) {
    return { step: "remove" };
  }
  return null;
}

export function workspaceTransferLaunched(frame: string, kind: "import" | "export"): string {
  return `__OPENGENI_WORKSPACE_${kind === "import" ? "IMPORT" : "EXPORT"}_${frame}_LAUNCHED__\tstarted`;
}

export function workspaceImportOk(frame: string, outcome: "created" | "replaced" | "replayed") {
  return `__OPENGENI_WORKSPACE_IMPORT_${frame}_OK__\t${outcome}`;
}

/** A poll answer for a job that finished, with the job's own output: an
 * import reports what it did (`created` unless given). */
export function workspaceTransferDone(
  frame: string,
  kind: "import" | "export",
  outcome?: "created" | "replaced" | "replayed",
): string {
  return `__OPENGENI_TRANSFER_${frame}_STATE__\tdone\t0\n__OPENGENI_WORKSPACE_${kind === "import" ? "IMPORT" : "EXPORT"}_${frame}_OK__${kind === "import" ? `\t${outcome ?? "created"}` : ""}`;
}

/** A poll answer for an export job that was never started. */
export function workspaceTransferAbsent(frame: string): string {
  return `__OPENGENI_TRANSFER_${frame}_STATE__\tabsent\n`;
}

/** The staged signed configuration a launch moves into its job. */
export function workspaceTransferStagedPath(cmd: string): string | null {
  return (
    cmd.match(/\/tmp\/opengeni-private\/workspace-transfers\/staged-[0-9a-f-]+\.curl/u)?.[0] ?? null
  );
}

/**
 * Tracks launched jobs so a poll answers `absent` before its launch and
 * `done` after it. `answer` returns the stdout of a transfer step, or null
 * for any other command. `targetExists` reports whether an import's
 * destination already holds the file (a replay, which the job itself finds
 * and reports when it ends); `place` is called when an import job puts the
 * file in place.
 */
export class WorkspaceTransferJobs {
  readonly launched = new Map<string, "import" | "export">();
  readonly replays = new Set<string>();
  readonly placed = new Set<string>();
  readonly steps: WorkspaceTransferStep[] = [];

  answer(
    cmd: string,
    hooks: { targetExists?: () => boolean; place?: () => void } = {},
  ): string | null {
    const step = workspaceTransferStep(cmd);
    if (!step) return null;
    this.steps.push(step);
    switch (step.step) {
      case "launch":
        if (step.kind === "import" && hooks.targetExists?.()) this.replays.add(step.frame);
        this.launched.set(step.frame, step.kind);
        return workspaceTransferLaunched(step.frame, step.kind);
      case "poll": {
        const kind = this.launched.get(step.frame);
        if (!kind) return workspaceTransferAbsent(step.frame);
        if (kind === "import" && !this.replays.has(step.frame) && !this.placed.has(step.frame)) {
          // The job puts its file in place as it ends.
          this.placed.add(step.frame);
          hooks.place?.();
        }
        return workspaceTransferDone(
          step.frame,
          kind,
          this.replays.has(step.frame) ? "replayed" : undefined,
        );
      }
      case "remove": {
        const key = cmd.match(/workspace-transfers\/(?:import|export)-([0-9a-f-]+)/u)?.[1];
        if (key) {
          this.launched.delete(key.replaceAll("-", ""));
          this.replays.delete(key.replaceAll("-", ""));
        }
        return "";
      }
    }
  }
}
