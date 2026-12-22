import type { ComputerNativeCallRequest, ComputerNativeReceipt } from "@opengeni/contracts";
import { sha256Hex } from "@opengeni/contracts/values";
import {
  type ComputerActionReceipt,
  type ComputerActionRequest,
  type ComputerClipboard,
  type ComputerFrame,
  type ComputerObservation,
  type ComputerScreenshotOptions,
  type ComputerSession,
  type ComputerSessionAttachment,
  type ComputerSessionAttachmentRequest,
  type ComputerSessionHeartbeatResponse,
  type ComputerSessionInputPosture,
  type ComputerSessionLifecycleRequest,
  type ComputerSessionListResponse,
  type ComputerSessionMutationResponse,
  type ComputerTargetListResponse,
  type CreateComputerSessionRequest,
  decodeComputerFrameMetadataHeader,
} from "../interaction";
import { invalidApiResponseError } from "../read-retry";
import { CompanyProfileApi } from "./company-profile";
import { readBoundedResponseBytes } from "./downloads";
import type { OpenGeniRequestOptions } from "./options";
import { type InteractionSessionListOptions, interactionSessionListQuery } from "./requests";
import { cancelResponseBody } from "./responses";

/** Computer sessions: targets, observation, actions and the clipboard. @internal */
export class ComputersApi extends CompanyProfileApi {
  /** Workspace-wide ComputerSession inventory. Associations express
   * relevance, not access; peer sessions intentionally remain discoverable. */
  async listComputerSessions(
    workspaceId: string,
    options: OpenGeniRequestOptions | InteractionSessionListOptions = {},
  ): Promise<ComputerSessionListResponse> {
    const { query, request } = interactionSessionListQuery(options);
    return await this.requestJson<ComputerSessionListResponse>(
      "GET",
      `/v1/workspaces/${workspaceId}/computer-sessions`,
      undefined,
      query,
      request,
    );
  }

  async getComputerSession(
    workspaceId: string,
    computerSessionId: string,
    options: OpenGeniRequestOptions = {},
  ): Promise<ComputerSession> {
    return await this.requestJson<ComputerSession>(
      "GET",
      `/v1/workspaces/${workspaceId}/computer-sessions/${encodeURIComponent(computerSessionId)}`,
      undefined,
      {},
      options,
    );
  }

  async readComputerClipboard(
    workspaceId: string,
    computerSessionId: string,
    options: OpenGeniRequestOptions = {},
  ): Promise<ComputerClipboard> {
    return await this.requestJson<ComputerClipboard>(
      "GET",
      `/v1/workspaces/${workspaceId}/computer-sessions/${encodeURIComponent(computerSessionId)}/clipboard`,
      undefined,
      {},
      options,
    );
  }

  async getComputerInputPosture(
    workspaceId: string,
    computerSessionId: string,
    options: OpenGeniRequestOptions = {},
  ): Promise<ComputerSessionInputPosture> {
    return await this.requestJson<ComputerSessionInputPosture>(
      "GET",
      `/v1/workspaces/${workspaceId}/computer-sessions/${encodeURIComponent(computerSessionId)}/input-posture`,
      undefined,
      {},
      options,
    );
  }

  async createComputerSession(
    workspaceId: string,
    request: CreateComputerSessionRequest,
    options: OpenGeniRequestOptions = {},
  ): Promise<ComputerSessionMutationResponse> {
    return await this.requestJson<ComputerSessionMutationResponse>(
      "POST",
      `/v1/workspaces/${workspaceId}/computer-sessions`,
      request,
      {},
      options,
    );
  }

  async listComputerTargets(
    workspaceId: string,
    computerSessionId: string,
    options: OpenGeniRequestOptions = {},
  ): Promise<ComputerTargetListResponse> {
    return await this.requestJson<ComputerTargetListResponse>(
      "GET",
      `/v1/workspaces/${workspaceId}/computer-sessions/${encodeURIComponent(computerSessionId)}/targets`,
      undefined,
      {},
      options,
    );
  }

