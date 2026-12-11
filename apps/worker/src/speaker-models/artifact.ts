// The pinned speaker models (docs/recordings.md) as one OCI artifact: one
// layer per file under `/opt/opengeni/speakers/models`, addressed by the
// manifest digest. The release workflows publish it (scripts/publish-speaker-models.ts)
// and a control worker whose image has no baked copy fetches it (./fetch.ts).
// The file digests below are the trust anchor: a fetched file is used only
// when its bytes hash to the pinned value, whatever registry served it.
// docker/opengeni.Dockerfile bakes the same bytes; a contract test keeps the
// two in step.

import { createHash } from "node:crypto";

export type SpeakerModelSource =
  | { kind: "file"; url: string; sha256: string }
  /** A member of a pinned `.tar.bz2`, extracted at publish time. */
  | { kind: "tar.bz2"; url: string; sha256: string; member: string };

export type SpeakerModelFile = {
  /** The file name in the models directory, and the layer's title. */
  name: string;
  sha256: string;
  size: number;
  source: SpeakerModelSource;
};

// Telling speakers apart: NVIDIA's Nemotron 3 Diarization (a Streaming
// Sortformer for up to eight speakers, OpenMDW-1.1) as an fp32 ONNX export of
// one streaming step, with its mel filterbank and learned silence embedding.
// Its LICENSE and README (the notices of origin) travel with it, as the
// license asks. The voice vectors that recognise people across recordings
// stay on `embedding.onnx`.
const SORTFORMER_BASE =
  "https://huggingface.co/beshkenadze/nemotron-3-diarization-onnx/resolve/1e1e5e2993f9e9558c10a8a72337c769f0ec0516";
// Commit-pinned: upstream re-uploaded the GitHub release asset with new bytes.
const EMBEDDING_URL =
  "https://huggingface.co/csukuangfj/speaker-embedding-models/resolve/0743f301363dec56491a490f6d6cbc9d67f9a3bf/3dspeaker_speech_campplus_sv_zh_en_16k-common_advanced.onnx";
const EMBEDDING_LICENSE_URL =
  "https://raw.githubusercontent.com/modelscope/3D-Speaker/065629c313eaf1a01c65c640c46d77e61e9607b4/LICENSE";
const ALIGNMENT_BASE =
  "https://huggingface.co/csukuangfj/sherpa-onnx-omnilingual-asr-1600-languages-300M-ctc-int8-2025-11-12/resolve/6abf1ece20cd2308bdb7d13cd78ec1c44fa4c094";

export const SPEAKER_MODEL_FILES: readonly SpeakerModelFile[] = [
  {
    name: "sortformer.onnx",
    sha256: "1490147a4e20033b821013c8a65056a6876e070ce37cbe4edcbddb753f3f3136",
    size: 400_470_670,
    source: {
      kind: "file",
      url: `${SORTFORMER_BASE}/nemotron3_step.onnx`,
      sha256: "1490147a4e20033b821013c8a65056a6876e070ce37cbe4edcbddb753f3f3136",
    },
  },
  {
    name: "sortformer-mel-filterbank.f32",
    sha256: "f5608e00763a20a191022fbb00a43346db5f1ec06828a97a6f4157f7d02b76c8",
    size: 131_584,
    source: {
      kind: "file",
      url: `${SORTFORMER_BASE}/mel_filterbank.f32`,
      sha256: "f5608e00763a20a191022fbb00a43346db5f1ec06828a97a6f4157f7d02b76c8",
    },
  },
  {
    name: "sortformer-silence.f32",
    sha256: "d4417b3c0eabdf7c47032fac2b5b5a7ee83d819a6ddda8fd8eaf74e2b5cc4ac7",
    size: 2_048,
    source: {
      kind: "file",
      url: `${SORTFORMER_BASE}/learnable_sil_emb.f32`,
      sha256: "d4417b3c0eabdf7c47032fac2b5b5a7ee83d819a6ddda8fd8eaf74e2b5cc4ac7",
    },
  },
  {
    name: "sortformer-LICENSE",
    sha256: "be21b29b1c69af5b4a4e60a6bd7bc933eec374e52be29d1ebb9e6a17a6588491",
    size: 2_629,
    source: {
      kind: "file",
      url: `${SORTFORMER_BASE}/LICENSE`,
      sha256: "be21b29b1c69af5b4a4e60a6bd7bc933eec374e52be29d1ebb9e6a17a6588491",
    },
  },
  {
    name: "sortformer-README.md",
    sha256: "33eb2b08c772f4aed0a4be19208e9778b636691c78b3b8eb8217d4350de6c37f",
    size: 4_964,
    source: {
      kind: "file",
      url: `${SORTFORMER_BASE}/README.md`,
      sha256: "33eb2b08c772f4aed0a4be19208e9778b636691c78b3b8eb8217d4350de6c37f",
    },
  },
  {
    name: "embedding.onnx",
    sha256: "aa3cfc16963a10586a9393f5035d6d6b57e98d358b347f80c2a30bf4f00ceba2",
    size: 28_281_164,
    source: {
      kind: "file",
      url: EMBEDDING_URL,
      sha256: "aa3cfc16963a10586a9393f5035d6d6b57e98d358b347f80c2a30bf4f00ceba2",
    },
  },
  {
    name: "embedding-LICENSE",
    sha256: "c71d239df91726fc519c6eb72d318ec65820627232b2f796219e87dcf35d0ab4",
    size: 11_357,
    source: {
      kind: "file",
      url: EMBEDDING_LICENSE_URL,
      sha256: "c71d239df91726fc519c6eb72d318ec65820627232b2f796219e87dcf35d0ab4",
    },
  },
  {
    name: "alignment.onnx",
    sha256: "e7c4e54ee4c4c47829cc6667d5d00ed8ea7bef1dcfeef0fce766f77752a2726c",
    size: 365_352_120,
    source: {
      kind: "file",
      url: `${ALIGNMENT_BASE}/model.int8.onnx`,
      sha256: "e7c4e54ee4c4c47829cc6667d5d00ed8ea7bef1dcfeef0fce766f77752a2726c",
    },
  },
  {
    name: "alignment-tokens.txt",
    sha256: "a7a044c52cb29cbe8b0dc1953e92cefd4ca16b0ed968177b6beab21f9a7d0b31",
    size: 86_423,
    source: {
      kind: "file",
      url: `${ALIGNMENT_BASE}/tokens.txt`,
      sha256: "a7a044c52cb29cbe8b0dc1953e92cefd4ca16b0ed968177b6beab21f9a7d0b31",
    },
  },
  {
    name: "alignment-LICENSE",
    sha256: "a70a523bafbb595c2844104feb313d204904dac91c3d186c05f22a10a71c7a94",
    size: 581,
    source: {
      kind: "file",
      url: `${ALIGNMENT_BASE}/LICENSE`,
      sha256: "a70a523bafbb595c2844104feb313d204904dac91c3d186c05f22a10a71c7a94",
    },
  },
];

