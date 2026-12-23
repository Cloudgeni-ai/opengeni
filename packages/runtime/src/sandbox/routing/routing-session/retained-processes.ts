import { isExecSessionLostBanner } from "../../exec-banner";
import { stripExecBanner } from "../../channel-a/framing";
import { releaseNativeSynchronousCommandOutput } from "../../native-synchronous-collection";
import { ProviderCommandInputOutcomeUnknownError } from "../../provider-command-session";
import { withSecretStdin } from "../../secret-delivery";
import {
  RoutingMutationOutcomeUnknownError,
  RoutingRetainedProcessNotFoundError,
  RoutingUnsupportedError,
  isRoutingMutationOutputRejectedError,
} from "./errors";
import { formatExecResult } from "./exec-results";
import { assertNoCaughtMutationOutputRejection } from "./mutation-outcomes";
import {
  type EarlyProviderCallAdmission,
  type RoutingSandboxFirstOperationTiming,
  timedOperationPhase,
} from "./observations";
import { RoutingProviderCalls } from "./provider-calls";
import {
  type PendingProcessMutationSettlement,
  type ProcessReadSnapshot,
  type RetainedProcessRecord,
  type SharedProcessRead,
  durableRetainedProcessTerminal,
  positiveProviderSessionId,
  providerSessionIdFromArgs,
  retainedProcessTerminalProof,
  terminalMatchesProof,
  terminalResult,
} from "./retained-process-records";
import type {
  ResolvedActiveBackend,
  RoutingMutationSettlementResult,
  RoutingRetainedProcess,
  RoutingRetainedProcessAdoption,
  RoutingRetainedProcessTerminalProof,
} from "./types";
import { isUuid } from "@opengeni/contracts/values";

/** Commands that keep running after the call that started them, and the record of who owns them. @internal */
export class RoutingRetainedProcesses extends RoutingProviderCalls {
  protected registerRetainedProcess(
    process: RoutingRetainedProcess,
    backend: ResolvedActiveBackend,
  ): RetainedProcessRecord {
    if (this.retainedProcesses.has(process.providerSessionId)) {
      throw new RoutingMutationOutcomeUnknownError(
        "retainProcess",
        `Provider session ${process.providerSessionId} was yielded while that locator was already retained; neither process was rebound`,
      );
    }
    this.bindRetainedProviderCommand(process, backend);
    const record: RetainedProcessRecord = {
      process,
      backend,
      durable: !this.deps.afterMutation,
      pendingParentPromotion: null,
      pendingMutationSettlement: null,
      pendingTerminal: null,
      settlement: null,
      backgroundAdoption: null,
    };
    this.retainedProcesses.set(process.providerSessionId, record);
    return record;
  }

  private bindRetainedProviderCommand(
    process: RoutingRetainedProcess,
    backend: ResolvedActiveBackend,
  ): void {
    if (!process.providerCommand) return;
    const persistence = this.deps.providerCommandPersistence?.(process);
    if (!persistence || !backend.session.bindProviderCommand)
      throw new RoutingMutationOutcomeUnknownError(
        "retainProcess",
        "Provider command has no protected retention adapter; its mutation was not replayed",
      );
    backend.session.bindProviderCommand(
      process.providerSessionId,
      process.providerCommand,
      persistence,
    );
  }

  protected retainedProcess(providerSessionId: number): RetainedProcessRecord {
    const retained = this.retainedProcesses.get(providerSessionId);
    if (!retained) throw new RoutingRetainedProcessNotFoundError(providerSessionId);
    return retained;
  }

  /** Reconstruct one process that was already promoted durably by an earlier
   * request. Adoption never reads the active pointer and never repeats parent
   * promotion. It can bind only to the exact construction-time default backend;
   * callers must reject non-default routes until they can independently rebuild
   * that provider session from its copied durable identity. */
  adoptRetainedProcess(input: RoutingRetainedProcessAdoption): void {
    this.bindDurableRetainedProcess(input, this.deps.defaultResolved);
  }

