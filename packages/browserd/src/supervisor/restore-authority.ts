import {
  BROWSER_PROFILE_ARTIFACT_FORMAT,
  BrowserRevisionMaterialization as BrowserRevisionMaterializationSchema,
} from "@opengeni/contracts";
import { InteractionControllerError } from "@opengeni/interaction";
import { createHash } from "node:crypto";
import { lstat } from "node:fs/promises";
import type { BrowserRuntimeSnapshot } from "../cdp-driver/types";
import { browserProfileCryptoPolicy } from "../runner/types";
import type { BrowserProfileManifest } from "../state-artifact";
import { validateDownloadAuthority } from "../state-download";
import {
  assertDirectory,
  unavailable as workingRuntimeUnavailable,
} from "../working-runtime-journal";
import {
  BROWSER_DRIVER_ID,
  BROWSER_DRIVER_SCHEMA_VERSION,
  MAX_STATE_AAD_BYTES,
  SHA256_PATTERN,
} from "./limits";
import type {
  BrowserStateRestoreInput,
  BrowserSupervisorNetworkRoute,
  BrowserSupervisorTransport,
  ValidatedBrowserStateRestoreInput,
  ValidatedBrowserSupervisorSessionOptions,
} from "./types";
import {
  browserManifestDigest,
  browserRuntimeArchitecture,
  browserRuntimePlatform,
} from "./values";
import { canonicalJson } from "@opengeni/interaction/browser-state-authority";

