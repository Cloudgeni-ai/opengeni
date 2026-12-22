import { OpenGeniApiError } from "../errors";
import type { WorkspaceInteractionRevisionEvent } from "../interaction";
import {
  type WorkspaceInteractionRevisionStreamTransport,
  streamWorkspaceInteractionRevisions,
} from "../interaction-revision-stream";
import type { StreamSessionEventsOptions } from "../stream";
import type { WorkspaceControlEvent } from "../types";
import {
  type WorkspaceControlStreamTransport,
  streamWorkspaceControlEvents,
} from "../workspace-control-stream";
import {
  type WorkspaceLiveStreamOptions,
  type WorkspaceLiveStreamTransport,
  streamWorkspaceLiveEvents,
} from "../workspace-live-stream";
import { apiErrorFromResponse, assertApiContractResponse, assertJsonResponse } from "./responses";
import { WorkspaceArtifactsApi } from "./workspace-artifacts";

export type WorkspaceControlEventPage = {
  events: WorkspaceControlEvent[];
  bytes: number;
  truncated: boolean;
  nextAfter: number | null;
};

/** Live events of a workspace: controls, activity and interaction revisions. @internal */
export class WorkspaceEventsApi extends WorkspaceArtifactsApi {
  async listWorkspaceControlEvents(
    workspaceId: string,
    options: { after?: number; limit?: number } = {},
  ): Promise<WorkspaceControlEvent[]> {
    return (await this.listWorkspaceControlEventPage(workspaceId, options)).events;
  }

  /** Count/byte-bounded page plus an explicit continuation cursor. */
  async listWorkspaceControlEventPage(
    workspaceId: string,
    options: { after?: number; limit?: number } = {},
  ): Promise<WorkspaceControlEventPage> {
    const correlationId = crypto.randomUUID();
    const response = await this.fetchImpl(
      this.url(`/v1/workspaces/${workspaceId}/control-events`, {
        ...(options.after !== undefined ? { after: String(options.after) } : {}),
        ...(options.limit !== undefined ? { limit: String(options.limit) } : {}),
      }),
      {
        method: "GET",
        headers: { ...this.headers(correlationId), Accept: "application/json" },
      },
    );
    assertApiContractResponse(response, this.apiContractStrict);
    if (!response.ok) {
      throw await apiErrorFromResponse(response, {
        method: "GET",
        correlationId,
      });
    }
    await assertJsonResponse(response, { method: "GET", correlationId });
    const events = (await response.json()) as WorkspaceControlEvent[];
    const bytesHeader = response.headers.get("X-OpenGeni-Page-Bytes");
    const nextHeader = response.headers.get("X-OpenGeni-Next-After");
    const parsedBytes = bytesHeader === null ? Number.NaN : Number(bytesHeader);
    const parsedNext = nextHeader === null ? null : Number(nextHeader);
    return {
      events,
      bytes:
        Number.isSafeInteger(parsedBytes) && parsedBytes >= 0
          ? parsedBytes
          : new TextEncoder().encode(JSON.stringify(events)).byteLength,
      truncated: response.headers.get("X-OpenGeni-Page-Truncated") === "true",
      nextAfter:
        parsedNext !== null && Number.isSafeInteger(parsedNext) && parsedNext >= 0
          ? parsedNext
          : null,
    };
  }

  streamWorkspaceControlEvents(
    workspaceId: string,
    options: StreamSessionEventsOptions = {},
  ): AsyncGenerator<WorkspaceControlEvent, void, void> {
    return streamWorkspaceControlEvents(this.workspaceControlStreamTransport(workspaceId), options);
  }

  /**
   * Multiplex workspace control and interaction invalidations over one HTTP
   * connection while retaining an independent durable cursor for each domain.
   */
  streamWorkspaceLiveEvents(workspaceId: string, options: WorkspaceLiveStreamOptions = {}) {
    return streamWorkspaceLiveEvents(this.workspaceLiveStreamTransport(workspaceId), options);
  }

