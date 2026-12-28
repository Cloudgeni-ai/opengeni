import { z } from "zod";
import { defineSchema } from "../define-schema";

// 13 backends; 3-way enum parity (contracts / sdk / deployment) is pinned by
// `packages/sdk/test/contract-parity.test.ts`. Every member is ADDITIVE AT THE
// END (the parity test pins positions): the original four, then the six cloud
// backends, then `selfhosted` (bring-your-own-compute — a user's own machine
// enrolled as a first-class sandbox), then `opensandbox` (RETIRED: see
// RETIRED_SANDBOX_BACKENDS), then `compute` (Opengeni's own microVM sandboxes;
// every box runs the Connected Machine agent).
export const SandboxBackend = /* @__PURE__ */ defineSchema(() =>
  z.enum([
    "docker",
    "modal",
    "local",
    "none",
    "daytona",
    "runloop",
    "e2b",
    "blaxel",
    "cloudflare",
    "vercel",
    "selfhosted",
    "opensandbox",
    "compute",
  ]),
);

export type SandboxBackend = z.infer<typeof SandboxBackend>;

/**
 * Backends Opengeni no longer runs. The value stays in `SandboxBackend` only so
 * stored sessions, turns, schedules and sandbox leases that name it still
 * parse and list. Nothing creates a box on a retired backend: a deployment may
 * not select one, a create request may not choose one, and every stored route
 * that names one continues on the deployment's current backend. A box such a
 * route left behind is unreachable, so it is treated as lost and the chat's
 * saved /workspace is restored through the ordinary sandbox recovery path.
 */
export const RETIRED_SANDBOX_BACKENDS = ["opensandbox"] as const;

export type RetiredSandboxBackend = (typeof RETIRED_SANDBOX_BACKENDS)[number];

/** A backend a deployment can still run. */
export type ActiveSandboxBackend = Exclude<SandboxBackend, RetiredSandboxBackend>;

export function isRetiredSandboxBackend(backend: unknown): backend is RetiredSandboxBackend {
  return (RETIRED_SANDBOX_BACKENDS as readonly unknown[]).includes(backend);
}

// Opengeni-owned identity carried beside the provider's opaque SDK envelope.
// Provider serializers intentionally use different keys (`sandboxId`,
// `devboxId`, `sandboxName`, ...); durable lease logic must not need to learn a
// new provider's private state shape. Existing envelopes remain readable via
// the legacy keys below, while every newly-serialized envelope carries this
// stable field.
export const OPENGENI_SANDBOX_PROVIDER_INSTANCE_ID_FIELD = "opengeniProviderInstanceId" as const;

export const SANDBOX_PROVIDER_INSTANCE_ID_FIELDS_BY_BACKEND = {
  docker: ["containerId"],
  modal: ["sandboxId"],
  local: ["workspaceRootPath"],
  none: [],
  daytona: ["sandboxId"],
  runloop: ["devboxId"],
  e2b: ["sandboxId"],
  // A Blaxel name is reusable after deletion. The SDK persists a canonical
  // metadata identity (name + creation timestamp + workspace) specifically to
  // distinguish a later sandbox created under the same name.
  blaxel: ["sandboxIdentity"],
  cloudflare: ["sandboxId"],
  vercel: ["sandboxId"],
  selfhosted: ["agentId"],
  opensandbox: ["sandboxId"],
  compute: ["sandboxId"],
} as const satisfies Record<SandboxBackend, readonly string[]>;

export const LEGACY_SANDBOX_PROVIDER_INSTANCE_ID_FIELDS = [
  "sandboxId",
  "devboxId",
  "sandboxName",
  "sandboxIdentity",
  "containerId",
  "workspaceRootPath",
  "agentId",
] as const;

/**
 * Durable proof that a provider may replace an execution wrapper without
 * replacing the workspace Opengeni owns. This is intentionally narrower than
 * generic provider resume: only a provider adapter that can prove the same
 * continuity key may consume it, and only a cold->warming owner or teardown
 * claimant may authorize that replacement.
 */
