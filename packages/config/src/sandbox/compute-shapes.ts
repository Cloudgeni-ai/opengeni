import type { Settings } from "../settings/schema";
import { parseSandboxWarmRateJson } from "./warm-rates";

/** Modal's documented default reservation for a container that sets none. */
const MODAL_DEFAULT_CPU_RESERVATION = 0.125;

const MODAL_DEFAULT_MEMORY_RESERVATION_MIB = 128;

/** Hard ceilings and egress allowlists for one new Modal box. Throws when a
 * ceiling is missing or not positive, so no box is created without one. */
export function modalSandboxResourceBounds(
  settings: Pick<
    Settings,
    | "sandboxResourceClass"
    | "modalSandboxCpu"
    | "modalSandboxMemoryMiB"
    | "modalSandboxCpuLimit"
    | "modalSandboxMemoryLimitMiB"
    | "modalUnpaidSandboxCpuLimit"
    | "modalUnpaidSandboxMemoryLimitMiB"
    | "modalUnpaidOutboundCidrAllowlist"
    | "modalUnpaidOutboundDomainAllowlist"
  >,
): {
  cpu: number;
  cpuLimit: number;
  memoryMiB: number;
  memoryLimitMiB: number;
  outboundCidrAllowlist?: string[];
  outboundDomainAllowlist?: string[];
} {
  const unpaid = settings.sandboxResourceClass === "unpaid";
  const cpuLimit = unpaid ? settings.modalUnpaidSandboxCpuLimit : settings.modalSandboxCpuLimit;
  const memoryLimitMiB = unpaid
    ? settings.modalUnpaidSandboxMemoryLimitMiB
    : settings.modalSandboxMemoryLimitMiB;
  if (
    typeof cpuLimit !== "number" ||
    !Number.isFinite(cpuLimit) ||
    Math.trunc(cpuLimit * 1000) < 1 ||
    typeof memoryLimitMiB !== "number" ||
    !Number.isSafeInteger(memoryLimitMiB) ||
    memoryLimitMiB < 1
  ) {
    throw new Error("Modal sandbox CPU and memory ceilings must be set and positive");
  }
  // A reservation never exceeds its ceiling. Without a configured
  // reservation, Modal's own default reservation (0.125 cores, 128 MiB) is
  // sent explicitly: Modal needs a reservation with a ceiling, and a larger
  // one would raise what every idle box is billed.
  const cpu = Math.min(settings.modalSandboxCpu ?? MODAL_DEFAULT_CPU_RESERVATION, cpuLimit);
  const memoryMiB = Math.min(
    settings.modalSandboxMemoryMiB ?? MODAL_DEFAULT_MEMORY_RESERVATION_MIB,
    memoryLimitMiB,
  );
  const list = (raw: string) =>
    raw
      .split(",")
      .map((value) => value.trim())
      .filter(Boolean);
  const cidrs = unpaid ? list(settings.modalUnpaidOutboundCidrAllowlist) : [];
  const domains = unpaid ? list(settings.modalUnpaidOutboundDomainAllowlist) : [];
  return {
    cpu,
    cpuLimit,
    memoryMiB,
    memoryLimitMiB,
    ...(cidrs.length > 0 || domains.length > 0
      ? { outboundCidrAllowlist: cidrs, outboundDomainAllowlist: domains }
      : {}),
  };
}

// Resolve the warm rate (usd_micros/sec) for a backend; 0 when the backend has no
// configured rate (the box is metered in seconds but not cost-debited).
export function sandboxWarmRateMicrosPerSecond(settings: Settings, backend: string): number {
  const table = parseSandboxWarmRateJson(settings.sandboxWarmRateMicrosPerSecondJson);
  return table[backend] ?? 0;
}

export type ComputeShapeSettings = Pick<
  Settings,
  | "sandboxSize"
  | "sandboxResourceClass"
  | "computeVcpus"
  | "computeMemoryMib"
  | "computeMemoryRequestMib"
  | "computeCpuRequestMillis"
  | "computeDiskMib"
  | "computeLargeVcpus"
  | "computeLargeMemoryMib"
  | "computeLargeMemoryRequestMib"
  | "computeLargeCpuRequestMillis"
  | "computeLargeDiskMib"
