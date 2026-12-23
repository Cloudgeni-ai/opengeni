import { expect, test } from "bun:test";
import { SandboxChannelAService } from "../src/sandbox/channel-a";
import { RoutingMutationOutcomeUnknownError } from "../src/sandbox/routing/routing-session/errors";
import { RoutingSandboxSession } from "../src/sandbox/routing/routing-session";
import { synchronousNativeOutputFixture } from "./synchronous-output-fixture";
import { WorkspaceTransferJobs, workspaceTransferStep } from "./support/workspace-transfer-fake";

type Scenario = "success" | "nonzero" | "observation-loss";

function request() {
  return {
    operationId: crypto.randomUUID(),
    destinationPath: "attachments/one.bin",
    overwrite: false,
    mayReplaceExisting: false,
    createParents: false,
    sizeBytes: 3,
    sha256: "a".repeat(64),
    source: {
      url: "https://files.example.test/one?signature=synthetic-authority",
      expiresAt: "2030-01-02T03:04:05.000Z",
    },
  };
}

function fixture(scenario: Scenario) {
  const events: string[] = [];
  const admissions: string[] = [];
  const retained: Array<{ providerSessionId: number; purpose?: string }> = [];
  const settled: Array<{ providerSessionId: number; exitCode: number | null }> = [];
  // Admitted commands: the transfer job's launch (the job puts its file in
  // place itself), then the finished job's removal. Each is a retained child,
  // with provider session 23, 24, ...
  const starts: Array<{ command: string; sessionId: number }> = [];
  const jobs = new WorkspaceTransferJobs();
  const controlInputs: string[] = [];
  const privateWrites: string[] = [];
  const privateDeletes: string[] = [];
  let failFirstObservation = scenario === "observation-loss";
  let cancelled = false;
  let admissionId = 0;
  const output = synchronousNativeOutputFixture();

  // Model the supported local-native collector contract, not Connected Machine
  // op-stream (whose synchronous exec does not return a numeric shell handle).
  // Actual SDK collection is exercised in synchronous-command-collection.test.ts.
  const session = {
    getSynchronousCommandOutput: output.getSynchronousCommandOutput,
    exec: async (args: unknown) => {
      const command = (args as { cmd: string }).cmd;
      if (command.includes("__OPENGENI_FS_CONFINED_OK__")) {
        return { stdout: "__OPENGENI_FS_CONFINED_OK__", stderr: "", exitCode: 0 };
      }
      const step = workspaceTransferStep(command);
      if (step?.step === "poll") {
        // The job's status is read without admission.
        return { stdout: jobs.answer(command), stderr: "", exitCode: 0 };
      }
      if (step?.step !== "launch" && step?.step !== "remove") {
        throw new Error("unexpected non-Modal exec command");
      }
      const sessionId = 23 + starts.length;
      starts.push({ command, sessionId });
      if (step.step === "launch") {
        // The launch prints its marker and becomes the job, which keeps
        // running as a retained background process after the launch yields.
        return { stdout: jobs.answer(command) ?? "", stderr: "", sessionId, exitCode: null };
      }
      return output.record(
        { stdout: "start output", stderr: "", sessionId, exitCode: null },
        "start output",
        "",
        null,
        sessionId,
      );
    },
    execCommand: async () => {
      throw new Error("non-Modal composite start must preserve the native exec surface");
    },
    writeStdin: async (args: unknown) => {
      const input = args as { sessionId: number; chars?: string };
      const start = starts.find((item) => item.sessionId === input.sessionId);
      if (!start) throw new Error("unexpected provider session");
      if (input.chars === "\u0003") {
        controlInputs.push(input.chars);
        cancelled = true;
        return output.record(
          `Process running with session ID ${input.sessionId}\n\nOutput:\n`,
          "",
          "",
          null,
          input.sessionId,
        );
      }
      if (failFirstObservation) {
        failFirstObservation = false;
        throw new Error("provider control transport unavailable");
      }
      const exitCode = cancelled ? 130 : scenario === "nonzero" ? 7 : 0;
      const stdout = exitCode === 0 ? (jobs.answer(start.command) ?? "") : "";
      return output.record(
        `Process exited with code ${exitCode}\n\nOutput:\npresentation only`,
        stdout,
        "",
        exitCode,
      );
    },
    writePlacementPrivate: async (args: unknown) => {
      privateWrites.push((args as { path: string }).path);
    },
    deletePlacementPrivate: async (path: string) => {
      privateDeletes.push(path);
    },
  };
  const backend = { session, sandboxId: null, kind: "local" };
  const route = new RoutingSandboxSession({
    defaultResolved: backend,
    readPointer: async () => ({ activeSandboxId: null, activeEpoch: 1 }),
    resolveActiveBackend: async () => backend,
    beforeMutation: async ({ op }) => {
      admissions.push(op);
      return { handle: ++admissionId };
    },
    // Read-only commands carry no admission, and so no handle.
    providerCommandHandle: (admission) => (admission as { handle: number } | undefined)?.handle,
    afterMutation: async ({ op, outcome, retainedProcess, retainedProcessPurpose }) => {
      if (retainedProcess) {
        retained.push({
          providerSessionId: retainedProcess.providerSessionId,
          ...(retainedProcessPurpose ? { purpose: retainedProcessPurpose } : {}),
        });
        events.push("child-promoted");
      } else {
        events.push(`${op}:${outcome}`);
      }
    },
    settleProcess: async ({ process, proof }) => {
      settled.push({ providerSessionId: process.providerSessionId, exitCode: proof.exitCode });
      events.push(`child-terminal:${proof.exitCode}`);
    },
  });
  return {
    route,
    events,
    admissions,
    retained,
    settled,
    starts,
    controlInputs,
    privateWrites,
    privateDeletes,
  };
}