  protected bindDurableRetainedProcess(
    input: RoutingRetainedProcessAdoption,
    seed: ResolvedActiveBackend | undefined,
  ): void {
    const providerSessionId = positiveProviderSessionId(input.process.providerSessionId);
    if (
      providerSessionId === null ||
      !isUuid(input.process.id) ||
      !seed ||
      seed.sandboxId !== input.backend.sandboxId ||
      seed.leaseEpoch !== input.backend.leaseEpoch ||
      seed.providerInstanceId !== input.backend.providerInstanceId ||
      !Number.isSafeInteger(input.backend.activeEpoch) ||
      input.backend.activeEpoch < 0
    ) {
      throw new RoutingMutationOutcomeUnknownError(
        "adoptRetainedProcess",
        `Retained provider session ${input.process.providerSessionId} did not match the exact default backend identity`,
      );
    }
    const existing = this.retainedProcesses.get(providerSessionId);
    if (existing) {
      if (
        existing.process.id === input.process.id &&
        existing.backend.session === seed.session &&
        existing.backend.sandboxId === input.backend.sandboxId &&
        existing.backend.leaseEpoch === input.backend.leaseEpoch &&
        existing.backend.providerInstanceId === input.backend.providerInstanceId &&
        existing.backend.activeEpoch === input.backend.activeEpoch
      ) {
        return;
      }
      throw new RoutingMutationOutcomeUnknownError(
        "adoptRetainedProcess",
        `Provider session ${providerSessionId} is already bound to a different retained process identity`,
      );
    }
    this.bindRetainedProviderCommand(input.process, seed);
    this.retainedProcesses.set(providerSessionId, {
      process: { ...input.process },
      backend: {
        ...seed,
        activeEpoch: input.backend.activeEpoch,
      },
      durable: true,
      pendingParentPromotion: null,
      pendingMutationSettlement: null,
      pendingTerminal: null,
      settlement: null,
      backgroundAdoption: null,
    });
  }

  protected async ensureParentPromotion(record: RetainedProcessRecord): Promise<void> {
    if (record.durable) return;
    const pending = record.pendingParentPromotion;
    if (!pending || !this.deps.afterMutation) {
      throw new RoutingMutationOutcomeUnknownError(
        "retainProcess",
        `Retained provider session ${record.process.providerSessionId} has no confirmed durable parent admission`,
      );
    }
    try {
      const result = await this.deps.afterMutation(pending);
      if (result) this.confirmDurableRejectedPromotion(record, result);
      record.pendingParentPromotion = null;
      record.durable = true;
    } catch (error) {
      throw new RoutingMutationOutcomeUnknownError(
        pending.op,
        `Yielded sandbox process ${record.process.providerSessionId} could not confirm its durable promotion; tracking remains pinned to the original backend`,
        { cause: error },
      );
    }
    if (pending.result !== undefined) await this.captureRetainedOutput(record, pending.result);
  }

  protected confirmDurableRejectedPromotion(
    record: RetainedProcessRecord,
    result: RoutingMutationSettlementResult,
  ): void {
    if (
      result.status !== "retained_process_durable_output_rejected" ||
      result.retainedProcess.id !== record.process.id ||
      result.retainedProcess.providerSessionId !== record.process.providerSessionId
    ) {
      throw new RoutingMutationOutcomeUnknownError(
        "retainProcess",
        `Durable promotion result did not match retained provider session ${record.process.providerSessionId}`,
      );
    }
    record.pendingParentPromotion = null;
    record.durable = true;
  }

