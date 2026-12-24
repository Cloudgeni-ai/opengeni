import type {
  UpdateVideoGenerationPolicyRequest,
  VideoArtifactPlaybackSource,
  VideoGenerationOperationSummary,
  VideoGenerationPolicy,
  WorkspaceVideoGenerationSettings,
} from "../types";
import { assertSafeVideoArtifactPlaybackSource } from "./downloads";
import { MachinesApi } from "./machines";
import type { OpenGeniRequestOptions } from "./options";

/** Video generation settings, policy and operations. @internal */
export class MediaGenerationApi extends MachinesApi {
  /** Read the effective workspace policy and executable Seedance capabilities. */
  async getVideoGenerationSettings(
    workspaceId: string,
    options: OpenGeniRequestOptions = {},
  ): Promise<WorkspaceVideoGenerationSettings> {
    return await this.requestJson<WorkspaceVideoGenerationSettings>(
      "GET",
      `/v1/workspaces/${workspaceId}/video-generation`,
      undefined,
      {},
      options,
    );
  }

  /** Replace the enabled video models/default under optimistic policy revision control. */
  async updateVideoGenerationPolicy(
    workspaceId: string,
    request: UpdateVideoGenerationPolicyRequest,
    options: OpenGeniRequestOptions = {},
  ): Promise<VideoGenerationPolicy> {
    return await this.requestJson<VideoGenerationPolicy>(
      "PUT",
      `/v1/workspaces/${workspaceId}/video-generation/policy`,
      request,
      {},
      options,
    );
  }

  /** Read durable progress for one accepted video generation operation. */
  async getVideoGenerationOperation(
    workspaceId: string,
    operationId: string,
    options: OpenGeniRequestOptions = {},
  ): Promise<VideoGenerationOperationSummary> {
    return await this.requestJson<VideoGenerationOperationSummary>(
      "GET",
      `/v1/workspaces/${workspaceId}/video-generation/operations/${operationId}`,
      undefined,
      {},
      options,
    );
  }

  /** Mint a short-lived zero-copy URL for native Range-based video playback. */
  async createVideoArtifactPlaybackSource(
    workspaceId: string,
    artifactId: string,
    options: OpenGeniRequestOptions = {},
  ): Promise<VideoArtifactPlaybackSource> {
    const source = await this.requestJson<VideoArtifactPlaybackSource>(
      "POST",
      `/v1/workspaces/${workspaceId}/artifacts/${artifactId}/playback-source`,
      undefined,
      {},
      options,
    );
    assertSafeVideoArtifactPlaybackSource(source, artifactId);
    return source;
  }
}