  async observeComputerTarget(
    workspaceId: string,
    computerSessionId: string,
    targetId: string,
    options: OpenGeniRequestOptions = {},
  ): Promise<ComputerObservation> {
    return await this.requestJson<ComputerObservation>(
      "GET",
      `/v1/workspaces/${workspaceId}/computer-sessions/${encodeURIComponent(computerSessionId)}/targets/${encodeURIComponent(targetId)}/observation`,
      undefined,
      {},
      options,
    );
  }

  async captureComputerTarget(
    workspaceId: string,
    computerSessionId: string,
    targetId: string,
    options: OpenGeniRequestOptions = {},
    captureOptions: ComputerScreenshotOptions = {},
  ): Promise<ComputerFrame> {
    const query = new URLSearchParams();
    if (captureOptions.region !== undefined) {
      const { x, y, width, height } = captureOptions.region;
      if (
        ![x, y, width, height].every((value) => typeof value === "number" && Number.isFinite(value))
      ) {
        throw new TypeError("computer screenshot region must be four finite numbers");
      }
      if (x < 0 || y < 0 || width <= 0 || height <= 0) {
        throw new RangeError(
          "computer screenshot region needs a non-negative x and y and a positive width and height",
        );
      }
      query.set("region", [x, y, width, height].join(","));
      if (captureOptions.regionFrame !== undefined) {
        const frame = captureOptions.regionFrame;
        if (
          ![frame.width, frame.height].every((value) => Number.isSafeInteger(value) && value > 0)
        ) {
          throw new RangeError(
            "computer screenshot regionFrame must be a positive whole width and height",
          );
        }
        query.set("regionFrame", [frame.width, frame.height].join(","));
      }
    }
    const suffix = query.size > 0 ? `?${query}` : "";
    const response = await this.requestResponse(
      "GET",
      `/v1/workspaces/${workspaceId}/computer-sessions/${encodeURIComponent(computerSessionId)}/targets/${encodeURIComponent(targetId)}/screenshot${suffix}`,
      {},
      options,
    );
    const mediaType = response.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase();
    if (mediaType !== "image/jpeg" && mediaType !== "image/png") {
      await cancelResponseBody(response, "computer frame media type is invalid");
      throw invalidApiResponseError("computer frame media type is invalid");
    }
    const metadataHeader = response.headers.get("x-opengeni-computer-frame");
    if (!metadataHeader || metadataHeader.length > 32 * 1024) {
      await cancelResponseBody(response, "computer frame metadata is invalid");
      throw invalidApiResponseError("computer frame metadata is invalid");
    }
    let metadata: ReturnType<typeof decodeComputerFrameMetadataHeader>;
    try {
      metadata = decodeComputerFrameMetadataHeader(metadataHeader);
    } catch {
      await cancelResponseBody(response, "computer frame metadata is invalid");
      throw invalidApiResponseError("computer frame metadata is invalid");
    }
    const bytes = await readBoundedResponseBytes(response, 256 * 1024, null);
    const mismatchReason = computerFrameEvidenceMismatchReason(metadata, {
      computerSessionId,
      targetId,
      mediaType,
      sha256: await sha256Hex(bytes),
    });
    if (mismatchReason) {
      throw invalidApiResponseError("computer frame evidence does not match its request");
    }
    return { ...metadata, data: bytes };
  }

  async callNativeComputerTool(
    workspaceId: string,
    computerSessionId: string,
    request: ComputerNativeCallRequest,
    options: OpenGeniRequestOptions = {},
  ): Promise<ComputerNativeReceipt> {
    return await this.requestJson<ComputerNativeReceipt>(
      "POST",
      `/v1/workspaces/${workspaceId}/computer-sessions/${encodeURIComponent(computerSessionId)}/native-calls`,
      request,
      {},
      options,
    );
  }

  async actInComputer(
    workspaceId: string,
    computerSessionId: string,
    request: ComputerActionRequest,
    options: OpenGeniRequestOptions = {},
  ): Promise<ComputerActionReceipt> {
    return await this.requestJson<ComputerActionReceipt>(
      "POST",
      `/v1/workspaces/${workspaceId}/computer-sessions/${encodeURIComponent(computerSessionId)}/actions`,
      request,
      {},
      options,
    );
  }

