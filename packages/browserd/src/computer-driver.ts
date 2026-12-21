import { randomUUID } from "node:crypto";
import { UnsettledCleanupError } from "./cleanup-error";
import {
  INTERACTION_MAX_CLIPBOARD_BYTES,
  ComputerNativeResult,
  type ComputerNativeCommand,
  ComputerClipboard,
  ComputerObservation,
  ComputerTarget,
  InteractionSecretValueError,
  materializeComputerActionSecrets,
  materializeComputerNativeSecrets,
  type ComputerActionCommand,
  type ComputerClipboard as ComputerClipboardValue,
  type ComputerObservation as ComputerObservationValue,
  type ComputerSessionCapabilities,
  type ComputerTarget as ComputerTargetValue,
  type InteractionError,
} from "@opengeni/contracts";
import {
  InteractionControllerError,
  InteractionDefiniteDriverError,
  InteractionOutcomeUnknownDriverError,
  COMPUTER_UNCONFIRMED_INPUT_TRACE,
  COMPUTER_VALUE_COMMIT_TRACE,
  type ComputerInteractionDriver,
  type InteractionDispatchTrace,
} from "@opengeni/interaction";
import {
  LatestComputerFrameSubscription,
  computerFrameStreamProfileKey,
  normalizeComputerFrameStreamOptions,
  type ComputerFrameStreamOptions,
  type ComputerFrameSubscription,
  type ComputerImageFrame,
  type NormalizedComputerFrameStreamOptions,
} from "./computer-media";
import {
  ComputerBackendError,
  ComputerHelperStoppedError,
  type ComputerBackendActionCommand,
  type ComputerBackendCaptureOptions,
  type ComputerBackendFrame,
  type ComputerBackendObservation,
  type ComputerBackendRoleStandIn,
  type ComputerBackendTarget,
  type ComputerBackend,
} from "./computer-backend";

const MAX_FRAME_PROFILES_PER_TARGET = 8;
const MAX_FRAME_SUBSCRIBERS_PER_TARGET = 32;
const FRAME_INTERVAL_MS = 100;
const MAX_REMEMBERED_STILLS = 64;

type TargetFrameProfile = {
  key: string;
  options: NormalizedComputerFrameStreamOptions;
  subscriptions: Map<string, LatestComputerFrameSubscription>;
  sequence: number;
  stopped: boolean;
  done: Promise<void> | null;
};

type TargetFrameGroup = {
  profiles: Map<string, TargetFrameProfile>;
  sourceClient: ComputerBackend | null;
  sourceKey: string | null;
  sourceTransition: Promise<void>;
  stopping: boolean;
  done: Promise<void> | null;
};

export type ComputerDriverOptions = {
  computerSessionId: string;
  controllerGeneration: string;
  client: ComputerBackend;
  clientFactory?: (() => Promise<ComputerBackend>) | undefined;
  now?: () => Date;
};

/** Shared controller/viewer adapter over one placement-local desktop backend. */
export class ComputerDriver implements ComputerInteractionDriver {
  readonly platform: "linux" | "macos" | "windows";
  readonly adapterId: string;
  readonly capabilities: ComputerSessionCapabilities;
  private readonly computerSessionId: string;
  private readonly controllerGeneration: string;
  private client: ComputerBackend;
  private readonly clientFactory: (() => Promise<ComputerBackend>) | undefined;
  private recovery: Promise<ComputerBackend> | null = null;
  private readonly now: () => Date;
  private readonly frameStreams = new Map<string, TargetFrameGroup>();
  private closed = false;
  private closePromise: Promise<void> | null = null;
  private readonly cleanupFailures: unknown[] = [];
  /** Set once a failed helper could not be shut down. No replacement may
   * start beside it, so every later call fails with this clear reason. */
  private helperLost: InteractionControllerError | null = null;
  /** The target last observed or acted on, listed as current (see
   * ComputerTarget.current). */
  private current: string | null = null;
  /** The tail of each target's frame-making captures (see inFrameOrder). */
  private readonly frameOrder = new Map<string, Promise<void>>();
  /** Each target's last still capture, numbered so that an observation can
   * tell one that finished after it began from an older one. */
  private readonly stills = new Map<
    string,
    { sequence: number; frameId: string; targetGeneration: string }
  >();
  private stillSequence = 0;

