import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { chmod, mkdir, mkdtemp, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { getSettings } from "@opengeni/config";
import {
  memoizeWhenAvailable,
  recordingSpeakersConfig,
} from "../src/activities/recording-speakers";
import {
  parseOciDigestReference,
  sha256Hex,
  SPEAKER_MODEL_FILES,
  SPEAKER_MODELS_ARTIFACT_REFERENCE,
  SPEAKER_MODELS_MANIFEST_DIGEST,
  speakerModelsManifestBytes,
  type SpeakerModelFile,
} from "../src/speaker-models/artifact";
import {
  type FetchLike,
  fetchSpeakerModels,
  SpeakerModelsChecksumError,
} from "../src/speaker-models/fetch";
import {
  setFetchedSpeakerModelsDir,
  speakerModelsBackoffMs,
  speakerModelsDirFor,
  speakerModelsPending,
  speakerModelsPlan,
  startSpeakerModelsProvisioner,
  waitForSpeakerModels,
} from "../src/speaker-models/provision";

const root = resolve(import.meta.dir, "../../..");

function modelFile(name: string, content: string): SpeakerModelFile & { content: string } {
  return {
    name,
    content,
    sha256: sha256Hex(content),
    size: Buffer.byteLength(content),
    source: { kind: "file", url: `https://example.test/${name}`, sha256: sha256Hex(content) },
  };
}

const FILES = [
  modelFile("sortformer.onnx", "sortformer model bytes"),
  modelFile("sortformer-mel-filterbank.f32", "mel filterbank bytes"),
  modelFile("sortformer-silence.f32", "silence embedding bytes"),
  modelFile("embedding.onnx", "embedding model bytes"),
  modelFile("alignment.onnx", "alignment model bytes"),
];
const MANIFEST = speakerModelsManifestBytes(FILES);
const REFERENCE = `registry.test/org/models@sha256:${sha256Hex(MANIFEST)}`;

type Seen = { url: string; authorization: string | null };

/** A registry with ghcr's shape: anonymous bearer tokens and blobs redirected to another origin. */
function fakeRegistry(options: { blobs?: Record<string, string>; failures?: number } = {}) {
  const seen: Seen[] = [];
  let failures = options.failures ?? 0;
  const blobs = new Map(
    FILES.map((file) => [`sha256:${file.sha256}`, options.blobs?.[file.name] ?? file.content]),
  );
  const fetchImpl: FetchLike = async (input, init) => {
    const url = new URL(input);
    const authorization = new Headers(init?.headers).get("authorization");
    seen.push({ url: input, authorization });
    if (failures > 0) {
      failures -= 1;
      return new Response("unavailable", { status: 503 });
    }
    if (url.host === "auth.test") {
      expect(url.searchParams.get("scope")).toBe("repository:org/models:pull");
      return Response.json({ token: "anonymous-token" });
    }
    if (url.host === "blobs.test") {
      return new Response(blobs.get(url.pathname.slice(1)) ?? "", { status: 200 });
    }
    if (authorization !== "Bearer anonymous-token") {
      return new Response("", {
        status: 401,
        headers: {
          "www-authenticate":
            'Bearer realm="https://auth.test/token",service="registry.test",scope="repository:org/models:pull"',
        },
      });
    }
    const manifest = /^\/v2\/org\/models\/manifests\/(sha256:[0-9a-f]{64})$/.exec(url.pathname);
    if (manifest) return new Response(MANIFEST, { status: 200 });
    const blob = /^\/v2\/org\/models\/blobs\/(sha256:[0-9a-f]{64})$/.exec(url.pathname);
    if (blob) {
      return new Response(null, {
        status: 307,
        headers: { location: `https://blobs.test/${blob[1]}` },
      });
    }
    return new Response("", { status: 404 });
  };
  return { fetch: fetchImpl, seen };
}

function observability() {
  const events: Array<{
    kind: string;
    message?: string;
    name?: string;
    labels?: unknown;
    value?: number;
  }> = [];
  return {
    events,
    info: (message: string) => void events.push({ kind: "info", message }),
    warn: (message: string) => void events.push({ kind: "warn", message }),
    incrementCounter: (input: { name: string; labels?: unknown; amount?: number }) =>
      void events.push({
        kind: "counter",
        name: input.name,
        labels: input.labels,
        value: input.amount ?? 1,
      }),
    setGauge: (input: { name: string; labels?: unknown; value: number }) =>
      void events.push({
        kind: "gauge",
        name: input.name,
        labels: input.labels,
        value: input.value,
      }),
  };
}

let directory = "";
beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "speaker-models-test-"));
});
afterEach(async () => {
  setFetchedSpeakerModelsDir(null);
  await rm(directory, { recursive: true, force: true });
});