test("non-Modal composite import retains the transfer job and settles its removal before outer success", async () => {
  const f = fixture("success");
  const receipt = await f.route.importWorkspaceFileOnResolvedBackend({
    request: request(),
    workspaceRoot: "/workspace",
    revision: 0,
  });

  expect(receipt).toMatchObject({ destinationPath: "attachments/one.bin", replayed: false });
  // The transfer job and its removal are each an exact retained child.
  expect(f.admissions).toEqual(["importWorkspaceFile", "exec", "exec"]);
  expect(f.starts).toHaveLength(2);
  expect(f.retained).toEqual([
    { providerSessionId: 23, purpose: "workspace_transfer" },
    { providerSessionId: 24, purpose: "synchronous_filesystem" },
  ]);
  // The request waits for the removal only. The job outlives the request:
  // it stays retained until the reconciler settles its exit.
  expect(f.settled).toEqual([{ providerSessionId: 24, exitCode: 0 }]);
  expect(f.events).toEqual([
    "child-promoted",
    "child-promoted",
    "child-terminal:0",
    "importWorkspaceFile:resolved",
  ]);
  expect(f.privateWrites).toHaveLength(1);
  // The launch yielded while still running, so it moves the staged
  // authority into its job itself; the request never removes it from
  // under a running launch (a launch sweep removes any left for an hour).
  expect(f.privateDeletes).toHaveLength(0);
  expect(f.route.hasRetainedProcess(23)).toBe(true);
  expect(f.route.hasRetainedProcess(24)).toBe(false);
});