  protected async settleRetainedProcess(
    record: RetainedProcessRecord,
    proof: RoutingRetainedProcessTerminalProof,
    result: string,
  ): Promise<void> {
    const pending = this.rememberTerminalPage(record, proof, result);
    if (
      pending.proof.outcome !== proof.outcome ||
      pending.proof.exitCode !== proof.exitCode ||
      pending.proof.reason !== proof.reason
    ) {
      throw new RoutingMutationOutcomeUnknownError(
        "settleProcess",
        `Retained provider session ${record.process.providerSessionId} produced conflicting terminal proof`,
      );
    }
    record.settlement ??= (async () => {
      await this.ensureParentPromotion(record);
      await this.deps.settleProcess?.({
        backend: record.backend,
        process: record.process,
        proof: pending.proof,
      });
      await releaseNativeSynchronousCommandOutput(record.backend.session, pending.result);
      this.retainedProcesses.delete(record.process.providerSessionId);
      record.pendingTerminal = null;
    })();
    try {
      await record.settlement;
    } catch (error) {
      const durableTerminal = durableRetainedProcessTerminal(error);
      if (durableTerminal && terminalMatchesProof(durableTerminal, pending.proof)) {
        // Another authority settled the same physical terminal outcome first.
        // The reason may differ (for example provider-instance loss versus the
        // local provider-session-lost banner), but state + exit code are the
        // immutable physical truth. Forget the local route without replaying.
        record.settlement = null;
        await releaseNativeSynchronousCommandOutput(record.backend.session, pending.result);
        record.pendingTerminal = null;
        this.retainedProcesses.delete(record.process.providerSessionId);
        return;
      }
      // A failed DB settlement is not permission to forget the physical process.
      // Keep the exact route and immutable proof so the next control poll retries
      // settlement without issuing a command against a new backend.
      record.settlement = null;
      throw new RoutingMutationOutcomeUnknownError(
        "settleProcess",
        `Retained provider session ${record.process.providerSessionId} reached a terminal state but durable settlement failed; tracking remains pinned`,
        { cause: error },
      );
    }
  }

  private rememberTerminalPage(
    record: RetainedProcessRecord,
    proof: RoutingRetainedProcessTerminalProof,
    result: string,
  ): NonNullable<RetainedProcessRecord["pendingTerminal"]> {
    if (record.pendingTerminal) return record.pendingTerminal;
    const page = record.backend.session.getProviderCommandOutput?.(result);
    const nativePage = record.backend.session.getSynchronousCommandOutput?.(result);
    record.pendingTerminal = {
      proof,
      result,
      page: page ? structuredClone(page) : null,
      nativePage: nativePage ? structuredClone(nativePage) : null,
    };
    return record.pendingTerminal;
  }

  protected async flushPendingProcessMutation(
    record: RetainedProcessRecord,
    snapshot?: ProcessReadSnapshot,
  ): Promise<string | null> {
    const pending = record.pendingMutationSettlement;
    if (!pending) return null;
    try {
      await this.deps.afterProcessMutation?.(pending);
      record.pendingMutationSettlement = null;
    } catch (error) {
      const durableTerminal =
        pending.outcome === "resolved" ? durableRetainedProcessTerminal(error) : null;
      if (durableTerminal) {
        // The retried settlement committed, but the process was durably
        // settled terminal first and the pending output was rejected. Report
        // the stored terminal truth; nothing is replayed.
        record.pendingMutationSettlement = null;
        record.pendingTerminal = null;
        this.retainedProcesses.delete(record.process.providerSessionId);
        return terminalResult(durableTerminal, record.process.providerSessionId);
      }
      throw new RoutingMutationOutcomeUnknownError(
        pending.op,
        `Retained-process mutation ${pending.op} still lacks durable physical settlement; no later process mutation was admitted`,
        { cause: error },
      );
    }
    if (pending.outcome === "resolved" && typeof pending.result === "string") {
      const proof = retainedProcessTerminalProof(
        pending.result,
        record.process.providerSessionId,
        record.backend.session,
      );
      snapshot?.(
        pending.result,
        record.backend.session.getProviderCommandOutput?.(pending.result) ?? null,
        record.backend.session.getSynchronousCommandOutput?.(pending.result) ?? null,
      );
      if (proof) this.rememberTerminalPage(record, proof, pending.result);
      await this.captureRetainedOutput(record, pending.result);
      if (proof) {
        await this.settleRetainedProcess(record, proof, pending.result);
        return pending.result;
      }
    }
    return null;
  }