  async getNativeComputerToolReceipt(
    workspaceId: string,
    computerSessionId: string,
    operationId: string,
    options: OpenGeniRequestOptions = {},
  ): Promise<ComputerNativeReceipt> {
    const receipt = await this.requestJson<ComputerNativeReceipt>(
      "GET",
      `/v1/workspaces/${workspaceId}/computer-sessions/${encodeURIComponent(computerSessionId)}/operations/${encodeURIComponent(operationId)}`,
      undefined,
      {},
      options,
    );
    // The shared receipt endpoint can return either operation kind. Keep the
    // SDK's native/browser bundle schema-free while refusing the wrong kind.
    if (receipt?.targetId !== null) throw new Error("Expected a native computer receipt");
    return receipt;
  }

  async getComputerActionReceipt(
    workspaceId: string,
    computerSessionId: string,
    operationId: string,
    options: OpenGeniRequestOptions = {},
  ): Promise<ComputerActionReceipt> {
    const receipt = await this.requestJson<ComputerActionReceipt>(
      "GET",
      `/v1/workspaces/${workspaceId}/computer-sessions/${encodeURIComponent(computerSessionId)}/operations/${encodeURIComponent(operationId)}`,
      undefined,
      {},
      options,
    );
    if (typeof receipt?.targetId !== "string")
      throw new Error("Expected a computer action receipt");
    return receipt;
  }

  async attachComputerSession(
    workspaceId: string,
    computerSessionId: string,
    request: ComputerSessionAttachmentRequest,
    options: OpenGeniRequestOptions = {},
  ): Promise<ComputerSessionAttachment> {
    const attachment = await this.requestJson<ComputerSessionAttachment>(
      "POST",
      `/v1/workspaces/${workspaceId}/computer-sessions/${encodeURIComponent(computerSessionId)}/attachments`,
      request,
      {},
      options,
    );
    if (attachment.stream.kind === "direct_rfb") {
      return {
        ...attachment,
        stream: {
          ...attachment.stream,
          inputAllowed: attachment.stream.inputAllowed === true,
        },
      };
    }
    return attachment;
  }

  async heartbeatComputerSession(
    workspaceId: string,
    computerSessionId: string,
    options: OpenGeniRequestOptions = {},
  ): Promise<ComputerSessionHeartbeatResponse> {
    return await this.requestJson<ComputerSessionHeartbeatResponse>(
      "POST",
      `/v1/workspaces/${workspaceId}/computer-sessions/${encodeURIComponent(computerSessionId)}/heartbeat`,
      {},
      {},
      options,
    );
  }

  async endComputerSession(
    workspaceId: string,
    computerSessionId: string,
    request: ComputerSessionLifecycleRequest,
    options: OpenGeniRequestOptions = {},
  ): Promise<ComputerSessionMutationResponse> {
    return await this.requestJson<ComputerSessionMutationResponse>(
      "POST",
      `/v1/workspaces/${workspaceId}/computer-sessions/${encodeURIComponent(computerSessionId)}/end`,
      request,
      {},
      options,
    );
  }
}

type ComputerFrameEvidenceMismatchReason =
  | "frame_session_mismatch"
  | "frame_target_mismatch"
  | "frame_media_mismatch"
  | "frame_digest_mismatch";

function computerFrameEvidenceMismatchReason(
  metadata: ReturnType<typeof decodeComputerFrameMetadataHeader>,
  expected: {
    computerSessionId: string;
    targetId: string;
    mediaType: "image/jpeg" | "image/png";
    sha256: string;
  },
): ComputerFrameEvidenceMismatchReason | null {
  if (metadata.computerSessionId !== expected.computerSessionId) {
    return "frame_session_mismatch";
  }
  if (metadata.targetId !== expected.targetId) return "frame_target_mismatch";
  if (metadata.mediaType !== expected.mediaType) return "frame_media_mismatch";
  if (metadata.sha256 !== expected.sha256) return "frame_digest_mismatch";
  return null;
}