  constructor(options: ComputerDriverOptions) {
    this.computerSessionId = options.computerSessionId;
    this.controllerGeneration = options.controllerGeneration;
    this.client = options.client;
    this.clientFactory = options.clientFactory;
    this.now = options.now ?? (() => new Date());
    this.platform = options.client.identity.platform;
    this.adapterId = options.client.identity.adapterId;
    this.capabilities = options.client.initialCapabilities;
  }

  async listTargets(): Promise<ComputerTargetValue[]> {
    this.assertOpen();
    try {
      return (await this.readWithRecovery(async (client) => await client.targets())).map((target) =>
        // Only the listing marks the current target; observations and
        // receipts name their own.
        this.projectTarget(target, target.id === this.current),
      );
    } catch (error) {
      throw predispatchError(error);
    }
  }

  async target(targetId: string): Promise<ComputerTargetValue | null> {
    return (await this.listTargets()).find((target) => target.id === targetId) ?? null;
  }

  async observe(targetId: string): Promise<ComputerObservationValue> {
    this.assertOpen();
    try {
      const since = this.stillSequence;
      const observation = await this.readWithRecovery(async (client) => {
        const observed = await client.observe(targetId);
        if (observed.frameId !== null || observed.target.kind === "app") return observed;
        const capturable =
          observed.target.kind === "screen"
            ? this.capabilities.screenCapture
            : this.capabilities.windowCapture;
        if (!capturable) return observed;

        // Native observations intentionally reference the latest exact capture.
        // A target that has not yet been viewed therefore has no frame fence,
        // making its first pointer action impossible. Prime one frame only for
        // that cold path; an active viewer already keeps frameId populated and
        // pays no additional capture cost.
        //
        // A native helper lets only the newest frame of a target keep its
        // authority. Callers capture a still beside an observation (the
        // screenshot they show) and hand on the still's frame; a primer landing
        // after it would make that frame expire. So a still that finished
        // after this observation began is the fence, and a primer otherwise
        // runs in frame order, before any still requested after it.
        const frameId = await this.inFrameOrder(targetId, async () => {
          const still = this.stills.get(targetId);
          if (
            still &&
            still.sequence > since &&
            still.targetGeneration === observed.target.targetGeneration
          )
            return still.frameId;
          const frame = await client.capture(targetId);
          if (
            frame.targetId !== observed.target.id ||
            frame.targetGeneration !== observed.target.targetGeneration
          ) {
            throw new InteractionControllerError(
              "target_stale",
              "computer target changed while establishing its frame fence",
              true,
            );
          }
          return frame.frameId;
        }).catch((error: unknown) => {
          // A window whose picture cannot be taken now still has elements to
          // read and use; its observation goes without a frame fence, and
          // only pointer actions need one.
          if (
            error instanceof ComputerBackendError &&
            !error.dispatched &&
            error.code === "unsupported"
          )
            return null;
          throw error;
        });
        return { ...observed, frameId };
      });
      this.current = observation.target.id;
      return this.projectObservation(observation);
    } catch (error) {
      throw predispatchError(error);
    }
  }

  async validateNative(command: ComputerNativeCommand): Promise<void> {
    this.assertOpen();
    try {
      const client = await this.activeClient();
      if (!client.validateNative || !client.callNative)
        throw new InteractionControllerError(
          "unsupported",
          "Native CUA tools require a CUA ComputerSession",
        );
      await client.validateNative(command);
    } catch (error) {
      throw predispatchError(error);
    }
  }

  async dispatchNative(command: ComputerNativeCommand): Promise<ComputerNativeResult> {
    this.assertOpen();
    const materialized = materializeNativeCommandSecrets(command);
    let client: ComputerBackend | undefined;
    try {
      client = await this.activeClient();
      if (!client.callNative)
        throw new InteractionDefiniteDriverError("unsupported", "Native CUA tools are unavailable");
      return ComputerNativeResult.parse({
        target: null,
        computerSessionId: this.computerSessionId,
        controllerGeneration: this.controllerGeneration,
        tool: command.tool,
        ...(await client.callNative(materialized)),
      });
    } catch (error) {
      if (error instanceof ComputerHelperStoppedError && client)
        throw await this.helperRestarted(error, client);
      if (error instanceof ComputerBackendError) {
        const code = interactionErrorCode(error.code);
        const message = driverErrorMessage(error.message);
        if (!error.dispatched) {
          throw new InteractionDefiniteDriverError(code, message, error.retryable);
        }
        throw new InteractionOutcomeUnknownDriverError(code, message, false);
      }
      throw error;
    }
  }