  protected async dispatchProcessMutation(args: unknown): Promise<string> {
    return await this.observeRoutedOperation(
      "writeStdin",
      this.retainedProcessBackendKind(args),
      async (timing) => {
        const dispatchOnce = async (): Promise<string> =>
          await this.withEarlyProviderCallAdmission(
            "writeStdin",
            async (earlyAdmission) =>
              await this.runRetainedProcessOperation(args, true, (snapshot) =>
                this.dispatchProcessMutationOnce(args, snapshot, earlyAdmission, timing),
              ),
          );
        const track = this.deps.trackWorkspaceMutation;
        return track ? await track(dispatchOnce) : await dispatchOnce();
      },
    );
  }

  /** The backend a retained-process operation is pinned to, for diagnostics. */
  private retainedProcessBackendKind(args: unknown): string | undefined {
    try {
      const providerSessionId = providerSessionIdFromArgs(args);
      return providerSessionId === null
        ? undefined
        : this.retainedProcesses.get(providerSessionId)?.backend.kind;
    } catch {
      return undefined;
    }
  }

  private async dispatchProcessMutationOnce(
    args: unknown,
    snapshot: ProcessReadSnapshot,
    earlyAdmission?: EarlyProviderCallAdmission,
    timing?: RoutingSandboxFirstOperationTiming,
  ): Promise<string> {
    assertNoCaughtMutationOutputRejection();
    const providerSessionId = providerSessionIdFromArgs(args);
    if (providerSessionId === null) throw new RoutingRetainedProcessNotFoundError(-1);
    const record = this.retainedProcess(providerSessionId);
    await this.captureRetainedOutput(record);
    const priorTerminal = await this.flushPendingProcessMutation(record, snapshot);
    if (priorTerminal !== null) {
      await this.deps.observeProcessTerminal?.(record);
      return priorTerminal;
    }
    if (record.pendingTerminal) {
      const terminal = record.pendingTerminal;
      snapshot(terminal.result, terminal.page, terminal.nativePage);
      await this.settleRetainedProcess(record, terminal.proof, terminal.result);
      await this.deps.observeProcessTerminal?.(record);
      return terminal.result;
    }
    await this.ensureParentPromotion(record);
    const op = "writeStdin";
    let admission: unknown;
    try {
      admission = this.deps.beforeProcessMutation
        ? await timedOperationPhase(
            timing,
            "mutationAdmission",
            async () =>
              await this.deps.beforeProcessMutation?.({
                op,
                backend: record.backend,
                process: record.process,
              }),
          )
        : undefined;
    } catch (error) {
      const durableTerminal = durableRetainedProcessTerminal(error);
      if (!durableTerminal) throw error;
      // Durable settlement won the race before this model-visible mutation was
      // admitted. Never call the provider; return the stored result through the
      // ordinary output path so the turn controller drops its shell registration.
      this.retainedProcesses.delete(providerSessionId);
      await this.deps.observeProcessTerminal?.(record);
      return terminalResult(durableTerminal, providerSessionId);
    }
    const write = record.backend.session.writeStdin;
    if (!write) throw new RoutingUnsupportedError(op, record.backend.kind);
    let result: string;
    try {
      const providerArgs = await withSecretStdin(args);
      result = await timedOperationPhase(
        timing,
        "providerOperation",
        async () =>
          await this.invokeProviderOperation(
            op,
            record.backend,
            () => write.call(record.backend.session, providerArgs),
            undefined,
            earlyAdmission?.take(),
          ),
      );
    } catch (error) {
      let inputUnknown = false;
      try {
        inputUnknown = error instanceof ProviderCommandInputOutcomeUnknownError;
      } catch {
        // An unreadable provider graph cannot manufacture typed input proof.
      }
      if (this.deps.afterProcessMutation) {
        const pending: PendingProcessMutationSettlement = {
          op,
          backend: record.backend,
          process: record.process,
          admission,
          outcome: "rejected",
        };
        try {
          const settle = this.deps.afterProcessMutation;
          await timedOperationPhase(
            timing,
            "mutationSettlement",
            async () => await settle.call(this.deps, pending),
          );
        } catch (settlementError) {
          record.pendingMutationSettlement = pending;
          throw new RoutingMutationOutcomeUnknownError(
            op,
            inputUnknown
              ? "Retained-process stdin acknowledgement and durable settlement unavailable; input may have been accepted. Do not resend stdin."
              : "Retained-process stdin rejected at the provider but lost durable settlement; it was not replayed",
            inputUnknown
              ? {
                  cause: new AggregateError([error, settlementError]),
                  retainedProcess: record.process,
                }
              : { cause: settlementError },
          );
        }
      }
      if (inputUnknown) {
        // Preserve native input proof across the retained route, including its
        // genuine byte-range cause and exact locator. Both SDK-facing rendering
        // and direct tool faults must forbid input replay.
        throw new RoutingMutationOutcomeUnknownError(
          op,
          "Provider stdin acknowledgement unavailable; input may have been accepted and was not resent. Do not resend stdin.",
          { cause: error, retainedProcess: record.process },
        );
      }
      throw error;
    }
    snapshot(
      result,
      record.backend.session.getProviderCommandOutput?.(result) ?? null,
      record.backend.session.getSynchronousCommandOutput?.(result) ?? null,
    );
    if (this.deps.afterProcessMutation) {
      const pending: PendingProcessMutationSettlement = {
        op,
        backend: record.backend,
        process: record.process,
        admission,
        outcome: "resolved",
        result,
      };
      try {
        const settle = this.deps.afterProcessMutation;
        await timedOperationPhase(
          timing,
          "mutationSettlement",
          async () => await settle.call(this.deps, pending),
        );
      } catch (error) {
        if (isRoutingMutationOutputRejectedError(error)) throw error;
        const durableTerminal = durableRetainedProcessTerminal(error);
        if (durableTerminal) {
          // The provider call returned and its admission is physically
          // settled, but durable settlement (the reaper's exact-proof
          // reconciliation) won the race and recorded the process terminal
          // first, so this output was rejected. Mirror the admission race:
          // forget the local route, report the stored terminal truth instead
          // of the rejected provider bytes, and never replay the provider call.
          this.retainedProcesses.delete(providerSessionId);
          await this.deps.observeProcessTerminal?.(record);
          return terminalResult(durableTerminal, providerSessionId);
        }
        record.pendingMutationSettlement = pending;
        throw new RoutingMutationOutcomeUnknownError(
          op,
          `Retained-process stdin returned from the provider but lost durable settlement; tracking remains pinned and it was not replayed`,
          { cause: error },
        );
      }
    }
    const proof = retainedProcessTerminalProof(result, providerSessionId, record?.backend.session);
    if (proof) this.rememberTerminalPage(record, proof, result);
    await this.captureRetainedOutput(record, result);
    if (proof) {
      await this.settleRetainedProcess(record, proof, result);
      await this.deps.observeProcessTerminal?.(record);
    }
    return result;
  }

