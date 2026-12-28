import type { SandboxClient } from "@openai/agents/sandbox";
import {
  type SandboxCreateAdmission,
  type Settings,
  collectSandboxEnvironment,
} from "@opengeni/config";
import {
  type SandboxBackend,
  type WorkspaceArchiveObjectRef,
  parseWorkspaceArchiveDescriptor,
  parseWorkspaceArchiveObjectRef,
} from "@opengeni/contracts";
import { errorMessage } from "@opengeni/contracts/values";
import type { RuntimeMetricsHooks } from "../metrics";
import {
  type RestoreWorkspaceArchive,
  settingsForWorkspaceArchiveRestore,
} from "./archive-restore";
import type { WorkspaceArchiveSpool } from "./archive-spool";
import { createSandboxClientForBackend } from "./client-factory";
import type { ComputeCreateIdentity } from "./compute/session";
import {
  SandboxConfigError,
  SandboxCreateNotAdmittedError,
  SandboxProviderContinuityUnavailableError,
  SandboxResumeStateUnavailableError,
} from "./errors";
import {
  type EstablishedSandboxSession,
  type SandboxCreatedCallback,
  terminateCreatedSandbox,
  terminateUnpublishedSandboxSession,
} from "./established-session";
import { type ResumeCapableClient, resumeExactSandboxSession } from "./exact-resume";
import {
  type PortableWorkspaceTar,
  convertHostWorkspaceArchiveToTar,
  restoreHostWorkspaceArchive,
} from "./host-archive-spool";
import { parsedEnvelopeContinuity } from "./provider-continuity";
import { isProviderSandboxNotFoundError } from "./provider-errors";
import { assertConsistentSandboxProviderIdentity, readInstanceId } from "./provider-identity";
import { isProviderApiThrottleError } from "./providers";
import { ensureModalRegistryImage } from "./providers/modal/registry-images";
import type { ModalCreateIntent } from "./providers/modal-create-boundary";
import { deserializeSandboxSessionStateEnvelope } from "./session-state-entry";
import {
  type WorkspaceArchiveDescriptor,
  readVerifiedWorkspaceArchive,
  verifyRestoredWorkspace,
  verifyRestoredWorkspaceContents,
  workspaceArchiveExcludedPaths,
  workspaceArchiveHydrationFailureSummary,
} from "./workspace-archive";
import { WorkspaceArchiveIntegrityError } from "./workspace-archive-integrity";
import {
  hydrateWorkspaceTarStreamFromSpool,
  readWorkspaceArchiveSpool,
  workspaceTarProtectedPaths,
  workspaceTarStreamSession,
} from "./workspace-tar-stream";

/**
 * Establish from one recovery envelope under an explicit creation policy. The
 * envelope is the lease's box-identity descriptor (the same per-turn `_sandbox`
 * envelope upserted by the turn activity).
 *
 *  - `opts.backendOverride ?? envelope.backendId ?? settings.sandboxBackend`
 *    selects the backend; the client is built for THAT backend (resume-by-id is
 *    fenced to the original provider).
 *  - warm reattach: deserialize the envelope sessionState → client.resume(state)
 *    (no lock; R4-safe). `resume-only` propagates provider NotFound.
 *  - `create-or-restore`: the elected owner may replace a missing warm instance,
 *    or create directly from a cold/null envelope. Only the holder lease
 *    admission elected may create, so this mode requires its
 *    SandboxCreateAdmission.
 */
export async function establishSandboxSessionFromEnvelope(
  settings: Settings,
  envelope: Record<string, unknown> | null,
  opts: EstablishSandboxSessionOptions,
): Promise<EstablishedSandboxSession> {
  const admission = opts.recovery === "create-or-restore" ? opts.admission : null;
  // Checked at run time too: an untyped caller must not create unadmitted.
  if (opts.recovery === "create-or-restore" && !admission) {
    throw new SandboxCreateNotAdmittedError(
      opts.backendOverride ??
        (envelope?.backendId as string | undefined) ??
        settings.sandboxBackend,
    );
  }
  return await establishAdmittedSandboxSession(settings, envelope, { ...opts, admission });
}

/** How establishSandboxSessionFromEnvelope may reach a box: `resume-only`
 * never creates one; `create-or-restore` may, and requires the
 * SandboxCreateAdmission lease admission issued to the elected spawner. */
