import {
  type SessionEventType,
  boundSessionMcpText as capSessionDiscoveryText,
  compactSessionMcpListRow,
} from "@opengeni/contracts";
import type {
  SessionDiscoveryCursor,
  SessionDiscoveryOrderBy,
  listSessionDiscoverySummaries,
} from "@opengeni/db";
import { ToolArgumentError } from "./tool-refusal";
import {
  SESSION_DISCOVERY_PREVIEW_MAX_BYTES,
  normalizeSessionDiscoveryRevision,
} from "./tool-support";

const SESSION_DISCOVERY_DEFAULT_LIMIT = 20;

const SESSION_DISCOVERY_MAX_LIMIT = 100;

const SESSION_DISCOVERY_TEXT_CHARS = 600;

const SESSION_DISCOVERY_PREVIEW_OMISSION_REASON = "aggregatePreviewBudget" as const;

const SESSION_DISCOVERY_PAGE_MAX_BYTES = 128_000;

const SESSION_DISCOVERY_PREVIEW_DRILL_DOWN_TOOL = "session_events" as const;

const SESSION_DISCOVERY_PREVIEW_DRILL_DOWN_BASE_INPUT = {
  view: "debug",
  direction: "before",
  limit: 1,
  mode: "monitoring",
  payloadMode: "summary",
} as const;

function sessionDiscoveryPreviewDrillDownInput(sessionId: string, type: SessionEventType) {
  return {
    sessionId,
    includeTypes: [type],
    ...SESSION_DISCOVERY_PREVIEW_DRILL_DOWN_BASE_INPUT,
  };
}

export function boundedSessionDiscoveryLimit(limit: number | undefined): number {
  if (!limit || !Number.isFinite(limit)) return SESSION_DISCOVERY_DEFAULT_LIMIT;
  return Math.min(SESSION_DISCOVERY_MAX_LIMIT, Math.max(1, Math.floor(limit)));
}

export function encodeSessionDiscoveryCursor(cursor: SessionDiscoveryCursor): string {
  if (BigInt(cursor.snapshotRevision) >= 1n << 64n) {
    // Compact positional envelope keeps even relevance/Site cursors inside the
    // existing 512-character tool input. No PostgreSQL snapshot is embedded.
    return Buffer.from(
      JSON.stringify([
        5,
        cursor.orderBy,
        cursor.sortRank,
        cursor.sortRevision,
        cursor.sortAt,
        cursor.id,
        cursor.snapshotAt,
        cursor.snapshotRevision,
        cursor.updatedAfter,
        cursor.filterHash,
        cursor.originSiteId ?? null,
      ]),
      "utf8",
    ).toString("base64url");
  }
  const relevance = cursor.orderBy === "relevance";
  return Buffer.from(
    JSON.stringify({
      v: cursor.originSiteId ? 4 : relevance ? 3 : 2,
      ...(cursor.originSiteId ? { originSiteId: cursor.originSiteId } : {}),
      orderBy: cursor.orderBy,
      ...(relevance ? { sortRank: cursor.sortRank, filterHash: cursor.filterHash } : {}),
      sortRevision: cursor.sortRevision,
      sortAt: cursor.sortAt,
      id: cursor.id,
      snapshotAt: cursor.snapshotAt,
      snapshotRevision: cursor.snapshotRevision,
      updatedAfter: cursor.updatedAfter,
    }),
    "utf8",
  ).toString("base64url");
}

const SESSION_DISCOVERY_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?Z$/;

const SESSION_DISCOVERY_UUID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function normalizeSessionDiscoveryTimestamp(value: string, label: string): string {
  if (!SESSION_DISCOVERY_TIMESTAMP.test(value) || Number.isNaN(new Date(value).getTime())) {
    throw new ToolArgumentError(`sessions_list ${label} must be an ISO UTC date-time`);
  }
  // Preserve up to six fractional digits. Converting through JS Date would
  // discard PostgreSQL microseconds and can skip equal-millisecond rows.
  return value;
}