  protected async dispatchProcessControl(
    args: unknown,
    modelVisible = false,
    onPage?: ProcessReadSnapshot,
  ): Promise<string> {
    return await this.observeRoutedOperation(
      "writeStdin",
      this.retainedProcessBackendKind(args),
      async (timing) =>
        await this.runRetainedProcessOperation(
          args,
          modelVisible,
          (snapshot) => this.dispatchProcessControlOnce(args, modelVisible, snapshot, timing),
          onPage,
        ),
    );
  }

  private async runRetainedProcessOperation(
    args: unknown,
    modelVisible: boolean,
    operation: (snapshot: ProcessReadSnapshot) => Promise<string>,
    onPage?: ProcessReadSnapshot,
  ): Promise<string> {
    const providerSessionId = providerSessionIdFromArgs(args);
    if (providerSessionId === null) throw new RoutingRetainedProcessNotFoundError(-1);
    const existing = this.processControlReads.get(providerSessionId);
    const record = this.retainedProcesses.get(providerSessionId);
    const shared: SharedProcessRead = { result: Promise.resolve("") };
    const snapshot: ProcessReadSnapshot = (result, page, nativePage) => {
      shared.snapshot = {
        result,
        page: page ? structuredClone(page) : null,
        nativePage: nativePage ? structuredClone(nativePage) : null,
      };
      onPage?.(result, shared.snapshot.page, shared.snapshot.nativePage);
    };
    const pending = (async () => {
      if (existing) {
        const result = await existing.result.catch(() => null);
        if (
          result !== null &&
          retainedProcessTerminalProof(result, providerSessionId, record?.backend.session)
        ) {
          if (existing.snapshot?.result === result)
            snapshot(result, existing.snapshot.page, existing.snapshot.nativePage);
          if (modelVisible && record) await this.deps.observeProcessTerminal?.(record);
          return result;
        }
      }
      return await operation(snapshot);
    })();
    shared.result = pending;
    this.processControlReads.set(providerSessionId, shared);
    try {
      return await pending;
    } finally {
      if (this.processControlReads.get(providerSessionId) === shared)
        this.processControlReads.delete(providerSessionId);
    }
  }

