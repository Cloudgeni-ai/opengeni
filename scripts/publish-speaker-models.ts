#!/usr/bin/env bun
// Stage the pinned speaker models for the release workflows'
// publish-speaker-models job (.github/workflows/publish-speaker-models.yml),
// which pushes them to ghcr by digest with oras.
//
//   reference              print repository=, digest=, tag= lines for $GITHUB_OUTPUT
//   stage <dir>            download every pinned source, verify it, and write the
//                          layer files, config.json and manifest.json into <dir>
//   check-anonymous [ref]  fetch the manifest without credentials, as a worker does
//   check-fetch [ref]      download and verify every file without credentials, as a
//                          worker does, into a temporary directory removed after

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, open, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  OCI_EMPTY_CONFIG_BYTES,
  sha256Hex,
  SPEAKER_MODEL_FILES,
  SPEAKER_MODELS_ARTIFACT_REFERENCE,
  SPEAKER_MODELS_MANIFEST_DIGEST,
  SPEAKER_MODELS_REPOSITORY,
  speakerModelsManifestBytes,
  type SpeakerModelFile,
} from "../apps/worker/src/speaker-models/artifact";
import {
  fetchSpeakerModels,
  fetchSpeakerModelsManifest,
} from "../apps/worker/src/speaker-models/fetch";

/** The tag that keeps the digest from looking untagged in ghcr; workers never read it. */
export function speakerModelsTag(digest: string = SPEAKER_MODELS_MANIFEST_DIGEST): string {
  return `models-${digest.slice("sha256:".length, "sha256:".length + 12)}`;
}

export function referenceOutputs(): string {
  const manifestDigest = `sha256:${sha256Hex(speakerModelsManifestBytes())}`;
  if (manifestDigest !== SPEAKER_MODELS_MANIFEST_DIGEST) {
    throw new Error(
      `the speaker models manifest hashes to ${manifestDigest}, but ${SPEAKER_MODELS_MANIFEST_DIGEST} is pinned`,
    );
  }
  return [
    `repository=${SPEAKER_MODELS_REPOSITORY}`,
    `digest=${SPEAKER_MODELS_MANIFEST_DIGEST}`,
    `tag=${speakerModelsTag()}`,
    "",
  ].join("\n");
}

async function download(url: string, path: string, sha256: string): Promise<void> {
  const response = await fetch(url, { redirect: "follow" });
  if (!response.ok || !response.body)
    throw new Error(`GET ${url} returned HTTP ${response.status}`);
  const hash = createHash("sha256");
  const handle = await open(path, "w", 0o644);
  try {
    for await (const chunk of response.body) {
      hash.update(chunk);
      await handle.write(chunk);
    }
  } finally {
    await handle.close();
  }
  const actual = hash.digest("hex");
  if (actual !== sha256) throw new Error(`${url} hashes to ${actual}, expected ${sha256}`);
}

async function verifyFile(path: string, file: SpeakerModelFile): Promise<void> {
  const info = await stat(path);
  const actual = sha256Hex(await readFile(path));
  if (info.size !== file.size || actual !== file.sha256) {
    throw new Error(
      `${file.name} is sha256:${actual} (${info.size} bytes), expected sha256:${file.sha256} (${file.size} bytes)`,
    );
  }
}

export async function stage(dir: string): Promise<void> {
  await mkdir(dir, { recursive: true });
  const scratch = await mkdtemp(join(tmpdir(), "speaker-models-sources-"));
  try {
    const archives = new Map<string, string>();
    for (const file of SPEAKER_MODEL_FILES) {
      const target = join(dir, file.name);
      if (file.source.kind === "file") {
        await download(file.source.url, target, file.source.sha256);
      } else {
        let extracted = archives.get(file.source.url);
        if (!extracted) {
          const archive = join(scratch, `archive-${archives.size}.tar.bz2`);
          await download(file.source.url, archive, file.source.sha256);
          extracted = join(scratch, `archive-${archives.size}`);
          await mkdir(extracted);
          const tar = spawnSync("tar", ["-xjf", archive, "-C", extracted], { stdio: "inherit" });
          if (tar.status !== 0) throw new Error(`extracting ${file.source.url} failed`);
          archives.set(file.source.url, extracted);
        }
        await writeFile(target, await readFile(join(extracted, file.source.member)));
      }
      await verifyFile(target, file);
    }
    await writeFile(join(dir, "config.json"), OCI_EMPTY_CONFIG_BYTES);
    await writeFile(join(dir, "manifest.json"), speakerModelsManifestBytes());
    referenceOutputs();
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  const [command, argument] = process.argv.slice(2);
  if (command === "reference") {
    process.stdout.write(referenceOutputs());
  } else if (command === "stage" && argument) {
    await stage(resolve(argument));
    console.error(`staged ${SPEAKER_MODELS_ARTIFACT_REFERENCE} in ${argument}`);
  } else if (command === "check-anonymous") {
    const reference = argument ?? SPEAKER_MODELS_ARTIFACT_REFERENCE;
    await fetchSpeakerModelsManifest({ reference });
    console.error(`${reference} is readable without credentials`);
  } else if (command === "check-fetch") {
    const reference = argument ?? SPEAKER_MODELS_ARTIFACT_REFERENCE;
    const cacheRoot = await mkdtemp(join(tmpdir(), "speaker-models-check-"));
    try {
      const startedAt = Date.now();
      await fetchSpeakerModels({ reference, cacheRoot });
      console.error(
        `${reference} downloaded and verified without credentials in ${Date.now() - startedAt} ms`,
      );
    } finally {
      await rm(cacheRoot, { recursive: true, force: true });
    }
  } else {
    console.error(
      "usage: publish-speaker-models.ts reference | stage <dir> | check-anonymous [reference] | check-fetch [reference]",
    );
    process.exit(2);
  }
}