export function decodeSessionDiscoveryCursor(value: string): SessionDiscoveryCursor {
  try {
    let decoded = JSON.parse(Buffer.from(value, "base64url").toString("utf8"));
    if (Array.isArray(decoded) && decoded[0] === 5 && decoded.length === 11) {
      const [
        ,
        orderBy,
        sortRank,
        sortRevision,
        sortAt,
        id,
        snapshotAt,
        snapshotRevision,
        updatedAfter,
        filterHash,
        originSiteId,
      ] = decoded;
      if (
        (orderBy !== "relevance" && (sortRank !== null || filterHash !== null)) ||
        (originSiteId !== null &&
          (typeof originSiteId !== "string" || !SESSION_DISCOVERY_UUID.test(originSiteId)))
      ) {
        throw new ToolArgumentError("invalid cursor fields");
      }
      decoded = {
        v: originSiteId ? 4 : orderBy === "relevance" ? 3 : 2,
        orderBy,
        sortRevision,
        sortAt,
        id,
        snapshotAt,
        snapshotRevision,
        updatedAfter,
        ...(orderBy === "relevance" ? { sortRank, filterHash } : {}),
        ...(originSiteId ? { originSiteId } : {}),
      };
    }
    const parsed = decoded as {
      v?: unknown;
      orderBy?: unknown;
      sortRevision?: unknown;
      sortAt?: unknown;
      createdAt?: unknown;
      id?: unknown;
      snapshotAt?: unknown;
      snapshotRevision?: unknown;
      updatedAfter?: unknown;
      sortRank?: unknown;
      filterHash?: unknown;
      originSiteId?: unknown;
    };
    if (
      parsed.v === undefined &&
      typeof parsed.createdAt === "string" &&
      typeof parsed.id === "string" &&
      SESSION_DISCOVERY_UUID.test(parsed.id)
    ) {
      const createdAt = normalizeSessionDiscoveryTimestamp(
        parsed.createdAt,
        "legacy cursor createdAt",
      );
      return {
        orderBy: "createdAt",
        sortRank: null,
        sortRevision: "0",
        sortAt: createdAt,
        id: parsed.id,
        snapshotAt: createdAt,
        snapshotRevision: "0",
        updatedAfter: null,
        filterHash: null,
      };
    }
    // The timestamp-fenced v1 format was never safe for updated-order
    // continuation. Preserve rolling compatibility only for creation cursors,
    // whose immutable ordering does not need an activity revision.
    if (
      parsed.v === 1 &&
      parsed.orderBy === "createdAt" &&
      typeof parsed.sortAt === "string" &&
      typeof parsed.snapshotAt === "string" &&
      parsed.updatedAfter === null &&
      typeof parsed.id === "string" &&
      SESSION_DISCOVERY_UUID.test(parsed.id)
    ) {
      return {
        orderBy: "createdAt",
        sortRank: null,
        sortRevision: "0",
        sortAt: normalizeSessionDiscoveryTimestamp(parsed.sortAt, "cursor sortAt"),
        id: parsed.id,
        snapshotAt: normalizeSessionDiscoveryTimestamp(parsed.snapshotAt, "cursor snapshotAt"),
        snapshotRevision: "0",
        updatedAfter: null,
        filterHash: null,
      };
    }
    const isV2 = parsed.v === 2;
    const isV3 = parsed.v === 3;
    const isV4 = parsed.v === 4;
    const relevance = parsed.orderBy === "relevance";
    if (
      (!isV2 && !isV3 && !isV4) ||
      (isV4 &&
        (typeof parsed.originSiteId !== "string" ||
          !SESSION_DISCOVERY_UUID.test(parsed.originSiteId) ||
          !["createdAt", "updatedAt", "relevance"].includes(parsed.orderBy as string))) ||
      (isV2 && parsed.orderBy !== "createdAt" && parsed.orderBy !== "updatedAt") ||
      (isV3 && parsed.orderBy !== "relevance") ||
      typeof parsed.sortRevision !== "string" ||
      typeof parsed.sortAt !== "string" ||
      typeof parsed.snapshotAt !== "string" ||
      typeof parsed.snapshotRevision !== "string" ||
      (parsed.updatedAfter !== null && typeof parsed.updatedAfter !== "string") ||
      typeof parsed.id !== "string" ||
      !SESSION_DISCOVERY_UUID.test(parsed.id)
    ) {
      throw new ToolArgumentError("invalid cursor fields");
    }
    if (
      relevance &&
      (!Number.isSafeInteger(parsed.sortRank) ||
        (parsed.sortRank as number) < 0 ||
        typeof parsed.filterHash !== "string" ||
        !/^[0-9a-f]{64}$/.test(parsed.filterHash))
    ) {
      throw new ToolArgumentError("invalid relevance cursor fields");
    }
    if (!relevance && (parsed.sortRank !== undefined || parsed.filterHash !== undefined)) {
      throw new ToolArgumentError("chronological cursor cannot carry relevance fields");
    }
    const sortAt = normalizeSessionDiscoveryTimestamp(parsed.sortAt, "cursor sortAt");
    const snapshotAt = normalizeSessionDiscoveryTimestamp(parsed.snapshotAt, "cursor snapshotAt");
    const sortRevision = normalizeSessionDiscoveryRevision(
      parsed.sortRevision,
      "cursor sortRevision",
    );
    if (BigInt(sortRevision) >= 1n << 64n) {
      throw new ToolArgumentError(
        "cursor sortRevision exceeds the database activity revision range",
      );
    }
    const snapshotRevision = normalizeSessionDiscoveryRevision(
      parsed.snapshotRevision,
      "cursor snapshotRevision",
    );
    const normalizedUpdatedAfter =
      parsed.updatedAfter === null
        ? null
        : normalizeSessionDiscoveryRevision(parsed.updatedAfter, "cursor updatedAfter");
    if (normalizedUpdatedAfter !== null && parsed.orderBy !== "updatedAt") {
      throw new ToolArgumentError("incremental cursor requires updatedAt order");
    }
    if (parsed.orderBy === "createdAt" && (sortRevision !== "0" || snapshotRevision !== "0")) {
      throw new ToolArgumentError("creation cursor cannot carry activity revisions");
    }
    const orderBy: SessionDiscoveryOrderBy = relevance
      ? "relevance"
      : (parsed.orderBy as "createdAt" | "updatedAt");
    return {
      orderBy,
      sortRank: relevance ? (parsed.sortRank as number) : null,
      sortRevision,
      sortAt,
      id: parsed.id,
      snapshotAt,
      snapshotRevision,
      updatedAfter: normalizedUpdatedAfter,
      filterHash: relevance ? (parsed.filterHash as string) : null,
      ...(isV4 ? { originSiteId: parsed.originSiteId as string } : {}),
    };
  } catch {
    throw new ToolArgumentError("sessions_list cursor is invalid");
  }
}