  private async dispatchProcessControlOnce(
    args: unknown,
    modelVisible: boolean,
    onPage: ProcessReadSnapshot,
    timing?: RoutingSandboxFirstOperationTiming,
  ): Promise<string> {
    const providerSessionId = providerSessionIdFromArgs(args);
    if (providerSessionId === null) throw new RoutingRetainedProcessNotFoundError(-1);
    const record = this.retainedProcess(providerSessionId);
    if (
      !modelVisible &&
      args &&
      typeof args === "object" &&
      (args as { chars?: unknown }).chars === "\u0003" &&
      record.process.providerCommand?.kind === "modal-router-v1" &&
      record.process.providerCommand.supervision
    ) {
      await this.ensureParentPromotion(record);
      if (
        !(await this.withProviderCallAdmission(
          "cancelSupervisedCommand",
          async () =>
            await record.backend.session.cancelSupervisedCommand?.(
              providerSessionId,
              "explicit_stop",
            ),
        ))
      )
        throw new Error("Supervised command cancellation is unavailable");
      args = { ...args, chars: "" };
    }
    await this.captureRetainedOutput(record);
    const priorTerminal = await this.flushPendingProcessMutation(record, onPage);
    if (priorTerminal !== null) {
      if (modelVisible) await this.deps.observeProcessTerminal?.(record);
      return priorTerminal;
    }
    if (record.pendingTerminal) {
      const terminal = record.pendingTerminal;
      onPage(terminal.result, terminal.page, terminal.nativePage);
      await this.settleRetainedProcess(record, terminal.proof, terminal.result);
      if (modelVisible) await this.deps.observeProcessTerminal?.(record);
      return terminal.result;
    }
    await this.ensureParentPromotion(record);
    const write = record.backend.session.writeStdin;
    if (!write) throw new RoutingUnsupportedError("writeStdin", record.backend.kind);
    const result = await timedOperationPhase(
      timing,
      "providerOperation",
      async () =>
        await this.invokeProviderOperation("writeStdin", record.backend, () =>
          write.call(record.backend.session, args),
        ),
    );
    onPage(
      result,
      record.backend.session.getProviderCommandOutput?.(result) ?? null,
      record.backend.session.getSynchronousCommandOutput?.(result) ?? null,
    );
    const proof = retainedProcessTerminalProof(result, providerSessionId, record?.backend.session);
    if (proof) this.rememberTerminalPage(record, proof, result);
    await this.captureRetainedOutput(record, result);
    if (proof) {
      await this.settleRetainedProcess(record, proof, result);
      if (modelVisible) await this.deps.observeProcessTerminal?.(record);
    }
    return result;
  }