>;

/** What a compute create asks the control service for. */
export type ComputeSandboxShape = {
  size: Settings["sandboxSize"];
  vcpus: number;
  memoryMib: number;
  memoryRequestMib?: number;
  cpuRequestMillis?: number;
  diskMib?: number;
};

/** Whether a session on `backend` asking for `size` can have it here. Only
 * compute has a large shape, and only once OPENGENI_COMPUTE_LARGE_MEMORY_MIB
 * is set to a valid large size (computeLargeSizeConfigured). */
export function sandboxSizeOffered(
  settings: LargeShapeSettings,
  backend: string,
  size: Settings["sandboxSize"],
): boolean {
  return size === "standard" || (backend === "compute" && computeLargeSizeConfigured(settings));
}

/** The acquireLease request for a session's box: `sandboxSize` is present
 * only when the session asked for the large size and it is offered for its
 * backend. The admission counts the organization's large boxes under its
 * organization lock and admits a new box large only below
 * OPENGENI_COMPUTE_LARGE_MAX_PER_ORGANIZATION. */
export function largeSandboxRequest(
  settings: LargeShapeSettings & Pick<Settings, "computeLargeMaxPerOrganization">,
  session: {
    sandboxBackend: string;
    sandboxSize?: Settings["sandboxSize"] | null | undefined;
  },
): { sandboxSize?: { size: "large"; maxPerOrganization: number } } {
  return session.sandboxSize === "large" &&
    sandboxSizeOffered(settings, session.sandboxBackend, "large")
    ? {
        sandboxSize: {
          size: "large",
          maxPerOrganization: settings.computeLargeMaxPerOrganization,
        },
      }
    : {};
}

type LargeShapeSettings = Pick<
  Settings,
  | "computeVcpus"
  | "computeMemoryMib"
  | "computeLargeVcpus"
  | "computeLargeMemoryMib"
  | "computeLargeMemoryRequestMib"
  | "computeLargeCpuRequestMillis"
>;

/** Problems with the configured large size, as human-readable text; empty
 * when it is valid or not configured. A large size with problems is not
 * offered (computeLargeSizeConfigured): it never stops the deployment. */
export function computeLargeSizeIssues(settings: LargeShapeSettings): string[] {
  const issues: string[] = [];
  if (settings.computeLargeMemoryMib === undefined) return issues;
  const largeVcpus = settings.computeLargeVcpus ?? settings.computeVcpus;
  if (
    settings.computeLargeMemoryRequestMib !== undefined &&
    settings.computeLargeMemoryRequestMib > settings.computeLargeMemoryMib
  ) {
    issues.push(
      "OPENGENI_COMPUTE_LARGE_MEMORY_REQUEST_MIB must not exceed OPENGENI_COMPUTE_LARGE_MEMORY_MIB",
    );
  }
  if (
    settings.computeLargeCpuRequestMillis !== undefined &&
    settings.computeLargeCpuRequestMillis > largeVcpus * 1000
  ) {
    issues.push(
      "OPENGENI_COMPUTE_LARGE_CPU_REQUEST_MILLIS must not exceed OPENGENI_COMPUTE_LARGE_VCPUS * 1000",
    );
  }
  if (
    settings.computeLargeMemoryMib < settings.computeMemoryMib ||
    largeVcpus < settings.computeVcpus ||
    (settings.computeLargeMemoryMib === settings.computeMemoryMib &&
      largeVcpus === settings.computeVcpus)
  ) {
    issues.push(
      "the large size (OPENGENI_COMPUTE_LARGE_MEMORY_MIB, OPENGENI_COMPUTE_LARGE_VCPUS) must be bigger than the standard one",
    );
  }
  return issues;
}

let reportedComputeLargeSizeIssues: string | null = null;

/** Whether the large compute size is configured and valid. An invalid one is
 * not offered, and its problems are logged once per value; the deployment and
 * every standard box are unaffected. */
export function computeLargeSizeConfigured(settings: LargeShapeSettings): boolean {
  if (settings.computeLargeMemoryMib === undefined) return false;
  const issues = computeLargeSizeIssues(settings);
  if (issues.length === 0) return true;
  const key = issues.join("; ");
  if (reportedComputeLargeSizeIssues !== key) {
    reportedComputeLargeSizeIssues = key;
    console.warn("[opengeni] the large compute sandbox size is not offered", {
      issues,
    });
  }
  return false;
}