  async validate(command: ComputerActionCommand): Promise<void> {
    this.assertOpen();
    try {
      // A check sends nothing, so a stopped helper is replaced for it too.
      await this.readWithRecovery(async (client) => {
        this.assertClickContinuation(command, client);
        this.assertActionBatch(command, client);
        await client.validate(nativeCommand(command));
      });
    } catch (error) {
      throw predispatchError(error);
    }
  }

  async dispatch(
    command: ComputerActionCommand,
    trace?: InteractionDispatchTrace,
  ): Promise<ComputerObservationValue | null> {
    this.assertOpen();
    const materialized = materializeActionCommandSecrets(command);
    // A stand-in names an element's label, which could show a typed secret.
    const standIn = trace ? (item: ComputerBackendRoleStandIn) => trace.record(item) : undefined;
    const unconfirmed = trace ? () => trace.record(COMPUTER_UNCONFIRMED_INPUT_TRACE) : undefined;
    const uncommitted = trace
      ? (commit: "not_committed" | "unproven") => trace.record(COMPUTER_VALUE_COMMIT_TRACE[commit])
      : undefined;
    let client: ComputerBackend | undefined;
    try {
      const active = await this.activeClient();
      client = active;
      this.assertClickContinuation(command, active);
      this.assertActionBatch(command, active);
      const native = nativeCommand(materialized);
      const observation = await active
        .dispatch(native, standIn, unconfirmed, uncommitted)
        .catch(async (error: unknown) => {
          const text = this.capabilities.clipboard ? untypeableText(materialized, error) : null;
          if (text === null) throw error;
          return await pasteText(active, native, text);
        });
      // An action that opened a window returns that window, and leaves the
      // computer in it.
      this.current = observation?.target.id ?? command.targetId;
      return observation === null ? null : this.projectObservation(observation);
    } catch (error) {
      if (error instanceof ComputerHelperStoppedError && client)
        throw await this.helperRestarted(error, client);
      if (error instanceof ComputerBackendError) {
        const code = interactionErrorCode(error.code);
        const message = driverErrorMessage(error.message);
        if (!error.dispatched) {
          const definite = new InteractionDefiniteDriverError(code, message, error.retryable);
          definite.details = error.details;
          throw definite;
        }
        const unknown = new InteractionOutcomeUnknownDriverError(code, message, false);
        unknown.details = error.details;
        // The window as read after the action, as a completed action returns
        // it, and where it leaves the computer.
        if (error.observation) {
          this.current = error.observation.target.id;
          unknown.observation = this.projectObservation(error.observation);
        }
        throw unknown;
      }
      throw error;
    }
  }

  async capture(
    targetId: string,
    options: ComputerFrameStreamOptions = {},
  ): Promise<ComputerImageFrame> {
    this.assertOpen();
    const normalized = normalizeComputerFrameStreamOptions(options);
    try {
      const frame = await this.inFrameOrder(targetId, async () => {
        const still = await this.readWithRecovery(
          async (client) =>
            await client.captureStill(targetId, {
              format: normalized.format,
              quality: normalized.quality,
              maxWidth: normalized.maxWidth,
              maxHeight: normalized.maxHeight,
            }),
        );
        this.rememberStill(targetId, still.frameId, still.targetGeneration);
        return still;
      });
      return this.projectFrame(frame, 0);
    } catch (error) {
      throw predispatchError(error);
    }
  }

  /** Runs one frame-making capture of a target after the ones requested before
   * it, so the helper's newest frame is the one requested last. */
  private async inFrameOrder<T>(targetId: string, capture: () => Promise<T>): Promise<T> {
    const previous = this.frameOrder.get(targetId) ?? Promise.resolve();
    const run = previous.then(capture);
    const tail = run.then(
      () => undefined,
      () => undefined,
    );
    this.frameOrder.set(targetId, tail);
    try {
      return await run;
    } finally {
      if (this.frameOrder.get(targetId) === tail) this.frameOrder.delete(targetId);
    }
  }