  protected async captureRetainedOutput(
    record: RetainedProcessRecord,
    result?: unknown,
  ): Promise<void> {
    if (!this.deps.captureProcessOutput) return;
    // Router byte-offset pages atomically append output and advance the exact
    // expected cursor. Never send these through the append-then-ack path.
    const atomicReceipt =
      record.pendingProviderReceipt ?? (typeof result === "string" ? result : undefined);
    if (
      atomicReceipt &&
      record.backend.session.captureCommandOutput &&
      record.backend.session.getProviderCommandOutput?.(atomicReceipt)
    ) {
      record.pendingProviderReceipt = atomicReceipt;
      try {
        const capture = record.backend.session.captureCommandOutput;
        if (
          await this.withProviderCallAdmission(
            "captureCommandOutput",
            async () => await capture.call(record.backend.session, atomicReceipt),
          )
        ) {
          delete record.pendingProviderReceipt;
          return;
        }
      } catch (error) {
        throw new RoutingMutationOutcomeUnknownError(
          "captureProcessOutput",
          "Provider output atomic capture remains pending; the provider operation was not replayed",
          { cause: error, retainedProcess: record.process },
        );
      }
      delete record.pendingProviderReceipt;
    }
    const providerPage = record.backend.session.getProviderCommandOutput?.(result);
    const nativePage = record.backend.session.getSynchronousCommandOutput?.(result);
    const structured =
      nativePage ??
      (result && typeof result === "object"
        ? (result as { stdout?: unknown; stderr?: unknown })
        : null);
    if (providerPage) {
      if (typeof result === "string") record.pendingProviderReceipt = result;
      for (const page of providerPage.chunks) {
        if (page.text)
          (record.pendingOutput ??= []).push({
            chunkId: page.chunkId,
            chunk: page.text,
            stream: page.stream,
            streamFidelity: providerPage.streamFidelity ?? "separate",
          });
      }
    } else if (
      structured &&
      (typeof structured.stdout === "string" || typeof structured.stderr === "string")
    ) {
      if (nativePage && typeof result === "string") record.pendingProviderReceipt = result;
      for (const stream of ["stdout", "stderr"] as const) {
        const chunk = structured[stream];
        if (typeof chunk === "string" && chunk)
          (record.pendingOutput ??= []).push({
            chunkId: nativePage?.outputCursor
              ? `${nativePage.outputCursor.identity}:${stream}:${nativePage.outputCursor.expected[stream]}:${nativePage.outputCursor.next[stream]}`
              : crypto.randomUUID(),
            chunk,
            stream,
            streamFidelity: "separate",
          });
      }
    } else if (result !== undefined) {
      const banner = formatExecResult(result);
      const chunk = isExecSessionLostBanner(
        banner,
        record.process.providerSessionId,
        record.backend.session,
      )
        ? ""
        : stripExecBanner(banner);
      if (chunk)
        (record.pendingOutput ??= []).push({
          chunkId: crypto.randomUUID(),
          chunk,
          stream: "stdout",
          streamFidelity: "merged",
        });
    }
    while (record.pendingOutput?.length) {
      const pending = record.pendingOutput[0]!;
      try {
        await this.deps.captureProcessOutput({
          backend: record.backend,
          process: record.process,
          ...pending,
        });
      } catch (error) {
        throw new RoutingMutationOutcomeUnknownError(
          "captureProcessOutput",
          "Provider output could not be retained; the exact chunk remains pending and the operation was not replayed",
          { cause: error, retainedProcess: record.process },
        );
      }
      record.pendingOutput.shift();
    }
    const receipt =
      record.pendingProviderReceipt ?? (typeof result === "string" ? result : undefined);
    if (receipt !== undefined) {
      await record.backend.session.acknowledgeCommandOutput?.(receipt);
      delete record.pendingProviderReceipt;
    }
  }
}
