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

const SEGMENTATION_ARCHIVE =
  "https://github.com/k2-fsa/sherpa-onnx/releases/download/speaker-segmentation-models/sherpa-onnx-pyannote-segmentation-3-0.tar.bz2";
const SEGMENTATION_ARCHIVE_SHA256 =
  "24615ee884c897d9d2ba09bb4d30da6bb1b15e685065962db5b02e76e4996488";
// Commit-pinned: upstream re-uploaded the GitHub release asset with new bytes.
const EMBEDDING_URL =
  "https://huggingface.co/csukuangfj/speaker-embedding-models/resolve/0743f301363dec56491a490f6d6cbc9d67f9a3bf/3dspeaker_speech_campplus_sv_zh_en_16k-common_advanced.onnx";
const EMBEDDING_LICENSE_URL =
  "https://raw.githubusercontent.com/modelscope/3D-Speaker/065629c313eaf1a01c65c640c46d77e61e9607b4/LICENSE";
const ALIGNMENT_BASE =
  "https://huggingface.co/csukuangfj/sherpa-onnx-omnilingual-asr-1600-languages-300M-ctc-int8-2025-11-12/resolve/6abf1ece20cd2308bdb7d13cd78ec1c44fa4c094";
// Telling speakers apart: WeSpeaker ResNet34-LM (VoxCeleb, CC-BY-4.0) with
// the PLDA trained for it by BUT Speech@FIT, as pyannote community-1 ships
// them, for VBx clustering. The voice vectors that recognise people across
// recordings stay on `embedding.onnx`.
const DIARIZATION_EMBEDDING_URL =
  "https://huggingface.co/csukuangfj/speaker-embedding-models/resolve/7829dca2f727a909e19d85983779c16db91a8f98/wespeaker_en_voxceleb_resnet34_LM.onnx";
const DIARIZATION_EMBEDDING_LICENSE_URL =
  "https://raw.githubusercontent.com/wenet-e2e/wespeaker/9fecd6cb4f47475d01761d87c826298dff4ef18c/docs/pretrained.md";
const PLDA_BASE =
  "https://huggingface.co/pyannote-community/speaker-diarization-community-1/resolve/8a527374977391da736e0daaef26855d949d9685";

export const SPEAKER_MODEL_FILES: readonly SpeakerModelFile[] = [
  {
    name: "segmentation.onnx",
    sha256: "220ad67ca923bef2fa91f2390c786097bf305bceb5e261d4af67b38e938e1079",
    size: 5_992_913,
    source: {
      kind: "tar.bz2",
      url: SEGMENTATION_ARCHIVE,
      sha256: SEGMENTATION_ARCHIVE_SHA256,
      member: "sherpa-onnx-pyannote-segmentation-3-0/model.onnx",
    },
  },
  {
    name: "segmentation-LICENSE",
    sha256: "14d7016ad68e7394d6e6b78d96cc2ae431c905287b89674cfdf021e79e62b8ba",
    size: 1_061,
    source: {
      kind: "tar.bz2",
      url: SEGMENTATION_ARCHIVE,
      sha256: SEGMENTATION_ARCHIVE_SHA256,
      member: "sherpa-onnx-pyannote-segmentation-3-0/LICENSE",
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
    name: "diarization-embedding.onnx",
    sha256: "ce2c5db3fb2c438f1d58de35577c951bc27ea0d41ef74968de4a480a1a59e39b",
    size: 26_530_589,
    source: {
      kind: "file",
      url: DIARIZATION_EMBEDDING_URL,
      sha256: "ce2c5db3fb2c438f1d58de35577c951bc27ea0d41ef74968de4a480a1a59e39b",
    },
  },
  {
    name: "diarization-embedding-LICENSE",
    sha256: "34a46fc9faeb6a5c8204c840a06b1ca94fc5ac3c52d5460f5bd6c1bf9aa701cf",
    size: 13_382,
    source: {
      kind: "file",
      url: DIARIZATION_EMBEDDING_LICENSE_URL,
      sha256: "34a46fc9faeb6a5c8204c840a06b1ca94fc5ac3c52d5460f5bd6c1bf9aa701cf",
    },
  },
  {
    name: "xvec_transform.npz",
    sha256: "325f1ce8e48f7e55e9c8aa47e05d2766b7c48c4b25b8de8dd751e7a4cc5fbe8f",
    size: 134_376,
    source: {
      kind: "file",
      url: `${PLDA_BASE}/plda/xvec_transform.npz`,
      sha256: "325f1ce8e48f7e55e9c8aa47e05d2766b7c48c4b25b8de8dd751e7a4cc5fbe8f",
    },
  },
  {
    name: "plda.npz",
    sha256: "9b77bcd840692710dd3496f62ecfeed8d8e5f002fd991b785079b244eab7d255",
    size: 133_852,
    source: {
      kind: "file",
      url: `${PLDA_BASE}/plda/plda.npz`,
      sha256: "9b77bcd840692710dd3496f62ecfeed8d8e5f002fd991b785079b244eab7d255",
    },
  },
  {
    name: "plda-LICENSE",
    sha256: "2db91f9265bd81f1653ff088b5bff22bf6aebebea03328513af65501643f8a31",
    size: 9_978,
    source: {
      kind: "file",
      url: `${PLDA_BASE}/README.md`,
      sha256: "2db91f9265bd81f1653ff088b5bff22bf6aebebea03328513af65501643f8a31",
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
        "Opengeni recording speaker models: pyannote segmentation 3.0, 3D-Speaker CAM++, WeSpeaker ResNet34-LM with its VBx PLDA, and Omnilingual ASR CTC 300M int8, as exported by sherpa-onnx.",
      "org.opencontainers.image.licenses": "MIT AND Apache-2.0 AND CC-BY-4.0",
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
  "sha256:d189f43ead668a08e7ad4121ed4ef55194a0436430247030f6349140bce798c7";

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