  private rememberStill(targetId: string, frameId: string, targetGeneration: string): void {
    this.stills.delete(targetId);
    this.stills.set(targetId, { sequence: ++this.stillSequence, frameId, targetGeneration });
    // Oldest first: a Map iterates in insertion order.
    for (const key of this.stills.keys()) {
      if (this.stills.size <= MAX_REMEMBERED_STILLS) break;
      this.stills.delete(key);
    }
  }

  async clipboard(): Promise<ComputerClipboardValue> {
    this.assertOpen();
    try {
      return ComputerClipboard.parse({
        computerSessionId: this.computerSessionId,
        controllerGeneration: this.controllerGeneration,
        ...(await this.readWithRecovery(async (client) => await client.clipboard())),
        observedAt: this.now().toISOString(),
      });
    } catch (error) {
      throw predispatchError(error);
    }
  }

  async subscribeFrames(
    targetId: string,
    options: ComputerFrameStreamOptions = {},
  ): Promise<ComputerFrameSubscription> {
    this.assertOpen();
    const normalized = normalizeComputerFrameStreamOptions(options);
    let group = this.frameStreams.get(targetId);
    while (group?.stopping) {
      await group.done;
      this.assertOpen();
      group = this.frameStreams.get(targetId);
    }
    if (!group) {
      group = {
        profiles: new Map(),
        sourceClient: null,
        sourceKey: null,
        sourceTransition: Promise.resolve(),
        stopping: false,
        done: null,
      };
      this.frameStreams.set(targetId, group);
    }
    const key = computerFrameStreamProfileKey(normalized);
    let profile = group.profiles.get(key);
    if (profile?.stopped) {
      await profile.done;
      // Retiring the last profile can also retire its group. Reacquire both
      // from the registry so renewal cannot attach to a detached/stopping source.
      return this.subscribeFrames(targetId, options);
    }
    let created = false;
    if (!profile) {
      if (group.profiles.size >= MAX_FRAME_PROFILES_PER_TARGET) {
        throw new InteractionControllerError(
          "resource_unavailable",
          "computer target frame-profile bound was reached",
          true,
        );
      }
      profile = {
        key,
        options: normalized,
        subscriptions: new Map(),
        sequence: 0,
        stopped: false,
        done: null,
      };
      group.profiles.set(key, profile);
      created = true;
    }
    const subscriptionCount = [...group.profiles.values()].reduce(
      (sum, candidate) => sum + candidate.subscriptions.size,
      0,
    );
    if (subscriptionCount >= MAX_FRAME_SUBSCRIBERS_PER_TARGET) {
      throw new InteractionControllerError(
        "resource_unavailable",
        "computer target frame-subscriber bound was reached",
        true,
      );
    }
    const subscriptionId = randomUUID();
    const subscription = new LatestComputerFrameSubscription(async () => {
      this.releaseFrameSubscription(targetId, key, subscriptionId);
    });
    profile.subscriptions.set(subscriptionId, subscription);
    if (created) profile.done = this.runFrameStream(targetId, group, profile);
    return subscription;
  }

  async close(): Promise<void> {
    if (this.closePromise) return await this.closePromise;
    this.closed = true;
    this.closePromise = this.performClose();
    return await this.closePromise;
  }

  private async performClose(): Promise<void> {
    const groups = [...this.frameStreams.entries()];
    const profiles = groups.flatMap(([, group]) => [...group.profiles.values()]);
    const subscriptions = profiles.flatMap((profile) => {
      profile.stopped = true;
      return [...profile.subscriptions.values()];
    });
    const subscriptionResults = await Promise.allSettled(
      subscriptions.map(async (subscription) => await subscription.close()),
    );
    // Let each producer observe `stopped` and send its explicit StopCapture
    // request before closing the native RPC pipe. Otherwise the helper retains
    // ScreenCaptureKit streams during EOF teardown, forcing the client through
    // its kill timeout and making an ordinary ComputerSession end exceed the
    // placement gateway deadline.
    const profileResults = await Promise.allSettled(
      profiles.map(async (profile) => {
        if (profile.done) await profile.done;
      }),
    );
    const groupResults = await Promise.allSettled(
      groups.map(async ([targetId, group]) => {
        if (!group.stopping) this.beginStopFrameGroup(targetId, group);
        if (group.done) await group.done;
      }),
    );
    this.frameStreams.clear();
    await this.recovery?.catch(() => undefined);
    try {
      await this.client.close();
    } catch (error) {
      this.cleanupFailures.push(error);
    }
    const failures = [...subscriptionResults, ...profileResults, ...groupResults].flatMap(
      (result) => (result.status === "rejected" ? [result.reason] : []),
    );
    failures.push(...this.cleanupFailures);
    if (failures.length > 0)
      throw new UnsettledCleanupError(failures, "computer driver cleanup failed");
  }

