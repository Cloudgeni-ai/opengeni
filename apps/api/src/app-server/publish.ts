import {
  APP_SERVER_BUNDLE_MAX_BYTES,
  APP_SERVER_MAX_TOTAL_BYTES,
  type AccessGrant,
  AppServerBundle,
  AppServerManifest,
  appServerObjectKey,
} from "@opengeni/contracts";
import { type ApiRouteDeps, ServiceConnectionCredentialError } from "@opengeni/core";
import { WorkspaceArtifactOperationError } from "@opengeni/db";
import { retryWhileMissing } from "@opengeni/storage";
import { siteSqlGatewayConfig } from "../site-sql/gateway";
import {
  AppServerError,
  invalid,
  mayUseWorkspaceSecrets,
  resolveSecretHeaders,
  sendsToolDataOut,
} from "./context";
import { type Storage, appServerDigest, loadModules } from "./modules";
import { AppServerChecksUnavailableError, requireAppServerToolsKnown } from "./tool-routes";
import { hexDigest } from "../digests";

// --- deployment ------------------------------------------------------------------

/** Whether this deployment runs server code: the flag, the gateway origin and its secret. */
export function appServerAvailable(settings: ApiRouteDeps["settings"]): boolean {
  return (
    settings.sitesServerCodeEnabled === true &&
    siteSqlGatewayConfig(settings) !== null &&
    !!settings.sitesGatewaySecret
  );
}

/** Parse an uploaded bundle into its files and manifest (no storage); null removes the code. */
export function appServerManifestOf(bundle: AppServerBundle): {
  manifest: AppServerManifest;
  files: Array<{ sha256: string; bytes: Uint8Array }>;
} | null {
  if (bundle.files.length === 0) return null;
  const encoder = new TextEncoder();
  let total = 0;
  const files = bundle.files.map((file) => {
    const bytes = encoder.encode(file.content);
    total += bytes.byteLength;
    return { path: file.path, sha256: hexDigest(bytes), sizeBytes: bytes.byteLength, bytes };
  });
  if (total > APP_SERVER_MAX_TOTAL_BYTES)
    throw invalid(
      `App server code is at most ${APP_SERVER_MAX_TOTAL_BYTES / 1024} KB in all. Bundle it smaller.`,
    );
  const base = {
    main: bundle.main!,
    files: files.map(({ path, sha256: hash, sizeBytes }) => ({ path, sha256: hash, sizeBytes })),
    egress: [...new Set(bundle.egress ?? [])].sort(),
    secrets: [...new Set(bundle.secrets ?? [])].sort(),
    tools: [...new Set(bundle.tools ?? [])].sort(),
  };
  return {
    manifest: AppServerManifest.parse({
      ...base,
      toolResults: bundle.toolResults ?? "value",
      digest: appServerDigest(base),
    }),
    files: files.map((file) => ({ sha256: file.sha256, bytes: file.bytes })),
  };
}

function refuseUpload(message: string): never {
  throw new WorkspaceArtifactOperationError(message);
}

function issuesOf(error: unknown): string {
  return error && typeof error === "object" && "issues" in error && Array.isArray(error.issues)
    ? (error.issues as Array<{ path: unknown[]; message: string }>)
        .slice(0, 3)
        .map((issue) => `${issue.path.map(String).join(".") || "bundle"}: ${issue.message}`)
        .join("; ")
    : "not valid JSON";
}

/**
 * Freeze an upload's server code: undefined when nothing was uploaded (the
 * publish keeps the current version's code), null for `{"files": []}` (it
 * removes the code), else the manifest. Files are stored once per workspace
 * by content; the manifest is frozen beside the upload so a retried publish
 * of the same upload sees the same code.
 */
export async function freezeAppServerBundle(
  storage: Storage,
  workspaceId: string,
  keys: { upload: string; frozen: string; published?: boolean },
): Promise<AppServerManifest | null | undefined> {
  const readFrozen = async (): Promise<AppServerManifest | null | undefined> => {
    const frozen = await storage.getObjectBytes(keys.frozen);
    if (!frozen) return undefined;
    const value = JSON.parse(new TextDecoder().decode(frozen.bytes)) as { manifest: unknown };
    return value.manifest === null ? null : AppServerManifest.parse(value.manifest);
  };
  const existing = await readFrozen();
  if (existing !== undefined) return existing;
  if (keys.published) return undefined;
  if (!storage.headObject || !storage.putObjectStreamIfAbsent)
    throw new Error("Object storage cannot freeze app server code");
  const head = await storage.headObject(keys.upload);
  if (!head) return undefined;
  if ((head.ContentLength ?? 0) > APP_SERVER_BUNDLE_MAX_BYTES)
    refuseUpload(`The server code upload is over ${APP_SERVER_BUNDLE_MAX_BYTES / 1024 / 1024} MB.`);
  const object = await retryWhileMissing(() => storage.getObjectBytes(keys.upload));
  if (!object) refuseUpload("App server code is not available yet. Retry with the same upload.");
  let bundle: AppServerBundle;
  try {
    bundle = AppServerBundle.parse(
      JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(object.bytes)),
    );
  } catch (error) {
    refuseUpload(
      `Server code must be JSON {main, files: [{path, content}], tools?, egress?, secrets?} (${issuesOf(error)}). Correct it and prepare a new upload.`,
    );
  }
  let parsed: ReturnType<typeof appServerManifestOf>;
  try {
    parsed = appServerManifestOf(bundle);
  } catch (error) {
    if (error instanceof AppServerError) refuseUpload(error.message);
    throw error;
  }
  if (parsed) await storeAppServerFiles(storage, workspaceId, parsed.files);
  const manifest = parsed?.manifest ?? null;
  const body = new TextEncoder().encode(JSON.stringify({ manifest }));
  const created = await storage.putObjectStreamIfAbsent({
    key: keys.frozen,
    contentType: "application/json",
    byteSize: body.byteLength,
    chunks: (async function* () {
      yield body;
    })(),
  });
  if (created) return manifest;
  // A concurrent publish of the same upload froze first: use its manifest.
  const winner = await retryWhileMissing(async () => {
    const frozen = await readFrozen();
    return frozen === undefined ? null : { frozen };
  });
  if (!winner) refuseUpload("App server code is not available yet. Retry with the same upload.");
  return winner.frozen;
}

