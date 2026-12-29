import { type AppServerManifest, appServerObjectKey } from "@opengeni/contracts";
import type { ObjectStorageDependency } from "@opengeni/core";
import { retryWhileMissing } from "@opengeni/storage";
import { createHash } from "node:crypto";
import { AppServerError } from "./context";

export type Storage = NonNullable<ObjectStorageDependency>;

export function sha256(value: string | Uint8Array): string {
  return createHash("sha256").update(value).digest("hex");
}

/** The digest that names one version's code: main, files, egress, secrets and tools. */
export function appServerDigest(
  manifest: Omit<AppServerManifest, "digest" | "toolResults">,
): string {
  return sha256(
    JSON.stringify([
      manifest.main,
      manifest.files.map((file) => [file.path, file.sha256]),
      manifest.egress,
      manifest.secrets,
      manifest.tools ?? [],
    ]),
  );
}

// --- running ---------------------------------------------------------------------

const moduleCache = new Map<string, string>();

const MODULE_CACHE_MAX_CHARS = 32 * 1024 * 1024;

let moduleCacheChars = 0;

export async function loadModules(
  storage: Storage,
  workspaceId: string,
  manifest: AppServerManifest,
): Promise<Record<string, string>> {
  const modules: Record<string, string> = {};
  await Promise.all(
    manifest.files.map(async (file) => {
      const key = appServerObjectKey(workspaceId, file.sha256);
      let source = moduleCache.get(key);
      if (source === undefined) {
        const object = await retryWhileMissing(() => storage.getObjectBytes(key));
        if (!object)
          throw new AppServerError("unavailable", "The app's server code can't be read right now");
        if (sha256(object.bytes) !== file.sha256)
          throw new AppServerError(
            "unavailable",
            "The app's server code doesn't match what was published",
          );
        source = new TextDecoder().decode(object.bytes);
        if (moduleCacheChars + source.length > MODULE_CACHE_MAX_CHARS) {
          moduleCache.clear();
          moduleCacheChars = 0;
        }
        moduleCache.set(key, source);
        moduleCacheChars += source.length;
      }
      modules[file.path] = source;
    }),
  );
  return modules;
}

export function base64(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("base64");
}
