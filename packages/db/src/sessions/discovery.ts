import {
  type Session,
  type SessionAuthorizationListScope,
  type SessionEventType,
  type SessionGoalStatus,
  type SessionStatus,
  SessionStatus as SessionStatusSchema,
  WORK_CLAIM_DISCOVERY_DEFAULT_LIMIT,
  WORK_CLAIM_DISCOVERY_LIMIT,
  WORK_DISCOVERY_QUERY_MAX_CHARS,
  WORK_DISCOVERY_RECENT_HOURS_MAX,
  WorkClaimCanonicalKey,
  type WorkClaimDiscoverySummary,
  WorkClaimDiscoverySummary as WorkClaimDiscoverySummarySchema,
  WorkClaimNamespace,
  type WorkClaimSubjectFilter,
  WorkClaimSubjectType,
  WorkDiscoveryMatch as WorkDiscoveryMatchSchema,
  type WorkDiscoveryProjection,
  normalizeWorkClaimCanonicalKey,
  normalizeWorkClaimNamespace,
  projectGoalStoppedBySessionFailure,
} from "@opengeni/contracts";
import { type SQL, and, desc, eq, inArray, isNull, notInArray, sql } from "drizzle-orm";
import type { PgTransactionConfig } from "drizzle-orm/pg-core";
import { createHash } from "node:crypto";
import { z } from "zod";
import * as schema from "../schema";
import { type Database, rawRows, withWorkspaceRls, withWorkspaceSubjectRls } from "../database";
import { decodeActivityXid, encodeActivityXid, isActivityXidToken } from "../session-activity-xid";
import {
  SESSION_DISCOVERY_CONTROL_TITLE_MAX_CHARS,
  type SessionDiscoveryControl,
  evaluateSessionDiscoveryControls,
} from "../session-control/discovery-control";
import {
  projectSessionTextPrefix,
  sessionMcpProgressScalarIsEncodedSql,
  sessionTextStoragePrefixChars,
} from "../session-mcp-progress";
import { excludeUnclaimedHumanPromptEventFilter } from "../session-prompt-visibility";
import { normalizeSessionActivityRevision } from "./list-cursors";
import {
  sessionAuthorizationScopeFilter,
  sessionIdsCoveredByAuthorizationRoots,
  sessionMineSql,
} from "./list-filters";
import { EMPTY_SESSION_TREE_STATS, sessionTreeStatsForSessions } from "./tree-stats";

export type SessionDiscoveryOrderBy = "createdAt" | "updatedAt" | "relevance";

export type SessionDiscoveryCursor = {
  /** Site provenance is bound for chronological as well as relevance lists. */
  originSiteId?: string;
  orderBy: SessionDiscoveryOrderBy;
  /** Stable rank class for relevance order; null for chronological order. */
  sortRank: number | null;
  /** Decimal database activity revision; zero is the legacy/created-order bucket. */
  sortRevision: string;
  /** Exact PostgreSQL timestamp text (including microseconds), not a JS Date. */
  sortAt: string;
  id: string;
  /** Created-order timestamp ceiling; retained as diagnostic context for updated order. */
  snapshotAt: string;
  /** First-page revision fence: later activity belongs to the next incremental scan. */
  snapshotRevision: string;
  /** Incremental revision scope is cursor-bound and cannot change on continuation. */
  updatedAfter: string | null;
  /** SHA-256 of normalized relevance filters; null for chronological order. */
  filterHash: string | null;
};

export const SESSION_DISCOVERY_GOAL_MAX_CHARS = 600;

export const SESSION_DISCOVERY_MESSAGE_MAX_CHARS = 600;

/** Who can see a session: only its owner, or everyone in the workspace. */
export type SessionDiscoveryVisibility = "private" | "workspace";

export type SessionDiscoverySummary = {
  id: string;
  title: string | null;
  titleOriginalChars: number | null;
  visibility: SessionDiscoveryVisibility;
  /** Archived to long-term storage: read-only, still readable. */
  archived: boolean;
  channelId?: string | null;
  parentSessionId: string | null;
  rootSessionId: string;
  nestedAgentDepth: number;
  status: SessionStatus;
  effectiveControl: SessionDiscoveryControl;
  goal: {
    status: SessionGoalStatus;
    text: string;
    textOriginalChars: number;
  } | null;
  queuedPromptCount: number;
  treeStats: NonNullable<Session["treeStats"]>;
  latestMessage: {
    type: SessionEventType;
    preview: string | null;
    previewOriginalChars: number | null;
    /** The stored text was longer than what was read, by an unknown amount. */
    previewTruncated?: true;
  } | null;
  workDiscovery: WorkDiscoveryProjection;
  createdAt: string;
  updatedAt: string;
  /** Internal exact revision key; omitted from the MCP row projection. */
  sortRevision: string;
  /** Internal exact keyset timestamp; omitted from the MCP row projection. */
  sortAt: string;
  /** Internal stable relevance class; omitted from public row projections. */
  sortRank: number | null;
};

function projectSessionDiscoveryControlForRelatedAccess(
  control: SessionDiscoveryControl,
  sessionId: string,
  access: "target" | "root",
): SessionDiscoveryControl {
  if (
    access === "root" ||
    control.primaryBlocker?.kind !== "session" ||
    control.primaryBlocker.sessionId === sessionId
  ) {
    return control;
  }
  return {
    ...control,
    primaryBlocker: {
      kind: "session",
      displayName: "An ancestor session",
      displayNameOriginalChars: "An ancestor session".length,
    },
    additionalBlockerCount: 0,
  };
}

const SESSION_DISCOVERY_QUERY_CONTROL_CHARACTERS = /[\u0000-\u001f\u007f-\u009f]/u;

type NormalizedSessionDiscoveryFilters = {
  originSiteId: string | null;
  query: string | null;
  statuses: SessionStatus[];
  activeOnly: boolean;
  recentHours: number | null;
  rootSessionId: string | null;
  channelId: string | null | undefined;
  parentSessionId: string | null | undefined;
  subject: WorkClaimSubjectFilter | null;
  /** The app's Mine filter: chats the caller started or prompted. */
  mineOnly: boolean;
  visibility: SessionDiscoveryVisibility | null;
};

type SessionDiscoveryPageRow = {
  id: string | null;
  title: string | null;
  titleOriginalChars: number | string | null;
  visibility: string | null;
  archived: boolean | null;
  channelId?: string | null;
  parentSessionId: string | null;
  rootSessionId: string | null;
  nestedAgentDepth: number | string | null;
  status: string | null;
  createdAt: Date | string | null;
  updatedAt: Date | string | null;
  sortRevision: string | null;
  sortAt: string | null;
  sortRank: number | string | null;
  matchClass: string | null;
  matchedField: string | null;
  scoreBand: string | null;
  matchedClaimId: string | null;
  total: number | string;
};

type SessionDiscoveryClaimRow = {
  sessionId: string;
  id: string;
  subjectNamespace: string;
  subjectType: string;
  canonicalKey: string;
  displayLabel: string | null;
  role: string;
  state: string;
  revision: number | string;
  provenance: string;
  versionKind: string | null;
  versionValue: string | null;
  observedAt: Date | string;
  updatedAt: Date | string;
  settledAt: Date | string | null;
  availableCount: number | string;
};