  private projectTarget(target: ComputerBackendTarget, current = false): ComputerTargetValue {
    return ComputerTarget.parse({
      ...target,
      ...(current ? { current: true } : {}),
      computerSessionId: this.computerSessionId,
      controllerGeneration: this.controllerGeneration,
    });
  }

  private assertClickContinuation(command: ComputerActionCommand, client: ComputerBackend): void {
    if (
      command.action.type === "pointer" &&
      command.action.clickCount === 2 &&
      client.initialCapabilities.pointerClickContinuation !== true
    ) {
      throw new ComputerBackendError(
        "unsupported",
        'This computer cannot turn an earlier click into a double-click, so nothing was sent: send one pointer action with action "double_click" at that point instead',
        false,
        false,
      );
    }
  }

  private assertActionBatch(command: ComputerActionCommand, client: ComputerBackend): void {
    if (command.action.type === "batch" && client.initialCapabilities.actionBatches !== true)
      throw new ComputerBackendError(
        "unsupported",
        "this computer runs a batch one action at a time; send each action separately",
        false,
        false,
      );
  }

  private projectObservation(observation: ComputerBackendObservation): ComputerObservationValue {
    return ComputerObservation.parse({
      protocolVersion: 1,
      observationId: observation.observationId,
      computerSessionId: this.computerSessionId,
      target: this.projectTarget(observation.target),
      frameId: observation.frameId,
      semantic: this.capabilities.semanticObservation
        ? {
            kind: "snapshot",
            roots: observation.roots,
            nodeCount: observation.nodeCount,
            ...(observation.incomplete ? { incomplete: observation.incomplete } : {}),
            ...(observation.readByNativeTools ? { readByNativeTools: true } : {}),
          }
        : null,
      screenshot: null,
      focusedRef: observation.focusedRef,
      changedRegions: observation.changedRegions,
      observedAt: this.now().toISOString(),
    });
  }

  private async runFrameStream(
    targetId: string,
    group: TargetFrameGroup,
    profile: TargetFrameProfile,
  ): Promise<void> {
    const captureOptions: ComputerBackendCaptureOptions = {
      format: profile.options.format,
      quality: profile.options.quality,
      maxWidth: profile.options.maxWidth,
      maxHeight: profile.options.maxHeight,
    };
    let recoveryAttempted = false;
    try {
      while (!this.closed && !profile.stopped && profile.subscriptions.size > 0) {
        let client = await this.activeClient();
        try {
          client = await this.ensureFrameSource(targetId, group);
          while (!this.closed && !profile.stopped && profile.subscriptions.size > 0) {
            const native = await client.capture(targetId, captureOptions);
            profile.sequence += 1;
            if (
              native.width > profile.options.maxWidth ||
              native.height > profile.options.maxHeight
            ) {
              throw new InteractionControllerError(
                "driver_failed",
                "native frame did not honor the requested stream dimensions",
              );
            }
            const sequenced = this.projectFrame(native, profile.sequence);
            for (const subscription of profile.subscriptions.values()) subscription.push(sequenced);
            await delay(FRAME_INTERVAL_MS * profile.options.everyNthFrame);
          }
          return;
        } catch (error) {
          if (
            !recoveryAttempted &&
            !this.closed &&
            !profile.stopped &&
            profile.subscriptions.size > 0 &&
            recoverableNativeFailure(error)
          ) {
            recoveryAttempted = true;
            await this.recoverClient(client);
            group.sourceClient = null;
            group.sourceKey = null;
            continue;
          }
          throw error;
        }
      }
    } catch (error) {
      profile.stopped = true;
      const failure = error instanceof Error ? error : new Error(String(error));
      for (const subscription of profile.subscriptions.values()) subscription.fail(failure);
    } finally {
      profile.stopped = true;
      if (group.profiles.get(profile.key) === profile) group.profiles.delete(profile.key);
      if (group.profiles.size === 0 && this.frameStreams.get(targetId) === group) {
        this.beginStopFrameGroup(targetId, group);
      }
    }
  }

