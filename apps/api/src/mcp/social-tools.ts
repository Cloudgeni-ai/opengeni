import * as z4 from "zod/v4";
import type { AccessGrant, Permission } from "@opengeni/contracts";
import {
  type ApiRouteDeps,
  authorizedSocialConnectionsForGrant,
  nangoBackendsFor,
  nangoReplacedSocialProviders,
} from "@opengeni/core";
import { listSocialPosts, recordAuditEvent, recordSyncedSocialPosts } from "@opengeni/db";
import {
  assertSocialConnectionProvider,
  socialMentionsLive,
  socialOwnPostsLive,
  socialPostReply,
  socialSearchLive,
  socialThreadLive,
} from "../integrations/social-api";
import { isStorableDate } from "../http/common";
import type { PolicyMcpServer } from "./policy-server";
import type { McpServerOptions } from "./server-options";
import { ToolArgumentError } from "./tool-refusal";

const socialConnectionsListInput = { limit: z4.number().int().positive().optional() };

const socialPostsRecentInput = {
  connectionIds: z4.array(z4.string().uuid()).optional(),
  since: z4.string().optional(),
  windowHours: z4.number().int().positive().optional(),
  limit: z4.number().int().positive().optional(),
};

const socialDailyAnalysisContextInput = {
  connectionIds: z4.array(z4.string().uuid()).optional(),
  documentBaseIds: z4.array(z4.string().uuid()).optional(),
  since: z4.string().optional(),
  windowHours: z4.number().int().positive().optional(),
  limit: z4.number().int().positive().optional(),
};

const socialSearchLiveInput = {
  connectionId: z4.string().uuid(),
  query: z4.string().min(1).max(512),
  subreddit: z4.string().min(1).max(100).optional(),
  limit: z4.number().int().positive().optional(),
};

const socialMentionsLiveInput = {
  connectionId: z4.string().uuid(),
  sinceId: z4.string().optional(),
  limit: z4.number().int().positive().optional(),
};

const socialThreadFetchInput = {
  connectionId: z4.string().uuid(),
  id: z4.string().min(1).max(100),
  limit: z4.number().int().positive().optional(),
};

const socialAccountsListInput = { limit: z4.number().int().positive().optional() };

const socialSearchLiveInputSchema = {
  connectionId: z4.string().uuid(),
  query: z4.string().min(1).max(512),
  subreddit: z4.string().min(1).max(100).optional(),
  limit: z4.number().int().positive().optional(),
};

const socialMentionsLiveInputSchema = {
  connectionId: z4.string().uuid(),
  sinceId: z4.string().optional(),
  limit: z4.number().int().positive().optional(),
};

const socialThreadFetchInputSchema = {
  connectionId: z4.string().uuid(),
  id: z4.string().min(1).max(100),
  limit: z4.number().int().positive().optional(),
};

const socialPostsSyncInput = {
  connectionId: z4.string().uuid(),
  limit: z4.number().int().positive().optional(),
};

const socialPostReplyInput = {
  connectionId: z4.string().uuid(),
  inReplyToId: z4.string().min(1).max(100),
  text: z4.string().min(1).max(10000),
};

const socialPostsSyncInputSchema = {
  connectionId: z4.string().uuid(),
  limit: z4.number().int().positive().optional(),
};

const socialPostReplyInputSchema = {
  connectionId: z4.string().uuid(),
  inReplyToId: z4.string().min(1).max(100),
  text: z4.string().min(1).max(10000),
};

