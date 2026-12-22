import { InteractionControllerError } from "@opengeni/interaction";
import { chmod, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import type { BrowserRuntimeSnapshot } from "../cdp-driver/types";
import type { HeadlessSessionCookies } from "../headless-session-cookies";
import { browserProfileCryptoPolicy } from "../runner/types";
import { type BrowserProfileManifest, restoreEncryptedBrowserProfile } from "../state-artifact";
import { BrowserStateDownloadError, downloadBrowserStateArtifact } from "../state-download";
import { BROWSER_DRIVER_ID, BROWSER_DRIVER_SCHEMA_VERSION } from "./limits";
import { assertRestoredManifestAuthority } from "./restore-authority";
import type { Runtime, ValidatedBrowserStateRestoreInput } from "./types";

export async function materializeRestoredProfile(input: {
  sessionDirectory: string;
  profileDirectory: string;
  restore: ValidatedBrowserStateRestoreInput;
}): Promise<{ manifest: BrowserProfileManifest; headlessSessionCookies?: HeadlessSessionCookies }> {
  const transferDirectory = join(input.sessionDirectory, "state-restores");
  const artifactPath = join(transferDirectory, `${input.restore.artifactDigest}.ogbs`);
  const stagingDirectory = join(
    input.sessionDirectory,
    `profile.restore.${input.restore.artifactDigest.slice(0, 16)}`,
  );
  await rm(artifactPath, { force: true });
  await rm(stagingDirectory, { recursive: true, force: true });
  let headlessSessionCookies: HeadlessSessionCookies | undefined;
  try {
    await downloadBrowserStateArtifact(
      artifactPath,
      input.restore.download,
      input.restore.sizeBytes,
    );
    const receipt = await restoreEncryptedBrowserProfile({
      artifactPath,
      outputProfileDirectory: stagingDirectory,
      dataKey: input.restore.dataKey,
      aad: input.restore.aad,
      expectedArtifactDigest: input.restore.artifactDigest,
      expectedContentDigest: input.restore.contentDigest,
      expectedSizeBytes: input.restore.sizeBytes,
      acceptHeadlessSessionCookies: (state) => {
        headlessSessionCookies = state;
      },
    });
    assertRestoredManifestAuthority(receipt.manifest, input.restore);
    await rm(input.profileDirectory, { recursive: true, force: true });
    await rename(stagingDirectory, input.profileDirectory);
    await chmod(input.profileDirectory, 0o700);
    return {
      manifest: receipt.manifest,
      ...(headlessSessionCookies ? { headlessSessionCookies } : {}),
    };
  } catch (error) {
    if (error instanceof InteractionControllerError) throw error;
    if (error instanceof BrowserStateDownloadError) {
      throw new InteractionControllerError(
        "resource_unavailable",
        "saved browser state is temporarily unavailable",
        true,
      );
    }
    throw new InteractionControllerError(
      "driver_failed",
      "saved browser state failed authenticated restoration",
    );
  } finally {
    await rm(artifactPath, { force: true }).catch(() => undefined);
    await rm(stagingDirectory, { recursive: true, force: true }).catch(() => undefined);
  }
}

export function profileManifest(
  runtime: Runtime,
  snapshot: BrowserRuntimeSnapshot,
): BrowserProfileManifest {
  if (snapshot.engine === "lightpanda") {
    throw new InteractionControllerError(
      "unsupported",
      "Lightpanda sessions do not support portable browser profile capture",
    );
  }
  const platform =
    process.platform === "darwin"
      ? "macos"
      : process.platform === "win32"
        ? "windows"
        : process.platform === "linux"
          ? "linux"
          : null;
  const architecture = process.arch === "x64" || process.arch === "arm64" ? process.arch : null;
  if (!platform || !architecture) {
    throw new Error("browser profile capture does not support this placement architecture");
  }
  return {
    schemaVersion: 1,
    browserSessionId: runtime.options.browserSessionId,
    controllerGeneration: runtime.options.controllerGeneration,
    capturedAt: new Date().toISOString(),
    engine: snapshot.engine,
    engineVersion: snapshot.engineVersion,
    driverId: BROWSER_DRIVER_ID,
    driverSchemaVersion: BROWSER_DRIVER_SCHEMA_VERSION,
    profileCrypto: browserProfileCryptoPolicy(process.platform),
    platform,
    architecture,
    tabs: snapshot.tabs,
  };
}