export type EstablishSandboxSessionOptions = EstablishSandboxSessionCommonOptions &
  (
    | { recovery: "resume-only" }
    | {
        recovery: "create-or-restore";
        /** The permission to create this box (AcquireLeaseResult spawner's
         * createAdmission). A compute sandbox's agent is enrolled under its
         * lease identity. */
        admission: SandboxCreateAdmission;
      }
  );

type EstablishSandboxSessionCommonOptions = {
  sessionId: string;
  loadHostWorkspaceArchive?: (ref: WorkspaceArchiveObjectRef) => Promise<WorkspaceArchiveSpool>;
  backendOverride?: SandboxBackend;
  environment?: Record<string, string>;
  onSandboxCreated?: SandboxCreatedCallback;
  /** Durable lease owners fence the attempt before invoking a provider create.
   * Called for each physical attempt, including logical-image fallback. A
   * rejected hook prevents dispatch; a lost create reply is never permission
   * to invoke the fallback under the same unresolved operation. */
  onBeforeSandboxCreate?: (
    settings: Settings,
    intent?: ModalCreateIntent,
    providerContext?: unknown,
  ) => Promise<void>;
  /** Called after archive hydration but immediately before the exact workspace
   * fingerprint probe. Lease-aware callers persist `verifying` here so a box
   * is never observable as ready while verification is in flight. */
  onWorkspaceRestoreVerifying?: (descriptor: WorkspaceArchiveDescriptor) => Promise<void>;
  metrics?: RuntimeMetricsHooks;
  /** Exact pre-optimization sandbox settings. When a provider-immutable rig
   * image is missing, retry from this logical image identity rather than
   * guessing from a possibly absent tag or falling through to provider
   * defaults. */
  logicalFallbackSettings?: Settings;
  /** Isolated conformance-test/embedding seam. Ordinary runtime callers use
   * the validated provider registry. */
  clientFactory?: (
    backend: SandboxBackend,
    settings: Settings,
    environment: Record<string, string>,
  ) => unknown;
};

/** The lease a created compute box's agent is enrolled under. */
function computeCreateIdentity(admission: SandboxCreateAdmission): ComputeCreateIdentity {
  return {
    accountId: admission.accountId,
    workspaceId: admission.workspaceId,
    sandboxGroupId: admission.sandboxGroupId,
  };
}