  private releaseFrameSubscription(
    targetId: string,
    profileKey: string,
    subscriptionId: string,
  ): void {
    const profile = this.frameStreams.get(targetId)?.profiles.get(profileKey);
    if (!profile) return;
    profile.subscriptions.delete(subscriptionId);
    if (profile.subscriptions.size === 0) profile.stopped = true;
  }

  private async ensureFrameSource(
    targetId: string,
    group: TargetFrameGroup,
  ): Promise<ComputerBackend> {
    const transition = group.sourceTransition
      .catch(() => undefined)
      .then(async () => {
        this.assertOpen();
        if (group.stopping) throw new Error("computer frame source is stopping");
        const activeProfiles = [...group.profiles.values()].filter(
          (profile) => !profile.stopped && profile.subscriptions.size > 0,
        );
        if (activeProfiles.length === 0) throw new Error("computer frame source has no viewers");
        const client = await this.activeClient();
        const sourceOptions: ComputerBackendCaptureOptions = {
          format: "png",
          quality: 100,
          maxWidth: Math.max(...activeProfiles.map((profile) => profile.options.maxWidth)),
          maxHeight: Math.max(...activeProfiles.map((profile) => profile.options.maxHeight)),
        };
        const sourceKey = [
          sourceOptions.format,
          sourceOptions.quality,
          sourceOptions.maxWidth,
          sourceOptions.maxHeight,
        ].join(":");
        if (group.sourceClient === client && group.sourceKey === sourceKey) return;
        await client.startCapture(targetId, sourceOptions);
        group.sourceClient = client;
        group.sourceKey = sourceKey;
      });
    group.sourceTransition = transition;
    await transition;
    if (!group.sourceClient) throw new Error("computer frame source did not start");
    return group.sourceClient;
  }

  private async stopCapturesOnClient(client: ComputerBackend): Promise<void> {
    await Promise.allSettled(
      [...this.frameStreams.entries()].map(async ([targetId, group]) => {
        await group.sourceTransition.catch(() => undefined);
        if (group.sourceClient !== client) return;
        try {
          await client.stopCapture(targetId);
        } catch {
          // Closing/replacing the helper is the remaining teardown fence.
        }
        group.sourceClient = null;
        group.sourceKey = null;
      }),
    );
  }

  private beginStopFrameGroup(targetId: string, group: TargetFrameGroup): void {
    if (group.stopping) return;
    group.stopping = true;
    group.done = group.sourceTransition
      .catch(() => undefined)
      .then(async () => {
        if (group.sourceClient) {
          try {
            await group.sourceClient.stopCapture(targetId);
          } catch {
            // Closing/replacing the helper is an equivalent teardown fence.
          }
        }
      })
      .finally(() => {
        if (this.frameStreams.get(targetId) === group) this.frameStreams.delete(targetId);
      });
  }

  private projectFrame(frame: ComputerBackendFrame, sequence: number): ComputerImageFrame {
    return {
      frameId: frame.frameId,
      computerSessionId: this.computerSessionId,
      controllerGeneration: this.controllerGeneration,
      targetId: frame.targetId,
      targetGeneration: frame.targetGeneration,
      sequence,
      mediaType: frame.mimeType,
      width: frame.width,
      height: frame.height,
      data: frame.data,
      capturedAt: this.now().toISOString(),
    };
  }

  private assertOpen(): void {
    if (this.closed)
      throw new InteractionControllerError("controller_lost", "computer driver closed");
    if (this.helperLost) throw this.helperLost;
  }

  private async activeClient(): Promise<ComputerBackend> {
    if (this.recovery) await this.recovery;
    this.assertOpen();
    return this.client;
  }

