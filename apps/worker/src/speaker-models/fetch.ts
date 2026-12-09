// Fetch the pinned speaker models artifact from an OCI registry by digest.
// Every byte is checked: the manifest against the reference's digest, each
// file against its pinned sha256 and size. Files are written into a private
// staging directory that is renamed into place only once all of them
// verified, so a present `<root>/<digest hex>` is always complete.
// Copies of other digests that no worker has started with for a day are
// removed, so a cache that outlives its pods doesn't keep every old release's.

import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  open,
  readdir,
  rename,
  rm,
  stat,
  utimes,
} from "node:fs/promises";
import { join } from "node:path";
import {
  OCI_MANIFEST_MEDIA_TYPE,
  type OciDigestReference,
  parseOciDigestReference,
  sha256Hex,
  SPEAKER_MODEL_FILES,
  type SpeakerModelFile,
} from "./artifact";

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export class SpeakerModelsChecksumError extends Error {
  override readonly name = "SpeakerModelsChecksumError";
  constructor(
    message: string,
    /** `file`: downloaded bytes were wrong; `manifest`: caught before any download. */
    readonly stage: "manifest" | "file" = "manifest",
  ) {
    super(message);
  }
}

export type FetchSpeakerModelsOptions = {
  /** `<registry>/<repository>@sha256:<hex>`. */
  reference: string;
  /** Where verified copies live, one directory per manifest digest. */
  cacheRoot: string;
  /**
   * The root is the default under the shared temp directory: create it 0700
   * and use it only when it is a real directory this user owns and nobody
   * else can write to.
   */
  privateRoot?: boolean;
  files?: readonly SpeakerModelFile[];
  fetch?: FetchLike;
  signal?: AbortSignal;
};

const MAX_MANIFEST_BYTES = 64 * 1024;
const MAX_REDIRECTS = 5;
const STALE_PARTIAL_MS = 60 * 60 * 1_000;
/**
 * Another digest's copy is removed once no worker has used it for this long.
 * A worker marks its copy when it starts and every SPEAKER_MODELS_IN_USE_MS
 * while it runs, so a cache shared between pods never loses a copy a
 * running pod still uses.
 */
const UNUSED_COPY_MS = 24 * 60 * 60 * 1_000;
/** How often a running worker marks its copy as in use. */
export const SPEAKER_MODELS_IN_USE_MS = 60 * 60 * 1_000;

/** Mark `dir` as in use now. Best effort. */
export async function markSpeakerModelsInUse(dir: string): Promise<void> {
  const now = new Date();
  await utimes(dir, now, now).catch(() => undefined);
}

/** The verified models directory for `reference`, downloading it when absent. */
export async function fetchSpeakerModels(options: FetchSpeakerModelsOptions): Promise<string> {
  const dir = await fetchOrReuse(options);
  await keepOnlyInUse(options.cacheRoot, dir);
  return dir;
}

async function fetchOrReuse(options: FetchSpeakerModelsOptions): Promise<string> {
  const files = options.files ?? SPEAKER_MODEL_FILES;
  const reference = parseOciDigestReference(options.reference);
  const finalDir = join(options.cacheRoot, reference.digest.slice("sha256:".length));
  if (options.privateRoot) await requirePrivateRoot(options.cacheRoot);
  // A copy left by an earlier process is used only when its bytes still
  // match the pins: the cache may be shared or persistent storage.
  if (await verifiedCopy(finalDir, files)) return finalDir;

  await mkdir(options.cacheRoot, { recursive: true, mode: options.privateRoot ? 0o700 : 0o755 });
  await removeStalePartials(options.cacheRoot);
  const client = new RegistryClient(reference, options.fetch ?? fetch, options.signal);
  const manifest = await client.manifest();
  const layers = pinnedLayers(manifest, files);

  const staging = await mkdtemp(join(options.cacheRoot, ".partial-"));
  try {
    for (const file of files) {
      await client.blobToFile(layers.get(file.name)!, file, join(staging, file.name));
    }
    await chmod(staging, 0o755);
    try {
      await rename(staging, finalDir);
    } catch (error) {
      // Another process finished the same digest first; theirs is complete.
      if (await verifiedCopy(finalDir, files)) return finalDir;
      // An incomplete or altered copy is in the way: set it aside, then retry once.
      const stale = await mkdtemp(join(options.cacheRoot, ".partial-stale-"));
      try {
        await rename(finalDir, join(stale, "copy"));
      } catch {
        await rm(stale, { recursive: true, force: true });
        throw error;
      }
      await rm(stale, { recursive: true, force: true });
      await rename(staging, finalDir);
    }
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
  return finalDir;
}

/**
 * Mark `dir` as in use now, and remove other digests' copies unused for
 * UNUSED_COPY_MS. Best effort: the models are in place whatever happens here.
 */
async function keepOnlyInUse(root: string, dir: string): Promise<void> {
  await markSpeakerModelsInUse(dir);
  const now = new Date();
  const entries = await readdir(root, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    const path = join(root, entry.name);
    if (!entry.isDirectory() || path === dir || !/^[0-9a-f]{64}$/.test(entry.name)) continue;
    const info = await stat(path).catch(() => null);
    if (info && now.getTime() - info.mtimeMs > UNUSED_COPY_MS) {
      await rm(path, { recursive: true, force: true }).catch(() => undefined);
    }
  }
}

/**
 * Fetch and verify only the manifest (digest and pinned layers), the way a
 * worker starts: the release workflow's anonymous-pull check.
 */
export async function fetchSpeakerModelsManifest(
  options: Pick<FetchSpeakerModelsOptions, "reference" | "files" | "fetch" | "signal">,
): Promise<void> {
  const reference = parseOciDigestReference(options.reference);
  const client = new RegistryClient(reference, options.fetch ?? fetch, options.signal);
  pinnedLayers(await client.manifest(), options.files ?? SPEAKER_MODEL_FILES);
}

async function verifiedCopy(dir: string, files: readonly SpeakerModelFile[]): Promise<boolean> {
  for (const file of files) {
    const path = join(dir, file.name);
    const info = await stat(path).catch(() => null);
    if (!info?.isFile() || info.size !== file.size) return false;
    if ((await fileSha256(path).catch(() => null)) !== file.sha256) return false;
  }
  return true;
}

async function requirePrivateRoot(root: string): Promise<void> {
  await mkdir(root, { recursive: true, mode: 0o700 });
  const info = await lstat(root);
  const uid = process.getuid?.();
  if (!info.isDirectory() || (uid !== undefined && info.uid !== uid) || (info.mode & 0o022) !== 0) {
    throw new Error(
      `speaker models cache ${root} is not a directory only this user can write to; ` +
        "remove it or set OPENGENI_RECORDING_SPEAKER_MODELS_CACHE_DIR",
    );
  }
}

async function fileSha256(path: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer);
  return hash.digest("hex");
}

