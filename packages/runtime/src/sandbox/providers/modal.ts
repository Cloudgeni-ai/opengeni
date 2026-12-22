import {
  ModalSandboxClient,
  type ModalSandboxSession,
  type ModalSandboxSessionState,
} from "@openai/agents-extensions/sandbox/modal";
import { effectiveModalIdleTimeoutSeconds, modalSandboxResourceBounds } from "@opengeni/config";
import { CAPABILITY_DESCRIPTORS } from "../capabilities";
import { SandboxConfigError } from "../errors";
import {
  type ModalCreateLifecycle,
  type OpenGeniModalSandboxClientOptions,
  createModalSessionWithLifecycle,
  resumeModalSessionOnSharedClient,
} from "./modal-create-session";
import { resolveModalCheckpointProviderBindingForSession } from "./modal/checkpoint-binding";
import { resolveModalImageSelector } from "./modal/registry-images";
import {
  type MutableModalSandboxSession,
  installOpenGeniModalSnapshotPolicy,
} from "./modal/session-policy";
import {
  type ProviderRegistration,
  REPEATABLE_CONFIGURED_WORKSPACE_CAPTURE,
  providerWorkspacePersistence,
} from "./types";

export { ModalProcessObservationUnavailableError } from "../errors";
export type { ModalCheckpointProviderBinding } from "@opengeni/contracts";
export * from "./modal/attribution";
export {
  resolveModalCheckpointProviderBindingForSession,
  modalSessionMatchesCheckpointProviderBinding,
  resolveModalCheckpointProviderBinding,
  resolveModalCheckpointProviderBindingForLiveSandbox,
  MODAL_CHECKPOINT_BINDING_FENCED_MESSAGE,
  ModalCheckpointBindingFencedError,
  deleteModalCheckpointSnapshot,
} from "./modal/checkpoint-binding";
export {
  isModalTaskExecStartPreDispatchUnavailableError,
  isModalCommandStartOutcomeUnknownError,
  isModalExecAlreadyCompletedError,
} from "./modal/exec-errors";
export * from "./modal/lifecycle";
export type { ModalModuleLoader } from "./modal/module";
export * from "./modal/orphan-sweep";
export * from "./modal/registry-images";
export { installOpenGeniModalSnapshotPolicy } from "./modal/session-policy";
export * from "./modal/turn-binding";

/** A create with no durable admission callback (cold starts from the viewer,
 * Channel A, rematerialization and rig verification) still takes the bounded
 * path; it simply records nothing before dispatch. */
const UNRECORDED_MODAL_CREATE: ModalCreateLifecycle = {
  beforeDispatch: async () => {},
  onCreated: async () => {},
};

export class OpenGeniModalSandboxClient extends ModalSandboxClient {
  readonly #snapshotFilesystemTimeoutMs: number | undefined;
  readonly #createOptions: OpenGeniModalSandboxClientOptions;

  constructor(options?: OpenGeniModalSandboxClientOptions) {
    super(options);
    this.#snapshotFilesystemTimeoutMs = options?.snapshotFilesystemTimeoutMs;
    this.#createOptions = { ...options };
  }

  /**
   * Every Modal box starts through Opengeni's own create. The pinned Agents
   * adapter's create builds its own Modal client: it sends only the CPU and
   * memory reservation, never the ceilings or egress allowlists, and it
   * bypasses the create boundary that refuses a SandboxCreate without
   * ceilings, so a box it started could use a whole host.
   */
  override async create(
    args?: Parameters<ModalSandboxClient["create"]>[0],
    manifestOptions?: Parameters<ModalSandboxClient["create"]>[1],
  ): Promise<ModalSandboxSession> {
    if (manifestOptions !== undefined) {
      throw new SandboxConfigError(
        "modal",
        "Modal create does not take positional manifest options",
      );
    }
    return await createModalSessionWithLifecycle(
      this.#createOptions,
      args,
      UNRECORDED_MODAL_CREATE,
      installOpenGeniModalSnapshotPolicy,
    );
  }

