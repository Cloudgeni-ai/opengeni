import { SandboxBackend } from "@opengeni/contracts";
import { z } from "zod";
import { EnvBoolean, EnvModalRegions } from "./env-values";

export const sandboxProviderFields = {
  sandboxBackend: SandboxBackend.default("docker"),
  /**
   * The deployment's configured default backend (`OPENGENI_SANDBOX_BACKEND`),
   * fixed once by getSettings. Per-session code rebinds `sandboxBackend` to a
   * session's stored backend (`{...settings, sandboxBackend}`); this field
   * survives that spread, so the host-backend rule can still tell what the
   * deployment chose. Read it through `deploymentSandboxBackend(settings)`;
   * hand-built settings without it fall back to `sandboxBackend`.
   */
  deploymentSandboxBackend: SandboxBackend.optional(),
  dockerImage: z.string().default("opengeni-sandbox:local"),
  // Explicit deployment contract: the configured base sandbox image contains
  // the verified, self-contained native artifact runtime at its fixed image
  // paths. Disabled by default so arbitrary/custom provider images never make
  // document/spreadsheet/presentation skills appear when their runtime is

  // when this base-image contract is enabled.
  sandboxArtifactRuntimeEnabled: EnvBoolean.default(false),
  dockerExposedPorts: z.string().default(""),
  dockerNetwork: z.string().optional(),
  // When the worker itself runs in a container and talks to a host Docker daemon,
  // this directory must be bind-mounted at the exact same absolute path on both
  // sides. The Agents SDK materializes the workspace here before bind-mounting it
  // into the sandbox container.
  dockerWorkspaceBaseDir: z.string().min(1).optional(),
  modalAppName: z.string().default("opengeni-sandbox"),
  modalImageRef: z.string().optional(),
  // Activate only after descriptor-aware readers, DB fences and the exact
  // native image have passed the supervised-command rollout canary.
  modalCommandSupervisionEnabled: EnvBoolean.default(false),
  // Provider-native immutable Modal image ID for the exact logical
  // `modalImageRef`. When set, the runtime uses ModalImageSelector.fromId and
  // never asks Modal to parse or import the registry ref. The logical ref is
  // still persisted on the sandbox lease for provenance and conflict fencing;
  // the Modal session envelope persists the actual image ID.
  modalImageId: z
    .string()
    // Modal image IDs are provider-opaque. Older builds use a 22-character
    // random suffix while current filesystem snapshots use a 26-character
    // ULID suffix. Validate the stable namespace/safe alphabet and let Modal
    // remain authoritative over current/future suffix lengths.
    .min(4)
    .max(128)
    .regex(/^im-[A-Za-z0-9]+$/)
    .optional(),
  // Name of a Modal Secret (containing REGISTRY_USERNAME + REGISTRY_PASSWORD) used
  // to authenticate the pull of `modalImageRef` from a PRIVATE registry. When UNSET
  // (the default), the sandbox image is pulled UNAUTHENTICATED — i.e. it must be a
  // PUBLIC registry tag, which is the only shape the Agents-extension Modal backend
  // supports out of the box (`Image.fromRegistry(tag)` with no secret). Set this to
  // run a private image (e.g. a cloud-hosted ACR/ECR/GCR digest): the runtime resolves
  // the named Secret and builds the image via `fromRegistry(tag, secret)` before the
  // first sandbox is created. Knob: OPENGENI_MODAL_IMAGE_REGISTRY_SECRET.
  modalImageRegistrySecret: z.string().optional(),
  // Modal's hard sandbox lifetime (timeoutMs = this * 1000), counted from box
  // creation. A resume-by-id does NOT reset that provider clock. It is the
  // BACKSTOP that reclaims a box if the reaper/worker is down, NOT the warm-window
  // controller (that's sandboxIdleGraceMs). It must comfortably exceed
  // reaperPeriod + idleGrace so the reaper terminates a genuinely-idle box FIRST;
  // the boot invariant below enforces that. Default 24h, Modal's documented
  // maximum, to reduce premature active-box loss and leave headroom for the
  // deadline-aware snapshot/rematerialization transition. The transition—not a
  // larger timeout—is what lets a session outlive one finite provider box.
  // Knob: OPENGENI_MODAL_TIMEOUT_SECONDS.
  modalTimeoutSeconds: z.coerce.number().int().positive().max(86_400).default(86_400),
  // Optional provider reservations for every new Modal sandbox. CPU is measured
  // in physical cores and may be fractional; memory is measured in MiB. Leave
  // both unset to preserve Modal's provider defaults. The Agents adapter stores
  // the resolved values in its session state so snapshot replacement and exact
  // resume cannot silently change the reservation.
  modalSandboxCpu: z.coerce.number().positive().optional(),
  modalSandboxMemoryMiB: z.coerce.number().int().positive().optional(),
  // Hard CPU (physical cores, may be fractional) and memory (MiB) ceilings
  // sent on every new Modal sandbox. Modal applies no ceiling when a create
  // omits them, so one box could use a whole host. Required and positive:
  // the Modal provider refuses to create a box without both. Paid,
  // Enterprise and host-provisioned organizations get these; a Free or
  // unpaid organization's box gets the lower unpaid ceilings below.
  // Knobs: OPENGENI_MODAL_SANDBOX_CPU_LIMIT, OPENGENI_MODAL_SANDBOX_MEMORY_LIMIT_MIB.
  modalSandboxCpuLimit: z.coerce.number().positive().max(128).default(16),
  modalSandboxMemoryLimitMiB: z.coerce.number().int().positive().max(1_048_576).default(32_768),
  // The same ceilings for a box of a Free, new, plan-less or restricted
  // organization (sandboxResourceClass "unpaid"). A reservation above the
  // ceiling is lowered to it. Knobs: OPENGENI_MODAL_UNPAID_SANDBOX_CPU_LIMIT,
  // OPENGENI_MODAL_UNPAID_SANDBOX_MEMORY_LIMIT_MIB.
  modalUnpaidSandboxCpuLimit: z.coerce.number().positive().max(128).default(2),
  modalUnpaidSandboxMemoryLimitMiB: z.coerce.number().int().positive().max(1_048_576).default(4096),
  // Optional outbound allowlists for an unpaid organization's Modal box.
  // Modal can only allow destinations (CIDRs or domains); it has no deny rule
  // and no port rule, so outbound SMTP cannot be blocked by port on Modal.
  // Empty (the default) leaves egress open; setting either list confines an
  // unpaid box to the listed destinations. Comma-separated. Knobs:
  // OPENGENI_MODAL_UNPAID_OUTBOUND_CIDR_ALLOWLIST,
  // OPENGENI_MODAL_UNPAID_OUTBOUND_DOMAIN_ALLOWLIST.
  modalUnpaidOutboundCidrAllowlist: z.string().default(""),
  modalUnpaidOutboundDomainAllowlist: z.string().default(""),
  // Which resource ceilings a box gets. Not an environment setting: the
  // caller that creates a box rebinds it from the organization's plan tier
  // (sandboxResourceClassForPlanTier). "standard" is the paid ceiling.
  sandboxResourceClass: z.enum(["standard", "unpaid"]).default("standard"),
  // The size a box is created at. Not an environment setting: the caller that
  // creates a box rebinds it from the session's request
  // (settingsForSandboxSize). Only compute has a large shape
  // (OPENGENI_COMPUTE_LARGE_*); elsewhere every box is standard.
  sandboxSize: z.enum(["standard", "large"]).default("standard"),
  // Optional Modal placement for every new physical box (fresh create and
  // snapshot restore alike). Every setup step and tool call is a round trip from
  // the worker to the box, so placing boxes near the workers cuts per-command
  // latency; Modal bills region selection as a compute multiplier. Existing
  // boxes keep their placement on resume. Knob: OPENGENI_MODAL_REGIONS.
  modalRegions: EnvModalRegions,
  modalTokenId: z.string().optional(),
  modalTokenSecret: z.string().optional(),
  modalEnvironment: z.string().optional(),
  // modal gap-fill: idleTimeoutMs + workspacePersistence were unmapped (module 03 §4.1).
  //
  // CRITICAL (sandbox-file-persistence): when this is UNSET the Modal SDK sends
  // idleTimeoutSecs=undefined, so Modal applies its OWN short server-default idle
  // timeout (~minutes) — and a box between turns sits with NO active connection,
  // so that idle clock runs and Modal idle-reaps the box LONG before Opengeni's
  // own reaper waits out sandboxIdleGraceMs to resume+persist+terminate
  // it. The observed failure: every drain logs "drainable box already gone
  // (NotFound on resume)", persistWorkspace() never fires, /workspace is lost.
  // Modal's idle-reap is a SECOND reaper racing Opengeni's — and it wins. The fix:
  // Opengeni OWNS box lifecycle via its reaper + the hard modalTimeoutSeconds
  // backstop, so the Modal idle-reap must NOT fire first. We default the effective
  // idle timeout to the hard lifetime (effectiveModalIdleTimeoutSeconds), making
  // the box survive its full warm window so the reaper can snapshot it. Set this
  // explicitly (OPENGENI_MODAL_IDLE_TIMEOUT_SECONDS) only to deliberately idle-reap
  // SOONER than the hard lifetime; the boot invariant forbids a value that would
  // reap before reaperPeriod + idleGrace elapses.
  modalIdleTimeoutSeconds: z.coerce.number().int().positive().optional(),
  // /workspace FILE PERSISTENCE across warm/cold cycles. Directory snapshots
  // preserve only the durable user workspace, so provider recovery does not
  // restore an entire machine image or replace the selected rig/base image.
  // Cold restore derives the mode from its verified native artifact, so existing
  // serialized sessions remain recoverable; this default governs archive-free
  // Modal creations only.
  // `snapshot_filesystem` remains available for explicit compatibility and
  // immutable rig-image materialization. `tar` is the portable fallback.
  modalWorkspacePersistence: z
    .enum(["tar", "snapshot_filesystem", "snapshot_directory"])
    .default("snapshot_directory"),
  // Shared desktop toggle: this module reads it for the 6080 port-merge; the
  // owner module (P4.x) acts on it to launch the display stack.
  sandboxDesktopEnabled: EnvBoolean.default(false),
  // Human sandbox input policy. Canonical ComputerSession attachments reflect
  // it and /actions enforces it independently of the client. The legacy
  // DesktopStream adapter also reports read-only when disabled. Agent tools
  // retain their separate session-control authority.
  sandboxDesktopInteractive: EnvBoolean.default(true),
  // REAL PTY terminal toggle (P5.t): gates the ttyd pty-ws plane (7681) the API
  // mints over the SAME tunnel as the desktop. Defaults ON — the interactive
  // terminal is a baseline structured-service surface (unlike the heavier desktop
  // pixel plane); a deployment can turn it off to fall back to the read-only
  // sse-events command firehose. The 7681 port-merge tracks sandboxDesktopEnabled
  // (a desktop-capable image is the one that bakes ttyd).
  sandboxTerminalEnabled: EnvBoolean.default(true),
  // The desktop framebuffer geometry the pixel plane advertises + launches the
  // display stack with (P4.2). v1 has no live RANDR resize; a change is a full
  // down→up restart. Defaults match the proven spike geometry (1280x800).
  streamResolutionWidth: z.coerce.number().int().positive().default(1280),
  streamResolutionHeight: z.coerce.number().int().positive().default(800),
  // Recording loop: ffmpeg x11grab of :0 → mp4/webm → @opengeni/storage.
  // recordingMaxBytes caps the in-memory finalize buffer (≤ storage single-PUT);
  // recordingMaxSeconds is the ffmpeg -t hard ceiling (bounds a multi-day turn).
  recordingEnabled: EnvBoolean.default(true),
  recordingDefaultCodec: z.enum(["h264-mp4", "vp9-webm"]).default("h264-mp4"),
  // Workbench v2 turn-end workspace capture. When on, the turn
  // activity probes the box's changed files off the live box at turn end and
  // persists a capture revision (blobs in @opengeni/storage) so the workbench
  // paints cold/offline sessions with zero machine round-trips. Best-effort and
  // fully behind this flag: off ⇒ capture is skipped and reads fall back to the
  // live/wake path (status-quo behavior). Default on; explicit per environment.
  workspaceCaptureEnabled: EnvBoolean.default(true),
  recordingFramerate: z.coerce.number().int().positive().default(15),
  recordingMaxSeconds: z.coerce.number().int().positive().default(600),
  recordingMaxBytes: z.coerce.number().int().positive().default(268_435_456), // 256 MB
  // --- daytona ---
  daytonaApiKey: z.string().optional(),
  daytonaApiUrl: z.string().url().optional(),
  daytonaTarget: z.string().optional(),
  daytonaImage: z.string().optional(),
  daytonaSnapshotName: z.string().optional(),
  daytonaAutoStopInterval: z.coerce.number().int().nonnegative().optional(), // 0 disables idle-kill
  daytonaTimeoutSeconds: z.coerce.number().int().positive().optional(),
  daytonaExposedPortUrlTtlSeconds: z.coerce.number().int().positive().optional(),
  // --- runloop ---
  runloopApiKey: z.string().optional(),
  runloopBaseUrl: z.string().url().optional(),
  runloopBlueprintName: z.string().optional(),
  runloopBlueprintId: z.string().optional(),
  runloopTunnel: EnvBoolean.default(true),
  runloopKeepAliveSeconds: z.coerce.number().int().positive().optional(),
  // --- e2b: E2B's cloud or any E2B-compatible API ---
  // The key, domain and addresses are handed to the SDK explicitly on every
  // create and resume; unset ones keep the SDK's defaults (E2B's cloud).
  e2bApiKey: z.string().optional(),
  // Sandboxes are reached as `<port>-<sandbox id>.<domain>`; the API is
  // `https://api.<domain>` unless e2bApiUrl is set.
  e2bDomain: z
    .string()
    .regex(/^[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?(?::\d{1,5})?$/, {
      message: "must be a host name such as sandboxes.example.com, without a scheme or path",
    })
    .optional(),
  e2bApiUrl: z.string().url().optional(),
  // One address for all envd traffic, routed by the E2b-Sandbox-Id and
  // E2b-Sandbox-Port headers, instead of a name per sandbox.
  e2bSandboxUrl: z.string().url().optional(),
  e2bTemplate: z.string().optional(),
  e2bTimeoutSeconds: z.coerce.number().int().positive().optional(),
  e2bTimeoutAction: z.enum(["pause", "kill"]).optional(),
  e2bAllowInternetAccess: EnvBoolean.optional(),
  e2bAutoResume: EnvBoolean.optional(),
  e2bWorkspacePersistence: z.enum(["tar", "snapshot"]).optional(),
  // --- blaxel ---
  blaxelApiKey: z.string().optional(),
  blaxelImage: z.string().optional(),
  blaxelRegion: z.string().optional(),
  blaxelExposedPortPublic: EnvBoolean.optional(), // public vs bl_preview_token
  blaxelExposedPortUrlTtlSeconds: z.coerce.number().int().positive().optional(),
  blaxelMemoryMb: z.coerce.number().int().positive().optional(),
  blaxelTtl: z.string().optional(),
  // --- cloudflare (headless) ---
  cloudflareWorkerUrl: z.string().url().optional(),
  cloudflareApiKey: z.string().optional(),
  experimentalBrowserContextPoolEnabled: EnvBoolean.default(false),
  // --- remote browser placements ---
  // Provider credentials are injected only into the placement-resident
  // browserd launch. They never enter session contracts, journals, or sandboxes.
  browserbaseApiKey: z.string().min(1).max(8192).optional(),
  kernelApiKey: z.string().min(1).max(8192).optional(),
  kernelEndpoint: z.string().url().optional(),
  kernelBrowserTimeoutSeconds: z.coerce.number().int().positive().max(86_400).default(3_600),
  kernelBrowserStealth: EnvBoolean.default(false),
  // --- vercel (headless) ---
  vercelToken: z.string().optional(),
  vercelProjectId: z.string().optional(),
  vercelTeamId: z.string().optional(),
  vercelRuntime: z.string().optional(),
  // --- Opengeni compute (optional; Opengeni's own microVM sandboxes) ---
  // Every compute sandbox runs the Connected Machine agent, reached through
  // its host's link to this API's agent gateway, so this backend also needs
  // the relay and the agent op-stream. Nothing here is read unless a session
  // or the deployment selects `compute`, or the gateway URL is set.
  computeApiUrl: z.string().url().optional(),
  computeApiKey: z.string().min(1).max(8192).optional(),
  // Compute image refs. Omitted, the control service's default image. The desktop image is
  // used when OPENGENI_SANDBOX_DESKTOP_ENABLED=true and carries the display stack.
  computeImage: z.string().min(1).max(2048).optional(),
  computeDesktopImage: z.string().min(1).max(2048).optional(),
  // A team template (id) new compute sandboxes boot from instead of the
  // image: a verified Sandbox Environment's prebuilt disk. Never configured
  // from the environment; a turn sets it only for fresh creates once that
  // exact environment content was captured and cold-boot validated.
  computeTemplate: z.string().min(1).max(128).optional(),
  computeVcpus: z.coerce.number().int().min(1).max(64).default(2),
  computeMemoryMib: z.coerce.number().int().min(512).max(262_144).default(4096),
  // Guaranteed shares below the ceilings above; omitted, the whole ceiling.
  computeMemoryRequestMib: z.coerce.number().int().min(128).max(262_144).optional(),
  computeCpuRequestMillis: z.coerce.number().int().min(10).max(64_000).optional(),
  // How long each new sandbox's disk is, in MiB; omitted, its image's own
  // length. Its host books the whole length while it runs, and a disk at rest
  // holds only what its files use. The control service accepts up to 1 TiB.
  computeDiskMib: z.coerce.number().int().min(1).max(1_048_576).optional(),
  // The large size a session may ask for (`sandboxSize: "large"`), for heavy
  // work such as a full typecheck or database test suites. Offered only when
  // OPENGENI_COMPUTE_LARGE_MEMORY_MIB is set; an unset vCPU count or disk
  // keeps its standard value, and an unset request scales the standard one by
  // how much larger the box is (computeSandboxShape). Only sessions that ask
  // get it, and their warm time counts as that many standard boxes
  // (sandboxShapeWarmRateFactor).
  computeLargeVcpus: z.coerce.number().int().min(1).max(64).optional(),
  computeLargeMemoryMib: z.coerce.number().int().min(512).max(262_144).optional(),
  computeLargeMemoryRequestMib: z.coerce.number().int().min(128).max(262_144).optional(),
  computeLargeCpuRequestMillis: z.coerce.number().int().min(10).max(64_000).optional(),
  computeLargeDiskMib: z.coerce.number().int().min(1).max(1_048_576).optional(),
  // How many large boxes one organization may run at once; a large request
  // past it gets the standard size. 0 gives no organization a large box.
  computeLargeMaxPerOrganization: z.coerce.number().int().min(0).max(1_000).default(3),
  // The longest a compute sandbox's disk grows to on demand, in MiB. A
  // running sandbox whose agent reports less than 2 GiB free has its disk made
  // 8 GiB longer where it runs, up to this. 0 turns growth off. New sandboxes
  // still start with the disk above.
  computeDiskGrowthMaxMib: z.coerce.number().int().min(0).max(1_048_576).default(32_768),
  // The agent gateway's public WebSocket URL (wss://). Compute hosts dial it,
  // and it is the exact audience of their host tokens and sandbox tickets, so
  // it must equal the URL the control service is configured with for Opengeni's team.
  // This API serves the gateway at its path.
  computeLinkUrl: z.string().url().optional(),
  // How long a create waits for the sandbox's agent to connect, and how long
  // a request to an unreachable sandbox keeps waking and retrying it.
  computeAgentReadyTimeoutMs: z.coerce.number().int().min(1_000).max(900_000).default(120_000),
};
