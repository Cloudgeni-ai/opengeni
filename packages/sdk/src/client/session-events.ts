import type { McpElicitationContent, ToolReviewEdits } from "@opengeni/contracts";
import { SESSION_EVENT_CONVERSATION_FILTER_HEADER } from "@opengeni/contracts/session-history";
import { OpenGeniApiError } from "../errors";
import { copyObservedSessionSequence } from "../session-sequence";
import {
  type SessionEventStreamTransport,
  type StreamSessionEventsOptions,
  streamSessionEvents,
} from "../stream";
import type {
  ClientSessionEventInput,
  SessionEvent,
  SessionEventCompactResult,
  SessionEventCompactResultOptions,
  SessionEventListOptions,
  SessionEventPage,
  SessionHumanInputRequest,
  SessionTurn,
  SubmitHumanInputResponseRequest,
} from "../types";
import {
  rejectsMessageTimeZoneField,
  withMessageTimeZone,
  withoutMessageTimeZone,
} from "./message-time-zone";
import type { OpenGeniRequestOptions } from "./options";
import { type SendMessageInput, assertNoMessageTools, sessionPath } from "./requests";
import { apiErrorFromResponse, assertApiContractResponse, assertJsonResponse } from "./responses";
import { SessionControlApi } from "./session-control";

/** Turns and the session event stream: reading, sending, answering and following it. @internal */
export class SessionEventsApi extends SessionControlApi {
  async listTurns(
    workspaceId: string,
    sessionId: string,
    options: {
      limit?: number;
      latestStarted?: boolean;
      signal?: AbortSignal | undefined;
    } = {},
  ): Promise<SessionTurn[]> {
    return await this.requestJson<SessionTurn[]>(
      "GET",
      `${sessionPath(workspaceId, sessionId)}/turns`,
      undefined,
      {
        ...(options.limit !== undefined ? { limit: String(options.limit) } : {}),
        ...(options.latestStarted ? { latestStarted: "1" } : {}),
      },
      { signal: options.signal },
    );
  }

  /** Newest turn that durably emitted `turn.started`, or null before any admission. */
  async getLatestStartedTurn(
    workspaceId: string,
    sessionId: string,
    options: OpenGeniRequestOptions = {},
  ): Promise<SessionTurn | null> {
    const turns = await this.listTurns(workspaceId, sessionId, {
      latestStarted: true,
      signal: options.signal,
    });
    return turns[0] ?? null;
  }

  /**
   * Return the events from one bounded page. With no cursor, this uses the safe
   * semantic monitoring tail; pass explicit forensic options and a cursor for
   * retained audit replay. Use `listEventPage` when projection, coverage, or
   * resume-cursor facts are required.
   */
  async listEvents(
    workspaceId: string,
    sessionId: string,
    options: SessionEventListOptions = {},
  ): Promise<SessionEvent[]> {
    return (await this.listEventPage(workspaceId, sessionId, options)).events;
  }