/**
 * Remove staging directories nothing has written to for an hour. A download
 * in progress keeps its file's modification time fresh, so the newest entry
 * inside, not the directory itself, says whether it is abandoned.
 */
async function removeStalePartials(root: string): Promise<void> {
  const entries = await readdir(root, { withFileTypes: true }).catch(() => []);
  const now = Date.now();
  for (const entry of entries) {
    if (!entry.isDirectory() || !entry.name.startsWith(".partial-")) continue;
    const path = join(root, entry.name);
    let newest = (await stat(path).catch(() => null))?.mtimeMs ?? 0;
    for (const name of await readdir(path).catch(() => [] as string[])) {
      newest = Math.max(newest, (await stat(join(path, name)).catch(() => null))?.mtimeMs ?? 0);
    }
    if (now - newest > STALE_PARTIAL_MS) {
      await rm(path, { recursive: true, force: true });
    }
  }
}

type ManifestLayer = { digest: string; size: number; title: string };

/** Each pinned file's layer, or an error when the manifest disagrees with the pins. */
function pinnedLayers(
  manifest: unknown,
  files: readonly SpeakerModelFile[],
): Map<string, ManifestLayer> {
  const layers = new Map<string, ManifestLayer>();
  const raw = (manifest as { layers?: unknown })?.layers;
  if (!Array.isArray(raw)) throw new Error("speaker models manifest has no layers");
  for (const layer of raw as Array<Record<string, unknown>>) {
    const title = (layer?.annotations as Record<string, unknown> | undefined)?.[
      "org.opencontainers.image.title"
    ];
    if (typeof title !== "string") continue;
    layers.set(title, {
      digest: String(layer.digest),
      size: Number(layer.size),
      title,
    });
  }
  for (const file of files) {
    const layer = layers.get(file.name);
    if (!layer) throw new SpeakerModelsChecksumError(`speaker models manifest lacks ${file.name}`);
    if (layer.digest !== `sha256:${file.sha256}` || layer.size !== file.size) {
      throw new SpeakerModelsChecksumError(
        `speaker models manifest pins ${file.name} as ${layer.digest} (${layer.size} bytes), expected sha256:${file.sha256} (${file.size} bytes)`,
      );
    }
  }
  return layers;
}

/** Plain HTTP only for a registry on this machine, as Docker does. */
function registryBase(registry: string): string {
  const host = registry.replace(/:\d+$/, "");
  const local = host === "localhost" || host === "127.0.0.1";
  return `${local ? "http" : "https"}://${registry}`;
}

class RegistryClient {
  private token: string | null = null;
  private readonly base: string;

  constructor(
    private readonly reference: OciDigestReference,
    private readonly fetchImpl: FetchLike,
    private readonly signal: AbortSignal | undefined,
  ) {
    this.base = registryBase(reference.registry);
  }

  async manifest(): Promise<unknown> {
    const url = `${this.base}/v2/${this.reference.repository}/manifests/${this.reference.digest}`;
    const response = await this.get(url, OCI_MANIFEST_MEDIA_TYPE);
    const bytes = await readBounded(response, MAX_MANIFEST_BYTES);
    const digest = `sha256:${sha256Hex(bytes)}`;
    if (digest !== this.reference.digest) {
      throw new SpeakerModelsChecksumError(
        `speaker models manifest hashes to ${digest}, expected ${this.reference.digest}`,
      );
    }
    return JSON.parse(new TextDecoder().decode(bytes));
  }