async function establishAdmittedSandboxSession(
  settings: Settings,
  envelope: Record<string, unknown> | null,
  opts: EstablishSandboxSessionCommonOptions & {
    recovery: "create-or-restore" | "resume-only";
    admission: SandboxCreateAdmission | null;
  },
): Promise<EstablishedSandboxSession> {
  const envelopeBackend =
    typeof envelope?.backendId === "string" ? (envelope.backendId as SandboxBackend) : undefined;
  const backend =
    opts.backendOverride ?? envelopeBackend ?? (settings.sandboxBackend as SandboxBackend);
  const createImageSource =
    backend === "modal" && settings.modalImageId ? "provider_immutable" : "logical";
  const environment = opts.environment ?? collectSandboxEnvironment(settings);
  const client = (
    opts.clientFactory
      ? opts.clientFactory(backend, settings, environment)
      : createSandboxClientForBackend(backend, settings, environment, opts.metrics)
  ) as ResumeCapableClient | undefined;
  if (!client) {
    throw new SandboxConfigError(
      backend,
      `Cannot establish a sandbox session for backend "${backend}" (no client; sandboxBackend=none?)`,
    );
  }
  if (opts.recovery === "create-or-restore" && !client.create) {
    throw new SandboxConfigError(backend, `Sandbox backend "${backend}" does not support create()`);
  }

  // The manifest the box is CREATED with. Its `environment` must equal the
  // environment the agent declares for this run (buildManifest's `environment`),
  // because the SDK injects this box NON-OWNED and a live box keeps the
  // environment it was created with (the SDK never applies an environment delta
  // to a provided session; Opengeni's agents-core patch keeps the live one
  // instead of refusing the run), so the agent's manifest describes the box only
  // when they match. Lazy directory recording also needs them equal. The client's
  // constructor `env` materializes the RUNTIME env but does NOT populate
  // `manifest.environment` (a bare create() yields `new Manifest()` with an empty
  // environment), so the manifest env must be set here explicitly. `root` is left
  // to default to "/workspace" to match buildManifest's declared root (the
  // root-delta guard). The caller threads `opts.environment` = the SAME object
  // passed to runtime.buildAgent, so current==target.
  const createManifest = { environment };

  // The serialized provider state the box was last persisted as. The envelope
  // shape is the per-turn `_sandbox` entry; its `sessionState` is the provider
  // payload deserializeSandboxSessionStateEnvelope re-hydrates.
  const envelopeSessionState =
    envelope && typeof envelope === "object"
      ? (envelope as { sessionState?: unknown }).sessionState
      : undefined;

  // The persisted /workspace snapshot the reaper folded onto the lease envelope
  // (sandbox-file-persistence). Present on a re-warm whose box was drain-persisted:
  //   - WARM reattach NotFound path (box gone, full envelope still has sandboxId);
  //   - COLD lease re-warm (confirmDrainCold preserved a MINIMAL archive-only
  //     envelope `{ sessionState: { workspaceArchive } }` — NO sandboxId, so the
  //     warm-reattach branch must NOT try resume()-by-id; it cold-creates+hydrates).
  const archiveState =
    envelopeSessionState && typeof envelopeSessionState === "object"
      ? (envelopeSessionState as {
          workspaceArchive?: unknown;
          workspaceArchiveRef?: unknown;
          workspaceArchiveMeta?: unknown;
        })
      : undefined;
  // Exactly one selected revision is restored. A present archive without its
  // revision/hash/tree descriptor is not recoverable truth and fails before any
  // provider create. `workspaceArchivePrev` is retained for explicit future
  // operator selection, never silently substituted in this attempt.
  const workspaceArchiveBase64 = archiveState?.workspaceArchive;
  const workspaceArchiveMetadata = archiveState?.workspaceArchiveMeta;

  // Create one destination directly from a Modal filesystem snapshot; other
  // archive protocols hydrate the fresh destination. No archive is valid only
  // for a genuinely new workspace; callers select and verify an exact archive before
  // entering this seam. This is the SOLE archive-replay path, shared by the
  // NotFound warm-reattach path and the cold-restore branch (b) below.
  const coldRestore = async (resumeFallbackState?: unknown): Promise<EstablishedSandboxSession> => {
    // Only the holder lease admission elected may create a box.
    const admission = opts.admission;
    if (!admission) throw new SandboxCreateNotAdmittedError(backend);
    // Parse/verify lazily: a warm resume-by-id does not consume its retained
    // archive, so a legacy live box remains resumable. Creation/restoration is
    // the boundary that requires complete durable metadata.
    let workspaceArchive: RestoreWorkspaceArchive | null = readVerifiedWorkspaceArchive(
      workspaceArchiveBase64,
      workspaceArchiveMetadata,
    );
    const objectRef = parseWorkspaceArchiveObjectRef(archiveState?.workspaceArchiveRef);
    const objectDescriptor = parseWorkspaceArchiveDescriptor(workspaceArchiveMetadata);
    const hostProjection =
      objectDescriptor?.version === 1 &&
      objectDescriptor.workspace.projection === "sdk_local_archive_v1";
    if (
      objectRef &&
      objectDescriptor?.version === 1 &&
      (!hostProjection || process.platform === "linux") &&
      opts.loadHostWorkspaceArchive
    ) {
      // Every object-storage tar is read through a verified disk spool, never
      // one in-memory buffer. Local/Docker restore a host-backed archive
      // natively. Any other backend hydrates a portable tar converted from it,
      // so a deployment that changes sandbox backend can still continue chats
      // archived before the change. A portable tar streams from the spool into
      // a session that can extract a stream.
      if (
        objectRef.sha256 !== objectDescriptor.archiveSha256 ||
        objectRef.bytes !== objectDescriptor.archiveBytes
      ) {
        throw new WorkspaceArchiveIntegrityError(
          hostProjection ? "archive_metadata_invalid" : "archive_hash_mismatch",
          "Workspace archive object reference does not match its descriptor",
        );
      }
      workspaceArchive = { kind: "host_spool", descriptor: objectDescriptor, ref: objectRef };
    }
    const hostBackedBackend = backend === "local" || backend === "docker";
    if (objectRef && !workspaceArchive) {
      throw new WorkspaceArchiveIntegrityError(
        "archive_hydration_failed",
        "Selected workspace archive object has no supported restore loader",
      );
    }
    let hostSpool: WorkspaceArchiveSpool | undefined;
    try {
      // Preserve the pre-create integrity boundary used by inline archives.
      // A missing/corrupt object must not create a provider just to delete it.
      if (workspaceArchive?.kind === "host_spool") {
        hostSpool = await opts.loadHostWorkspaceArchive!(workspaceArchive.ref);
        if (
          hostSpool.sha256 !== workspaceArchive.descriptor.archiveSha256 ||
          hostSpool.byteSize !== workspaceArchive.descriptor.archiveBytes
        ) {
          throw new WorkspaceArchiveIntegrityError(
            "archive_hash_mismatch",
            "Downloaded workspace archive does not match its descriptor",
          );
        }
      }
      // The selected native artifact is the durable authority for its restore
      // protocol: a mode rollout must not make an older, verified Modal
      // snapshot impossible to hydrate. The process setting governs what the
      // destination saves from then on only where that is safe (tar after a
      // directory snapshot); otherwise the destination keeps the artifact's mode.
      const restoreSettings = settingsForWorkspaceArchiveRestore(
        backend,
        settings,
        workspaceArchive,
      );
      const createdFromFilesystemSnapshot =
        backend === "modal" &&
        workspaceArchive?.kind === "provider_snapshot" &&
        workspaceArchive.nativeSnapshot?.provider === "modal_snapshot_filesystem";
      const restoreImageSource = createdFromFilesystemSnapshot
        ? "provider_immutable"
        : createImageSource;
      // Resolve only the image this create will use. A retained filesystem
      // snapshot must not depend on the availability of today's registry image
      // or its secret. Rebuild the Modal client after registry resolution so
      // fresh/directory creates receive the resolved private-image selector.
      if (backend === "modal" && !opts.clientFactory) {
        await ensureModalRegistryImage(restoreSettings);
      }
      const restoreClient =
        restoreSettings === settings && (backend !== "modal" || opts.clientFactory)
          ? client
          : ((opts.clientFactory
              ? opts.clientFactory(backend, restoreSettings, environment)
              : createSandboxClientForBackend(
                  backend,
                  restoreSettings,
                  environment,
                  opts.metrics,
                )) as ResumeCapableClient | undefined);
      if (!restoreClient?.create) {
        throw new SandboxConfigError(
          backend,
          `Sandbox backend "${backend}" does not support fresh archive restoration`,
        );
      }
      let createdClient = restoreClient;
      let attributedDuringCreate = false;
      let providerDispatchAttempted = false;
      const createWithAttribution = async (
        candidate: ResumeCapableClient,
        createSettings: Settings,
      ) => {
        if (candidate.createWithLifecycle && opts.onBeforeSandboxCreate) {
          return await candidate.createWithLifecycle(
            { manifest: createManifest },
            {
              beforeDispatch: async (intent, providerContext) => {
                providerDispatchAttempted = true;
                await opts.onBeforeSandboxCreate!(createSettings, intent, providerContext);
              },
              onCreated: async (session) => {
                const instanceId = readInstanceId(backend, session);
                if (!instanceId) throw new Error("Modal provider receipt has no physical identity");
                await opts.onSandboxCreated?.({
                  client: candidate,
                  session,
                  sessionState: (session as { state?: unknown }).state ?? resumeFallbackState,
                  instanceId,
                  backendId: candidate.backendId,
                });
                attributedDuringCreate = true;
              },
            },
          );
        }
        // Non-Modal providers and isolated client-factory fixtures retain their
        // ordinary admission hook. Production Modal requires the wire intent.
        await opts.onBeforeSandboxCreate?.(createSettings);
        if (backend === "compute") {
          return await candidate.create!(
            { manifest: createManifest },
            { opengeniCreateIdentity: computeCreateIdentity(admission) },
          );
        }
        return await candidate.create!({ manifest: createManifest });
      };
      const createStarted = Date.now();
      let restored: Awaited<ReturnType<NonNullable<typeof restoreClient.create>>>;
      try {
        restored = await createWithAttribution(restoreClient, restoreSettings);
        recordSandboxCreateMetric(
          opts.metrics,
          restoreClient.backendId,
          restoreImageSource,
          "completed",
          createStarted,
        );
      } catch (error) {
        recordSandboxCreateMetric(
          opts.metrics,
          restoreClient.backendId,
          restoreImageSource,
          "failed",
          createStarted,
        );
        recordSandboxProviderApiThrottleMetric(
          opts.metrics,
          restoreClient.backendId,
          "create",
          error,
        );
        if (providerDispatchAttempted) {
          // Preserve the actual failure (including a known cleanup/setup
          // failure); the durable receipt decides whether outcome is unknown.
          throw error;
        }
        if (
          createdFromFilesystemSnapshot ||
          createImageSource !== "provider_immutable" ||
          backend !== "modal" ||
          !isProviderSandboxNotFoundError(restoreClient.backendId, error)
        ) {
          throw error;
        }
        const fallbackBaseSettings =
          opts.logicalFallbackSettings ??
          (settings.modalImageRef ? { ...settings, modalImageId: undefined } : null);
        if (!fallbackBaseSettings) {
          // An ID-only logical base is supported. Without the exact pre-selection
          // settings, clearing the optimized ID would silently boot Modal's
          // default image, so fail closed instead of changing the rig base.
          throw error;
        }
        const fallbackSettings = settingsForWorkspaceArchiveRestore(
          backend,
          fallbackBaseSettings,
          workspaceArchive,
        );
        await ensureModalRegistryImage(fallbackSettings);
        const fallbackClient = (
          opts.clientFactory
            ? opts.clientFactory(backend, fallbackSettings, environment)
            : createSandboxClientForBackend(backend, fallbackSettings, environment, opts.metrics)
        ) as ResumeCapableClient | undefined;
        if (!fallbackClient?.create) {
          throw new SandboxConfigError(
            backend,
            "Modal logical-image fallback does not support fresh creation",
          );
        }
        const fallbackStarted = Date.now();
        try {
          restored = await createWithAttribution(fallbackClient, fallbackSettings);
          recordSandboxCreateMetric(
            opts.metrics,
            fallbackClient.backendId,
            "logical",
            "completed",
            fallbackStarted,
          );
          createdClient = fallbackClient;
        } catch (fallbackError) {
          recordSandboxCreateMetric(
            opts.metrics,
            fallbackClient.backendId,
            "logical",
            "failed",
            fallbackStarted,
          );
          recordSandboxProviderApiThrottleMetric(
            opts.metrics,
            fallbackClient.backendId,
            "create",
            fallbackError,
          );
          throw fallbackError;
        }
      }
      let restoredState = (restored as { state?: unknown }).state;
      const restoredInstanceId = readInstanceId(backend, restored);
      if (!restoredInstanceId) {
        await terminateCreatedSandbox(createdClient, restored, restoredState);
        throw new SandboxConfigError(
          backend,
          `Sandbox backend "${backend}" created a handle without its declared provider identity`,
        );
      }
      let established: EstablishedSandboxSession = {
        client: createdClient,
        session: restored,
        sessionState: restoredState ?? resumeFallbackState,
        instanceId: restoredInstanceId,
        backendId: createdClient.backendId,
      };
      if (opts.onSandboxCreated && !attributedDuringCreate) {
        try {
          await opts.onSandboxCreated(established);
        } catch (createCallbackError) {
          await terminateCreatedSandbox(createdClient, restored, restoredState);
          throw createCallbackError;
        }
      }
      let hydrationApplied = false;
      // A host-backed archive hydrated into a remote sandbox: what the converted
      // tar materializes, verified after hydration instead of the archive's
      // host-only fingerprint projection.
      let portableContents: PortableWorkspaceTar["contents"] | null = null;
      if (workspaceArchive) {
        const hydrate = (restored as { hydrateWorkspace?: (data: Uint8Array) => Promise<void> })
          .hydrateWorkspace;
        const spooledHostProjection =
          workspaceArchive.kind === "host_spool" &&
          workspaceArchive.descriptor.workspace.projection === "sdk_local_archive_v1";
        // A portable tar read from object storage streams into a session that
        // can extract a stream; any other session hydrates it from memory.
        const tarStream =
          workspaceArchive.kind === "host_spool" && !spooledHostProjection
            ? workspaceTarStreamSession(restored)
            : null;
        if (
          !createdFromFilesystemSnapshot &&
          !(spooledHostProjection && hostBackedBackend) &&
          !tarStream &&
          typeof hydrate !== "function"
        ) {
          await terminateCreatedSandbox(createdClient, restored, restoredState);
          throw new WorkspaceArchiveIntegrityError(
            "archive_hydration_failed",
            `sandbox backend ${createdClient.backendId} cannot hydrate selected archive revision ${workspaceArchive.descriptor.revision}`,
          );
        }
        try {
          if (
            createdFromFilesystemSnapshot &&
            (restoredState as { imageId?: unknown } | undefined)?.imageId !==
              restoreSettings.modalImageId
          ) {
            throw new WorkspaceArchiveIntegrityError(
              "archive_hydration_failed",
              "Modal destination did not boot the selected filesystem snapshot",
            );
          }
          // Directory/tar hydration operates on the attributed destination.
          if (spooledHostProjection && hostBackedBackend) {
            // This is the exact newly-created, unpublished destination. The lease
            // restore fence must exclude admitted writers until verification ends;
            // descriptor-relative filesystem access alone is not writer isolation.
            const root = (restored as { state?: { workspaceRootPath?: unknown } }).state
              ?.workspaceRootPath;
            if (typeof root !== "string")
              throw new WorkspaceArchiveIntegrityError(
                "archive_hydration_failed",
                "Host archive restore has no exact workspace root",
              );
            await restoreHostWorkspaceArchive(root, hostSpool!, {
              archiveLimits: Reflect.get(restored as object, "archiveLimits"),
            });
          } else if (workspaceArchive.kind === "host_spool" && spooledHostProjection) {
            const portable = await convertHostWorkspaceArchiveToTar(hostSpool!, {
              excludedPaths: workspaceArchiveExcludedPaths(restored),
              mtimeSeconds: Date.parse(workspaceArchive.descriptor.capturedAt) / 1000,
            });
            // The descriptor was fingerprinted from the source tree when it was
            // captured; the archive must still be exactly that tree.
            const expected = workspaceArchive.descriptor.workspace;
            if (
              portable.fingerprint.sha256 !== expected.sha256 ||
              portable.fingerprint.entryCount !== expected.entryCount ||
              portable.fingerprint.fileCount !== expected.fileCount ||
              portable.fingerprint.totalFileBytes !== expected.totalFileBytes
            ) {
              throw new WorkspaceArchiveIntegrityError(
                "archive_hash_mismatch",
                `workspace archive revision ${workspaceArchive.descriptor.revision} does not match its recorded fingerprint`,
              );
            }
            await hydrate!.call(restored, portable.bytes);
            portableContents = portable.contents;
          } else if (workspaceArchive.kind === "host_spool") {
            // A portable tar from object storage: the spool was verified
            // against the descriptor before create, and the stream re-hashes
            // what it forwards, so a changed spool still fails closed.
            if (tarStream) {
              await hydrateWorkspaceTarStreamFromSpool(
                tarStream,
                hostSpool!,
                workspaceArchive.descriptor,
                {
                  rejectRelPaths: workspaceTarProtectedPaths(restored),
                  archiveLimits: Reflect.get(restored as object, "archiveLimits"),
                },
              );
            } else {
              await hydrate!.call(restored, await readWorkspaceArchiveSpool(hostSpool!));
            }
          } else if (!createdFromFilesystemSnapshot) {
            await hydrate!.call(restored, workspaceArchive.bytes);
          }
        } catch (error) {
          await terminateCreatedSandbox(
            createdClient,
            restored,
            (restored as { state?: unknown }).state,
          );
          if (error instanceof WorkspaceArchiveIntegrityError) throw error;
          // The caller only sees the wrapped code; say here why it failed.
          console.warn(
            `[sandbox] cold-restore hydration failed for revision ${workspaceArchive.descriptor.revision}: ${workspaceArchiveHydrationFailureSummary(error)}`,
          );
          throw new WorkspaceArchiveIntegrityError(
            "archive_hydration_failed",
            `failed to hydrate selected workspace archive revision ${workspaceArchive.descriptor.revision}`,
            { retryable: true, cause: error },
          );
        }
        // Defend against a backend replacing its provider during hydration.
        // Attribute the newly-active identity immediately,
        // before restore-state marking, fingerprint verification, or any caller
        // can publish the box warm. The callback is the durable lease/tagging
        // boundary; if it cannot persist the replacement, the caller fails closed
        // and this exact replacement is terminated below.
        const hydratedState = (restored as { state?: unknown }).state;
        const hydratedInstanceId = readInstanceId(backend, restored);
        if (!hydratedInstanceId) {
          await terminateCreatedSandbox(createdClient, restored, hydratedState);
          throw new SandboxConfigError(
            backend,
            `Sandbox backend "${backend}" hydrated a handle without its declared provider identity`,
          );
        }
        if (hydratedInstanceId !== established.instanceId) {
          established = {
            client: createdClient,
            session: restored,
            sessionState: hydratedState ?? resumeFallbackState,
            instanceId: hydratedInstanceId,
            backendId: createdClient.backendId,
          };
          if (opts.onSandboxCreated) {
            try {
              await opts.onSandboxCreated(established);
            } catch (createCallbackError) {
              await terminateCreatedSandbox(createdClient, restored, hydratedState);
              throw createCallbackError;
            }
          }
        }
        if (opts.onWorkspaceRestoreVerifying) {
          try {
            await opts.onWorkspaceRestoreVerifying(workspaceArchive.descriptor);
          } catch (error) {
            await terminateCreatedSandbox(
              createdClient,
              restored,
              (restored as { state?: unknown }).state,
            );
            throw error;
          }
        }
        // Native provider snapshots are restored by their exact opaque receipt.
        // Opengeni verifies receipt identity/hash before hydration, but it must not
        // impose a tar/inode equivalence contract on the provider's filesystem
        // image. Tar archives remain content-verified after hydration.
        if (workspaceArchive.kind === "tar" || workspaceArchive.kind === "host_spool") {
          try {
            if (portableContents) {
              await verifyRestoredWorkspaceContents(
                restored,
                portableContents,
                workspaceArchive.descriptor.revision,
              );
            } else {
              await verifyRestoredWorkspace(restored, workspaceArchive.descriptor);
            }
          } catch (error) {
            await terminateCreatedSandbox(
              createdClient,
              restored,
              (restored as { state?: unknown }).state,
            );
            if (error instanceof WorkspaceArchiveIntegrityError) throw error;
            throw new WorkspaceArchiveIntegrityError(
              "workspace_fingerprint_unavailable",
              `failed to verify selected workspace archive revision ${workspaceArchive.descriptor.revision}`,
              { retryable: true },
            );
          }
        }
        hydrationApplied = true;
        console.info(
          `[sandbox] cold-restore applied ${workspaceArchive.kind === "provider_snapshot" ? "native snapshot receipt" : "verified tar archive"} revision ${workspaceArchive.descriptor.revision}`,
        );
      }
      restoredState = (restored as { state?: unknown }).state;
      const finalInstanceId = readInstanceId(backend, restored);
      if (!finalInstanceId) {
        await terminateCreatedSandbox(createdClient, restored, restoredState);
        throw new SandboxConfigError(
          backend,
          `Sandbox backend "${backend}" returned a handle without its declared provider identity`,
        );
      }
      return {
        client: createdClient,
        session: restored,
        sessionState: restoredState ?? resumeFallbackState,
        instanceId: finalInstanceId,
        backendId: createdClient.backendId,
        origin: hydrationApplied ? ("restored" as const) : ("created" as const),
        ...(workspaceArchive ? { restoredArchive: workspaceArchive.descriptor } : {}),
      };
    } finally {
      await hostSpool?.dispose().catch(() => {
        // Cleanup must not discard a successfully established provider handle
        // or replace the authoritative restore failure with a filesystem error.
        console.warn("workspace archive download spool cleanup failed");
      });
    }
  };

  // Does the envelope carry a RESUMABLE box id (warm reattach), or only a
  // restorable archive (cold lease)? Archive-only state is not resumable: the
  // provider's deserialize/resume path would reject it before Opengeni could
  // cold-restore. New envelopes use the stable Opengeni identity; legacy SDK
  // provider keys remain readable during rollout.
  const persistedInstanceId = assertConsistentSandboxProviderIdentity(backend, envelope);
  const hasResumableInstance = persistedInstanceId !== null;

  // (a) WARM REATTACH BY ID — only when the envelope carries a resumable box id.
  if (
    hasResumableInstance &&
    envelopeSessionState &&
    client.resume &&
    client.deserializeSessionState
  ) {
    let resumedState: unknown;
    try {
      resumedState = await deserializeSandboxSessionStateEnvelope(
        client as unknown as SandboxClient,
        envelopeSessionState,
        persistedInstanceId,
      );
    } catch (error) {
      throw new SandboxConfigError(
        backend,
        `Failed to deserialize sandbox resume envelope for backend "${backend}": ${errorMessage(error)}`,
      );
    }
    if (resumedState !== undefined) {
      const providerContinuity =
        opts.recovery === "create-or-restore"
          ? parsedEnvelopeContinuity(backend, envelope, resumedState, persistedInstanceId)
          : null;
      try {
        const resumed = await resumeExactSandboxSession(
          client,
          backend,
          resumedState,
          persistedInstanceId,
          providerContinuity ? { continuity: providerContinuity } : undefined,
        );
        const established: EstablishedSandboxSession = {
          client,
          session: resumed.session,
          sessionState: resumed.sessionState,
          instanceId: resumed.instanceId,
          backendId: client.backendId,
          origin: "resumed",
          ...(resumed.providerContinuity ? { providerContinuity: resumed.providerContinuity } : {}),
          ...(resumed.instanceId !== persistedInstanceId
            ? { lostInstanceId: persistedInstanceId }
            : {}),
        };
        // A continuity resume occurs only on a lease's unique warming owner.
        // Attribute the restarted/adopted wrapper before returning exactly as
        // for a fresh create; failure discards the wrapper but preserves the
        // durable workspace for the next owner.
        if (resumed.providerContinuity && opts.onSandboxCreated) {
          try {
            await opts.onSandboxCreated(established);
          } catch (error) {
            await terminateUnpublishedSandboxSession(established).catch(() => undefined);
            throw error;
          }
        }
        return established;
      } catch (error) {
        // Attached callers never own replacement. Propagate the provider
        // NotFound so their lease-aware caller can atomically mark this exact
        // warm epoch/instance cold and re-enter normal admission. Only the
        // cold->warming winner may replace the missing box.
        if (
          !isProviderSandboxNotFoundError(client.backendId, error) ||
          opts.recovery === "resume-only"
        ) {
          throw error;
        }
        // COLD-RESTORE: the box is genuinely gone. Modal does NOT restore via
        // create({ snapshot }) — passing `snapshot` to ModalSandboxClient.create()
        // THROWS (assertCoreSnapshotUnsupported). Modal's real persistence is an
        // OPAQUE ARCHIVE captured by session.persistWorkspace() at drain/turn-
        // snapshot time and folded onto the lease envelope
        // (sandbox-file-persistence). The shared coldRestore() seam creates a
        // fresh box and replays that archive. `lostInstanceId` carries the gone
        // box's id so the caller can emit the durable sandbox.box.lost event.
        if (
          providerContinuity &&
          (typeof workspaceArchiveBase64 !== "string" || workspaceArchiveBase64.length === 0)
        ) {
          throw new SandboxProviderContinuityUnavailableError(backend, persistedInstanceId, false, {
            cause: error,
          });
        }
        let restoredSession: EstablishedSandboxSession;
        try {
          restoredSession = await coldRestore(resumedState);
        } catch (restoreError) {
          if (!providerContinuity) throw restoreError;
          throw new SandboxProviderContinuityUnavailableError(
            backend,
            persistedInstanceId,
            restoreError instanceof WorkspaceArchiveIntegrityError ? restoreError.retryable : true,
            { cause: restoreError },
          );
        }
        return persistedInstanceId
          ? { ...restoredSession, lostInstanceId: persistedInstanceId }
          : restoredSession;
      }
    }
  }

  // (b) COLD SESSION / COLD LEASE — no resumable box id. create() a fresh box, and
  // if the envelope carries a persisted /workspace snapshot (the archive-only
  // envelope confirmDrainCold preserves across draining->cold), replay it so
  // /workspace survives the box churn (sandbox-file-persistence). No archive -> a
  // clean empty box (a never-warmed session).
  if (opts.recovery === "resume-only") {
    throw new SandboxResumeStateUnavailableError(backend);
  }
  return await coldRestore();
}

function recordSandboxCreateMetric(
  metrics: RuntimeMetricsHooks | undefined,
  backend: string,
  imageSource: "logical" | "provider_immutable",
  outcome: "completed" | "failed",
  startedMs: number,
): void {
  try {
    metrics?.onSandboxCreate?.({
      backend,
      imageSource,
      outcome,
      durationSeconds: Math.max(0, (Date.now() - startedMs) / 1000),
    });
  } catch {
    // Metrics emission must not affect sandbox lifecycle.
  }
}

function recordSandboxProviderApiThrottleMetric(
  metrics: RuntimeMetricsHooks | undefined,
  backend: string,
  operation: "create" | "renew",
  error: unknown,
): void {
  if (!isProviderApiThrottleError(error)) return;
  try {
    metrics?.onSandboxProviderApiThrottle?.({ backend, operation });
  } catch {
    // Metrics emission must not affect sandbox lifecycle.
  }
}