describe("the pinned speaker models artifact", () => {
  test("pins the digest of its reproducible manifest", () => {
    expect(`sha256:${sha256Hex(speakerModelsManifestBytes())}`).toBe(
      SPEAKER_MODELS_MANIFEST_DIGEST,
    );
    expect(speakerModelsManifestBytes()).toBe(speakerModelsManifestBytes());
    expect(SPEAKER_MODELS_ARTIFACT_REFERENCE).toBe(
      `ghcr.io/cloudgeni-ai/opengeni-speaker-models@${SPEAKER_MODELS_MANIFEST_DIGEST}`,
    );
    expect(parseOciDigestReference(SPEAKER_MODELS_ARTIFACT_REFERENCE)).toEqual({
      registry: "ghcr.io",
      repository: "cloudgeni-ai/opengeni-speaker-models",
      digest: SPEAKER_MODELS_MANIFEST_DIGEST,
    });
    expect(() =>
      parseOciDigestReference("ghcr.io/cloudgeni-ai/opengeni-speaker-models:latest"),
    ).toThrow();
  });

  test("pins the same bytes the worker image bakes", () => {
    const dockerfile = readFileSync(join(root, "docker/opengeni.Dockerfile"), "utf8");
    // The bake installs under the path the image points the worker at.
    expect(dockerfile).toContain("models=/out-models/opt/opengeni/speakers/models;");
    expect(dockerfile).toContain(
      "OPENGENI_RECORDING_SPEAKER_MODELS_DIR=/opt/opengeni/speakers/models",
    );
    for (const file of SPEAKER_MODEL_FILES) {
      expect(dockerfile).toContain(`--checksum=sha256:${file.source.sha256}`);
      expect(dockerfile).toContain(`"$models/${file.name}"`);
    }
    expect(new Set(SPEAKER_MODEL_FILES.map((file) => file.name)).size).toBe(
      SPEAKER_MODEL_FILES.length,
    );
  });

  test("leaves the models out of the worker image by default, with a one-line way back", () => {
    const dockerfile = readFileSync(join(root, "docker/opengeni.Dockerfile"), "utf8");
    // The default image fetches; `baked` is the rollback and the offline build.
    expect(dockerfile).toContain("\nARG OPENGENI_WORKER_SPEAKER_MODELS=fetched\n");
    const stageBody = (name: string) => {
      const start = dockerfile.indexOf(` AS ${name}\n`);
      expect(start, name).toBeGreaterThan(0);
      const end = dockerfile.indexOf("\nFROM ", start);
      return dockerfile.slice(start, end === -1 ? undefined : end);
    };
    expect(stageBody("worker-speaker-models-fetched")).not.toContain("--from=speaker-models ");
    expect(stageBody("worker-speaker-models-baked")).toContain(
      "COPY --from=speaker-models /out-models/ /out-models/",
    );
    expect(dockerfile).toContain(
      "FROM worker-speaker-models-${OPENGENI_WORKER_SPEAKER_MODELS} AS worker-speaker-models\n",
    );
    const worker = stageBody("worker");
    expect(worker).toContain("COPY --link --from=worker-speaker-models /out-models/ /");
    expect(worker).not.toContain("--from=speaker-models ");
    expect(worker).toContain(
      "OPENGENI_RECORDING_SPEAKER_MODELS_CACHE_DIR=/var/cache/opengeni/speaker-models",
    );
    // The models' downloads live in a stage only the baked variant reads.
    expect(stageBody("speakers-build")).not.toContain("--checksum=");
  });

  test("is the configured default, and self-host examples carry it", () => {
    expect(getSettings({}).recordingSpeakerModelsArtifact).toBe(SPEAKER_MODELS_ARTIFACT_REFERENCE);
    expect(
      getSettings({ OPENGENI_RECORDING_SPEAKER_MODELS_ARTIFACT: "none" })
        .recordingSpeakerModelsArtifact,
    ).toBe("none");
    const values = readFileSync(join(root, "deploy/helm/opengeni/values.yaml"), "utf8");
    expect(values).toContain(
      `OPENGENI_RECORDING_SPEAKER_MODELS_ARTIFACT: ${SPEAKER_MODELS_ARTIFACT_REFERENCE}\n`,
    );
    const env = readFileSync(join(root, ".env.example"), "utf8");
    expect(env).toContain(
      `# OPENGENI_RECORDING_SPEAKER_MODELS_ARTIFACT=${SPEAKER_MODELS_ARTIFACT_REFERENCE}\n`,
    );
  });
});