export type SandboxProviderContinuityRecovery = {
  version: 1;
  backend: SandboxBackend;
  kind: "docker_workspace";
  sourceInstanceId: string;
  continuityKey: string;
};

// OS axis. Only "linux" is reachable in v1; macos/windows are seam placeholders.
export const SandboxOs = /* @__PURE__ */ defineSchema(() => z.enum(["linux", "macos", "windows"]));

export type SandboxOs = z.infer<typeof SandboxOs>;

// How big a session's managed sandbox is. `standard` is the deployment's
// ordinary shape; `large` is the larger shape a deployment may offer for heavy
// work (Opengeni compute: OPENGENI_COMPUTE_LARGE_*), charged at a rate that
// scales with it. A box keeps the size it was created with.
export const SandboxSize = /* @__PURE__ */ defineSchema(() => z.enum(["standard", "large"]));

export type SandboxSize = z.infer<typeof SandboxSize>;

// The five surfaceable sandbox capabilities (PascalCase, the canonical names).
export const SandboxCapabilityName = /* @__PURE__ */ defineSchema(() =>
  z.enum([
    "FileSystem", // Channel A: list/read/write/search (Pierre tree)
    "Terminal", // Channel A: command-output firehose (+ future pty-ws)
    "Git", // Channel A: status/diff/log/show (Pierre diff)
    "DesktopStream", // Channel B: noVNC pixels over a scoped tunnel URL
    "Recording", // ffmpeg x11grab -> object storage
  ]),
);

export type SandboxCapabilityName = z.infer<typeof SandboxCapabilityName>;

// How a backend exposes a network port to the data plane.
export type PortExposureKind = "provider-tunnel" | "preview-url" | "local-port" | "none";

// Static per-backend metadata — pure data, no runtime state. This table lives
// in CONTRACTS (not runtime) so config can read it without an import cycle
// through runtime (ledger CR8). Everything downstream (config boot-validation,
// OS image selection, capability negotiation, env/mount branch) reads this
// data, never a hard-coded backend name.
export type CapabilityDescriptor = {
  backend: SandboxBackend;
  backendId: string; // asserted === SDK client.backendId at registry build (deferred to P0.3)
  tier: "desktop" | "headless" | "dev" | "none";
  os: { supported: SandboxOs[]; default: SandboxOs };
  capabilities: {
    FileSystem: { available: boolean; readOnly: boolean };
    Terminal: {
      available: boolean;
      transport: "sse-events" | "pty-ws" | "relay-pty" | null;
      pty: boolean;
    };
    Git: { available: boolean };
    DesktopStream: {
      available: boolean;
      transport: "vnc-ws" | "rdp-ws" | "webrtc" | null;
    };
    // Feasibility only (== DesktopStream.available && os==linux); NOT a request.
    Recording: { available: boolean };
  };
  lifetime: {
    hardLifetimeMs?: number; // modal 24h, vercel 5h
    requiresSnapshotRollover: boolean;
    hasIdleKiller: boolean;
    supportsSuspendResume: boolean; // runloop/e2b/vercel/modal true
    resumeIsLockFree: boolean; // modal true (fromId, no lock)
    idleKillDisableHint?: string;
  };
  snapshot: {
    kind: "native-fs" | "native-dir" | "native-snapshot-id" | "tar-only" | "none";
    hasTarFallback: boolean;
  };
  portExposure: { kind: PortExposureKind; supportsOnDemandPorts: boolean }; // runloop=false; blaxel only true
  workspaceRoot: string; // os-overridable; per-backend default (providers owns; os defers)
  /**
   * How file resources in object storage can reach the box: the provider's own
   * bucket mount (modal), an in-box rclone FUSE mount, or not at all. A "none"
   * backend always receives files as pre-signed downloads.
   */
  bucketMount: "native" | "in-container" | "none";
  persistable: boolean;
  supportsRunAs: boolean;
};

