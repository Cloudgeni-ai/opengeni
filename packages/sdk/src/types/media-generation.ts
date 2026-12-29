import type { RetainedArtifactReference } from "./artifacts";
import type { FeatureUnavailableReason } from "./organization-policies";

export type GeneratedImageReceipt = {
  type: "generated_image";
  artifact: RetainedArtifactReference;
  sandboxPath: string;
  /** Set when the image could not be copied to `sandboxPath`: how to get the file instead. */
  notice?: string;
};

export type VideoGenerationSourceMode =
  | "text"
  | "first_frame"
  | "first_and_last_frames"
  | "image_reference"
  | "video_reference";

export type VideoGenerationResolution = "480p" | "720p";

export type VideoGenerationAspectRatio =
  | "16:9"
  | "4:3"
  | "1:1"
  | "3:4"
  | "9:16"
  | "21:9"
  | "adaptive";

export type VideoGenerationModelCapability = {
  modelId: string;
  label: string;
  providerLabel: string;
  sourceModes: VideoGenerationSourceMode[];
  resolutions: VideoGenerationResolution[];
  aspectRatios: VideoGenerationAspectRatio[];
  duration: {
    minSeconds: number;
    maxSeconds: number;
    stepSeconds: number;
  };
  supportsAudio: boolean;
};

export type VideoGenerationCapabilities = {
  schemaVersion: 1;
  capabilityRevision: string;
  defaultModelId: string;
  models: VideoGenerationModelCapability[];
};

export type VideoGenerationPolicy = {
  schemaVersion: 1;
  revision: number;
  fundingSource: VideoGenerationFundingSource;
  enabledModelIds: string[];
  defaultModelId: string | null;
};

export type UpdateVideoGenerationPolicyRequest = {
  expectedRevision: number;
  fundingSource: VideoGenerationFundingSource;
  enabledModelIds: string[];
  defaultModelId: string | null;
};

export type VideoGenerationFundingSource =
  | "opengeni_credits"
  | "workspace_gateway"
  | "supergrok_subscription";

export type VideoGenerationFundingOption = {
  source: VideoGenerationFundingSource;
  label: string;
  description: string;
  available: boolean;
  unavailableReason: string | null;
  /** `region_restricted` when EU-only inference switched this source off. */
  unavailableCode?: FeatureUnavailableReason | undefined;
};

export type WorkspaceVideoGenerationSettings = {
  schemaVersion: 1;
  policy: VideoGenerationPolicy;
  fundingOptions: VideoGenerationFundingOption[];
  availableModels: VideoGenerationModelCapability[];
  capabilities: VideoGenerationCapabilities | null;
};

export type GeneratedVideoFacts = {
  durationSeconds: number;
  width: number;
  height: number;
  fps: number;
  hasAudio: boolean;
  videoCodec: "h264";
  audioCodec: "aac" | null;
};

export type GeneratedVideoReceipt = {
  type: "generated_video";
  schemaVersion: 1;
  operationId: string;
  artifact: RetainedArtifactReference;
  video: GeneratedVideoFacts;
  sandboxPath: string;
};

export type VideoGenerationTerminalFailureStatus =
  | "provider_failed"
  | "retention_failed"
  | "cancelled_before_submit"
  | "outcome_unknown";

export type MediaGenerationResult =
  | {
      type: "media_generation_result";
      schemaVersion: 1;
      status: "ready";
      operationId: string;
      receipt: GeneratedVideoReceipt;
    }
  | {
      type: "media_generation_result";
      schemaVersion: 1;
      status: VideoGenerationTerminalFailureStatus;
      operationId: string;
      boundedPublicReason: string;
    };

export type VideoGenerationPublicStatus =
  | "preparing"
  | "prepared"
  | "accepted"
  | "provider_started"
  | "retaining"
  | "completed"
  | VideoGenerationTerminalFailureStatus;

export type VideoGenerationOperationSummary = {
  schemaVersion: 1;
  operationId: string;
  modelId: string;
  status: VideoGenerationPublicStatus;
  createdAt: string;
  updatedAt: string;
  terminal: MediaGenerationResult | null;
};

/** Ephemeral source minted for native browser playback; never persist the URL. */
export type VideoArtifactPlaybackSource = {
  schemaVersion: 1;
  artifactId: string;
  url: string;
  expiresAt: string;
  contentType: "video/mp4";
  sizeBytes: number;
  sha256: string;
  acceptRanges: "bytes";
};