/** The compute shape for `size` (default: the settings' own). The large shape
 * takes an unset vCPU count or disk from the standard one, and scales an unset
 * request by how much larger it is (memory by the memory ratio, CPU by the
 * vCPU ratio), so a large box books what it uses; never a request above its
 * ceiling. A Free or unpaid organization's box, and any box where the large
 * size is not offered, gets the standard shape. */
export function computeSandboxShape(
  settings: ComputeShapeSettings,
  size: Settings["sandboxSize"] = settings.sandboxSize,
): ComputeSandboxShape {
  const large =
    size === "large" &&
    computeLargeSizeConfigured(settings) &&
    settings.sandboxResourceClass !== "unpaid";
  const vcpus = large
    ? (settings.computeLargeVcpus ?? settings.computeVcpus)
    : settings.computeVcpus;
  const memoryMib = large ? settings.computeLargeMemoryMib! : settings.computeMemoryMib;
  const scaled = (request: number | undefined, ratio: number) =>
    request === undefined ? undefined : Math.round(request * ratio);
  const memoryRequestMib = large
    ? (settings.computeLargeMemoryRequestMib ??
      scaled(settings.computeMemoryRequestMib, memoryMib / settings.computeMemoryMib))
    : settings.computeMemoryRequestMib;
  const cpuRequestMillis = large
    ? (settings.computeLargeCpuRequestMillis ??
      scaled(settings.computeCpuRequestMillis, vcpus / settings.computeVcpus))
    : settings.computeCpuRequestMillis;
  const diskMib = large
    ? (settings.computeLargeDiskMib ?? settings.computeDiskMib)
    : settings.computeDiskMib;
  return {
    size: large ? "large" : "standard",
    vcpus,
    memoryMib,
    ...(memoryRequestMib !== undefined
      ? { memoryRequestMib: Math.min(memoryRequestMib, memoryMib) }
      : {}),
    ...(cpuRequestMillis !== undefined
      ? { cpuRequestMillis: Math.min(cpuRequestMillis, vcpus * 1000) }
      : {}),
    ...(diskMib !== undefined ? { diskMib } : {}),
  };
}

/** `settings` rebound to the size a session asked for (null: standard). */
export function settingsForSandboxSize<T extends Pick<Settings, "sandboxSize">>(
  settings: T,
  size: Settings["sandboxSize"] | null | undefined,
): T {
  const sandboxSize = size === "large" ? "large" : "standard";
  return settings.sandboxSize === sandboxSize ? settings : { ...settings, sandboxSize };
}

/** The standard shape a large create falls back to when the control service
 * refuses or cannot place the large one. It keeps the large disk when that is
 * longer, so a workspace saved from a large box still fits. */
export function computeSandboxFallbackShape(settings: ComputeShapeSettings): ComputeSandboxShape {
  const standard = computeSandboxShape(settings, "standard");
  const large = computeSandboxShape(settings, "large");
  return large.diskMib !== undefined &&
    (standard.diskMib === undefined || large.diskMib > standard.diskMib)
    ? { ...standard, diskMib: large.diskMib }
    : standard;
}

/** How many standard boxes a compute box of `shape` counts as: the larger of
 * its processor and memory ratios to the standard shape, never below 1. A
 * box's warm time is metered and priced as that many standard boxes. */
export function sandboxShapeWarmRateFactor(
  settings: ComputeShapeSettings,
  shape: { vcpus: number; memoryMib: number },
): number {
  const standard = computeSandboxShape(settings, "standard");
  const factor = Math.max(1, shape.vcpus / standard.vcpus, shape.memoryMib / standard.memoryMib);
  return Number.isFinite(factor) ? factor : 1;
}

/** sandboxShapeWarmRateFactor of the configured large shape (1 when the large
 * size is not offered). */
export function sandboxSizeWarmRateFactor(settings: ComputeShapeSettings): number {
  const large = computeSandboxShape({ ...settings, sandboxResourceClass: "standard" }, "large");
  return large.size === "large" ? sandboxShapeWarmRateFactor(settings, large) : 1;
}