  async blobToFile(layer: ManifestLayer, file: SpeakerModelFile, path: string): Promise<void> {
    const url = `${this.base}/v2/${this.reference.repository}/blobs/${layer.digest}`;
    const response = await this.get(url, "application/octet-stream");
    if (!response.body) throw new Error(`speaker models blob ${file.name} has no body`);
    const hash = createHash("sha256");
    const handle = await open(path, "wx", 0o600);
    let written = 0;
    try {
      const reader = response.body.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        written += value.byteLength;
        if (written > file.size) {
          await reader.cancel().catch(() => undefined);
          throw new SpeakerModelsChecksumError(
            `speaker models file ${file.name} is larger than its pinned ${file.size} bytes`,
            "file",
          );
        }
        hash.update(value);
        await handle.write(value);
      }
      await handle.datasync();
    } finally {
      await handle.close();
    }
    const actual = hash.digest("hex");
    if (written !== file.size || actual !== file.sha256) {
      throw new SpeakerModelsChecksumError(
        `speaker models file ${file.name} hashes to sha256:${actual} (${written} bytes), expected sha256:${file.sha256} (${file.size} bytes)`,
        "file",
      );
    }
    await chmod(path, 0o444);
  }

  /**
   * GET with the registry's anonymous bearer-token challenge and manual
   * redirects: blob storage on another origin never receives the token.
   */
  private async get(url: string, accept: string): Promise<Response> {
    let target = url;
    for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
      const sameOrigin = new URL(target).origin === new URL(this.base).origin;
      const headers: Record<string, string> = { Accept: accept };
      if (sameOrigin && this.token) headers.Authorization = `Bearer ${this.token}`;
      let response = await this.fetchImpl(target, {
        headers,
        redirect: "manual",
        signal: this.signal ?? null,
      });
      if (response.status === 401 && sameOrigin && !this.token) {
        await response.body?.cancel().catch(() => undefined);
        this.token = await this.anonymousToken(response.headers.get("www-authenticate"));
        headers.Authorization = `Bearer ${this.token}`;
        response = await this.fetchImpl(target, {
          headers,
          redirect: "manual",
          signal: this.signal ?? null,
        });
      }
      if (response.status >= 300 && response.status < 400) {
        const location = response.headers.get("location");
        await response.body?.cancel().catch(() => undefined);
        if (!location) throw new Error(`registry redirect without a location for ${url}`);
        target = new URL(location, target).toString();
        continue;
      }
      if (!response.ok) {
        await response.body?.cancel().catch(() => undefined);
        throw new Error(`registry returned HTTP ${response.status} for ${url}`);
      }
      return response;
    }
    throw new Error(`registry redirected more than ${MAX_REDIRECTS} times for ${url}`);
  }

  private async anonymousToken(challenge: string | null): Promise<string> {
    const params = parseBearerChallenge(challenge);
    if (!params.realm) throw new Error("registry asked for credentials without a bearer realm");
    const realm = new URL(params.realm);
    if (realm.protocol !== "https:" && registryBase(realm.host).startsWith("https:")) {
      // Only a registry on this machine may hand out tokens over plain HTTP.
      throw new Error("registry token realm must use https");
    }
    if (params.service) realm.searchParams.set("service", params.service);
    realm.searchParams.set("scope", params.scope ?? `repository:${this.reference.repository}:pull`);
    const response = await this.fetchImpl(realm.toString(), {
      headers: { Accept: "application/json" },
      signal: this.signal ?? null,
    });
    if (!response.ok) throw new Error(`registry token endpoint returned HTTP ${response.status}`);
    const body = (await response.json()) as { token?: unknown; access_token?: unknown };
    const token = typeof body.token === "string" ? body.token : body.access_token;
    if (typeof token !== "string" || token.length === 0) {
      throw new Error("registry token endpoint returned no token");
    }
    return token;
  }
}

/** The body, read no further than `limit` bytes. */
async function readBounded(response: Response, limit: number): Promise<Uint8Array> {
  if (Number(response.headers.get("content-length") ?? 0) > limit) {
    await response.body?.cancel().catch(() => undefined);
    throw new Error("speaker models manifest is too large");
  }
  const chunks: Uint8Array[] = [];
  let total = 0;
  if (response.body) {
    const reader = response.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > limit) {
        await reader.cancel().catch(() => undefined);
        throw new Error("speaker models manifest is too large");
      }
      chunks.push(value);
    }
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

export function parseBearerChallenge(header: string | null): Record<string, string> {
  if (!header || !/^bearer\s/i.test(header)) return {};
  const params: Record<string, string> = {};
  for (const match of header.slice(header.indexOf(" ") + 1).matchAll(/(\w+)="([^"]*)"/g)) {
    params[match[1]!.toLowerCase()] = match[2]!;
  }
  return params;
}