function normalizeSessionDiscoveryQuery(value: string | undefined): string | null {
  if (value === undefined) return null;
  const canonical = value.normalize("NFKC");
  if (SESSION_DISCOVERY_QUERY_CONTROL_CHARACTERS.test(canonical)) {
    throw new Error("sessions_list query must not contain control characters");
  }
  const normalized = canonical.trim().replace(/\s+/gu, " ").toLowerCase();
  if (!normalized) return null;
  if (Array.from(normalized).length > WORK_DISCOVERY_QUERY_MAX_CHARS) {
    throw new Error(
      `sessions_list query must be at most ${WORK_DISCOVERY_QUERY_MAX_CHARS} characters`,
    );
  }
  return normalized;
}

function normalizeSessionDiscoverySubject(
  value: WorkClaimSubjectFilter | undefined,
): WorkClaimSubjectFilter | null {
  if (!value) return null;
  return {
    namespace: WorkClaimNamespace.parse(normalizeWorkClaimNamespace(value.namespace)),
    type: WorkClaimSubjectType.parse(value.type),
    canonicalKey: WorkClaimCanonicalKey.parse(normalizeWorkClaimCanonicalKey(value.canonicalKey)),
  };
}

function normalizeSessionDiscoveryFilters(options: {
  originSiteId?: string;
  query?: string;
  search?: string;
  statuses?: SessionStatus[];
  activeOnly?: boolean;
  recentHours?: number;
  rootSessionId?: string;
  channelId?: string | null;
  parentSessionId?: string | null;
  subject?: WorkClaimSubjectFilter;
  mineOnly?: boolean;
  visibility?: SessionDiscoveryVisibility;
}): NormalizedSessionDiscoveryFilters {
  const query = normalizeSessionDiscoveryQuery(options.query ?? options.search);
  if (
    options.query !== undefined &&
    options.search !== undefined &&
    normalizeSessionDiscoveryQuery(options.query) !== normalizeSessionDiscoveryQuery(options.search)
  ) {
    throw new Error("sessions_list query and legacy search filter do not match");
  }
  const statuses = [...new Set(options.statuses ?? [])]
    .map((status) => SessionStatusSchema.parse(status))
    .sort();
  const recentHours = options.recentHours ?? null;
  if (
    recentHours !== null &&
    (!Number.isSafeInteger(recentHours) ||
      recentHours < 1 ||
      recentHours > WORK_DISCOVERY_RECENT_HOURS_MAX)
  ) {
    throw new Error(
      `sessions_list recentHours must be an integer between 1 and ${WORK_DISCOVERY_RECENT_HOURS_MAX}`,
    );
  }
  const subject = normalizeSessionDiscoverySubject(options.subject);
  if (query && subject) {
    throw new Error("sessions_list query cannot be combined with an exact subject filter");
  }
  return {
    query,
    originSiteId: options.originSiteId ?? null,
    statuses,
    activeOnly: options.activeOnly === true,
    recentHours,
    rootSessionId: options.rootSessionId ?? null,
    channelId: options.channelId,
    parentSessionId: Object.prototype.hasOwnProperty.call(options, "parentSessionId")
      ? (options.parentSessionId ?? null)
      : undefined,
    subject,
    mineOnly: options.mineOnly === true,
    visibility:
      options.visibility === undefined
        ? null
        : z.enum(["private", "workspace"]).parse(options.visibility),
  };
}

function sessionDiscoveryFilterHash(filters: NormalizedSessionDiscoveryFilters): string {
  return createHash("sha256")
    .update(
      JSON.stringify({
        query: filters.query,
        ...(filters.originSiteId ? { originSiteId: filters.originSiteId } : {}),
        statuses: filters.statuses,
        activeOnly: filters.activeOnly,
        recentHours: filters.recentHours,
        rootSessionId: filters.rootSessionId,
        parentSessionId:
          filters.parentSessionId === undefined ? { any: true } : filters.parentSessionId,
        ...(filters.channelId !== undefined ? { channelId: filters.channelId } : {}),
        subject: filters.subject,
        // Added later: present only when set, so earlier relevance cursors keep their hash.
        ...(filters.mineOnly ? { mineOnly: true } : {}),
        ...(filters.visibility ? { visibility: filters.visibility } : {}),
      }),
    )
    .digest("hex");
}

function sessionDiscoverySubjectDigest(subject: WorkClaimSubjectFilter): string {
  return createHash("sha256")
    .update(`${subject.namespace}\u001f${subject.type}\u001f${subject.canonicalKey}`, "utf8")
    .digest("hex");
}

function sessionDiscoveryIso(value: Date | string): string {
  return (value instanceof Date ? value : new Date(value)).toISOString();
}