// The websockify/noVNC desktop port that is merged into `exposedPorts` for
// every desktop-capable (backend, os). Asserted present by boot-validation.
export const DESKTOP_STREAM_PORT = 6080;

// The ttyd PTY-over-websocket port that is exposed over the SAME Modal raw-TLS
// tunnel as the desktop, for the REAL interactive terminal (Channel-B-symmetric).
// ttyd's default; the box bakes ttyd and launches it on this port. The pty-ws
// Terminal cell's `url` is the tunnel address resolved against this port.
export const TERMINAL_STREAM_PORT = 7681;

export const BROWSER_CONTROL_PORT = 7682;

// The provider capability matrix (sandbox contract PART D + module 03-providers). One row per
// backend (10 rows). v1 reachable cells are all Linux; macos/windows are seam
// placeholders (no enum members shipped). Reading rule: a capability cell is
// `available:false` + a reason in the negotiated doc, never absent.
export const CAPABILITY_DESCRIPTORS: Record<SandboxBackend, CapabilityDescriptor> = {
  modal: {
    backend: "modal",
    backendId: "modal",
    tier: "desktop",
    os: { supported: ["linux"], default: "linux" },
    capabilities: {
      FileSystem: { available: true, readOnly: false },
      Terminal: { available: true, transport: "sse-events", pty: true },
      Git: { available: true },
      DesktopStream: { available: true, transport: "vnc-ws" },
      Recording: { available: true },
    },
    lifetime: {
      hardLifetimeMs: 24 * 60 * 60 * 1000,
      requiresSnapshotRollover: true,
      hasIdleKiller: true,
      supportsSuspendResume: true,
      resumeIsLockFree: true,
    },
    snapshot: { kind: "native-fs", hasTarFallback: true },
    portExposure: { kind: "provider-tunnel", supportsOnDemandPorts: false }, // pre-declare 6080
    workspaceRoot: "/workspace",
    bucketMount: "native",
    persistable: true,
    supportsRunAs: true,
  },
  daytona: {
    backend: "daytona",
    backendId: "daytona",
    tier: "desktop",
    os: { supported: ["linux"], default: "linux" },
    capabilities: {
      FileSystem: { available: true, readOnly: false },
      Terminal: { available: true, transport: "sse-events", pty: true },
      Git: { available: true },
      DesktopStream: { available: true, transport: "vnc-ws" },
      Recording: { available: true },
    },
    lifetime: {
      requiresSnapshotRollover: false,
      hasIdleKiller: true,
      supportsSuspendResume: true,
      resumeIsLockFree: false,
    },
    snapshot: { kind: "native-snapshot-id", hasTarFallback: true },
    portExposure: { kind: "preview-url", supportsOnDemandPorts: false },
    workspaceRoot: "/workspace",
    bucketMount: "in-container",
    persistable: true,
    supportsRunAs: true,
  },
  runloop: {
    backend: "runloop",
    backendId: "runloop",
    tier: "desktop",
    os: { supported: ["linux"], default: "linux" },
    capabilities: {
      FileSystem: { available: true, readOnly: false },
      Terminal: { available: true, transport: "sse-events", pty: false },
      Git: { available: true },
      DesktopStream: { available: true, transport: "vnc-ws" },
      Recording: { available: true },
    },
    lifetime: {
      requiresSnapshotRollover: false,
      hasIdleKiller: true,
      supportsSuspendResume: true,
      resumeIsLockFree: false,
    },
    snapshot: { kind: "native-snapshot-id", hasTarFallback: true },
    portExposure: { kind: "provider-tunnel", supportsOnDemandPorts: false }, // CR9: pre-declare 6080
    workspaceRoot: "/workspace",
    bucketMount: "in-container",
    persistable: true,
    supportsRunAs: false,
  },
  e2b: {
    backend: "e2b",
    backendId: "e2b",
    tier: "desktop",
    os: { supported: ["linux"], default: "linux" },
    capabilities: {
      FileSystem: { available: true, readOnly: false },
      Terminal: { available: true, transport: "sse-events", pty: false }, // pty-until-proven=no
      Git: { available: true },
      DesktopStream: { available: true, transport: "vnc-ws" },
      Recording: { available: true },
    },
    lifetime: {
      requiresSnapshotRollover: false,
      hasIdleKiller: true,
      supportsSuspendResume: true,
      resumeIsLockFree: false,
    },
    snapshot: { kind: "native-snapshot-id", hasTarFallback: true },
    portExposure: { kind: "preview-url", supportsOnDemandPorts: false },
    workspaceRoot: "/home/user",
    bucketMount: "in-container",
    persistable: true,
    supportsRunAs: false,
  },
  blaxel: {
    backend: "blaxel",
    backendId: "blaxel",
    tier: "desktop",
    os: { supported: ["linux"], default: "linux" },
    capabilities: {
      FileSystem: { available: true, readOnly: false },
      Terminal: { available: true, transport: "sse-events", pty: false }, // pty-until-proven=no
      Git: { available: true },
      DesktopStream: { available: true, transport: "vnc-ws" },
      Recording: { available: true },
    },
    lifetime: {
      requiresSnapshotRollover: false,
      hasIdleKiller: true,
      supportsSuspendResume: false,
      resumeIsLockFree: false,
    },
    snapshot: { kind: "tar-only", hasTarFallback: true },
    portExposure: { kind: "provider-tunnel", supportsOnDemandPorts: true }, // only on-demand backend
    workspaceRoot: "/workspace",
    bucketMount: "in-container",
    persistable: true,
    supportsRunAs: false,
  },
  cloudflare: {
    backend: "cloudflare",
    backendId: "cloudflare",
    tier: "headless",
    os: { supported: ["linux"], default: "linux" },
    capabilities: {
      FileSystem: { available: true, readOnly: false },
      Terminal: { available: true, transport: "sse-events", pty: true },
      Git: { available: true },
      DesktopStream: { available: false, transport: null },
      Recording: { available: false },
    },
    lifetime: {
      requiresSnapshotRollover: false,
      hasIdleKiller: true,
      supportsSuspendResume: false,
      resumeIsLockFree: false,
    },
    snapshot: { kind: "tar-only", hasTarFallback: true },
    portExposure: { kind: "provider-tunnel", supportsOnDemandPorts: false },
    workspaceRoot: "/workspace",
    bucketMount: "in-container",
    persistable: true,
    supportsRunAs: true,
  },
  vercel: {
    backend: "vercel",
    backendId: "vercel",
    tier: "headless",
    os: { supported: ["linux"], default: "linux" },
    capabilities: {
      FileSystem: { available: true, readOnly: false },
      Terminal: { available: true, transport: "sse-events", pty: false },
      Git: { available: true },
      DesktopStream: { available: false, transport: null },
      Recording: { available: false },
    },
    lifetime: {
      hardLifetimeMs: 5 * 60 * 60 * 1000,
      requiresSnapshotRollover: true,
      hasIdleKiller: true,
      supportsSuspendResume: true,
      resumeIsLockFree: false,
    },
    snapshot: { kind: "tar-only", hasTarFallback: true },
    portExposure: { kind: "preview-url", supportsOnDemandPorts: false },
    workspaceRoot: "/vercel/sandbox",
    bucketMount: "in-container",
    persistable: true,
    supportsRunAs: false,
  },
  docker: {
    backend: "docker",
    backendId: "docker",
    tier: "dev",
    os: { supported: ["linux"], default: "linux" },
    capabilities: {
      FileSystem: { available: true, readOnly: false },
      Terminal: { available: true, transport: "sse-events", pty: true },
      Git: { available: true },
      DesktopStream: { available: false, transport: null }, // local
      Recording: { available: false },
    },
    lifetime: {
      requiresSnapshotRollover: false,
      hasIdleKiller: false,
      supportsSuspendResume: false,
      resumeIsLockFree: true,
    },
    snapshot: { kind: "native-dir", hasTarFallback: true },
    portExposure: { kind: "local-port", supportsOnDemandPorts: false },
    workspaceRoot: "/workspace",
    bucketMount: "in-container",
    persistable: true,
    supportsRunAs: true,
  },
  local: {
    backend: "local",
    // The SDK's UnixLocalSandboxClient reports backendId "unix_local" — this MUST
    // match it (it is the resume-fence field compared against client.backendId).
    backendId: "unix_local",
    tier: "dev",
    os: { supported: ["linux"], default: "linux" },
    capabilities: {
      FileSystem: { available: true, readOnly: false },
      Terminal: { available: true, transport: "sse-events", pty: true },
      Git: { available: true },
      DesktopStream: { available: false, transport: null },
      Recording: { available: false },
    },
    lifetime: {
      requiresSnapshotRollover: false,
      hasIdleKiller: false,
      supportsSuspendResume: false,
      resumeIsLockFree: true,
    },
    snapshot: { kind: "native-dir", hasTarFallback: true },
    portExposure: { kind: "local-port", supportsOnDemandPorts: false },
    workspaceRoot: "/workspace",
    bucketMount: "in-container",
    persistable: false,
    supportsRunAs: false,
  },
  none: {
    backend: "none",
    backendId: "none",
    tier: "none",
    os: { supported: ["linux"], default: "linux" },
    capabilities: {
      FileSystem: { available: false, readOnly: true },
      Terminal: { available: false, transport: null, pty: false },
      Git: { available: false },
      DesktopStream: { available: false, transport: null },
      Recording: { available: false },
    },
    lifetime: {
      requiresSnapshotRollover: false,
      hasIdleKiller: false,
      supportsSuspendResume: false,
      resumeIsLockFree: true,
    },
    snapshot: { kind: "none", hasTarFallback: false },
    portExposure: { kind: "none", supportsOnDemandPorts: false },
    workspaceRoot: "/workspace",
    bucketMount: "none",
    persistable: false,
    supportsRunAs: false,
  },
  // Bring-your-own-compute: the user's OWN machine, enrolled via a Rust agent,
  // becomes ONE shared whole-machine sandbox (the agent IS the box). It is the
  // first backend to make macOS/Windows reachable (default linux). Desktop is
  // capability-PROCLAIMED ("vnc-ws") — the agent serves a native display stack
  // (Linux X11/Xvfb, macOS CGEvent/ScreenCaptureKit) consent-gated at enroll;
  // the online/offline/consent/display negotiation lives in select.ts (M3), this
  // row is the static feasibility ceiling. Always-on (process-lifetime, never
  // idle-reaped) and NOT persistable — Opengeni cannot snapshot the user's disk,
  // so resume = "is the agent's subject live?", never a cold re-create. Ports
  // surface on-demand through the stateless relay edge, which lands behind the
  // `resolveExposedPort` swap-seam later; until then it reuses the existing
  // `provider-tunnel` exposure kind (the relay IS the provider tunnel for the
  // agent) so no new PortExposureKind literal — and no new switch arms — are
  // introduced. supportsOnDemandPorts:true: the agent opens a stream channel for
  // a port on request rather than pre-declaring 6080/7681 at construction.
  selfhosted: {
    backend: "selfhosted",
    backendId: "selfhosted",
    tier: "desktop",
    os: { supported: ["linux", "macos", "windows"], default: "linux" },
    capabilities: {
      FileSystem: { available: true, readOnly: false },
      Terminal: { available: true, transport: "relay-pty", pty: true }, // real PTY over the relay
      Git: { available: true },
      DesktopStream: { available: true, transport: "vnc-ws" }, // proclaimed; consent-gated at enroll
      Recording: { available: true }, // boot invariant: == DesktopStream.available
    },
    lifetime: {
      // Whole-machine, always-there: online while the agent process runs, offline
      // when it stops. The lease is NEVER idle-killed (it's the user's machine,
      // not a reapable cloud box) and there is nothing to suspend/resume — the
      // machine simply is or isn't reachable.
      requiresSnapshotRollover: false,
      hasIdleKiller: false,
      supportsSuspendResume: false,
      resumeIsLockFree: true, // resume = address the live NATS subject; no provider lock
    },
    // persistable:false forces snapshot.kind:"none" (the descriptor invariant
    // `persistable ⇒ snapshot.kind!=="none"`): Opengeni cannot snapshot the
    // user's disk — the machine itself is the persistence.
    snapshot: { kind: "none", hasTarFallback: false },
    portExposure: { kind: "provider-tunnel", supportsOnDemandPorts: true },
    workspaceRoot: "/", // agent-reported machine root (the whole machine is the sandbox)
    bucketMount: "none",
    persistable: false,
    supportsRunAs: false,
  },
  // RETIRED (see RETIRED_SANDBOX_BACKENDS). Kept only to describe stored rows
  // that still name it: its boxes were desktop-class and persisted /workspace
  // as portable tar archives in object storage, which any current backend
  // restores. No deployment runs it.
  opensandbox: {
    backend: "opensandbox",
    backendId: "opensandbox",
    tier: "desktop",
    os: { supported: ["linux"], default: "linux" },
    capabilities: {
      FileSystem: { available: true, readOnly: false },
      Terminal: { available: true, transport: "sse-events", pty: true },
      Git: { available: true },
      DesktopStream: { available: true, transport: "vnc-ws" },
      Recording: { available: true },
    },
    lifetime: {
      requiresSnapshotRollover: false,
      hasIdleKiller: false,
      supportsSuspendResume: false,
      resumeIsLockFree: true,
    },
    snapshot: { kind: "tar-only", hasTarFallback: true },
    portExposure: { kind: "provider-tunnel", supportsOnDemandPorts: true },
    workspaceRoot: "/workspace",
    bucketMount: "in-container",
    persistable: true,
    supportsRunAs: false,
  },
  // Opengeni compute: a managed microVM sandbox run by Opengeni itself.
  // Every sandbox runs the Connected Machine agent, reached through its host's
  // link to Opengeni's agent gateway, so the transport is the agent's (PTY,
  // desktop frames, browser control and on-demand ports over the relay). The
  // lifetime is a managed sandbox's: compute sleeps an idle sandbox itself
  // and keeps its memory and disk across sleep, moves and host loss, so there
  // is no hard lifetime and no idle killer, and a message to a sleeping
  // sandbox wakes it. A portable tar is only the fallback that moves a
  // workspace to another backend.
  compute: {
    backend: "compute",
    backendId: "compute",
    tier: "desktop",
    os: { supported: ["linux"], default: "linux" },
    capabilities: {
      FileSystem: { available: true, readOnly: false },
      Terminal: { available: true, transport: "relay-pty", pty: true },
      Git: { available: true },
      DesktopStream: { available: true, transport: "vnc-ws" },
      Recording: { available: true },
    },
    lifetime: {
      requiresSnapshotRollover: false,
      hasIdleKiller: false,
      supportsSuspendResume: true,
      resumeIsLockFree: true,
    },
    snapshot: { kind: "tar-only", hasTarFallback: true },
    portExposure: { kind: "provider-tunnel", supportsOnDemandPorts: true },
    workspaceRoot: "/workspace",
    bucketMount: "none",
    persistable: true,
    // The box agent runs as root on Linux; each request still gates on the
    // live agent's Hello `run_as` capability.
    supportsRunAs: true,
  },
};