  async createWithLifecycle(
    args: Parameters<ModalSandboxClient["create"]>[0],
    lifecycle: ModalCreateLifecycle,
  ): Promise<ModalSandboxSession> {
    return await createModalSessionWithLifecycle(
      this.#createOptions,
      args,
      lifecycle,
      installOpenGeniModalSnapshotPolicy,
    );
  }

  override async resume(state: ModalSandboxSessionState): Promise<ModalSandboxSession> {
    // Snapshot timeout is an operator-controlled execution budget, not durable
    // provider identity. Older resume envelopes legitimately retain the value
    // that was current when the box was created; letting that stale value win
    // makes a later production increase ineffective exactly when a large
    // workspace needs it. Rebind only this operational field while preserving
    // every provider-identity and filesystem field byte-for-byte.
    const effectiveState =
      this.#snapshotFilesystemTimeoutMs === undefined ||
      state.snapshotFilesystemTimeoutMs === this.#snapshotFilesystemTimeoutMs
        ? state
        : {
            ...state,
            snapshotFilesystemTimeoutMs: this.#snapshotFilesystemTimeoutMs,
          };
    const session = await this.resumeOnSharedClient(effectiveState);
    return installOpenGeniModalSnapshotPolicy(session);
  }

  /** Reattach on the shared process-wide Modal client (see
   * resumeModalSessionOnSharedClient). Replaces the pinned adapter's resume,
   * which built a new client for every call. */
  async resumeOnSharedClient(state: ModalSandboxSessionState): Promise<ModalSandboxSession> {
    return await resumeModalSessionOnSharedClient(this.#createOptions, state);
  }
}

export const modalProvider: ProviderRegistration = {
  backend: "modal",
  exactResumeMode: "ordinary",
  instanceIdFields: ["sandboxId"],
  workspaceCapturePolicy(state) {
    const persistence = providerWorkspacePersistence(state);
    if (persistence === "snapshot_filesystem" || persistence === "snapshot_directory") {
      return {
        takeover: "same_request",
        strategy: "configured",
        liveInstance: "preserved",
      };
    }
    return REPEATABLE_CONFIGURED_WORKSPACE_CAPTURE;
  },
  async buildImmutableImage({ settings, session, requestId, timeoutMs }) {
    const mutable = session as MutableModalSandboxSession;
    const sandboxId = mutable.state?.sandboxId;
    const sandboxes = mutable.modal?.sandboxes;
    if (!sandboxId || typeof sandboxes?.fromId !== "function") {
      throw new Error("Modal provider image build requires an exact live sandbox identity");
    }
    const snapshotHandle = await sandboxes.fromId(sandboxId);
    try {
      if (typeof snapshotHandle.snapshotFilesystem !== "function") {
        throw new Error("Modal provider image build requires snapshotFilesystem support");
      }
      const image = (await snapshotHandle.snapshotFilesystem({
        snapshotId: requestId,
        timeoutMs,
        ttlMs: null,
      })) as { imageId?: unknown; objectId?: unknown };
      const imageId =
        typeof image.imageId === "string"
          ? image.imageId
          : typeof image.objectId === "string"
            ? image.objectId
            : null;
      if (!imageId) {
        throw new Error("Modal provider image snapshot returned no immutable image id");
      }
      const binding = await resolveModalCheckpointProviderBindingForSession(settings, session);
      return {
        provider: "modal",
        backend: "modal",
        imageId,
        imageDigest: null,
        providerBindingKey: binding.key,
        providerBinding: binding.binding,
      };
    } finally {
      snapshotHandle.detach?.();
    }
  },
  descriptor: CAPABILITY_DESCRIPTORS.modal,
  sessionSupportsPty: true,
  validateCredentials(settings) {
    // both-or-neither (preserves existing validation at config validateSettings).
    if (Boolean(settings.modalTokenId) !== Boolean(settings.modalTokenSecret)) {
      throw new SandboxConfigError(
        "modal",
        "OPENGENI_MODAL_TOKEN_ID and OPENGENI_MODAL_TOKEN_SECRET must both be set or both omitted",
      );
    }
    if (!settings.modalAppName) {
      throw new SandboxConfigError("modal", "OPENGENI_MODAL_APP_NAME is required");
    }
  },
  build({ settings, environment, exposedPorts }) {
    const options: OpenGeniModalSandboxClientOptions = {
      appName: settings.modalAppName,
      timeoutMs: settings.modalTimeoutSeconds * 1000,
      sandboxCreateTimeoutS: Math.ceil(settings.sandboxWarmingTimeoutMs / 1000),
      // The Agents Extensions session persists this value in its provider
      // state and passes it to persistWorkspace(). Keep it aligned with the
      // same current setting that bounds Opengeni's outer capture operation.
      snapshotFilesystemTimeoutMs: settings.sandboxSnapshotTimeoutMs,
      exposedPorts,
      env: environment,
      // A registry image's own CMD is not a sandbox keepalive contract (for
      // example, python:3.12-slim can exit immediately). Keep the provider's
      // control process alive so exec/resume remains available; Modal's hard
      // timeout and explicit Opengeni teardown still own the box lifetime.
      useSleepCmd: true,
    };
    // gap-fill (module 03 §4.1): these SDK options were previously unmapped.
    // ALWAYS pin idleTimeoutMs (sandbox-file-persistence): an UNSET idle timeout
    // lets the SDK send idleTimeoutSecs=undefined, so Modal applies its short
    // server-default idle-reap and kills an idle (between-turns) box LONG before
    // Opengeni's reaper can resume+snapshot it. effectiveModalIdleTimeoutSeconds
    // defaults this to the hard lifetime so the box survives its full warm window
    // and the reaper — not Modal's idle-reap — governs teardown (and snapshots
    // /workspace first).
    options.idleTimeoutMs = effectiveModalIdleTimeoutSeconds(settings) * 1000;
    // Every new box carries hard CPU and memory ceilings (and an unpaid
    // organization's box its lower ceilings and optional egress allowlists).
    // Missing or zero ceilings throw here, and the create boundary refuses a
    // SandboxCreate without them, so no box starts unbounded.
    let bounds: ReturnType<typeof modalSandboxResourceBounds>;
    try {
      bounds = modalSandboxResourceBounds(settings);
    } catch (error) {
      throw new SandboxConfigError(
        "modal",
        error instanceof Error ? error.message : "Modal sandbox ceilings are invalid",
      );
    }
    options.cpu = bounds.cpu;
    options.cpuLimit = bounds.cpuLimit;
    options.memoryMiB = bounds.memoryMiB;
    options.memoryLimitMiB = bounds.memoryLimitMiB;
    if (bounds.outboundCidrAllowlist || bounds.outboundDomainAllowlist) {
      options.outboundCidrAllowlist = bounds.outboundCidrAllowlist ?? [];
      options.outboundDomainAllowlist = bounds.outboundDomainAllowlist ?? [];
    }
    if (settings.modalRegions !== undefined) {
      options.regions = [...settings.modalRegions];
    }
    if (settings.modalWorkspacePersistence) {
      options.workspacePersistence = settings.modalWorkspacePersistence;
    }
    const imageSelector = resolveModalImageSelector(settings);
    if (imageSelector) {
      options.image = imageSelector;
    }
    if (settings.modalTokenId) {
      options.tokenId = settings.modalTokenId;
    }
    if (settings.modalTokenSecret) {
      options.tokenSecret = settings.modalTokenSecret;
    }
    if (settings.modalEnvironment) {
      options.environment = settings.modalEnvironment;
    }
    return new OpenGeniModalSandboxClient(options);
  },
};