async function selectSessionDiscoveryPageRows(
  db: Database,
  workspaceId: string,
  options: {
    limit: number;
    orderBy: SessionDiscoveryOrderBy;
    cursor?: SessionDiscoveryCursor;
    snapshotAt: string;
    snapshotRevision: string;
    updatedAfter: string | null;
    subjectId?: string;
    /** Whose chats mineOnly keeps; defaults to subjectId. */
    mineSubjectId?: string;
    authorizationScope?: SessionAuthorizationListScope;
    filters: NormalizedSessionDiscoveryFilters;
  },
): Promise<{ rows: SessionDiscoveryPageRow[]; total: number; watermark: string }> {
  const authorizationFilters: SQL[] = [eq(schema.sessions.workspaceId, workspaceId)];
  if (options.subjectId) {
    authorizationFilters.push(sql`not exists (
      select 1
      from ${schema.slackInteractions} private_slack_interaction
      where private_slack_interaction.workspace_id = ${schema.sessions.workspaceId}
        and private_slack_interaction.session_reservation_id = ${schema.sessions.rootSessionId}
        and private_slack_interaction.visibility = 'private'
        and private_slack_interaction.owning_subject_id <> ${options.subjectId}
    )`);
  } else {
    // Missing subject context must fail closed for Slack-private roots. Public
    // and ordinary workspace-shared discovery remains available to internal
    // callers that do not carry a human subject.
    authorizationFilters.push(sql`not exists (
      select 1
      from ${schema.slackInteractions} private_slack_interaction
      where private_slack_interaction.workspace_id = ${schema.sessions.workspaceId}
        and private_slack_interaction.session_reservation_id = ${schema.sessions.rootSessionId}
        and private_slack_interaction.visibility = 'private'
    )`);
  }
  if (options.authorizationScope) {
    authorizationFilters.push(sessionAuthorizationScopeFilter(options.authorizationScope));
  }
  if (options.filters.statuses.length > 0) {
    authorizationFilters.push(inArray(schema.sessions.status, options.filters.statuses));
  }
  if (options.filters.originSiteId) {
    authorizationFilters.push(
      eq(schema.sessions.siteId, options.filters.originSiteId),
      sql`${schema.sessions.siteAccessRootId} is not null`,
    );
  } else {
    const ownRoot = options.authorizationScope?.agentAccessViewer?.callerRootSessionId;
    authorizationFilters.push(
      ownRoot
        ? sql`(${schema.sessions.siteAccessRootId} is null OR ${schema.sessions.rootSessionId} = ${ownRoot}::uuid)`
        : sql`${schema.sessions.siteAccessRootId} is null`,
    );
  }
  if (options.filters.activeOnly) {
    authorizationFilters.push(notInArray(schema.sessions.status, ["failed", "cancelled"]));
  }
  if (options.filters.mineOnly) {
    const mineSubjectId = options.mineSubjectId ?? options.subjectId;
    if (!mineSubjectId) throw new Error("sessions_list mineOnly requires a caller identity");
    authorizationFilters.push(sessionMineSql(mineSubjectId));
  }
  if (options.filters.visibility) {
    authorizationFilters.push(
      eq(
        schema.sessions.visibility,
        options.filters.visibility === "private" ? "user_private" : "workspace_shared",
      ),
    );
  }
  if (options.filters.recentHours !== null) {
    authorizationFilters.push(
      sql`${schema.sessionEventCursors.activityAt} >= ${options.snapshotAt}::text::timestamptz
        - (${options.filters.recentHours}::integer * interval '1 hour')`,
    );
  }
  if (options.filters.channelId !== undefined) {
    authorizationFilters.push(
      options.filters.channelId === null
        ? isNull(schema.sessions.channelId)
        : eq(schema.sessions.channelId, options.filters.channelId),
    );
  }
  if (options.filters.rootSessionId) {
    authorizationFilters.push(eq(schema.sessions.rootSessionId, options.filters.rootSessionId));
  }
  if (options.filters.parentSessionId !== undefined) {
    authorizationFilters.push(
      options.filters.parentSessionId === null
        ? isNull(schema.sessions.parentSessionId)
        : eq(schema.sessions.parentSessionId, options.filters.parentSessionId),
    );
  }
  authorizationFilters.push(
    options.orderBy === "createdAt"
      ? sql`${schema.sessions.createdAt} <= ${options.snapshotAt}::text::timestamptz`
      : options.orderBy === "relevance"
        ? sql`${schema.sessionEventCursors.activityXid} < (select watermark from activity_window)`
        : sql`true`,
  );
  if (options.updatedAfter !== null) {
    authorizationFilters.push(
      sql`${schema.sessionEventCursors.activityXid} >= ${decodeActivityXid(options.updatedAfter)}::xid8`,
    );
  }
  const authorizedPredicate = and(...authorizationFilters) ?? sql`false`;
  const claimStatePredicate =
    options.filters.activeOnly || options.filters.recentHours === null
      ? sql`${schema.sessionWorkClaims.state} = 'active'`
      : sql`(${schema.sessionWorkClaims.state} = 'active' or
          ${schema.sessionWorkClaims.updatedAt} >= ${options.snapshotAt}::text::timestamptz
            - (${options.filters.recentHours}::integer * interval '1 hour'))`;
  const subjectDigest = options.filters.subject
    ? sessionDiscoverySubjectDigest(options.filters.subject)
    : null;
  const subjectScopePredicate = options.filters.subject
    ? sql`exists (
        select 1
        from ${schema.sessionWorkClaims}
        where ${schema.sessionWorkClaims.workspaceId} = ${workspaceId}
          and ${schema.sessionWorkClaims.sessionId} = authorized_sessions.id
          and ${schema.sessionWorkClaims.subjectNamespace} = ${options.filters.subject.namespace}
          and ${schema.sessionWorkClaims.subjectType} = ${options.filters.subject.type}
          and ${schema.sessionWorkClaims.subjectDigest} = ${subjectDigest}
          and ${claimStatePredicate}
      )`
    : sql`true`;

  const rankingCtes = options.filters.subject
    ? sql`,
      match_candidates as materialized (
        select
          subject_scoped_sessions.id as session_id,
          0::integer as match_rank,
          'exact_subject'::text as match_class,
          'subject'::text as matched_field,
          'exact'::text as score_band,
          ${schema.sessionWorkClaims.id} as matched_claim_id,
          ${schema.sessionWorkClaims.updatedAt} as matched_claim_updated_at
        from subject_scoped_sessions
        join ${schema.sessionWorkClaims}
          on ${schema.sessionWorkClaims.workspaceId} = ${workspaceId}
         and ${schema.sessionWorkClaims.sessionId} = subject_scoped_sessions.id
         and ${schema.sessionWorkClaims.subjectNamespace} = ${options.filters.subject.namespace}
         and ${schema.sessionWorkClaims.subjectType} = ${options.filters.subject.type}
         and ${schema.sessionWorkClaims.subjectDigest} = ${subjectDigest}
         and ${claimStatePredicate}
      ),
      best_matches as materialized (
        select distinct on (session_id)
          session_id, match_rank, match_class, matched_field, score_band, matched_claim_id
        from match_candidates
        order by session_id, match_rank, matched_claim_updated_at desc, matched_claim_id desc
      )`
    : options.filters.query
      ? sql`,
        search_input as materialized (
          select
            lower(${options.filters.query}::text) as normalized_query,
            websearch_to_tsquery('simple', ${options.filters.query}::text) as ts_query
        ),
        match_candidates as materialized (
          select
            subject_scoped_sessions.id as session_id,
            case
              when lower(search_session.title) = search_input.normalized_query then 10
              when starts_with(lower(search_session.title), search_input.normalized_query) then 11
              else 12
            end::integer as match_rank,
            'title'::text as match_class,
            'title'::text as matched_field,
            case
              when lower(search_session.title) = search_input.normalized_query then 'exact'
              else 'strong'
            end::text as score_band,
            null::uuid as matched_claim_id,
            null::timestamptz as matched_claim_updated_at
          from subject_scoped_sessions
          join ${schema.sessions} search_session
            on search_session.workspace_id = ${workspaceId}
           and search_session.id = subject_scoped_sessions.id
          cross join search_input
          where search_session.title is not null
            and (
              lower(search_session.title) = search_input.normalized_query
              or starts_with(lower(search_session.title), search_input.normalized_query)
              or to_tsvector('simple', search_session.title) @@ search_input.ts_query
            )

          union all

          select
            subject_scoped_sessions.id as session_id,
            case
              when lower(${schema.sessionGoals.text}) = search_input.normalized_query then 20
              when starts_with(
                lower(${schema.sessionGoals.text}), search_input.normalized_query
              ) then 21
              else 22
            end::integer as match_rank,
            'goal'::text as match_class,
            'goal'::text as matched_field,
            case
              when lower(${schema.sessionGoals.text}) = search_input.normalized_query then 'exact'
              else 'strong'
            end::text as score_band,
            null::uuid as matched_claim_id,
            null::timestamptz as matched_claim_updated_at
          from subject_scoped_sessions
          join ${schema.sessionGoals}
            on ${schema.sessionGoals.workspaceId} = ${workspaceId}
           and ${schema.sessionGoals.sessionId} = subject_scoped_sessions.id
           and ${schema.sessionGoals.status} = 'active'
          cross join search_input
          where lower(${schema.sessionGoals.text}) = search_input.normalized_query
             or starts_with(lower(${schema.sessionGoals.text}), search_input.normalized_query)
             or to_tsvector('simple', ${schema.sessionGoals.text}) @@ search_input.ts_query

          union all

          select
            subject_scoped_sessions.id as session_id,
            (
              case when ${schema.sessionWorkClaims.state} = 'active' then 30 else 40 end
              + case
                  when lower(${schema.sessionWorkClaims.canonicalKey}) = search_input.normalized_query
                    or lower(coalesce(${schema.sessionWorkClaims.displayLabel}, '')) = search_input.normalized_query then 0
                  when starts_with(
                    lower(${schema.sessionWorkClaims.canonicalKey}),
                    search_input.normalized_query
                  ) or starts_with(
                    lower(coalesce(${schema.sessionWorkClaims.displayLabel}, '')),
                    search_input.normalized_query
                  ) then 1
                  else 2
                end
            )::integer as match_rank,
            'fuzzy'::text as match_class,
            case
              when lower(coalesce(${schema.sessionWorkClaims.displayLabel}, '')) = search_input.normalized_query
                or starts_with(
                  lower(coalesce(${schema.sessionWorkClaims.displayLabel}, '')),
                  search_input.normalized_query
                )
                or to_tsvector('simple', coalesce(${schema.sessionWorkClaims.displayLabel}, '')) @@ search_input.ts_query
                then 'claim_label'
              else 'claim_key'
            end::text as matched_field,
            case
              when lower(${schema.sessionWorkClaims.canonicalKey}) = search_input.normalized_query
                or lower(coalesce(${schema.sessionWorkClaims.displayLabel}, '')) = search_input.normalized_query then 'exact'
              when starts_with(
                lower(${schema.sessionWorkClaims.canonicalKey}), search_input.normalized_query
              ) or starts_with(
                lower(coalesce(${schema.sessionWorkClaims.displayLabel}, '')),
                search_input.normalized_query
              ) then 'strong'
              else 'related'
            end::text as score_band,
            ${schema.sessionWorkClaims.id} as matched_claim_id,
            ${schema.sessionWorkClaims.updatedAt} as matched_claim_updated_at
          from subject_scoped_sessions
          join ${schema.sessionWorkClaims}
            on ${schema.sessionWorkClaims.workspaceId} = ${workspaceId}
           and ${schema.sessionWorkClaims.sessionId} = subject_scoped_sessions.id
           and ${claimStatePredicate}
          cross join search_input
          where lower(${schema.sessionWorkClaims.canonicalKey}) = search_input.normalized_query
             or starts_with(
                  lower(${schema.sessionWorkClaims.canonicalKey}),
                  search_input.normalized_query
                )
             or to_tsvector(
                  'simple',
                  ${schema.sessionWorkClaims.canonicalKey} || ' '
                    || coalesce(${schema.sessionWorkClaims.displayLabel}, '')
                ) @@ search_input.ts_query
             or lower(coalesce(${schema.sessionWorkClaims.displayLabel}, '')) = search_input.normalized_query
             or starts_with(
                  lower(coalesce(${schema.sessionWorkClaims.displayLabel}, '')),
                  search_input.normalized_query
                )
        ),
        best_matches as materialized (
          select distinct on (session_id)
            session_id, match_rank, match_class, matched_field, score_band, matched_claim_id
          from match_candidates
          order by session_id, match_rank, matched_claim_updated_at desc nulls last,
            matched_claim_id desc nulls last
        )`
      : sql``;
  const rankedCte =
    options.orderBy === "relevance"
      ? sql`,
        ranked_sessions as materialized (
          select
            subject_scoped_sessions.*,
            best_matches.match_rank,
            best_matches.match_class,
            best_matches.matched_field,
            best_matches.score_band,
            best_matches.matched_claim_id
          from subject_scoped_sessions
          join best_matches on best_matches.session_id = subject_scoped_sessions.id
        )`
      : sql`,
        ranked_sessions as materialized (
          select
            subject_scoped_sessions.*,
            null::integer as match_rank,
            null::text as match_class,
            null::text as matched_field,
            null::text as score_band,
            null::uuid as matched_claim_id
          from subject_scoped_sessions
        )`;
  const cursorPredicate = !options.cursor
    ? sql`true`
    : options.orderBy === "relevance"
      ? sql`(
          ranked_sessions.match_rank > ${options.cursor.sortRank}::integer
          or (
            ranked_sessions.match_rank = ${options.cursor.sortRank}::integer
            and (
              ranked_sessions.activity_xid < ${options.cursor.sortRevision}::text::xid8
              or (
                ranked_sessions.activity_xid = ${options.cursor.sortRevision}::text::xid8
                and (
                  ranked_sessions.updated_at < ${options.cursor.sortAt}::text::timestamptz
                  or (
                    ranked_sessions.updated_at = ${options.cursor.sortAt}::text::timestamptz
                    and ranked_sessions.id < ${options.cursor.id}::uuid
                  )
                )
              )
            )
          )
        )`
      : options.orderBy === "updatedAt"
        ? sql`(
            ranked_sessions.activity_xid < ${options.cursor.sortRevision}::text::xid8
            or (
              ranked_sessions.activity_xid = ${options.cursor.sortRevision}::text::xid8
              and (
                ranked_sessions.updated_at < ${options.cursor.sortAt}::text::timestamptz
                or (
                  ranked_sessions.updated_at = ${options.cursor.sortAt}::text::timestamptz
                  and ranked_sessions.id < ${options.cursor.id}::uuid
                )
              )
            )
          )`
        : sql`(
            ranked_sessions.created_at < ${options.cursor.sortAt}::text::timestamptz
            or (
              ranked_sessions.created_at = ${options.cursor.sortAt}::text::timestamptz
              and ranked_sessions.id < ${options.cursor.id}::uuid
            )
          )`;
  const pageOrder =
    options.orderBy === "relevance"
      ? sql`ranked_sessions.match_rank asc, ranked_sessions.activity_xid desc,
          ranked_sessions.updated_at desc, ranked_sessions.id desc`
      : options.orderBy === "updatedAt"
        ? sql`ranked_sessions.activity_xid desc, ranked_sessions.updated_at desc,
            ranked_sessions.id desc`
        : sql`ranked_sessions.created_at desc, ranked_sessions.id desc`;
  const outerOrder =
    options.orderBy === "relevance"
      ? sql`page."sortRank" asc nulls last, page."sortRevision"::xid8 desc nulls last,
          page."sortAt"::timestamptz desc nulls last, page.id desc nulls last`
      : options.orderBy === "updatedAt"
        ? sql`page."sortRevision"::xid8 desc nulls last,
            page."sortAt"::timestamptz desc nulls last, page.id desc nulls last`
        : sql`page."sortAt"::timestamptz desc nulls last, page.id desc nulls last`;
  const sortRevision =
    options.orderBy === "createdAt" ? sql`'0'::text` : sql`ranked_sessions.activity_xid::text`;
  const sortAt =
    options.orderBy === "createdAt"
      ? sql`to_char(ranked_sessions.created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`
      : sql`to_char(ranked_sessions.updated_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;

  const result = await rawRows<SessionDiscoveryPageRow & { watermark: string }>(
    db,
    sql`
      with activity_window as materialized (
        -- xmin and the rows share this statement's MVCC snapshot. A lower xid
        -- that commits late is >= this token and is replayed on the next poll.
        -- Keep page one's watermark across continuation pages: advancing it on
        -- a later page could skip an interleaved commit above that page's keyset.
        select ${options.cursor ? sql`${decodeActivityXid(options.snapshotRevision)}::xid8` : options.orderBy === "relevance" ? sql`pg_snapshot_xmax(pg_current_snapshot())` : sql`pg_snapshot_xmin(pg_current_snapshot())`} as watermark
      ), authorized_sessions as materialized (
        select
          ${schema.sessions.id} as id,
          ${schema.sessions.title} as title,
          ${schema.sessions.visibility} as visibility,
          ${schema.sessions.archivedAt} is not null as archived,
          ${schema.sessions.channelId} as channel_id,
          ${schema.sessions.parentSessionId} as parent_session_id,
          ${schema.sessions.rootSessionId} as root_session_id,
          ${schema.sessions.nestedAgentDepth} as nested_agent_depth,
          ${schema.sessions.status} as status,
          ${schema.sessions.createdAt} as created_at,
          ${schema.sessionEventCursors.activityAt} as updated_at,
          ${schema.sessionEventCursors.activityXid} as activity_xid
        from ${schema.sessions}
        join ${schema.sessionEventCursors}
          on ${schema.sessionEventCursors.workspaceId} = ${schema.sessions.workspaceId}
          and ${schema.sessionEventCursors.sessionId} = ${schema.sessions.id}
        where ${authorizedPredicate}
      ),
      subject_scoped_sessions as materialized (
        select * from authorized_sessions where ${subjectScopePredicate}
      )
      ${rankingCtes}
      ${rankedCte}
      select
        page.id,
        page.title,
        page."titleOriginalChars",
        page.visibility,
        page.archived,
        page."channelId",
        page."parentSessionId",
        page."rootSessionId",
        page."nestedAgentDepth",
        page.status,
        page."createdAt",
        page."updatedAt",
        page."sortRevision",
        page."sortAt",
        page."sortRank",
        page."matchClass",
        page."matchedField",
        page."scoreBand",
        page."matchedClaimId",
        totals.total,
        activity_window.watermark::text as watermark
      from activity_window cross join (select count(*)::integer as total from ranked_sessions) totals
      left join lateral (
        select
          ranked_sessions.id,
          left(ranked_sessions.title, ${SESSION_DISCOVERY_CONTROL_TITLE_MAX_CHARS}) as title,
          char_length(ranked_sessions.title)::integer as "titleOriginalChars",
          ranked_sessions.visibility,
          ranked_sessions.archived,
          ranked_sessions.channel_id as "channelId",
          ranked_sessions.parent_session_id as "parentSessionId",
          ranked_sessions.root_session_id as "rootSessionId",
          ranked_sessions.nested_agent_depth as "nestedAgentDepth",
          ranked_sessions.status,
          ranked_sessions.created_at as "createdAt",
          ranked_sessions.updated_at as "updatedAt",
          ${sortRevision} as "sortRevision",
          ${sortAt} as "sortAt",
          ranked_sessions.match_rank as "sortRank",
          ranked_sessions.match_class as "matchClass",
          ranked_sessions.matched_field as "matchedField",
          ranked_sessions.score_band as "scoreBand",
          ranked_sessions.matched_claim_id as "matchedClaimId"
        from ranked_sessions
        where ${cursorPredicate}
        order by ${pageOrder}
        limit ${options.limit + 1}
      ) page on true
      order by ${outerOrder}
    `,
  );
  const total = Number(result[0]?.total ?? 0);
  return { rows: result.filter((row) => row.id !== null), total, watermark: result[0]!.watermark };
}

async function sessionDiscoveryClaimsForSessions(
  db: Database,
  workspaceId: string,
  sessionIds: string[],
  options: {
    snapshotAt: string;
    activeOnly: boolean;
    recentHours: number | null;
    limit: number;
    matchedClaimIds: ReadonlyMap<string, string | null>;
  },
): Promise<Map<string, { claims: WorkClaimDiscoverySummary[]; truncated: boolean }>> {
  if (sessionIds.length === 0 || options.limit < 1) return new Map();
  const claimStatePredicate =
    options.activeOnly || options.recentHours === null
      ? sql`${schema.sessionWorkClaims.state} = 'active'`
      : sql`(${schema.sessionWorkClaims.state} = 'active' or
          ${schema.sessionWorkClaims.updatedAt} >= ${options.snapshotAt}::text::timestamptz
            - (${options.recentHours}::integer * interval '1 hour'))`;
  const rows = await rawRows<SessionDiscoveryClaimRow>(
    db,
    sql`
      with requested_sessions(session_id, matched_claim_id) as (
        values ${sql.join(
          sessionIds.map(
            (sessionId) =>
              sql`(${sessionId}::uuid, ${options.matchedClaimIds.get(sessionId) ?? null}::uuid)`,
          ),
          sql`, `,
        )}
      )
      select
        requested_sessions.session_id as "sessionId",
        claim.id,
        claim.subject_namespace as "subjectNamespace",
        claim.subject_type as "subjectType",
        claim.canonical_key as "canonicalKey",
        claim.display_label as "displayLabel",
        claim.role,
        claim.state,
        claim.revision,
        claim.provenance,
        claim.version_kind as "versionKind",
        claim.version_value as "versionValue",
        claim.observed_at as "observedAt",
        claim.updated_at as "updatedAt",
        claim.settled_at as "settledAt",
        claim.available_count as "availableCount"
      from requested_sessions
      cross join lateral (
        select
          ${schema.sessionWorkClaims.id} as id,
          ${schema.sessionWorkClaims.subjectNamespace} as subject_namespace,
          ${schema.sessionWorkClaims.subjectType} as subject_type,
          ${schema.sessionWorkClaims.canonicalKey} as canonical_key,
          ${schema.sessionWorkClaims.displayLabel} as display_label,
          ${schema.sessionWorkClaims.role} as role,
          ${schema.sessionWorkClaims.state} as state,
          ${schema.sessionWorkClaims.revision} as revision,
          ${schema.sessionWorkClaims.provenance} as provenance,
          ${schema.sessionWorkClaims.versionKind} as version_kind,
          ${schema.sessionWorkClaims.versionValue} as version_value,
          ${schema.sessionWorkClaims.observedAt} as observed_at,
          ${schema.sessionWorkClaims.updatedAt} as updated_at,
          ${schema.sessionWorkClaims.settledAt} as settled_at,
          count(*) over()::integer as available_count
        from ${schema.sessionWorkClaims}
        where ${schema.sessionWorkClaims.workspaceId} = ${workspaceId}
          and ${schema.sessionWorkClaims.sessionId} = requested_sessions.session_id
          and ${claimStatePredicate}
        order by
          (
            requested_sessions.matched_claim_id is not null
            and ${schema.sessionWorkClaims.id} = requested_sessions.matched_claim_id
          ) desc,
          (${schema.sessionWorkClaims.state} = 'active') desc,
          ${schema.sessionWorkClaims.updatedAt} desc,
          ${schema.sessionWorkClaims.id} desc
        limit ${options.limit}
      ) claim
      order by requested_sessions.session_id,
        (
          requested_sessions.matched_claim_id is not null
          and claim.id = requested_sessions.matched_claim_id
        ) desc,
        (claim.state = 'active') desc, claim.updated_at desc, claim.id desc
    `,
  );
  const grouped = new Map<string, { claims: WorkClaimDiscoverySummary[]; truncated: boolean }>();
  for (const row of rows) {
    const entry = grouped.get(row.sessionId) ?? {
      claims: [],
      truncated: false,
    };
    entry.claims.push(
      WorkClaimDiscoverySummarySchema.parse({
        id: row.id,
        sessionId: row.sessionId,
        subject: {
          namespace: row.subjectNamespace,
          type: row.subjectType,
          canonicalKey: row.canonicalKey,
          displayLabel: row.displayLabel,
        },
        role: row.role,
        state: row.state,
        revision: Number(row.revision),
        provenance: row.provenance,
        version:
          row.versionKind === null || row.versionValue === null
            ? null
            : { kind: row.versionKind, value: row.versionValue },
        observedAt: sessionDiscoveryIso(row.observedAt),
        updatedAt: sessionDiscoveryIso(row.updatedAt),
        settledAt: row.settledAt === null ? null : sessionDiscoveryIso(row.settledAt),
      }),
    );
    entry.truncated = Number(row.availableCount) > options.limit;
    grouped.set(row.sessionId, entry);
  }
  return grouped;
}

/**
 * Compact-by-construction discovery projection for the first-party
 * `sessions_list` MCP tool. It never selects instructions, resources, tools,
 * MCP metadata, repositories, settings, or full event/history bodies.
 */
export async function listSessionDiscoverySummaries(
  db: Database,
  workspaceId: string,
  options: {
    originSiteId?: string;
    limit: number;
    cursor?: SessionDiscoveryCursor;
    includeLastMessage?: boolean;
    orderBy?: SessionDiscoveryOrderBy;
    updatedAfter?: string;
    channelId?: string | null;
    parentSessionId?: string | null;
    rootSessionId?: string;
    query?: string;
    /** @deprecated use query; retained for the existing topology route. */
    search?: string;
    statuses?: SessionStatus[];
    activeOnly?: boolean;
    recentHours?: number;
    subject?: WorkClaimSubjectFilter;
    /** The app's Mine filter (chats the caller started or prompted); needs subjectId. */
    mineOnly?: boolean;
    /** The person mineOnly means when it is not subjectId: an agent attempt's
     * calls carry the worker's subject, and Mine is the person its turn acts for. */
    mineSubjectId?: string;
    visibility?: SessionDiscoveryVisibility;
    claimLimit?: number;
    /** Skip advisory claim reads on plain MCP browse or an operator-disabled rollout.
     * Omitted retains the REST/UI legacy evidence default. */
    includeWorkDiscovery?: boolean;
    subjectId?: string;
    authorizationScope?: SessionAuthorizationListScope;
  },
): Promise<{
  sessions: SessionDiscoverySummary[];
  hasMore: boolean;
  nextCursor: SessionDiscoveryCursor | null;
  total: number;
  orderBy: SessionDiscoveryOrderBy;
  snapshotAt: string;
  snapshotRevision: string;
  updatedThrough: string | null;
  updatedAfter: string | null;
  /** Internal relevance cursor binding; omitted from row projections. */
  filterHash: string | null;
  originSiteId?: string;
}> {
  const limit = Math.max(1, Math.min(100, Math.floor(options.limit)));
  const claimLimit = Math.max(
    1,
    Math.min(
      WORK_CLAIM_DISCOVERY_LIMIT,
      Math.floor(options.claimLimit ?? WORK_CLAIM_DISCOVERY_DEFAULT_LIMIT),
    ),
  );
  const filters = normalizeSessionDiscoveryFilters(options);
  const relevanceRequested = filters.query !== null || filters.subject !== null;
  const orderBy =
    options.orderBy ?? options.cursor?.orderBy ?? (relevanceRequested ? "relevance" : "createdAt");
  if (relevanceRequested && orderBy !== "relevance") {
    throw new Error("sessions_list query and exact subject filters require relevance order");
  }
  if (!relevanceRequested && orderBy === "relevance") {
    throw new Error("sessions_list relevance order requires query or an exact subject filter");
  }
  const filterHash = relevanceRequested ? sessionDiscoveryFilterHash(filters) : null;
  const readPage = async (scopedDb: Database) => {
    if (options.cursor && (options.cursor.originSiteId ?? null) !== filters.originSiteId) {
      throw new Error("sessions_list cursor app filter does not match the request");
    }
    const requestedUpdatedAfter = options.updatedAfter ?? options.cursor?.updatedAfter ?? null;
    const updatedAfter =
      requestedUpdatedAfter === null
        ? null
        : normalizeSessionActivityRevision(requestedUpdatedAfter, "updatedAfter");
    if (options.cursor?.orderBy !== undefined && options.cursor.orderBy !== orderBy) {
      throw new Error("sessions_list cursor order does not match the request");
    }
    if (options.cursor && options.cursor.updatedAfter !== updatedAfter) {
      throw new Error("sessions_list cursor incremental filter does not match the request");
    }
    if (updatedAfter !== null && orderBy !== "updatedAt") {
      throw new Error("sessions_list updatedAfter requires orderBy=updatedAt");
    }
    if (options.cursor && orderBy === "relevance") {
      if (
        !Number.isSafeInteger(options.cursor.sortRank) ||
        options.cursor.sortRank === null ||
        options.cursor.sortRank < 0
      ) {
        throw new Error("sessions_list relevance cursor rank is invalid");
      }
      if (options.cursor.filterHash !== filterHash) {
        throw new Error("sessions_list cursor relevance filters do not match the request");
      }
    } else if (
      options.cursor &&
      (options.cursor.sortRank !== null || options.cursor.filterHash !== null)
    ) {
      throw new Error("sessions_list chronological cursor cannot carry relevance fields");
    }
    const cursor =
      orderBy !== "createdAt" &&
      (!options.cursor || !isActivityXidToken(options.cursor.snapshotRevision))
        ? undefined
        : options.cursor;
    const snapshotAt =
      cursor?.snapshotAt ??
      (
        await rawRows<{ value: string }>(
          scopedDb,
          // The transaction-start cutoff is no later than any statement or
          // repeatable-read snapshot used below. Later rows therefore belong
          // to the next traversal instead of entering this cursor mid-scan.
          sql`select to_char(transaction_timestamp() at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as value`,
        )
      )[0]!.value;
    // For a new traversal the SQL page statement captures its own xmin.
    let snapshotRevision = cursor?.snapshotRevision ?? "0";
    const cursorSortRevision = cursor
      ? normalizeSessionActivityRevision(cursor.sortRevision, "cursor sort revision")
      : null;
    if (
      orderBy === "createdAt" &&
      options.cursor &&
      (cursorSortRevision !== "0" ||
        options.cursor.snapshotRevision !== "0" ||
        options.cursor.sortRank !== null ||
        options.cursor.filterHash !== null)
    ) {
      throw new Error("sessions_list created-order cursor cannot carry activity revisions");
    }
    const selected = await selectSessionDiscoveryPageRows(scopedDb, workspaceId, {
      limit,
      orderBy,
      ...(cursor ? { cursor } : {}),
      snapshotAt,
      snapshotRevision,
      updatedAfter,
      ...(options.subjectId ? { subjectId: options.subjectId } : {}),
      ...(options.mineSubjectId ? { mineSubjectId: options.mineSubjectId } : {}),
      ...(options.authorizationScope ? { authorizationScope: options.authorizationScope } : {}),
      filters,
    });
    snapshotRevision = orderBy === "createdAt" ? "0" : encodeActivityXid(selected.watermark);
    const hasMore = selected.rows.length > limit;
    const page = selected.rows.slice(0, limit);
    const ids = page.map((row) => row.id!);
    if (ids.length === 0) {
      return {
        sessions: [],
        hasMore: false,
        nextCursor: null,
        total: selected.total,
        orderBy,
        snapshotAt,
        snapshotRevision,
        updatedThrough: orderBy === "updatedAt" ? snapshotRevision : null,
        updatedAfter,
        filterHash,
      };
    }

    const rootRelatedIds = await sessionIdsCoveredByAuthorizationRoots(
      scopedDb,
      workspaceId,
      ids,
      options.authorizationScope,
    );
    const controls = await evaluateSessionDiscoveryControls(scopedDb, workspaceId, ids);
    const treeStats = await sessionTreeStatsForSessions(scopedDb, workspaceId, [...rootRelatedIds]);
    const includeWorkDiscovery = options.includeWorkDiscovery !== false;
    const workClaims = includeWorkDiscovery
      ? await sessionDiscoveryClaimsForSessions(scopedDb, workspaceId, ids, {
          snapshotAt,
          activeOnly: filters.activeOnly,
          recentHours: filters.recentHours,
          limit: claimLimit,
          matchedClaimIds: new Map(page.map((row) => [row.id!, row.matchedClaimId] as const)),
        })
      : new Map<string, { claims: WorkClaimDiscoverySummary[]; truncated: boolean }>();
    const goals = await scopedDb
      .select({
        sessionId: schema.sessionGoals.sessionId,
        status: schema.sessionGoals.status,
        text: sql<string>`left(${schema.sessionGoals.text}, ${SESSION_DISCOVERY_GOAL_MAX_CHARS})`,
        textOriginalChars: sql<number>`char_length(${schema.sessionGoals.text})::integer`,
      })
      .from(schema.sessionGoals)
      .where(
        and(
          eq(schema.sessionGoals.workspaceId, workspaceId),
          inArray(schema.sessionGoals.sessionId, ids),
        ),
      );
    const goalsBySession = new Map(goals.map((goal) => [goal.sessionId, goal]));
    const queueCounts = await scopedDb
      .select({
        sessionId: schema.sessionTurns.sessionId,
        count: sql<number>`count(*)::int`,
      })
      .from(schema.sessionTurns)
      .where(
        and(
          eq(schema.sessionTurns.workspaceId, workspaceId),
          inArray(schema.sessionTurns.sessionId, ids),
          eq(schema.sessionTurns.status, "queued"),
          inArray(schema.sessionTurns.source, ["user", "api"]),
        ),
      )
      .groupBy(schema.sessionTurns.sessionId);
    const queueBySession = new Map(
      queueCounts.map((entry) => [entry.sessionId, Number(entry.count)]),
    );
    // Read enough stored characters to decode the preview: a string PostgreSQL
    // cannot hold literally is stored encoded, and cutting it would show base64.
    const latestText = sql`coalesce(
      ${schema.sessionEvents.payload}->>'text',
      ${schema.sessionEvents.payload}->>'message',
      ${schema.sessionEvents.payload}->>'content'
    )`;
    const latestMessages = options.includeLastMessage
      ? await scopedDb
          .selectDistinctOn([schema.sessionEvents.sessionId], {
            sessionId: schema.sessionEvents.sessionId,
            type: schema.sessionEvents.type,
            // Extract only the bounded textual preview in PostgreSQL. Selecting
            // the JSON payload here would re-materialize the exact multi-MB
            // event bodies this compact discovery path exists to avoid.
            codecVersion: schema.sessionEvents.payloadCodecVersion,
            storedPrefix: sql<string | null>`left(${latestText}, case
              when ${schema.sessionEvents.payloadCodecVersion} is null
                then ${SESSION_DISCOVERY_MESSAGE_MAX_CHARS}::integer
              else ${sessionTextStoragePrefixChars(SESSION_DISCOVERY_MESSAGE_MAX_CHARS)}::integer
            end)`,
            storedChars: sql<number | null>`char_length(${latestText})::integer`,
            encoded: sessionMcpProgressScalarIsEncodedSql(
              latestText,
              schema.sessionEvents.payloadCodecVersion,
            ),
          })
          .from(schema.sessionEvents)
          .where(
            and(
              eq(schema.sessionEvents.workspaceId, workspaceId),
              inArray(schema.sessionEvents.sessionId, ids),
              inArray(schema.sessionEvents.type, ["user.message", "agent.message.completed"]),
              excludeUnclaimedHumanPromptEventFilter(workspaceId),
            ),
          )
          .orderBy(schema.sessionEvents.sessionId, desc(schema.sessionEvents.sequence))
      : [];
    const latestBySession = new Map(latestMessages.map((entry) => [entry.sessionId, entry]));
    const sessions = page.map((row): SessionDiscoverySummary => {
      const sessionId = row.id!;
      const control = controls.get(sessionId);
      if (!control) throw new Error(`Effective control missing for session ${sessionId}`);
      const relatedAccess = rootRelatedIds.has(sessionId) ? "root" : "target";
      const goal = goalsBySession.get(sessionId);
      const latest = latestBySession.get(sessionId);
      const latestPreview = latest
        ? projectSessionTextPrefix(
            latest.storedPrefix,
            latest.storedChars === null ? null : Number(latest.storedChars),
            latest.codecVersion,
            latest.encoded,
            SESSION_DISCOVERY_MESSAGE_MAX_CHARS,
          )
        : null;
      const claims = workClaims.get(sessionId) ?? {
        claims: [],
        truncated: false,
      };
      const match =
        !includeWorkDiscovery ||
        row.matchClass === null ||
        row.matchedField === null ||
        row.scoreBand === null
          ? null
          : WorkDiscoveryMatchSchema.parse({
              class: row.matchClass,
              field: row.matchedField,
              scoreBand: row.scoreBand,
              claimId: row.matchedClaimId,
            });
      return {
        id: sessionId,
        title: row.title,
        titleOriginalChars: row.titleOriginalChars === null ? null : Number(row.titleOriginalChars),
        visibility: row.visibility === "user_private" ? "private" : "workspace",
        archived: row.archived === true,
        channelId: row.channelId ?? null,
        parentSessionId: relatedAccess === "root" ? row.parentSessionId : null,
        rootSessionId: relatedAccess === "root" ? row.rootSessionId! : sessionId,
        nestedAgentDepth: Number(row.nestedAgentDepth),
        status: row.status as SessionStatus,
        effectiveControl: projectSessionDiscoveryControlForRelatedAccess(
          control,
          sessionId,
          relatedAccess,
        ),
        goal: goal
          ? {
              status: projectGoalStoppedBySessionFailure(goal, row.status as SessionStatus)
                .status as SessionGoalStatus,
              text: goal.text,
              textOriginalChars: Number(goal.textOriginalChars),
            }
          : null,
        queuedPromptCount: queueBySession.get(sessionId) ?? 0,
        treeStats:
          relatedAccess === "root"
            ? (treeStats.get(sessionId) ?? EMPTY_SESSION_TREE_STATS)
            : EMPTY_SESSION_TREE_STATS,
        latestMessage:
          latest && latestPreview
            ? {
                type: latest.type as SessionEventType,
                preview: latestPreview.text,
                previewOriginalChars: latestPreview.originalChars,
                ...(latestPreview.textTruncated ? { previewTruncated: true as const } : {}),
              }
            : null,
        workDiscovery: {
          claims: claims.claims,
          claimsTruncated: claims.truncated,
          match,
          possibleOverlap: match !== null,
          advisoryOnly: true,
          noAdditionalAccess: true,
        },
        createdAt: sessionDiscoveryIso(row.createdAt!),
        updatedAt: sessionDiscoveryIso(row.updatedAt!),
        sortRevision: row.sortRevision!,
        sortAt: row.sortAt!,
        sortRank: row.sortRank === null ? null : Number(row.sortRank),
      };
    });
    const last = page.at(-1);
    return {
      sessions,
      hasMore,
      nextCursor:
        hasMore && last
          ? {
              orderBy,
              sortRank: last.sortRank === null ? null : Number(last.sortRank),
              sortRevision: last.sortRevision!,
              sortAt: last.sortAt!,
              id: last.id!,
              snapshotAt,
              snapshotRevision,
              updatedAfter,
              filterHash,
              ...(filters.originSiteId ? { originSiteId: filters.originSiteId } : {}),
            }
          : null,
      total: selected.total,
      orderBy,
      snapshotAt,
      snapshotRevision,
      updatedThrough: orderBy === "updatedAt" ? snapshotRevision : null,
      updatedAfter,
      filterHash,
      ...(filters.originSiteId ? { originSiteId: filters.originSiteId } : {}),
    };
  };
  const transactionConfig: PgTransactionConfig =
    orderBy === "createdAt"
      ? { isolationLevel: "read committed", accessMode: "read only" }
      : { isolationLevel: "repeatable read", accessMode: "read only" };
  return options.subjectId
    ? await withWorkspaceSubjectRls(db, workspaceId, options.subjectId, readPage, transactionConfig)
    : await withWorkspaceRls(db, workspaceId, readPage, transactionConfig);
}

export type SessionDiscoveryAncestor = {
  id: string;
  title: string | null;
  titleOriginalChars: number | null;
};

/**
 * Return bounded root-to-parent paths for a bounded discovery result page.
 * Authorization is re-applied to every ancestor so exact-session grants never
 * acquire parent metadata merely by searching for their target.
 */
export async function listSessionDiscoveryAncestorPaths(
  db: Database,
  workspaceId: string,
  sessionIds: string[],
  authorizationScope?: SessionAuthorizationListScope,
  subjectId?: string,
): Promise<Map<string, SessionDiscoveryAncestor[]>> {
  const targetIds = [...new Set(sessionIds)].slice(0, 100);
  if (targetIds.length === 0) return new Map();
  const readPaths = async (scopedDb: Database) => {
    const authorizationFilters: SQL[] = [eq(schema.sessions.workspaceId, workspaceId)];
    authorizationFilters.push(
      subjectId
        ? sql`not exists (
            select 1
            from ${schema.slackInteractions} private_slack_interaction
            where private_slack_interaction.workspace_id = ${schema.sessions.workspaceId}
              and private_slack_interaction.session_reservation_id = ${schema.sessions.rootSessionId}
              and private_slack_interaction.visibility = 'private'
              and private_slack_interaction.owning_subject_id <> ${subjectId}
          )`
        : sql`not exists (
            select 1
            from ${schema.slackInteractions} private_slack_interaction
            where private_slack_interaction.workspace_id = ${schema.sessions.workspaceId}
              and private_slack_interaction.session_reservation_id = ${schema.sessions.rootSessionId}
              and private_slack_interaction.visibility = 'private'
          )`,
    );
    if (authorizationScope) {
      authorizationFilters.push(sessionAuthorizationScopeFilter(authorizationScope));
    }
    const authorizedPredicate = and(...authorizationFilters) ?? sql`false`;
    const rows = await rawRows<{
      targetId: string;
      id: string;
      title: string | null;
      titleOriginalChars: number | string | null;
      depth: number | string;
      cycle: boolean;
    }>(
      scopedDb,
      sql`
      with recursive authorized_sessions as materialized (
        select
          ${schema.sessions.id} as id,
          ${schema.sessions.parentSessionId} as parent_session_id,
          ${schema.sessions.title} as title
        from ${schema.sessions}
        where ${authorizedPredicate}
      ),
      lineage as (
        select
          target.id as target_id,
          target.id,
          target.parent_session_id,
          target.title,
          0::integer as depth,
          array[target.id]::uuid[] as path,
          false as cycle
        from authorized_sessions target
        where ${inArray(sql`target.id`, targetIds)}

        union all

        select
          child.target_id,
          parent.id,
          parent.parent_session_id,
          parent.title,
          child.depth + 1,
          child.path || parent.id,
          parent.id = any(child.path)
        from lineage child
        join authorized_sessions parent on parent.id = child.parent_session_id
        where not child.cycle
          and child.depth < 64
      )
      select
        target_id as "targetId",
        id,
        left(title, ${SESSION_DISCOVERY_CONTROL_TITLE_MAX_CHARS}) as title,
        char_length(title)::integer as "titleOriginalChars",
        depth,
        cycle
      from lineage
      where depth > 0
      order by target_id, depth desc
    `,
    );
    const result = new Map<string, SessionDiscoveryAncestor[]>();
    for (const row of rows) {
      if (row.cycle) continue;
      const path = result.get(row.targetId) ?? [];
      path.push({
        id: row.id,
        title: row.title,
        titleOriginalChars: row.titleOriginalChars === null ? null : Number(row.titleOriginalChars),
      });
      result.set(row.targetId, path);
    }
    return result;
  };
  return subjectId
    ? await withWorkspaceSubjectRls(db, workspaceId, subjectId, readPaths)
    : await withWorkspaceRls(db, workspaceId, readPaths);
}