  private async readWithRecovery<T>(
    operation: (client: ComputerBackend) => Promise<T>,
  ): Promise<T> {
    const client = await this.activeClient();
    try {
      return await operation(client);
    } catch (error) {
      // Typed adapter failures describe the OS operation and leave the helper
      // healthy. Everything else is a helper transport/protocol failure. Reads
      // are side-effect-free, so replace the poisoned process once and retry.
      if (error instanceof ComputerBackendError || !this.clientFactory) throw error;
      const replacement = await this.recoverClient(client);
      return await operation(replacement);
    }
  }

  /** An action whose helper had stopped before it was sent: nothing was done.
   * The helper is replaced now, so a retry after a fresh look works; refs
   * and frames of the stopped helper are gone with it. */
  private async helperRestarted(
    error: ComputerHelperStoppedError,
    stopped: ComputerBackend,
  ): Promise<Error> {
    if (!this.clientFactory) return error;
    try {
      await this.recoverClient(stopped);
    } catch (recoveryError) {
      return recoveryError instanceof Error ? recoveryError : new Error(String(recoveryError));
    }
    return new InteractionDefiniteDriverError(
      "resource_unavailable",
      "The computer helper had stopped, so nothing was done. It has been restarted: observe the screen again, then retry.",
      true,
    );
  }

  private async recoverClient(failedClient: ComputerBackend): Promise<ComputerBackend> {
    this.assertOpen();
    if (this.client !== failedClient) return await this.activeClient();
    if (this.recovery) return await this.recovery;
    if (!this.clientFactory) {
      throw new Error("native computer helper recovery is unavailable");
    }
    const recovery = (async () => {
      // EOF/SIGKILL without StopCapture leaves ScreenCaptureKit streams in
      // replayd. Stop every live producer on this incarnation first.
      await this.stopCapturesOnClient(failedClient);
      await this.retireClient(failedClient);
      this.assertOpen();
      let replacement: ComputerBackend;
      try {
        replacement = await this.clientFactory!();
      } catch (error) {
        if (error instanceof UnsettledCleanupError) this.cleanupFailures.push(error);
        throw new InteractionControllerError(
          "resource_unavailable",
          "The computer helper stopped and could not be restarted. Retry, or end this ComputerSession and open a new one.",
          true,
        );
      }
      if (
        replacement.identity.platform !== this.platform ||
        replacement.identity.adapterId !== failedClient.identity.adapterId
      ) {
        await this.retireClient(replacement);
        throw new Error("replacement native computer helper is incompatible");
      }
      if (this.closed) {
        await this.retireClient(replacement);
        throw new Error("computer driver closed during native helper recovery");
      }
      this.client = replacement;
      return replacement;
    })();
    this.recovery = recovery;
    try {
      return await recovery;
    } finally {
      if (this.recovery === recovery) this.recovery = null;
    }
  }

  private async retireClient(client: ComputerBackend): Promise<void> {
    try {
      await client.close();
    } catch (error) {
      // A helper that crashed or had to be killed is gone and its executable
      // was removed, so nothing of it remains and its replacement can start.
      // A helper that may still run cannot be replaced.
      if (error instanceof UnsettledCleanupError && error.processExited) return;
      this.cleanupFailures.push(error);
      this.helperLost = new InteractionControllerError(
        "controller_lost",
        "The computer helper stopped responding and could not be shut down, so this ComputerSession cannot continue. End it and open a new one.",
      );
      throw this.helperLost;
    }
  }
}

function recoverableNativeFailure(error: unknown): boolean {
  if (!(error instanceof ComputerBackendError)) return false;
  return (
    error.retryable &&
    (error.code === "timeout" || error.code === "driver_failed" || error.code === "unavailable")
  );
}

const DRIVER_ERROR_MAX_CHARS = 1_200;

/** A backend failure's text as the caller sees it, bounded. */
function driverErrorMessage(message: string): string {
  return message.length > DRIVER_ERROR_MAX_CHARS
    ? `${message.slice(0, DRIVER_ERROR_MAX_CHARS - 1)}…`
    : message;
}