export function validateRestoreInput(
  input: BrowserStateRestoreInput,
): ValidatedBrowserStateRestoreInput {
  if (
    typeof input.objectKey !== "string" ||
    Buffer.byteLength(input.objectKey) > 2_048 ||
    !/^workspaces\/[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\/browser-state\/[A-Za-z0-9._=-]+(?:\/[A-Za-z0-9._=-]+)*$/iu.test(
      input.objectKey,
    )
  ) {
    throw new Error("browser state restore object key is invalid");
  }
  if (input.format !== BROWSER_PROFILE_ARTIFACT_FORMAT) {
    throw new Error("browser state restore format is unsupported");
  }
  for (const [value, label] of [
    [input.artifactDigest, "artifact digest"],
    [input.contentDigest, "content digest"],
    [input.manifestDigest, "manifest digest"],
  ] as const) {
    if (typeof value !== "string" || !SHA256_PATTERN.test(value)) {
      throw new Error(`browser state restore ${label} is invalid`);
    }
  }
  if (!Number.isSafeInteger(input.sizeBytes) || input.sizeBytes < 1) {
    throw new Error("browser state restore size is invalid");
  }
  if (!(input.dataKey instanceof Uint8Array) || input.dataKey.byteLength !== 32) {
    throw new Error("browser state restore data key must be exactly 32 bytes");
  }
  if (
    !(input.aad instanceof Uint8Array) ||
    input.aad.byteLength < 1 ||
    input.aad.byteLength > MAX_STATE_AAD_BYTES
  ) {
    throw new Error("browser state restore associated data is invalid");
  }
  const materialization = BrowserRevisionMaterializationSchema.parse(input.materialization);
  if (
    materialization.engine !== "chromium" ||
    materialization.driverId !== BROWSER_DRIVER_ID ||
    materialization.driverSchemaVersion !== BROWSER_DRIVER_SCHEMA_VERSION
  ) {
    throw new InteractionControllerError(
      "unsupported",
      "saved browser state requires another browser driver",
    );
  }
  return {
    objectKey: input.objectKey,
    format: BROWSER_PROFILE_ARTIFACT_FORMAT,
    artifactDigest: input.artifactDigest,
    contentDigest: input.contentDigest,
    manifestDigest: input.manifestDigest,
    sizeBytes: input.sizeBytes,
    dataKey: Buffer.from(input.dataKey),
    aad: Buffer.from(input.aad),
    materialization,
    download: validateDownloadAuthority(input.download),
  };
}

export function eligibleWorkingRuntime(options: { transport: BrowserSupervisorTransport }) {
  return (
    options.transport.kind === "managed" &&
    options.transport.engine !== "lightpanda" &&
    !options.transport.ephemeralPartition
  );
}

export function workingLaunchDigest(options: ValidatedBrowserSupervisorSessionOptions): string {
  return createHash("sha256")
    .update(
      canonicalJson({
        driverId: BROWSER_DRIVER_ID,
        driverSchemaVersion: BROWSER_DRIVER_SCHEMA_VERSION,
        headed: options.headed,
        executable: options.browserExecutablePath ?? null,
        transport: options.transport,
        linkedComputer: options.linkedComputer ?? null,
        networkRoute: options.networkRoute
          ? networkRouteMaterialDigest(options.networkRoute)
          : null,
      }),
    )
    .digest("hex");
}

export async function assertOptionalDirectory(path: string) {
  try {
    await assertDirectory(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

export async function assertOptionalRegularFile(path: string) {
  try {
    const metadata = await lstat(path);
    if (!metadata.isFile() || metadata.isSymbolicLink()) throw workingRuntimeUnavailable();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

export function networkRouteMaterialDigest(route: BrowserSupervisorNetworkRoute): string {
  return createHash("sha256")
    .update(
      canonicalJson({
        routeId: route.routeId,
        routeVersion: route.routeVersion,
        authorityDigest: route.authorityDigest,
        kind: route.kind,
        consistency: route.consistency,
        proxyUrl: route.proxyUrl ?? null,
        providerRoute: route.providerRoute ?? null,
      }),
      "utf8",
    )
    .digest("hex");
}

export function restoreAuthorityDigest(
  restore: ValidatedBrowserStateRestoreInput | undefined,
): string | null {
  if (!restore) return null;
  return createHash("sha256")
    .update(
      canonicalJson({
        version: 1,
        objectKey: restore.objectKey,
        format: restore.format,
        artifactDigest: restore.artifactDigest,
        contentDigest: restore.contentDigest,
        manifestDigest: restore.manifestDigest,
        sizeBytes: restore.sizeBytes,
        dataKeyDigest: createHash("sha256").update(restore.dataKey).digest("hex"),
        associatedDataDigest: createHash("sha256").update(restore.aad).digest("hex"),
        materialization: restore.materialization,
      }),
      "utf8",
    )
    .digest("hex");
}

export function assertRestoredManifestAuthority(
  manifest: BrowserProfileManifest,
  restore: ValidatedBrowserStateRestoreInput,
): void {
  const expected = restore.materialization;
  if (browserManifestDigest(manifest) !== restore.manifestDigest) {
    throw new Error("browser profile manifest digest does not match its revision");
  }
  if (
    manifest.engine !== expected.engine ||
    manifest.engineVersion !== expected.engineVersion ||
    manifest.driverId !== expected.driverId ||
    manifest.driverSchemaVersion !== expected.driverSchemaVersion ||
    manifest.profileCrypto !== expected.profileCrypto ||
    manifest.platform !== expected.platform ||
    manifest.architecture !== expected.architecture
  ) {
    throw new Error("browser profile manifest does not match its materialization");
  }
  const platform = browserRuntimePlatform();
  const architecture = browserRuntimeArchitecture();
  // Its cookies and saved passwords are encrypted for the operating system
  // that saved them, so the profile opens only where the same one runs.
  if (
    !platform ||
    !architecture ||
    manifest.platform !== platform ||
    manifest.architecture !== architecture ||
    manifest.profileCrypto !== browserProfileCryptoPolicy(process.platform)
  ) {
    const saved = `${PLATFORM_NAMES[manifest.platform]} ${manifest.architecture}`;
    const samePlace = manifest.platform === platform && manifest.architecture === architecture;
    throw new InteractionControllerError(
      "unsupported",
      samePlace
        ? "saved browser state is incompatible with this placement: its sign-ins are encrypted in a way this placement's browser cannot read. Open a new browser here and sign in again"
        : `saved browser state is incompatible with this placement: it was saved on ${saved}${
            platform && architecture
              ? `, and this placement is ${PLATFORM_NAMES[platform]} ${architecture}`
              : ""
          }. Open it on a ${saved} placement, or open a new browser here and sign in again`,
    );
  }
}

const PLATFORM_NAMES: Record<BrowserProfileManifest["platform"], string> = {
  linux: "Linux",
  macos: "macOS",
  windows: "Windows",
};

/**
 * A saved profile continues in the build that saved it or a newer one of the
 * same engine: Chromium migrates a profile forward when a newer build opens
 * it (as when the browser updates itself), but an older build cannot read
 * what a newer one wrote. The saved revision itself is never touched: it was
 * materialized into this browser's own directory, and the next save records
 * the build that runs now. A version that does not read as dotted numbers
 * must match exactly.
 */
export function assertRestoredRuntimeCompatible(
  manifest: BrowserProfileManifest,
  snapshot: BrowserRuntimeSnapshot,
): void {
  if (
    snapshot.engine === manifest.engine &&
    engineContinuesProfile(snapshot.engineVersion, manifest.engineVersion)
  )
    return;
  const saved = manifest.engineVersion ? ` ${manifest.engineVersion}` : "";
  const running = snapshot.engineVersion ? ` ${snapshot.engineVersion}` : "";
  throw new InteractionControllerError(
    "unsupported",
    snapshot.engine === manifest.engine
      ? `saved browser state was saved by Chromium${saved} and needs that build or a newer one, but this placement runs Chromium${running}; open it on a placement with a newer Chromium, or update Chromium here`
      : "saved browser state requires another Chromium build",
  );
}

export function engineContinuesProfile(running: string | null, saved: string | null): boolean {
  if (running === saved) return true;
  const parse = (version: string | null) =>
    version !== null && /^\d{1,9}(\.\d{1,9}){0,3}$/.test(version)
      ? version.split(".").map(Number)
      : null;
  const runningParts = parse(running);
  const savedParts = parse(saved);
  if (!runningParts || !savedParts) return false;
  for (let index = 0; index < Math.max(runningParts.length, savedParts.length); index += 1) {
    const difference = (runningParts[index] ?? 0) - (savedParts[index] ?? 0);
    if (difference !== 0) return difference > 0;
  }
  return true;
}