export function capSessionDiscoveryCompactPage(
  page: Awaited<ReturnType<typeof listSessionDiscoverySummaries>>,
  options: {
    includeLastMessage?: boolean;
    includeRelatedWork?: boolean;
    chatUrl?: (sessionId: string) => string | null;
  } = {},
  maxBytes = SESSION_DISCOVERY_PAGE_MAX_BYTES,
) {
  let previewBytes = 0;
  const projected = page.sessions.map((session) => {
    const chatUrl = options.chatUrl?.(session.id) ?? null;
    const row = {
      ...compactSessionMcpListRow(session, options.includeRelatedWork),
      ...(chatUrl ? { chatUrl } : {}),
      ...(options.includeLastMessage && session.queuedPromptCount > 0
        ? { queuedPromptCount: session.queuedPromptCount }
        : {}),
    };
    if (!options.includeLastMessage) return row;
    const preview = capSessionDiscoveryText(
      session.latestMessage?.preview ?? null,
      600,
      session.latestMessage?.previewOriginalChars,
    );
    if (!session.latestMessage) return row;
    const bytes = Buffer.byteLength(preview.text ?? "", "utf8");
    const omitted = previewBytes + bytes > SESSION_DISCOVERY_PREVIEW_MAX_BYTES;
    if (!omitted) previewBytes += bytes;
    return {
      ...row,
      latestMessage: {
        type: session.latestMessage.type,
        ...(omitted
          ? {
              previewOmitted: true,
              previewOmissionReason: SESSION_DISCOVERY_PREVIEW_OMISSION_REASON,
              previewDrillDownTool: SESSION_DISCOVERY_PREVIEW_DRILL_DOWN_TOOL,
              previewDrillDownInput: sessionDiscoveryPreviewDrillDownInput(
                session.id,
                session.latestMessage.type,
              ),
            }
          : {
              preview: preview.text,
              ...(preview.truncated || session.latestMessage.previewTruncated
                ? { previewTruncated: true }
                : {}),
            }),
      },
    };
  });
  let kept = projected;
  const build = () => {
    const dropped = kept.length < projected.length;
    const last = page.sessions[kept.length - 1];
    const cursor =
      dropped && last
        ? {
            orderBy: page.orderBy,
            sortRank: last.sortRank,
            sortRevision: last.sortRevision,
            sortAt: last.sortAt,
            id: last.id,
            snapshotAt: page.snapshotAt,
            snapshotRevision: page.snapshotRevision,
            updatedAfter: page.updatedAfter,
            filterHash: page.filterHash,
            ...(page.originSiteId ? { originSiteId: page.originSiteId } : {}),
          }
        : page.nextCursor;
    return {
      sessions: kept,
      total: page.total,
      nextCursor: cursor ? encodeSessionDiscoveryCursor(cursor) : null,
      ...(page.orderBy === "updatedAt" ? { updatedThrough: page.updatedThrough } : {}),
      ...(dropped
        ? {
            responseTruncated: true,
            truncationReason: `response exceeded ${maxBytes} bytes; continue with nextCursor`,
          }
        : {}),
    };
  };
  let result = build();
  while (Buffer.byteLength(JSON.stringify(result, null, 2), "utf8") > maxBytes && kept.length > 1) {
    kept = kept.slice(0, -1);
    result = build();
  }
  if (Buffer.byteLength(JSON.stringify(result, null, 2), "utf8") > maxBytes) {
    throw new RangeError(`sessions_list compact metadata exceeds its ${maxBytes}-byte envelope`);
  }
  return result;
}