describe("fetching the speaker models", () => {
  test("downloads every file by digest, verified, and moves the copy into place at once", async () => {
    const registry = fakeRegistry();
    const cacheRoot = join(directory, "cache");
    const dir = await fetchSpeakerModels({
      reference: REFERENCE,
      cacheRoot,
      files: FILES,
      fetch: registry.fetch,
    });
    expect(dir).toBe(join(cacheRoot, REFERENCE.split("@sha256:")[1]!));
    for (const file of FILES) {
      expect(readFileSync(join(dir, file.name), "utf8")).toBe(file.content);
      expect(statSync(join(dir, file.name)).mode & 0o777).toBe(0o444);
    }
    expect(readdirSync(cacheRoot)).toEqual([REFERENCE.split("@sha256:")[1]!]);
    // The token never leaves the registry's origin.
    const blobHits = registry.seen.filter((hit) => hit.url.startsWith("https://blobs.test/"));
    expect(blobHits).toHaveLength(FILES.length);
    expect(blobHits.every((hit) => hit.authorization === null)).toBe(true);
    expect(registry.seen.some((hit) => hit.authorization === "Bearer anonymous-token")).toBe(true);

    // A complete copy is reused without the network.
    const offline: FetchLike = async () => {
      throw new Error("offline");
    };
    expect(
      await fetchSpeakerModels({ reference: REFERENCE, cacheRoot, files: FILES, fetch: offline }),
    ).toBe(dir);
  });

  test("rejects a file whose bytes differ from its pinned sha256 and keeps nothing", async () => {
    const registry = fakeRegistry({ blobs: { "embedding.onnx": "embedding model BYTES" } });
    const cacheRoot = join(directory, "cache");
    const error = await fetchSpeakerModels({
      reference: REFERENCE,
      cacheRoot,
      files: FILES,
      fetch: registry.fetch,
    }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(SpeakerModelsChecksumError);
    expect(String(error)).toContain("embedding.onnx");
    expect(readdirSync(cacheRoot)).toEqual([]);
  });

  test("rejects a larger file before writing past its pinned size", async () => {
    const registry = fakeRegistry({
      blobs: { "alignment.onnx": "alignment model bytes and then some" },
    });
    const error = await fetchSpeakerModels({
      reference: REFERENCE,
      cacheRoot: join(directory, "cache"),
      files: FILES,
      fetch: registry.fetch,
    }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(SpeakerModelsChecksumError);
  });

  test("rejects a manifest that is not the referenced digest", async () => {
    const registry = fakeRegistry();
    const wrong = `registry.test/org/models@sha256:${"0".repeat(64)}`;
    const error = await fetchSpeakerModels({
      reference: wrong,
      cacheRoot: join(directory, "cache"),
      files: FILES,
      fetch: registry.fetch,
    }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(SpeakerModelsChecksumError);
  });

  test("rejects a manifest whose layers differ from the pinned files", async () => {
    const registry = fakeRegistry();
    const pinned = FILES.map((file) =>
      file.name === "sortformer.onnx" ? { ...file, sha256: "f".repeat(64) } : file,
    );
    const error = await fetchSpeakerModels({
      reference: REFERENCE,
      cacheRoot: join(directory, "cache"),
      files: pinned,
      fetch: registry.fetch,
    }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(SpeakerModelsChecksumError);
    expect(registry.seen.some((hit) => hit.url.includes("/blobs/"))).toBe(false);
  });
});

describe("provisioning the speaker models", () => {
  async function binary(): Promise<string> {
    const path = join(directory, "opengeni-speakers");
    await writeFile(path, "#!/bin/sh\n");
    await chmod(path, 0o755);
    return path;
  }

  async function bakedDir(): Promise<string> {
    const dir = join(directory, "baked");
    await mkdir(dir);
    for (const file of SPEAKER_MODEL_FILES) await writeFile(join(dir, file.name), "");
    return dir;
  }

  test("prefers a baked copy and does not fetch", async () => {
    const baked = await bakedDir();
    const settings = {
      recordingSpeakersBinaryPath: await binary(),
      recordingSpeakerModelsDir: baked,
      recordingSpeakerModelsArtifact: REFERENCE,
      recordingSpeakerModelsCacheDir: join(directory, "cache"),
    };
    expect(speakerModelsPlan("control", settings)).toEqual({ fetch: false, reason: "baked" });
    const registry = fakeRegistry();
    const metrics = observability();
    expect(
      startSpeakerModelsProvisioner({
        role: "control",
        settings,
        observability: metrics,
        fetch: registry.fetch,
      }),
    ).toBeNull();
    expect(registry.seen).toEqual([]);
    expect(metrics.events).toContainEqual(
      expect.objectContaining({ kind: "gauge", labels: { source: "baked" }, value: 1 }),
    );
    // Even with a fetched copy present, the baked directory wins.
    setFetchedSpeakerModelsDir(join(directory, "cache"));
    expect(speakerModelsDirFor(baked, ["sortformer.onnx", "embedding.onnx"])).toBe(baked);
  });

  test("turn workers never fetch, even without a baked copy", async () => {
    const settings = {
      recordingSpeakersBinaryPath: await binary(),
      recordingSpeakerModelsDir: join(directory, "missing"),
      recordingSpeakerModelsArtifact: REFERENCE,
      recordingSpeakerModelsCacheDir: join(directory, "cache"),
    };
    expect(speakerModelsPlan("turn", settings)).toEqual({ fetch: false, reason: "turn_role" });
    const registry = fakeRegistry();
    expect(
      startSpeakerModelsProvisioner({
        role: "turn",
        settings,
        observability: observability(),
        fetch: registry.fetch,
      }),
    ).toBeNull();
    expect(registry.seen).toEqual([]);
    expect(existsSync(join(directory, "cache"))).toBe(false);
  });

  test("does not fetch when turned off or without the executable", async () => {
    const base = {
      recordingSpeakerModelsDir: join(directory, "missing"),
      recordingSpeakerModelsArtifact: REFERENCE,
    };
    expect(
      speakerModelsPlan("control", {
        ...base,
        recordingSpeakersBinaryPath: join(directory, "nope"),
      }),
    ).toEqual({
      fetch: false,
      reason: "no_binary",
    });
    expect(
      speakerModelsPlan("control", {
        ...base,
        recordingSpeakersBinaryPath: await binary(),
        recordingSpeakerModelsArtifact: "none",
      }),
    ).toEqual({ fetch: false, reason: "disabled" });
  });

  test("retries failures with growing jittered backoff, never throws, then serves the fetched copy", async () => {
    const binaryPath = await binary();
    const settings = {
      recordingSpeakersBinaryPath: binaryPath,
      recordingSpeakerModelsDir: join(directory, "missing"),
      recordingSpeakerModelsArtifact: REFERENCE,
      recordingSpeakerModelsCacheDir: join(directory, "cache"),
    };
    // Two registry outages, then one corrupt download, then success.
    let corrupt = true;
    const flaky = fakeRegistry({ failures: 2 });
    const corrupted = fakeRegistry({ blobs: { "sortformer.onnx": "tampered bytes!!!!!!!!" } });
    const fetchImpl: FetchLike = async (input, init) => {
      const response = await flaky.fetch(input, init);
      if (corrupt && response.status !== 503 && input.startsWith("https://blobs.test/")) {
        corrupt = false;
        return corrupted.fetch(input, init);
      }
      return response;
    };
    const delays: number[] = [];
    const metrics = observability();
    // Before the fetch completes, recordings run without our speaker models.
    expect(recordingSpeakersConfig({ ...settings, voiceInputFfmpegPath: "ffmpeg" })).toBeNull();
    const provisioner = startSpeakerModelsProvisioner({
      role: "control",
      settings,
      observability: metrics,
      fetch: fetchImpl,
      files: FILES,
      sleep: async (ms) => void delays.push(ms),
      random: () => 0.5,
      initialBackoffMs: 1_000,
      maxBackoffMs: 3_000,
    });
    expect(provisioner).not.toBeNull();
    await provisioner!.done;
    expect(delays).toEqual([750, 1_500, 2_250]);
    const outcomes = metrics.events
      .filter((event) => event.kind === "counter" && event.value === 1)
      .map((event) => (event.labels as { outcome: string }).outcome);
    expect(outcomes).toEqual(["failure", "failure", "checksum_mismatch", "success"]);
    expect(metrics.events.filter((event) => event.kind === "warn")).toHaveLength(3);
    expect(metrics.events).toContainEqual(
      expect.objectContaining({ kind: "gauge", labels: { source: "fetched" }, value: 1 }),
    );

    const fetched = join(directory, "cache", REFERENCE.split("@sha256:")[1]!);
    expect(recordingSpeakersConfig({ ...settings, voiceInputFfmpegPath: "ffmpeg" })).toEqual({
      binaryPath,
      modelsDir: fetched,
      ffmpegPath: "ffmpeg",
    });
  });

  test("backoff doubles up to its cap, jittered within the upper half", () => {
    expect(speakerModelsBackoffMs(0, () => 0, 5_000, 600_000)).toBe(2_500);
    expect(speakerModelsBackoffMs(0, () => 1, 5_000, 600_000)).toBe(5_000);
    expect(speakerModelsBackoffMs(3, () => 0, 5_000, 600_000)).toBe(20_000);
    expect(speakerModelsBackoffMs(40, () => 1, 5_000, 600_000)).toBe(600_000);
  });

  test("close stops a retrying provisioner without throwing", async () => {
    const settings = {
      recordingSpeakersBinaryPath: await binary(),
      recordingSpeakerModelsArtifact: REFERENCE,
      recordingSpeakerModelsCacheDir: join(directory, "cache"),
    };
    const down: FetchLike = async () => new Response("", { status: 503 });
    const provisioner = startSpeakerModelsProvisioner({
      role: "control",
      settings,
      observability: observability(),
      fetch: down,
      files: FILES,
      initialBackoffMs: 60_000,
    })!;
    await Bun.sleep(20);
    await provisioner.close();
    await provisioner.done;
  });

  test("meeting work can wait for a fetch under way, which settles once the copy is in place", async () => {
    const settings = {
      recordingSpeakersBinaryPath: await binary(),
      recordingSpeakerModelsArtifact: REFERENCE,
      recordingSpeakerModelsCacheDir: join(directory, "cache"),
    };
    const never = new AbortController().signal;
    // Nothing under way: ready at once.
    expect(speakerModelsPending()).toBe(false);
    expect(await waitForSpeakerModels(never, 60_000)).toBe("ready");

    let release!: () => void;
    const gate = new Promise<void>((open) => {
      release = open;
    });
    const registry = fakeRegistry();
    const gated: FetchLike = async (input, init) => {
      if (input.startsWith("https://blobs.test/")) await gate;
      return registry.fetch(input, init);
    };
    const provisioner = startSpeakerModelsProvisioner({
      role: "control",
      settings,
      observability: observability(),
      fetch: gated,
      files: FILES,
    })!;
    expect(speakerModelsPending()).toBe(true);
    // Past its time a wait gives up; aborted, it rejects with the reason.
    expect(await waitForSpeakerModels(never, 5)).toBe("timeout");
    const job = new AbortController();
    const aborted = waitForSpeakerModels(job.signal, 60_000);
    job.abort(new Error("budget"));
    await expect(aborted).rejects.toThrow("budget");
    const waiting = waitForSpeakerModels(never, 60_000);
    release();
    expect(await waiting).toBe("ready");
    expect(speakerModelsPending()).toBe(false);
    expect(
      recordingSpeakersConfig({ ...settings, voiceInputFfmpegPath: "ffmpeg" })?.modelsDir,
    ).toBe(join(directory, "cache", REFERENCE.split("@sha256:")[1]!));
    await provisioner.done;
  });

  test("a worker that stops fetching tells its waiters, and leaves nothing pending", async () => {
    const down: FetchLike = async () => new Response("", { status: 503 });
    const provisioner = startSpeakerModelsProvisioner({
      role: "control",
      settings: {
        recordingSpeakersBinaryPath: await binary(),
        recordingSpeakerModelsArtifact: REFERENCE,
        recordingSpeakerModelsCacheDir: join(directory, "cache"),
      },
      observability: observability(),
      fetch: down,
      files: FILES,
      initialBackoffMs: 60_000,
    })!;
    const waiting = waitForSpeakerModels(new AbortController().signal, 60_000);
    await Bun.sleep(20);
    expect(speakerModelsPending()).toBe(true);
    await provisioner.close();
    expect(await waiting).toBe("stopped");
    expect(speakerModelsPending()).toBe(false);
  });

  test("slows right down after repeated checksum mismatches", async () => {
    const settings = {
      recordingSpeakersBinaryPath: await binary(),
      recordingSpeakerModelsArtifact: REFERENCE,
      recordingSpeakerModelsCacheDir: join(directory, "cache"),
    };
    const tampered = fakeRegistry({ blobs: { "sortformer.onnx": "sortformer model BYTES" } });
    const delays: number[] = [];
    const provisioner = startSpeakerModelsProvisioner({
      role: "control",
      settings,
      observability: observability(),
      fetch: tampered.fetch,
      files: FILES,
      random: () => 1,
      initialBackoffMs: 1_000,
      maxBackoffMs: 8_000,
      mismatchBackoffMs: 3_600_000,
      sleep: async (ms) => {
        delays.push(ms);
        if (delays.length === 5) void provisioner.close();
      },
    })!;
    await provisioner.done;
    expect(delays).toEqual([1_000, 2_000, 3_600_000, 3_600_000, 3_600_000]);
  });

  test("a manifest that disagrees with the pins keeps the normal backoff", async () => {
    const settings = {
      recordingSpeakersBinaryPath: await binary(),
      // A mirror serving some other manifest: nothing large is downloaded.
      recordingSpeakerModelsArtifact: `registry.test/org/models@sha256:${"0".repeat(64)}`,
      recordingSpeakerModelsCacheDir: join(directory, "cache"),
    };
    const registry = fakeRegistry();
    const delays: number[] = [];
    const provisioner = startSpeakerModelsProvisioner({
      role: "control",
      settings,
      observability: observability(),
      fetch: registry.fetch,
      files: FILES,
      random: () => 1,
      initialBackoffMs: 1_000,
      maxBackoffMs: 8_000,
      mismatchBackoffMs: 3_600_000,
      sleep: async (ms) => {
        delays.push(ms);
        if (delays.length === 5) void provisioner.close();
      },
    })!;
    await provisioner.done;
    expect(delays).toEqual([1_000, 2_000, 4_000, 8_000, 8_000]);
    expect(registry.seen.some((hit) => hit.url.includes("/blobs/"))).toBe(false);
  });

  test("an invalid reference is reported once and never fetched", async () => {
    const settings = {
      recordingSpeakersBinaryPath: await binary(),
      recordingSpeakerModelsArtifact: "ghcr.io/cloudgeni-ai/opengeni-speaker-models:latest",
    };
    expect(speakerModelsPlan("control", settings)).toMatchObject({
      fetch: false,
      reason: "invalid_reference",
    });
    const registry = fakeRegistry();
    const metrics = observability();
    expect(
      startSpeakerModelsProvisioner({
        role: "control",
        settings,
        observability: metrics,
        fetch: registry.fetch,
      }),
    ).toBeNull();
    expect(registry.seen).toEqual([]);
    expect(metrics.events.filter((event) => event.kind === "warn")).toHaveLength(1);
    // Config stays lenient: a typo never stops other services from booting.
    expect(
      getSettings({
        OPENGENI_RECORDING_SPEAKER_MODELS_ARTIFACT:
          "ghcr.io/cloudgeni-ai/opengeni-speaker-models:latest",
      }).recordingSpeakerModelsArtifact,
    ).toBe("ghcr.io/cloudgeni-ai/opengeni-speaker-models:latest");
  });

  test("keeps the default cache private and trusts a configured one", async () => {
    const settings = {
      recordingSpeakersBinaryPath: await binary(),
      recordingSpeakerModelsArtifact: REFERENCE,
    };
    expect(speakerModelsPlan("control", settings)).toEqual({
      fetch: true,
      reference: REFERENCE,
      cacheRoot: join(tmpdir(), "opengeni-speaker-models"),
      privateRoot: true,
    });
    expect(
      speakerModelsPlan("control", {
        ...settings,
        recordingSpeakerModelsCacheDir: join(directory, "cache"),
      }),
    ).toMatchObject({ cacheRoot: join(directory, "cache"), privateRoot: false });
  });

  test("a running worker keeps marking its copy, so a worker sharing the cache never prunes it", async () => {
    const cacheRoot = join(directory, "cache");
    const provisioner = startSpeakerModelsProvisioner({
      role: "control",
      settings: {
        recordingSpeakersBinaryPath: await binary(),
        recordingSpeakerModelsArtifact: REFERENCE,
        recordingSpeakerModelsCacheDir: cacheRoot,
      },
      observability: observability(),
      fetch: fakeRegistry().fetch,
      files: FILES,
      inUseIntervalMs: 20,
    })!;
    await provisioner.done;
    const dir = join(cacheRoot, REFERENCE.split("@sha256:")[1]!);
    // Long after it started, as if the pod had run for two days.
    const stale = new Date(Date.now() - 2 * 24 * 60 * 60 * 1_000);
    await utimes(dir, stale, stale);
    await Bun.sleep(100);
    expect(Date.now() - statSync(dir).mtimeMs).toBeLessThan(60_000);
    // Stopped, it no longer marks the copy.
    await provisioner.close();
    await utimes(dir, stale, stale);
    await Bun.sleep(100);
    expect(statSync(dir).mtimeMs).toBe(stale.getTime());
  });
});

describe("the speaker models cache", () => {
  const finalName = REFERENCE.split("@sha256:")[1]!;

  test("hashes a copy left in the cache again and refetches one whose bytes changed", async () => {
    const cacheRoot = join(directory, "cache");
    const registry = fakeRegistry();
    const dir = await fetchSpeakerModels({
      reference: REFERENCE,
      cacheRoot,
      files: FILES,
      fetch: registry.fetch,
    });
    // Same size, different bytes.
    await chmod(join(dir, "embedding.onnx"), 0o644);
    await writeFile(join(dir, "embedding.onnx"), "EMBEDDING model bytes");
    const again = fakeRegistry();
    expect(
      await fetchSpeakerModels({
        reference: REFERENCE,
        cacheRoot,
        files: FILES,
        fetch: again.fetch,
      }),
    ).toBe(dir);
    expect(again.seen.length).toBeGreaterThan(0);
    expect(readFileSync(join(dir, "embedding.onnx"), "utf8")).toBe("embedding model bytes");
    expect(readdirSync(cacheRoot)).toEqual([finalName]);
  });

  test("replaces an incomplete copy in the way instead of failing forever", async () => {
    const cacheRoot = join(directory, "cache");
    await mkdir(join(cacheRoot, finalName), { recursive: true });
    await writeFile(join(cacheRoot, finalName, "sortformer.onnx"), "partial");
    const registry = fakeRegistry();
    const dir = await fetchSpeakerModels({
      reference: REFERENCE,
      cacheRoot,
      files: FILES,
      fetch: registry.fetch,
    });
    for (const file of FILES) expect(readFileSync(join(dir, file.name), "utf8")).toBe(file.content);
    expect(readdirSync(cacheRoot)).toEqual([finalName]);
  });

  test("removes other digests' copies once no worker has started with them for a day", async () => {
    const cacheRoot = join(directory, "cache");
    const day = 24 * 60 * 60 * 1_000;
    const copy = async (name: string, ageMs: number) => {
      await mkdir(join(cacheRoot, name), { recursive: true });
      await writeFile(join(cacheRoot, name, "alignment.onnx"), "old bytes");
      const when = new Date(Date.now() - ageMs);
      await utimes(join(cacheRoot, name), when, when);
    };
    const old = "a".repeat(64);
    const recent = "b".repeat(64);
    await copy(old, day + 60_000);
    await copy(recent, day - 60_000);
    // Not a digest copy: never touched.
    await copy("operator-notes", 10 * day);
    const dir = await fetchSpeakerModels({
      reference: REFERENCE,
      cacheRoot,
      files: FILES,
      fetch: fakeRegistry().fetch,
    });
    expect(readdirSync(cacheRoot).toSorted()).toEqual(
      [finalName, recent, "operator-notes"].toSorted(),
    );
    // The copy in use is marked used each time a worker starts with it.
    const stale = new Date(Date.now() - 2 * day);
    await utimes(dir, stale, stale);
    await fetchSpeakerModels({
      reference: REFERENCE,
      cacheRoot,
      files: FILES,
      fetch: fakeRegistry().fetch,
    });
    expect(Date.now() - statSync(dir).mtimeMs).toBeLessThan(60_000);
  });

  test("an aborted download leaves no staging directory behind", async () => {
    const cacheRoot = join(directory, "cache");
    const registry = fakeRegistry();
    const controller = new AbortController();
    const aborting: FetchLike = async (input, init) => {
      if (input.startsWith("https://blobs.test/")) {
        controller.abort();
        throw new DOMException("aborted", "AbortError");
      }
      return registry.fetch(input, init);
    };
    const error = await fetchSpeakerModels({
      reference: REFERENCE,
      cacheRoot,
      files: FILES,
      fetch: aborting,
      signal: controller.signal,
    }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(DOMException);
    expect(readdirSync(cacheRoot)).toEqual([]);
  });

  test("a private cache is created 0700 and refused when others can write to it", async () => {
    const cacheRoot = join(directory, "private");
    const dir = await fetchSpeakerModels({
      reference: REFERENCE,
      cacheRoot,
      privateRoot: true,
      files: FILES,
      fetch: fakeRegistry().fetch,
    });
    expect(statSync(cacheRoot).mode & 0o777).toBe(0o700);
    expect(readFileSync(join(dir, FILES[0]!.name), "utf8")).toBe(FILES[0]!.content);

    const shared = join(directory, "shared");
    await mkdir(shared);
    await chmod(shared, 0o777);
    const registry = fakeRegistry();
    await expect(
      fetchSpeakerModels({
        reference: REFERENCE,
        cacheRoot: shared,
        privateRoot: true,
        files: FILES,
        fetch: registry.fetch,
      }),
    ).rejects.toThrow("not a directory only this user can write to");
    // A symlink planted at the default path is refused too.
    const link = join(directory, "link");
    await symlink(cacheRoot, link);
    await expect(
      fetchSpeakerModels({
        reference: REFERENCE,
        cacheRoot: link,
        privateRoot: true,
        files: FILES,
        fetch: registry.fetch,
      }),
    ).rejects.toThrow("not a directory only this user can write to");
    expect(registry.seen).toEqual([]);
  });

  test("recordings pick up a copy fetched after they first found none", async () => {
    let built = 0;
    let available = false;
    const lookup = memoizeWhenAvailable((settings: { id: number }) => {
      built += 1;
      return available ? { settings } : null;
    });
    const settings = { id: 1 };
    expect(lookup(settings)).toBeNull();
    expect(lookup(settings)).toBeNull();
    available = true;
    const ready = lookup(settings);
    expect(ready).toEqual({ settings });
    expect(lookup(settings)).toBe(ready);
    expect(built).toBe(3);
    // New settings build again.
    expect(lookup({ id: 2 })).not.toBe(ready);
  });
});
