import type { AccessGrant, AppServerBundle, AppServerManifest } from "@opengeni/contracts";
import type { ApiRouteDeps } from "@opengeni/core";
import { WorkspaceArtifactOperationError } from "@opengeni/db";
import {
  AppServerError,
  appServerAvailable,
  appServerManifestOf,
  requireAppServerPublishable,
  storeAppServerFiles,
} from "../app-server/service";

/**
 * App server code in packages (docs/app-packages.md#server-code): the
 * package carries the version's code as an upload bundle; install and
 * upgrade publish it with the app's version after the same checks as an
 * ordinary publish (requireAppServerPublishable), with the caller's own
 * authority.
 */

/** Server code ready to publish: its manifest (null: the version has none) and files to store. */
export type PackageServerCode = {
  manifest: AppServerManifest | null;
  files: Array<{ sha256: string; bytes: Uint8Array }>;
};

/** Why a package's server code can't be published here, as a problem's reason. */
export const APP_SERVER_UNAVAILABLE_REASON =
  "App server code isn't available on this deployment (app_server_unavailable), so the app's page can't call its server code here";

/**
 * Check a package's server code as a publish would: the deployment runs
 * server code, the bundle fits, its tools exist here, and its vault secrets
 * and outside hosts are allowed for the caller. Returns the code to publish,
 * or the reason it can't be. Nothing is stored.
 */
export async function checkPackageServerCode(
  deps: ApiRouteDeps,
  grant: AccessGrant,
  bundle: AppServerBundle,
): Promise<{ ok: true; code: PackageServerCode } | { ok: false; reason: string }> {
  let parsed: ReturnType<typeof appServerManifestOf>;
  try {
    parsed = appServerManifestOf(bundle);
  } catch (error) {
    if (error instanceof AppServerError) return { ok: false, reason: error.message };
    throw error;
  }
  if (!parsed) return { ok: true, code: { manifest: null, files: [] } };
  if (!appServerAvailable(deps.settings))
    return { ok: false, reason: APP_SERVER_UNAVAILABLE_REASON };
  try {
    await requireAppServerPublishable(
      deps,
      grant,
      parsed.manifest,
      Object.fromEntries(bundle.files.map((file) => [file.path, file.content])),
    );
  } catch (error) {
    if (error instanceof WorkspaceArtifactOperationError)
      return { ok: false, reason: error.message };
    throw error;
  }
  return { ok: true, code: parsed };
}

/** Store checked server code's files (content-addressed); returns the manifest to publish. */
export async function storePackageServerCode(
  deps: ApiRouteDeps,
  workspaceId: string,
  code: PackageServerCode,
): Promise<AppServerManifest | null> {
  if (code.manifest && code.files.length > 0) {
    if (!deps.objectStorage) throw new Error("Object storage is not configured");
    await storeAppServerFiles(deps.objectStorage, workspaceId, code.files);
  }
  return code.manifest;
}

/**
 * The identity of a package's server code, compared with a version's; an
 * invalid bundle has one of its own, so it counts as a change (and its check
 * then reports why).
 */
export function packageServerCodeIdentity(bundle: AppServerBundle): string | null {
  try {
    return serverCodeIdentity(appServerManifestOf(bundle)?.manifest ?? null);
  } catch (error) {
    if (error instanceof AppServerError) return "invalid";
    throw error;
  }
}

/** What identifies a version's code for comparing: its digest and what tool calls return. */
export function serverCodeIdentity(manifest: AppServerManifest | null): string | null {
  return manifest ? `${manifest.digest}:${manifest.toolResults ?? "raw"}` : null;
}