/** The ghcr repository the release workflows publish to. */
export const SPEAKER_MODELS_REPOSITORY = "ghcr.io/cloudgeni-ai/opengeni-speaker-models";
export const SPEAKER_MODELS_ARTIFACT_TYPE = "application/vnd.opengeni.speaker-models.v1";
export const OCI_MANIFEST_MEDIA_TYPE = "application/vnd.oci.image.manifest.v1+json";
export const SPEAKER_MODEL_LAYER_MEDIA_TYPE = "application/octet-stream";
const OCI_TITLE_ANNOTATION = "org.opencontainers.image.title";
export const OCI_EMPTY_CONFIG = {
  mediaType: "application/vnd.oci.empty.v1+json",
  digest: "sha256:44136fa355b3678a1146ad16f7e8649e94fb4fc21fe77e8310c060f61caaff8a",
  size: 2,
  data: "e30=",
} as const;
/** The empty config blob's bytes (`{}`). */
export const OCI_EMPTY_CONFIG_BYTES = "{}";

/**
 * The manifest's exact bytes. Built here, not by a push tool, so the digest
 * is reproducible: no timestamps, fixed key and layer order.
 */
export function speakerModelsManifestBytes(
  files: readonly SpeakerModelFile[] = SPEAKER_MODEL_FILES,
): string {
  return JSON.stringify({
    schemaVersion: 2,
    mediaType: OCI_MANIFEST_MEDIA_TYPE,
    artifactType: SPEAKER_MODELS_ARTIFACT_TYPE,
    config: OCI_EMPTY_CONFIG,
    layers: files.map((file) => ({
      mediaType: SPEAKER_MODEL_LAYER_MEDIA_TYPE,
      digest: `sha256:${file.sha256}`,
      size: file.size,
      annotations: { [OCI_TITLE_ANNOTATION]: file.name },
    })),
    annotations: {
      "org.opencontainers.image.source": "https://github.com/Cloudgeni-ai/opengeni",
      "org.opencontainers.image.description":
        "Opengeni recording speaker models: NVIDIA Nemotron 3 Diarization (Streaming Sortformer, fp32 ONNX), 3D-Speaker CAM++ and Omnilingual ASR CTC 300M int8 as exported by sherpa-onnx.",
      "org.opencontainers.image.licenses": "OpenMDW-1.1 AND Apache-2.0",
    },
  });
}

export function sha256Hex(bytes: string | Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/**
 * The pinned manifest digest. Equal to `sha256(speakerModelsManifestBytes())`
 * (checked by test); repeated as a literal so a changed file list cannot
 * silently move the reference deployments use.
 */
export const SPEAKER_MODELS_MANIFEST_DIGEST =
  "sha256:0287043cbcf213230746edea7400052d68a2568f8c73eb065e1ba43c5b284134";

/** `<registry>/<repository>@sha256:<manifest digest>`: the default `OPENGENI_RECORDING_SPEAKER_MODELS_ARTIFACT`. */
export const SPEAKER_MODELS_ARTIFACT_REFERENCE = `${SPEAKER_MODELS_REPOSITORY}@${SPEAKER_MODELS_MANIFEST_DIGEST}`;

export type OciDigestReference = { registry: string; repository: string; digest: string };

const REFERENCE_PATTERN =
  /^([a-z0-9]+(?:[.-][a-z0-9]+)*(?::[0-9]{1,5})?)\/([a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*(?:\/[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*)*)@(sha256:[0-9a-f]{64})$/;

/** Parse `registry/repository@sha256:<hex>`; tags are rejected so the bytes are fixed. */
export function parseOciDigestReference(reference: string): OciDigestReference {
  const match = REFERENCE_PATTERN.exec(reference.trim());
  if (!match) {
    throw new Error(
      `speaker models artifact must be <registry>/<repository>@sha256:<64 hex>, got ${JSON.stringify(reference)}`,
    );
  }
  return { registry: match[1]!, repository: match[2]!, digest: match[3]! };
}