  /** Bounded durable/monitoring page plus exact projection and cursor facts. */
  async listEventPage(
    workspaceId: string,
    sessionId: string,
    options: SessionEventCompactResultOptions,
  ): Promise<SessionEventCompactResult | null>;
  async listEventPage(
    workspaceId: string,
    sessionId: string,
    options?: SessionEventListOptions,
  ): Promise<SessionEventPage>;
  async listEventPage(
    workspaceId: string,
    sessionId: string,
    options: SessionEventListOptions | SessionEventCompactResultOptions = {},
  ): Promise<SessionEventPage | SessionEventCompactResult | null> {
    if (
      options.latest &&
      ["includeTypes", "excludeTypes", "includeClasses", "excludeClasses"].some((name) =>
        Object.prototype.hasOwnProperty.call(options, name),
      )
    ) {
      throw new TypeError("latest cannot be combined with event filters");
    }
    if (options.resultMode === "compact" && !options.latest) {
      throw new TypeError("resultMode=compact requires latest");
    }
    const listOptions: SessionEventListOptions | null =
      options.resultMode === "compact" ? null : options;
    const correlationId = crypto.randomUUID();
    const response = await this.fetchImpl(
      this.url(`${sessionPath(workspaceId, sessionId)}/events`, {
        ...(listOptions?.after !== undefined ? { after: String(listOptions.after) } : {}),
        ...(listOptions?.before !== undefined ? { before: String(listOptions.before) } : {}),
        ...(listOptions?.limit !== undefined ? { limit: String(listOptions.limit) } : {}),
        ...(listOptions?.compact ? { compact: "1" } : {}),
        ...(options.mode ? { mode: options.mode } : {}),
        ...(listOptions?.direction ? { direction: listOptions.direction } : {}),
        ...(options.payloadMode ? { payloadMode: options.payloadMode } : {}),
        ...(options.resultMode ? { resultMode: options.resultMode } : {}),
        ...(listOptions?.includeTypes?.length
          ? { includeTypes: listOptions.includeTypes.join(",") }
          : {}),
        ...(listOptions?.excludeTypes?.length
          ? { excludeTypes: listOptions.excludeTypes.join(",") }
          : {}),
        ...(listOptions?.includeClasses?.length
          ? { includeClasses: listOptions.includeClasses.join(",") }
          : {}),
        ...(listOptions?.excludeClasses?.length
          ? { excludeClasses: listOptions.excludeClasses.join(",") }
          : {}),
        ...(listOptions?.presentedToolCalls === "include" ? { presentedToolCalls: "include" } : {}),
        ...(listOptions?.toolOutputs === "preview" ? { toolOutputs: "preview" } : {}),
        ...(options.latest ? { latest: options.latest } : {}),
      }),
      {
        method: "GET",
        headers: { ...this.headers(correlationId), Accept: "application/json" },
        ...(listOptions?.signal ? { signal: listOptions.signal } : {}),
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
    const body = await response.json();
    if (options.resultMode === "compact") {
      return body as SessionEventCompactResult;
    }
    const events = body as SessionEvent[];
    const requiredHeaders = [
      "X-OpenGeni-Has-More",
      "X-OpenGeni-Page-Bytes",
      "X-OpenGeni-Page-Max-Bytes",
      "X-OpenGeni-Page-Truncated",
      "X-OpenGeni-Event-Mode",
      "X-OpenGeni-Event-Direction",
      "X-OpenGeni-Payload-Mode",
      "X-OpenGeni-Forensic-Exact",
      ...(events.length ? ["X-OpenGeni-Covered-First", "X-OpenGeni-Covered-Last"] : []),
      ...(listOptions?.presentedToolCalls === "include" && !options.latest
        ? [SESSION_EVENT_CONVERSATION_FILTER_HEADER]
        : []),
      ...(response.headers.get("X-OpenGeni-Has-More") === "true"
        ? [
            response.headers.get("X-OpenGeni-Event-Direction") === "after"
              ? "X-OpenGeni-Next-After"
              : "X-OpenGeni-Next-Before",
          ]
        : []),
    ];
    const missingHeaders = requiredHeaders.filter((name) => response.headers.get(name) === null);
    if (missingHeaders.length && !this.warnedMissingResponseHeaders) {
      this.warnedMissingResponseHeaders = true;
      console.warn(
        "[Opengeni] History response headers are missing or unreadable: " +
          missingHeaders.join(", ") +
          ". History paging and conversation filtering may be degraded. " +
          "For a relay, preserve OPENGENI_BROWSER_RESPONSE_HEADERS from @opengeni/sdk " +
          "and include them in Access-Control-Expose-Headers. Older APIs may not provide them.",
      );
    }
    const integerHeader = (name: string): number | null => {
      const raw = response.headers.get(name);
      if (raw === null) return null;
      const value = Number(raw);
      return Number.isSafeInteger(value) && value >= 0 ? value : null;
    };
    const mode =
      response.headers.get("X-OpenGeni-Event-Mode") === "forensic" ? "forensic" : "monitoring";
    const direction =
      response.headers.get("X-OpenGeni-Event-Direction") === "after" ? "after" : "before";
    const payloadHeader = response.headers.get("X-OpenGeni-Payload-Mode");
    const payloadMode =
      payloadHeader === "none" || payloadHeader === "full" ? payloadHeader : "summary";
    const first = integerHeader("X-OpenGeni-Covered-First");
    const last = integerHeader("X-OpenGeni-Covered-Last");
    const bytes =
      integerHeader("X-OpenGeni-Page-Bytes") ??
      new TextEncoder().encode(JSON.stringify(events)).byteLength;
    const maxBytes = integerHeader("X-OpenGeni-Page-Max-Bytes") ?? 1024 * 1024;
    const truncatedByHeader = response.headers.get("X-OpenGeni-Truncated-By");
    const truncatedBy =
      truncatedByHeader === "count" ||
      truncatedByHeader === "bytes" ||
      truncatedByHeader === "http_bytes"
        ? truncatedByHeader
        : null;
    return {
      events,
      mode,
      payloadMode,
      direction,
      bytes,
      maxBytes,
      truncated: response.headers.get("X-OpenGeni-Page-Truncated") === "true",
      hasMore: response.headers.get("X-OpenGeni-Has-More") === "true",
      truncatedBy,
      coveredSequence: first === null || last === null ? null : { first, last },
      nextAfter: integerHeader("X-OpenGeni-Next-After"),
      nextBefore: integerHeader("X-OpenGeni-Next-Before"),
      forensicExact: response.headers.get("X-OpenGeni-Forensic-Exact") === "true",
      conversationFilter: integerHeader(SESSION_EVENT_CONVERSATION_FILTER_HEADER),
    };
  }

  /**
   * Fetch the authoritative newest-sequence semantic result directly. This is
   * the callback-loss recovery path: it reads one compact durable result and
   * never creates a model turn. `latest: "receipt"` aliases `tool_receipt`;
   * turn generation remains scoped retry metadata.
   */
  async getLatestEventResult(
    workspaceId: string,
    sessionId: string,
    options: Omit<SessionEventCompactResultOptions, "resultMode"> = {
      latest: "terminal",
    },
  ): Promise<SessionEventCompactResult | null> {
    return await this.listEventPage(workspaceId, sessionId, {
      ...options,
      resultMode: "compact",
    });
  }

  /** POST a user/control event to the session. Returns the accepted event. */
  async sendEvent(
    workspaceId: string,
    sessionId: string,
    event: ClientSessionEventInput,
  ): Promise<SessionEvent> {
    const path = `${sessionPath(workspaceId, sessionId)}/events`;
    if (event.type !== "user.message") {
      return await this.requestSessionCommand<SessionEvent>("POST", path, event);
    }
    const { body: payload, automatic } = withMessageTimeZone(
      event.payload,
      this.options.messageTimeZone,
    );
    try {
      return await this.requestSessionCommand<SessionEvent>("POST", path, { ...event, payload });
    } catch (error) {
      if (!automatic || !rejectsMessageTimeZoneField(error)) throw error;
      return await this.requestSessionCommand<SessionEvent>("POST", path, {
        ...event,
        payload: withoutMessageTimeZone(payload),
      });
    }
  }

  async sendMessage(
    workspaceId: string,
    sessionId: string,
    message: string | SendMessageInput,
  ): Promise<SessionEvent> {
    const input = typeof message === "string" ? { text: message } : message;
    assertNoMessageTools(input);
    const { clientEventId, ...payload } = input;
    return await this.sendEvent(workspaceId, sessionId, {
      type: "user.message",
      ...(clientEventId !== undefined ? { clientEventId } : {}),
      payload,
    });
  }

  async sendApprovalDecision(
    workspaceId: string,
    sessionId: string,
    decision: {
      approvalId: string;
      decision: "approve" | "reject";
      message?: string;
      /** Answers to the approval's `elicitation` forms; only with `approve`. */
      content?: McpElicitationContent;
      /** The `elicitation.round` this answers; required to approve one. */
      elicitationRound?: number;
      /** The person's own version of an action whose review has `editable`; only with `approve`. */
      edits?: ToolReviewEdits;
      /** Short facts the card showed, so history can tell alike answers apart. */
      shownFacts?: Array<{ label: string; value: string }>;
      clientEventId?: string;
    },
  ): Promise<SessionEvent> {
    const { clientEventId, ...payload } = decision;
    return await this.sendEvent(workspaceId, sessionId, {
      type: "user.approvalDecision",
      ...(clientEventId !== undefined ? { clientEventId } : {}),
      payload,
    });
  }

  async listHumanInputRequests(
    workspaceId: string,
    sessionId: string,
    options: {
      status?: SessionHumanInputRequest["status"];
    } = {},
  ): Promise<SessionHumanInputRequest[]> {
    const result = await this.requestJson<{
      requests: SessionHumanInputRequest[];
    }>(
      "GET",
      `${sessionPath(workspaceId, sessionId)}/human-input-requests`,
      undefined,
      options.status ? { status: options.status } : undefined,
    );
    copyObservedSessionSequence(result, result.requests);
    return result.requests;
  }

  async getHumanInputRequest(
    workspaceId: string,
    sessionId: string,
    requestId: string,
  ): Promise<SessionHumanInputRequest> {
    return await this.requestJson<SessionHumanInputRequest>(
      "GET",
      `${sessionPath(workspaceId, sessionId)}/human-input-requests/${requestId}`,
    );
  }

  async submitHumanInputResponse(
    workspaceId: string,
    sessionId: string,
    requestId: string,
    response: SubmitHumanInputResponseRequest,
    options: { clientEventId?: string } = {},
  ): Promise<SessionEvent> {
    return await this.sendEvent(workspaceId, sessionId, {
      type: "user.humanInputResponse",
      ...(options.clientEventId ? { clientEventId: options.clientEventId } : {}),
      payload: { requestId, response },
    });
  }

  /**
   * Live-stream a session's events with automatic reconnect, resume from the
   * last seen sequence, gap backfill, and duplicate suppression. See
   * {@link streamSessionEvents} for the delivery guarantees.
   */
  streamEvents(
    workspaceId: string,
    sessionId: string,
    options: StreamSessionEventsOptions = {},
  ): AsyncGenerator<SessionEvent, void, void> {
    return streamSessionEvents(this.eventStreamTransport(workspaceId, sessionId), options);
  }

  /** The transport `streamEvents` runs on; useful for custom streaming layers. */
  eventStreamTransport(workspaceId: string, sessionId: string): SessionEventStreamTransport {
    return {
      openStream: async (after, signal) =>
        await this.openEventStream(workspaceId, sessionId, {
          after,
          ...(signal ? { signal } : {}),
        }),
      listEvents: async (after, limit) =>
        await this.listEvents(workspaceId, sessionId, { after, limit }),
    };
  }

  /** Open one raw SSE connection (no reconnect). Most callers want `streamEvents`. */
  async openEventStream(
    workspaceId: string,
    sessionId: string,
    options: { after?: number; signal?: AbortSignal } = {},
  ): Promise<ReadableStream<Uint8Array>> {
    const url = this.url(`${sessionPath(workspaceId, sessionId)}/events/stream`, {
      after: String(options.after ?? 0),
    });
    const correlationId = crypto.randomUUID();
    const response = await this.fetchImpl(url, {
      method: "GET",
      headers: { ...this.headers(correlationId), Accept: "text/event-stream" },
      ...(options.signal ? { signal: options.signal } : {}),
    });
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