function nativeCommand(command: ComputerActionCommand): ComputerBackendActionCommand {
  return {
    operationId: command.operationId,
    targetId: command.targetId,
    expectedTargetGeneration: command.expectedTargetGeneration,
    expectedObservationId: command.expectedObservationId,
    expectedFrameId: command.expectedFrameId,
    action: command.action,
  };
}

function secretValueDriverError(error: unknown): unknown {
  return error instanceof InteractionSecretValueError
    ? new InteractionDefiniteDriverError("invalid_action", error.message)
    : error;
}

/** References replaced right before dispatch; the side map is dropped. */
function materializeActionCommandSecrets(command: ComputerActionCommand): ComputerActionCommand {
  if (command.secretValues === undefined) return command;
  try {
    const action = materializeComputerActionSecrets(command);
    const { secretValues: _consumed, ...rest } = command;
    return { ...rest, action };
  } catch (error) {
    throw secretValueDriverError(error);
  }
}

function materializeNativeCommandSecrets(command: ComputerNativeCommand): ComputerNativeCommand {
  if (command.secretValues === undefined) return command;
  try {
    const args = materializeComputerNativeSecrets(command);
    const { secretValues: _consumed, ...rest } = command;
    return { ...rest, arguments: args };
  } catch (error) {
    throw secretValueDriverError(error);
  }
}

const UNTYPEABLE_CHARACTER = /keymap cannot type Unicode scalar U\+[0-9A-F]+; use clipboard paste/u;
/** Text the native keymap refused before emitting any key, so all of it is
 * still untyped. Line breaks and tabs are keys with their own effect (submit,
 * focus change) and are never replaced by a paste. */
function untypeableText(command: ComputerActionCommand, error: unknown): string | null {
  if (
    command.action.type !== "keyboard" ||
    command.action.action !== "type" ||
    !(error instanceof ComputerBackendError) ||
    error.code !== "unsupported" ||
    error.dispatched ||
    !UNTYPEABLE_CHARACTER.test(error.message)
  ) {
    return null;
  }
  const text = command.action.value;
  if (
    /[\u0000-\u001f\u007f-\u009f]/u.test(text) ||
    new TextEncoder().encode(text).byteLength > INTERACTION_MAX_CLIPBOARD_BYTES
  ) {
    return null;
  }
  return text;
}

/** The Linux helper's paste that carries its own text: it pastes `text` into
 * the target and then puts the person's previous clipboard text back once the
 * target has read it. */
const RESTORING_PASTE_ADAPTER = "opengeni.native.linux.v1";

/** Types `text` by pasting it into the same target. The Linux helper restores
 * the previous clipboard afterwards; elsewhere, or with an older helper that
 * refuses text on a paste, the seat clipboard is written and keeps the text.
 * Every step is validated before the clipboard changes. */
async function pasteText(
  client: ComputerBackend,
  command: ComputerBackendActionCommand,
  text: string,
): Promise<ComputerBackendObservation | null> {
  if (client.identity.adapterId === RESTORING_PASTE_ADAPTER) {
    const restoring = {
      ...command,
      action: { type: "clipboard", operation: "paste", text },
    } as const;
    const supported = await client.validate(restoring).then(
      () => true,
      (error: unknown) => {
        if (
          error instanceof ComputerBackendError &&
          (error.code === "invalid_action" || error.code === "unsupported")
        ) {
          return false;
        }
        throw error;
      },
    );
    if (supported) return await client.dispatch(restoring);
  }
  const write = { ...command, action: { type: "clipboard", operation: "write", text } } as const;
  const paste = { ...command, action: { type: "clipboard", operation: "paste" } } as const;
  await client.validate(write);
  await client.validate(paste);
  await client.dispatch(write);
  return await client.dispatch(paste);
}

/** A read or validation failure as the caller sees it; the backend's text
 * (which can carry CUA's own words) is bounded like any other error. */
function predispatchError(error: unknown): Error {
  if (!(error instanceof ComputerBackendError)) {
    return error instanceof Error ? error : new Error(String(error));
  }
  return new InteractionControllerError(
    interactionErrorCode(error.code),
    driverErrorMessage(error.message),
    error.retryable,
  );
}

function interactionErrorCode(code: ComputerBackendError["code"]): InteractionError["code"] {
  if (code === "unavailable") return "resource_unavailable";
  return code;
}

async function delay(milliseconds: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, milliseconds));
}