  workspaceLiveStreamTransport(workspaceId: string): WorkspaceLiveStreamTransport {
    return {
      openStream: async (controlAfter, interactionAfter, signal) =>
        await this.openWorkspaceLiveEventStream(workspaceId, {
          controlAfter,
          interactionAfter,
          ...(signal ? { signal } : {}),
        }),
    };
  }

  async openWorkspaceLiveEventStream(
    workspaceId: string,
    options: {
      controlAfter?: number;
      interactionAfter?: number;
      signal?: AbortSignal;
    } = {},
  ): Promise<ReadableStream<Uint8Array>> {
    const correlationId = crypto.randomUUID();
    const response = await this.fetchImpl(
      this.url(`/v1/workspaces/${workspaceId}/live-events/stream`, {
        controlAfter: String(options.controlAfter ?? 0),
        interactionAfter: String(options.interactionAfter ?? 0),
      }),
      {
        method: "GET",
        headers: {
          ...this.headers(correlationId),
          Accept: "text/event-stream",
        },
        ...(options.signal ? { signal: options.signal } : {}),
      },
    );
    assertApiContractResponse(response, this.apiContractStrict);
    if (!response.ok) {
      throw await apiErrorFromResponse(response, {
        method: "GET",
        correlationId,
      });
    }
    if (!response.body) {
      throw new OpenGeniApiError(response.status, "SSE response did not include a readable body");
    }
    return response.body;
  }

  workspaceControlStreamTransport(workspaceId: string): WorkspaceControlStreamTransport {
    return {
      openStream: async (after, signal) =>
        await this.openWorkspaceControlEventStream(workspaceId, {
          after,
          ...(signal ? { signal } : {}),
        }),
    };
  }

  async openWorkspaceControlEventStream(
    workspaceId: string,
    options: { after?: number; signal?: AbortSignal } = {},
  ): Promise<ReadableStream<Uint8Array>> {
    const correlationId = crypto.randomUUID();
    const response = await this.fetchImpl(
      this.url(`/v1/workspaces/${workspaceId}/control-events/stream`, {
        after: String(options.after ?? 0),
      }),
      {
        method: "GET",
        headers: {
          ...this.headers(correlationId),
          Accept: "text/event-stream",
        },
        ...(options.signal ? { signal: options.signal } : {}),
      },
    );
    assertApiContractResponse(response, this.apiContractStrict);
    if (!response.ok) {
      throw await apiErrorFromResponse(response, {
        method: "GET",
        correlationId,
      });
    }
    if (!response.body) {
      throw new OpenGeniApiError(response.status, "SSE response did not include a readable body");
    }
    return response.body;
  }

  streamWorkspaceInteractionRevisions(
    workspaceId: string,
    options: StreamSessionEventsOptions = {},
  ): AsyncGenerator<WorkspaceInteractionRevisionEvent, void, void> {
    return streamWorkspaceInteractionRevisions(
      this.workspaceInteractionRevisionStreamTransport(workspaceId),
      options,
    );
  }

  workspaceInteractionRevisionStreamTransport(
    workspaceId: string,
  ): WorkspaceInteractionRevisionStreamTransport {
    return {
      openStream: async (after, signal) =>
        await this.openWorkspaceInteractionRevisionStream(workspaceId, {
          after,
          ...(signal ? { signal } : {}),
        }),
    };
  }

  async openWorkspaceInteractionRevisionStream(
    workspaceId: string,
    options: { after?: number; signal?: AbortSignal } = {},
  ): Promise<ReadableStream<Uint8Array>> {
    const correlationId = crypto.randomUUID();
    const response = await this.fetchImpl(
      this.url(`/v1/workspaces/${workspaceId}/interaction-events/stream`, {
        after: String(options.after ?? 0),
      }),
      {
        method: "GET",
        headers: {
          ...this.headers(correlationId),
          Accept: "text/event-stream",
        },
        ...(options.signal ? { signal: options.signal } : {}),
      },
    );
    assertApiContractResponse(response, this.apiContractStrict);
    if (!response.ok) {
      throw await apiErrorFromResponse(response, {
        method: "GET",
        correlationId,
      });
    }
    if (!response.body) {
      throw new OpenGeniApiError(response.status, "SSE response did not include a readable body");
    }
    return response.body;
  }
}