export function registerSocialConnectionTools(
  deps: ApiRouteDeps,
  grant: AccessGrant,
  options: McpServerOptions,
  server: PolicyMcpServer,
  json: (value: unknown) => { content: Array<{ type: "text"; text: string }> },
  can: (permission: Permission) => boolean,
): void {
  const liveDeps = { ...deps, onAccountUse: options.onAccountUse };
  let socialConnectionsPromise: ReturnType<typeof authorizedSocialConnectionsForGrant> | undefined;

  const authorizedSocialConnections = () =>
    (socialConnectionsPromise ??= authorizedSocialConnectionsForGrant({
      db: deps.db,
      grant,
      limit: 500,
    }));

  const requireAuthorizedSocialConnection = async (connectionId: string) => {
    const authority = (await authorizedSocialConnections()).find(
      ({ connection }) => connection.id === connectionId,
    );
    if (!authority)
      throw new ToolArgumentError(`Unknown or unavailable social connection: ${connectionId}`);
    // While Nango serves a provider, its native accounts are not used here.
    if (
      nangoReplacedSocialProviders(await nangoBackendsFor(deps.db, deps.settings)).has(
        authority.connection.provider,
      )
    )
      throw new ToolArgumentError(`Unknown or unavailable social connection: ${connectionId}`);
    return authority;
  };

  const nativeSocialProviders = (["x", "reddit"] as const).filter(
    (provider) => !options.nangoReplacedSocialProviders?.has(provider),
  );

  const requireAuthorizedSocialConnectionForProvider = async (
    provider: "x" | "reddit",
    connectionId: string,
  ) => {
    const authority = await requireAuthorizedSocialConnection(connectionId);
    assertSocialConnectionProvider(authority.connection, provider);
    return authority;
  };

  if (can("connections:read")) {
    server.registerTool(
      "social_connections_list",
      {
        description: "List connected social media accounts available for analysis.",
        inputSchema: socialConnectionsListInput,
      },
      async ({ limit }) =>
        json({
          connections: (await authorizedSocialConnections())
            .slice(0, boundedMcpLimit(limit))
            .map(({ connection }) => connection),
        }),
    );

    server.registerTool(
      "social_posts_recent",
      {
        description: "List recent social media posts imported or synced into the workspace.",
        inputSchema: socialPostsRecentInput,
      },
      async ({ connectionIds, since, windowHours, limit }) => {
        const authorized = await authorizedSocialConnections();
        const selected = connectionIds?.length
          ? connectionIds.map((id) => {
              const match = authorized.find(({ connection }) => connection.id === id);
              if (!match)
                throw new ToolArgumentError(`Unknown or unavailable social connection: ${id}`);
              return match;
            })
          : authorized;
        const personalSubjectId = selected.find(({ subjectId }) => subjectId)?.subjectId ?? null;
        const sinceDate = since
          ? parseMcpDate(since, "since")
          : new Date(Date.now() - (windowHours ?? 24) * 60 * 60 * 1000);
        return json({
          since: sinceDate.toISOString(),
          posts: await listSocialPosts(deps.db, {
            workspaceId: grant.workspaceId,
            subjectId: personalSubjectId,
            connectionIds: selected.map(({ connection }) => connection.id),
            since: sinceDate,
            limit: boundedMcpLimit(limit),
          }),
        });
      },
    );

    server.registerTool(
      "social_daily_analysis_context",
      {
        description:
          "Collect social account and recent post context for a daily marketing analysis run.",
        inputSchema: socialDailyAnalysisContextInput,
      },
      async ({ connectionIds, documentBaseIds, since, windowHours, limit }) => {
        const authorized = await authorizedSocialConnections();
        const allConnections = authorized.map(({ connection }) => connection);
        const selectedIds =
          connectionIds && connectionIds.length > 0 ? new Set(connectionIds) : null;
        const connections = selectedIds
          ? allConnections.filter((connection) => selectedIds.has(connection.id))
          : allConnections.filter((connection) => connection.status === "connected");
        if (selectedIds) {
          const foundIds = new Set(connections.map((connection) => connection.id));
          const missing = [...selectedIds].filter((id) => !foundIds.has(id));
          if (missing.length > 0) {
            throw new ToolArgumentError(`Unknown social connection IDs: ${missing.join(", ")}`);
          }
        }
        // Without a connection no posts are read, so any valid date will do.
        const sinceDate = since
          ? parseMcpDate(since, "since", { stored: connections.length > 0 })
          : new Date(Date.now() - (windowHours ?? 24) * 60 * 60 * 1000);
        const posts =
          connections.length > 0
            ? await listSocialPosts(deps.db, {
                workspaceId: grant.workspaceId,
                subjectId:
                  authorized.find(
                    ({ connection, subjectId }) =>
                      subjectId && connections.some((selected) => selected.id === connection.id),
                  )?.subjectId ?? null,
                connectionIds: connections.map((connection) => connection.id),
                since: sinceDate,
                limit: boundedMcpLimit(limit),
              })
            : [];
        return json({
          generatedAt: new Date().toISOString(),
          window: {
            since: sinceDate.toISOString(),
            until: new Date().toISOString(),
          },
          documentBaseIds: documentBaseIds ?? [],
          connections,
          posts,
          instructions: [
            "Use docs MCP search tools for the supplied documentBaseIds when brand, campaign, or audience knowledge is needed.",
            "Report data gaps explicitly when posts or metrics are missing.",
            "Do not infer unpublished metrics or hidden platform data.",
          ],
        });
      },
    );

    // Live provider reads (X / Reddit). Tokens are resolved and used entirely
    // host-side; the agent only ever sees normalized post payloads.
    server.registerTool(
      "social_search_live",
      {
        description:
          "Search live conversations on a connected social account (X recent search or Reddit search). Use social_connections_list first to find the connectionId. For Reddit, pass subreddit to scope the search.",
        inputSchema: socialSearchLiveInput,
      },
      async ({ connectionId, query, subreddit, limit }) => {
        const authority = await requireAuthorizedSocialConnection(connectionId);
        const result = await socialSearchLive(
          liveDeps,
          {
            workspaceId: grant.workspaceId,
            connectionId,
            subjectId: authority.subjectId,
          },
          { query, subreddit, limit },
        );
        return json({
          provider: result.connection.provider,
          posts: result.posts,
        });
      },
    );

    server.registerTool(
      "social_mentions_live",
      {
        description:
          "Fetch live mentions of the connected account (X mentions timeline, or the Reddit inbox with username mentions and comment replies).",
        inputSchema: socialMentionsLiveInput,
      },
      async ({ connectionId, sinceId, limit }) => {
        const authority = await requireAuthorizedSocialConnection(connectionId);
        const result = await socialMentionsLive(
          liveDeps,
          {
            workspaceId: grant.workspaceId,
            connectionId,
            subjectId: authority.subjectId,
          },
          { sinceId, limit },
        );
        return json({
          provider: result.connection.provider,
          posts: result.posts,
        });
      },
    );

    server.registerTool(
      "social_thread_fetch",
      {
        description:
          "Fetch a live conversation thread: for X pass a tweet id (returns the conversation), for Reddit pass a post id or t3_ fullname (returns the post plus top comments).",
        inputSchema: socialThreadFetchInput,
      },
      async ({ connectionId, id, limit }) => {
        const authority = await requireAuthorizedSocialConnection(connectionId);
        const result = await socialThreadLive(
          liveDeps,
          {
            workspaceId: grant.workspaceId,
            connectionId,
            subjectId: authority.subjectId,
          },
          { id, limit },
        );
        return json({
          provider: result.connection.provider,
          posts: result.posts,
        });
      },
    );

    // Provider-scoped aliases are the canonical tools advertised by the X and
    // Reddit Integration cards. The legacy social_* names remain available to

    // identity and reject a near-identical Connection from the other adapter.
    for (const provider of nativeSocialProviders) {
      const providerName = provider === "x" ? "X" : "Reddit";
      server.registerTool(
        `${provider}_accounts_list`,
        {
          description: `List the exact visible ${providerName} accounts available to this work.`,
          inputSchema: socialAccountsListInput,
        },
        async ({ limit }) =>
          json({
            connections: (await authorizedSocialConnections())
              .filter(
                ({ connection }) =>
                  connection.provider === provider && connection.status !== "disabled",
              )
              .slice(0, boundedMcpLimit(limit))
              .map(({ connection }) => connection),
          }),
      );
      server.registerTool(
        `${provider}_search_live`,
        {
          description:
            provider === "x"
              ? "Search recent X conversations through one exact connected X account."
              : "Search Reddit through one exact connected Reddit account; optionally scope to a subreddit.",
          inputSchema: socialSearchLiveInputSchema,
        },
        async ({ connectionId, query, subreddit, limit }) => {
          const authority = await requireAuthorizedSocialConnectionForProvider(
            provider,
            connectionId,
          );
          const result = await socialSearchLive(
            liveDeps,
            {
              workspaceId: grant.workspaceId,
              connectionId,
              subjectId: authority.subjectId,
            },
            { query, subreddit, limit },
          );
          return json({
            provider: result.connection.provider,
            posts: result.posts,
          });
        },
      );
      server.registerTool(
        `${provider}_mentions_live`,
        {
          description: `Fetch live ${providerName} mentions and replies through one exact connected account.`,
          inputSchema: socialMentionsLiveInputSchema,
        },
        async ({ connectionId, sinceId, limit }) => {
          const authority = await requireAuthorizedSocialConnectionForProvider(
            provider,
            connectionId,
          );
          const result = await socialMentionsLive(
            liveDeps,
            {
              workspaceId: grant.workspaceId,
              connectionId,
              subjectId: authority.subjectId,
            },
            { sinceId, limit },
          );
          return json({
            provider: result.connection.provider,
            posts: result.posts,
          });
        },
      );
      server.registerTool(
        `${provider}_thread_fetch`,
        {
          description: `Fetch one live ${providerName} conversation thread through an exact connected account.`,
          inputSchema: socialThreadFetchInputSchema,
        },
        async ({ connectionId, id, limit }) => {
          const authority = await requireAuthorizedSocialConnectionForProvider(
            provider,
            connectionId,
          );
          const result = await socialThreadLive(
            liveDeps,
            {
              workspaceId: grant.workspaceId,
              connectionId,
              subjectId: authority.subjectId,
            },
            { id, limit },
          );
          return json({
            provider: result.connection.provider,
            posts: result.posts,
          });
        },
      );
    }
  }

  // Writes are gated on connections:write (never in the default first-party
  // agent permission set) so scheduled tasks must opt in, and deployments can
  // additionally wrap posting in a requireApproval policy.
  if (can("connections:write")) {
    server.registerTool(
      "social_posts_sync",
      {
        description:
          "Sync the connected account's own recent posts from the provider into the workspace's social_posts store (idempotent), so social_posts_recent and daily analysis see fresh data.",
        inputSchema: socialPostsSyncInput,
      },
      async ({ connectionId, limit }) => {
        const authority = await requireAuthorizedSocialConnection(connectionId);
        const result = await socialOwnPostsLive(
          liveDeps,
          {
            workspaceId: grant.workspaceId,
            connectionId,
            subjectId: authority.subjectId,
          },
          { limit },
        );
        // A post without a provider timestamp is skipped rather than recorded
        // at sync time: publishedAt drives analysis windows, and the dedup
        // index would freeze a fabricated date forever.
        const datedPosts = result.posts.filter((post) => post.createdAt !== null);
        const synced = await recordSyncedSocialPosts(deps.db, {
          accountId: grant.accountId,
          workspaceId: grant.workspaceId,
          connectionId,
          subjectId: authority.subjectId,
          posts: datedPosts.map((post) => ({
            externalPostId: post.id,
            url: post.url,
            authorHandle: post.author,
            text: post.text,
            publishedAt: new Date(post.createdAt!),
            metrics: post.metrics,
          })),
        });
        return json({
          provider: result.connection.provider,
          fetched: result.posts.length,
          inserted: synced.inserted,
          skipped: synced.skipped,
          skippedMissingDate: result.posts.length - datedPosts.length,
        });
      },
    );

    server.registerTool(
      "social_post_reply",
      {
        description:
          "Publish a reply from the connected social account. X: inReplyToId is the tweet id to reply to. Reddit: inReplyToId is a fullname (t3_<post> or t1_<comment>). Draft and get approval before calling this — it posts publicly and immediately.",
        inputSchema: socialPostReplyInput,
      },
      async ({ connectionId, inReplyToId, text }) => {
        const authority = await requireAuthorizedSocialConnection(connectionId);
        const result = await socialPostReply(
          liveDeps,
          {
            workspaceId: grant.workspaceId,
            connectionId,
            subjectId: authority.subjectId,
          },
          { inReplyToId, text },
        );
        // Outbound publishes leave a durable, secret-free receipt (house
        // pattern: the Slack bot post audit), so who posted what where stays
        // answerable after the session is gone.
        await recordAuditEvent(deps.db, {
          accountId: grant.accountId,
          workspaceId: grant.workspaceId,
          subjectId: grant.subjectId,
          action: "social.post_reply",
          targetType: "social_connection",
          targetId: connectionId,
          metadata: {
            provider: result.connection.provider,
            inReplyToId,
            postedId: result.postedId,
            url: result.url,
          },
        });
        return json({
          provider: result.connection.provider,
          postedId: result.postedId,
          url: result.url,
        });
      },
    );

    for (const provider of nativeSocialProviders) {
      const providerName = provider === "x" ? "X" : "Reddit";
      server.registerTool(
        `${provider}_posts_sync`,
        {
          description: `Sync one exact connected ${providerName} account's recent posts into the workspace (idempotent).`,
          inputSchema: socialPostsSyncInputSchema,
        },
        async ({ connectionId, limit }) => {
          const authority = await requireAuthorizedSocialConnectionForProvider(
            provider,
            connectionId,
          );
          const result = await socialOwnPostsLive(
            liveDeps,
            {
              workspaceId: grant.workspaceId,
              connectionId,
              subjectId: authority.subjectId,
            },
            { limit },
          );
          const datedPosts = result.posts.filter((post) => post.createdAt !== null);
          const synced = await recordSyncedSocialPosts(deps.db, {
            accountId: grant.accountId,
            workspaceId: grant.workspaceId,
            connectionId,
            subjectId: authority.subjectId,
            posts: datedPosts.map((post) => ({
              externalPostId: post.id,
              url: post.url,
              authorHandle: post.author,
              text: post.text,
              publishedAt: new Date(post.createdAt!),
              metrics: post.metrics,
            })),
          });
          return json({
            provider: result.connection.provider,
            fetched: result.posts.length,
            inserted: synced.inserted,
            skipped: synced.skipped,
            skippedMissingDate: result.posts.length - datedPosts.length,
          });
        },
      );
      server.registerTool(
        `${provider}_post_reply`,
        {
          description: `Publish a reply from one exact connected ${providerName} account. This is a public write and should require approval.`,
          inputSchema: socialPostReplyInputSchema,
        },
        async ({ connectionId, inReplyToId, text }) => {
          const authority = await requireAuthorizedSocialConnectionForProvider(
            provider,
            connectionId,
          );
          const result = await socialPostReply(
            liveDeps,
            {
              workspaceId: grant.workspaceId,
              connectionId,
              subjectId: authority.subjectId,
            },
            { inReplyToId, text },
          );
          await recordAuditEvent(deps.db, {
            accountId: grant.accountId,
            workspaceId: grant.workspaceId,
            subjectId: grant.subjectId,
            action: "social.post_reply",
            targetType: "social_connection",
            targetId: connectionId,
            metadata: {
              provider: result.connection.provider,
              adapterTool: `${provider}_post_reply`,
              inReplyToId,
              postedId: result.postedId,
              url: result.url,
            },
          });
          return json({
            provider: result.connection.provider,
            postedId: result.postedId,
            url: result.url,
          });
        },
      );
    }
  }
}

function boundedMcpLimit(limit: number | undefined): number {
  if (!limit || !Number.isFinite(limit)) {
    return 100;
  }
  return Math.min(500, Math.max(1, Math.floor(limit)));
}

function parseMcpDate(raw: string, label: string, options = { stored: true }): Date {
  const date = new Date(raw);
  if (Number.isNaN(date.getTime())) {
    throw new ToolArgumentError(`${label} must be an ISO date-time`);
  }
  if (options.stored && !isStorableDate(date)) {
    throw new ToolArgumentError(`${label} must be an ISO date-time in the years 0001 to 9999`);
  }
  return date;
}