export function capSessionDiscoveryPage(
  page: Awaited<ReturnType<typeof listSessionDiscoverySummaries>>,
  includeLastMessage: boolean,
  options: { chatUrl?: (sessionId: string) => string | null } = {},
) {
  const projected = page.sessions.map((session) => {
    const chatUrl = options.chatUrl?.(session.id) ?? null;
    const title = capSessionDiscoveryText(session.title, 200, session.titleOriginalChars);
    const goal = session.goal
      ? capSessionDiscoveryText(
          session.goal.text,
          SESSION_DISCOVERY_TEXT_CHARS,
          session.goal.textOriginalChars,
        )
      : null;
    const preview = includeLastMessage
      ? capSessionDiscoveryText(
          session.latestMessage?.preview ?? null,
          SESSION_DISCOVERY_TEXT_CHARS,
          session.latestMessage?.previewOriginalChars,
        )
      : null;
    const blocker = session.effectiveControl.primaryBlocker;
    const blockerDisplayName = blocker
      ? capSessionDiscoveryText(blocker.displayName, 200, blocker.displayNameOriginalChars)
      : null;
    return {
      id: session.id,
      ...(chatUrl ? { chatUrl } : {}),
      ...(session.channelId ? { projectId: session.channelId } : {}),
      title: title.text,
      titleTruncated: title.truncated,
      visibility: session.visibility,
      ...(session.archived ? { archived: true } : {}),
      parentSessionId: session.parentSessionId,
      isRoot: session.parentSessionId === null,
      status: session.status,
      pause: {
        state: session.effectiveControl.state,
        additionalBlockerCount: session.effectiveControl.additionalBlockerCount,
        source: blocker
          ? {
              kind: blocker.kind,
              ...(blocker.sessionId ? { sessionId: blocker.sessionId } : {}),
              displayName: blockerDisplayName!.text,
              displayNameTruncated: blockerDisplayName!.truncated,
            }
          : null,
      },
      goal: session.goal
        ? {
            status: session.goal.status,
            summary: goal!.text,
            summaryTruncated: goal!.truncated,
          }
        : null,
      queuedPromptCount: session.queuedPromptCount,
      children: session.treeStats,
      relatedWork: session.workDiscovery,
      ...(includeLastMessage
        ? {
            latestMessage: session.latestMessage
              ? {
                  type: session.latestMessage.type,
                  preview: preview!.text,
                  previewTruncated:
                    preview!.truncated || session.latestMessage.previewTruncated === true,
                }
              : null,
          }
        : {}),
      createdAt: session.createdAt,
      updatedAt: session.updatedAt,
    };
  });

  // The database order is already the useful discovery order. Spend the
  // separate preview budget in that order so the first page retains previews
  // for the most relevant rows and later rows remain discoverable by status.
  let budgetBytes = 0;
  const budgeted = includeLastMessage
    ? projected.map((session) => {
        const latestMessage = session.latestMessage;
        if (!latestMessage || latestMessage.preview === null) return session;
        const candidateBytes = Buffer.byteLength(latestMessage.preview, "utf8");
        if (budgetBytes + candidateBytes <= SESSION_DISCOVERY_PREVIEW_MAX_BYTES) {
          budgetBytes += candidateBytes;
          return session;
        }
        return {
          ...session,
          latestMessage: {
            ...latestMessage,
            preview: null,
            previewOmitted: true,
            previewOmissionReason: SESSION_DISCOVERY_PREVIEW_OMISSION_REASON,
            previewDrillDownTool: SESSION_DISCOVERY_PREVIEW_DRILL_DOWN_TOOL,
            previewDrillDownInput: sessionDiscoveryPreviewDrillDownInput(
              session.id,
              latestMessage.type,
            ),
          },
        };
      })
    : projected;

  let kept = budgeted;
  const build = () => {
    const previewBytes = includeLastMessage
      ? kept.reduce(
          (total, session) =>
            total +
            (session.latestMessage?.preview === null || !session.latestMessage
              ? 0
              : Buffer.byteLength(session.latestMessage.preview, "utf8")),
          0,
        )
      : 0;
    const previewOmittedCount = includeLastMessage
      ? kept.filter((session) => {
          const latestMessage = session.latestMessage;
          return (
            latestMessage != null &&
            "previewOmitted" in latestMessage &&
            latestMessage.previewOmitted === true
          );
        }).length
      : 0;
    const lastKept = kept.at(-1);
    const droppedForByteCap = kept.length < projected.length;
    const sourceLast = lastKept
      ? page.sessions.find((session) => session.id === lastKept.id)
      : undefined;
    const nextCursor = droppedForByteCap
      ? sourceLast
        ? encodeSessionDiscoveryCursor({
            orderBy: page.orderBy,
            sortRank: sourceLast.sortRank,
            sortRevision: sourceLast.sortRevision,
            sortAt: sourceLast.sortAt,
            id: sourceLast.id,
            snapshotAt: page.snapshotAt,
            snapshotRevision: page.snapshotRevision,
            updatedAfter: page.updatedAfter,
            filterHash: page.filterHash,
            ...(page.originSiteId ? { originSiteId: page.originSiteId } : {}),
          })
        : null
      : page.nextCursor
        ? encodeSessionDiscoveryCursor(page.nextCursor)
        : null;
    const result = {
      sessions: kept,
      total: page.total,
      hasMore: page.hasMore || droppedForByteCap,
      nextCursor,
      orderBy: page.orderBy,
      snapshotAt: page.snapshotAt,
      snapshotRevision: page.snapshotRevision,
      updatedAfter: page.updatedAfter,
      updatedThrough: page.updatedThrough,
      ...(includeLastMessage
        ? {
            latestMessagePreviewBudget: {
              bytes: previewBytes,
              maxBytes: SESSION_DISCOVERY_PREVIEW_MAX_BYTES,
              omittedCount: previewOmittedCount,
              truncated: previewOmittedCount > 0,
              omissionReason:
                previewOmittedCount > 0 ? SESSION_DISCOVERY_PREVIEW_OMISSION_REASON : null,
              drillDownTool: SESSION_DISCOVERY_PREVIEW_DRILL_DOWN_TOOL,
              drillDownInput: {
                includeTypes: ["user.message", "agent.message.completed"] as const,
                ...SESSION_DISCOVERY_PREVIEW_DRILL_DOWN_BASE_INPUT,
              },
            },
          }
        : {}),
      responseTruncated: droppedForByteCap,
      ...(droppedForByteCap
        ? {
            truncationReason: `response exceeded ${SESSION_DISCOVERY_PAGE_MAX_BYTES} bytes; continue with nextCursor`,
          }
        : {}),
      bytes: 0,
      maxBytes: SESSION_DISCOVERY_PAGE_MAX_BYTES,
    };
    for (let attempt = 0; attempt < 8; attempt += 1) {
      const measured = Buffer.byteLength(JSON.stringify(result, null, 2), "utf8");
      if (result.bytes === measured) break;
      result.bytes = measured;
    }
    return result;
  };

  let result = build();
  while (result.bytes > SESSION_DISCOVERY_PAGE_MAX_BYTES && kept.length > 1) {
    kept = kept.slice(0, -1);
    result = build();
  }
  if (result.bytes > SESSION_DISCOVERY_PAGE_MAX_BYTES) {
    throw new RangeError(
      `sessions_list metadata exceeds its ${SESSION_DISCOVERY_PAGE_MAX_BYTES}-byte envelope`,
    );
  }
  return result;
}