/** Store server code files once per workspace, by content (a file already there is kept). */
export async function storeAppServerFiles(
  storage: Storage,
  workspaceId: string,
  files: ReadonlyArray<{ sha256: string; bytes: Uint8Array }>,
): Promise<void> {
  if (!storage.headObject || !storage.putObjectStreamIfAbsent)
    throw new Error("Object storage cannot store app server code");
  await Promise.all(
    files.map(async (file) => {
      const key = appServerObjectKey(workspaceId, file.sha256);
      if (await storage.headObject!(key)) return;
      await storage.putObjectStreamIfAbsent!({
        key,
        contentType: "text/javascript; charset=utf-8",
        byteSize: file.bytes.byteLength,
        chunks: (async function* () {
          yield file.bytes;
        })(),
      });
    }),
  );
}

/**
 * A version's server code as an upload bundle (an app package carries it
 * this way): its modules' text and what the manifest lists. Vault
 * references are names, never values.
 */
export async function readAppServerBundle(
  storage: Storage,
  workspaceId: string,
  manifest: AppServerManifest,
): Promise<AppServerBundle> {
  const modules = await loadModules(storage, workspaceId, manifest);
  return {
    main: manifest.main,
    files: manifest.files.map((file) => ({ path: file.path, content: modules[file.path]! })),
    ...(manifest.egress.length > 0 ? { egress: [...manifest.egress] } : {}),
    ...(manifest.secrets.length > 0 ? { secrets: [...manifest.secrets] } : {}),
    ...((manifest.tools?.length ?? 0) > 0 ? { tools: [...manifest.tools] } : {}),
    toolResults: manifest.toolResults ?? "raw",
  };
}

/**
 * Checks before a version with new server code is published: the deployment
 * runs server code, and a version that lists vault secrets is published by
 * someone who may bind workspace secrets (an integration admin with
 * secrets:use). Each secret must resolve now, under the workspace's own
 * reach, for at least one listed host, so a missing item fails here, not on
 * first use. And no listed secret's value may appear in the code itself
 * (a reference written unescaped in a sandbox is filled in before upload).
 */
export async function requireAppServerPublishable(
  deps: ApiRouteDeps,
  grant: AccessGrant,
  manifest: AppServerManifest,
  /** The code's text by path when it isn't stored yet (an app package's); else read from storage. */
  modules?: Readonly<Record<string, string>>,
  /**
   * `require`: tools named by an account route must route here too (an app
   * package's code may come from another workspace). By default a route the
   * publisher can't see goes ahead.
   */
  options: { accountRoutes?: "require" } = {},
): Promise<void> {
  if (!appServerAvailable(deps.settings))
    throw new WorkspaceArtifactOperationError(
      "App server code is not enabled on this deployment, so this version can't carry server code. Publish without the server upload.",
    );
  await requireAppServerToolsKnown(deps, grant, manifest, options.accountRoutes === "require");
  if (sendsToolDataOut(manifest) && !mayUseWorkspaceSecrets(grant))
    throw new WorkspaceArtifactOperationError(
      "Only a workspace admin can publish server code that both calls tools and lists outside hosts, since it can send tool data out of the workspace. Ask an admin to publish it, or remove the tools or the hosts.",
    );
  if (manifest.secrets.length === 0) return;
  if (!mayUseWorkspaceSecrets(grant))
    throw new WorkspaceArtifactOperationError(
      "Only a workspace admin can publish server code that uses vault secrets. Ask an admin to publish it, or remove the secrets.",
    );
  if (manifest.egress.length === 0)
    throw new WorkspaceArtifactOperationError(
      "Server code that lists vault secrets must list the hosts it sends them to in egress.",
    );
  const values: string[] = [];
  for (const secret of manifest.secrets) {
    let lastError: unknown = null;
    let resolved: string | null = null;
    for (const host of manifest.egress) {
      try {
        resolved =
          (
            await resolveSecretHeaders(
              deps,
              { accountId: grant.accountId, workspaceId: grant.workspaceId },
              { "x-check": secret },
              `https://${host}/`,
            )
          )["x-check"] ?? null;
        break;
      } catch (error) {
        lastError = error;
      }
    }
    // A vault outage or rate limit (`unavailable`) is retryable, not a refusal.
    if (resolved === null)
      throw lastError instanceof ServiceConnectionCredentialError &&
        lastError.code !== "unavailable"
        ? new WorkspaceArtifactOperationError(
            `A secret the server code lists can't be used with its hosts: ${lastError.message}`,
          )
        : new AppServerChecksUnavailableError(
            "The server code's secrets couldn't be checked. Try again shortly.",
          );
    values.push(resolved);
  }
  const sources =
    modules ??
    (deps.objectStorage
      ? await loadModules(deps.objectStorage, grant.workspaceId, manifest)
      : null);
  if (!sources) return;
  const leaked = values.some(
    (value) => value.length >= 8 && Object.values(sources).some((source) => source.includes(value)),
  );
  if (leaked)
    throw new WorkspaceArtifactOperationError(
      "The server code contains the value of a vault secret it lists. Put the reference in a header instead (write it escaped in the sandbox, with a backslash before the two braces, so it isn't filled in), upload again and publish.",
    );
}