test("non-Modal composite import settles a failed removal and still returns the job's receipt", async () => {
  // The job put the file in place and left its receipt before the removal
  // ran, so a removal that fails changes nothing that was saved: the request
  // settles it and returns the receipt; the next launch's sweep removes what
  // it left.
  const f = fixture("nonzero");
  const receipt = await f.route.importWorkspaceFileOnResolvedBackend({
    request: request(),
    workspaceRoot: "/workspace",
    revision: 0,
  });

  expect(receipt).toMatchObject({ destinationPath: "attachments/one.bin", replayed: false });
  expect(f.starts).toHaveLength(2);
  expect(f.starts[1]!.command).toContain('rm -rf -- "$dir"');
  expect(f.settled).toEqual([{ providerSessionId: 24, exitCode: 7 }]);
  expect(f.events).toEqual([
    "child-promoted",
    "child-promoted",
    "child-terminal:7",
    "importWorkspaceFile:resolved",
  ]);
  expect(f.route.hasRetainedProcess(24)).toBe(false);
});

test("non-Modal observation loss hands off the exact commit, then cancellation drains its terminal proof", async () => {
  const f = fixture("observation-loss");
  const error = await f.route
    .importWorkspaceFileOnResolvedBackend({
      request: request(),
      workspaceRoot: "/workspace",
      revision: 0,
    })
    .catch((caught) => caught);

  expect(error).toBeInstanceOf(RoutingMutationOutcomeUnknownError);
  expect(error.retainedProcess.providerSessionId).toBe(24);
  expect(f.admissions).toEqual(["importWorkspaceFile", "exec", "exec"]);
  expect(f.starts).toHaveLength(2);
  expect(f.events).toEqual(["child-promoted", "child-promoted", "importWorkspaceFile:resolved"]);
  expect(f.route.hasRetainedProcess(24)).toBe(true);
  expect(f.settled).toEqual([]);
  // The launch yielded while still running and owns its staged authority.
  expect(f.privateDeletes).toHaveLength(0);

  await f.route.writeStdinForProcessControl({ sessionId: 24, chars: "\u0003" });
  expect(f.controlInputs).toEqual(["\u0003"]);
  expect(f.route.hasRetainedProcess(24)).toBe(true);
  expect(f.settled).toEqual([]);

  await f.route.writeStdinForProcessControl({ sessionId: 24, chars: "" });
  expect(f.settled).toEqual([{ providerSessionId: 24, exitCode: 130 }]);
  expect(f.route.hasRetainedProcess(24)).toBe(false);
  expect(f.starts).toHaveLength(2);
});

test("a workspace export's transfer job is retained as an internal job, never a model-visible command", async () => {
  const f = fixture("success");
  const channel = new SandboxChannelAService({ session: f.route, workspaceRoot: "/workspace" });
  let targets = 0;
  const transferKey = crypto.randomUUID();
  const result = await channel.beginWorkspaceFileExport({
    transferKey,
    path: "build/out.bin",
    sizeBytes: 3,
    sha256: "a".repeat(64),
    fingerprint: "3 1 2026-01-01 2026-01-01",
    upload: async () => {
      targets += 1;
      return {
        url: "https://storage.example.test/object?signature=private",
        requiredHeaders: {},
        expiresAt: "2030-01-01T00:00:00Z",
      };
    },
  });
  expect(result).toMatchObject({ state: "completed" });
  expect(targets).toBe(1);
  // The launch became the job: an admitted command retained as an internal
  // transfer job for the reconciler, not observed to its end by the request.
  // The finished job is kept as its result's record until the caller has
  // made the upload durable and finishes it.
  expect(f.retained).toEqual([{ providerSessionId: 23, purpose: "workspace_transfer" }]);
  expect(f.settled).toEqual([]);
  // Removing the finished job's directory is an ordinary synchronous step.
  await channel.finishWorkspaceFileExport(transferKey);
  expect(f.retained).toEqual([
    { providerSessionId: 23, purpose: "workspace_transfer" },
    { providerSessionId: 24, purpose: "synchronous_filesystem" },
  ]);
  expect(f.settled).toEqual([{ providerSessionId: 24, exitCode: 0 }]);
  expect(f.route.hasRetainedProcess(23)).toBe(true);
  const launch = f.starts[0]!.command;
  expect(launch).toContain('exec bash "$dir/run.sh"');
  expect(launch).not.toContain("setsid");
});
