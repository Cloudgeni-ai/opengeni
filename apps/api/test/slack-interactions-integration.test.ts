// opengeni:test-bounds-tolerate-load: the bounds are lengths, text positions and event sequences
import { createHash, createHmac, randomBytes } from "node:crypto";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { environmentsEncryptionKeyBytes, type Settings } from "@opengeni/config";
import {
  DEFAULT_FIRST_PARTY_MCP_TOOLS,
  type AccessGrant,
  OPENGENI_SLACK_BOT_CREDENTIAL_LABEL,
  OPENGENI_SLACK_BOT_CREDENTIAL_ROLE,
  OPENGENI_SLACK_BOT_REQUIRED_SCOPES,
  OPENGENI_SLACK_BOT_REQUESTED_SCOPES,
  OPENGENI_SLACK_BOT_IDENTITY_SCOPE,
  sessionMetadataUnattended,
  slackAgentNameKey,
  type HumanInputQuestion,
  type Permission,
  type SessionEvent,
  type WorkspaceSlackOrchestrationNoticeSettings,
  type WorkspaceSlackReactionSummonSettings,
} from "@opengeni/contracts";
import {
  addSessionSystemUpdate,
  prepareConnectorActionApproval,
  acceptSessionApprovalDecision,
  applyCreditDebitAfterUse,
  applyCreditLedgerEntry,
  checkWorkspaceAllowance,
  applySessionTurnSettlement,
  appendSessionEvents,
  transitionSessionVisibility,
  bootstrapWorkspace,
  claimSessionWorkForAttempt,
  createConnection,
  createDb,
  createAgent,
  createRig,
  createSession,
  recordSlackBotDirectMessage,
  recordSlackBotDirectMessageThread,
  setOrganizationSlackBotAccess,
  setWorkspaceDefaultRig,
  bindAuthorizedGitHubInstallationRepositories,
  claimSlackBotPostOperation,
  enableCapabilityInstallation,
  upsertCapabilityCatalogItem,
  saveNewSessionDraftInTransaction,
  withWorkspaceSubjectRls,
  encryptEnvironmentValue,
  getLatestSessionModelForSubject,
  getOrCreateSlackInteraction,
  getSlackBotUserLink,
  getSessionForSubject,
  getWorkspaceGrant,
  postSecretUseApprovalCard,
  requestSecretUseApproval,
  createWorkspace,
  insertSlackAgent,
  resolveSlackTargetAuthority,
  updateSlackAgent,
  getSlackChannelRoute,
  grantWorkspaceAccess,
  listInboundEvents,
  upsertSlackChannelRoute,
  setWorkspaceAllowance,
  setMemberAllowance,
  settleSessionAttemptInterruptions,
  synchronizeCanonicalHumanLoginBindings,
  mutateSessionControlInTransaction,
  updateSlackTaskPolicy,
  updateWorkspaceSettings,
  withWorkspaceSessionActivityRls,
  enqueueSlackInteractionInbox,
  listSlackThreadMessagesSinceLastInvocation,
  type DbClient,
  type SlackInteraction,
} from "@opengeni/db";
import {
  acceptSessionUserMessage,
  listOwnConnectionAccountsForGrant,
  personalConnectionDelegationSourceForGrant,
  createSlackEventSource,
  createSessionForRequest,
  settleSlackEventRecordings,
  updateSessionTitle,
  type ApiRouteDeps,
  type AppDependencies,
  type SessionWorkflowClient,
} from "@opengeni/core";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { MemoryEventBus } from "@opengeni/testing/fakes";
import { testSettings } from "@opengeni/testing/settings";
import type { ObjectHead, ObjectStorage } from "@opengeni/storage";
import { sql } from "drizzle-orm";
import { Hono } from "hono";
import {
  createSlackUserLinkToken,
  verifySlackUserLinkToken,
} from "../src/integrations/slack-interactions/user-links";
import { slackApprovalCard } from "../src/integrations/slack-interactions/control-cards";
import { drainSlackInteractionsOnce } from "../src/integrations/slack-interactions/pump";
import {
  handOffSlackAgentChat,
  listSlackAgentChatsForSession,
  suggestSlackAgentForChat,
} from "../src/integrations/slack-interactions/agent-handoff";
import { registerSlackInteractionRoutes } from "../src/integrations/slack-interactions/routes";
import {
  slackTaskFirstPartyMcpTools,
  SLACK_SESSION_INSTRUCTIONS,
} from "../src/integrations/slack-interactions/session-policy";
import { SLACK_AGENT_SUGGESTION_ASK_ACTION_ID } from "../src/integrations/slack-agents";
import { proposeSlackAgentFromChat } from "../src/integrations/slack-agent-proposals";
import {
  assertSlackTaskUploadTarget,
  uploadSlackTaskFile,
} from "../src/integrations/slack-task-file-upload";
import { createApp } from "../src/app";
import {
  slackMrkdwnFromMarkdown,
  slackMrkdwnKeepingClaudeCiteTags,
  slackMrkdwnKeepingObjectLinks,
  slackMrkdwnKeepingProviderTracking,
  slackObjectLinkUrl,
} from "../src/integrations/slack-mrkdwn";
import {
  OPEN_SLACK_AGENT_FIRST_PARTY_MCP_TOOLS,
  openSlackAgentGrant,
  openSlackAgentSubjectId,
} from "../src/integrations/slack-open-agents";
import { saveSlackBotUserLink } from "../../../packages/db/test/helpers/slack-rows";

const requireRealDatabase = process.env.OPENGENI_REQUIRE_REAL_DB === "1";
const signingMaterial = ["slack", "interaction", crypto.randomUUID()].join("-");
const encryptionKey = randomBytes(32).toString("base64");
const authorizationHeaderName = ["author", "ization"].join("");
const bearerScheme = ["Bear", "er"].join("");
const SLACK_READ_ONLY_CONTEXT_TOOLS = [
  "slack_bot_list_channels",
  "slack_bot_channel_history",
  "slack_bot_thread_replies",
  "slack_bot_list_users",
  "slack_bot_list_files",
  "slack_bot_file_info",
  "slack_bot_file_content",
  "slack_bot_upload_file",
] as const;

test("Slack context selection deduplicates defaults and respects the deployment ceiling", () => {
  const workspaceSettings = {
    sessionToolDefaults: {
      firstPartyMcpTools: ["sessions_list", "slack_bot_list_channels", "slack_bot_channel_history"],
    },
  };
  const selected = slackTaskFirstPartyMcpTools(testSettings(), workspaceSettings);
  expect(selected).toEqual(["sessions_list", ...SLACK_READ_ONLY_CONTEXT_TOOLS]);
  expect(new Set(selected).size).toBe(selected.length);
  expect(selected.filter((tool) => tool === "slack_bot_list_channels")).toHaveLength(1);
  expect(selected).not.toContain("slack_bot_post_message");
  expect(selected).not.toContain("slack_bot_delete_message");
  // A workspace's own defaults may leave out tools the deployment default has;
  // a chat started from Slack still gets its whole read surface.
  expect(
    slackTaskFirstPartyMcpTools(testSettings(), {
      sessionToolDefaults: { firstPartyMcpTools: ["sessions_list"] },
    }),
  ).toEqual(["sessions_list", ...SLACK_READ_ONLY_CONTEXT_TOOLS]);

  const restricted = slackTaskFirstPartyMcpTools(
    testSettings({
      allowedFirstPartyMcpTools: ["sessions_list", "slack_bot_thread_replies"],
    }),
    workspaceSettings,
  );
  expect(restricted).toEqual(["sessions_list", "slack_bot_thread_replies"]);
  expect(restricted).not.toContain("slack_bot_list_channels");
  expect(restricted).not.toContain("slack_bot_channel_history");
});

let available = true;
let shared: SharedTestDatabase | null = null;
let client: DbClient;

beforeAll(async () => {
  shared = await acquireSharedTestDatabase("slack-interactions-api");
  if (!shared) {
    if (requireRealDatabase) {
      throw new Error(
        "[slack-interactions-api] OPENGENI_REQUIRE_REAL_DB=1 but PostgreSQL is unavailable",
      );
    }
    available = false;
    return;
  }
  client = createDb(shared.appUrl);
}, 180_000);

afterAll(async () => {
  await client?.close();
  await shared?.release();
}, 180_000);

type SlackPost = {
  channel: string;
  text: string;
  blocks: unknown[] | null;
  threadTimestamp: string | null;
  clientMessageId: string | null;
  timestamp: string;
  /** The name a post was signed with, for a chat posting as itself. */
  username?: string | null;
};

type SlackCall = {
  method: string;
  channel: string | null;
  timestamp: string | null;
  latest?: string | null;
  inclusive?: string | null;
};

type SlackHomePublication = {
  userId: string;
  hash: string | null;
  view: { type: string; blocks: unknown[] };
};

type SlackReactionContextPage = {
  messages: Array<Record<string, unknown>>;
  nextCursor?: string;
  error?: string;
  status?: number;
  retryAfterSeconds?: number;
};

type SlackReactionContext = SlackReactionContextPage & {
  pages?: Record<string, SlackReactionContextPage>;
};

type SlackPostPause = {
  entered: Promise<void>;
  release: () => void;
};

type SlackHomePause = SlackPostPause;

type SlackPrivateFileFixture = {
  channelId: string;
  filename: string;
  contentType: "image/png" | "image/jpeg" | "image/webp";
  bytes: Uint8Array;
};

/** People the fake Slack knows by name; everyone else has no profile. */
const SLACK_TEST_DISPLAY_NAMES = new Map([["U0SAM", "Sam Lee"]]);

function fakeSlack(
  deniedChannels: Set<string> = new Set(),
  options: {
    failAfterAcceptTexts?: Set<string>;
    sharedChannels?: Set<string>;
    mpimChannels?: Set<string>;
    installationTeamId?: string;
    externalTeamId?: string;
    externalUserIds?: Set<string>;
    guestUserIds?: Set<string>;
  } = {},
) {
  const posts: SlackPost[] = [];
  const postAttempts: SlackPost[] = [];
  const homePublications: SlackHomePublication[] = [];
  const openedViews: { triggerId: string; view: Record<string, unknown> }[] = [];
  const viewOpenFailure: { error: string | null } = { error: null };
  const homeViewHashes = new Map<string, string>();
  const calls: SlackCall[] = [];
  const reactionContexts = new Map<string, SlackReactionContext>();
  const privateFiles = new Map<string, SlackPrivateFileFixture>();
  const privateFileFetches: string[] = [];
  let nextChannelInfoPause:
    | {
        channelId: string;
        signalEntered: () => void;
        released: Promise<void>;
      }
    | undefined;
  const channelInfoPauseAfterFile = new Map<
    string,
    {
      channelId: string;
      signalEntered: () => void;
      released: Promise<void>;
    }
  >();
  const privateFileRedirectAfterFetch = new Map<
    string,
    {
      channelId: string;
      signalEntered: () => void;
      released: Promise<void>;
    }
  >();
  const pauseChannelInfoAfterFile = (fileId: string, channelId: string): SlackPostPause => {
    if (channelInfoPauseAfterFile.has(fileId)) {
      throw new Error("Slack post-file channel-info pause already exists");
    }
    let signalEntered!: () => void;
    let signalReleased!: () => void;
    const entered = new Promise<void>((resolve) => {
      signalEntered = resolve;
    });
    const released = new Promise<void>((resolve) => {
      signalReleased = resolve;
    });
    channelInfoPauseAfterFile.set(fileId, { channelId, signalEntered, released });
    return {
      entered,
      release: () => {
        signalReleased();
      },
    };
  };
  const redirectPrivateFileThenPausePolicy = (
    fileId: string,
    channelId: string,
  ): SlackPostPause => {
    if (privateFileRedirectAfterFetch.has(fileId)) {
      throw new Error("Slack private-file redirect pause already exists");
    }
    let signalEntered!: () => void;
    let signalReleased!: () => void;
    const entered = new Promise<void>((resolve) => {
      signalEntered = resolve;
    });
    const released = new Promise<void>((resolve) => {
      signalReleased = resolve;
    });
    privateFileRedirectAfterFetch.set(fileId, { channelId, signalEntered, released });
    return {
      entered,
      release: () => {
        signalReleased();
      },
    };
  };
  const channelHistories = new Map<string, SlackReactionContextPage>();
  const reactionContextHits: string[] = [];
  const failuresByText = new Map<
    string,
    { error?: string; status?: number; retryAfterSeconds?: number }
  >();
  const postFailuresByChannel = new Map<
    string,
    { error?: string; status?: number; retryAfterSeconds?: number }
  >();
  const channelAccessFailures = new Map<
    string,
    { error?: string; status?: number; retryAfterSeconds?: number }
  >();
  const failedAfterAccept = new Set<string>();
  const postPauses = new Map<
    string,
    {
      signalEntered: () => void;
      released: Promise<void>;
    }
  >();
  const homePauses = new Map<
    string,
    {
      signalEntered: () => void;
      released: Promise<void>;
    }
  >();
  const pauseBeforePost = (textFragment: string): SlackPostPause => {
    if (postPauses.has(textFragment)) throw new Error("Slack post pause already exists");
    let signalEntered!: () => void;
    let signalReleased!: () => void;
    const entered = new Promise<void>((resolve) => {
      signalEntered = resolve;
    });
    const released = new Promise<void>((resolve) => {
      signalReleased = resolve;
    });
    postPauses.set(textFragment, { signalEntered, released });
    return {
      entered,
      release: () => {
        signalReleased();
      },
    };
  };
  const pauseBeforeHomePublish = (userId: string): SlackHomePause => {
    if (homePauses.has(userId)) throw new Error("Slack App Home pause already exists");
    let signalEntered!: () => void;
    let signalReleased!: () => void;
    const entered = new Promise<void>((resolve) => {
      signalEntered = resolve;
    });
    const released = new Promise<void>((resolve) => {
      signalReleased = resolve;
    });
    homePauses.set(userId, { signalEntered, released });
    return {
      entered,
      release: () => signalReleased(),
    };
  };
  let nextTimestamp = 1;
  const fetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
    const method = url.pathname.replace(/^\/api\//, "");
    const form = new URLSearchParams(String(init?.body ?? ""));
    if (url.hostname === "files.slack.com") {
      const fileId = url.pathname.split("/").filter(Boolean).at(-2) ?? "";
      privateFileFetches.push(fileId);
      const redirectPause = privateFileRedirectAfterFetch.get(fileId);
      if (redirectPause) {
        privateFileRedirectAfterFetch.delete(fileId);
        nextChannelInfoPause = redirectPause;
        return new Response(null, {
          status: 302,
          headers: {
            location: `https://files.slack.com/files-pri/${fileId}/redirected-download`,
          },
        });
      }
      const file = privateFiles.get(fileId);
      return file
        ? new Response(file.bytes, { headers: { "content-type": file.contentType } })
        : new Response(null, { status: 404 });
    }
    calls.push({
      method,
      channel: form.get("channel"),
      timestamp: form.get("ts") ?? form.get("timestamp"),
      ...(form.has("latest") ? { latest: form.get("latest") } : {}),
      ...(form.has("inclusive") ? { inclusive: form.get("inclusive") } : {}),
    });
    if (method === "conversations.info") {
      const channel = form.get("channel") ?? "";
      if (nextChannelInfoPause?.channelId === channel) {
        const pause = nextChannelInfoPause;
        nextChannelInfoPause = undefined;
        pause.signalEntered();
        await pause.released;
      }
      const configuredFailure = channelAccessFailures.get(channel);
      if (configuredFailure) {
        const status = configuredFailure.status ?? 200;
        return Response.json(
          status === 200
            ? { ok: false, error: configuredFailure.error ?? "unknown_error" }
            : { ok: false },
          {
            status,
            headers: configuredFailure.retryAfterSeconds
              ? { "retry-after": String(configuredFailure.retryAfterSeconds) }
              : undefined,
          },
        );
      }
      const isShared = options.sharedChannels?.has(channel) ?? false;
      const externalTeamId = options.externalTeamId ?? "T_EXTERNAL";
      return Response.json({
        ok: true,
        channel: {
          id: channel,
          name: channel,
          is_member: !deniedChannels.has(channel),
          is_im: channel.startsWith("D"),
          is_private: channel.startsWith("D") || channel.startsWith("G"),
          is_mpim: options.mpimChannels?.has(channel) ?? false,
          is_shared: isShared,
          is_ext_shared: isShared,
          is_org_shared: false,
          is_pending_ext_shared: false,
          context_team_id: options.installationTeamId,
          connected_team_ids: isShared ? [externalTeamId] : [],
          shared_team_ids: isShared
            ? [options.installationTeamId, externalTeamId].filter(Boolean)
            : options.installationTeamId
              ? [options.installationTeamId]
              : [],
        },
      });
    }
    if (method === "users.info") {
      const userId = form.get("user") ?? "";
      const external = options.externalUserIds?.has(userId) ?? false;
      const guest = options.guestUserIds?.has(userId) ?? false;
      return Response.json({
        ok: true,
        user: {
          id: userId,
          team_id: external ? (options.externalTeamId ?? "T_EXTERNAL") : options.installationTeamId,
          is_external: external,
          is_restricted: guest,
          is_ultra_restricted: false,
          ...(SLACK_TEST_DISPLAY_NAMES.has(userId)
            ? { name: "sam.lee", profile: { display_name: SLACK_TEST_DISPLAY_NAMES.get(userId) } }
            : {}),
        },
      });
    }
    if (method === "reactions.get") {
      const channel = form.get("channel") ?? "";
      const timestamp = form.get("timestamp") ?? "";
      const key = `${channel}:${timestamp}`;
      const context = reactionContexts.get(key);
      if (!context) return Response.json({ ok: false, error: "message_not_found" });
      reactionContextHits.push(key);
      const pages = [context, ...Object.values(context.pages ?? {})];
      const reactedMessage = pages
        .flatMap((page) => page.messages)
        .find((message) => message.ts === timestamp);
      if (!reactedMessage) return Response.json({ ok: false, error: "message_not_found" });
      return Response.json({ ok: true, type: "message", channel, message: reactedMessage });
    }
    if (method === "conversations.replies") {
      const channel = form.get("channel") ?? "";
      const timestamp = form.get("ts") ?? "";
      const key = `${channel}:${timestamp}`;
      const matchingPosts = posts.filter(
        (post) => post.channel === channel && post.threadTimestamp === timestamp,
      );
      const rootContext =
        reactionContexts.get(key) ??
        [...reactionContexts.entries()].find(
          ([candidateKey, context]) =>
            candidateKey.startsWith(`${channel}:`) &&
            [context, ...Object.values(context.pages ?? {})].some((page) =>
              page.messages.some(
                (message) => message.ts === timestamp || message.thread_ts === timestamp,
              ),
            ),
        )?.[1] ??
        (matchingPosts.length > 0 ? { messages: [] } : undefined);
      const cursor = form.get("cursor");
      const context = cursor ? rootContext?.pages?.[cursor] : rootContext;
      if (!context) return Response.json({ ok: false, error: "message_not_found" });
      const status = context.status ?? 200;
      if (status !== 200 || context.error) {
        return Response.json(status === 200 ? { ok: false, error: context.error } : { ok: false }, {
          status,
          headers: context.retryAfterSeconds
            ? { "retry-after": String(context.retryAfterSeconds) }
            : undefined,
        });
      }
      return Response.json({
        ok: true,
        messages: [
          ...(form.has("oldest") && form.has("latest")
            ? [rootContext!, ...Object.values(rootContext?.pages ?? {})]
                .flatMap((page) => page.messages)
                .filter(
                  (message) =>
                    typeof message.ts === "string" &&
                    message.ts >= form.get("oldest")! &&
                    message.ts <= form.get("latest")!,
                )
            : context.messages),
          ...matchingPosts.map((post) => ({
            ts: post.timestamp,
            bot_id: "B_OPEN_GENI",
            text: post.text,
            thread_ts: post.threadTimestamp,
            client_msg_id: post.clientMessageId,
          })),
        ],
        response_metadata: { next_cursor: context.nextCursor ?? "" },
      });
    }
    if (method === "conversations.history") {
      const channel = form.get("channel") ?? "";
      const context = channelHistories.get(channel) ?? { messages: [] };
      const status = context.status ?? 200;
      if (status !== 200 || context.error) {
        return Response.json(status === 200 ? { ok: false, error: context.error } : { ok: false }, {
          status,
          headers: context.retryAfterSeconds
            ? { "retry-after": String(context.retryAfterSeconds) }
            : undefined,
        });
      }
      return Response.json({
        ok: true,
        messages: [
          ...context.messages,
          ...posts
            .filter((post) => post.channel === channel && post.threadTimestamp === null)
            .map((post) => ({
              ts: post.timestamp,
              bot_id: "B_OPEN_GENI",
              text: post.text,
              client_msg_id: post.clientMessageId,
            })),
        ],
        response_metadata: { next_cursor: context.nextCursor ?? "" },
      });
    }
    if (method === "conversations.open") {
      const user = form.get("users") ?? "";
      return Response.json({ ok: true, channel: { id: `D_${user}` } });
    }
    if (method === "views.open") {
      if (viewOpenFailure.error) return Response.json({ ok: false, error: viewOpenFailure.error });
      openedViews.push({
        triggerId: form.get("trigger_id") ?? "",
        view: JSON.parse(form.get("view") ?? "null") as Record<string, unknown>,
      });
      return Response.json({ ok: true, view: { id: `V_OPEN_${openedViews.length}` } });
    }
    if (method === "views.publish") {
      const view = JSON.parse(form.get("view") ?? "null") as SlackHomePublication["view"];
      const userId = form.get("user_id") ?? "";
      const paused = homePauses.get(userId);
      if (paused) {
        paused.signalEntered();
        await paused.released;
        homePauses.delete(userId);
      }
      const requestedHash = form.get("hash");
      const currentHash = homeViewHashes.get(userId);
      if (requestedHash && currentHash && requestedHash !== currentHash) {
        return Response.json({ ok: false, error: "hash_conflict" });
      }
      homePublications.push({ userId, hash: requestedHash, view });
      const nextHash = `home-view-${homePublications.length}`;
      homeViewHashes.set(userId, nextHash);
      return Response.json({
        ok: true,
        view: { id: `V_${homePublications.length}`, hash: nextHash },
      });
    }
    if (method === "files.info") {
      const fileId = form.get("file") ?? "";
      const postFilePause = channelInfoPauseAfterFile.get(fileId);
      if (postFilePause) {
        channelInfoPauseAfterFile.delete(fileId);
        nextChannelInfoPause = postFilePause;
      }
      const privateFile = privateFiles.get(fileId);
      if (privateFile) {
        return Response.json({
          ok: true,
          file: {
            id: fileId,
            name: privateFile.filename,
            mimetype: privateFile.contentType,
            size: privateFile.bytes.byteLength,
            channels: [privateFile.channelId],
            url_private_download: `https://files.slack.com/files-pri/${fileId}/download`,
          },
        });
      }
      for (const [key, root] of reactionContexts) {
        const channel = key.split(":", 1)[0]!;
        for (const page of [root, ...Object.values(root.pages ?? {})]) {
          for (const message of page.messages) {
            const file = Array.isArray(message.files)
              ? (message.files as Array<Record<string, unknown>>).find(
                  (candidate) => candidate.id === fileId,
                )
              : undefined;
            if (!file) continue;
            return Response.json({
              ok: true,
              file: {
                ...file,
                id: fileId,
                mimetype: file.mimetype ?? "application/octet-stream",
                size: file.size ?? 1,
                channels: [channel],
              },
            });
          }
        }
      }
      return Response.json({ ok: false, error: "file_not_found" });
    }
    if (method === "chat.postMessage") {
      const clientMessageId = form.get("client_msg_id");
      const timestamp = `1800000000.${String(nextTimestamp++).padStart(6, "0")}`;
      const post = {
        channel: form.get("channel") ?? "",
        text: form.get("text") ?? "",
        blocks: form.has("blocks") ? (JSON.parse(form.get("blocks")!) as unknown[]) : null,
        threadTimestamp: form.get("thread_ts"),
        clientMessageId,
        timestamp,
        username: form.get("username"),
      };
      postAttempts.push(post);
      for (const block of post.blocks ?? []) {
        const value = block as { type: string; elements?: { action_id?: string }[] };
        if (value.type !== "actions") continue;
        const ids = (value.elements ?? []).map((element) => element.action_id).filter(Boolean);
        if (new Set(ids).size !== ids.length) {
          return Response.json({ ok: false, error: "invalid_blocks" });
        }
      }
      const paused = [...postPauses.entries()].find(([fragment]) => post.text.includes(fragment));
      if (paused) {
        const [fragment, gate] = paused;
        gate.signalEntered();
        await gate.released;
        postPauses.delete(fragment);
      }
      const configuredFailure =
        postFailuresByChannel.get(post.channel) ??
        [...failuresByText.entries()].find(([fragment]) => post.text.includes(fragment))?.[1];
      if (configuredFailure) {
        const status = configuredFailure.status ?? 200;
        return Response.json(
          status === 200
            ? { ok: false, error: configuredFailure.error ?? "unknown_error" }
            : { ok: false },
          {
            status,
            headers: configuredFailure.retryAfterSeconds
              ? { "retry-after": String(configuredFailure.retryAfterSeconds) }
              : undefined,
          },
        );
      }
      posts.push(post);
      if (options.failAfterAcceptTexts?.has(post.text) && !failedAfterAccept.has(post.text)) {
        failedAfterAccept.add(post.text);
        throw new TypeError("simulated Slack response loss after provider acceptance");
      }
      return Response.json({
        ok: true,
        channel: form.get("channel"),
        ts: timestamp,
      });
    }
    if (method === "chat.update") {
      const channel = form.get("channel") ?? "";
      const timestamp = form.get("ts") ?? "";
      const post = posts.find(
        (candidate) => candidate.channel === channel && candidate.timestamp === timestamp,
      );
      if (!post) return Response.json({ ok: false, error: "message_not_found" });
      post.text = form.get("text") ?? "";
      post.blocks = form.has("blocks") ? (JSON.parse(form.get("blocks")!) as unknown[]) : null;
      return Response.json({ ok: true, channel, ts: timestamp });
    }
    return Response.json({ ok: false, error: `unexpected_${method}` });
  };
  return {
    fetch: fetch as typeof globalThis.fetch,
    posts,
    postAttempts,
    homePublications,
    openedViews,
    viewOpenFailure,
    calls,
    reactionContexts,
    privateFiles,
    privateFileFetches,
    channelHistories,
    reactionContextHits,
    failuresByText,
    postFailuresByChannel,
    channelAccessFailures,
    pauseBeforePost,
    pauseChannelInfoAfterFile,
    redirectPrivateFileThenPausePolicy,
    pauseBeforeHomePublish,
    currentHomeViewHash: (userId: string) => homeViewHashes.get(userId) ?? null,
    setHomeViewHash: (userId: string, hash: string) => homeViewHashes.set(userId, hash),
  };
}

function encryptedBotCredential(settings: Settings): string {
  const key = environmentsEncryptionKeyBytes(settings);
  if (!key) throw new Error("test connection encryption key was not configured");
  return encryptEnvironmentValue(
    key,
    JSON.stringify({
      headers: {
        [authorizationHeaderName]: `${bearerScheme} ${["xoxb", "fixture", crypto.randomUUID()].join("-")}`,
      },
    }),
  );
}

async function connectModelPreferenceCodex(grant: AccessGrant) {
  // Connected Codex after the drained cutover (0680 seeds every organization
  // enabled): a shared core connection; the legacy tables are frozen.
  await shared!.admin`
    insert into subscription_connections (
      account_id, provider, kind, credential_encrypted, ownership, scope_kind,
      provider_account_id, plan_type
    ) values (
      ${grant.accountId}::uuid, 'codex', 'subscription',
      'metadata-only-model-preference-fixture', 'shared', 'organization',
      ${`fixture-${grant.workspaceId}`}, 'pro'
    )`;
}

async function fixture(
  options: {
    deniedChannels?: string[];
    linkOther?: boolean;
    failAfterAcceptTexts?: string[];
    managedBilling?: boolean;
    codexSubscriptionEnabled?: boolean;
    grantedScopes?: string[];
    ownerPermissions?: Permission[];
    sharedChannels?: string[];
    mpimChannels?: string[];
    externalOwnerTeamId?: string;
    guestOwner?: boolean;
    /** Other Slack people `users.info` reports as guests or from another team. */
    guestSlackUserIds?: string[];
    externalSlackUserIds?: string[];
    slackReactionSummon?: WorkspaceSlackReactionSummonSettings;
    slackAccessMode?: Settings["slackAccessMode"];
    /** Omitted keeps the shipped default: both orchestration notices off. */
    slackOrchestrationNotices?: WorkspaceSlackOrchestrationNoticeSettings;
    slackCommand?: string;
    /** `OPENGENI_SLACK_WORKSPACE_ROUTING_ENABLED`. */
    slackWorkspaceRouting?: boolean;
    /** Create a second workspace in the same organization the owner can use. */
    routedWorkspaceName?: string;
    /** `OPENGENI_EVENT_TRIGGERS_ENABLED`. */
    eventTriggers?: boolean;
  } = {},
) {
  const suffix = crypto.randomUUID();
  const access = await bootstrapWorkspace(client.db, {
    accountExternalSource: "slack-interactions-test",
    accountExternalId: `account-${suffix}`,
    accountName: "Slack interactions",
    workspaceExternalSource: "slack-interactions-test",
    workspaceExternalId: `workspace-${suffix}`,
    workspaceName: "Slack interactions",
    subjectId: `user:owner-${suffix}`,
  });
  const owner = access.workspaceGrants[0]!;
  const otherSubjectId = `user:other-${suffix}`;
  const permissions = options.ownerPermissions ?? [
    "sessions:create",
    "sessions:read",
    "sessions:control",
  ];
  await grantWorkspaceAccess(client.db, {
    accountId: owner.accountId,
    workspaceId: owner.workspaceId,
    subjectId: owner.subjectId,
    permissions,
  });
  await grantWorkspaceAccess(client.db, {
    accountId: owner.accountId,
    workspaceId: owner.workspaceId,
    subjectId: otherSubjectId,
    permissions: ["sessions:create", "sessions:read", "sessions:control"],
  });

  const teamId = `T_${suffix}`;
  const botId = `B_${suffix}`;
  const botUserId = `U_BOT_${suffix}`;
  const ownerSlackUserId = `U_OWNER_${suffix}`;
  const otherSlackUserId = `U_OTHER_${suffix}`;
  const settings = testSettings({
    productAccessMode: "managed",
    slackClientId: `slack-fixture-${owner.workspaceId}`,
    slackAccessMode: options.slackAccessMode ?? "full",
    ...(options.managedBilling ? { usageLimitsMode: "managed", billingMode: "stripe" } : {}),
    ...(options.codexSubscriptionEnabled ? { codexSubscriptionEnabled: true } : {}),
    environmentsEncryptionKey: encryptionKey,
    slackSigningSecret: signingMaterial,
    slackCommand: options.slackCommand ?? "/opengeni",
    ...(options.slackWorkspaceRouting ? { slackWorkspaceRoutingEnabled: true } : {}),
    ...(options.eventTriggers ? { eventTriggersEnabled: true } : {}),
    publicBaseUrl: "https://app.example.test",
    webBaseUrl: "https://app.example.test",
    sandboxBackend: "none",
  });
  if (options.codexSubscriptionEnabled) await connectModelPreferenceCodex(owner);
  const connectionInput: Record<string, unknown> = {
    accountId: owner.accountId,
    workspaceId: owner.workspaceId,
    subjectId: null,
    providerDomain: "slack.com",
    kind: "app_install",
    grantedScopes: options.grantedScopes ?? [...OPENGENI_SLACK_BOT_REQUIRED_SCOPES],
    verifiedInstallAt: new Date(),
    verifiedInstallVersion: 1,
    metadata: {
      credentialRole: OPENGENI_SLACK_BOT_CREDENTIAL_ROLE,
      credentialLabel: OPENGENI_SLACK_BOT_CREDENTIAL_LABEL,
      slackTeamId: teamId,
      slackTeamName: "Slack interaction test",
      botId,
      botUserId,
      botDisplayName: "Opengeni",
      verifiedAt: new Date().toISOString(),
    },
    createdBySubjectId: owner.subjectId,
  };
  Reflect.set(
    connectionInput,
    ["credential", "Encrypted"].join(""),
    encryptedBotCredential(settings),
  );
  const connection = await createConnection(
    client.db,
    connectionInput as Parameters<typeof createConnection>[1],
  );
  if (options.slackReactionSummon || options.slackOrchestrationNotices) {
    await updateWorkspaceSettings(client.db, owner.workspaceId, {
      ...(options.slackReactionSummon ? { slackReactionSummon: options.slackReactionSummon } : {}),
      ...(options.slackOrchestrationNotices
        ? { slackOrchestrationNotices: options.slackOrchestrationNotices }
        : {}),
    });
  }
  await saveSlackBotUserLink(client.db, {
    accountId: owner.accountId,
    workspaceId: owner.workspaceId,
    connectionId: connection.id,
    slackTeamId: teamId,
    slackUserId: ownerSlackUserId,
    subjectId: owner.subjectId,
    linkedBySubjectId: owner.subjectId,
  });
  if (options.linkOther) {
    await saveSlackBotUserLink(client.db, {
      accountId: owner.accountId,
      workspaceId: owner.workspaceId,
      connectionId: connection.id,
      slackTeamId: teamId,
      slackUserId: otherSlackUserId,
      subjectId: otherSubjectId,
      linkedBySubjectId: otherSubjectId,
    });
  }

  let routed: { accountId: string; workspaceId: string; name: string } | null = null;
  if (options.routedWorkspaceName) {
    const created = await createWorkspace(client.db, {
      accountId: owner.accountId,
      name: options.routedWorkspaceName,
    });
    await grantWorkspaceAccess(client.db, {
      accountId: owner.accountId,
      workspaceId: created.id,
      subjectId: owner.subjectId,
      permissions,
    });
    routed = {
      accountId: owner.accountId,
      workspaceId: created.id,
      name: options.routedWorkspaceName,
    };
  }

  const slack = fakeSlack(new Set(options.deniedChannels ?? []), {
    failAfterAcceptTexts: new Set(options.failAfterAcceptTexts ?? []),
    sharedChannels: new Set(options.sharedChannels ?? []),
    mpimChannels: new Set(options.mpimChannels ?? []),
    installationTeamId: teamId,
    externalTeamId: options.externalOwnerTeamId ?? "T_EXTERNAL",
    externalUserIds: new Set([
      ...(options.externalOwnerTeamId ? [ownerSlackUserId] : []),
      ...(options.externalSlackUserIds ?? []),
    ]),
    guestUserIds: new Set([
      ...(options.guestOwner ? [ownerSlackUserId] : []),
      ...(options.guestSlackUserIds ?? []),
    ]),
  });
  const wakes: Array<{ sessionId: string }> = [];
  const noop = async () => undefined;
  const deps = {
    settings,
    db: client.db,
    bus: new MemoryEventBus(),
    slackFetch: slack.fetch,
    workflowClient: {
      wakeSessionWorkflow: async (input: { sessionId: string }) => {
        wakes.push({ sessionId: input.sessionId });
      },
      signalApprovalDecision: noop,
      signalSessionControl: noop,
      requestSessionWorkflowWakeDispatch: noop,
      syncScheduledTask: noop,
      deleteScheduledTaskSchedule: noop,
      triggerScheduledTask: noop,
    } as unknown as SessionWorkflowClient,
    objectStorage: null,
    githubStateSecret: "test",
    documentIndexer: { indexDocument: noop },
    getDocumentServices: () => ({}) as never,
  } as unknown as ApiRouteDeps;
  const app = new Hono();
  registerSlackInteractionRoutes(app, deps);
  return {
    app,
    deps,
    slack,
    wakes,
    owner,
    otherSubjectId,
    teamId,
    botUserId,
    ownerSlackUserId,
    otherSlackUserId,
    connectionId: connection.id,
    routed,
  };
}

function signedRequest(path: string, rawBody: string, contentType: string) {
  const timestamp = Math.floor(Date.now() / 1_000);
  const signature = `v0=${createHmac("sha256", signingMaterial)
    .update(`v0:${timestamp}:${rawBody}`)
    .digest("hex")}`;
  return new Request(`http://localhost${path}`, {
    method: "POST",
    headers: {
      "content-type": contentType,
      "x-slack-request-timestamp": String(timestamp),
      "x-slack-signature": signature,
    },
    body: rawBody,
  });
}

function eventBody(input: { teamId: string; eventId: string; event: Record<string, unknown> }) {
  return JSON.stringify({
    type: "event_callback",
    team_id: input.teamId,
    event_id: input.eventId,
    event: input.event,
  });
}

function reactionEvent(input: {
  teamId: string;
  eventId: string;
  userId: string;
  channelId: string;
  timestamp: string;
  reaction?: string;
}) {
  return {
    teamId: input.teamId,
    eventId: input.eventId,
    event: {
      type: "reaction_added",
      user: input.userId,
      reaction: input.reaction ?? "genie",
      item: {
        type: "message",
        channel: input.channelId,
        ts: input.timestamp,
      },
    },
  };
}

async function postEvent(
  app: Hono,
  input: { teamId: string; eventId: string; event: Record<string, unknown> },
) {
  return await app.request(
    signedRequest("/v1/integrations/slack/events", eventBody(input), "application/json"),
  );
}

async function drainAll(deps: ApiRouteDeps, limit = 50) {
  let count = 0;
  while (count < limit && (await drainSlackInteractionsOnce(deps))) count += 1;
  if (count === limit) throw new Error("Slack interaction drain did not become idle");
  return count;
}

/**
 * A compact first message: its opening sentence is itself the session link, so
 * this matches every variant (plain, private, reaction) and nothing else.
 */
const START_MESSAGE_LINK =
  /<https:\/\/app\.example\.test\/workspaces\/[^|>]+\/sessions\/[^|>]+\|Opengeni started (?:this|a private) task>/u;

function isStartMessage(post: { text: string }) {
  return START_MESSAGE_LINK.test(post.text);
}

/** The API's deterministic operation-id derivation, for asserting ledger ids. */
function deterministicUuidForTest(value: string) {
  const bytes = createHash("sha256").update(value).digest().subarray(0, 16);
  bytes[6] = (bytes[6]! & 0x0f) | 0x50;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = bytes.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

type SlackFixture = Awaited<ReturnType<typeof fixture>>;

/** Simulate Slack's provider cooldown elapsing together with an explicit retry. */
async function expireSlackProviderCooldown(value: SlackFixture, method = "chat.postMessage") {
  const scopeHash = createHash("sha256")
    .update(JSON.stringify([value.deps.settings.slackClientId, value.teamId, method]))
    .digest("hex");
  await shared!.admin`
    update slack_api_rate_limits set next_allowed_at = now() - interval '1 second'
    where scope_hash = ${scopeHash}`;
}

/** Press one button on one exact Slack message, as Slack would deliver it. */
async function pressSlackButton(
  value: SlackFixture,
  input: {
    post: { channel: string; timestamp: string };
    rootTimestamp: string;
    actionId: string;
    handleId: string;
    actionTs: string;
    userId?: string;
  },
) {
  const response = await value.app.request(
    signedRequest(
      "/v1/integrations/slack/interactions",
      new URLSearchParams({
        payload: JSON.stringify({
          type: "block_actions",
          team: { id: value.teamId },
          user: { id: input.userId ?? value.ownerSlackUserId },
          channel: { id: input.post.channel },
          message: { ts: input.post.timestamp, thread_ts: input.rootTimestamp },
          actions: [
            { action_id: input.actionId, action_ts: input.actionTs, value: input.handleId },
          ],
        }),
      }).toString(),
      "application/x-www-form-urlencoded",
    ),
  );
  expect(response.status).toBe(200);
  await drainAll(value.deps);
}

/** The one handle of a kind that is still pending on one exact message. */
async function pendingHandle(post: { clientMessageId: string | null }, actionKind: string) {
  const [handle] = await shared!.admin<{ id: string }[]>`
    select id from slack_interaction_action_handles
    where message_operation_id = ${post.clientMessageId}::uuid
      and action_kind = ${actionKind}
      and status = 'pending'`;
  expect(handle?.id).toBeTruthy();
  return handle!.id;
}

/**
 * Start a top-level DM task whose interaction is bound the way an image from
 * before compact messages bound it: with no frozen start line. The first
 * attempt binds the session and then fails to post its first message; the
 * start line is cleared exactly as if an older image had bound it; the retry
 * repairs the acknowledgement through the ordinary already-durable path.
 */
async function startLegacyDmTask(
  value: SlackFixture,
  input: { channelId: string; rootTimestamp: string; text: string },
) {
  const eventId = `E_LEGACY_${crypto.randomUUID()}`;
  value.slack.postFailuresByChannel.set(input.channelId, { status: 429, retryAfterSeconds: 30 });
  expect(
    (
      await postEvent(value.app, {
        teamId: value.teamId,
        eventId,
        event: {
          type: "message",
          channel_type: "im",
          user: value.ownerSlackUserId,
          channel: input.channelId,
          ts: input.rootTimestamp,
          text: input.text,
        },
      })
    ).status,
  ).toBe(200);
  await drainAll(value.deps);
  value.slack.postFailuresByChannel.delete(input.channelId);
  await expireSlackProviderCooldown(value);
  const [route] = await shared!.admin<{ id: string; session_id: string }[]>`
    select id, session_id from slack_interactions
    where slack_channel_id = ${input.channelId} and session_id is not null`;
  expect(route).toBeDefined();
  await shared!.admin`
    update slack_interactions set start_message_line = null where id = ${route!.id}`;
  await shared!.admin`
    delete from slack_interaction_action_handles where interaction_id = ${route!.id}`;
  await shared!.admin`
    update slack_interaction_inbox
    set status = 'pending', retry_at = null, claim_holder_id = null, claim_expires_at = null
    where provider_event_id = ${eventId}`;
  await drainAll(value.deps);
  const acknowledgement = value.slack.posts.filter((post) => post.channel === input.channelId);
  expect(acknowledgement).toHaveLength(1);
  return {
    eventId,
    interactionId: route!.id,
    sessionId: route!.session_id,
    ack: acknowledgement[0]!,
  };
}

/** The post ledger's request digest, recomputed for exact expected bytes. */
function slackPostDigest(
  value: SlackFixture,
  input: {
    operationId: string;
    targetId: string;
    threadTimestamp: string | null;
    text: string;
    blocks: unknown[] | null;
  },
) {
  return createHmac("sha256", environmentsEncryptionKeyBytes(value.deps.settings)!)
    .update(
      JSON.stringify({
        operationId: input.operationId,
        connectionId: value.connectionId,
        targetKind: "channel",
        targetId: input.targetId,
        threadTimestamp: input.threadTimestamp,
        text: input.text,
        blocks: input.blocks,
      }),
    )
    .digest("hex");
}

async function lastSequence(workspaceId: string, sessionId: string, type: string) {
  const [row] = await shared!.admin<{ sequence: number }[]>`
    select max(sequence)::int as sequence from session_events
    where workspace_id = ${workspaceId} and session_id = ${sessionId} and type = ${type}`;
  return row!.sequence;
}

function reactionObjectStorage() {
  const objects = new Map<string, { bytes: Uint8Array; head: ObjectHead }>();
  const storage = {
    bucket: "slack-reaction-test",
    backend: "s3-compatible",
    maxSinglePutSizeBytes: 5_000_000_000,
    async headObject(key: string) {
      return objects.get(key)?.head ?? null;
    },
    async putObjectIfAbsent(input: {
      key: string;
      contentType: string;
      body: Uint8Array;
      sha256: string;
    }) {
      if (objects.has(input.key)) return false;
      objects.set(input.key, {
        bytes: input.body,
        head: {
          ContentLength: input.body.byteLength,
          ContentType: input.contentType,
          Metadata: { sha256: input.sha256 },
          VersionToken: "v1",
        },
      });
      return true;
    },
  } as ObjectStorage;
  return { storage, objects };
}

function fixturePng(): Uint8Array {
  return new Uint8Array([
    137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82, 0, 0, 0, 1, 0, 0, 0, 1, 8, 6, 0,
    0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 73, 69, 78, 68, 0, 0, 0, 0,
  ]);
}

function fixtureWebp(): Uint8Array {
  return new Uint8Array([
    82, 73, 70, 70, 14, 0, 0, 0, 87, 69, 66, 80, 86, 80, 56, 76, 2, 0, 0, 0, 47, 0,
  ]);
}

async function waitForBlockedAppQueries(blockerPid: number, expected: number) {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    const [row] = await shared!.admin<{ count: number }[]>`
      with recursive blocked(pid) as (
        select pid
        from pg_stat_activity
        where datname = current_database()
          and ${blockerPid} = any(pg_blocking_pids(pid))
        union
        select activity.pid
        from pg_stat_activity activity
        join blocked blocker on blocker.pid = any(pg_blocking_pids(activity.pid))
        where activity.datname = current_database()
      )
      select count(*)::int as count
      from pg_stat_activity activity
      join blocked on blocked.pid = activity.pid
      where activity.usename = 'opengeni_app'
        and activity.state = 'active'
        and activity.wait_event_type = 'Lock'`;
    if ((row?.count ?? 0) >= expected) return;
    await Bun.sleep(10);
  }
  const activity = await shared!.admin<
    {
      pid: number;
      usename: string;
      state: string;
      wait_event_type: string | null;
      wait_event: string | null;
      blocking_pids: number[];
      query: string;
    }[]
  >`
    select pid, usename, state, wait_event_type, wait_event,
      pg_blocking_pids(pid) as blocking_pids,
      left(regexp_replace(query, E'[\\n\\r\\t ]+', ' ', 'g'), 240) as query
    from pg_stat_activity
    where datname = current_database()
    order by pid`;
  throw new Error(
    `timed out waiting for ${expected} blocked Slack interaction replicas: ${JSON.stringify(activity)}`,
  );
}

async function interactions(workspaceId: string) {
  return await shared!.admin<
    {
      id: string;
      session_id: string;
      route_key: string;
      visibility: string;
      slack_thread_ts: string;
      progress_count: number;
      terminal_delivery_state: string;
    }[]
  >`
    select id, session_id, route_key, visibility, slack_thread_ts, progress_count,
      terminal_delivery_state
    from slack_interactions
    where workspace_id = ${workspaceId}
    order by created_at, id`;
}

/** Bind the example GitHub App installation to a workspace for these repositories. */
async function bindExampleGitHubInstallation(
  target: { accountId: string; workspaceId: string },
  linkedBySubjectId: string,
  repositoryIds: number[],
) {
  const checkedAt = new Date();
  await bindAuthorizedGitHubInstallationRepositories(client.db, {
    accountId: target.accountId,
    workspaceId: target.workspaceId,
    installationId: 71,
    githubAccountId: 7100,
    accountLogin: "example-owner",
    accountType: "User",
    linkedBySubjectId,
    githubActorId: 7100,
    githubActorLogin: "example-owner",
    authorityKind: "personal_owner",
    authorityCheckedAt: checkedAt,
    authorityExpiresAt: new Date(checkedAt.getTime() + 600000),
    authorityNonce: crypto.randomUUID(),
    repositoryIds,
    eventRouteSecret: null,
  });
}

/** An active organization member with their own personal workspace. */
async function activeOrganizationMember(accountId: string, subjectId: string) {
  const [personal] = await shared!.admin<{ id: string }[]>`
    insert into workspaces (account_id, name) values (${accountId}, 'Personal') returning id`;
  await shared!.admin`
    insert into workspace_inference_controls (workspace_id, account_id)
    values (${personal!.id}, ${accountId})`;
  await shared!.admin`
    insert into organization_memberships (account_id, subject_id, status, personal_workspace_id)
    values (${accountId}, ${subjectId}, 'active', ${personal!.id})`;
}

/** The whole API app over these deps, with its middleware, as a browser reaches it. */
function fullApp(deps: ApiRouteDeps): Hono {
  return createApp(deps as unknown as AppDependencies);
}

/** A workspace GitHub App repository resource, as the website picker attaches it. */
function appRepository(id: number, name: string) {
  return {
    kind: "repository" as const,
    uri: `https://github.com/example-owner/${name}.git`,
    ref: "feature-branch",
    provider: "github" as const,
    githubInstallationId: 71,
    githubRepositoryId: id,
  };
}

/** A website session this subject started, last active `ageDays` ago. */
async function seedRecentSession(
  deps: ApiRouteDeps,
  grant: AccessGrant,
  resources: Array<ReturnType<typeof appRepository> & { optional?: boolean }>,
  ageDays: number,
) {
  const created = await createSessionForRequest(deps, grant, grant.workspaceId, {
    initialMessage: "Earlier website task",
    resources,
    idempotencyKey: `website:${crypto.randomUUID()}`,
  });
  await withWorkspaceSessionActivityRls(client.db, grant.workspaceId, async (db) => {
    await db.execute(sql`
      update sessions
      set updated_at = now() - make_interval(days => ${ageDays}::int)
      where workspace_id = ${grant.workspaceId} and id = ${created.id}`);
  });
  return created.id;
}

describe("Slack-to-Opengeni real PostgreSQL acceptance", () => {
  test.each(["workspace", "member"] as const)(
    "exhausted %s counter gives allowance remedies for signed Slack create and thread reply",
    async (scope) => {
      if (!available) return;
      const value = await fixture({
        managedBilling: true,
        ownerPermissions: [
          "sessions:create",
          "sessions:read",
          "sessions:control",
          "workspace:admin",
        ],
      });
      await applyCreditLedgerEntry(client.db, {
        accountId: value.owner.accountId,
        type: "credit_topup",
        amountMicros: 1_000_000,
        sourceType: "test",
        sourceId: crypto.randomUUID(),
        idempotencyKey: crypto.randomUUID(),
      });
      const personalId = crypto.randomUUID();
      await shared!.admin`insert into workspaces(id,account_id,name)
        values(${personalId},${value.owner.accountId},'Personal')`;
      await shared!
        .admin`insert into organization_memberships(account_id,subject_id,role,status,personal_workspace_id)
        values(${value.owner.accountId},${value.owner.subjectId},'owner','active',${personalId})`;
      const channelId = `C_ALLOWANCE_${scope}`;
      const rootTs = "1706500000.000001";
      await postEvent(value.app, {
        teamId: value.teamId,
        eventId: `E_ALLOWANCE_START_${crypto.randomUUID()}`,
        event: {
          type: "app_mention",
          user: value.ownerSlackUserId,
          channel: channelId,
          ts: rootTs,
          text: `<@${value.botUserId}> Initially allowed`,
        },
      });
      await drainAll(value.deps);
      const [interaction] = await interactions(value.owner.workspaceId);
      expect(interaction?.session_id).toBeTruthy();
      const [turn] = await shared!.admin`select id from session_turns
        where session_id=${interaction!.session_id} order by created_at limit 1`;
      expect(turn).toBeDefined();
      const policyScope = {
        accountId: value.owner.accountId,
        workspaceId: value.owner.workspaceId,
        actorSubjectId: value.owner.subjectId,
        subjectId: value.owner.subjectId,
      };
      await setWorkspaceAllowance(client.db, {
        ...policyScope,
        includedCredits: scope === "workspace" ? 5 : 100,
        period: scope === "workspace" ? "monthly" : "none",
        expectedVersion: 0,
      });
      if (scope === "member")
        await setMemberAllowance(client.db, {
          ...policyScope,
          rule: { credits: 5 },
          expectedVersion: 0,
        });
      await applyCreditDebitAfterUse(client.db, {
        ...policyScope,
        type: "model",
        amountMicros: 10,
        sourceType: "model_response",
        sourceId: `${turn!.id}:fixture-response`,
        idempotencyKey: crypto.randomUUID(),
      });
      const refusal = await checkWorkspaceAllowance(client.db, policyScope);
      expect(refusal).toMatchObject({ code: "allowance_exhausted", scope });
      const before = await shared!
        .admin`select id from session_turns where workspace_id=${value.owner.workspaceId}`;
      const postsBefore = value.slack.posts.length;
      for (const [ts, thread_ts] of [
        ["1706500001.000001", undefined],
        ["1706500002.000001", rootTs],
      ]) {
        await postEvent(value.app, {
          teamId: value.teamId,
          eventId: `E_ALLOWANCE_REFUSE_${crypto.randomUUID()}`,
          event: {
            type: thread_ts ? "message" : "app_mention",
            user: value.ownerSlackUserId,
            channel: channelId,
            ts,
            ...(thread_ts ? { thread_ts } : {}),
            // In a channel thread only a mention continues the task.
            text: `<@${value.botUserId}> Refuse this work`,
          },
        });
        await drainAll(value.deps);
      }
      const refusals = value.slack.posts.slice(postsBefore).map((post) => post.text);
      expect(refusals.filter((text) => text.includes("usage allowance is exhausted"))).toHaveLength(
        2,
      );
      for (const text of refusals) {
        expect(text).toContain(
          scope === "workspace" ? "organization administrator" : "workspace administrator",
        );
        expect(text).toContain(scope === "workspace" ? "UTC" : "no automatic reset");
        expect(text).not.toMatch(/subscription|buy credits|sql/i);
      }
      const after = await shared!
        .admin`select id from session_turns where workspace_id=${value.owner.workspaceId}`;
      expect([...after]).toEqual([...before]);

      // A mid-turn settlement must deliver the same remedy, once, even when
      // it carries the paired usage.exhausted receipt.
      const beforeSettlement = value.slack.posts.length;
      await appendSessionEvents(client.db, value.owner.workspaceId, interaction!.session_id, [
        { type: "usage.exhausted", payload: refusal! },
        {
          type: "turn.completed",
          payload: {
            ...refusal!,
            output: "",
            segmentLimit: "budget_exhausted",
          },
        },
      ]);
      await drainAll(value.deps);
      const settlementPosts = value.slack.posts.slice(beforeSettlement);
      expect(settlementPosts).toHaveLength(1);
      expect(settlementPosts[0]!.text).toContain(
        scope === "workspace" ? "organization administrator" : "workspace administrator",
      );
      expect(settlementPosts[0]!.text).not.toMatch(/subscription|buy credits|check credits/i);
      await drainAll(value.deps);
      expect(value.slack.posts.length).toBe(beforeSettlement + 1);
    },
    60_000,
  );

  for (const [trigger, retryShell] of [
    ["app_mention", false],
    ["reaction", false],
    ["app_mention", true],
    ["reaction", true],
  ] as const) {
    test(`${trigger} ${retryShell ? "recovers a pending shell with" : "starts with"} workspace defaults and the form's repositories instead of the actor's other website selections`, async () => {
      if (!available) return;
      const value = await fixture({
        slackWorkspaceRouting: true,
        routedWorkspaceName: "Engineering",
        ownerPermissions: [
          "sessions:create",
          "sessions:read",
          "sessions:control",
          "variable-sets:attach",
          "variable-sets:use",
          "github:use",
        ],
        grantedScopes: [...OPENGENI_SLACK_BOT_REQUIRED_SCOPES, "reactions:read"],
        slackReactionSummon: {
          enabled: true,
          emoji: "genie",
          channelPolicy: { mode: "bot_member" },
        },
      });
      const target = value.routed!;
      const channelId = `C_DEFAULTS_${trigger.toUpperCase()}`;
      await upsertSlackChannelRoute(client.db, value.owner, {
        connectionId: value.connectionId,
        slackTeamId: value.teamId,
        slackChannelId: channelId,
        targetAccountId: target.accountId,
        targetWorkspaceId: target.workspaceId,
        decidedBySubjectId: value.owner.subjectId,
        decidedBySlackUserId: value.ownerSlackUserId,
        source: "admin",
      });
      // A connector the workspace enables for every new session.
      await upsertCapabilityCatalogItem(client.db, {
        accountId: target.accountId,
        workspaceId: target.workspaceId,
        id: "example-tracker",
        kind: "mcp",
        source: "manual",
        name: "Example Tracker",
        description: "Slack defaults fixture",
        category: "integrations",
        tags: ["fixture"],
        endpointUrl: "https://tracker.example.test/mcp",
        metadata: { mcpServerId: "example-tracker" },
      });
      await enableCapabilityInstallation(client.db, {
        accountId: target.accountId,
        workspaceId: target.workspaceId,
        capabilityId: "example-tracker",
        kind: "mcp",
        metadata: { mcpConnectivity: { status: "ok" } },
      });
      const checkedAt = new Date();
      await bindAuthorizedGitHubInstallationRepositories(client.db, {
        ...target,
        installationId: 71,
        githubAccountId: 7100,
        accountLogin: "example-owner",
        accountType: "User",
        linkedBySubjectId: value.owner.subjectId,
        githubActorId: 7100,
        githubActorLogin: "example-owner",
        authorityKind: "personal_owner",
        authorityCheckedAt: checkedAt,
        authorityExpiresAt: new Date(checkedAt.getTime() + 600000),
        authorityNonce: crypto.randomUUID(),
        repositoryIds: [42, 43, 44, 45, 46, 47, 48],
        eventRouteSecret: null,
      });
      // The workspace GitHub App catalog. Every bound repository is offered;
      // 99 is visible to the App through an installation this workspace never
      // bound.
      const githubRepository = (
        id: number,
        name: string,
        extra: { archived?: boolean; sizeKb?: number; installationId?: number } = {},
      ) => ({
        id,
        installationId: 71,
        fullName: `example-owner/${name}`,
        name,
        private: true,
        htmlUrl: `https://github.com/example-owner/${name}`,
        cloneUrl: `https://github.com/example-owner/${name}.git`,
        defaultBranch: "main",
        accountLogin: "example-owner",
        accountType: "User",
        ...extra,
      });
      (value.deps as { githubAppApi?: ApiRouteDeps["githubAppApi"] }).githubAppApi = {
        getInstallation: async ({ installationId }) => ({
          installationId,
          accountId: 7100,
          accountLogin: "example-owner",
          accountType: "User",
          suspended: false,
        }),
        listRepositories: async () => [
          githubRepository(43, "service", { archived: false, sizeKb: 250 }),
          githubRepository(42, "project"),
          githubRepository(44, "stale"),
          githubRepository(45, "theirs"),
          githubRepository(46, "retired", { archived: true, sizeKb: 90 }),
          githubRepository(47, "blank", { archived: false, sizeKb: 0 }),
          githubRepository(48, "automatic"),
          githubRepository(99, "unbound", { installationId: 72 }),
        ],
      };
      // What this person used recently in this workspace. None of it counts:
      // a Slack task starts with the repositories in the person's new-chat
      // form, as a new chat in the app would, not a union of recent use.
      const ownerGrant = await getWorkspaceGrant(
        client.db,
        value.owner.subjectId,
        target.workspaceId,
      );
      await grantWorkspaceAccess(client.db, {
        accountId: target.accountId,
        workspaceId: target.workspaceId,
        subjectId: value.otherSubjectId,
        permissions: ["sessions:create", "sessions:read", "github:use"],
      });
      const otherGrant = await getWorkspaceGrant(
        client.db,
        value.otherSubjectId,
        target.workspaceId,
      );
      const seededSessionIds = [
        await seedRecentSession(value.deps, ownerGrant!, [appRepository(42, "project")], 3),
        await seedRecentSession(
          value.deps,
          ownerGrant!,
          [appRepository(43, "service"), appRepository(46, "retired"), appRepository(47, "blank")],
          1,
        ),
        await seedRecentSession(value.deps, ownerGrant!, [appRepository(44, "stale")], 40),
        await seedRecentSession(value.deps, otherGrant!, [appRepository(45, "theirs")], 0),
        await seedRecentSession(
          value.deps,
          ownerGrant!,
          [{ ...appRepository(48, "automatic"), optional: true }],
          0,
        ),
      ];
      // The website draft narrows connectors, Opengeni tools and permissions,
      // none of which may reach a Slack task. Its repositories do, in form
      // order, through the workspace App catalog: an archived one and a
      // repository the catalog does not offer are skipped. One GitHub reports
      // at size 0 is kept, as a new chat in the app keeps it.
      const draftRepository = {
        kind: "repository" as const,
        uri: "https://github.com/example/draft-only.git",
        ref: "main",
      };
      const save = (
        workspaceId: string,
        subjectId: string,
        resources: Array<typeof draftRepository | ReturnType<typeof appRepository>>,
      ) =>
        withWorkspaceSubjectRls(client.db, workspaceId, subjectId, (db) =>
          saveNewSessionDraftInTransaction(db, {
            accountId: target.accountId,
            workspaceId,
            subjectId,
            expectedRevision: 0,
            text: "UNSENT PRIVATE DRAFT",
            resources,
            tools: [],
            toolsProvided: true,
            model: value.deps.settings.openaiModel,
            reasoningEffort: "high",
            latencyMode: "standard",
            options: {
              firstPartyMcpTools: [],
              firstPartyMcpPermissions: ["sessions:read"],
              goal: { text: "UNSENT GOAL", successCriteria: "never" },
            },
          }),
        );
      await save(target.workspaceId, value.owner.subjectId, [
        appRepository(44, "stale"),
        appRepository(46, "retired"),
        draftRepository,
        appRepository(47, "blank"),
        appRepository(43, "service"),
      ]);
      // Another member's form never counts.
      await save(target.workspaceId, value.otherSubjectId, [appRepository(45, "theirs")]);
      await save(value.owner.workspaceId, value.owner.subjectId, []);
      const timestamp = "1700000999.000001";
      value.slack.reactionContexts.set(`${channelId}:${timestamp}`, {
        messages: [{ user: value.ownerSlackUserId, ts: timestamp, text: "Fix the build" }],
      });
      const event =
        trigger === "reaction"
          ? reactionEvent({
              teamId: value.teamId,
              eventId: `E_DEFAULTS_${crypto.randomUUID()}`,
              userId: value.ownerSlackUserId,
              channelId,
              timestamp,
            })
          : {
              teamId: value.teamId,
              eventId: `E_DEFAULTS_${crypto.randomUUID()}`,
              event: {
                type: "app_mention",
                user: value.ownerSlackUserId,
                channel: channelId,
                ts: timestamp,
                text: "Fix the build",
              },
            };
      expect((await postEvent(value.app, event)).status).toBe(200);
      if (retryShell) {
        // Fail initial-event acceptance after the separately committed shell.
        await shared!.admin.unsafe(
          `CREATE FUNCTION fail_slack_defaults_initialization() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.workspace_id = '${target.workspaceId}'::uuid AND NEW.type = 'user.message' THEN RAISE EXCEPTION 'injected initialization failure'; END IF; RETURN NEW; END $$`,
        );
        await shared!.admin.unsafe(
          "CREATE TRIGGER fail_slack_defaults_initialization BEFORE INSERT ON session_events FOR EACH ROW EXECUTE FUNCTION fail_slack_defaults_initialization()",
        );
        try {
          await drainAll(value.deps);
        } finally {
          await shared!.admin.unsafe(
            "DROP TRIGGER fail_slack_defaults_initialization ON session_events",
          );
          await shared!.admin.unsafe("DROP FUNCTION fail_slack_defaults_initialization()");
        }
        const shells = await shared!.admin`select id from sessions
          where workspace_id = ${target.workspaceId} and not (id = any(${seededSessionIds}::uuid[]))`;
        expect(shells).toHaveLength(1);
        expect((await interactions(target.workspaceId))[0]?.session_id).toBeNull();
        // Neither a new website selection nor a changed workspace default may
        // alter the reserved create identity: the retry replays the shell.
        await withWorkspaceSubjectRls(client.db, target.workspaceId, value.owner.subjectId, (db) =>
          saveNewSessionDraftInTransaction(db, {
            accountId: target.accountId,
            workspaceId: target.workspaceId,
            subjectId: value.owner.subjectId,
            expectedRevision: 1,
            text: "CHANGED DRAFT",
            resources: [],
            tools: [],
            toolsProvided: true,
            model: value.deps.settings.openaiModel,
            reasoningEffort: "low",
            latencyMode: "standard",
            options: {},
          }),
        );
        (value.deps as { githubAppApi?: ApiRouteDeps["githubAppApi"] }).githubAppApi = {
          getInstallation: async () => {
            throw new Error("a replayed shell must not list repositories again");
          },
          listRepositories: async () => {
            throw new Error("a replayed shell must not list repositories again");
          },
        };
        await shared!
          .admin`update slack_interaction_inbox set status = 'pending', retry_at = null, claim_holder_id = null, claim_expires_at = null where provider_event_id = ${event.eventId}`;
      }
      await drainAll(value.deps);
      const [interaction] = await interactions(target.workspaceId);
      expect(interaction?.session_id).toBeTruthy();
      const [session] = await shared!.admin<
        {
          resources: Array<Record<string, unknown>>;
          variable_set_ids: string[];
          tools: Array<{ kind: string; id: string }>;
          tool_policy: { mode: string; firstPartyMode?: string; firstPartyAdditions?: string[] };
          first_party_mcp_tools: string[];
          first_party_mcp_permissions: string[] | null;
          initial_message: string;
          reasoning_effort: string;
        }[]
      >`select resources, variable_set_ids, tools, tool_policy, first_party_mcp_tools, first_party_mcp_permissions, initial_message, reasoning_effort from sessions where id = ${interaction!.session_id}`;
      // The repositories in the person's own form, in form order, on the
      // default branch and best effort; never their recently used ones,
      // another member's, an archived one or one the catalog does not offer.
      expect(session!.resources).toEqual([
        {
          kind: "repository",
          uri: "https://github.com/example-owner/stale.git",
          ref: "main",
          mountPath: "repos/github.com/example-owner/stale",
          provider: "github",
          githubInstallationId: 71,
          githubRepositoryId: 44,
          optional: true,
        },
        {
          kind: "repository",
          uri: "https://github.com/example-owner/blank.git",
          ref: "main",
          mountPath: "repos/github.com/example-owner/blank",
          provider: "github",
          githubInstallationId: 71,
          githubRepositoryId: 47,
          optional: true,
        },
        {
          kind: "repository",
          uri: "https://github.com/example-owner/service.git",
          ref: "main",
          mountPath: "repos/github.com/example-owner/service",
          provider: "github",
          githubInstallationId: 71,
          githubRepositoryId: 43,
          optional: true,
        },
      ]);
      // Workspace-default connectors, not the draft's explicit empty list.
      expect(session!.tool_policy.mode).toBe("workspace_default");
      expect(session!.tools.map((tool) => tool.id)).toContain("example-tracker");
      // No Variable Set or permission narrowing from the draft.
      expect(session!.variable_set_ids).toEqual([]);
      expect(session!.first_party_mcp_permissions).toBeNull();
      // Mentions always carry the Slack read tools; reactions stay bounded.
      expect(session!.first_party_mcp_tools).toEqual(
        trigger === "reaction"
          ? [...DEFAULT_FIRST_PARTY_MCP_TOOLS]
          : [...new Set([...DEFAULT_FIRST_PARTY_MCP_TOOLS, ...SLACK_READ_ONLY_CONTEXT_TOOLS])],
      );
      expect(new Set(session!.first_party_mcp_tools).size).toBe(
        session!.first_party_mcp_tools.length,
      );
      // Built-ins follow the workspace defaults (so later built-ins arrive);
      // the Slack read tools are guaranteed on top rather than frozen in.
      expect(session!.tool_policy.firstPartyMode).toBe("workspace_default");
      expect(session!.tool_policy.firstPartyAdditions).toEqual(
        trigger === "reaction" ? undefined : [...SLACK_READ_ONLY_CONTEXT_TOOLS],
      );
      // An explicitly chosen model narrows nothing and still carries over.
      expect(session!.reasoning_effort).toBe("high");
      expect(session!.initial_message).toContain("Fix the build");
      expect(session!.initial_message).not.toContain("UNSENT");
      const [draft] = await shared!
        .admin`select text, revision from new_session_drafts where workspace_id = ${target.workspaceId} and subject_id = ${value.owner.subjectId}`;
      expect(draft).toMatchObject(
        retryShell
          ? { text: "CHANGED DRAFT", revision: "2" }
          : { text: "UNSENT PRIVATE DRAFT", revision: "1" },
      );
      // Defaults are still applied, but the first message does not list them.
      const acknowledgement = value.slack.posts.find(isStartMessage);
      expect(acknowledgement).toBeDefined();
      expect(acknowledgement!.text).not.toContain("Using connectors:");
      expect(acknowledgement!.text).not.toContain("repos:");
      const [frozen] = await shared!.admin<{ session_defaults_line: string | null }[]>`
        select session_defaults_line from slack_interactions where id = ${interaction!.id}`;
      expect(frozen!.session_defaults_line).toBeNull();
    });
  }

  test("a reply in the thread of a bot DM a chat sent reaches that chat, from that person only", async () => {
    const value = await fixture({ linkOther: true });
    // Slack ids as Slack spells them, which the direct-message ledger checks.
    const recipient = "U0RECIPNT1";
    const stranger = "U0STRANGR1";
    for (const [slackUserId, subjectId] of [
      [recipient, value.otherSubjectId],
      [stranger, value.owner.subjectId],
    ] as const) {
      await saveSlackBotUserLink(client.db, {
        accountId: value.owner.accountId,
        workspaceId: value.owner.workspaceId,
        connectionId: value.connectionId,
        slackTeamId: value.teamId,
        slackUserId,
        subjectId,
        linkedBySubjectId: subjectId,
      });
    }
    const chat = async (visibility?: "user_private") =>
      await createSession(client.db, {
        accountId: value.owner.accountId,
        workspaceId: value.owner.workspaceId,
        createdBy: { kind: "subject", subjectId: value.owner.subjectId },
        subjectId: value.owner.subjectId,
        ...(visibility ? { visibility } : {}),
        initialMessage: "Ask Ada whether the import can wait",
        resources: [],
        metadata: {},
        model: "gpt-5.6-terra",
        reasoningEffort: "medium",
        latencyMode: "standard",
        sandboxBackend: "none",
      });
    const sharedChat = await chat();
    // An Only-me chat belongs to an organization member.
    await activeOrganizationMember(value.owner.accountId, value.owner.subjectId);
    const onlyMe = await chat("user_private");
    const sent = async (
      sessionId: string,
      channel: string,
      threadTs: string,
      slackUserId: string = recipient,
    ) => {
      const identity = {
        accountId: value.owner.accountId,
        workspaceId: value.owner.workspaceId,
        connectionId: value.connectionId,
        messageId: crypto.randomUUID(),
        sessionWorkspaceId: value.owner.workspaceId,
        sessionId,
        slackUserId,
      };
      await recordSlackBotDirectMessage(client.db, { ...identity, slackUserName: "Ada" });
      await recordSlackBotDirectMessageThread(client.db, {
        ...identity,
        slackChannelId: channel,
        slackThreadTs: threadTs,
      });
    };
    await sent(sharedChat.id, "D0SENTDM01", "1730000000.000100");
    await sent(onlyMe.id, "D0SENTDM01", "1730000000.000200");
    let replies = 0;
    const reply = async (user: string, threadTs: string, text: string) => {
      expect(
        (
          await postEvent(value.app, {
            teamId: value.teamId,
            eventId: `E_DM_REPLY_${crypto.randomUUID()}`,
            event: {
              type: "message",
              channel_type: "im",
              user,
              channel: "D0SENTDM01",
              ts: `1730000100.${String((replies += 1)).padStart(6, "0")}`,
              thread_ts: threadTs,
              text,
            },
          })
        ).status,
      ).toBe(200);
      await drainAll(value.deps);
    };
    const userMessages = async (sessionId: string) =>
      await shared!.admin<{ text: string; model_context: string | null }[]>`
        select event.payload ->> 'text' as text,
          event.payload ->> 'modelContext' as model_context
        from session_events event
        where event.workspace_id = ${value.owner.workspaceId}
          and event.session_id = ${sessionId}
          and event.type = 'user.message'
        order by event.sequence asc`;
    const before = (await userMessages(sharedChat.id)).length;

    await reply(recipient, "1730000000.000100", "Yes, it can wait until Monday.");
    const messages = await userMessages(sharedChat.id);
    expect(messages).toHaveLength(before + 1);
    expect(messages.at(-1)).toMatchObject({ text: "Yes, it can wait until Monday." });
    expect(messages.at(-1)!.model_context).toContain(recipient);
    expect(messages.at(-1)!.model_context).toContain("1730000000.000100");
    // The direct message's conversation id stays server-side.
    expect(messages.at(-1)!.model_context).not.toContain("D0SENTDM01");

    // Only the person the message went to replies into the chat, and a thread
    // no chat sent stays unmapped, as before.
    const postsBefore = value.slack.posts.length;
    await reply(stranger, "1730000000.000100", "Not your thread");
    await reply(recipient, "1730000000.000999", "An unrelated thread");
    expect(await userMessages(sharedChat.id)).toHaveLength(before + 1);
    expect(value.slack.posts.length).toBe(postsBefore);

    // An Only-me chat takes messages only from its owner.
    const onlyMeBefore = (await userMessages(onlyMe.id)).length;
    const refusedPostsBefore = value.slack.posts.length;
    await reply(recipient, "1730000000.000200", "Into someone's private chat");
    expect(await userMessages(onlyMe.id)).toHaveLength(onlyMeBefore);
    const lastFailure = async () =>
      (
        await shared!.admin<{ error_code: string | null }[]>`
          select last_error_code as error_code from slack_interaction_inbox
          where workspace_id = ${value.owner.workspaceId} and status = 'failed'
          order by created_at desc limit 1`
      )[0]?.error_code;
    expect(await lastFailure()).toBe("session_owner_mismatch");
    // The person hears that their reply didn't get through, in the thread.
    const refusal = (threadTimestamp: string) => ({
      channel: "D0SENTDM01",
      threadTimestamp,
      text: "This reply couldn't be added to the chat that messaged you.",
    });
    expect(value.slack.posts.slice(refusedPostsBefore)).toEqual([
      expect.objectContaining(refusal("1730000000.000200")),
    ]);

    // A chat in another workspace hears back only while the bot is shared
    // with that workspace.
    const elsewhere = await createWorkspace(client.db, {
      accountId: value.owner.accountId,
      name: "Elsewhere",
    });
    await grantWorkspaceAccess(client.db, {
      accountId: value.owner.accountId,
      workspaceId: elsewhere.id,
      subjectId: value.otherSubjectId,
      permissions: ["sessions:create", "sessions:read", "sessions:control"],
    });
    const elsewhereChat = await createSession(client.db, {
      accountId: value.owner.accountId,
      workspaceId: elsewhere.id,
      createdBy: { kind: "subject", subjectId: value.otherSubjectId },
      subjectId: value.otherSubjectId,
      initialMessage: "Ask Ada from elsewhere",
      resources: [],
      metadata: {},
      model: "gpt-5.6-terra",
      reasoningEffort: "medium",
      latencyMode: "standard",
      sandboxBackend: "none",
    });
    const elsewhereIdentity = {
      accountId: value.owner.accountId,
      workspaceId: value.owner.workspaceId,
      connectionId: value.connectionId,
      messageId: crypto.randomUUID(),
      sessionWorkspaceId: elsewhere.id,
      sessionId: elsewhereChat.id,
      slackUserId: recipient,
    };
    await recordSlackBotDirectMessage(client.db, { ...elsewhereIdentity, slackUserName: null });
    await recordSlackBotDirectMessageThread(client.db, {
      ...elsewhereIdentity,
      slackChannelId: "D0SENTDM01",
      slackThreadTs: "1730000000.000400",
    });
    const elsewhereMessages = async () =>
      await shared!.admin<{ text: string }[]>`
        select event.payload ->> 'text' as text from session_events event
        where event.workspace_id = ${elsewhere.id} and event.session_id = ${elsewhereChat.id}
          and event.type = 'user.message'`;
    const elsewhereBefore = (await elsewhereMessages()).length;
    const unsharedPostsBefore = value.slack.posts.length;
    await reply(recipient, "1730000000.000400", "Before the bot is shared");
    expect(await elsewhereMessages()).toHaveLength(elsewhereBefore);
    expect(await lastFailure()).toBe("slack_bot_share_revoked");
    expect(value.slack.posts.slice(unsharedPostsBefore)).toEqual([
      expect.objectContaining(refusal("1730000000.000400")),
    ]);
    await shared!.admin`
      update organization_memberships set role = 'admin'
      where account_id = ${value.owner.accountId} and subject_id = ${value.owner.subjectId}`;
    await setOrganizationSlackBotAccess(
      client.db,
      {
        accountId: value.owner.accountId,
        workspaceId: value.owner.workspaceId,
        connectionId: value.connectionId,
        enabled: true,
      },
      async () => ({ accountId: value.owner.accountId, subjectId: value.owner.subjectId }),
    );
    await reply(recipient, "1730000000.000400", "Once the bot is shared");
    expect((await elsewhereMessages()).map((message) => message.text)).toContain(
      "Once the bot is shared",
    );

    // An image the person attaches joins the chat with the chat's audience:
    // a shared chat's files are the workspace's.
    const objectStore = reactionObjectStorage();
    Reflect.set(value.deps, "objectStorage", objectStore.storage);
    const imageReplyTs = "1730000200.000001";
    const imageFile = { id: "F_DM_REPLY_IMAGE", name: "import-chart.png", title: "Import chart" };
    value.slack.privateFiles.set(imageFile.id, {
      channelId: "D0SENTDM01",
      filename: imageFile.name,
      contentType: "image/png",
      bytes: fixturePng(),
    });
    value.slack.reactionContexts.set("D0SENTDM01:1730000000.000100", {
      messages: [
        { ts: "1730000000.000100", user: value.botUserId, text: "Can the import wait?" },
        {
          ts: imageReplyTs,
          thread_ts: "1730000000.000100",
          user: recipient,
          text: "Here is the chart.",
          files: [imageFile],
        },
      ],
    });
    expect(
      (
        await postEvent(value.app, {
          teamId: value.teamId,
          eventId: `E_DM_REPLY_${crypto.randomUUID()}`,
          event: {
            type: "message",
            channel_type: "im",
            user: recipient,
            channel: "D0SENTDM01",
            ts: imageReplyTs,
            thread_ts: "1730000000.000100",
            text: "Here is the chart.",
            files: [imageFile],
          },
        })
      ).status,
    ).toBe(200);
    await drainAll(value.deps);
    const [withImage] = await shared!.admin<{ payload: Record<string, unknown> }[]>`
      select payload from session_events
      where workspace_id = ${value.owner.workspaceId} and session_id = ${sharedChat.id}
        and type = 'user.message'
      order by sequence desc limit 1`;
    expect(withImage!.payload.text).toBe("Here is the chart.");
    expect(
      (withImage!.payload.resources as Array<{ mountPath: string }>).map(
        (resource) => resource.mountPath,
      ),
    ).toEqual(["attachments/slack/01-import-chart.png"]);
    expect(withImage!.payload.modelContext).toContain("attachments/slack/01-import-chart.png");
    expect(
      (
        await shared!.admin<{ owners: string[] | null }[]>`
          select private_owner_subject_ids as owners from files
          where workspace_id = ${value.owner.workspaceId}
            and object_key like '%/slack-reactions/%'`
      ).map((row) => row.owners),
    ).toEqual([null]);

    // The person's own Only-me chat takes the reply and the image, which stays
    // private to them.
    await activeOrganizationMember(value.owner.accountId, value.otherSubjectId);
    const theirOnlyMe = await createSession(client.db, {
      accountId: value.owner.accountId,
      workspaceId: value.owner.workspaceId,
      createdBy: { kind: "subject", subjectId: value.otherSubjectId },
      subjectId: value.otherSubjectId,
      visibility: "user_private",
      initialMessage: "Remind me about the import",
      resources: [],
      metadata: {},
      model: "gpt-5.6-terra",
      reasoningEffort: "medium",
      latencyMode: "standard",
      sandboxBackend: "none",
    });
    await sent(theirOnlyMe.id, "D0SENTDM01", "1730000000.000500");
    const ownImageTs = "1730000200.000002";
    const ownImage = { id: "F_DM_REPLY_OWN", name: "own-chart.png", title: "Own chart" };
    value.slack.privateFiles.set(ownImage.id, {
      channelId: "D0SENTDM01",
      filename: ownImage.name,
      contentType: "image/png",
      bytes: fixturePng(),
    });
    value.slack.reactionContexts.set("D0SENTDM01:1730000000.000500", {
      messages: [
        { ts: "1730000000.000500", user: value.botUserId, text: "Your reminder" },
        {
          ts: ownImageTs,
          thread_ts: "1730000000.000500",
          user: recipient,
          text: "Noted, see the chart.",
          files: [ownImage],
        },
      ],
    });
    await postEvent(value.app, {
      teamId: value.teamId,
      eventId: `E_DM_REPLY_${crypto.randomUUID()}`,
      event: {
        type: "message",
        channel_type: "im",
        user: recipient,
        channel: "D0SENTDM01",
        ts: ownImageTs,
        thread_ts: "1730000000.000500",
        text: "Noted, see the chart.",
        files: [ownImage],
      },
    });
    await drainAll(value.deps);
    const [ownReply] = await shared!.admin<{ payload: Record<string, unknown> }[]>`
      select payload from session_events
      where workspace_id = ${value.owner.workspaceId} and session_id = ${theirOnlyMe.id}
        and type = 'user.message'
      order by sequence desc limit 1`;
    expect(ownReply!.payload.text).toBe("Noted, see the chart.");
    expect(
      (ownReply!.payload.resources as Array<{ mountPath: string }>).map(
        (resource) => resource.mountPath,
      ),
    ).toEqual(["attachments/slack/01-own-chart.png"]);
    expect(ownReply!.payload.modelContext).not.toContain("attachment_unavailable");
    expect(
      (
        await shared!.admin<{ owners: string[] | null }[]>`
          select private_owner_subject_ids as owners from files
          where workspace_id = ${value.owner.workspaceId}
            and object_key like '%/slack-reactions/own-chart.png'`
      ).map((row) => row.owners),
    ).toEqual([[value.otherSubjectId]]);

    // A person whose Slack account is not linked is asked to link it and
    // send the reply again.
    await sent(sharedChat.id, "D0SENTDM02", "1730000000.000300", "U0UNLINKD1");
    const linkPostsBefore = value.slack.posts.length;
    await postEvent(value.app, {
      teamId: value.teamId,
      eventId: `E_DM_REPLY_${crypto.randomUUID()}`,
      event: {
        type: "message",
        channel_type: "im",
        user: "U0UNLINKD1",
        channel: "D0SENTDM02",
        ts: "1730000100.000900",
        thread_ts: "1730000000.000300",
        text: "Who is this?",
      },
    });
    await drainAll(value.deps);
    expect(value.slack.posts.slice(linkPostsBefore)).toEqual([
      expect.objectContaining({
        channel: "D0SENTDM02",
        threadTimestamp: "1730000000.000300",
        text: expect.stringContaining(
          "Link your Slack identity to Opengeni, then resend your reply in this thread: ",
        ),
      }),
    ]);
    expect(value.slack.posts.at(-1)!.text).not.toContain("No session was created");
    expect(await userMessages(sharedChat.id)).toHaveLength(before + 2);

    // A reply that mentions the bot is the same reply: it reaches the chat
    // that sent the message and starts no chat of its own.
    const chatsBefore = (await interactions(value.owner.workspaceId)).length;
    await reply(recipient, "1730000000.000100", `<@${value.botUserId}> Tuesday works too.`);
    expect((await userMessages(sharedChat.id)).at(-1)).toMatchObject({
      text: "Tuesday works too.",
    });
    expect(await userMessages(sharedChat.id)).toHaveLength(before + 3);
    expect(await interactions(value.owner.workspaceId)).toHaveLength(chatsBefore);
    // A refused mention gets the refusal line and starts nothing either.
    const refusedMentionPosts = value.slack.posts.length;
    await reply(recipient, "1730000000.000200", `<@${value.botUserId}> Into the private chat`);
    expect(value.slack.posts.slice(refusedMentionPosts)).toEqual([
      expect.objectContaining(refusal("1730000000.000200")),
    ]);
    expect(await interactions(value.owner.workspaceId)).toHaveLength(chatsBefore);

    // A mention in a thread no chat sent still starts a chat, as before; that
    // chat keeps the thread even if a sent message is recorded there later.
    value.slack.reactionContexts.set("D0SENTDM01:1730000000.000999", {
      messages: [{ ts: "1730000000.000999", user: recipient, text: "An unrelated thread" }],
    });
    await reply(recipient, "1730000000.000999", `<@${value.botUserId}> Start something new`);
    const started = (await interactions(value.owner.workspaceId)).filter(
      (row) => row.slack_thread_ts === "1730000000.000999",
    );
    expect(started).toHaveLength(1);
    await sent(sharedChat.id, "D0SENTDM01", "1730000000.000999");
    const startedBefore = (await userMessages(started[0]!.session_id)).length;
    await reply(recipient, "1730000000.000999", "Still about the new thing");
    expect(await userMessages(started[0]!.session_id)).toHaveLength(startedBefore + 1);
    expect(await userMessages(sharedChat.id)).toHaveLength(before + 3);

    // A message shortcut on a message in a sent thread isn't a reply the person
    // wrote: it takes its usual path and never reaches the sending chat.
    value.slack.reactionContexts.set("D0SENTDM01:1730000000.000100", {
      messages: [{ ts: "1730000000.000100", user: value.botUserId, text: "Can the import wait?" }],
    });
    await enqueueSlackInteractionInbox(client.db, {
      accountId: value.owner.accountId,
      workspaceId: value.owner.workspaceId,
      connectionId: value.connectionId,
      providerEventId: `shortcut:dm-${crypto.randomUUID()}`,
      providerMessageId: `shortcut:dm-${crypto.randomUUID()}`,
      slackTeamId: value.teamId,
      slackUserId: recipient,
      slackChannelId: "D0SENTDM01",
      slackMessageTs: "1730000000.000100",
      slackThreadTs: "1730000000.000100",
      triggerKind: "message_shortcut",
      text: "Can the import wait?",
      hasFiles: false,
    });
    await drainAll(value.deps);
    expect(await userMessages(sharedChat.id)).toHaveLength(before + 3);
    expect(
      (await userMessages(sharedChat.id)).some((message) =>
        String(message.text).includes("Can the import wait?"),
      ),
    ).toBe(false);

    // Slack shows a sent message before the send records its thread. A reply
    // (or mention) arriving in between waits for the record instead of being
    // dropped or starting a chat, then reaches the sending chat once.
    const earlyThread = "1730000300.000100";
    const inFlight = async () => {
      const operationId = crypto.randomUUID();
      await claimSlackBotPostOperation(client.db, {
        accountId: value.owner.accountId,
        workspaceId: value.owner.workspaceId,
        connectionId: value.connectionId,
        operationId,
        targetKind: "user",
        targetId: recipient,
        requestDigest: createHash("sha256").update(operationId).digest("hex"),
        claimHolderId: crypto.randomUUID(),
        claimLeaseMs: 30_000,
      });
    };
    const waiting = async (threadTs: string) =>
      await shared!.admin<{ status: string; error_code: string | null }[]>`
        select status, last_error_code as error_code from slack_interaction_inbox
        where slack_channel_id = 'D0SENTDM01' and slack_thread_ts = ${threadTs}`;
    const retryNow = async (threadTs: string, attempts?: number) => {
      await shared!.admin`
        update slack_interaction_inbox
        set retry_at = now(), attempt_count = coalesce(${attempts ?? null}::int, attempt_count)
        where slack_channel_id = 'D0SENTDM01' and slack_thread_ts = ${threadTs}
          and status = 'pending'`;
      await drainAll(value.deps);
    };
    await inFlight();
    const earlyChats = (await interactions(value.owner.workspaceId)).length;
    await reply(recipient, earlyThread, `<@${value.botUserId}> Early answer`);
    expect(await waiting(earlyThread)).toEqual([
      { status: "pending", error_code: "slack_bot_direct_message_send_pending" },
    ]);
    expect(await userMessages(sharedChat.id)).toHaveLength(before + 3);
    expect(await interactions(value.owner.workspaceId)).toHaveLength(earlyChats);
    await sent(sharedChat.id, "D0SENTDM01", earlyThread);
    await retryNow(earlyThread);
    await retryNow(earlyThread);
    expect(await waiting(earlyThread)).toEqual([expect.objectContaining({ status: "processed" })]);
    expect(
      (await userMessages(sharedChat.id)).filter((message) => message.text === "Early answer"),
    ).toHaveLength(1);
    expect(await interactions(value.owner.workspaceId)).toHaveLength(earlyChats);
    // A reply whose thread is never recorded is held only for the inbox's
    // retries, then handled as before: dropped.
    const neverThread = "1730000300.000200";
    await reply(recipient, neverThread, "Was that for me?");
    expect((await waiting(neverThread))[0]!.status).toBe("pending");
    await retryNow(neverThread, 4);
    expect(await waiting(neverThread)).toEqual([expect.objectContaining({ status: "processed" })]);
    expect(await userMessages(sharedChat.id)).toHaveLength(before + 4);
  }, 60_000);

  test("App Home publishes only currently authorized tasks from the linked workspace", async () => {
    if (!available) return;
    const value = await fixture();
    const visible = await createSessionForRequest(
      value.deps,
      value.owner,
      value.owner.workspaceId,
      {
        initialMessage: "Visible App Home task",
        model: "gpt-5.6-terra",
        sandboxBackend: "none",
      },
    );
    await updateSessionTitle(value.deps, value.owner, visible.id, "Visible App Home task", "user");
    const crossWorkspace = await bootstrapWorkspace(client.db, {
      accountExternalSource: "slack-app-home-cross-workspace",
      accountExternalId: `account-${crypto.randomUUID()}`,
      accountName: "Slack App Home isolation",
      workspaceExternalSource: "slack-app-home-cross-workspace",
      workspaceExternalId: `workspace-${crypto.randomUUID()}`,
      workspaceName: "Slack App Home isolation",
      subjectId: value.owner.subjectId,
    });
    const crossWorkspaceGrant = crossWorkspace.workspaceGrants[0]!;
    const hidden = await createSessionForRequest(
      value.deps,
      crossWorkspaceGrant,
      crossWorkspaceGrant.workspaceId,
      {
        initialMessage: "Cross-workspace task must stay hidden",
        model: "gpt-5.6-terra",
        sandboxBackend: "none",
      },
    );
    await updateSessionTitle(
      value.deps,
      crossWorkspaceGrant,
      hidden.id,
      "Cross-workspace task must stay hidden",
      "user",
    );

    const event = {
      teamId: value.teamId,
      eventId: `E_HOME_${crypto.randomUUID()}`,
      event: {
        type: "app_home_opened",
        user: value.ownerSlackUserId,
        tab: "home",
        view: { hash: "home-hash-initial" },
      },
    };
    value.slack.setHomeViewHash(value.ownerSlackUserId, "home-hash-initial");
    expect((await postEvent(value.app, event)).status).toBe(200);
    expect((await postEvent(value.app, event)).status).toBe(200);
    expect(value.slack.homePublications).toHaveLength(0);
    expect(await drainAll(value.deps)).toBe(1);
    expect(value.slack.homePublications).toHaveLength(1);
    const first = JSON.stringify(value.slack.homePublications[0]!.view.blocks);
    expect(first).toContain("Visible App Home task");
    expect(first).not.toContain("Cross-workspace task must stay hidden");
    expect(value.slack.homePublications[0]!.userId).toBe(value.ownerSlackUserId);
    expect(value.slack.calls.filter((call) => call.method === "views.publish")).toHaveLength(1);
  });

  test("App Home replaces task data with an access view after link revocation", async () => {
    if (!available) return;
    const value = await fixture();
    await createSessionForRequest(value.deps, value.owner, value.owner.workspaceId, {
      initialMessage: "Must disappear after unlink",
      model: "gpt-5.6-terra",
      sandboxBackend: "none",
    });
    const event = {
      teamId: value.teamId,
      eventId: `E_HOME_REVOKED_${crypto.randomUUID()}`,
      event: {
        type: "app_home_opened",
        user: value.ownerSlackUserId,
        tab: "home",
        view: { hash: "home-hash-authorized" },
      },
    };
    value.slack.setHomeViewHash(value.ownerSlackUserId, "home-hash-authorized");
    expect((await postEvent(value.app, event)).status).toBe(200);
    expect(value.slack.homePublications).toHaveLength(0);
    expect(await drainAll(value.deps)).toBe(1);
    await shared!.admin`
      delete from slack_bot_user_links
      where workspace_id = ${value.owner.workspaceId}
        and connection_id = ${value.connectionId}
        and slack_user_id = ${value.ownerSlackUserId}`;
    expect(
      (
        await postEvent(value.app, {
          ...event,
          eventId: `${event.eventId}_2`,
          event: {
            ...event.event,
            view: { hash: value.slack.currentHomeViewHash(value.ownerSlackUserId) },
          },
        })
      ).status,
    ).toBe(200);
    expect(await drainAll(value.deps)).toBe(1);
    const revoked = JSON.stringify(value.slack.homePublications.at(-1)!.view.blocks);
    expect(revoked).toContain("Connect your Opengeni account");
    expect(revoked).not.toContain("Must disappear after unlink");
  });

  // Per-channel and per-DM Slack workspace routing. Everything here needs the
  // flag ON; the whole rest of this file is the proof that the flag OFF is
  // byte-identical to single-workspace behaviour.
  test("routes a channel to its chosen workspace instead of the installation's", async () => {
    if (!available) return;
    const value = await fixture({
      slackWorkspaceRouting: true,
      routedWorkspaceName: "Platform",
    });
    const routed = value.routed!;
    const channelId = "C_ROUTED";
    await upsertSlackChannelRoute(
      client.db,
      { accountId: value.owner.accountId, workspaceId: value.owner.workspaceId },
      {
        connectionId: value.connectionId,
        slackTeamId: value.teamId,
        slackChannelId: channelId,
        targetAccountId: routed.accountId,
        targetWorkspaceId: routed.workspaceId,
        decidedBySubjectId: value.owner.subjectId,
        decidedBySlackUserId: value.ownerSlackUserId,
        source: "admin",
      },
    );
    expect(
      (
        await postEvent(value.app, {
          teamId: value.teamId,
          eventId: `E_ROUTED_${crypto.randomUUID()}`,
          event: {
            type: "app_mention",
            user: value.ownerSlackUserId,
            channel: channelId,
            ts: "1700000100.0001",
            text: "ship the release notes",
          },
        })
      ).status,
    ).toBe(200);
    await drainAll(value.deps);

    // The interaction, the session and its events live in the routed workspace.
    expect(await interactions(value.owner.workspaceId)).toHaveLength(0);
    const [route] = await interactions(routed.workspaceId);
    expect(route?.session_id).toBeTruthy();
    const [session] = await shared!.admin<{ initial_message: string }[]>`
      select initial_message from sessions
      where workspace_id = ${routed.workspaceId} and id = ${route!.session_id}`;
    expect(session!.initial_message).toContain("ship the release notes");

    // The bot still posts on the installation's own credential.
    const [posts] = await shared!.admin<{ n: number }[]>`
      select count(*)::int as n from slack_bot_post_operations
      where workspace_id = ${value.owner.workspaceId}
        and connection_id = ${value.connectionId}`;
    expect(posts!.n).toBeGreaterThan(0);
    const [routedPosts] = await shared!.admin<{ n: number }[]>`
      select count(*)::int as n from slack_bot_post_operations
      where workspace_id = ${routed.workspaceId}`;
    expect(routedPosts!.n).toBe(0);
  });

  test("a mapped thread keeps its workspace after the channel is re-pointed", async () => {
    if (!available) return;
    const value = await fixture({
      slackWorkspaceRouting: true,
      routedWorkspaceName: "Platform",
    });
    const routed = value.routed!;
    const home = { accountId: value.owner.accountId, workspaceId: value.owner.workspaceId };
    const channelId = "C_REPOINTED";
    const upsert = (targetWorkspaceId: string) =>
      upsertSlackChannelRoute(client.db, home, {
        connectionId: value.connectionId,
        slackTeamId: value.teamId,
        slackChannelId: channelId,
        targetAccountId: value.owner.accountId,
        targetWorkspaceId,
        decidedBySubjectId: value.owner.subjectId,
        decidedBySlackUserId: value.ownerSlackUserId,
        source: "admin",
      });
    await upsert(routed.workspaceId);
    expect(
      (
        await postEvent(value.app, {
          teamId: value.teamId,
          eventId: `E_THREAD_ROOT_${crypto.randomUUID()}`,
          event: {
            type: "app_mention",
            user: value.ownerSlackUserId,
            channel: channelId,
            ts: "1700000200.0001",
            text: "start here",
          },
        })
      ).status,
    ).toBe(200);
    await drainAll(value.deps);
    const [before] = await interactions(routed.workspaceId);
    expect(before?.session_id).toBeTruthy();

    // Re-point the channel at the installation's workspace. The live thread must
    // not change tenant underneath the conversation.
    await upsert(value.owner.workspaceId);
    expect(
      (
        await postEvent(value.app, {
          teamId: value.teamId,
          eventId: `E_THREAD_REPLY_${crypto.randomUUID()}`,
          event: {
            type: "app_mention",
            user: value.ownerSlackUserId,
            channel: channelId,
            ts: "1700000200.0002",
            thread_ts: "1700000200.0001",
            text: "and continue",
          },
        })
      ).status,
    ).toBe(200);
    await drainAll(value.deps);
    expect(await interactions(value.owner.workspaceId)).toHaveLength(0);
    const [after] = await interactions(routed.workspaceId);
    expect(after!.id).toBe(before!.id);
    expect(after!.session_id).toBe(before!.session_id);
  });

  test("a strict prefix overrides one message without rewriting the channel", async () => {
    if (!available) return;
    const value = await fixture({
      slackWorkspaceRouting: true,
      routedWorkspaceName: "Platform",
    });
    const routed = value.routed!;
    const home = { accountId: value.owner.accountId, workspaceId: value.owner.workspaceId };
    const channelId = "C_PREFIX";
    await upsertSlackChannelRoute(client.db, home, {
      connectionId: value.connectionId,
      slackTeamId: value.teamId,
      slackChannelId: channelId,
      targetAccountId: value.owner.accountId,
      targetWorkspaceId: value.owner.workspaceId,
      decidedBySubjectId: value.owner.subjectId,
      decidedBySlackUserId: value.ownerSlackUserId,
      source: "admin",
    });
    expect(
      (
        await postEvent(value.app, {
          teamId: value.teamId,
          eventId: `E_PREFIX_${crypto.randomUUID()}`,
          event: {
            type: "app_mention",
            user: value.ownerSlackUserId,
            channel: channelId,
            ts: "1700000300.0001",
            text: "in Platform: audit the terraform",
          },
        })
      ).status,
    ).toBe(200);
    await drainAll(value.deps);

    const [overridden] = await interactions(routed.workspaceId);
    expect(overridden?.session_id).toBeTruthy();
    const [session] = await shared!.admin<{ initial_message: string }[]>`
      select initial_message from sessions
      where workspace_id = ${routed.workspaceId} and id = ${overridden!.session_id}`;
    // The addressing is stripped; the request is not.
    expect(session!.initial_message).toContain("audit the terraform");
    expect(session!.initial_message).not.toContain("in Platform:");

    // The channel's own answer is untouched, so the next plain message goes back.
    const stored = await getSlackChannelRoute(client.db, home, {
      connectionId: value.connectionId,
      slackChannelId: channelId,
    });
    expect(stored?.targetWorkspaceId).toBe(value.owner.workspaceId);
    expect(
      (
        await postEvent(value.app, {
          teamId: value.teamId,
          eventId: `E_PREFIX_NEXT_${crypto.randomUUID()}`,
          event: {
            type: "app_mention",
            user: value.ownerSlackUserId,
            channel: channelId,
            ts: "1700000300.0002",
            text: "and now the plain one",
          },
        })
      ).status,
    ).toBe(200);
    await drainAll(value.deps);
    expect(await interactions(value.owner.workspaceId)).toHaveLength(1);
  });

  test("a prefix naming an unreachable workspace creates no session anywhere", async () => {
    if (!available) return;
    const value = await fixture({
      slackWorkspaceRouting: true,
      routedWorkspaceName: "Platform",
    });
    const routed = value.routed!;
    expect(
      (
        await postEvent(value.app, {
          teamId: value.teamId,
          eventId: `E_PREFIX_DENIED_${crypto.randomUUID()}`,
          event: {
            type: "app_mention",
            user: value.ownerSlackUserId,
            channel: "C_DENIED_PREFIX",
            ts: "1700000400.0001",
            text: "in Finance: do the thing",
          },
        })
      ).status,
    ).toBe(200);
    await drainAll(value.deps);

    expect(await interactions(value.owner.workspaceId)).toHaveLength(0);
    expect(await interactions(routed.workspaceId)).toHaveLength(0);
    const [sessions] = await shared!.admin<{ n: number }[]>`
      select count(*)::int as n from sessions
      where workspace_id in (${value.owner.workspaceId}, ${routed.workspaceId})`;
    expect(sessions!.n).toBe(0);
    // The refusal names the workspace that was asked for and lands in the
    // person's own bot DM, not the channel.
    const refusal = value.slack.posts.find((post) => post.text.includes("Finance"));
    expect(refusal?.text).toContain("No session was created.");
  });

  test("a rejected workspace picker retries the original request and post receipt", async () => {
    if (!available) return;
    const value = await fixture({ slackWorkspaceRouting: true, routedWorkspaceName: "Platform" });
    const event = {
      teamId: value.teamId,
      eventId: `E_REJECTED_PICKER_${crypto.randomUUID()}`,
      event: {
        type: "app_mention",
        user: value.ownerSlackUserId,
        channel: "C_REJECTED_PICKER",
        ts: "1700000690.0001",
        text: "the original request",
      },
    };
    value.slack.failuresByText.set("more than one workspace", { error: "invalid_blocks" });
    expect((await postEvent(value.app, event)).status).toBe(200);
    await drainAll(value.deps);
    const [before] = await shared!.admin<
      { message_operation_id: string; request_digest: string; request_text: string }[]
    >`
      select p.message_operation_id, o.request_digest, p.request_text
      from slack_route_prompts p join slack_bot_post_operations o
        on o.connection_id=p.connection_id and o.operation_id=p.message_operation_id
      where p.connection_id=${value.connectionId}`;
    expect(before?.request_text).toBe("the original request");
    expect(value.slack.posts).toHaveLength(0);
    // Seed the receipt written by the old release: one actions block containing
    // every option, before the provider-only split. Never hash the wire blocks.
    const attempted = value.slack.postAttempts.at(-1)!;
    const wireBlocks = attempted.blocks as Array<Record<string, unknown>>;
    const legacyBlocks = [
      wireBlocks[0],
      {
        type: "actions",
        block_id: "opengeni-route-choice",
        elements: wireBlocks
          .filter((block) => block.type === "actions")
          .flatMap((block) => block.elements as unknown[]),
      },
      wireBlocks.at(-1),
    ];
    const legacyDigest = createHmac("sha256", environmentsEncryptionKeyBytes(value.deps.settings)!)
      .update(
        JSON.stringify({
          operationId: before!.message_operation_id,
          connectionId: value.connectionId,
          targetKind: "user",
          targetId: value.ownerSlackUserId,
          threadTimestamp: null,
          text: attempted.text,
          blocks: legacyBlocks,
        }),
      )
      .digest("hex");
    expect(before!.request_digest).toBe(legacyDigest);
    await shared!.admin`
      update slack_bot_post_operations set request_digest=${legacyDigest}
      where connection_id=${value.connectionId} and operation_id=${before!.message_operation_id}`;
    value.slack.failuresByText.clear();
    await expireSlackProviderCooldown(value);
    // Keep the first event waiting however long the next drain takes; it runs below.
    await shared!.admin`
      update slack_interaction_inbox set retry_at = now() + interval '1 hour'
      where provider_event_id = ${event.eventId} and status = 'pending'`;
    expect(
      (
        await postEvent(value.app, {
          ...event,
          eventId: `E_RETRY_PICKER_${crypto.randomUUID()}`,
          event: { ...event.event, ts: "1700000690.0002", text: "retry" },
        })
      ).status,
    ).toBe(200);
    await drainAll(value.deps);
    expect(value.slack.posts).toHaveLength(1);
    expect(value.slack.posts[0]!.clientMessageId).toBe(before!.message_operation_id);
    const [after] = await shared!.admin<{ request_digest: string; status: string }[]>`
      select request_digest,status from slack_bot_post_operations
      where connection_id=${value.connectionId} and operation_id=${before!.message_operation_id}`;
    expect(after).toMatchObject({ request_digest: before!.request_digest, status: "completed" });
    // The first event is still waiting for its own retry. Run it here, or it comes
    // due during the next test; the card is already posted, so no second one follows.
    await shared!.admin`
      update slack_interaction_inbox set retry_at = null
      where provider_event_id = ${event.eventId} and status = 'pending'`;
    expect(await drainAll(value.deps)).toBe(1);
    expect(value.slack.posts).toHaveLength(1);
    expect(await interactions(value.owner.workspaceId)).toHaveLength(0);
    expect(await interactions(value.routed!.workspaceId)).toHaveLength(0);
  });

  test("asks once, remembers the answer, and never asks that channel again", async () => {
    if (!available) return;
    const value = await fixture({
      slackWorkspaceRouting: true,
      routedWorkspaceName: "Platform",
    });
    const routed = value.routed!;
    const channelId = "C_ASK_ONCE";
    const first = {
      teamId: value.teamId,
      eventId: `E_ASK_${crypto.randomUUID()}`,
      event: {
        type: "app_mention",
        user: value.ownerSlackUserId,
        channel: channelId,
        ts: "1700000700.0001",
        text: "audit the terraform",
      },
    };
    expect((await postEvent(value.app, first)).status).toBe(200);
    await drainAll(value.deps);

    // The question is asked, and NOTHING is started anywhere while it is open.
    const card = value.slack.posts.at(-1)!;
    expect(card.text).toContain("more than one workspace");
    expect(await interactions(value.owner.workspaceId)).toHaveLength(0);
    expect(await interactions(routed.workspaceId)).toHaveLength(0);
    const [beforeAnswer] = await shared!.admin<{ n: number }[]>`
      select count(*)::int as n from sessions
      where workspace_id in (${value.owner.workspaceId}, ${routed.workspaceId})`;
    expect(beforeAnswer!.n).toBe(0);

    const cardsAfterFirst = value.slack.posts.length;
    // Slack retries the same event: the inbox dedupe means there is nothing new
    // to drain at all.
    expect((await postEvent(value.app, first)).status).toBe(200);
    expect(await drainAll(value.deps)).toBe(0);

    // A genuinely DIFFERENT message in the same channel is the case the pending
    // index governs. It must not open a second prompt or post a second card.
    expect(
      (
        await postEvent(value.app, {
          teamId: value.teamId,
          eventId: `E_ASK_SECOND_${crypto.randomUUID()}`,
          event: {
            type: "app_mention",
            user: value.ownerSlackUserId,
            channel: channelId,
            ts: "1700000700.0009",
            text: "and another thing",
          },
        })
      ).status,
    ).toBe(200);
    expect(await drainAll(value.deps)).toBe(1);
    const [prompts] = await shared!.admin<{ n: number }[]>`
      select count(*)::int as n from slack_route_prompts
      where connection_id = ${value.connectionId} and status = 'pending'`;
    expect(prompts!.n).toBe(1);
    // The card is re-posted through the same operation id, so the ledger
    // returns the completed original rather than putting a second card up.
    expect(value.slack.posts).toHaveLength(cardsAfterFirst);

    const [option] = await shared!.admin<{ id: string }[]>`
      select o.id from slack_route_prompt_options o
      join slack_route_prompts p on p.id = o.prompt_id
      where p.connection_id = ${value.connectionId}
        and o.candidate_workspace_id = ${routed.workspaceId}`;
    expect(option?.id).toBeTruthy();

    const click = (actionId: string) =>
      value.app.request(
        signedRequest(
          "/v1/integrations/slack/interactions",
          new URLSearchParams({
            payload: JSON.stringify({
              type: "block_actions",
              team: { id: value.teamId },
              user: { id: value.ownerSlackUserId },
              channel: { id: card.channel },
              message: { ts: card.timestamp },
              actions: [{ action_id: actionId, action_ts: "1760000000.000009", value: option!.id }],
            }),
          }).toString(),
          "application/x-www-form-urlencoded",
        ),
      );
    expect((await click("opengeni.route.select")).status).toBe(200);
    await drainAll(value.deps);

    // The answer starts the work the person originally asked for, in the
    // workspace they chose.
    const [route] = await interactions(routed.workspaceId);
    expect(route?.session_id).toBeTruthy();
    expect(await interactions(value.owner.workspaceId)).toHaveLength(0);
    const [session] = await shared!.admin<{ initial_message: string }[]>`
      select initial_message from sessions
      where workspace_id = ${routed.workspaceId} and id = ${route!.session_id}`;
    expect(session!.initial_message).toContain("audit the terraform");

    // The choice is remembered, so the next message never asks again.
    const stored = await getSlackChannelRoute(
      client.db,
      { accountId: value.owner.accountId, workspaceId: value.owner.workspaceId },
      { connectionId: value.connectionId, slackChannelId: channelId },
    );
    expect(stored?.targetWorkspaceId).toBe(routed.workspaceId);
    expect(stored?.source).toBe("picker");

    const cardsBefore = value.slack.posts.length;
    expect(
      (
        await postEvent(value.app, {
          teamId: value.teamId,
          eventId: `E_ASK_NEXT_${crypto.randomUUID()}`,
          event: {
            type: "app_mention",
            user: value.ownerSlackUserId,
            channel: channelId,
            ts: "1700000700.0002",
            text: "and the second one",
          },
        })
      ).status,
    ).toBe(200);
    await drainAll(value.deps);
    expect(await interactions(routed.workspaceId)).toHaveLength(2);
    expect(
      value.slack.posts
        .slice(cardsBefore)
        .filter((post) => post.text.includes("more than one workspace")),
    ).toHaveLength(0);
  });

  test("someone with many workspaces can pick any of them, not only the first five", async () => {
    if (!available) return;
    const value = await fixture({ slackWorkspaceRouting: true, routedWorkspaceName: "zeta" });
    const routed = value.routed!;
    for (const name of ["Alpha", "Beta", "Delta", "Epsilon", "Gamma", "Iota"]) {
      const created = await createWorkspace(client.db, { accountId: value.owner.accountId, name });
      await grantWorkspaceAccess(client.db, {
        accountId: value.owner.accountId,
        workspaceId: created.id,
        subjectId: value.owner.subjectId,
        permissions: ["sessions:create", "sessions:read", "sessions:control"],
      });
    }
    const event = {
      teamId: value.teamId,
      eventId: `E_MANY_${crypto.randomUUID()}`,
      event: {
        type: "app_mention",
        user: value.ownerSlackUserId,
        channel: "C_MANY_WORKSPACES",
        ts: "1700000710.0001",
        text: "check the last one",
      },
    };
    expect((await postEvent(value.app, event)).status).toBe(200);
    await drainAll(value.deps);
    const card = value.slack.posts.at(-1)!;
    type Menu = {
      type: string;
      option_groups: Array<{ options: Array<{ text: { text: string }; value: string }> }>;
    };
    const menu = (card.blocks as Array<{ type: string; elements?: Menu[] }>)
      .flatMap((block) => (block.type === "actions" ? (block.elements ?? []) : []))
      .find((element) => element.type === "static_select")!;
    const options = menu.option_groups[0]!.options;
    expect(options.map((option) => option.text.text)).toEqual([
      "Alpha",
      "Beta",
      "Delta",
      "Epsilon",
      "Gamma",
      "Iota",
      "Slack interactions",
      "zeta",
    ]);
    const click = await value.app.request(
      signedRequest(
        "/v1/integrations/slack/interactions",
        new URLSearchParams({
          payload: JSON.stringify({
            type: "block_actions",
            team: { id: value.teamId },
            user: { id: value.ownerSlackUserId },
            channel: { id: card.channel },
            message: { ts: card.timestamp },
            actions: [
              {
                type: "static_select",
                action_id: "opengeni.route.select",
                action_ts: "1760000000.000010",
                selected_option: { value: options.at(-1)!.value },
              },
            ],
          }),
        }).toString(),
        "application/x-www-form-urlencoded",
      ),
    );
    expect(click.status).toBe(200);
    await drainAll(value.deps);
    const [started] = await interactions(routed.workspaceId);
    expect(started?.session_id).toBeTruthy();
  });

  test("a second click on a settled picker cannot start a second session", async () => {
    if (!available) return;
    const value = await fixture({
      slackWorkspaceRouting: true,
      routedWorkspaceName: "Platform",
    });
    const routed = value.routed!;
    expect(
      (
        await postEvent(value.app, {
          teamId: value.teamId,
          eventId: `E_DOUBLE_${crypto.randomUUID()}`,
          event: {
            type: "app_mention",
            user: value.ownerSlackUserId,
            channel: "C_DOUBLE_CLICK",
            ts: "1700000800.0001",
            text: "ship it",
          },
        })
      ).status,
    ).toBe(200);
    await drainAll(value.deps);
    const card = value.slack.posts.at(-1)!;
    const [option] = await shared!.admin<{ id: string }[]>`
      select o.id from slack_route_prompt_options o
      join slack_route_prompts p on p.id = o.prompt_id
      where p.connection_id = ${value.connectionId}
        and o.candidate_workspace_id = ${routed.workspaceId}`;
    const click = (actionTs: string) =>
      value.app.request(
        signedRequest(
          "/v1/integrations/slack/interactions",
          new URLSearchParams({
            payload: JSON.stringify({
              type: "block_actions",
              team: { id: value.teamId },
              user: { id: value.ownerSlackUserId },
              channel: { id: card.channel },
              message: { ts: card.timestamp },
              actions: [
                {
                  action_id: "opengeni.route.select",
                  action_ts: actionTs,
                  value: option!.id,
                },
              ],
            }),
          }).toString(),
          "application/x-www-form-urlencoded",
        ),
      );
    // Two distinct clicks, not one deduped by a colliding timestamp.
    expect((await click("1760000000.000011")).status).toBe(200);
    expect((await click("1760000000.000012")).status).toBe(200);
    await drainAll(value.deps);
    expect(await interactions(routed.workspaceId)).toHaveLength(1);
    // The second click says so rather than wedging the post ledger.
    expect(value.slack.calls.filter((call) => call.method === "chat.update").length).toBe(2);
  });

  test("an unanswered picker expires instead of deadening the conversation", async () => {
    if (!available) return;
    const value = await fixture({
      slackWorkspaceRouting: true,
      routedWorkspaceName: "Platform",
    });
    const channelId = "C_EXPIRING";
    const ask = (suffix: string, ts: string) =>
      postEvent(value.app, {
        teamId: value.teamId,
        eventId: `E_EXPIRE_${suffix}_${crypto.randomUUID()}`,
        event: {
          type: "app_mention",
          user: value.ownerSlackUserId,
          channel: channelId,
          ts,
          text: "please decide",
        },
      });
    expect((await ask("first", "1700000900.0001")).status).toBe(200);
    await drainAll(value.deps);
    const [pending] = await shared!.admin<{ id: string }[]>`
      select id from slack_route_prompts
      where connection_id = ${value.connectionId} and status = 'pending'`;
    expect(pending?.id).toBeTruthy();

    // Nobody clicks, and the card ages out.
    await shared!.admin`
      update slack_route_prompts set expires_at = now() - interval '1 minute'
      where id = ${pending!.id}::uuid`;

    expect((await ask("second", "1700000900.0002")).status).toBe(200);
    await drainAll(value.deps);
    const rows = await shared!.admin<{ id: string; status: string }[]>`
      select id, status from slack_route_prompts
      where connection_id = ${value.connectionId} order by created_at`;
    // The dead row is settled and a fresh question is asked, rather than the
    // channel silently swallowing every later message forever.
    expect(rows.map((row) => row.status)).toEqual(["expired", "pending"]);
  });

  test("asking one person in a channel does not swallow another person's request", async () => {
    if (!available) return;
    const value = await fixture({
      slackWorkspaceRouting: true,
      routedWorkspaceName: "Platform",
      linkOther: true,
    });
    // Both people must be genuinely ambiguous, or the sole-candidate rule
    // correctly answers for them without asking.
    await grantWorkspaceAccess(client.db, {
      accountId: value.owner.accountId,
      workspaceId: value.routed!.workspaceId,
      subjectId: value.otherSubjectId,
      permissions: ["sessions:create", "sessions:read", "sessions:control"],
    });
    const channelId = "C_TWO_PEOPLE";
    for (const [suffix, user, ts] of [
      ["owner", value.ownerSlackUserId, "1700001000.0001"],
      ["other", value.otherSlackUserId, "1700001000.0002"],
    ] as const) {
      expect(
        (
          await postEvent(value.app, {
            teamId: value.teamId,
            eventId: `E_TWO_${suffix}_${crypto.randomUUID()}`,
            event: {
              type: "app_mention",
              user,
              channel: channelId,
              ts,
              text: "my own request",
            },
          })
        ).status,
      ).toBe(200);
    }
    await drainAll(value.deps);
    const asked = await shared!.admin<{ slack_user_id: string }[]>`
      select slack_user_id from slack_route_prompts
      where connection_id = ${value.connectionId} and status = 'pending'
      order by slack_user_id`;
    expect(asked.map((row) => row.slack_user_id).sort()).toEqual(
      [value.ownerSlackUserId, value.otherSlackUserId].sort(),
    );
  });

  test("says where routed work went, and stays quiet when there was no choice", async () => {
    if (!available) return;
    const value = await fixture({
      slackWorkspaceRouting: true,
      routedWorkspaceName: "Platform",
    });
    const routed = value.routed!;
    const channelId = "C_WORKSPACE_LINE";
    await upsertSlackChannelRoute(
      client.db,
      { accountId: value.owner.accountId, workspaceId: value.owner.workspaceId },
      {
        connectionId: value.connectionId,
        slackTeamId: value.teamId,
        slackChannelId: channelId,
        targetAccountId: routed.accountId,
        targetWorkspaceId: routed.workspaceId,
        decidedBySubjectId: value.owner.subjectId,
        decidedBySlackUserId: value.ownerSlackUserId,
        source: "admin",
      },
    );
    expect(
      (
        await postEvent(value.app, {
          teamId: value.teamId,
          eventId: `E_LINE_${crypto.randomUUID()}`,
          event: {
            type: "app_mention",
            user: value.ownerSlackUserId,
            channel: channelId,
            ts: "1700001100.0001",
            text: "do the routed thing",
          },
        })
      ).status,
    ).toBe(200);
    await drainAll(value.deps);

    // The workspace is named once, inline, in the first message's linked
    // sentence, and never as a separate line.
    const routedAck = value.slack.posts.at(-1)!;
    expect(routedAck.text.split("\n")[0]).toMatch(
      /^<https:\/\/app\.example\.test\/workspaces\/[^|]+\|Opengeni started this task> in \*Platform\*\.$/u,
    );
    expect(routedAck.text).not.toContain("->");
    expect(JSON.stringify(routedAck.blocks)).not.toContain("->");
    const [label] = await shared!.admin<
      { id: string; routed_workspace_label: string | null; session_id: string }[]
    >`
      select id, routed_workspace_label, session_id from slack_interactions
      where workspace_id = ${routed.workspaceId}`;
    expect(label?.routed_workspace_label).toBe("Platform");
    // Every later message sits in the first message's thread, so none repeats
    // the workspace. Its ids move to `:v3`, away from the bytes an older image
    // would render with the line for the same message.
    const beforeResult = value.slack.posts.length;
    await appendSessionEvents(client.db, routed.workspaceId, label!.session_id, [
      { type: "turn.completed", payload: { output: "Routed result." } },
    ]);
    await drainAll(value.deps);
    const [result] = value.slack.posts.slice(beforeResult);
    expect(result).toMatchObject({ text: "Routed result.", blocks: null });
    const resultSequence = await lastSequence(
      routed.workspaceId,
      label!.session_id,
      "turn.completed",
    );
    expect(result!.clientMessageId).toBe(
      deterministicUuidForTest(`slack-delivery:${label!.id}:${resultSequence}:final:v3`),
    );

    // An install where the person has exactly one workspace made no choice, so
    // a constant footer on every message would be noise rather than
    // information. Same flag, same code path, no line.
    const single = await fixture({ slackWorkspaceRouting: true });
    expect(
      (
        await postEvent(single.app, {
          teamId: single.teamId,
          eventId: `E_QUIET_${crypto.randomUUID()}`,
          event: {
            type: "app_mention",
            user: single.ownerSlackUserId,
            channel: "C_QUIET",
            ts: "1700001100.0002",
            text: "and the quiet one",
          },
        })
      ).status,
    ).toBe(200);
    await drainAll(single.deps);
    expect(single.slack.posts.length).toBeGreaterThan(0);
    expect(single.slack.posts.every((post) => !post.text.includes("->"))).toBe(true);
    const [quietLabel] = await shared!.admin<{ routed_workspace_label: string | null }[]>`
      select routed_workspace_label from slack_interactions
      where workspace_id = ${single.owner.workspaceId}`;
    expect(quietLabel?.routed_workspace_label).toBeNull();
  });

  test("a routed workspace the person cannot reach never falls back to another one", async () => {
    if (!available) return;
    // The headline rule: Opengeni does not quietly serve this from a workspace
    // the person does happen to belong to.
    const value = await fixture({
      slackWorkspaceRouting: true,
      routedWorkspaceName: "Platform",
      linkOther: true,
    });
    const routed = value.routed!;
    const channelId = "C_NO_ACCESS";
    await upsertSlackChannelRoute(
      client.db,
      { accountId: value.owner.accountId, workspaceId: value.owner.workspaceId },
      {
        connectionId: value.connectionId,
        slackTeamId: value.teamId,
        slackChannelId: channelId,
        targetAccountId: routed.accountId,
        targetWorkspaceId: routed.workspaceId,
        decidedBySubjectId: value.owner.subjectId,
        decidedBySlackUserId: value.ownerSlackUserId,
        source: "admin",
      },
    );
    // The other linked human is a member of the installation's workspace only.
    expect(
      (
        await postEvent(value.app, {
          teamId: value.teamId,
          eventId: `E_NO_ACCESS_${crypto.randomUUID()}`,
          event: {
            type: "app_mention",
            user: value.otherSlackUserId,
            channel: channelId,
            ts: "1700000600.0001",
            text: "please do this",
          },
        })
      ).status,
    ).toBe(200);
    await drainAll(value.deps);

    expect(await interactions(routed.workspaceId)).toHaveLength(0);
    expect(await interactions(value.owner.workspaceId)).toHaveLength(0);
    const [sessions] = await shared!.admin<{ n: number }[]>`
      select count(*)::int as n from sessions
      where workspace_id in (${value.owner.workspaceId}, ${routed.workspaceId})`;
    expect(sessions!.n).toBe(0);
    const refusal = value.slack.posts.find((post) => post.text.includes("No session was created."));
    expect(refusal?.text).toContain("do not have access");
    // The access-request link is minted for the workspace they actually need,
    // not the installation's, or it would send them to a page that refuses them.
    const url = /https:\/\/\S+/u.exec(refusal!.text)![0].replace(/\.$/u, "");
    const linkToken = new URLSearchParams(new URL(url).hash.slice(1)).get("slack_link");
    expect(verifySlackUserLinkToken(signingMaterial, linkToken!)?.workspaceId).toBe(
      routed.workspaceId,
    );

    // The message carries a signed token and is posted under a deterministic
    // operation id, so a retry has to render the SAME bytes. A freshly minted
    // token would be a different digest under one id, which the post ledger
    // refuses permanently.
    const before = value.slack.posts.length;
    expect(
      (
        await postEvent(value.app, {
          teamId: value.teamId,
          eventId: `E_NO_ACCESS_RETRY_${crypto.randomUUID()}`,
          event: {
            type: "app_mention",
            user: value.otherSlackUserId,
            channel: channelId,
            ts: "1700000600.0002",
            text: "please do this again",
          },
        })
      ).status,
    ).toBe(200);
    await drainAll(value.deps);
    const second = value.slack.posts
      .slice(before)
      .find((post) => post.text.includes("Request access"));
    expect(second).toBeTruthy();
    // Same inbox row would give identical bytes; a different row legitimately
    // mints its own token, so compare the stable half.
    expect(second!.text.split("Request access:")[0]).toBe(
      refusal!.text.split("Request access:")[0],
    );
  });

  test("one workspace is not a choice, so an ordinary install never notices the flag", async () => {
    if (!available) return;
    // Same event, flag on, but the subject can only use the installation's
    // workspace. This is what keeps the flag quiet for existing installs.
    const value = await fixture({ slackWorkspaceRouting: true });
    expect(
      (
        await postEvent(value.app, {
          teamId: value.teamId,
          eventId: `E_SOLE_${crypto.randomUUID()}`,
          event: {
            type: "app_mention",
            user: value.ownerSlackUserId,
            channel: "C_SOLE",
            ts: "1700000500.0001",
            text: "just do it",
          },
        })
      ).status,
    ).toBe(200);
    await drainAll(value.deps);
    const [route] = await interactions(value.owner.workspaceId);
    expect(route?.session_id).toBeTruthy();
  });

  test("App Home never publishes task data without Slack's current view hash", async () => {
    if (!available) return;
    const value = await fixture();
    await createSessionForRequest(value.deps, value.owner, value.owner.workspaceId, {
      initialMessage: "Must remain hidden without a Slack view hash",
      model: "gpt-5.6-terra",
      sandboxBackend: "none",
    });
    expect(
      (
        await postEvent(value.app, {
          teamId: value.teamId,
          eventId: `E_HOME_NO_HASH_${crypto.randomUUID()}`,
          event: {
            type: "app_home_opened",
            user: value.ownerSlackUserId,
            tab: "home",
          },
        })
      ).status,
    ).toBe(200);
    expect(await drainAll(value.deps)).toBe(1);
    const view = JSON.stringify(value.slack.homePublications.at(-1)!.view.blocks);
    expect(view).toContain("Refresh Opengeni Home");
    expect(view).not.toContain("Must remain hidden without a Slack view hash");
  });

  test("App Home serializes overlapping refreshes so revoked content cannot win last", async () => {
    if (!available) return;
    const value = await fixture();
    await createSessionForRequest(value.deps, value.owner, value.owner.workspaceId, {
      initialMessage: "Must not overwrite the revoked view",
      model: "gpt-5.6-terra",
      sandboxBackend: "none",
    });
    const firstEvent = {
      teamId: value.teamId,
      eventId: `E_HOME_RACE_A_${crypto.randomUUID()}`,
      event: {
        type: "app_home_opened",
        user: value.ownerSlackUserId,
        tab: "home",
        view: { hash: "home-hash-a" },
      },
    };
    value.slack.setHomeViewHash(value.ownerSlackUserId, "home-hash-a");
    expect((await postEvent(value.app, firstEvent)).status).toBe(200);
    const pause = value.slack.pauseBeforeHomePublish(value.ownerSlackUserId);
    const firstDrain = drainSlackInteractionsOnce(value.deps);
    await pause.entered;

    await shared!.admin`
      delete from slack_bot_user_links
      where workspace_id = ${value.owner.workspaceId}
        and connection_id = ${value.connectionId}
        and slack_user_id = ${value.ownerSlackUserId}`;
    expect(
      (
        await postEvent(value.app, {
          ...firstEvent,
          eventId: `E_HOME_RACE_B_${crypto.randomUUID()}`,
          event: { ...firstEvent.event, view: { hash: "home-hash-a" } },
        })
      ).status,
    ).toBe(200);
    expect(await drainSlackInteractionsOnce(value.deps)).toBe(false);

    pause.release();
    expect(await firstDrain).toBe(true);
    expect(await drainSlackInteractionsOnce(value.deps)).toBe(true);
    expect(await drainSlackInteractionsOnce(value.deps)).toBe(false);
    expect(value.slack.homePublications.map((publication) => publication.hash)).toEqual([
      "home-hash-a",
      null,
    ]);
    const finalView = JSON.stringify(value.slack.homePublications.at(-1)!.view.blocks);
    expect(finalView).toContain("Connect your Opengeni account");
    expect(finalView).not.toContain("Must not overwrite the revoked view");
  });

  test("App Home scans beyond the newest page for older tasks needing attention", async () => {
    if (!available) return;
    const value = await fixture();
    const urgent = await createSessionForRequest(value.deps, value.owner, value.owner.workspaceId, {
      initialMessage: "Older urgent task remains visible",
      model: "gpt-5.6-terra",
      sandboxBackend: "none",
    });
    await updateSessionTitle(
      value.deps,
      value.owner,
      urgent.id,
      "Older urgent task remains visible",
      "user",
    );
    await withWorkspaceSessionActivityRls(client.db, value.owner.workspaceId, async (db) => {
      // Abort a slow fixture transaction before the enclosing test can time out
      // and leave its event work running alongside the next test.
      await db.execute(sql`select set_config('statement_timeout', '60s', true)`);
      await db.execute(sql`
        update sessions
        set status = 'failed', updated_at = now() - interval '2 hours'
        where workspace_id = ${value.owner.workspaceId} and id = ${urgent.id}`);
      await db.execute(sql`
        insert into sessions (
          account_id, workspace_id, status, initial_message, resources, tools, metadata,
          model, reasoning_effort, latency_mode, sandbox_backend, sandbox_group_id,
          tool_policy, created_at, updated_at
        )
        select ${value.owner.accountId}, ${value.owner.workspaceId}, 'idle',
          'Newer completed task ' || n::text, '[]'::jsonb, '[]'::jsonb, '{}'::jsonb,
          'gpt-5.6-terra', 'medium', 'standard', 'none', gen_random_uuid(),
          jsonb_build_object('mode', 'explicit', 'inheritedFromSessionId', null),
          statement_timestamp() - make_interval(secs => n),
          statement_timestamp() - make_interval(secs => n)
        from generate_series(1, 500) as generated(n)
      `);
    });
    expect(
      (
        await postEvent(value.app, {
          teamId: value.teamId,
          eventId: `E_HOME_SCAN_${crypto.randomUUID()}`,
          event: {
            type: "app_home_opened",
            user: value.ownerSlackUserId,
            tab: "home",
            view: { hash: "home-hash-pagination" },
          },
        })
      ).status,
    ).toBe(200);
    expect(await drainAll(value.deps)).toBe(1);
    const view = JSON.stringify(value.slack.homePublications.at(-1)!.view.blocks);
    expect(view).toContain("Older urgent task remains visible");
  }, 180_000);

  test("Slack identity link tokens are scoped, tamper-evident, and short-lived", () => {
    const now = 1_800_000_000_000;
    const input = {
      workspaceId: crypto.randomUUID(),
      connectionId: crypto.randomUUID(),
      slackTeamId: "T_LINK",
      slackUserId: "U_LINK",
    };
    const token = createSlackUserLinkToken(signingMaterial, input, now);
    expect(verifySlackUserLinkToken(signingMaterial, token, now)).toMatchObject(input);
    expect(verifySlackUserLinkToken(signingMaterial, `${token}x`, now)).toBeNull();
    expect(verifySlackUserLinkToken(signingMaterial, token, now + 16 * 60_000)).toBeNull();
  });

  test("managed signed-link access requests remain token-free and complete only after admin approval", async () => {
    if (!available) return;
    const value = await fixture({
      ownerPermissions: ["workspace:admin", "members:manage", "sessions:create"],
    });
    const requesterId = `slack-access-requester-${crypto.randomUUID()}`;
    const otherId = `slack-access-other-${crypto.randomUUID()}`;
    const ownerId = value.owner.subjectId.replace(/^user:/, "");
    for (const userId of [requesterId, otherId, ownerId]) {
      await shared!.admin`
        insert into auth_users (id, name, email, email_verified)
        values (
          ${userId},
          ${userId === ownerId ? "Slack access admin" : "Slack access requester"},
          ${`${userId}@example.test`},
          true
        )
      `;
      await shared!.admin`
        insert into auth_identities (id, user_id, provider_id, account_id)
        values (${crypto.randomUUID()}, ${userId}, 'credential', ${userId})
      `;
      const identity = await synchronizeCanonicalHumanLoginBindings(client.db, userId);
      await shared!.admin`
        insert into auth_sessions (
          id, user_id, token, expires_at,
          identity_id, identity_revision, auth_revision
        ) values (
          ${`session-${userId}`}, ${userId}, ${crypto.randomUUID()}, now() + interval '1 hour',
          ${identity.identityId}, ${identity.identityRevision}, ${identity.authRevision}
        )
      `;
    }
    Reflect.set(value.deps, "managedAuth", {
      api: {
        getSession: async ({ headers }: { headers: Headers }) => {
          const userId = headers.get("x-test-managed-user");
          return {
            headers: new Headers(),
            response: userId
              ? {
                  session: {
                    id: `session-${userId}`,
                    userId,
                    expiresAt: new Date(Date.now() + 60_000),
                  },
                  user: {
                    id: userId,
                    email: `${userId}@example.test`,
                    name: userId === ownerId ? "Slack access admin" : "Slack access requester",
                  },
                }
              : null,
          };
        },
      },
    });

    const slackUserId = `U_ACCESS_${crypto.randomUUID()}`;
    const linkToken = createSlackUserLinkToken(signingMaterial, {
      workspaceId: value.owner.workspaceId,
      connectionId: value.connectionId,
      slackTeamId: value.teamId,
      slackUserId,
    });
    const basePath = `/v1/workspaces/${value.owner.workspaceId}/integrations/slack/user-link-intents`;
    const requesterHeaders = {
      "content-type": "application/json",
      "x-test-managed-user": requesterId,
    };
    const ownerHeaders = {
      "content-type": "application/json",
      "x-test-managed-user": ownerId,
    };

    const bearerRejected = await value.app.request(basePath, {
      method: "POST",
      headers: {
        ...requesterHeaders,
        authorization: "Bearer must-not-authorize-browser-linking",
      },
      body: JSON.stringify({ linkToken }),
    });
    expect(bearerRejected.status).toBe(401);

    for (const invalidToken of [
      `${linkToken}x`,
      createSlackUserLinkToken(
        signingMaterial,
        {
          workspaceId: value.owner.workspaceId,
          connectionId: value.connectionId,
          slackTeamId: value.teamId,
          slackUserId,
        },
        Date.now() - 16 * 60_000,
      ),
    ]) {
      const invalid = await value.app.request(basePath, {
        method: "POST",
        headers: requesterHeaders,
        body: JSON.stringify({ linkToken: invalidToken }),
      });
      expect(invalid.status).toBe(400);
      const body = await invalid.text();
      expect(body).toContain("Request a fresh link from Slack");
      expect(body).not.toContain("Slack interactions");
      expect(body).not.toContain(invalidToken);
    }

    const prepareResponse = await value.app.request(basePath, {
      method: "POST",
      headers: requesterHeaders,
      body: JSON.stringify({ linkToken }),
    });
    expect(prepareResponse.status).toBe(201);
    const prepared = (await prepareResponse.json()) as {
      id: string;
      status: string;
      version: number;
      workspaceDisplayName: string | null;
    };
    expect(prepared).toMatchObject({
      status: "prepared",
      version: 1,
      workspaceDisplayName: "Slack interactions",
    });
    expect(JSON.stringify(prepared)).not.toContain(linkToken);
    expect(JSON.stringify(prepared)).not.toContain("tokenDigest");
    const replayResponse = await value.app.request(basePath, {
      method: "POST",
      headers: requesterHeaders,
      body: JSON.stringify({ linkToken }),
    });
    expect(replayResponse.status).toBe(201);
    expect(await replayResponse.json()).toMatchObject({
      id: prepared.id,
      status: "prepared",
      version: 1,
    });

    const crossUser = await value.app.request(`${basePath}/${prepared.id}`, {
      headers: { "x-test-managed-user": otherId },
    });
    expect(crossUser.status).toBe(400);
    const crossUserBody = await crossUser.text();
    expect(crossUserBody).toContain("Request a fresh link from Slack");
    expect(crossUserBody).not.toContain("Slack interactions");

    const requestedResponse = await value.app.request(`${basePath}/${prepared.id}/request-access`, {
      method: "POST",
      headers: requesterHeaders,
      body: JSON.stringify({ expectedVersion: 1, idempotencyKey: crypto.randomUUID() }),
    });
    expect(requestedResponse.status).toBe(200);
    const requested = (await requestedResponse.json()) as { status: string; version: number };
    expect(requested).toMatchObject({ status: "pending", version: 2 });

    const listResponse = await value.app.request(
      `/v1/workspaces/${value.owner.workspaceId}/members/access-requests/slack`,
      { headers: { "x-test-managed-user": ownerId } },
    );
    expect(listResponse.status).toBe(200);
    const listed = (await listResponse.json()) as { requests: Array<{ id: string }> };
    expect(listed.requests.map((request) => request.id)).toContain(prepared.id);

    const approveResponse = await value.app.request(
      `/v1/workspaces/${value.owner.workspaceId}/members/access-requests/slack/${prepared.id}/approve`,
      {
        method: "POST",
        headers: ownerHeaders,
        body: JSON.stringify({
          expectedVersion: 2,
          idempotencyKey: crypto.randomUUID(),
          role: "member",
          permissions: ["sessions:create", "sessions:read"],
        }),
      },
    );
    expect(approveResponse.status).toBe(200);
    expect(await approveResponse.json()).toMatchObject({ status: "completed", version: 3 });

    const requesterSubjectId = `user:${requesterId}`;
    expect(
      await getWorkspaceGrant(client.db, requesterSubjectId, value.owner.workspaceId),
    ).toMatchObject({
      subjectId: requesterSubjectId,
      permissions: ["sessions:create", "sessions:read"],
    });
    expect(
      await getSlackBotUserLink(
        client.db,
        value.owner.workspaceId,
        value.connectionId,
        slackUserId,
      ),
    ).toMatchObject({ subjectId: requesterSubjectId });

    const completedResponse = await value.app.request(`${basePath}/${prepared.id}`, {
      headers: { "x-test-managed-user": requesterId },
    });
    expect(completedResponse.status).toBe(200);
    expect(await completedResponse.json()).toMatchObject({ status: "completed", version: 3 });

    const cancelSlackUserId = `U_CANCEL_${crypto.randomUUID()}`;
    const cancelToken = createSlackUserLinkToken(signingMaterial, {
      workspaceId: value.owner.workspaceId,
      connectionId: value.connectionId,
      slackTeamId: value.teamId,
      slackUserId: cancelSlackUserId,
    });
    const cancelPrepare = await value.app.request(basePath, {
      method: "POST",
      headers: { ...requesterHeaders, "x-test-managed-user": otherId },
      body: JSON.stringify({ linkToken: cancelToken }),
    });
    expect(cancelPrepare.status).toBe(201);
    const cancelPrepared = (await cancelPrepare.json()) as { id: string; version: number };
    const cancelResponse = await value.app.request(`${basePath}/${cancelPrepared.id}/cancel`, {
      method: "POST",
      headers: { ...requesterHeaders, "x-test-managed-user": otherId },
      body: JSON.stringify({
        expectedVersion: cancelPrepared.version,
        idempotencyKey: crypto.randomUUID(),
      }),
    });
    expect(cancelResponse.status).toBe(200);
    expect(await cancelResponse.json()).toMatchObject({ status: "cancelled", version: 2 });
    expect(
      await getSlackBotUserLink(
        client.db,
        value.owner.workspaceId,
        value.connectionId,
        cancelSlackUserId,
      ),
    ).toBeNull();
  });

  test("an organization admin who is a plain workspace member sees and decides access requests", async () => {
    if (!available) return;
    const value = await fixture();
    const suffix = crypto.randomUUID();
    const requesterId = `slack-request-requester-${suffix}`;
    const adminId = `slack-request-org-admin-${suffix}`;
    const memberId = `slack-request-org-member-${suffix}`;
    for (const userId of [requesterId, adminId, memberId]) {
      await shared!.admin`
        insert into auth_users (id, name, email, email_verified)
        values (${userId}, ${userId}, ${`${userId}@example.test`}, true)`;
      await shared!.admin`
        insert into auth_identities (id, user_id, provider_id, account_id)
        values (${crypto.randomUUID()}, ${userId}, 'credential', ${userId})`;
      const identity = await synchronizeCanonicalHumanLoginBindings(client.db, userId);
      await shared!.admin`
        insert into auth_sessions (
          id, user_id, token, expires_at, identity_id, identity_revision, auth_revision
        ) values (
          ${`session-${userId}`}, ${userId}, ${crypto.randomUUID()}, now() + interval '1 hour',
          ${identity.identityId}, ${identity.identityRevision}, ${identity.authRevision}
        )`;
    }
    // Both are plain Members of the workspace; only one administers the organization.
    for (const [userId, role] of [
      [adminId, "admin"],
      [memberId, "member"],
    ] as const) {
      const [personal] = await shared!.admin<{ id: string }[]>`
        insert into workspaces (account_id, name)
        values (${value.owner.accountId}, 'Personal') returning id`;
      await shared!.admin`
        insert into workspace_inference_controls (workspace_id, account_id)
        values (${personal!.id}, ${value.owner.accountId})`;
      await shared!.admin`
        insert into organization_memberships (
          account_id, subject_id, role, status, personal_workspace_id
        ) values (${value.owner.accountId}, ${`user:${userId}`}, ${role}, 'active', ${personal!.id})`;
      await grantWorkspaceAccess(client.db, {
        accountId: value.owner.accountId,
        workspaceId: value.owner.workspaceId,
        subjectId: `user:${userId}`,
        role: "member",
        permissions: ["workspace:read", "sessions:create", "sessions:read"],
      });
    }
    Reflect.set(value.deps, "managedAuth", {
      api: {
        getSession: async ({ headers }: { headers: Headers }) => {
          const userId = headers.get("x-test-managed-user");
          return {
            headers: new Headers(),
            response: userId
              ? {
                  session: {
                    id: `session-${userId}`,
                    userId,
                    expiresAt: new Date(Date.now() + 60_000),
                  },
                  user: { id: userId, email: `${userId}@example.test`, name: userId },
                }
              : null,
          };
        },
      },
    });
    const as = (userId: string) => ({
      "content-type": "application/json",
      "x-test-managed-user": userId,
    });
    const ask = async (slackUserId: string) => {
      const basePath = `/v1/workspaces/${value.owner.workspaceId}/integrations/slack/user-link-intents`;
      const prepared = await value.app.request(basePath, {
        method: "POST",
        headers: as(requesterId),
        body: JSON.stringify({
          linkToken: createSlackUserLinkToken(signingMaterial, {
            workspaceId: value.owner.workspaceId,
            connectionId: value.connectionId,
            slackTeamId: value.teamId,
            slackUserId,
          }),
        }),
      });
      expect(prepared.status).toBe(201);
      const { id } = (await prepared.json()) as { id: string };
      const requested = await value.app.request(`${basePath}/${id}/request-access`, {
        method: "POST",
        headers: as(requesterId),
        body: JSON.stringify({ expectedVersion: 1, idempotencyKey: crypto.randomUUID() }),
      });
      expect(requested.status).toBe(200);
      return id;
    };
    const requests = `/v1/workspaces/${value.owner.workspaceId}/members/access-requests/slack`;
    const decide = (userId: string, id: string, decision: "approve" | "deny") =>
      value.app.request(`${requests}/${id}/${decision}`, {
        method: "POST",
        headers: as(userId),
        body: JSON.stringify({
          expectedVersion: 2,
          idempotencyKey: crypto.randomUUID(),
          ...(decision === "approve"
            ? { role: "member", permissions: ["sessions:create", "sessions:read"] }
            : {}),
        }),
      });

    const first = await ask(`U_ORG_ADMIN_${suffix}`);
    // Someone who doesn't manage the workspace's people sees nothing and decides nothing.
    expect((await value.app.request(requests, { headers: as(memberId) })).status).toBe(403);
    expect((await decide(memberId, first, "deny")).status).toBe(403);

    // The organization admin manages them, exactly as on the Members routes.
    const listed = await value.app.request(requests, { headers: as(adminId) });
    expect(listed.status).toBe(200);
    expect(
      ((await listed.json()) as { requests: Array<{ id: string }> }).requests.map(
        (request) => request.id,
      ),
    ).toContain(first);
    const denied = await decide(adminId, first, "deny");
    expect(denied.status).toBe(200);
    expect(await denied.json()).toMatchObject({ status: "denied", version: 3 });

    const second = await ask(`U_ORG_ADMIN_SECOND_${suffix}`);
    const approved = await decide(adminId, second, "approve");
    expect(approved.status).toBe(200);
    expect(await approved.json()).toMatchObject({ status: "completed", version: 3 });
    expect(
      await getWorkspaceGrant(client.db, `user:${requesterId}`, value.owner.workspaceId),
    ).toMatchObject({ permissions: ["sessions:create", "sessions:read"] });
  });

  test("an organization member links a Slack account without workspace access only after confirming which one", async () => {
    if (!available) return;
    const value = await fixture();
    const memberId = `slack-org-member-${crypto.randomUUID()}`;
    const outsiderId = `slack-org-outsider-${crypto.randomUUID()}`;
    for (const userId of [memberId, outsiderId]) {
      await shared!.admin`
        insert into auth_users (id, name, email, email_verified)
        values (${userId}, 'Slack linker', ${`${userId}@example.test`}, true)`;
      await shared!.admin`
        insert into auth_identities (id, user_id, provider_id, account_id)
        values (${crypto.randomUUID()}, ${userId}, 'credential', ${userId})`;
      const identity = await synchronizeCanonicalHumanLoginBindings(client.db, userId);
      await shared!.admin`
        insert into auth_sessions (
          id, user_id, token, expires_at, identity_id, identity_revision, auth_revision
        ) values (
          ${`session-${userId}`}, ${userId}, ${crypto.randomUUID()}, now() + interval '1 hour',
          ${identity.identityId}, ${identity.identityRevision}, ${identity.authRevision}
        )`;
    }
    await activeOrganizationMember(value.owner.accountId, `user:${memberId}`);
    Reflect.set(value.deps, "managedAuth", {
      api: {
        getSession: async ({ headers }: { headers: Headers }) => {
          const userId = headers.get("x-test-managed-user");
          return {
            headers: new Headers(),
            response: userId
              ? {
                  session: {
                    id: `session-${userId}`,
                    userId,
                    expiresAt: new Date(Date.now() + 60_000),
                  },
                  user: { id: userId, email: `${userId}@example.test`, name: "Slack linker" },
                }
              : null,
          };
        },
      },
    });
    // Through the real app, so its workspace middleware applies: these people
    // have no access to the workspace.
    const api = fullApp(value.deps);
    const basePath = `/v1/workspaces/${value.owner.workspaceId}/integrations/slack/user-link-intents`;
    const as = (userId: string) => ({
      "content-type": "application/json",
      "x-test-managed-user": userId,
    });
    const prepare = async (userId: string, slackUserId: string) => {
      const response = await api.request(basePath, {
        method: "POST",
        headers: as(userId),
        body: JSON.stringify({
          linkToken: createSlackUserLinkToken(signingMaterial, {
            workspaceId: value.owner.workspaceId,
            connectionId: value.connectionId,
            slackTeamId: value.teamId,
            slackUserId,
          }),
        }),
      });
      expect(response.status).toBe(201);
      return (await response.json()) as {
        id: string;
        status: string;
        version: number;
        organizationMemberLink?: { slackAccountLabel: string | null } | null;
      };
    };
    const link = (userId: string, requestId: string, expectedVersion: number) =>
      api.request(`${basePath}/${requestId}/link`, {
        method: "POST",
        headers: as(userId),
        body: JSON.stringify({ expectedVersion, idempotencyKey: crypto.randomUUID() }),
      });

    // Opening the link links nothing; it offers the link, naming the account.
    const prepared = await prepare(memberId, "U0SAM");
    expect(prepared).toMatchObject({
      status: "prepared",
      version: 1,
      canLink: true,
      slackAccountLabel: "@Sam Lee (sam.lee) in Slack interaction test Slack",
      organizationMemberLink: {
        slackAccountLabel: "@Sam Lee (sam.lee) in Slack interaction test Slack",
      },
    });
    expect(
      await getSlackBotUserLink(client.db, value.owner.workspaceId, value.connectionId, "U0SAM"),
    ).toBeNull();
    const polled = await api.request(`${basePath}/${prepared.id}`, {
      headers: as(memberId),
    });
    expect(await polled.json()).toMatchObject({
      status: "prepared",
      organizationMemberLink: {
        slackAccountLabel: "@Sam Lee (sam.lee) in Slack interaction test Slack",
      },
    });

    // A stale confirmation changes nothing.
    expect((await link(memberId, prepared.id, 2)).status).toBe(409);
    const linked = await link(memberId, prepared.id, 1);
    expect(linked.status).toBe(200);
    expect(await linked.json()).toMatchObject({ status: "completed", version: 2 });
    expect(
      await getSlackBotUserLink(client.db, value.owner.workspaceId, value.connectionId, "U0SAM"),
    ).toMatchObject({ subjectId: `user:${memberId}` });
    // It grants no workspace access.
    expect(
      await getWorkspaceGrant(client.db, `user:${memberId}`, value.owner.workspaceId),
    ).toBeNull();
    // A retry reports the same link.
    expect(await (await link(memberId, prepared.id, 1)).json()).toMatchObject({
      status: "completed",
      version: 2,
    });

    // A cancelled request asks for a fresh link rather than refusing the member.
    const cancelledSlackUserId = `U_CANCELLED_${crypto.randomUUID()}`;
    const toCancel = await prepare(memberId, cancelledSlackUserId);
    const cancelled = await api.request(`${basePath}/${toCancel.id}/cancel`, {
      method: "POST",
      headers: as(memberId),
      body: JSON.stringify({ expectedVersion: 1, idempotencyKey: crypto.randomUUID() }),
    });
    expect(cancelled.status).toBe(200);
    const afterCancel = await link(memberId, toCancel.id, 2);
    expect(afterCancel.status).toBe(400);
    expect(await afterCancel.text()).toContain("Request a fresh link from Slack");
    expect(
      await getSlackBotUserLink(
        client.db,
        value.owner.workspaceId,
        value.connectionId,
        cancelledSlackUserId,
      ),
    ).toBeNull();

    // Someone outside the organization is not offered it and can't force it.
    const outsiderSlackUserId = `U_OUTSIDER_${crypto.randomUUID()}`;
    const outsider = await prepare(outsiderId, outsiderSlackUserId);
    expect(outsider).toMatchObject({
      status: "prepared",
      canLink: false,
      organizationMemberLink: null,
    });
    expect((await link(outsiderId, outsider.id, 1)).status).toBe(403);
    expect(
      await getSlackBotUserLink(
        client.db,
        value.owner.workspaceId,
        value.connectionId,
        outsiderSlackUserId,
      ),
    ).toBeNull();
    // Nor can anyone confirm another person's request.
    expect((await link(memberId, outsider.id, 1)).status).toBe(400);
    // Someone else's request gets the same answer whatever version they send.
    for (const action of ["link", "request-access", "cancel"]) {
      for (const expectedVersion of [1, 9]) {
        const response = await api.request(`${basePath}/${outsider.id}/${action}`, {
          method: "POST",
          headers: as(memberId),
          body: JSON.stringify({ expectedVersion, idempotencyKey: crypto.randomUUID() }),
        });
        expect(`${action}@${expectedVersion}:${response.status}`).toBe(
          `${action}@${expectedVersion}:400`,
        );
      }
    }
    // They can ask the workspace for access instead.
    const asked = await api.request(`${basePath}/${outsider.id}/request-access`, {
      method: "POST",
      headers: as(outsiderId),
      body: JSON.stringify({ expectedVersion: 1, idempotencyKey: crypto.randomUUID() }),
    });
    expect(asked.status).toBe(200);
    expect(await asked.json()).toMatchObject({ status: "pending", version: 2 });
    expect(
      await getWorkspaceGrant(client.db, `user:${outsiderId}`, value.owner.workspaceId),
    ).toBeNull();
    // The routes stay closed to anyone not signed in.
    expect(
      (
        await api.request(basePath, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ linkToken: "x" }),
        })
      ).status,
    ).toBe(401);
  });

  test("a workspace member's opened link links nothing until they confirm which Slack account it is", async () => {
    if (!available) return;
    const value = await fixture({ ownerPermissions: ["sessions:create", "sessions:read"] });
    const memberId = value.owner.subjectId.replace(/^user:/, "");
    await shared!.admin`
      insert into auth_users (id, name, email, email_verified)
      values (${memberId}, 'Slack linker', ${`${memberId}@example.test`}, true)`;
    await shared!.admin`
      insert into auth_identities (id, user_id, provider_id, account_id)
      values (${crypto.randomUUID()}, ${memberId}, 'credential', ${memberId})`;
    const identity = await synchronizeCanonicalHumanLoginBindings(client.db, memberId);
    await shared!.admin`
      insert into auth_sessions (
        id, user_id, token, expires_at, identity_id, identity_revision, auth_revision
      ) values (
        ${`session-${memberId}`}, ${memberId}, ${crypto.randomUUID()}, now() + interval '1 hour',
        ${identity.identityId}, ${identity.identityRevision}, ${identity.authRevision}
      )`;
    Reflect.set(value.deps, "managedAuth", {
      api: {
        getSession: async ({ headers }: { headers: Headers }) => {
          const userId = headers.get("x-test-managed-user");
          return {
            headers: new Headers(),
            response: userId
              ? {
                  session: {
                    id: `session-${userId}`,
                    userId,
                    expiresAt: new Date(Date.now() + 60_000),
                  },
                  user: { id: userId, email: `${userId}@example.test`, name: "Slack linker" },
                }
              : null,
          };
        },
      },
    });
    const api = fullApp(value.deps);
    const headers = { "content-type": "application/json", "x-test-managed-user": memberId };
    const linkToken = createSlackUserLinkToken(signingMaterial, {
      workspaceId: value.owner.workspaceId,
      connectionId: value.connectionId,
      slackTeamId: value.teamId,
      slackUserId: "U0SAM",
    });
    const basePath = `/v1/workspaces/${value.owner.workspaceId}/integrations/slack/user-link-intents`;
    const storedLinks = async () =>
      await shared!.admin<{ subjectId: string }[]>`
        select subject_id as "subjectId" from slack_bot_user_links
        where connection_id = ${value.connectionId} and slack_user_id = 'U0SAM'`;

    // Opening the link (which may have come from someone else) only prepares
    // it, naming the Slack account, even though the member could link it.
    const prepareResponse = await api.request(basePath, {
      method: "POST",
      headers,
      body: JSON.stringify({ linkToken }),
    });
    expect(prepareResponse.status).toBe(201);
    const prepared = (await prepareResponse.json()) as { id: string; version: number };
    expect(prepared).toMatchObject({
      status: "prepared",
      version: 1,
      canLink: true,
      slackAccountLabel: "@Sam Lee (sam.lee) in Slack interaction test Slack",
      organizationMemberLink: null,
    });
    expect([...(await storedLinks())]).toEqual([]);
    // Preparing again, or reading it, links nothing either.
    expect(
      await (
        await api.request(basePath, {
          method: "POST",
          headers,
          body: JSON.stringify({ linkToken }),
        })
      ).json(),
    ).toMatchObject({ id: prepared.id, status: "prepared", version: 1 });
    expect(
      await (await api.request(`${basePath}/${prepared.id}`, { headers })).json(),
    ).toMatchObject({ status: "prepared", version: 1, canLink: true });
    expect([...(await storedLinks())]).toEqual([]);

    // Only the explicit confirmation, at the version shown, links it.
    const link = (expectedVersion: number) =>
      api.request(`${basePath}/${prepared.id}/link`, {
        method: "POST",
        headers,
        body: JSON.stringify({ expectedVersion, idempotencyKey: crypto.randomUUID() }),
      });
    expect((await link(2)).status).toBe(409);
    expect([...(await storedLinks())]).toEqual([]);
    const linked = await link(1);
    expect(linked.status).toBe(200);
    expect(await linked.json()).toMatchObject({ status: "completed", version: 2 });
    expect([...(await storedLinks())]).toEqual([{ subjectId: value.owner.subjectId }]);

    // The route that linked on first use is gone.
    const legacy = await api.request(
      `/v1/workspaces/${value.owner.workspaceId}/integrations/slack/user-links`,
      { method: "POST", headers, body: JSON.stringify({ linkToken }) },
    );
    expect(legacy.status).toBe(404);
  });

  test("reaction ingress filters disabled, legacy-scope, wrong-emoji, and disallowed-channel events before content fetch", async () => {
    if (!available) return;
    const enabledScopes = [...OPENGENI_SLACK_BOT_REQUESTED_SCOPES];
    const value = await fixture({ grantedScopes: enabledScopes });
    const timestamp = "1705000000.000001";

    expect(
      (
        await postEvent(
          value.app,
          reactionEvent({
            teamId: value.teamId,
            eventId: `E_REACTION_DISABLED_${crypto.randomUUID()}`,
            userId: value.ownerSlackUserId,
            channelId: "C_ALLOWED",
            timestamp,
          }),
        )
      ).status,
    ).toBe(200);
    await updateWorkspaceSettings(client.db, value.owner.workspaceId, {
      slackReactionSummon: {
        enabled: true,
        emoji: "genie",
        channelPolicy: { mode: "allowlist", channelIds: ["C_ALLOWED"] },
      },
    });
    for (const event of [
      reactionEvent({
        teamId: value.teamId,
        eventId: `E_REACTION_WRONG_EMOJI_${crypto.randomUUID()}`,
        userId: value.ownerSlackUserId,
        channelId: "C_ALLOWED",
        timestamp,
        reaction: "robot_face",
      }),
      reactionEvent({
        teamId: value.teamId,
        eventId: `E_REACTION_DISALLOWED_CHANNEL_${crypto.randomUUID()}`,
        userId: value.ownerSlackUserId,
        channelId: "C_OTHER",
        timestamp,
      }),
    ]) {
      expect((await postEvent(value.app, event)).status).toBe(200);
    }

    const legacy = await fixture({
      grantedScopes: [...OPENGENI_SLACK_BOT_REQUIRED_SCOPES],
      slackReactionSummon: {
        enabled: true,
        emoji: "genie",
        channelPolicy: { mode: "bot_member" },
      },
    });
    expect(
      (
        await postEvent(
          legacy.app,
          reactionEvent({
            teamId: legacy.teamId,
            eventId: `E_REACTION_LEGACY_SCOPE_${crypto.randomUUID()}`,
            userId: legacy.ownerSlackUserId,
            channelId: "C_LEGACY",
            timestamp,
          }),
        )
      ).status,
    ).toBe(200);

    for (const workspaceId of [value.owner.workspaceId, legacy.owner.workspaceId]) {
      const [inbox] = await shared!.admin<{ count: number }[]>`
        select count(*)::int as count
        from slack_interaction_inbox
        where workspace_id = ${workspaceId}`;
      expect(inbox!.count).toBe(0);
    }
    expect(value.slack.calls).toHaveLength(0);
    expect(legacy.slack.calls).toHaveLength(0);
  });

  test("an exact authorized reaction starts one bounded root-thread session across retry and remove-readd delivery", async () => {
    if (!available) return;
    const channelId = "C_REACTION";
    const rootTimestamp = "1706000000.000001";
    const reactedTimestamp = "1706000000.000002";
    const value = await fixture({
      grantedScopes: [...OPENGENI_SLACK_BOT_REQUESTED_SCOPES],
      ownerPermissions: [
        "sessions:create",
        "sessions:read",
        "sessions:control",
        "scheduled_tasks:manage",
      ],
      slackReactionSummon: {
        enabled: true,
        emoji: "genie",
        channelPolicy: { mode: "allowlist", channelIds: [channelId] },
      },
    });
    await createSessionForRequest(value.deps, value.owner, value.owner.workspaceId, {
      initialMessage: "Previously selected model",
      model: "gpt-5.6-terra",
      sandboxBackend: "none",
    });
    value.slack.reactionContexts.set(`${channelId}:${reactedTimestamp}`, {
      messages: [
        {
          ts: rootTimestamp,
          user: "U_THREAD_ROOT",
          text: "Investigate the failed production deployment.",
        },
        {
          ts: reactedTimestamp,
          thread_ts: rootTimestamp,
          user: value.ownerSlackUserId,
          text: "Compare the logs and propose the safest rollback.",
          files: [{ id: "F_REACTION", name: "deploy.log", title: "Deployment log" }],
        },
      ],
      nextCursor: "bounded-more",
    });
    const firstEvent = reactionEvent({
      teamId: value.teamId,
      eventId: `E_REACTION_FIRST_${crypto.randomUUID()}`,
      userId: value.ownerSlackUserId,
      channelId,
      timestamp: reactedTimestamp,
    });
    expect((await postEvent(value.app, firstEvent)).status).toBe(200);
    expect((await postEvent(value.app, firstEvent)).status).toBe(200);
    expect(
      (
        await postEvent(
          value.app,
          reactionEvent({
            ...firstEvent,
            eventId: `E_REACTION_READD_${crypto.randomUUID()}`,
            userId: value.ownerSlackUserId,
            channelId,
            timestamp: reactedTimestamp,
          }),
        )
      ).status,
    ).toBe(200);
    const [queued] = await shared!.admin<{ count: number }[]>`
      select count(*)::int as count
      from slack_interaction_inbox
      where workspace_id = ${value.owner.workspaceId}`;
    expect(queued!.count).toBe(1);

    await drainAll({
      ...value.deps,
      bus: new MemoryEventBus(),
    } as ApiRouteDeps);

    expect(value.slack.calls.filter((call) => call.method === "conversations.replies")).toEqual([
      {
        method: "conversations.replies",
        channel: channelId,
        timestamp: rootTimestamp,
        latest: reactedTimestamp,
        inclusive: "true",
      },
    ]);
    expect(value.slack.reactionContextHits).toEqual([`${channelId}:${reactedTimestamp}`]);

    const [processed] = await shared!.admin<{ status: string; last_error_code: string | null }[]>`
      select status, last_error_code
      from slack_interaction_inbox
      where workspace_id = ${value.owner.workspaceId}`;
    expect(processed).toEqual({ status: "processed", last_error_code: null });

    const [route] = await interactions(value.owner.workspaceId);
    expect(route).toMatchObject({
      route_key: `${channelId}:${rootTimestamp}`,
      slack_thread_ts: rootTimestamp,
      visibility: "workspace",
    });
    expect(value.slack.calls.filter((call) => call.method === "conversations.info")).toHaveLength(
      3,
    );
    expect(value.slack.posts).toHaveLength(1);
    expect(value.slack.posts[0]).toMatchObject({
      channel: channelId,
      threadTimestamp: rootTimestamp,
    });
    // The reaction first message is one linked sentence plus its how-to: no
    // button, no separate link, no list of what the task started with.
    expect(value.slack.posts[0]!.text).toMatch(
      /^<https:\/\/app\.example\.test\/workspaces\/[^|]+\|Opengeni started this task> from the :genie: reaction\. If the request is unclear, Opengeni will ask in this thread\. Mention Opengeni in this thread to continue, or reply `stop` to stop\.$/u,
    );
    expect(value.slack.posts[0]!.blocks).toBeNull();
    expect(value.slack.posts[0]!.text).not.toContain("Open in Opengeni");

    const postsBeforeCompletion = value.slack.posts.length;
    await appendSessionEvents(client.db, value.owner.workspaceId, route!.session_id, [
      {
        type: "agent.message.completed",
        payload: { text: "The requested Slack check is complete." },
      },
      {
        type: "agent.message.completed",
        payload: { text: "The requested Slack check is complete." },
      },
      {
        type: "turn.completed",
        payload: {
          output: "The requested Slack check is complete.\n\nNo rollback is required.",
        },
      },
    ]);
    expect(await drainSlackInteractionsOnce(value.deps)).toBe(true);
    expect(await drainSlackInteractionsOnce(value.deps)).toBe(false);
    const completionPosts = value.slack.posts.slice(postsBeforeCompletion);
    expect(completionPosts).toHaveLength(1);
    // The result post is the result. No continuation prose and no recurring
    // action ride along, even for a requester who holds schedule authority.
    expect(completionPosts[0]!.text).toBe(
      "The requested Slack check is complete.\n\nNo rollback is required.",
    );
    expect(completionPosts[0]!.text).not.toContain("Reply in this thread");
    expect(completionPosts[0]!.text).not.toContain("Make recurring");
    expect(completionPosts[0]!.text).not.toContain("Compare the logs");
    expect(completionPosts[0]!.text).not.toContain("Open in Opengeni");
    expect(completionPosts[0]!.text).not.toContain("/sessions/");

    const [session] = await shared!.admin<
      {
        first_party_mcp_tools: string[];
        initial_message: string;
        initial_model_context: string | null;
        instructions: string | null;
        model: string;
      }[]
    >`
      select first_party_mcp_tools, initial_message, initial_model_context, instructions, model
      from sessions
      where workspace_id = ${value.owner.workspaceId}
        and id = ${route!.session_id}`;
    expect(session!.first_party_mcp_tools).toEqual([...DEFAULT_FIRST_PARTY_MCP_TOOLS]);
    expect(session!.initial_model_context).toBeNull();
    expect(session!.instructions).toBe(SLACK_SESSION_INSTRUCTIONS);
    expect(session!.model).toBe("gpt-5.6-terra");
    expect(session!.initial_message).toContain("[reacted message]");
    expect(session!.initial_message).toContain("Compare the logs and propose the safest rollback.");
    expect(session!.initial_message).toContain("Deployment log");
    expect(session!.initial_message).toContain(
      "Execute a direct, safe, sufficiently specified request immediately",
    );
    expect(session!.initial_message).toContain("Ask one concise clarifying question only when");
    expect(session!.instructions).toContain("accepted learning policy and scope");
    expect(session!.initial_message).toContain("bounded Slack context limit");
    const [persistence] = await shared!.admin<{ documents: number; memories: number }[]>`
      select
        (select count(*)::int from documents where workspace_id = ${value.owner.workspaceId}) as documents,
        (select count(*)::int from knowledge_memories where workspace_id = ${value.owner.workspaceId}) as memories`;
    expect(persistence).toEqual({ documents: 0, memories: 0 });
    const postPrincipals = await shared!.admin<{ subject_id: string }[]>`
      select subject_id
      from audit_events
      where workspace_id = ${value.owner.workspaceId}
        and action = 'slack_bot.message.post'
      order by occurred_at, id`;
    expect(new Set(postPrincipals.map((row) => row.subject_id))).toEqual(
      new Set(["service:slack-interaction"]),
    );
    // Analytics: the reaction-started task entered through Slack, not the web.
    const reactionSurfaces = await shared!.admin<{ surface: string | null }[]>`
      select surface from session_turns
      where workspace_id = ${value.owner.workspaceId}
        and session_id = ${route!.session_id}
        and source in ('user', 'api')`;
    expect(reactionSurfaces.map((row) => row.surface)).toEqual(["slack"]);
  });

  test("distinct same-owner reactions concurrently create one route with one durable message per Slack event", async () => {
    if (!available) return;
    const channelId = "C_REACTION_DISTINCT_CONCURRENT";
    const rootTimestamp = "1706050000.000001";
    const firstTimestamp = "1706050000.000002";
    const secondTimestamp = "1706050000.000003";
    const firstEventId = `E_REACTION_DISTINCT_FIRST_${crypto.randomUUID()}`;
    const secondEventId = `E_REACTION_DISTINCT_SECOND_${crypto.randomUUID()}`;
    const value = await fixture({
      grantedScopes: [...OPENGENI_SLACK_BOT_REQUESTED_SCOPES],
      slackReactionSummon: {
        enabled: true,
        emoji: "genie",
        channelPolicy: { mode: "allowlist", channelIds: [channelId] },
      },
    });
    value.slack.reactionContexts.set(`${channelId}:${firstTimestamp}`, {
      messages: [
        {
          ts: rootTimestamp,
          user: "U_THREAD_ROOT",
          text: "Investigate both independent deployment signals in this thread.",
        },
        {
          ts: firstTimestamp,
          thread_ts: rootTimestamp,
          user: value.ownerSlackUserId,
          text: "First distinct Slack reaction task.",
        },
      ],
    });
    value.slack.reactionContexts.set(`${channelId}:${secondTimestamp}`, {
      messages: [
        {
          ts: rootTimestamp,
          user: "U_THREAD_ROOT",
          text: "Investigate both independent deployment signals in this thread.",
        },
        {
          ts: secondTimestamp,
          thread_ts: rootTimestamp,
          user: value.ownerSlackUserId,
          text: "Second distinct Slack reaction task.",
        },
      ],
    });
    const firstEvent = reactionEvent({
      teamId: value.teamId,
      eventId: firstEventId,
      userId: value.ownerSlackUserId,
      channelId,
      timestamp: firstTimestamp,
    });
    const secondEvent = reactionEvent({
      teamId: value.teamId,
      eventId: secondEventId,
      userId: value.ownerSlackUserId,
      channelId,
      timestamp: secondTimestamp,
    });
    for (const event of [firstEvent, secondEvent, firstEvent]) {
      expect((await postEvent(value.app, event)).status).toBe(200);
    }
    const [queued] = await shared!.admin<{ count: number }[]>`
      select count(*)::int as count
      from slack_interaction_inbox
      where workspace_id = ${value.owner.workspaceId}`;
    expect(queued!.count).toBe(2);

    const { interaction } = await getOrCreateSlackInteraction(client.db, {
      accountId: value.owner.accountId,
      workspaceId: value.owner.workspaceId,
      connectionId: value.connectionId,
      slackTeamId: value.teamId,
      slackChannelId: channelId,
      slackThreadTs: rootTimestamp,
      routeKey: `${channelId}:${rootTimestamp}`,
      triggeringProviderEventId: firstEventId,
      owningSubjectId: value.owner.subjectId,
      visibility: "workspace",
    });
    const replicaA = createDb(shared!.appUrl, { max: 1 });
    const replicaB = createDb(shared!.appUrl, { max: 1 });
    const replicaADeps = {
      ...value.deps,
      db: replicaA.db,
      bus: new MemoryEventBus(),
    } as ApiRouteDeps;
    const replicaBDeps = {
      ...value.deps,
      db: replicaB.db,
      bus: new MemoryEventBus(),
    } as ApiRouteDeps;
    let drains: Array<Promise<boolean>> = [];
    try {
      await shared!.admin.begin(async (lockTx) => {
        await lockTx`
          select id from slack_interactions
          where id = ${interaction.id}
          for update`;
        const [blocker] = await lockTx<{ pid: number }[]>`
          select pg_backend_pid()::int as pid`;
        if (!blocker) throw new Error("expected Slack route lock backend");
        drains = [
          drainSlackInteractionsOnce(replicaADeps),
          drainSlackInteractionsOnce(replicaBDeps),
        ];
        await waitForBlockedAppQueries(blocker.pid, 2);

        const [duringBind] = await shared!.admin<
          {
            sessions: number;
            routes: number;
            inboxes: number;
            messages: number;
          }[]
        >`
          select
            (select count(*)::int from sessions
              where workspace_id = ${value.owner.workspaceId}) as sessions,
            (select count(*)::int from slack_interactions
              where workspace_id = ${value.owner.workspaceId}) as routes,
            (select count(*)::int from slack_interaction_inbox
              where workspace_id = ${value.owner.workspaceId}
                and status = 'processing') as inboxes,
            (select count(*)::int from session_events
              where workspace_id = ${value.owner.workspaceId}
                and session_id = ${interaction.sessionReservationId}
                and type = 'user.message') as messages`;
        expect(duringBind).toEqual({
          sessions: 1,
          routes: 1,
          inboxes: 2,
          messages: 2,
        });
      });
      expect(await Promise.all(drains)).toEqual([true, true]);

      const messageRows = await shared!.admin<{ client_event_id: string; text: string }[]>`
        select client_event_id, payload ->> 'text' as text
        from session_events
        where workspace_id = ${value.owner.workspaceId}
          and session_id = ${interaction.sessionReservationId}
          and type = 'user.message'
        order by client_event_id`;
      expect(messageRows).toEqual([
        {
          client_event_id: `slack:${firstEventId}`,
          text: expect.stringContaining("First distinct Slack reaction task."),
        },
        {
          client_event_id: `slack:${secondEventId}`,
          text: expect.stringContaining("Second distinct Slack reaction task."),
        },
      ]);
      const [route] = await interactions(value.owner.workspaceId);
      expect(route).toMatchObject({
        id: interaction.id,
        session_id: interaction.sessionReservationId,
        route_key: `${channelId}:${rootTimestamp}`,
      });
      let inboxRows = await shared!.admin<
        {
          id: string;
          provider_event_id: string;
          status: string;
          attempt_count: number;
        }[]
      >`
        select id, provider_event_id, status, attempt_count
        from slack_interaction_inbox
        where workspace_id = ${value.owner.workspaceId}
        order by provider_event_id`;
      for (const pendingInbox of inboxRows.filter((row) => row.status === "pending")) {
        await shared!.admin`
          update slack_interaction_inbox
          set retry_at = now() - interval '1 second'
          where id = ${pendingInbox.id}`;
        expect(await drainSlackInteractionsOnce(replicaADeps)).toBe(true);
      }
      inboxRows = await shared!.admin<
        {
          id: string;
          provider_event_id: string;
          status: string;
          attempt_count: number;
        }[]
      >`
        select id, provider_event_id, status, attempt_count
        from slack_interaction_inbox
        where workspace_id = ${value.owner.workspaceId}
        order by provider_event_id`;
      expect(inboxRows.map(({ attempt_count: _attemptCount, ...row }) => row)).toEqual([
        {
          id: expect.any(String),
          provider_event_id: firstEventId,
          status: "processed",
        },
        {
          id: expect.any(String),
          provider_event_id: secondEventId,
          status: "processed",
        },
      ]);
      expect(inboxRows.every((row) => row.attempt_count >= 1 && row.attempt_count <= 2)).toBe(true);
      expect(value.slack.posts).toHaveLength(1);

      for (const retryInbox of inboxRows) {
        await shared!.admin`
          update slack_interaction_inbox
          set status = 'pending', claim_holder_id = null, claim_expires_at = null,
            retry_at = now(), last_error_code = 'forced_retry', processed_at = null,
            updated_at = now()
          where id = ${retryInbox.id}`;
        expect(await drainSlackInteractionsOnce(replicaADeps)).toBe(true);
        const [afterRetry] = await shared!.admin<{ messages: number; attempts: number }[]>`
          select
            (select count(*)::int from session_events
              where workspace_id = ${value.owner.workspaceId}
                and session_id = ${interaction.sessionReservationId}
                and type = 'user.message') as messages,
            (select attempt_count::int from slack_interaction_inbox
              where id = ${retryInbox.id}) as attempts`;
        expect(afterRetry).toEqual({
          messages: 2,
          attempts: retryInbox.attempt_count + 1,
        });
      }
      expect((await postEvent(value.app, firstEvent)).status).toBe(200);
      const [afterIngressReplay] = await shared!.admin<{ inboxes: number; messages: number }[]>`
        select
          (select count(*)::int from slack_interaction_inbox
            where workspace_id = ${value.owner.workspaceId}) as inboxes,
          (select count(*)::int from session_events
            where workspace_id = ${value.owner.workspaceId}
              and session_id = ${interaction.sessionReservationId}
              and type = 'user.message') as messages`;
      expect(afterIngressReplay).toEqual({ inboxes: 2, messages: 2 });
    } finally {
      await Promise.allSettled(drains);
      await Promise.all([replicaA.close(), replicaB.close()]);
    }
  }, 60_000);

  test("an already-durable non-initial reaction settles after an ambiguous inbox outcome without mutable context replay", async () => {
    if (!available) return;
    const channelId = "C_REACTION_AMBIGUOUS_RETRY";
    const rootTimestamp = "1706070000.000001";
    const firstTimestamp = "1706070000.000002";
    const secondTimestamp = "1706070000.000003";
    const thirdTimestamp = "1706070000.000004";
    const firstEventId = `E_REACTION_AMBIGUOUS_A_${crypto.randomUUID()}`;
    const secondEventId = `E_REACTION_AMBIGUOUS_B_${crypto.randomUUID()}`;
    const thirdEventId = `E_REACTION_AMBIGUOUS_C_${crypto.randomUUID()}`;
    const value = await fixture({
      grantedScopes: [...OPENGENI_SLACK_BOT_REQUESTED_SCOPES],
      slackReactionSummon: {
        enabled: true,
        emoji: "genie",
        channelPolicy: { mode: "allowlist", channelIds: [channelId] },
      },
    });
    const rootMessage = {
      ts: rootTimestamp,
      user: "U_AMBIGUOUS_ROOT",
      text: "Preserve each independent signal while this thread evolves.",
    };
    value.slack.reactionContexts.set(`${channelId}:${firstTimestamp}`, {
      messages: [
        rootMessage,
        {
          ts: firstTimestamp,
          thread_ts: rootTimestamp,
          user: value.ownerSlackUserId,
          text: "Durable event A establishes the canonical session.",
        },
      ],
    });
    value.slack.reactionContexts.set(`${channelId}:${secondTimestamp}`, {
      messages: [
        rootMessage,
        {
          ts: secondTimestamp,
          thread_ts: rootTimestamp,
          user: value.ownerSlackUserId,
          text: "Original durable event B task text.",
        },
      ],
    });
    value.slack.reactionContexts.set(`${channelId}:${thirdTimestamp}`, {
      messages: [
        rootMessage,
        {
          ts: secondTimestamp,
          thread_ts: rootTimestamp,
          user: value.ownerSlackUserId,
          text: "Original durable event B task text.",
        },
        {
          ts: thirdTimestamp,
          thread_ts: rootTimestamp,
          user: value.ownerSlackUserId,
          text: "Later durable event C changes the session tail.",
        },
      ],
    });
    const firstEvent = reactionEvent({
      teamId: value.teamId,
      eventId: firstEventId,
      userId: value.ownerSlackUserId,
      channelId,
      timestamp: firstTimestamp,
    });
    const secondEvent = reactionEvent({
      teamId: value.teamId,
      eventId: secondEventId,
      userId: value.ownerSlackUserId,
      channelId,
      timestamp: secondTimestamp,
    });
    const thirdEvent = reactionEvent({
      teamId: value.teamId,
      eventId: thirdEventId,
      userId: value.ownerSlackUserId,
      channelId,
      timestamp: thirdTimestamp,
    });

    expect((await postEvent(value.app, firstEvent)).status).toBe(200);
    await drainAll(value.deps);
    const [route] = await shared!.admin<
      {
        session_id: string;
        owning_subject_id: string;
        workspace_id: string;
        connection_id: string;
      }[]
    >`
      select session_id, owning_subject_id, workspace_id, connection_id
      from slack_interactions
      where workspace_id = ${value.owner.workspaceId}`;
    expect(route).toEqual({
      session_id: expect.any(String),
      owning_subject_id: value.owner.subjectId,
      workspace_id: value.owner.workspaceId,
      connection_id: value.connectionId,
    });

    expect((await postEvent(value.app, secondEvent)).status).toBe(200);
    const [secondInbox] = await shared!.admin<{ id: string }[]>`
      select id
      from slack_interaction_inbox
      where workspace_id = ${value.owner.workspaceId}
        and provider_event_id = ${secondEventId}`;
    if (!secondInbox || !/^[0-9a-f-]{36}$/.test(secondInbox.id)) {
      throw new Error("expected a valid event B inbox id");
    }
    const suffix = crypto.randomUUID().replaceAll("-", "");
    const functionName = `og_test_slack_inbox_ambiguity_${suffix}`;
    const triggerName = `og_test_slack_inbox_ambiguity_${suffix}`;
    await shared!.admin.unsafe(`
      create function ${functionName}() returns trigger language plpgsql as $$
      begin
        if old.id = '${secondInbox.id}'::uuid
          and old.status = 'processing'
          and new.status = 'processed'
        then
          raise exception 'fixture ambiguous Slack inbox settlement';
        end if;
        return new;
      end;
      $$;
      create trigger ${triggerName}
        before update on slack_interaction_inbox
        for each row execute function ${functionName}();
    `);
    try {
      expect(await drainSlackInteractionsOnce(value.deps)).toBe(true);
    } finally {
      await shared!.admin.unsafe(`
        drop trigger if exists ${triggerName} on slack_interaction_inbox;
        drop function if exists ${functionName}();
      `);
    }

    const [afterAmbiguousOutcome] = await shared!.admin<
      {
        status: string;
        attempt_count: number;
        retry_at: Date | null;
        processed_at: Date | null;
        last_error_code: string | null;
        messages: number;
      }[]
    >`
      select status, attempt_count, retry_at, processed_at, last_error_code,
        (select count(*)::int
          from session_events
          where workspace_id = ${value.owner.workspaceId}
            and session_id = ${route!.session_id}
            and client_event_id = ${`slack:${secondEventId}`}
            and type = 'user.message') as messages
      from slack_interaction_inbox
      where id = ${secondInbox.id}`;
    expect(afterAmbiguousOutcome).toMatchObject({
      status: "pending",
      attempt_count: 1,
      retry_at: expect.any(Date),
      processed_at: null,
      last_error_code: expect.any(String),
      messages: 1,
    });
    await shared!.admin`
      update slack_interaction_inbox
      set retry_at = now() + interval '1 hour'
      where id = ${secondInbox.id}`;

    expect((await postEvent(value.app, thirdEvent)).status).toBe(200);
    await drainAll(value.deps);
    const [thirdInbox] = await shared!.admin<{ status: string }[]>`
      select status
      from slack_interaction_inbox
      where workspace_id = ${value.owner.workspaceId}
        and provider_event_id = ${thirdEventId}`;
    expect(thirdInbox).toEqual({ status: "processed" });

    const secondContextKey = `${channelId}:${secondTimestamp}`;
    const secondContextHitsBeforeRetry = value.slack.reactionContextHits.filter(
      (hit) => hit === secondContextKey,
    ).length;
    expect(secondContextHitsBeforeRetry).toBe(1);
    value.slack.reactionContexts.set(secondContextKey, {
      messages: [
        {
          ...rootMessage,
          text: "Mutated root context that must not affect retry settlement.",
        },
        {
          ts: secondTimestamp,
          thread_ts: rootTimestamp,
          user: value.ownerSlackUserId,
          text: "MUTATED event B text that would change the command hash.",
        },
        {
          ts: thirdTimestamp,
          thread_ts: rootTimestamp,
          user: value.ownerSlackUserId,
          text: "Later durable event C changes the session tail.",
        },
      ],
    });
    await shared!.admin`
      update slack_interaction_inbox
      set retry_at = now()
      where id = ${secondInbox.id}`;
    expect(await drainSlackInteractionsOnce(value.deps)).toBe(true);
    expect(value.slack.reactionContextHits.filter((hit) => hit === secondContextKey).length).toBe(
      secondContextHitsBeforeRetry,
    );

    const [settledSecondInbox] = await shared!.admin<
      {
        status: string;
        attempt_count: number;
        processed_at: Date | null;
        last_error_code: string | null;
      }[]
    >`
      select status, attempt_count, processed_at, last_error_code
      from slack_interaction_inbox
      where id = ${secondInbox.id}`;
    expect(settledSecondInbox).toEqual({
      status: "processed",
      attempt_count: 2,
      processed_at: expect.any(Date),
      last_error_code: null,
    });
    const messages = await shared!.admin<
      {
        client_event_id: string;
        text: string;
        workspace_id: string;
        session_id: string;
      }[]
    >`
      select client_event_id, payload ->> 'text' as text, workspace_id, session_id
      from session_events
      where workspace_id = ${value.owner.workspaceId}
        and session_id = ${route!.session_id}
        and type = 'user.message'
      order by sequence`;
    expect(messages.map((message) => message.client_event_id)).toEqual([
      `slack:${firstEventId}`,
      `slack:${secondEventId}`,
      `slack:${thirdEventId}`,
    ]);
    expect(messages.every((message) => message.workspace_id === value.owner.workspaceId)).toBe(
      true,
    );
    expect(messages.every((message) => message.session_id === route!.session_id)).toBe(true);
    expect(messages[1]!.text).toContain("Original durable event B task text.");
    expect(messages[1]!.text).not.toContain("MUTATED event B text");
    expect(messages[2]!.text).toContain("Later durable event C changes the session tail.");

    expect((await postEvent(value.app, secondEvent)).status).toBe(200);
    const [afterExactIngressReplay] = await shared!.admin<{ inboxes: number; messages: number }[]>`
      select
        (select count(*)::int from slack_interaction_inbox
          where workspace_id = ${value.owner.workspaceId}) as inboxes,
        (select count(*)::int from session_events
          where workspace_id = ${value.owner.workspaceId}
            and session_id = ${route!.session_id}
            and type = 'user.message') as messages`;
    expect(afterExactIngressReplay).toEqual({ inboxes: 3, messages: 3 });
  }, 60_000);

  test("a reaction committed before route binding repairs the bind and acknowledgement without refetching context", async () => {
    if (!available) return;
    const channelId = "C_REACTION_UNBOUND_RETRY";
    const rootTimestamp = "1706080000.000001";
    const reactedTimestamp = "1706080000.000002";
    const eventId = `E_REACTION_UNBOUND_${crypto.randomUUID()}`;
    const value = await fixture({
      grantedScopes: [...OPENGENI_SLACK_BOT_REQUESTED_SCOPES],
      slackReactionSummon: {
        enabled: true,
        emoji: "genie",
        channelPolicy: { mode: "allowlist", channelIds: [channelId] },
      },
    });
    const contextKey = `${channelId}:${reactedTimestamp}`;
    value.slack.reactionContexts.set(contextKey, {
      messages: [
        {
          ts: rootTimestamp,
          user: "U_UNBOUND_ROOT",
          text: "Keep the committed task recoverable across route binding.",
        },
        {
          ts: reactedTimestamp,
          thread_ts: rootTimestamp,
          user: value.ownerSlackUserId,
          text: "Original task committed before the bind crash.",
        },
      ],
    });
    const event = reactionEvent({
      teamId: value.teamId,
      eventId,
      userId: value.ownerSlackUserId,
      channelId,
      timestamp: reactedTimestamp,
    });
    expect((await postEvent(value.app, event)).status).toBe(200);

    const suffix = crypto.randomUUID().replaceAll("-", "");
    const functionName = `og_test_slack_bind_ambiguity_${suffix}`;
    const triggerName = `og_test_slack_bind_ambiguity_${suffix}`;
    await shared!.admin.unsafe(`
      create function ${functionName}() returns trigger language plpgsql as $$
      begin
        if old.workspace_id = '${value.owner.workspaceId}'::uuid
          and old.session_id is null
          and new.session_id is not null
        then
          raise exception 'fixture ambiguous Slack route bind';
        end if;
        return new;
      end;
      $$;
      create trigger ${triggerName}
        before update on slack_interactions
        for each row execute function ${functionName}();
    `);
    try {
      expect(await drainSlackInteractionsOnce(value.deps)).toBe(true);
    } finally {
      await shared!.admin.unsafe(`
        drop trigger if exists ${triggerName} on slack_interactions;
        drop function if exists ${functionName}();
      `);
    }

    const [afterBindFailure] = await shared!.admin<
      {
        interaction_id: string;
        session_reservation_id: string;
        session_id: string | null;
        inbox_id: string;
        inbox_status: string;
        message_text: string;
        message_count: number;
      }[]
    >`
      select interaction.id as interaction_id,
        interaction.session_reservation_id,
        interaction.session_id,
        inbox.id as inbox_id,
        inbox.status as inbox_status,
        max(event.payload ->> 'text') as message_text,
        count(event.id)::int as message_count
      from slack_interactions interaction
      join slack_interaction_inbox inbox
        on inbox.workspace_id = interaction.workspace_id
        and inbox.connection_id = interaction.connection_id
        and inbox.provider_event_id = ${eventId}
      join session_events event
        on event.workspace_id = interaction.workspace_id
        and event.session_id = interaction.session_reservation_id
        and event.client_event_id = ${`slack:${eventId}`}
        and event.type = 'user.message'
      where interaction.workspace_id = ${value.owner.workspaceId}
      group by interaction.id, interaction.session_reservation_id,
        interaction.session_id, inbox.id, inbox.status`;
    if (!afterBindFailure) throw new Error("expected the unbound durable Slack reaction");
    const interactionId = afterBindFailure.interaction_id;
    const sessionReservationId = afterBindFailure.session_reservation_id;
    const inboxId = afterBindFailure.inbox_id;
    expect(afterBindFailure).toMatchObject({
      interaction_id: expect.any(String),
      session_reservation_id: expect.any(String),
      session_id: null,
      inbox_id: expect.any(String),
      inbox_status: "pending",
      message_text: expect.stringContaining("Original task committed before the bind crash."),
      message_count: 1,
    });
    expect(value.slack.posts).toHaveLength(0);
    const contextHitsBeforeRetry = value.slack.reactionContextHits.filter(
      (hit) => hit === contextKey,
    ).length;
    expect(contextHitsBeforeRetry).toBe(1);
    value.slack.reactionContexts.set(contextKey, {
      messages: [
        {
          ts: rootTimestamp,
          user: "U_UNBOUND_ROOT",
          text: "MUTATED root that the repair must not fetch.",
        },
        {
          ts: reactedTimestamp,
          thread_ts: rootTimestamp,
          user: value.ownerSlackUserId,
          text: "MUTATED task text that the repair must not recompute.",
        },
      ],
    });
    await shared!.admin`
      update slack_interaction_inbox
      set retry_at = now()
      where id = ${inboxId}`;
    expect(await drainSlackInteractionsOnce(value.deps)).toBe(true);

    const [repaired] = await shared!.admin<
      {
        session_reservation_id: string;
        session_id: string | null;
        inbox_status: string;
        message_text: string;
        message_count: number;
      }[]
    >`
      select interaction.session_reservation_id,
        interaction.session_id,
        inbox.status as inbox_status,
        max(event.payload ->> 'text') as message_text,
        count(event.id)::int as message_count
      from slack_interactions interaction
      join slack_interaction_inbox inbox
        on inbox.workspace_id = interaction.workspace_id
        and inbox.connection_id = interaction.connection_id
        and inbox.provider_event_id = ${eventId}
      join session_events event
        on event.workspace_id = interaction.workspace_id
        and event.session_id = interaction.session_reservation_id
        and event.client_event_id = ${`slack:${eventId}`}
        and event.type = 'user.message'
      where interaction.id = ${interactionId}
      group by interaction.session_reservation_id, interaction.session_id, inbox.status`;
    const repairedMessageText = repaired?.message_text;
    expect(repaired).toMatchObject({
      session_reservation_id: sessionReservationId,
      session_id: sessionReservationId,
      inbox_status: "processed",
      message_text: expect.stringContaining("Original task committed before the bind crash."),
      message_count: 1,
    });
    expect(repairedMessageText).not.toContain("MUTATED task text");
    expect(value.slack.reactionContextHits.filter((hit) => hit === contextKey)).toHaveLength(
      contextHitsBeforeRetry,
    );
    expect(value.slack.posts).toHaveLength(1);

    await shared!.admin`
      update slack_interaction_inbox
      set status = 'pending', claim_holder_id = null, claim_expires_at = null,
        retry_at = now(), last_error_code = 'forced_retry', processed_at = null,
        updated_at = now()
      where id = ${inboxId}`;
    expect(await drainSlackInteractionsOnce(value.deps)).toBe(true);
    expect(value.slack.reactionContextHits.filter((hit) => hit === contextKey)).toHaveLength(
      contextHitsBeforeRetry,
    );
    expect(value.slack.posts).toHaveLength(1);
  }, 60_000);

  test("reaction retrieval paginates to the exact message and pins it under the prompt budget", async () => {
    if (!available) return;
    const channelId = "C_REACTION_PAGED";
    const rootTimestamp = "1706100000.000001";
    const reactedTimestamp = "1706100000.000017";
    const exactText = `Pinned deployment decision: ${"x".repeat(3_500)}`;
    const value = await fixture({
      grantedScopes: [...OPENGENI_SLACK_BOT_REQUESTED_SCOPES],
      slackReactionSummon: {
        enabled: true,
        emoji: "genie",
        channelPolicy: { mode: "allowlist", channelIds: [channelId] },
      },
    });
    const firstPage = Array.from({ length: 15 }, (_, index) => ({
      ts: `1706100000.${String(index + 1).padStart(6, "0")}`,
      ...(index === 0 ? {} : { thread_ts: rootTimestamp }),
      user: index === 0 ? "U_THREAD_ROOT" : `U_CONTEXT_${index}`,
      text: `Long surrounding context ${index}: ${"c".repeat(550)}`,
    }));
    value.slack.reactionContexts.set(`${channelId}:${reactedTimestamp}`, {
      messages: firstPage,
      nextCursor: "reaction-page-2",
      pages: {
        "reaction-page-2": {
          messages: [
            {
              ts: "1706100000.000016",
              thread_ts: rootTimestamp,
              user: "U_CONTEXT_16",
              text: `Adjacent context before: ${"b".repeat(550)}`,
            },
            {
              ts: reactedTimestamp,
              thread_ts: rootTimestamp,
              user: value.ownerSlackUserId,
              text: exactText,
              files: [{ id: "F_PINNED", title: "Pinned deployment plan" }],
            },
            {
              ts: "1706100000.000018",
              thread_ts: rootTimestamp,
              user: "U_CONTEXT_18",
              text: `Adjacent context after: ${"a".repeat(550)}`,
            },
          ],
        },
      },
    });

    expect(
      (
        await postEvent(
          value.app,
          reactionEvent({
            teamId: value.teamId,
            eventId: `E_REACTION_PAGED_${crypto.randomUUID()}`,
            userId: value.ownerSlackUserId,
            channelId,
            timestamp: reactedTimestamp,
          }),
        )
      ).status,
    ).toBe(200);
    await drainAll(value.deps);

    expect(value.slack.reactionContextHits).toEqual([`${channelId}:${reactedTimestamp}`]);
    expect(
      value.slack.calls.filter((call) => call.method === "conversations.replies"),
    ).toHaveLength(1);
    const [route] = await interactions(value.owner.workspaceId);
    const [session] = await shared!.admin<{ initial_message: string }[]>`
      select initial_message
      from sessions
      where workspace_id = ${value.owner.workspaceId}
        and id = ${route!.session_id}`;
    expect(session!.initial_message.length).toBeLessThanOrEqual(8_000);
    expect(session!.initial_message).toContain(exactText);
    expect(session!.initial_message).toContain("[reacted message]");
    expect(session!.initial_message).toContain("Pinned deployment plan");
    expect(session!.initial_message.indexOf("[reacted message]")).toBeLessThan(
      session!.initial_message.indexOf("Bounded surrounding thread context:"),
    );
    expect(session!.initial_message).toContain("bounded Slack context limit");
  });

  test("a concurrent linked reactor cannot take over an unbound reaction route", async () => {
    if (!available) return;
    const channelId = "C_REACTION_OWNER_RACE";
    const rootTimestamp = "1706150000.000001";
    const reactedTimestamp = "1706150000.000002";
    const value = await fixture({
      grantedScopes: [...OPENGENI_SLACK_BOT_REQUESTED_SCOPES],
      linkOther: true,
      slackReactionSummon: {
        enabled: true,
        emoji: "genie",
        channelPolicy: { mode: "allowlist", channelIds: [channelId] },
      },
    });
    value.slack.reactionContexts.set(`${channelId}:${reactedTimestamp}`, {
      messages: [
        {
          ts: rootTimestamp,
          user: "U_THREAD_ROOT",
          text: "Investigate this deployment.",
        },
        {
          ts: reactedTimestamp,
          thread_ts: rootTimestamp,
          user: value.ownerSlackUserId,
          text: "Use the exact owning subject for session creation.",
        },
      ],
    });
    const { interaction } = await getOrCreateSlackInteraction(client.db, {
      accountId: value.owner.accountId,
      workspaceId: value.owner.workspaceId,
      connectionId: value.connectionId,
      slackTeamId: value.teamId,
      slackChannelId: channelId,
      slackThreadTs: rootTimestamp,
      routeKey: `${channelId}:${rootTimestamp}`,
      triggeringProviderEventId: `E_REACTION_OWNER_${crypto.randomUUID()}`,
      owningSubjectId: value.owner.subjectId,
      visibility: "workspace",
    });

    const racingEventId = `E_REACTION_RACING_USER_${crypto.randomUUID()}`;
    expect(
      (
        await postEvent(
          value.app,
          reactionEvent({
            teamId: value.teamId,
            eventId: racingEventId,
            userId: value.otherSlackUserId,
            channelId,
            timestamp: reactedTimestamp,
          }),
        )
      ).status,
    ).toBe(200);
    expect(await drainSlackInteractionsOnce(value.deps)).toBe(true);
    const [waiting] = await shared!.admin<
      {
        id: string;
        status: string;
        last_error_code: string;
        retry_at: Date | null;
      }[]
    >`
      select id, status, last_error_code, retry_at
      from slack_interaction_inbox
      where workspace_id = ${value.owner.workspaceId}`;
    expect(waiting).toMatchObject({
      status: "pending",
      last_error_code: "slack_route_creation_pending",
    });
    expect(waiting!.retry_at).not.toBeNull();
    const [beforeOwner] = await shared!.admin<{ count: number }[]>`
      select count(*)::int as count
      from sessions
      where workspace_id = ${value.owner.workspaceId}`;
    expect(beforeOwner!.count).toBe(0);

    const owningEventId = `E_REACTION_OWNING_USER_${crypto.randomUUID()}`;
    expect(
      (
        await postEvent(
          value.app,
          reactionEvent({
            teamId: value.teamId,
            eventId: owningEventId,
            userId: value.ownerSlackUserId,
            channelId,
            timestamp: reactedTimestamp,
          }),
        )
      ).status,
    ).toBe(200);
    expect(await drainSlackInteractionsOnce(value.deps)).toBe(true);

    const [created] = await shared!.admin<
      {
        id: string;
        created_by_subject_id: string;
        create_idempotency_key: string;
      }[]
    >`
      select id, created_by_subject_id, create_idempotency_key
      from sessions
      where workspace_id = ${value.owner.workspaceId}`;
    expect(created).toEqual({
      id: interaction.sessionReservationId,
      created_by_subject_id: value.owner.subjectId,
      create_idempotency_key: `slack-interaction:${interaction.id}`,
    });

    await shared!.admin`
      update slack_interaction_inbox
      set retry_at = now() - interval '1 second'
      where id = ${waiting!.id}`;
    expect(await drainSlackInteractionsOnce(value.deps)).toBe(true);
    const [sessionCount] = await shared!.admin<{ count: number }[]>`
      select count(*)::int as count
      from sessions
      where workspace_id = ${value.owner.workspaceId}`;
    expect(sessionCount!.count).toBe(1);
    const [racingInbox] = await shared!.admin<{ status: string; last_error_code: string | null }[]>`
      select status, last_error_code
      from slack_interaction_inbox
      where id = ${waiting!.id}`;
    expect(racingInbox).toEqual({ status: "processed", last_error_code: null });
    const clientEventIds = await shared!.admin<{ client_event_id: string }[]>`
      select client_event_id
      from session_events
      where workspace_id = ${value.owner.workspaceId}
        and session_id = ${created!.id}
        and type = 'user.message'
      order by client_event_id`;
    expect(clientEventIds).toEqual([
      { client_event_id: `slack:${owningEventId}` },
      { client_event_id: `slack:${racingEventId}` },
    ]);
  });

  test("reaction summon starts from its exact message when optional thread history is throttled", async () => {
    if (!available) return;
    const channelId = "C_REACTION_RATE_LIMITED";
    const rootTimestamp = "1706200000.000001";
    const reactedTimestamp = "1706200000.000020";
    const exactText = "Investigate this exact deployment failure.";
    const value = await fixture({
      grantedScopes: [...OPENGENI_SLACK_BOT_REQUESTED_SCOPES],
      slackAccessMode: "limited",
      slackReactionSummon: {
        enabled: true,
        emoji: "genie",
        channelPolicy: { mode: "allowlist", channelIds: [channelId] },
      },
    });
    // reactions.get can return the exact message while the separately limited
    // conversations.replies request receives Slack's one/minute throttling.
    value.slack.reactionContexts.set(`${channelId}:${reactedTimestamp}`, {
      messages: [
        { ts: rootTimestamp, user: "U_ROOT", text: "Optional thread root" },
        {
          ts: reactedTimestamp,
          thread_ts: rootTimestamp,
          user: value.ownerSlackUserId,
          text: exactText,
        },
      ],
      status: 429,
      retryAfterSeconds: 30,
    });
    const event = reactionEvent({
      teamId: value.teamId,
      eventId: `E_REACTION_RATE_LIMITED_${crypto.randomUUID()}`,
      userId: value.ownerSlackUserId,
      channelId,
      timestamp: reactedTimestamp,
    });
    expect((await postEvent(value.app, event)).status).toBe(200);
    expect(await drainSlackInteractionsOnce(value.deps)).toBe(true);
    const [inbox] = await shared!.admin<
      {
        status: string;
        attempt_count: number;
        last_error_code: string | null;
        reaction_context_checkpoint: unknown | null;
      }[]
    >`
      select status, attempt_count, last_error_code, reaction_context_checkpoint
      from slack_interaction_inbox where workspace_id = ${value.owner.workspaceId}`;
    expect(inbox).toEqual({
      status: "processed",
      attempt_count: 1,
      last_error_code: null,
      reaction_context_checkpoint: null,
    });
    const [route] = await interactions(value.owner.workspaceId);
    const [session] = await shared!.admin<{ initial_message: string }[]>`
      select initial_message from sessions
      where workspace_id = ${value.owner.workspaceId} and id = ${route!.session_id}`;
    expect(session!.initial_message).toContain(exactText);
    expect(session!.initial_message).toContain(
      "rate limit prevented loading surrounding thread history",
    );
    expect(session!.initial_message).not.toContain("Optional thread root");
    expect(value.slack.calls.filter((call) => call.method === "reactions.get")).toHaveLength(1);
    expect(
      value.slack.calls.filter((call) => call.method === "conversations.replies"),
    ).toHaveLength(1);
    expect(value.slack.posts).toHaveLength(1);
    expect(value.slack.posts[0]).toMatchObject({
      channel: channelId,
      threadTimestamp: rootTimestamp,
    });

    expect((await postEvent(value.app, event)).status).toBe(200);
    expect(await interactions(value.owner.workspaceId)).toHaveLength(1);
    expect(value.slack.posts).toHaveLength(1);
  });

  test("pending historical reaction checkpoints still fail closed when copied or malformed", async () => {
    if (!available) return;
    const channelId = "C_REACTION_CHECKPOINT_TARGET";
    const timestamp = "1706250001.000020";
    const value = await fixture({
      grantedScopes: [...OPENGENI_SLACK_BOT_REQUESTED_SCOPES],
      slackReactionSummon: {
        enabled: true,
        emoji: "genie",
        channelPolicy: { mode: "allowlist", channelIds: [channelId] },
      },
    });
    expect(
      (
        await postEvent(
          value.app,
          reactionEvent({
            teamId: value.teamId,
            eventId: `E_REACTION_CHECKPOINT_TARGET_${crypto.randomUUID()}`,
            userId: value.ownerSlackUserId,
            channelId,
            timestamp,
          }),
        )
      ).status,
    ).toBe(200);
    await shared!.admin`
      update slack_interaction_inbox
      set reaction_context_checkpoint = ${shared!.admin.json({
        version: 1,
        binding: { workspaceId: crypto.randomUUID(), slackChannelId: channelId },
        signature: "0".repeat(64),
      })}
      where workspace_id = ${value.owner.workspaceId}`;
    expect(await drainSlackInteractionsOnce(value.deps)).toBe(true);
    const [inbox] = await shared!.admin<{ status: string; last_error_code: string }[]>`
      select status, last_error_code from slack_interaction_inbox
      where workspace_id = ${value.owner.workspaceId}`;
    expect(inbox).toEqual({ status: "failed", last_error_code: "reaction_checkpoint_invalid" });
    expect(value.slack.calls).toHaveLength(0);
    expect(await interactions(value.owner.workspaceId)).toHaveLength(0);
  });

  test("reaction summon never crawls provider cursors to locate a message in a long thread", async () => {
    if (!available) return;
    const channelId = "C_REACTION_REPEATED_CURSOR";
    const rootTimestamp = "1706260000.000001";
    const reactedTimestamp = "1706260000.000020";
    const value = await fixture({
      grantedScopes: [...OPENGENI_SLACK_BOT_REQUESTED_SCOPES],
      slackReactionSummon: {
        enabled: true,
        emoji: "genie",
        channelPolicy: { mode: "allowlist", channelIds: [channelId] },
      },
    });
    value.slack.reactionContexts.set(`${channelId}:${reactedTimestamp}`, {
      messages: [{ ts: rootTimestamp, user: "U_ROOT", text: "Root" }],
      nextCursor: "repeated-cursor",
      pages: {
        "repeated-cursor": {
          messages: [
            {
              ts: reactedTimestamp,
              thread_ts: rootTimestamp,
              user: value.ownerSlackUserId,
              text: "Use this exact reacted message without scanning the thread.",
            },
          ],
          nextCursor: "repeated-cursor",
        },
      },
    });
    expect(
      (
        await postEvent(
          value.app,
          reactionEvent({
            teamId: value.teamId,
            eventId: `E_REACTION_REPEATED_CURSOR_${crypto.randomUUID()}`,
            userId: value.ownerSlackUserId,
            channelId,
            timestamp: reactedTimestamp,
          }),
        )
      ).status,
    ).toBe(200);
    expect(await drainSlackInteractionsOnce(value.deps)).toBe(true);
    const [inbox] = await shared!.admin<{ status: string; attempt_count: number }[]>`
      select status, attempt_count from slack_interaction_inbox
      where workspace_id = ${value.owner.workspaceId}`;
    expect(inbox).toEqual({ status: "processed", attempt_count: 1 });
    expect(value.slack.reactionContextHits).toEqual([`${channelId}:${reactedTimestamp}`]);
    expect(
      value.slack.calls.filter((call) => call.method === "conversations.replies"),
    ).toHaveLength(1);
    expect(await interactions(value.owner.workspaceId)).toHaveLength(1);
    expect(value.slack.posts).toHaveLength(1);
  });

  test("reaction session admission failures are visible in the containing Slack thread", async () => {
    if (!available) return;
    const channelId = "C_REACTION_NO_CREDIT";
    const timestamp = "1706500000.000001";
    const value = await fixture({
      managedBilling: true,
      grantedScopes: [...OPENGENI_SLACK_BOT_REQUESTED_SCOPES],
      slackReactionSummon: {
        enabled: true,
        emoji: "genie",
        channelPolicy: { mode: "allowlist", channelIds: [channelId] },
      },
    });
    value.slack.reactionContexts.set(`${channelId}:${timestamp}`, {
      messages: [
        {
          ts: timestamp,
          user: value.ownerSlackUserId,
          text: "Start a task that requires a billable model.",
        },
      ],
    });

    expect(
      (
        await postEvent(
          value.app,
          reactionEvent({
            teamId: value.teamId,
            eventId: `E_REACTION_NO_CREDIT_${crypto.randomUUID()}`,
            userId: value.ownerSlackUserId,
            channelId,
            timestamp,
          }),
        )
      ).status,
    ).toBe(200);
    await drainAll(value.deps);

    expect(value.slack.posts.at(-1)).toMatchObject({
      channel: channelId,
      threadTimestamp: timestamp,
    });
    expect(value.slack.posts.at(-1)?.text).toContain("no available billing source");
    const [inbox] = await shared!.admin<{ status: string; last_error_code: string }[]>`
      select status, last_error_code
      from slack_interaction_inbox
      where workspace_id = ${value.owner.workspaceId}`;
    expect(inbox).toEqual({ status: "failed", last_error_code: "http_402" });
  });

  test("reaction processing rejects unmapped, under-authorized, inaccessible, and shared-channel summons before message content", async () => {
    if (!available) return;
    const settings = {
      enabled: true,
      emoji: "genie",
      channelPolicy: { mode: "bot_member" as const },
    };
    const unmapped = await fixture({
      grantedScopes: [...OPENGENI_SLACK_BOT_REQUESTED_SCOPES],
      slackReactionSummon: settings,
    });
    await postEvent(
      unmapped.app,
      reactionEvent({
        teamId: unmapped.teamId,
        eventId: `E_REACTION_UNMAPPED_${crypto.randomUUID()}`,
        userId: "U_UNMAPPED_REACTION",
        channelId: "C_UNMAPPED_REACTION",
        timestamp: "1707000000.000001",
      }),
    );
    await drainAll(unmapped.deps);
    expect(unmapped.slack.calls).toHaveLength(0);

    const underAuthorized = await fixture({
      grantedScopes: [...OPENGENI_SLACK_BOT_REQUESTED_SCOPES],
      ownerPermissions: ["sessions:create", "sessions:read"],
      slackReactionSummon: settings,
    });
    await postEvent(
      underAuthorized.app,
      reactionEvent({
        teamId: underAuthorized.teamId,
        eventId: `E_REACTION_UNDER_AUTHORIZED_${crypto.randomUUID()}`,
        userId: underAuthorized.ownerSlackUserId,
        channelId: "C_UNDER_AUTHORIZED",
        timestamp: "1707000001.000001",
      }),
    );
    await drainAll(underAuthorized.deps);
    expect(underAuthorized.slack.calls).toHaveLength(0);
    const [underAuthorizedInbox] = await shared!.admin<
      { status: string; last_error_code: string }[]
    >`
      select status, last_error_code
      from slack_interaction_inbox
      where workspace_id = ${underAuthorized.owner.workspaceId}`;
    expect(underAuthorizedInbox).toEqual({
      status: "failed",
      last_error_code: "reaction_session_permissions_denied",
    });

    const inaccessible = await fixture({
      grantedScopes: [...OPENGENI_SLACK_BOT_REQUESTED_SCOPES],
      deniedChannels: ["C_DENIED_REACTION"],
      sharedChannels: ["C_SHARED_REACTION"],
      slackReactionSummon: settings,
    });
    for (const [channelId, timestamp] of [
      ["C_DENIED_REACTION", "1707000002.000001"],
      ["C_SHARED_REACTION", "1707000003.000001"],
    ] as const) {
      await postEvent(
        inaccessible.app,
        reactionEvent({
          teamId: inaccessible.teamId,
          eventId: `E_REACTION_INACCESSIBLE_${crypto.randomUUID()}`,
          userId: inaccessible.ownerSlackUserId,
          channelId,
          timestamp,
        }),
      );
    }
    await drainAll(inaccessible.deps);
    expect(
      inaccessible.slack.calls.filter((call) => call.method === "conversations.info"),
    ).toHaveLength(2);
    expect(
      inaccessible.slack.calls.filter((call) => call.method === "conversations.replies"),
    ).toHaveLength(0);

    for (const workspaceId of [
      unmapped.owner.workspaceId,
      underAuthorized.owner.workspaceId,
      inaccessible.owner.workspaceId,
    ]) {
      expect(await interactions(workspaceId)).toHaveLength(0);
    }
  });

  test("top-level bot DMs create separate private sessions while thread replies and retries converge", async () => {
    if (!available) return;
    const value = await fixture();
    const first = {
      teamId: value.teamId,
      eventId: `E_DM_1_${crypto.randomUUID()}`,
      event: {
        type: "message",
        channel_type: "im",
        user: value.ownerSlackUserId,
        channel: "D_PRIVATE",
        ts: "1710000000.000001",
        text: "Start a private task",
      },
    };
    expect((await postEvent(value.app, first)).status).toBe(200);
    expect((await postEvent(value.app, first)).status).toBe(200);
    await drainAll(value.deps);

    let routes = await interactions(value.owner.workspaceId);
    expect(routes).toHaveLength(1);
    expect(routes[0]).toMatchObject({
      route_key: "D_PRIVATE:1710000000.000001",
      visibility: "private",
    });
    expect(value.slack.posts).toHaveLength(1);
    expect(value.slack.posts[0]).toMatchObject({
      channel: "D_PRIVATE",
      threadTimestamp: "1710000000.000001",
    });
    // The first message is one linked sentence. This Slack identity's very
    // first accepted task also carries the one-time onboarding hint.
    expect(value.slack.posts[0]!.text.split("\n\n")[0]).toMatch(
      /^<https:\/\/app\.example\.test\/workspaces\/[^|]+\|Opengeni started this task>\.$/u,
    );
    expect(value.slack.posts[0]!.text).not.toContain("Open in Opengeni");
    expect(value.slack.posts[0]!.text).not.toContain("Using connectors:");
    expect(value.slack.posts[0]!.text).toContain("First time here:");
    const firstAckPostCount = value.slack.posts.length;
    const [sessionPolicy] = await shared!.admin<{ first_party_mcp_tools: string[] }[]>`
      select first_party_mcp_tools
      from sessions
      where workspace_id = ${value.owner.workspaceId}
        and id = ${routes[0]!.session_id}`;
    expect(sessionPolicy!.first_party_mcp_tools).toEqual([
      ...new Set([...DEFAULT_FIRST_PARTY_MCP_TOOLS, ...SLACK_READ_ONLY_CONTEXT_TOOLS]),
    ]);
    expect(new Set(sessionPolicy!.first_party_mcp_tools).size).toBe(
      sessionPolicy!.first_party_mcp_tools.length,
    );
    expect(sessionPolicy!.first_party_mcp_tools).not.toContain("slack_bot_post_message");
    expect(sessionPolicy!.first_party_mcp_tools).not.toContain("slack_bot_delete_message");

    expect(
      (
        await postEvent(value.app, {
          teamId: value.teamId,
          eventId: `E_DM_REPLY_${crypto.randomUUID()}`,
          event: {
            type: "message",
            user: value.ownerSlackUserId,
            channel: "D_PRIVATE",
            ts: "1710000000.000002",
            thread_ts: "1710000000.000001",
            text: "Continue the private task",
          },
        })
      ).status,
    ).toBe(200);
    await drainAll(value.deps);
    expect(await interactions(value.owner.workspaceId)).toHaveLength(1);

    expect(
      (
        await postEvent(value.app, {
          teamId: value.teamId,
          eventId: `E_DM_2_${crypto.randomUUID()}`,
          event: {
            type: "message",
            channel_type: "im",
            user: value.ownerSlackUserId,
            channel: "D_PRIVATE",
            ts: "1710000001.000001",
            text: "Start another private task",
          },
        })
      ).status,
    ).toBe(200);
    await drainAll(value.deps);

    routes = await interactions(value.owner.workspaceId);
    expect(routes).toHaveLength(2);
    expect(new Set(routes.map((route) => route.session_id)).size).toBe(2);
    // Same Slack user, same installation: the hint is spent and never returns.
    const laterAcks = value.slack.posts.slice(firstAckPostCount);
    expect(laterAcks.length).toBeGreaterThan(0);
    for (const post of laterAcks) {
      expect(post.text).not.toContain("First time here:");
      expect(post.text).not.toContain("Start a new top-level DM");
    }
    const [hintClaim] = await shared!.admin<{ claims: number }[]>`
      select count(*)::int as claims
      from slack_bot_user_links
      where workspace_id = ${value.owner.workspaceId}
        and slack_user_id = ${value.ownerSlackUserId}
        and first_task_hint_interaction_id is not null`;
    expect(hintClaim!.claims).toBe(1);
    const [sessionCount] = await shared!.admin<{ count: number }[]>`
      select count(*)::int as count from sessions where workspace_id = ${value.owner.workspaceId}`;
    expect(sessionCount!.count).toBe(2);
    const [continued] = await shared!.admin<{ count: number }[]>`
      select count(*)::int as count
      from session_events
      where workspace_id = ${value.owner.workspaceId}
        and session_id = ${routes[0]!.session_id}
        and type = 'user.message'`;
    expect(continued!.count).toBe(2);
    // Analytics: both new DM tasks and the thread reply entered through Slack,
    // although Slack acts with the linked person's ordinary access.
    const dmSurfaces = await shared!.admin<{ surface: string | null }[]>`
      select surface from session_turns
      where workspace_id = ${value.owner.workspaceId}
        and source in ('user', 'api')`;
    expect(dmSurfaces).toHaveLength(3);
    expect(dmSurfaces.every((row) => row.surface === "slack")).toBe(true);
    const [persistence] = await shared!.admin<{ documents: number; memories: number }[]>`
      select
        (select count(*)::int from documents where workspace_id = ${value.owner.workspaceId}) as documents,
        (select count(*)::int from knowledge_memories where workspace_id = ${value.owner.workspaceId}) as memories`;
    expect(persistence).toEqual({ documents: 0, memories: 0 });
  });

  /** A task the owner started in a channel, and what a member there can send to it. */
  async function channelChat(options: Parameters<typeof fixture>[0] = {}) {
    const channelId = "C_CHANNEL_CHAT";
    const rootTimestamp = "1723000000.000001";
    const value = await fixture({
      linkOther: true,
      grantedScopes: [...OPENGENI_SLACK_BOT_REQUESTED_SCOPES],
      slackReactionSummon: {
        enabled: true,
        emoji: "genie",
        channelPolicy: { mode: "allowlist", channelIds: [channelId] },
      },
      ...options,
    });
    await activeOrganizationMember(value.owner.accountId, value.owner.subjectId);
    let next = 1;
    const mention = async (user: string, text: string, threaded = true) => {
      const eventId = `E_CHANNEL_CHAT_${crypto.randomUUID()}`;
      const timestamp = threaded ? `1723000000.${String((next += 1)).padStart(6, "0")}` : "";
      expect(
        (
          await postEvent(value.app, {
            teamId: value.teamId,
            eventId,
            event: {
              type: "app_mention",
              user,
              channel: channelId,
              ts: timestamp || rootTimestamp,
              ...(threaded ? { thread_ts: rootTimestamp } : {}),
              text: `<@${value.botUserId}> ${text}`,
            },
          })
        ).status,
      ).toBe(200);
      await drainAll(value.deps);
    };
    const react = async (user: string) => {
      const timestamp = `1723000000.${String((next += 1)).padStart(6, "0")}`;
      value.slack.reactionContexts.set(`${channelId}:${timestamp}`, {
        messages: [
          { ts: rootTimestamp, user, text: "The task" },
          { ts: timestamp, thread_ts: rootTimestamp, user, text: "Please look at this too." },
        ],
      });
      const event = reactionEvent({
        teamId: value.teamId,
        eventId: `E_CHANNEL_CHAT_${crypto.randomUUID()}`,
        userId: user,
        channelId,
        timestamp,
      });
      expect((await postEvent(value.app, event)).status).toBe(200);
      await drainAll(value.deps);
    };
    await mention(value.ownerSlackUserId, "Look into the outage", false);
    const [route] = await interactions(value.owner.workspaceId);
    const sessionId = route!.session_id;
    const answer = async (output: string) => {
      await appendSessionEvents(client.db, value.owner.workspaceId, sessionId, [
        { type: "turn.completed", payload: { output } },
      ]);
      await drainAll(value.deps);
    };
    const share = async (targetVisibility: "user_private" | "workspace_shared") => {
      const [row] = await shared!.admin<{ epoch: number }[]>`
        select authority_epoch::int as epoch from sessions where id = ${sessionId}`;
      await transitionSessionVisibility(client.db, {
        workspaceId: value.owner.workspaceId,
        sessionId,
        actorSubjectId: value.owner.subjectId,
        targetVisibility,
        expectedAuthorityEpoch: row!.epoch,
        operationKey: crypto.randomUUID(),
        stopActiveWork: true,
      });
    };
    const userMessages = async () =>
      (
        await shared!.admin<{ count: number }[]>`
          select count(*)::int as count from session_events
          where session_id = ${sessionId} and type = 'user.message'`
      )[0]!.count;
    const delivery = async () =>
      (await interactions(value.owner.workspaceId))[0]!.terminal_delivery_state;
    const texts = () => value.slack.posts.map((post) => post.text).join("\n");
    return { value, sessionId, mention, react, answer, share, userMessages, delivery, texts };
  }

  test("a channel chat made Only me stays out of the channel", async () => {
    if (!available) return;
    const chat = await channelChat();
    const { value } = chat;
    await chat.answer("Shared answer");
    expect(chat.texts()).toContain("Shared answer");
    expect(await chat.delivery()).toBe("completed");

    await chat.share("user_private");
    await appendSessionEvents(client.db, value.owner.workspaceId, chat.sessionId, [
      { type: "agent.message.completed", payload: { text: "Private progress" } },
      { type: "turn.completed", payload: { output: "Private answer one" } },
    ]);
    const posts = value.slack.posts.length;

    // Another member's mention or reaction neither reaches the chat nor
    // restarts its delivery.
    const messages = await chat.userMessages();
    await chat.mention(value.otherSlackUserId, "What did you find?");
    await chat.react(value.otherSlackUserId);
    await chat.mention(value.otherSlackUserId, "stop");
    expect(await chat.userMessages()).toBe(messages);
    expect(await chat.delivery()).toBe("completed");
    expect(value.slack.posts).toHaveLength(posts);

    // The owner's own mention and reaction are accepted. The thread says once
    // where the answers are, and carries none of them.
    await chat.mention(value.ownerSlackUserId, "Anything else?");
    await chat.react(value.ownerSlackUserId);
    expect(await chat.userMessages()).toBe(messages + 2);
    await appendSessionEvents(client.db, value.owner.workspaceId, chat.sessionId, [
      { type: "turn.failed", payload: { error: "Private failure" } },
      { type: "turn.completed", payload: { output: "Private answer two" } },
    ]);
    await drainAll(value.deps);
    const later = value.slack.posts.slice(posts).map((post) => post.text);
    expect(later).toHaveLength(1);
    expect(later[0]).toContain("This chat is Only me, so its replies stay in Opengeni.");
    expect(later[0]).toContain(`/sessions/${chat.sessionId}|Open chat>`);

    // Shared again, new answers are posted and the withheld ones are not.
    await chat.share("workspace_shared");
    await chat.mention(value.otherSlackUserId, "And now?");
    expect(await chat.userMessages()).toBe(messages + 3);
    await chat.answer("Shared again");
    expect(chat.texts()).toContain("Shared again");
    expect(chat.texts()).not.toMatch(/Private (?:progress|answer|failure)/u);
  }, 90_000);

  test("a channel chat made Only me while its delivery is open posts nothing more", async () => {
    if (!available) return;
    const chat = await channelChat();
    const posts = chat.value.slack.posts.length;
    expect(await chat.delivery()).toBe("open");
    await chat.share("user_private");
    await chat.answer("Private answer");
    expect(chat.value.slack.posts).toHaveLength(posts);
    expect(await chat.delivery()).toBe("completed");
  }, 60_000);

  test("the agent of a channel chat made Only me uploads no file to the channel", async () => {
    if (!available) return;
    const refusal = async (onlyMe: boolean) => {
      const chat = await channelChat();
      const { owner, ownerSlackUserId, deps } = chat.value;
      await shared!.admin`
        update workspace_memberships set permissions = permissions || '["files:read"]'::jsonb
        where workspace_id = ${owner.workspaceId} and subject_id = ${owner.subjectId}`;
      if (onlyMe) {
        await chat.share("user_private");
        await chat.mention(ownerSlackUserId, "Upload the report");
      }
      const attemptId = crypto.randomUUID();
      const claimed = await claimSessionWorkForAttempt(client.db, owner.workspaceId, {
        sessionId: chat.sessionId,
        workflowId: `session-${chat.sessionId}`,
        workflowRunId: crypto.randomUUID(),
        dispatchId: crypto.randomUUID(),
        attemptId,
        trigger: { kind: "next" },
      });
      if (claimed.action !== "claimed") throw new Error(`not claimable: ${claimed.reason}`);
      return await uploadSlackTaskFile(deps, {
        grant: {
          accountId: owner.accountId,
          workspaceId: owner.workspaceId,
          subjectId: "worker:first-party-mcp",
          principalKind: "agent_attempt",
          permissions: ["connections:read", "files:read", "sessions:read"],
          metadata: {
            sessionId: chat.sessionId,
            turnId: claimed.turn.id,
            attemptId,
            executionGeneration: claimed.turn.executionGeneration,
          },
        } as AccessGrant,
        sessionId: chat.sessionId,
        fileId: crypto.randomUUID(),
        operationId: crypto.randomUUID(),
        authorize: async () => undefined,
      }).then(
        () => "uploaded",
        (error: Error) => error.message,
      );
    };
    // A shared chat gets as far as looking for the file, which isn't there.
    expect(await refusal(false)).toContain("not found");
    expect(await refusal(true)).toBe("This chat is Only me, so its files stay in Opengeni");
  }, 90_000);

  test("a refused Only me notice does not fail what the owner sent", async () => {
    if (!available) return;
    const chat = await channelChat();
    const { value } = chat;
    await chat.answer("Shared answer");
    await chat.share("user_private");
    const messages = await chat.userMessages();
    value.slack.failuresByText.set("This chat is Only me", { error: "is_archived" });
    await chat.mention(value.ownerSlackUserId, "Anything else?");
    expect(await chat.userMessages()).toBe(messages + 1);
    const inbox = await shared!.admin<{ status: string; last_error_code: string | null }[]>`
      select status, last_error_code from slack_interaction_inbox
      where workspace_id = ${value.owner.workspaceId} order by created_at desc limit 1`;
    expect(inbox[0]).toEqual({ status: "processed", last_error_code: null });
    expect(chat.texts()).not.toContain("could not");
  }, 60_000);

  test("only a member who may continue the chat answers its question from the thread", async () => {
    if (!available) return;
    const chat = await channelChat();
    const { value } = chat;
    const attemptId = crypto.randomUUID();
    const claimed = await claimSessionWorkForAttempt(client.db, value.owner.workspaceId, {
      sessionId: chat.sessionId,
      workflowId: `session-${chat.sessionId}`,
      workflowRunId: crypto.randomUUID(),
      dispatchId: crypto.randomUUID(),
      attemptId,
      trigger: { kind: "next" },
    });
    if (claimed.action !== "claimed") throw new Error(`not claimable: ${claimed.reason}`);
    const requestId = crypto.randomUUID();
    const questions: HumanInputQuestion[] = [
      { id: "note", kind: "text", prompt: "Which region?", options: [], required: true },
    ] as unknown as HumanInputQuestion[];
    const request = { id: requestId, questions, allowSkip: false, expiresAt: null };
    const settled = await applySessionTurnSettlement(client.db, value.owner.workspaceId, {
      sessionId: chat.sessionId,
      turnId: claimed.turn.id,
      triggerEventId: claimed.turn.triggerEventId,
      attemptId,
      turnStatus: "requires_action",
      sessionStatus: "requires_action",
      activeTurnId: claimed.turn.id,
      runState: {
        serializedRunState: JSON.stringify({ version: 1, interrupted: true }),
        pendingApprovals: [],
        humanInputRequests: [{ ...request, toolCallId: "channel-question" }],
      },
      events: [
        { type: "session.humanInput.requested", payload: { request } },
        { type: "session.status.changed", payload: { status: "requires_action" } },
      ],
    });
    expect(settled.action).toBe("settled");
    await drainAll(value.deps);
    const status = async () =>
      (
        await shared!.admin<{ status: string; responded_by: string | null }[]>`
          select status, responded_by from session_human_input_requests where id = ${requestId}`
      )[0]!;

    await shared!.admin`
      update workspace_memberships set permissions = '["sessions:read"]'::jsonb
      where workspace_id = ${value.owner.workspaceId} and subject_id = ${value.otherSubjectId}`;
    await chat.mention(value.otherSlackUserId, "Europe");
    expect(await status()).toEqual({ status: "pending", responded_by: null });

    await shared!.admin`
      update workspace_memberships
      set permissions = '["sessions:read","sessions:create","sessions:control"]'::jsonb
      where workspace_id = ${value.owner.workspaceId} and subject_id = ${value.otherSubjectId}`;
    await chat.mention(value.otherSlackUserId, "Europe");
    expect(await status()).toEqual({ status: "answered", responded_by: value.otherSubjectId });
  }, 60_000);

  test("preserves a Slack reply as an ordinary message when cancellation wins after the pending read", async () => {
    if (!available) return;
    const value = await fixture();
    const rootTimestamp = "1712500000.000001";
    expect(
      (
        await postEvent(value.app, {
          teamId: value.teamId,
          eventId: `E_DM_CANCEL_RACE_ROOT_${crypto.randomUUID()}`,
          event: {
            type: "message",
            channel_type: "im",
            user: value.ownerSlackUserId,
            channel: "D_CANCEL_RACE",
            ts: rootTimestamp,
            text: "Start a task that will need one answer",
          },
        })
      ).status,
    ).toBe(200);
    await drainAll(value.deps);

    const [interaction] = await interactions(value.owner.workspaceId);
    if (!interaction) throw new Error("Slack route was not created");
    const attemptId = crypto.randomUUID();
    const claimed = await claimSessionWorkForAttempt(client.db, value.owner.workspaceId, {
      sessionId: interaction.session_id,
      workflowId: `session-${interaction.session_id}`,
      workflowRunId: crypto.randomUUID(),
      dispatchId: crypto.randomUUID(),
      attemptId,
      trigger: { kind: "next" },
    });
    if (claimed.action !== "claimed") {
      throw new Error(`Slack session was not claimable: ${claimed.reason}`);
    }
    const requestId = crypto.randomUUID();
    const questions: HumanInputQuestion[] = [
      {
        id: "environment",
        kind: "single_select",
        prompt: "Which environment?",
        options: [{ id: "staging", label: "Staging" }],
        required: true,
        allowOther: false,
      },
    ];
    const settled = await applySessionTurnSettlement(client.db, value.owner.workspaceId, {
      sessionId: interaction.session_id,
      turnId: claimed.turn.id,
      triggerEventId: claimed.turn.triggerEventId,
      attemptId,
      turnStatus: "requires_action",
      sessionStatus: "requires_action",
      activeTurnId: claimed.turn.id,
      runState: {
        serializedRunState: JSON.stringify({ version: 1, interrupted: true }),
        pendingApprovals: [],
        humanInputRequests: [
          {
            id: requestId,
            toolCallId: "slack-cancellation-race",
            questions,
            allowSkip: false,
            expiresAt: null,
          },
        ],
      },
      events: [
        {
          type: "session.humanInput.requested",
          payload: {
            request: { id: requestId, questions, allowSkip: false, expiresAt: null },
          },
        },
        { type: "session.status.changed", payload: { status: "requires_action" } },
      ],
    });
    expect(settled.action).toBe("settled");

    const replyEventId = `E_DM_CANCEL_RACE_REPLY_${crypto.randomUUID()}`;
    const replyText = "keep this as an ordinary follow-up";
    expect(
      (
        await postEvent(value.app, {
          teamId: value.teamId,
          eventId: replyEventId,
          event: {
            type: "message",
            user: value.ownerSlackUserId,
            channel: "D_CANCEL_RACE",
            ts: "1712500000.000002",
            thread_ts: rootTimestamp,
            text: replyText,
          },
        })
      ).status,
    ).toBe(200);

    let drain!: Promise<boolean>;
    await shared!.admin.begin(async (lockTx) => {
      await lockTx`
        select id
        from session_human_input_requests
        where workspace_id = ${value.owner.workspaceId}
          and session_id = ${interaction.session_id}
          and id = ${requestId}
        for update`;
      const [blocker] = await lockTx<{ pid: number }[]>`
        select pg_backend_pid()::int as pid`;
      if (!blocker) throw new Error("expected human-input lock backend");
      drain = drainSlackInteractionsOnce(value.deps);
      await waitForBlockedAppQueries(blocker.pid, 1);
      await lockTx`
        update session_human_input_requests
        set status = 'cancelled', response = '{"outcome":"cancelled"}'::jsonb,
          responded_by = 'system:slack_cancellation_race', responded_at = now(), updated_at = now()
        where workspace_id = ${value.owner.workspaceId}
          and session_id = ${interaction.session_id}
          and id = ${requestId}`;
    });
    expect(await drain).toBe(true);
    await drainAll(value.deps);

    const events = await shared!.admin<
      Array<{ client_event_id: string | null; request_id: string | null; text: string | null }>
    >`
      select client_event_id, payload ->> 'requestId' as request_id, payload ->> 'text' as text
      from session_events
      where workspace_id = ${value.owner.workspaceId}
        and session_id = ${interaction.session_id}
        and (
          (type = 'user.humanInputResponse' and payload ->> 'requestId' = ${requestId})
          or client_event_id = ${`slack:${replyEventId}`}
        )
      order by sequence`;
    expect(events).toEqual([
      { client_event_id: null, request_id: requestId, text: null },
      { client_event_id: `slack:${replyEventId}`, request_id: null, text: replyText },
    ]);
  }, 60_000);

  test("refuses a thread reply while a secret question is pending (AC-5)", async () => {
    if (!available) return;
    const value = await fixture();
    const rootTimestamp = "1712600000.000001";
    expect(
      (
        await postEvent(value.app, {
          teamId: value.teamId,
          eventId: `E_DM_SECRET_ROOT_${crypto.randomUUID()}`,
          event: {
            type: "message",
            channel_type: "im",
            user: value.ownerSlackUserId,
            channel: "D_SECRET_REPLY",
            ts: rootTimestamp,
            text: "Sign in to the CRM for me",
          },
        })
      ).status,
    ).toBe(200);
    await drainAll(value.deps);
    const [interaction] = await interactions(value.owner.workspaceId);
    if (!interaction) throw new Error("Slack route was not created");
    const attemptId = crypto.randomUUID();
    const claimed = await claimSessionWorkForAttempt(client.db, value.owner.workspaceId, {
      sessionId: interaction.session_id,
      workflowId: `session-${interaction.session_id}`,
      workflowRunId: crypto.randomUUID(),
      dispatchId: crypto.randomUUID(),
      attemptId,
      trigger: { kind: "next" },
    });
    if (claimed.action !== "claimed") throw new Error(`not claimable: ${claimed.reason}`);
    const requestId = crypto.randomUUID();
    const questions: HumanInputQuestion[] = [
      {
        id: "secret_1",
        kind: "secret",
        prompt: "Enter the password for CRM.",
        options: [],
        required: true,
        allowOther: false,
        secret: { item: "CRM", field: "password", saveTo: "user" },
      } as HumanInputQuestion,
    ];
    const settled = await applySessionTurnSettlement(client.db, value.owner.workspaceId, {
      sessionId: interaction.session_id,
      turnId: claimed.turn.id,
      triggerEventId: claimed.turn.triggerEventId,
      attemptId,
      turnStatus: "requires_action",
      sessionStatus: "requires_action",
      activeTurnId: claimed.turn.id,
      runState: {
        serializedRunState: JSON.stringify({ version: 1, interrupted: true }),
        pendingApprovals: [],
        humanInputRequests: [
          {
            id: requestId,
            toolCallId: "slack-secret",
            questions,
            allowSkip: true,
            expiresAt: null,
          },
        ],
      },
      events: [
        {
          type: "session.humanInput.requested",
          payload: { request: { id: requestId, questions, allowSkip: true, expiresAt: null } },
        },
        { type: "session.status.changed", payload: { status: "requires_action" } },
      ],
    });
    expect(settled.action).toBe("settled");
    await drainAll(value.deps);
    const card = value.slack.postAttempts.find((post) => post.text.includes("Enter the password"));
    expect(card?.text).toContain("Answer in Opengeni");
    expect(card?.text).not.toContain("Reply in this thread");

    const pasted = "canary-slack-pasted-9d1e";
    const replyEventId = `E_DM_SECRET_REPLY_${crypto.randomUUID()}`;
    expect(
      (
        await postEvent(value.app, {
          teamId: value.teamId,
          eventId: replyEventId,
          event: {
            type: "message",
            user: value.ownerSlackUserId,
            channel: "D_SECRET_REPLY",
            ts: "1712600000.000002",
            thread_ts: rootTimestamp,
            text: pasted,
          },
        })
      ).status,
    ).toBe(200);
    await drainAll(value.deps);

    const leaked = await shared!.admin<Array<{ type: string }>>`
      select type from session_events
      where workspace_id = ${value.owner.workspaceId}
        and session_id = ${interaction.session_id}
        and payload::text like ${`%${pasted}%`}`;
    expect(leaked).toEqual([]);
    const [request] = await shared!.admin<Array<{ status: string }>>`
      select status from session_human_input_requests where id = ${requestId}`;
    expect(request?.status).toBe("pending");
    const refusal = value.slack.postAttempts.at(-1)!;
    expect(refusal.threadTimestamp).toBe(rootTimestamp);
    expect(refusal.text).toContain("can only be answered in Opengeni");
    expect(refusal.text).not.toContain(pasted);
  }, 60_000);

  test("Opengeni's secret approval card links to Opengeni, has no buttons and leaves the thread open", async () => {
    if (!available) return;
    const value = await fixture();
    const rootTimestamp = "1712700000.000001";
    expect(
      (
        await postEvent(value.app, {
          teamId: value.teamId,
          eventId: `E_DM_APPROVAL_ROOT_${crypto.randomUUID()}`,
          event: {
            type: "message",
            channel_type: "im",
            user: value.ownerSlackUserId,
            channel: "D_APPROVAL_REPLY",
            ts: rootTimestamp,
            text: "Deploy with the production key",
          },
        })
      ).status,
    ).toBe(200);
    await drainAll(value.deps);
    const [interaction] = await interactions(value.owner.workspaceId);
    if (!interaction) throw new Error("Slack route was not created");
    const attemptId = crypto.randomUUID();
    const claimed = await claimSessionWorkForAttempt(client.db, value.owner.workspaceId, {
      sessionId: interaction.session_id,
      workflowId: `session-${interaction.session_id}`,
      workflowRunId: crypto.randomUUID(),
      dispatchId: crypto.randomUUID(),
      attemptId,
      trigger: { kind: "next" },
    });
    if (claimed.action !== "claimed") throw new Error(`not claimable: ${claimed.reason}`);
    // A blocked use: the resolver records the request and posts the card.
    const approval = await requestSecretUseApproval(
      client.db,
      { accountId: value.owner.accountId, workspaceId: value.owner.workspaceId },
      {
        sessionId: interaction.session_id,
        approverSubjectId: value.owner.subjectId,
        targets: [
          {
            vaultId: crypto.randomUUID(),
            itemId: crypto.randomUUID(),
            fieldKey: "token",
            vaultName: "Workspace",
            itemName: "Deploy key",
            fieldName: "token",
          },
        ],
        surface: "shell",
        toolName: "exec_command",
        destination: null,
      },
    );
    const posted = await postSecretUseApprovalCard(client.db, {
      workspaceId: value.owner.workspaceId,
      sessionId: interaction.session_id,
      turnId: claimed.turn.id,
      attemptId,
      executionGeneration: claimed.turn.executionGeneration,
      approval,
    });
    expect(posted.asked).toBe(true);
    const requestId = posted.requestId!;
    await drainAll(value.deps);
    const card = value.slack.postAttempts.find((post) =>
      post.text.includes("Deploy key › token in a shell command"),
    );
    expect(card?.text).toContain("Opengeni needs your approval");
    expect(card?.text).toContain("Answer in Opengeni");
    expect(card?.text).not.toContain("Reply in this thread");
    expect(card?.blocks?.some((block) => (block as { type: string }).type === "actions")).not.toBe(
      true,
    );

    expect(
      (
        await postEvent(value.app, {
          teamId: value.teamId,
          eventId: `E_DM_APPROVAL_REPLY_${crypto.randomUUID()}`,
          event: {
            type: "message",
            user: value.ownerSlackUserId,
            channel: "D_APPROVAL_REPLY",
            ts: "1712700000.000002",
            thread_ts: rootTimestamp,
            text: "Allow once",
          },
        })
      ).status,
    ).toBe(200);
    await drainAll(value.deps);
    const [request] = await shared!.admin<Array<{ status: string }>>`
      select status from session_human_input_requests where id = ${requestId}`;
    expect(request?.status).toBe("pending");
    const [stored] = await shared!.admin<Array<{ status: string }>>`
      select status from secret_use_approvals where id = ${approval.id}::uuid`;
    expect(stored?.status).toBe("pending");
    // The thread reply is an ordinary message to the agent, not an answer.
    const replies = await shared!.admin<Array<{ text: string }>>`
      select payload ->> 'text' as text from session_events
      where session_id = ${interaction.session_id}::uuid and type = 'user.message'
        and payload ->> 'text' = 'Allow once'`;
    expect(replies).toHaveLength(1);
  }, 60_000);

  test("ordinary Slack triggers retain sessions:create-only authorization", async () => {
    if (!available) return;
    const value = await fixture({
      ownerPermissions: ["sessions:create", "sessions:read"],
    });
    expect(
      (
        await postEvent(value.app, {
          teamId: value.teamId,
          eventId: `E_CREATE_ONLY_DM_${crypto.randomUUID()}`,
          event: {
            type: "message",
            channel_type: "im",
            user: value.ownerSlackUserId,
            channel: "D_CREATE_ONLY",
            ts: "1715000000.000001",
            text: "Create an ordinary Slack task without session control authority",
          },
        })
      ).status,
    ).toBe(200);
    await drainAll(value.deps);

    const routes = await interactions(value.owner.workspaceId);
    expect(routes).toHaveLength(1);
    expect(routes[0]).toMatchObject({
      route_key: "D_CREATE_ONLY:1715000000.000001",
      visibility: "private",
    });
    const [inbox] = await shared!.admin<{ status: string; last_error_code: string | null }[]>`
      select status, last_error_code
      from slack_interaction_inbox
      where workspace_id = ${value.owner.workspaceId}`;
    expect(inbox).toEqual({ status: "processed", last_error_code: null });
  });

  test("new Slack tasks preserve a later browser-selected turn model", async () => {
    if (!available) return;
    const value = await fixture({ codexSubscriptionEnabled: true });
    const browserSession = await createSessionForRequest(
      value.deps,
      value.owner,
      value.owner.workspaceId,
      {
        initialMessage: "Initially selected Terra",
        model: "gpt-5.6-terra",
        sandboxBackend: "none",
      },
      undefined,
      { surface: "web" },
    );
    await acceptSessionUserMessage(
      value.deps,
      value.owner,
      value.owner.workspaceId,
      browserSession.id,
      {
        text: "Switch this session to my connected Codex model",
        model: "codex/gpt-6-sol",
        surface: "web",
        clientEventId: `browser-model-switch-${crypto.randomUUID()}`,
      },
    );

    expect(
      (
        await postEvent(value.app, {
          teamId: value.teamId,
          eventId: `E_PREFERRED_MODEL_${crypto.randomUUID()}`,
          event: {
            type: "message",
            channel_type: "im",
            user: value.ownerSlackUserId,
            channel: "D_PRIVATE",
            ts: "1710000002.000001",
            text: "Use my current Opengeni model",
          },
        })
      ).status,
    ).toBe(200);
    await drainAll(value.deps);

    const [route] = await interactions(value.owner.workspaceId);
    const [session] = await shared!.admin<{ model: string }[]>`
      select model from sessions
      where workspace_id = ${value.owner.workspaceId}
        and id = ${route!.session_id}`;
    expect(session!.model).toBe("codex/gpt-6-sol");
  }, 180_000);

  test("subject model lookup orders turns across sessions, resolves ties, and falls back without turns", async () => {
    if (!available) return;
    const value = await fixture({ codexSubscriptionEnabled: true });
    const olderSession = await createSessionForRequest(
      value.deps,
      value.owner,
      value.owner.workspaceId,
      {
        initialMessage: "Older Terra session",
        model: "gpt-5.6-terra",
        sandboxBackend: "none",
      },
      undefined,
      { surface: "web" },
    );
    await acceptSessionUserMessage(
      value.deps,
      value.owner,
      value.owner.workspaceId,
      olderSession.id,
      {
        text: "Choose Codex later in the older session",
        model: "codex/gpt-6-sol",
        surface: "web",
        clientEventId: `older-session-model-switch-${crypto.randomUUID()}`,
      },
    );
    const newerSession = await createSessionForRequest(
      value.deps,
      value.owner,
      value.owner.workspaceId,
      {
        initialMessage: "Newer Luna session",
        model: "gpt-5.6-luna",
        sandboxBackend: "none",
      },
      undefined,
      { surface: "web" },
    );

    await shared!.admin`
      update sessions
      set created_at = '2026-08-02T10:00:00Z'::timestamptz
      where workspace_id = ${value.owner.workspaceId}
        and id = ${olderSession.id}`;
    await shared!.admin`
      update session_turns
      set created_at = case
        when model = 'codex/gpt-6-sol' then '2026-08-02T13:00:00Z'::timestamptz
        else '2026-08-02T10:00:00Z'::timestamptz
      end
      where workspace_id = ${value.owner.workspaceId}
        and session_id = ${olderSession.id}`;
    await shared!.admin`
      update sessions
      set created_at = '2026-08-02T12:00:00Z'::timestamptz
      where workspace_id = ${value.owner.workspaceId}
        and id = ${newerSession.id}`;
    await shared!.admin`
      update session_turns
      set created_at = '2026-08-02T12:00:00Z'::timestamptz
      where workspace_id = ${value.owner.workspaceId}
        and session_id = ${newerSession.id}`;

    expect(
      await getLatestSessionModelForSubject(
        client.db,
        value.owner.workspaceId,
        value.owner.subjectId,
      ),
    ).toBe("codex/gpt-6-sol");

    await shared!.admin`
      update session_turns
      set created_at = '2026-08-02T14:00:00Z'::timestamptz
      where workspace_id = ${value.owner.workspaceId}
        and session_id = ${olderSession.id}`;
    expect(
      await getLatestSessionModelForSubject(
        client.db,
        value.owner.workspaceId,
        value.owner.subjectId,
      ),
    ).toBe("codex/gpt-6-sol");

    const fallbackSession = await createSessionForRequest(
      value.deps,
      value.owner,
      value.owner.workspaceId,
      {
        initialMessage: "Fallback-only session",
        model: "gpt-5.6-luna",
        sandboxBackend: "none",
      },
      undefined,
      { surface: "web" },
    );
    await shared!.admin`
      delete from session_turns
      where workspace_id = ${value.owner.workspaceId}
        and session_id = ${fallbackSession.id}`;
    await shared!.admin`
      update sessions
      set created_at = '2026-08-02T15:00:00Z'::timestamptz
      where workspace_id = ${value.owner.workspaceId}
        and id = ${fallbackSession.id}`;
    expect(
      await getLatestSessionModelForSubject(
        client.db,
        value.owner.workspaceId,
        value.owner.subjectId,
      ),
    ).toBe("gpt-5.6-luna");
  }, 180_000);

  test("subject model lookup ignores other users and workspaces", async () => {
    if (!available) return;
    const value = await fixture({ codexSubscriptionEnabled: true });
    const ownerSession = await createSessionForRequest(
      value.deps,
      value.owner,
      value.owner.workspaceId,
      {
        initialMessage: "Owner Terra session",
        model: "gpt-5.6-terra",
        sandboxBackend: "none",
      },
      undefined,
      { surface: "web" },
    );
    const otherGrant = await getWorkspaceGrant(
      client.db,
      value.otherSubjectId,
      value.owner.workspaceId,
    );
    if (!otherGrant) throw new Error("other subject grant was not created");
    await acceptSessionUserMessage(
      value.deps,
      otherGrant,
      value.owner.workspaceId,
      ownerSession.id,
      {
        text: "Another user chooses Luna",
        model: "gpt-5.6-luna",
        surface: "web",
        clientEventId: `other-subject-model-switch-${crypto.randomUUID()}`,
      },
    );
    const otherSubjectSession = await createSessionForRequest(
      value.deps,
      otherGrant,
      value.owner.workspaceId,
      {
        initialMessage: "Other subject Codex session",
        model: "codex/gpt-6-sol",
        sandboxBackend: "none",
      },
      undefined,
      { surface: "web" },
    );

    const crossWorkspace = await bootstrapWorkspace(client.db, {
      accountExternalSource: "slack-interactions-cross-workspace-test",
      accountExternalId: `account-${crypto.randomUUID()}`,
      accountName: "Slack interactions cross-workspace",
      workspaceExternalSource: "slack-interactions-cross-workspace-test",
      workspaceExternalId: `workspace-${crypto.randomUUID()}`,
      workspaceName: "Slack interactions cross-workspace",
      subjectId: value.owner.subjectId,
    });
    const crossWorkspaceGrant = crossWorkspace.workspaceGrants[0]!;
    await connectModelPreferenceCodex(crossWorkspaceGrant);
    const crossWorkspaceSession = await createSessionForRequest(
      value.deps,
      crossWorkspaceGrant,
      crossWorkspaceGrant.workspaceId,
      {
        initialMessage: "Same subject in another workspace",
        model: "codex/gpt-6-sol",
        sandboxBackend: "none",
      },
      undefined,
      { surface: "web" },
    );

    await shared!.admin`
      update sessions
      set created_at = '2026-08-02T10:00:00Z'::timestamptz
      where workspace_id = ${value.owner.workspaceId}
        and id = ${ownerSession.id}`;
    await shared!.admin`
      update session_turns
      set created_at = case
        when initiator_subject_id = ${value.otherSubjectId}
          then '2026-08-02T20:00:00Z'::timestamptz
        else '2026-08-02T10:00:00Z'::timestamptz
      end
      where workspace_id = ${value.owner.workspaceId}
        and session_id = ${ownerSession.id}`;
    await shared!.admin`
      update sessions
      set created_at = '2026-08-02T21:00:00Z'::timestamptz
      where workspace_id = ${value.owner.workspaceId}
        and id = ${otherSubjectSession.id}`;
    await shared!.admin`
      update session_turns
      set created_at = '2026-08-02T21:00:00Z'::timestamptz
      where workspace_id = ${value.owner.workspaceId}
        and session_id = ${otherSubjectSession.id}`;
    await shared!.admin`
      update sessions
      set created_at = '2026-08-02T22:00:00Z'::timestamptz
      where workspace_id = ${crossWorkspaceGrant.workspaceId}
        and id = ${crossWorkspaceSession.id}`;
    await shared!.admin`
      update session_turns
      set created_at = '2026-08-02T22:00:00Z'::timestamptz
      where workspace_id = ${crossWorkspaceGrant.workspaceId}
        and session_id = ${crossWorkspaceSession.id}`;

    expect(
      await getLatestSessionModelForSubject(
        client.db,
        value.owner.workspaceId,
        value.owner.subjectId,
      ),
    ).toBe("gpt-5.6-terra");
  }, 180_000);

  test("new Slack tasks preserve the linked subject's latest session default", async () => {
    if (!available) return;
    const value = await fixture();
    await createSessionForRequest(value.deps, value.owner, value.owner.workspaceId, {
      initialMessage: "Previously selected model",
      model: "gpt-5.6-terra",
      sandboxBackend: "none",
    });

    expect(
      (
        await postEvent(value.app, {
          teamId: value.teamId,
          eventId: `E_PREFERRED_MODEL_${crypto.randomUUID()}`,
          event: {
            type: "message",
            channel_type: "im",
            user: value.ownerSlackUserId,
            channel: "D_PRIVATE",
            ts: "1710000002.000001",
            text: "Use my current Opengeni model",
          },
        })
      ).status,
    ).toBe(200);
    await drainAll(value.deps);

    const [route] = await interactions(value.owner.workspaceId);
    const [session] = await shared!.admin<{ model: string }[]>`
      select model from sessions
      where workspace_id = ${value.owner.workspaceId}
        and id = ${route!.session_id}`;
    expect(session!.model).toBe("gpt-5.6-terra");
  });

  test("imports only exact reacted-message images in Slack order with refs-only durable history", async () => {
    if (!available) return;
    const channelId = "C_REACTION_IMAGES";
    const rootTimestamp = "1706050000.000001";
    const reactedTimestamp = "1706050000.000002";
    const value = await fixture({
      grantedScopes: [...OPENGENI_SLACK_BOT_REQUESTED_SCOPES],
      slackReactionSummon: {
        enabled: true,
        emoji: "genie",
        channelPolicy: { mode: "allowlist", channelIds: [channelId] },
      },
    });
    const objectStore = reactionObjectStorage();
    Reflect.set(value.deps, "objectStorage", objectStore.storage);
    value.slack.privateFiles.set("F_REPLY_PNG", {
      channelId,
      filename: "reply-chart.png",
      contentType: "image/png",
      bytes: fixturePng(),
    });
    value.slack.privateFiles.set("F_REPLY_WEBP", {
      channelId,
      filename: "reply-photo.webp",
      contentType: "image/webp",
      bytes: fixtureWebp(),
    });
    value.slack.privateFiles.set("F_PARENT", {
      channelId,
      filename: "parent-only.png",
      contentType: "image/png",
      bytes: fixturePng(),
    });
    value.slack.reactionContexts.set(`${channelId}:${reactedTimestamp}`, {
      messages: [
        {
          ts: rootTimestamp,
          user: "U_THREAD_ROOT",
          text: "Parent context only.",
          files: [{ id: "F_PARENT", name: "parent-only.png", title: "Parent only" }],
        },
        {
          ts: reactedTimestamp,
          thread_ts: rootTimestamp,
          user: value.ownerSlackUserId,
          text: "Compare these two images directly.",
          files: [
            { id: "F_REPLY_PNG", name: "reply-chart.png", title: "Reply chart" },
            { id: "F_REPLY_WEBP", name: "reply-photo.webp", title: "Reply photo" },
            { id: "F_REPLY_TEXT", name: "notes.txt", title: "Unsupported notes" },
          ],
        },
      ],
    });

    expect(
      (
        await postEvent(
          value.app,
          reactionEvent({
            teamId: value.teamId,
            eventId: `E_REACTION_IMAGES_${crypto.randomUUID()}`,
            userId: value.ownerSlackUserId,
            channelId,
            timestamp: reactedTimestamp,
          }),
        )
      ).status,
    ).toBe(200);
    await drainAll(value.deps);

    const [route] = await interactions(value.owner.workspaceId);
    const [session] = await shared!.admin<
      {
        resources: Array<{ kind: string; fileId: string; mountPath: string }>;
        initial_message: string;
      }[]
    >`
      select resources, initial_message
      from sessions
      where workspace_id = ${value.owner.workspaceId}
        and id = ${route!.session_id}`;
    expect(session!.resources.map((resource) => resource.mountPath)).toEqual([
      "attachments/slack/01-reply-chart.png",
      "attachments/slack/02-reply-photo.webp",
    ]);
    expect(session!.initial_message).toContain("Imported reacted-message attachments");
    expect(session!.initial_message).toContain("Some reacted-message attachments were omitted");
    expect(session!.initial_message).not.toContain("parent-only.png");
    expect(value.slack.calls.filter((call) => call.method === "files.info")).toHaveLength(3);
    expect(objectStore.objects.size).toBe(2);
    const [acceptedEvent] = await shared!.admin<{ payload: Record<string, unknown> }[]>`
      select payload
      from session_events
      where workspace_id = ${value.owner.workspaceId}
        and session_id = ${route!.session_id}
        and type = 'user.message'
      order by sequence
      limit 1`;
    expect(acceptedEvent!.payload.resources).toEqual(session!.resources);
    const durable = JSON.stringify({ session, acceptedEvent });
    expect(durable).not.toContain("files.slack.com");
    expect(durable).not.toContain(Buffer.from(fixturePng()).toString("base64"));
    expect(durable).not.toContain("slack-reactions/");

    const followupTimestamp = "1706050000.000003";
    value.slack.privateFiles.set("F_FOLLOWUP", {
      channelId,
      filename: "followup.png",
      contentType: "image/png",
      bytes: fixturePng(),
    });
    value.slack.reactionContexts.set(`${channelId}:${followupTimestamp}`, {
      messages: [
        { ts: rootTimestamp, user: "U_THREAD_ROOT", text: "Parent context only." },
        {
          ts: followupTimestamp,
          thread_ts: rootTimestamp,
          user: value.ownerSlackUserId,
          text: "Also inspect this follow-up image.",
          files: [{ id: "F_FOLLOWUP", name: "followup.png", title: "Follow-up" }],
        },
      ],
    });
    expect(
      (
        await postEvent(
          value.app,
          reactionEvent({
            teamId: value.teamId,
            eventId: `E_REACTION_IMAGES_FOLLOWUP_${crypto.randomUUID()}`,
            userId: value.ownerSlackUserId,
            channelId,
            timestamp: followupTimestamp,
          }),
        )
      ).status,
    ).toBe(200);
    await drainAll(value.deps);
    const acceptedEvents = await shared!.admin<{ payload: Record<string, unknown> }[]>`
      select payload
      from session_events
      where workspace_id = ${value.owner.workspaceId}
        and session_id = ${route!.session_id}
        and type = 'user.message'
      order by sequence`;
    expect(acceptedEvents).toHaveLength(2);
    expect(
      (acceptedEvents[1]!.payload.resources as Array<{ mountPath: string }>).map(
        (resource) => resource.mountPath,
      ),
    ).toEqual(["attachments/slack/03-followup.png"]);
    expect(acceptedEvents[1]!.payload.text).toContain("attachments/slack/03-followup.png");
    expect(acceptedEvents[1]!.payload.text).not.toContain("attachments/slack/01-followup.png");
    expect(objectStore.objects.size).toBe(3);
  });

  test("permanent session admission failures are visible in Slack and retain a useful code", async () => {
    if (!available) return;
    const value = await fixture({ managedBilling: true });
    expect(
      (
        await postEvent(value.app, {
          teamId: value.teamId,
          eventId: `E_NO_CREDIT_${crypto.randomUUID()}`,
          event: {
            type: "app_mention",
            user: value.ownerSlackUserId,
            channel: "C_TEAM",
            ts: "1710000002.000001",
            text: `<@${value.botUserId}> start a task`,
          },
        })
      ).status,
    ).toBe(200);
    await drainAll(value.deps);

    expect(value.slack.posts.at(-1)?.text).toContain("no available billing source");
    const [inbox] = await shared!.admin<{ status: string; last_error_code: string }[]>`
      select status, last_error_code
      from slack_interaction_inbox
      where workspace_id = ${value.owner.workspaceId}`;
    expect(inbox).toEqual({ status: "failed", last_error_code: "http_402" });
  });

  test("a chat started from a mention shows the request without the mention, with people by name", async () => {
    if (!available) return;
    const value = await fixture();
    expect(
      (
        await postEvent(value.app, {
          teamId: value.teamId,
          eventId: `E_READABLE_${crypto.randomUUID()}`,
          event: {
            type: "app_mention",
            user: value.ownerSlackUserId,
            channel: "C_TEAM",
            ts: "1720000100.000001",
            text: `<@${value.botUserId}> do you work? cc <@U0SAM> and <@U0NOBODY>`,
          },
        })
      ).status,
    ).toBe(200);
    await drainAll(value.deps);
    const [route] = await interactions(value.owner.workspaceId);
    const [session] = await shared!.admin<{ initial_message: string }[]>`
      select initial_message from sessions where id = ${route!.session_id}`;
    expect(session!.initial_message).toBe("do you work? cc @Sam Lee and <@U0NOBODY>");
    const [message] = await shared!.admin<{ text: string; model_context: string | null }[]>`
      select event.payload ->> 'text' as text, event.payload ->> 'modelContext' as model_context
      from session_events event
      where event.workspace_id = ${value.owner.workspaceId}
        and event.session_id = ${route!.session_id}
        and event.type = 'user.message'
      order by event.sequence asc
      limit 1`;
    expect(message!.text).toBe("do you work? cc @Sam Lee and <@U0NOBODY>");
    expect(message!.model_context).toContain("@Sam Lee is <@U0SAM>");
  });

  test("channel mentions adopt existing threads; only a mention continues, with untagged messages as context", async () => {
    if (!available) return;
    const value = await fixture({ linkOther: true });
    const rootTimestamp = "1720000000.000001";
    const mentionTimestamp = "1720000000.000002";
    value.slack.reactionContexts.set(`C_TEAM:${rootTimestamp}`, {
      messages: [
        {
          ts: rootTimestamp,
          user: value.ownerSlackUserId,
          text: "Do we support Google Drive integration in Opengeni currently?",
        },
        {
          ts: mentionTimestamp,
          thread_ts: rootTimestamp,
          user: value.ownerSlackUserId,
          text: `<@${value.botUserId}> Can check this out?`,
        },
      ],
    });
    expect(
      (
        await postEvent(value.app, {
          teamId: value.teamId,
          eventId: `E_MENTION_${crypto.randomUUID()}`,
          event: {
            type: "message",
            user: value.ownerSlackUserId,
            channel: "C_TEAM",
            ts: mentionTimestamp,
            thread_ts: rootTimestamp,
            text: `<@${value.botUserId}> Can check this out?`,
          },
        })
      ).status,
    ).toBe(200);
    await drainAll(value.deps);
    const [route] = await interactions(value.owner.workspaceId);
    expect(route).toMatchObject({
      route_key: "C_TEAM:1720000000.000001",
      visibility: "workspace",
      slack_thread_ts: "1720000000.000001",
    });
    const [initialMessage] = await shared!.admin<{ text: string; model_context: string | null }[]>`
      select
        event.payload ->> 'text' as text,
        event.payload ->> 'modelContext' as model_context
      from session_events event
      where event.workspace_id = ${value.owner.workspaceId}
        and event.session_id = ${route!.session_id}
        and event.type = 'user.message'
      order by event.sequence asc
      limit 1`;
    expect(initialMessage!.text).toBe("Can check this out?");
    expect(initialMessage!.model_context).toContain(
      "Do we support Google Drive integration in Opengeni currently?",
    );
    expect(initialMessage!.model_context).not.toContain("Can check this out?");

    const sendThreadMessage = async (user: string, ts: string, text: string) => {
      expect(
        (
          await postEvent(value.app, {
            teamId: value.teamId,
            eventId: `E_THREAD_${crypto.randomUUID()}`,
            event: {
              type: "message",
              user,
              channel: "C_TEAM",
              ts,
              thread_ts: rootTimestamp,
              text,
            },
          })
        ).status,
      ).toBe(200);
      await drainAll(value.deps);
    };
    const userMessages = async () =>
      await shared!.admin<{ text: string; model_context: string | null }[]>`
        select
          event.payload ->> 'text' as text,
          event.payload ->> 'modelContext' as model_context
        from session_events event
        where event.workspace_id = ${value.owner.workspaceId}
          and event.session_id = ${route!.session_id}
          and event.type = 'user.message'
        order by event.sequence asc`;

    // Untagged thread messages, including one addressed to someone else and
    // one telling the bot to stop answering, start no turn, call no Slack API
    // and post nothing.
    const callsBefore = value.slack.calls.length;
    const postsBefore = value.slack.posts.length;
    await sendThreadMessage(
      value.ownerSlackUserId,
      "1720000000.000003",
      "<@U_DAVLET> Did you create this integration?",
    );
    await sendThreadMessage(value.otherSlackUserId, "1720000000.000004", "Stop answering");
    expect(await userMessages()).toHaveLength(1);
    expect(value.slack.calls.length).toBe(callsBefore);
    expect(value.slack.posts.length).toBe(postsBefore);
    const [recorded] = await shared!.admin<{ count: number }[]>`
      select count(*)::int as count from slack_interaction_inbox
      where workspace_id = ${value.owner.workspaceId}
        and trigger_kind = 'thread_reply' and status = 'processed'`;
    expect(recorded!.count).toBe(2);

    // Another linked participant's mention continues the same session, with the
    // untagged messages since the last invocation attached as context.
    await sendThreadMessage(
      value.otherSlackUserId,
      "1720000000.000005",
      `<@${value.botUserId}> Continue as another authorized participant`,
    );
    expect(await interactions(value.owner.workspaceId)).toHaveLength(1);
    const afterSecondMention = await userMessages();
    expect(afterSecondMention).toHaveLength(2);
    const continued = afterSecondMention[1]!;
    expect(continued.text).toBe("Continue as another authorized participant");
    expect(continued.model_context).toContain("since Opengeni was last invoked (oldest to newest)");
    const davlet = continued.model_context!.indexOf(
      `1720000000.000003 ${value.ownerSlackUserId}: <@U_DAVLET> Did you create this integration?`,
    );
    const stop = continued.model_context!.indexOf(
      `1720000000.000004 ${value.otherSlackUserId}: Stop answering`,
    );
    expect(davlet).toBeGreaterThan(0);
    expect(stop).toBeGreaterThan(davlet);
    // The session already holds the thread up to its last turn: neither the
    // first invocation nor the root is repeated.
    expect(continued.model_context).not.toContain("Can check this out?");
    expect(continued.model_context).not.toContain("Google Drive");

    // The next mention gets only what was said after the previous mention.
    await sendThreadMessage(value.ownerSlackUserId, "1720000000.000006", "Thanks, that helps");
    await sendThreadMessage(
      value.ownerSlackUserId,
      "1720000000.000007",
      `<@${value.botUserId}> One more question`,
    );
    const afterThirdMention = await userMessages();
    expect(afterThirdMention).toHaveLength(3);
    expect(afterThirdMention[2]!.model_context).toContain("Thanks, that helps");
    expect(afterThirdMention[2]!.model_context).not.toContain("Stop answering");
    expect(afterThirdMention[2]!.model_context).not.toContain("authorized participant");

    // A mention right after a mention has nothing new to attach.
    await sendThreadMessage(
      value.ownerSlackUserId,
      "1720000000.000008",
      `<@${value.botUserId}> And another`,
    );
    const afterFourthMention = await userMessages();
    expect(afterFourthMention).toHaveLength(4);
    expect(afterFourthMention[3]!.model_context).toBeNull();
  });

  test("a channel task can end a turn without posting, and stop works with or without a mention", async () => {
    if (!available) return;
    const value = await fixture();
    const channelId = "C_QUIET";
    const rootTimestamp = "1722000000.000001";
    const send = async (ts: string, text: string, threaded = true) => {
      expect(
        (
          await postEvent(value.app, {
            teamId: value.teamId,
            eventId: `E_QUIET_${crypto.randomUUID()}`,
            event: {
              type: threaded ? "message" : "app_mention",
              user: value.ownerSlackUserId,
              channel: channelId,
              ts,
              ...(threaded ? { thread_ts: rootTimestamp } : {}),
              text,
            },
          })
        ).status,
      ).toBe(200);
      await drainAll(value.deps);
    };
    await send(rootTimestamp, `<@${value.botUserId}> Watch this thread`, false);
    const [route] = await interactions(value.owner.workspaceId);
    expect(value.slack.posts).toHaveLength(1);
    const updatesBefore = value.slack.calls.filter((call) => call.method === "chat.update").length;

    // The agent decided nothing needed saying: no post, and the task settles
    // exactly as after a posted result (its first message drops the button).
    await appendSessionEvents(client.db, value.owner.workspaceId, route!.session_id, [
      { type: "agent.message.completed", payload: { text: "NO_REPLY" } },
      { type: "turn.completed", payload: { output: "NO_REPLY" } },
    ]);
    await drainAll(value.deps);
    expect(value.slack.posts).toHaveLength(1);
    expect(value.slack.calls.filter((call) => call.method === "chat.update").length).toBe(
      updatesBefore + 1,
    );
    expect((await interactions(value.owner.workspaceId))[0]!.terminal_delivery_state).toBe(
      "completed",
    );

    // A later mention reopens the same task; a Markdown-wrapped token is still
    // silent, and an ordinary result is still posted.
    await send("1722000000.000002", `<@${value.botUserId}> Are you still there?`);
    await appendSessionEvents(client.db, value.owner.workspaceId, route!.session_id, [
      { type: "turn.completed", payload: { output: "`NO_REPLY`" } },
    ]);
    await drainAll(value.deps);
    expect(value.slack.posts).toHaveLength(1);
    await send("1722000000.000003", `<@${value.botUserId}> What is 2 + 2?`);
    await appendSessionEvents(client.db, value.owner.workspaceId, route!.session_id, [
      { type: "turn.completed", payload: { output: "4" } },
    ]);
    await drainAll(value.deps);
    expect(value.slack.posts).toHaveLength(2);
    expect(value.slack.posts[1]!.text).toMatch(/(^|> )4$/u);

    // A recorded reply or a progress message that is the token is skipped too,
    // without settling the task.
    await send("1722000000.000004", `<@${value.botUserId}> Status?`);
    await appendSessionEvents(client.db, value.owner.workspaceId, route!.session_id, [
      { type: "turn.completed", payload: { output: "", reply: "NO_REPLY" } },
    ]);
    await drainAll(value.deps);
    expect(value.slack.posts).toHaveLength(2);
    expect((await interactions(value.owner.workspaceId))[0]!.terminal_delivery_state).toBe("open");
    await appendSessionEvents(client.db, value.owner.workspaceId, route!.session_id, [
      { type: "agent.message.completed", payload: { text: "**NO_REPLY**" } },
      { type: "turn.completed", payload: { output: "Done." } },
    ]);
    await drainAll(value.deps);
    expect(value.slack.posts).toHaveLength(3);
    expect(value.slack.posts[2]!.text).toMatch(/(^|> )Done\.$/u);

    const userMessages = async (sessionId: string) =>
      (
        await shared!.admin<{ count: number }[]>`
          select count(*)::int as count from session_events
          where workspace_id = ${value.owner.workspaceId}
            and session_id = ${sessionId}
            and type = 'user.message'`
      )[0]!.count;
    const paused = async (sessionId: string) =>
      (
        await shared!.admin<{ count: number }[]>`
          select count(*)::int as count from session_events
          where workspace_id = ${value.owner.workspaceId}
            and session_id = ${sessionId}
            and type = 'session.control.paused'`
      )[0]!.count;
    expect(await userMessages(route!.session_id)).toBe(4);
    // A mentioned `stop` is the pause control rather than a new message.
    expect(await paused(route!.session_id)).toBe(0);
    await send("1722000000.000005", `<@${value.botUserId}> stop`);
    expect(await paused(route!.session_id)).toBe(1);
    expect(await userMessages(route!.session_id)).toBe(4);
    expect(value.slack.posts).toHaveLength(3);

    // The exact `stop` reply stays a pause control without a mention.
    const secondRoot = "1722000001.000001";
    expect(
      (
        await postEvent(value.app, {
          teamId: value.teamId,
          eventId: `E_QUIET_${crypto.randomUUID()}`,
          event: {
            type: "app_mention",
            user: value.ownerSlackUserId,
            channel: channelId,
            ts: secondRoot,
            text: `<@${value.botUserId}> A second task`,
          },
        })
      ).status,
    ).toBe(200);
    await drainAll(value.deps);
    const second = (await interactions(value.owner.workspaceId)).find(
      (interaction) => interaction.session_id !== route!.session_id,
    )!;
    expect(
      (
        await postEvent(value.app, {
          teamId: value.teamId,
          eventId: `E_QUIET_${crypto.randomUUID()}`,
          event: {
            type: "message",
            user: value.ownerSlackUserId,
            channel: channelId,
            ts: "1722000001.000002",
            thread_ts: secondRoot,
            text: "stop",
          },
        })
      ).status,
    ).toBe(200);
    await drainAll(value.deps);
    expect(await paused(second.session_id)).toBe(1);
    expect(await userMessages(second.session_id)).toBe(1);
  }, 60_000);

  test("a channel task keeps the previous continuation wording an older image bound", async () => {
    if (!available) return;
    const value = await fixture();
    const channelId = "C_COPY_OLDER_IMAGE";
    const rootTimestamp = "1723000000.000001";
    expect(
      (
        await postEvent(value.app, {
          teamId: value.teamId,
          eventId: `E_COPY_OLDER_${crypto.randomUUID()}`,
          event: {
            type: "app_mention",
            user: value.ownerSlackUserId,
            channel: channelId,
            ts: rootTimestamp,
            text: `<@${value.botUserId}> a task that fails`,
          },
        })
      ).status,
    ).toBe(200);
    await drainAll(value.deps);
    const [route] = await interactions(value.owner.workspaceId);
    value.slack.failuresByText.set("could not complete this task", {
      status: 429,
      retryAfterSeconds: 30,
    });
    await appendSessionEvents(client.db, value.owner.workspaceId, route!.session_id, [
      { type: "turn.failed", payload: {} },
    ]);
    expect(await drainSlackInteractionsOnce(value.deps)).toBe(true);
    const attempted = value.slack.postAttempts.at(-1)!;
    expect(attempted.text).toContain(
      "Mention Opengeni in this thread to retry or ask for details.",
    );
    const operationId = attempted.clientMessageId!;
    const previous = attempted.text.replace(
      "Mention Opengeni in this thread",
      "Reply in this thread",
    );
    // Seed the claim an older image would have left for this same operation:
    // bound to the wording every conversation used before mention-only.
    await shared!.admin`
      update slack_bot_post_operations
      set request_digest = ${slackPostDigest(value, {
        operationId,
        targetId: channelId,
        threadTimestamp: rootTimestamp,
        text: previous,
        blocks: null,
      })}
      where connection_id = ${value.connectionId} and operation_id = ${operationId}`;
    value.slack.failuresByText.clear();
    await expireSlackProviderCooldown(value);
    await shared!.admin`
      update slack_interactions set delivery_retry_at = now() where id = ${route!.id}`;
    const postsBefore = value.slack.posts.length;
    await drainAll(value.deps);
    // The retry keeps the bound bytes under the same operation instead of
    // conflicting on every attempt, and the task settles.
    expect(value.slack.posts.slice(postsBefore)).toEqual([
      expect.objectContaining({ text: previous, clientMessageId: operationId }),
    ]);
    const [delivery] = await shared!.admin<
      { delivery_last_error_code: string | null; terminal_delivery_state: string | null }[]
    >`
      select delivery_last_error_code, terminal_delivery_state
      from slack_interactions where id = ${route!.id}`;
    expect(delivery).toEqual({ delivery_last_error_code: null, terminal_delivery_state: "failed" });
  }, 60_000);

  test("thread context reads only the thread's untagged messages before the mention", async () => {
    if (!available) return;
    const value = await fixture();
    const channelId = "C_CONTEXT_READ";
    const threadTs = "1724000000.000001";
    const base = Date.parse("2026-01-01T00:00:00Z");
    const ts = (index: number) => `1724000000.${String(100 + index).padStart(6, "0")}`;
    const record = async (input: {
      index: number;
      kind: "thread_reply" | "app_mention";
      thread?: string;
      channel?: string;
    }) => {
      const { entry } = await enqueueSlackInteractionInbox(client.db, {
        accountId: value.owner.accountId,
        workspaceId: value.owner.workspaceId,
        connectionId: value.connectionId,
        providerEventId: `E_CONTEXT_${crypto.randomUUID()}`,
        providerMessageId: `M_CONTEXT_${crypto.randomUUID()}`,
        slackTeamId: value.teamId,
        slackUserId: value.ownerSlackUserId,
        slackChannelId: input.channel ?? channelId,
        slackMessageTs: ts(input.index),
        slackThreadTs: input.thread ?? threadTs,
        triggerKind: input.kind,
        text: `message ${input.index}`,
        hasFiles: false,
      });
      const createdAt = new Date(base + input.index * 1_000);
      // Recorded as already handled, so later drains do not process them.
      await shared!.admin`
        update slack_interaction_inbox
        set created_at = ${createdAt}, status = 'processed', processed_at = now()
        where id = ${entry.id}`;
      return createdAt;
    };
    // The previous invocation, 35 untagged replies, the invoking mention, then
    // a backlog recorded after it that is larger than the read window.
    await record({ index: 0, kind: "app_mention" });
    for (let index = 1; index <= 35; index += 1) await record({ index, kind: "thread_reply" });
    await record({ index: 20, kind: "thread_reply", thread: "1724000000.999999" });
    await record({ index: 21, kind: "thread_reply", channel: "C_CONTEXT_OTHER" });
    const mentionAt = await record({ index: 40, kind: "app_mention" });
    for (let index = 41; index <= 120; index += 1) await record({ index, kind: "thread_reply" });
    const read = async (limit: number) =>
      await listSlackThreadMessagesSinceLastInvocation(client.db, {
        accountId: value.owner.accountId,
        workspaceId: value.owner.workspaceId,
        connectionId: value.connectionId,
        slackChannelId: channelId,
        slackThreadTs: threadTs,
        beforeMessageTs: ts(40),
        notBefore: new Date(base - 60_000),
        notAfter: mentionAt,
        limit,
      });
    const limited = await read(30);
    expect(limited.truncated).toBe(true);
    expect(limited.messages.map((message) => message.slackMessageTs)).toEqual(
      Array.from({ length: 30 }, (_, offset) => ts(6 + offset)),
    );
    const all = await read(100);
    expect(all.truncated).toBe(false);
    expect(all.messages.map((message) => message.text)).toEqual(
      Array.from({ length: 35 }, (_, offset) => `message ${offset + 1}`),
    );
    expect(all.messages.filter((message) => message.text === "message 20")).toHaveLength(1);
  }, 60_000);

  test("top-level mentions receive bounded preceding channel context", async () => {
    if (!available) return;
    const value = await fixture();
    const mentionTimestamp = "1721000000.000002";
    value.slack.channelHistories.set("C_TEAM", {
      messages: [
        {
          ts: mentionTimestamp,
          user: value.ownerSlackUserId,
          text: `<@${value.botUserId}> Can you answer this question?`,
        },
        {
          ts: "1721000000.000001",
          user: value.ownerSlackUserId,
          text: "What deployment is currently running in production?",
        },
      ],
    });
    expect(
      (
        await postEvent(value.app, {
          teamId: value.teamId,
          eventId: `E_TOP_LEVEL_CONTEXT_${crypto.randomUUID()}`,
          event: {
            type: "app_mention",
            user: value.ownerSlackUserId,
            channel: "C_TEAM",
            ts: mentionTimestamp,
            text: `<@${value.botUserId}> Can you answer this question?`,
          },
        })
      ).status,
    ).toBe(200);
    await drainAll(value.deps);

    const [initialMessage] = await shared!.admin<{ text: string; model_context: string | null }[]>`
      select
        event.payload ->> 'text' as text,
        event.payload ->> 'modelContext' as model_context
      from session_events event
      join slack_interactions interaction
        on interaction.workspace_id = event.workspace_id
        and interaction.session_id = event.session_id
      where event.workspace_id = ${value.owner.workspaceId}
        and event.type = 'user.message'
      order by event.sequence asc
      limit 1`;
    expect(initialMessage!.text).toBe("Can you answer this question?");
    expect(initialMessage!.model_context).toContain(
      "What deployment is currently running in production?",
    );
    expect(initialMessage!.model_context).not.toContain("Can you answer this question?");
    expect(initialMessage!.model_context).toContain("exact accepted Slack invocation");
    expect(value.slack.calls).toContainEqual(
      expect.objectContaining({
        method: "conversations.history",
        channel: "C_TEAM",
        latest: mentionTimestamp,
        inclusive: "true",
      }),
    );
  });

  test("file-only Slack mentions import the exact authorized image once", async () => {
    if (!available) return;
    const value = await fixture();
    const channelId = "C_FILE_ONLY";
    const messageTimestamp = "1722000000.000001";
    const eventId = `E_FILE_ONLY_${crypto.randomUUID()}`;
    const objectStore = reactionObjectStorage();
    Reflect.set(value.deps, "objectStorage", objectStore.storage);
    value.slack.privateFiles.set("F_FILE_ONLY", {
      channelId,
      filename: "incident.png",
      contentType: "image/png",
      bytes: fixturePng(),
    });
    value.slack.channelHistories.set(channelId, {
      messages: [
        {
          ts: messageTimestamp,
          user: value.ownerSlackUserId,
          text: "",
          files: [{ id: "F_FILE_ONLY", name: "incident.png", title: "Incident" }],
        },
      ],
    });
    const event = {
      teamId: value.teamId,
      eventId,
      event: {
        type: "app_mention",
        user: value.ownerSlackUserId,
        channel: channelId,
        ts: messageTimestamp,
        files: [{ id: "F_FILE_ONLY", name: "incident.png", title: "Incident" }],
      },
    };
    expect((await postEvent(value.app, event)).status).toBe(200);
    expect((await postEvent(value.app, event)).status).toBe(200);
    await drainAll(value.deps);

    const [route] = await interactions(value.owner.workspaceId);
    const [session] = await shared!.admin<
      {
        resources: Array<{ kind: string; mountPath: string }>;
        initial_message: string;
        initial_model_context: string | null;
      }[]
    >`
      select resources, initial_message, initial_model_context
      from sessions
      where workspace_id = ${value.owner.workspaceId}
        and id = ${route!.session_id}`;
    expect(session!.resources.map((resource) => resource.mountPath)).toEqual([
      "attachments/slack/01-incident.png",
    ]);
    expect(session!.initial_message).toBe("(file-only Slack invocation)");
    expect(session!.initial_model_context).toContain("Imported invocation attachments");
    expect(session!.initial_model_context).toContain("attachments/slack/01-incident.png");
    expect(objectStore.objects.size).toBe(1);
    expect(value.slack.calls.filter((call) => call.method === "files.info")).toHaveLength(1);
    // A channel mention is a workspace task: its imported image stays a workspace file.
    const importedOwners = await shared!.admin<{ owners: string[] | null }[]>`
      select private_owner_subject_ids as owners
      from files
      where workspace_id = ${value.owner.workspaceId}
        and object_key like '%/slack-reactions/%'`;
    expect(importedOwners.map((row) => row.owners)).toEqual([null]);
  });

  test("limited threaded file invocations prioritize the exact attachment message without a second history read", async () => {
    if (!available) return;
    const value = await fixture({ slackAccessMode: "limited" });
    const channelId = "C_DEEP_THREAD_FILE";
    const rootTimestamp = "1722000001.000001";
    const messageTimestamp = "1722000001.000100";
    const objectStore = reactionObjectStorage();
    Reflect.set(value.deps, "objectStorage", objectStore.storage);
    value.slack.privateFiles.set("F_DEEP_THREAD", {
      channelId,
      filename: "incident.png",
      contentType: "image/png",
      bytes: fixturePng(),
    });
    value.slack.reactionContexts.set(`${channelId}:${rootTimestamp}`, {
      messages: [{ ts: rootTimestamp, user: "U_ROOT", text: "Optional old context" }],
      nextCursor: "far-away-message",
      pages: {
        "far-away-message": {
          messages: [
            {
              ts: messageTimestamp,
              thread_ts: rootTimestamp,
              user: value.ownerSlackUserId,
              text: "Read this screenshot.",
              files: [{ id: "F_DEEP_THREAD", name: "incident.png", title: "Incident" }],
            },
          ],
        },
      },
    });
    expect(
      (
        await postEvent(value.app, {
          teamId: value.teamId,
          eventId: `E_DEEP_THREAD_FILE_${crypto.randomUUID()}`,
          event: {
            type: "app_mention",
            user: value.ownerSlackUserId,
            channel: channelId,
            ts: messageTimestamp,
            thread_ts: rootTimestamp,
            text: `<@${value.botUserId}> Read this screenshot.`,
            files: [{ id: "F_DEEP_THREAD", name: "incident.png", title: "Incident" }],
          },
        })
      ).status,
    ).toBe(200);
    await drainAll(value.deps);
    const [route] = await interactions(value.owner.workspaceId);
    const [session] = await shared!.admin<
      {
        resources: Array<{ mountPath: string }>;
        initial_message: string;
        initial_model_context: string | null;
      }[]
    >`
      select resources, initial_message, initial_model_context from sessions
      where workspace_id = ${value.owner.workspaceId} and id = ${route!.session_id}`;
    expect(session!.resources.map((resource) => resource.mountPath)).toEqual([
      "attachments/slack/01-incident.png",
    ]);
    expect(session!.initial_message).toBe("Read this screenshot.");
    expect(session!.initial_model_context).toContain("Surrounding thread history was omitted");
    expect(session!.initial_model_context).not.toContain("Optional old context");
    expect(objectStore.objects.size).toBe(1);
    expect(value.slack.calls.filter((call) => call.method === "conversations.replies")).toEqual([
      expect.objectContaining({
        timestamp: rootTimestamp,
        latest: messageTimestamp,
        inclusive: "true",
      }),
    ]);
    expect(value.slack.calls.filter((call) => call.method === "files.info")).toHaveLength(1);
  });

  test("file-only Slack DMs import the exact authorized image", async () => {
    if (!available) return;
    const value = await fixture();
    const channelId = "D_FILE_ONLY";
    const messageTimestamp = "1722000000.000002";
    const objectStore = reactionObjectStorage();
    Reflect.set(value.deps, "objectStorage", objectStore.storage);
    value.slack.privateFiles.set("F_DM_FILE_ONLY", {
      channelId,
      filename: "private-incident.png",
      contentType: "image/png",
      bytes: fixturePng(),
    });
    value.slack.channelHistories.set(channelId, {
      messages: [
        {
          ts: messageTimestamp,
          user: value.ownerSlackUserId,
          text: "",
          files: [
            {
              id: "F_DM_FILE_ONLY",
              name: "private-incident.png",
              title: "Private incident",
            },
          ],
        },
      ],
    });
    expect(
      (
        await postEvent(value.app, {
          teamId: value.teamId,
          eventId: `E_DM_FILE_ONLY_${crypto.randomUUID()}`,
          event: {
            type: "message",
            channel_type: "im",
            user: value.ownerSlackUserId,
            channel: channelId,
            ts: messageTimestamp,
            files: [
              {
                id: "F_DM_FILE_ONLY",
                name: "private-incident.png",
                title: "Private incident",
              },
            ],
          },
        })
      ).status,
    ).toBe(200);
    await drainAll(value.deps);

    const [route] = await interactions(value.owner.workspaceId);
    const [session] = await shared!.admin<
      {
        resources: Array<{ kind: string; mountPath: string }>;
        initial_message: string;
        initial_model_context: string | null;
      }[]
    >`
      select resources, initial_message, initial_model_context
      from sessions
      where workspace_id = ${value.owner.workspaceId}
        and id = ${route!.session_id}`;
    expect(route).toMatchObject({ visibility: "private" });
    expect(session!.resources.map((resource) => resource.mountPath)).toEqual([
      "attachments/slack/01-private-incident.png",
    ]);
    expect(session!.initial_message).toBe("(file-only Slack invocation)");
    expect(session!.initial_model_context).toContain("Imported invocation attachments");
    expect(session!.initial_model_context).toContain("attachments/slack/01-private-incident.png");
    expect(objectStore.objects.size).toBe(1);
    expect(value.slack.calls.filter((call) => call.method === "files.info")).toHaveLength(1);
  });

  test("mixed Slack DMs and existing-thread replies import only their exact images", async () => {
    if (!available) return;
    const value = await fixture();
    const channelId = "D_MIXED_FILES";
    const rootTimestamp = "1722000000.000010";
    const replyTimestamp = "1722000000.000011";
    const rootEventId = `E_DM_MIXED_${crypto.randomUUID()}`;
    const replyEventId = `E_REPLY_MIXED_${crypto.randomUUID()}`;
    const objectStore = reactionObjectStorage();
    Reflect.set(value.deps, "objectStorage", objectStore.storage);
    value.slack.privateFiles.set("F_DM_MIXED", {
      channelId,
      filename: "initial-context.png",
      contentType: "image/png",
      bytes: fixturePng(),
    });
    value.slack.privateFiles.set("F_REPLY_MIXED", {
      channelId,
      filename: "follow-up-context.webp",
      contentType: "image/webp",
      bytes: fixtureWebp(),
    });
    value.slack.channelHistories.set(channelId, {
      messages: [
        {
          ts: rootTimestamp,
          user: value.ownerSlackUserId,
          text: "Inspect the initial screenshot",
          files: [{ id: "F_DM_MIXED", name: "initial-context.png", title: "Initial context" }],
        },
      ],
    });
    const rootEvent = {
      teamId: value.teamId,
      eventId: rootEventId,
      event: {
        type: "message",
        channel_type: "im",
        user: value.ownerSlackUserId,
        channel: channelId,
        ts: rootTimestamp,
        text: "Inspect the initial screenshot",
        files: [{ id: "F_DM_MIXED", name: "initial-context.png", title: "Initial context" }],
      },
    };
    expect((await postEvent(value.app, rootEvent)).status).toBe(200);
    await drainAll(value.deps);

    value.slack.reactionContexts.set(`${channelId}:${rootTimestamp}`, {
      messages: [
        {
          ts: rootTimestamp,
          user: value.ownerSlackUserId,
          text: "Inspect the initial screenshot",
          files: [{ id: "F_DM_MIXED", name: "initial-context.png", title: "Initial context" }],
        },
        {
          ts: replyTimestamp,
          thread_ts: rootTimestamp,
          user: value.ownerSlackUserId,
          text: "Compare it with this follow-up",
          files: [
            {
              id: "F_REPLY_MIXED",
              name: "follow-up-context.webp",
              title: "Follow-up context",
            },
          ],
        },
      ],
    });
    const replyEvent = {
      teamId: value.teamId,
      eventId: replyEventId,
      event: {
        type: "message",
        user: value.ownerSlackUserId,
        channel: channelId,
        ts: replyTimestamp,
        thread_ts: rootTimestamp,
        text: "Compare it with this follow-up",
        files: [
          {
            id: "F_REPLY_MIXED",
            name: "follow-up-context.webp",
            title: "Follow-up context",
          },
        ],
      },
    };
    expect((await postEvent(value.app, replyEvent)).status).toBe(200);
    expect((await postEvent(value.app, replyEvent)).status).toBe(200);
    await drainAll(value.deps);

    const [route] = await interactions(value.owner.workspaceId);
    const messages = await shared!.admin<
      {
        text: string;
        model_context: string | null;
        resources: Array<{ mountPath: string }>;
      }[]
    >`
      select
        payload ->> 'text' as text,
        payload ->> 'modelContext' as model_context,
        payload -> 'resources' as resources
      from session_events
      where workspace_id = ${value.owner.workspaceId}
        and session_id = ${route!.session_id}
        and type = 'user.message'
      order by sequence`;
    expect(messages).toHaveLength(2);
    expect(messages[0]!.resources.map((resource) => resource.mountPath)).toEqual([
      "attachments/slack/01-initial-context.png",
    ]);
    expect(messages[1]!.resources.map((resource) => resource.mountPath)).toEqual([
      "attachments/slack/02-follow-up-context.webp",
    ]);
    expect(messages[0]!.text).toBe("Inspect the initial screenshot");
    expect(messages[0]!.model_context).toContain("attachments/slack/01-initial-context.png");
    expect(messages[1]!.text).toBe("Compare it with this follow-up");
    expect(messages[1]!.model_context).toContain("attachments/slack/02-follow-up-context.webp");
    expect(messages[1]!.model_context).not.toContain("initial-context.png");
    expect(objectStore.objects.size).toBe(2);
    expect(value.slack.calls.filter((call) => call.method === "files.info")).toHaveLength(2);
    // A bot DM is fenced to its owner, and so are the images imported into it.
    const importedOwners = await shared!.admin<{ owners: string[] | null }[]>`
      select private_owner_subject_ids as owners
      from files
      where workspace_id = ${value.owner.workspaceId}
        and object_key like '%/slack-reactions/%'`;
    expect(importedOwners.map((row) => row.owners)).toEqual([
      [value.owner.subjectId],
      [value.owner.subjectId],
    ]);
  });

  test("an interaction bound before compact messages keeps its exact first message, Status, and controls card", async () => {
    if (!available) return;
    const value = await fixture();
    const channelId = "D_NATIVE_ACTION";
    const rootTimestamp = "1760000000.000001";
    const { eventId, interactionId, sessionId, ack } = await startLegacyDmTask(value, {
      channelId,
      rootTimestamp,
      text: "Start a task with native Slack controls",
    });

    // Byte for byte what the previous release posted: a separate session link,
    // the previous one-time hint, and the Status and Stop buttons.
    const legacyText = `Opengeni started this task. <https://app.example.test/workspaces/${value.owner.workspaceId}/sessions/${sessionId}|Open in Opengeni>\n\nFirst time here: reply in this thread to continue this task, or reply \`stop\` to stop it. Start a new top-level DM or run \`/opengeni\` again for a new task. Run \`/opengeni info\` any time for the full summary.`;
    expect(ack.text).toBe(legacyText);
    expect(ack.clientMessageId).toBe(deterministicUuidForTest(`slack-ack:${interactionId}`));
    const statusHandle = await pendingHandle(ack, "session_status");
    const stopHandle = await pendingHandle(ack, "session_pause");
    const legacyBlocks = [
      { type: "section", text: { type: "mrkdwn", text: legacyText } },
      {
        type: "actions",
        block_id: `opengeni_controls_${ack.clientMessageId}`,
        elements: [
          {
            type: "button",
            action_id: "opengeni.session.status",
            value: statusHandle,
            text: { type: "plain_text", text: "Status", emoji: true },
          },
          {
            type: "button",
            action_id: "opengeni.session.pause",
            value: stopHandle,
            text: { type: "plain_text", text: "Stop", emoji: true },
            style: "danger",
          },
        ],
      },
    ];
    expect(ack.blocks).toEqual(legacyBlocks);
    const ackDigest = async () => {
      const [row] = await shared!.admin<{ request_digest: string; status: string }[]>`
        select request_digest, status from slack_bot_post_operations
        where connection_id = ${value.connectionId} and operation_id = ${ack.clientMessageId}`;
      return row;
    };
    expect(await ackDigest()).toEqual({
      request_digest: slackPostDigest(value, {
        operationId: ack.clientMessageId!,
        targetId: channelId,
        threadTimestamp: rootTimestamp,
        text: legacyText,
        blocks: legacyBlocks,
      }),
      status: "completed",
    });

    // An old Status button still works: the message it was pressed on is
    // replaced by the status, and a new controls card is posted.
    await pressSlackButton(value, {
      post: ack,
      rootTimestamp,
      actionId: "opengeni.session.status",
      handleId: statusHandle,
      actionTs: "1760000000.000002",
    });
    expect(ack.text).toContain("Opengeni task status:");
    expect(ack.text).toContain("First time here: reply in this thread to continue this task");
    expect(value.slack.posts).toHaveLength(2);
    expect(value.slack.posts[1]).toMatchObject({
      channel: channelId,
      threadTimestamp: rootTimestamp,
      text: "Opengeni task controls.",
    });
    const handles = await shared!.admin<
      { action_kind: string; status: string; result: string | null }[]
    >`
      select action_kind, status, result
      from slack_interaction_action_handles
      where workspace_id = ${value.owner.workspaceId}
        and message_operation_id = ${ack.clientMessageId}::uuid
      order by action_kind`;
    expect(handles).toEqual([
      { action_kind: "session_pause", status: "stale", result: "superseded" },
      { action_kind: "session_status", status: "completed", result: "status" },
    ]);

    // An acknowledgement repair re-renders the same bytes under the same
    // operation, so the ledger reports it completed instead of conflicting.
    await shared!.admin`
      delete from slack_interaction_inbox
      where workspace_id = ${value.owner.workspaceId} and provider_event_id = ${eventId}`;
    expect(
      (
        await postEvent(value.app, {
          teamId: value.teamId,
          eventId,
          event: {
            type: "message",
            channel_type: "im",
            user: value.ownerSlackUserId,
            channel: channelId,
            ts: rootTimestamp,
            text: "Start a task with native Slack controls",
          },
        })
      ).status,
    ).toBe(200);
    await drainAll(value.deps);
    const [inbox] = await shared!.admin<{ status: string; last_error_code: string | null }[]>`
      select status, last_error_code from slack_interaction_inbox
      where workspace_id = ${value.owner.workspaceId} and provider_event_id = ${eventId}`;
    expect(inbox).toEqual({ status: "processed", last_error_code: null });
    expect(value.slack.posts).toHaveLength(2);
    expect((await ackDigest())!.status).toBe("completed");

    // A result keeps the previous format too: nothing touches the first
    // message when the task settles.
    const updatesBefore = value.slack.calls.filter((call) => call.method === "chat.update").length;
    await appendSessionEvents(client.db, value.owner.workspaceId, sessionId, [
      { type: "turn.completed", payload: { output: "Legacy result." } },
    ]);
    await drainAll(value.deps);
    expect(value.slack.posts.at(-1)!.text).toBe("Legacy result.");
    expect(value.slack.calls.filter((call) => call.method === "chat.update")).toHaveLength(
      updatesBefore,
    );
  }, 60_000);

  test("a task that settles before its first message posts loses the button once it posts", async () => {
    if (!available) return;
    const value = await fixture();
    const channelId = "D_SETTLE_EARLY";
    const rootTimestamp = "1760200000.000001";
    const eventId = `E_SETTLE_EARLY_${crypto.randomUUID()}`;
    // Slack refuses the first message outright, so it is retried later.
    value.slack.failuresByText.set("|Opengeni started this task>", {
      status: 429,
      retryAfterSeconds: 30,
    });
    expect(
      (
        await postEvent(value.app, {
          teamId: value.teamId,
          eventId,
          event: {
            type: "message",
            channel_type: "im",
            user: value.ownerSlackUserId,
            channel: channelId,
            ts: rootTimestamp,
            text: "Answer before you can even say hello",
          },
        })
      ).status,
    ).toBe(200);
    await drainAll(value.deps);
    const [route] = await interactions(value.owner.workspaceId);
    expect(route?.session_id).toBeTruthy();
    expect(value.slack.posts).toHaveLength(0);
    // Once Slack's shared post cooldown expires, the result can settle while
    // the first-message inbox is still waiting for its own scheduled retry.
    // There is no posted first message to update.
    await expireSlackProviderCooldown(value);
    await appendSessionEvents(client.db, value.owner.workspaceId, route!.session_id, [
      { type: "turn.completed", payload: { output: "Early result." } },
    ]);
    await drainAll(value.deps);
    expect(value.slack.posts.map((post) => post.text)).toEqual(["Early result."]);
    expect((await interactions(value.owner.workspaceId))[0]!.terminal_delivery_state).toBe(
      "completed",
    );

    value.slack.failuresByText.clear();
    await expireSlackProviderCooldown(value);
    await shared!.admin`
      update slack_interaction_inbox
      set status = 'pending', retry_at = null, claim_holder_id = null, claim_expires_at = null
      where provider_event_id = ${eventId}`;
    await drainAll(value.deps);
    const first = value.slack.posts.find(isStartMessage)!;
    expect(first).toBeDefined();
    // Posted with its Stop, then immediately retired by its own acknowledgement.
    expect(first.blocks).toEqual([{ type: "section", text: { type: "mrkdwn", text: first.text } }]);
    const handles = await shared!.admin<{ action_kind: string; status: string; result: string }[]>`
      select action_kind, status, result from slack_interaction_action_handles
      where interaction_id = ${route!.id}`;
    expect(handles).toEqual([
      { action_kind: "session_pause", status: "stale", result: "task_settled" },
    ]);
  }, 60_000);

  test("a first message Slack no longer has does not hold up the settled result", async () => {
    if (!available) return;
    const value = await fixture();
    const channelId = "D_SETTLE_GONE";
    expect(
      (
        await postEvent(value.app, {
          teamId: value.teamId,
          eventId: `E_SETTLE_GONE_${crypto.randomUUID()}`,
          event: {
            type: "message",
            channel_type: "im",
            user: value.ownerSlackUserId,
            channel: channelId,
            ts: "1760300000.000001",
            text: "Start a task whose first message is deleted",
          },
        })
      ).status,
    ).toBe(200);
    await drainAll(value.deps);
    const [route] = await interactions(value.owner.workspaceId);
    // Someone deleted the first message in Slack: its update now fails with
    // `message_not_found`.
    value.slack.posts.splice(value.slack.posts.findIndex(isStartMessage), 1);
    await appendSessionEvents(client.db, value.owner.workspaceId, route!.session_id, [
      { type: "turn.completed", payload: { output: "Result without a first message." } },
    ]);
    await drainAll(value.deps);
    expect(value.slack.posts.map((post) => post.text)).toEqual(["Result without a first message."]);
    const [settled] = await interactions(value.owner.workspaceId);
    expect(settled!.terminal_delivery_state).toBe("completed");
    const handles = await shared!.admin<{ status: string; result: string }[]>`
      select status, result from slack_interaction_action_handles
      where interaction_id = ${route!.id}`;
    expect(handles).toEqual([{ status: "stale", result: "task_settled" }]);
  }, 60_000);

  test("a labelled compact progress post keeps the workspace-line bytes an older image bound", async () => {
    if (!available) return;
    const value = await fixture({ slackWorkspaceRouting: true, routedWorkspaceName: "Platform" });
    const routed = value.routed!;
    const channelId = "C_PROGRESS_OLDER_IMAGE";
    const rootTimestamp = "1760400000.000001";
    await upsertSlackChannelRoute(
      client.db,
      { accountId: value.owner.accountId, workspaceId: value.owner.workspaceId },
      {
        connectionId: value.connectionId,
        slackTeamId: value.teamId,
        slackChannelId: channelId,
        targetAccountId: routed.accountId,
        targetWorkspaceId: routed.workspaceId,
        decidedBySubjectId: value.owner.subjectId,
        decidedBySlackUserId: value.ownerSlackUserId,
        source: "admin",
      },
    );
    expect(
      (
        await postEvent(value.app, {
          teamId: value.teamId,
          eventId: `E_PROGRESS_OLDER_${crypto.randomUUID()}`,
          event: {
            type: "app_mention",
            user: value.ownerSlackUserId,
            channel: channelId,
            ts: rootTimestamp,
            text: "a routed task with progress",
          },
        })
      ).status,
    ).toBe(200);
    await drainAll(value.deps);
    const [route] = await shared!.admin<{ id: string; session_id: string }[]>`
      select id, session_id from slack_interactions where workspace_id = ${routed.workspaceId}`;
    value.slack.failuresByText.set("Progress an older image claimed", {
      status: 429,
      retryAfterSeconds: 30,
    });
    await appendSessionEvents(client.db, routed.workspaceId, route!.session_id, [
      { type: "agent.message.completed", payload: { text: "Progress an older image claimed" } },
    ]);
    expect(await drainSlackInteractionsOnce(value.deps)).toBe(true);
    const attempted = value.slack.postAttempts.at(-1)!;
    expect(attempted.text).toBe("Progress an older image claimed");
    const operationId = attempted.clientMessageId!;
    // Seed the claim an older image would have left for this same progress
    // operation: bound to the bytes with the workspace line.
    await shared!.admin`
      update slack_bot_post_operations
      set request_digest = ${slackPostDigest(value, {
        operationId,
        targetId: channelId,
        threadTimestamp: rootTimestamp,
        text: "Progress an older image claimed\n-> Platform",
        blocks: null,
      })}
      where connection_id = ${value.connectionId} and operation_id = ${operationId}`;
    value.slack.failuresByText.clear();
    await expireSlackProviderCooldown(value);
    await shared!.admin`
      update slack_interactions set delivery_retry_at = now() where id = ${route!.id}`;
    const postsBefore = value.slack.posts.length;
    await drainAll(value.deps);
    // The retry keeps the bound bytes under the same operation instead of
    // conflicting on every attempt.
    expect(value.slack.posts.slice(postsBefore)).toEqual([
      expect.objectContaining({
        text: "Progress an older image claimed\n-> Platform",
        clientMessageId: operationId,
      }),
    ]);
    const [delivery] = await shared!.admin<{ delivery_last_error_code: string | null }[]>`
      select delivery_last_error_code from slack_interactions where id = ${route!.id}`;
    expect(delivery!.delivery_last_error_code).toBeNull();
  }, 60_000);

  test("controls an older image rendered on a compact task keep that format's Resume card", async () => {
    if (!available) return;
    const value = await fixture();
    const channelId = "D_OLDER_IMAGE_CONTROLS";
    const rootTimestamp = "1760500000.000001";
    const eventId = `E_OLDER_IMAGE_CONTROLS_${crypto.randomUUID()}`;
    const start = {
      teamId: value.teamId,
      eventId,
      event: {
        type: "message",
        channel_type: "im",
        user: value.ownerSlackUserId,
        channel: channelId,
        ts: rootTimestamp,
        text: "A compact task an older image also acknowledges",
      },
    };
    expect((await postEvent(value.app, start)).status).toBe(200);
    await drainAll(value.deps);
    const [route] = await shared!.admin<{ id: string; start_message_line: string }[]>`
      select id, start_message_line from slack_interactions
      where workspace_id = ${value.owner.workspaceId}`;
    // An older image, which neither reads nor writes the start line, repairs the
    // same acknowledgement during the rollout: it posts the previous format
    // under its own operation id.
    await shared!.admin`
      update slack_interactions set start_message_line = null where id = ${route!.id}`;
    await shared!.admin`
      delete from slack_interaction_inbox
      where workspace_id = ${value.owner.workspaceId} and provider_event_id = ${eventId}`;
    expect((await postEvent(value.app, start)).status).toBe(200);
    await drainAll(value.deps);
    await shared!.admin`
      update slack_interactions set start_message_line = ${route!.start_message_line}
      where id = ${route!.id}`;
    expect(value.slack.posts).toHaveLength(2);
    const older = value.slack.posts[1]!;
    expect(older.text).toContain("|Open in Opengeni>");

    await pressSlackButton(value, {
      post: older,
      rootTimestamp,
      actionId: "opengeni.session.pause",
      handleId: await pendingHandle(older, "session_pause"),
      actionTs: "1760500000.000002",
    });
    expect(older.text).toBe("Opengeni task paused.");
    const card = value.slack.posts.at(-1)!;
    expect(card.text).toBe("Opengeni task controls.");
    await pendingHandle(card, "session_resume");
  }, 60_000);

  test("Stop swaps to Resume on the first message in place and the button leaves when the task settles", async () => {
    if (!available) return;
    const value = await fixture({ linkOther: true });
    const channelId = "D_COMPACT_STOP";
    const rootTimestamp = "1760100000.000001";
    const eventId = `E_COMPACT_STOP_${crypto.randomUUID()}`;
    const start = {
      teamId: value.teamId,
      eventId,
      event: {
        type: "message",
        channel_type: "im",
        user: value.ownerSlackUserId,
        channel: channelId,
        ts: rootTimestamp,
        text: "Start a task and stop it",
      },
    };
    expect((await postEvent(value.app, start)).status).toBe(200);
    await drainAll(value.deps);
    const [route] = await interactions(value.owner.workspaceId);
    const sessionUrl = `https://app.example.test/workspaces/${value.owner.workspaceId}/sessions/${route!.session_id}`;
    const line = `<${sessionUrl}|Opengeni started this task>.`;
    const hint =
      "\n\nFirst time here: reply in this thread to continue, or reply `stop` to stop. Run `/opengeni info` for more.";
    const first = value.slack.posts.at(-1)!;
    expect(first.text).toBe(`${line}${hint}`);
    const buttonOf = (post: SlackPost) =>
      (post.blocks as Array<{ type: string; elements?: Array<Record<string, unknown>> }>)
        .filter((block) => block.type === "actions")
        .flatMap((block) => block.elements ?? []);
    const controlEvents = async () =>
      (
        await shared!.admin<{ type: string }[]>`
          select type from session_events
          where workspace_id = ${value.owner.workspaceId}
            and session_id = ${route!.session_id}
            and type in ('session.control.paused', 'session.control.resumed')
          order by sequence`
      ).map((row) => row.type);
    const stop = await pendingHandle(first, "session_pause");

    // Only the requester who started the task can press its Stop.
    await pressSlackButton(value, {
      post: first,
      rootTimestamp,
      actionId: "opengeni.session.pause",
      handleId: stop,
      actionTs: "1760100000.000002",
      userId: value.otherSlackUserId,
    });
    expect(await controlEvents()).toEqual([]);
    expect(first.text).toBe(`${line}${hint}`);

    await pressSlackButton(value, {
      post: first,
      rootTimestamp,
      actionId: "opengeni.session.pause",
      handleId: stop,
      actionTs: "1760100000.000003",
    });
    expect(await controlEvents()).toEqual(["session.control.paused"]);
    // The same message now says it stopped and offers Resume. No new post.
    expect(value.slack.posts).toHaveLength(1);
    expect(first.text).toBe(`${line}\nStopped.${hint}`);
    const resume = await pendingHandle(first, "session_resume");
    expect(buttonOf(first)).toEqual([
      {
        type: "button",
        action_id: "opengeni.session.resume",
        value: resume,
        text: { type: "plain_text", text: "Resume", emoji: true },
      },
    ]);
    // A second press of the old Stop is stale and changes nothing.
    await pressSlackButton(value, {
      post: first,
      rootTimestamp,
      actionId: "opengeni.session.pause",
      handleId: stop,
      actionTs: "1760100000.000004",
    });
    expect(await controlEvents()).toEqual(["session.control.paused"]);
    expect(first.text).toBe(`${line}\nStopped.${hint}`);

    await pressSlackButton(value, {
      post: first,
      rootTimestamp,
      actionId: "opengeni.session.resume",
      handleId: resume,
      actionTs: "1760100000.000005",
    });
    expect(await controlEvents()).toEqual(["session.control.paused", "session.control.resumed"]);
    expect(value.slack.posts).toHaveLength(1);
    expect(first.text).toBe(`${line}${hint}`);
    const stopAgain = await pendingHandle(first, "session_pause");
    expect(buttonOf(first)).toEqual([
      {
        type: "button",
        action_id: "opengeni.session.pause",
        value: stopAgain,
        text: { type: "plain_text", text: "Stop", emoji: true },
        style: "danger",
      },
    ]);

    // A repair after the clicks re-renders the original first message under its
    // original operation: the ledger holds those bytes, so nothing is posted
    // and nothing conflicts.
    await shared!.admin`
      delete from slack_interaction_inbox
      where workspace_id = ${value.owner.workspaceId} and provider_event_id = ${eventId}`;
    expect((await postEvent(value.app, start)).status).toBe(200);
    await drainAll(value.deps);
    const [inbox] = await shared!.admin<{ status: string; last_error_code: string | null }[]>`
      select status, last_error_code from slack_interaction_inbox
      where workspace_id = ${value.owner.workspaceId} and provider_event_id = ${eventId}`;
    expect(inbox).toEqual({ status: "processed", last_error_code: null });
    expect(value.slack.posts).toHaveLength(1);

    // The result settles the task: it is posted without any workspace line and
    // the first message keeps its sentence and hint but loses its button.
    await appendSessionEvents(client.db, value.owner.workspaceId, route!.session_id, [
      { type: "turn.completed", payload: { output: "Stopped and resumed result." } },
    ]);
    await drainAll(value.deps);
    expect(value.slack.posts).toHaveLength(2);
    expect(value.slack.posts[1]).toMatchObject({
      text: "Stopped and resumed result.",
      blocks: null,
    });
    expect(first.text).toBe(`${line}${hint}`);
    expect(first.blocks).toEqual([
      { type: "section", text: { type: "mrkdwn", text: `${line}${hint}` } },
    ]);
    const settled = await shared!.admin<
      { action_kind: string; status: string; result: string | null }[]
    >`
      select action_kind, status, result from slack_interaction_action_handles
      where interaction_id = ${route!.id}
      order by created_at, id`;
    expect(settled).toEqual([
      { action_kind: "session_pause", status: "completed", result: "paused" },
      { action_kind: "session_resume", status: "completed", result: "resumed" },
      { action_kind: "session_pause", status: "stale", result: "task_settled" },
    ]);
    // A follow-up in the thread settles again with nothing left to retire, so
    // it posts only its result.
    const updates = value.slack.calls.filter((call) => call.method === "chat.update").length;
    expect(
      (
        await postEvent(value.app, {
          teamId: value.teamId,
          eventId: `E_COMPACT_STOP_FOLLOW_UP_${crypto.randomUUID()}`,
          event: {
            type: "message",
            user: value.ownerSlackUserId,
            channel: channelId,
            ts: "1760100000.000006",
            thread_ts: rootTimestamp,
            text: "One more thing",
          },
        })
      ).status,
    ).toBe(200);
    await drainAll(value.deps);
    await appendSessionEvents(client.db, value.owner.workspaceId, route!.session_id, [
      { type: "turn.completed", payload: { output: "Follow-up result." } },
    ]);
    await drainAll(value.deps);
    expect(value.slack.posts.at(-1)!.text).toBe("Follow-up result.");
    expect(value.slack.calls.filter((call) => call.method === "chat.update")).toHaveLength(updates);
  }, 60_000);

  /** Start a DM task, optionally with queued follow-ups, for the stop-notice tests. */
  const startStopNoticeTask = async (value: SlackFixture, channelId: string, rootTs: string) => {
    const send = async (ts: string, text: string, threaded: boolean) =>
      expect(
        (
          await postEvent(value.app, {
            teamId: value.teamId,
            eventId: `E_STOP_NOTICE_${crypto.randomUUID()}`,
            event: {
              type: "message",
              channel_type: "im",
              user: value.ownerSlackUserId,
              channel: channelId,
              ts,
              ...(threaded ? { thread_ts: rootTs } : {}),
              text,
            },
          })
        ).status,
      ).toBe(200);
    await send(rootTs, "Start a long task", false);
    await drainAll(value.deps);
    const [route] = await interactions(value.owner.workspaceId);
    if (!route?.session_id) throw new Error("Slack route was not created");
    return { route, sessionId: route.session_id as string, send };
  };
  const stopNotices = (value: SlackFixture) =>
    value.slack.posts.filter((post) => post.text.includes("stopped this task"));
  const deliveryState = async (workspaceId: string, interactionId: string) =>
    (
      await shared!.admin<{ terminal_delivery_state: string }[]>`
        select terminal_delivery_state from slack_interactions
        where workspace_id = ${workspaceId} and id = ${interactionId}`
    )[0]!.terminal_delivery_state;
  const deliveredSequence = async (workspaceId: string, interactionId: string) =>
    (
      await shared!.admin<{ sequence: number }[]>`
        select last_delivered_session_event_sequence as sequence from slack_interactions
        where workspace_id = ${workspaceId} and id = ${interactionId}`
    )[0]!.sequence;
  const cancelSession = async (
    value: SlackFixture,
    sessionId: string,
    reason: string,
    actor: Parameters<typeof mutateSessionControlInTransaction>[1]["actor"] = {
      type: "human",
      subjectId: value.owner.subjectId,
    },
  ) =>
    await withWorkspaceSessionActivityRls(client.db, value.owner.workspaceId, (db) =>
      mutateSessionControlInTransaction(db, {
        accountId: value.owner.accountId,
        workspaceId: value.owner.workspaceId,
        sessionId,
        actor,
        operationKey: `stop-notice:${sessionId}:${crypto.randomUUID()}`,
        action: "cancel",
        reason,
      }),
    );
  const claimRunningTurn = async (value: SlackFixture, sessionId: string) => {
    const attemptId = crypto.randomUUID();
    const claimed = await claimSessionWorkForAttempt(client.db, value.owner.workspaceId, {
      sessionId,
      workflowId: `session-${sessionId}`,
      workflowRunId: crypto.randomUUID(),
      dispatchId: crypto.randomUUID(),
      attemptId,
      trigger: { kind: "next" },
    });
    if (claimed.action !== "claimed") throw new Error(`not claimable: ${claimed.reason}`);
    return { turn: claimed.turn, attemptId };
  };

  test("archiving a task stopped from Slack posts no stop notice for any of its turns", async () => {
    if (!available) return;
    const value = await fixture();
    const channelId = "D_STOP_NOTICE_ARCHIVE";
    const rootTs = "1760200000.000001";
    const { route, sessionId, send } = await startStopNoticeTask(value, channelId, rootTs);
    const running = await claimRunningTurn(value, sessionId);
    // Stopped from Slack: a pause, so the task's delivery stays open for Resume.
    await send("1760200000.000002", "stop", true);
    await drainAll(value.deps);
    // The worker settles the pause; the paused turn stays the session's current one.
    await settleSessionAttemptInterruptions(
      client.db,
      value.owner.workspaceId,
      sessionId,
      running.attemptId,
    );
    // Follow-ups keep arriving in the thread and queue behind the pause.
    for (const ts of ["1760200000.000003", "1760200000.000004", "1760200000.000005"]) {
      await send(ts, `One more thing ${ts}`, true);
      await drainAll(value.deps);
    }
    expect(stopNotices(value)).toEqual([]);
    expect(await deliveryState(value.owner.workspaceId, route.id)).toBe("open");
    const postsBefore = value.slack.posts.length;

    // Weeks later the person archives the chat in the app, which cancels the
    // paused turn and every queued one at once (one turn.cancelled each).
    await cancelSession(value, sessionId, "Archived");
    const cancelled = await shared!.admin<{ turn_id: string; turn_association: string | null }[]>`
      select turn_id, turn_association from session_events
      where workspace_id = ${value.owner.workspaceId} and session_id = ${sessionId}
        and type = 'turn.cancelled' order by sequence`;
    expect(cancelled.length).toBeGreaterThanOrEqual(4);
    expect(cancelled).toContainEqual({ turn_id: running.turn.id, turn_association: "current" });
    await drainAll(value.deps);

    // Nothing is posted into the thread, and the stale delivery is closed so it
    // can never post for this session again.
    expect(stopNotices(value)).toEqual([]);
    expect(value.slack.posts).toHaveLength(postsBefore);
    expect(await deliveryState(value.owner.workspaceId, route.id)).toBe("cancelled");
    await drainAll(value.deps);
    expect(value.slack.posts).toHaveLength(postsBefore);
  }, 60_000);

  test("a person cancelling a running Slack task in the app gets no stop notice", async () => {
    if (!available) return;
    const value = await fixture();
    const { route, sessionId } = await startStopNoticeTask(
      value,
      "D_STOP_NOTICE_APP_CANCEL",
      "1760300000.000001",
    );
    const running = await claimRunningTurn(value, sessionId);
    const postsBefore = value.slack.posts.length;
    await cancelSession(value, sessionId, "Stopped in the app");
    // The worker settles the running turn's cancellation.
    await appendSessionEvents(client.db, value.owner.workspaceId, sessionId, [
      {
        type: "turn.cancelled",
        turnId: running.turn.id,
        turnAssociation: "current",
        payload: { reason: "session_cancelled" },
      },
    ]);
    await drainAll(value.deps);
    expect(stopNotices(value)).toEqual([]);
    expect(value.slack.posts).toHaveLength(postsBefore);
    expect(await deliveryState(value.owner.workspaceId, route.id)).toBe("cancelled");
  }, 60_000);

  test("the agent stopping its own running Slack task posts one stop notice", async () => {
    if (!available) return;
    const value = await fixture();
    const { route, sessionId } = await startStopNoticeTask(
      value,
      "D_STOP_NOTICE_AGENT_CANCEL",
      "1760350000.000001",
    );
    const running = await claimRunningTurn(value, sessionId);
    const postsBefore = value.slack.posts.length;
    await cancelSession(value, sessionId, "Stopped by the agent", {
      type: "agent_attempt",
      attemptId: running.attemptId,
      sessionId,
      turnId: running.turn.id,
      executionGeneration: running.turn.executionGeneration,
    });
    await appendSessionEvents(client.db, value.owner.workspaceId, sessionId, [
      {
        type: "turn.cancelled",
        turnId: running.turn.id,
        turnAssociation: "current",
        payload: { reason: "session_cancelled" },
      },
    ]);
    await drainAll(value.deps);
    expect(stopNotices(value)).toHaveLength(1);
    expect(value.slack.posts).toHaveLength(postsBefore + 1);
    expect(await deliveryState(value.owner.workspaceId, route.id)).toBe("cancelled");
  }, 60_000);

  test("Opengeni stopping a running Slack task posts one stop notice, not one per turn", async () => {
    if (!available) return;
    const value = await fixture();
    const { route, sessionId, send } = await startStopNoticeTask(
      value,
      "D_STOP_NOTICE_SYSTEM",
      "1760400000.000001",
    );
    for (const ts of ["1760400000.000002", "1760400000.000003"]) {
      await send(ts, `Then this ${ts}`, true);
      await drainAll(value.deps);
    }
    const [turn, ...queued] = await shared!.admin<{ id: string }[]>`
      select id from session_turns
      where workspace_id = ${value.owner.workspaceId} and session_id = ${sessionId}
      order by created_at, id`;
    expect(queued).toHaveLength(2);
    const deliveredBefore = await deliveredSequence(value.owner.workspaceId, route.id);
    const postsBefore = value.slack.posts.length;
    // Opengeni itself ended the running turn (no person paused or cancelled the
    // session); its cancellation is recorded twice and the queued turns go too.
    await appendSessionEvents(client.db, value.owner.workspaceId, sessionId, [
      {
        type: "turn.cancelled",
        turnId: turn!.id,
        turnAssociation: "current",
        payload: { reason: "authority_changed" },
      },
      {
        type: "turn.cancelled",
        turnId: turn!.id,
        turnAssociation: "current",
        payload: { reason: "authority_changed" },
      },
      ...queued.map((row) => ({
        type: "turn.cancelled" as const,
        turnId: row.id,
        payload: { reason: "session_cancelled" },
      })),
    ]);
    await drainAll(value.deps);
    expect(stopNotices(value)).toHaveLength(1);
    expect(value.slack.posts).toHaveLength(postsBefore + 1);
    expect(await deliveryState(value.owner.workspaceId, route.id)).toBe("cancelled");

    // A replayed delivery (a reaper retry or a reopened task) never posts it twice.
    await shared!.admin`
      update slack_interactions
      set terminal_delivery_state = 'open',
        last_delivered_session_event_sequence = ${deliveredBefore}
      where workspace_id = ${value.owner.workspaceId} and id = ${route.id}`;
    await drainAll(value.deps);
    expect(stopNotices(value)).toHaveLength(1);
    expect(value.slack.posts).toHaveLength(postsBefore + 1);

    // The same turn's cancellation recorded again later, in another delivery
    // pass under a new sequence, still posts nothing more.
    await shared!.admin`
      update slack_interactions set terminal_delivery_state = 'open'
      where workspace_id = ${value.owner.workspaceId} and id = ${route.id}`;
    await appendSessionEvents(client.db, value.owner.workspaceId, sessionId, [
      {
        type: "turn.cancelled",
        turnId: turn!.id,
        turnAssociation: "current",
        payload: { reason: "authority_changed" },
      },
    ]);
    await drainAll(value.deps);
    expect(stopNotices(value)).toHaveLength(1);
    expect(value.slack.posts).toHaveLength(postsBefore + 1);
    expect(await deliveryState(value.owner.workspaceId, route.id)).toBe("cancelled");
  }, 60_000);

  /** Marks the chat's turn as a scheduled run already settled by a newer occurrence. */
  const replaceScheduledTurn = async (value: SlackFixture, sessionId: string): Promise<string> => {
    const { accountId, workspaceId } = value.owner;
    const taskId = crypto.randomUUID();
    const runId = crypto.randomUUID();
    // A run already settled by a newer occurrence, written without the admission triggers.
    return await shared!.admin.begin(async (tx) => {
      await tx`set local session_replication_role = replica`;
      await tx`
        insert into scheduled_tasks (id, account_id, workspace_id, name, schedule,
          temporal_schedule_id, agent_config, execution_digest)
        values (${taskId}, ${accountId}, ${workspaceId}, 'Check the queue', '{"type":"manual"}',
          ${`schedule-${taskId}`}, '{}', ${"0".repeat(64)})`;
      await tx`
        insert into scheduled_task_runs (id, task_id, trigger_type, account_id, workspace_id,
          action_kind, session_id, status, completed_at, error)
        values (${runId}, ${taskId}, 'scheduled', ${accountId}, ${workspaceId}, 'agent_turn',
          ${sessionId}, 'skipped', now(), 'scheduled_replaced_by_newer_run')`;
      const [turn] = await tx<{ id: string }[]>`
        update session_turns set scheduled_task_run_id = ${runId}
        where workspace_id = ${workspaceId} and session_id = ${sessionId} returning id`;
      return turn!.id;
    });
  };

  test("a newer scheduled run replacing a waiting one posts no stop notice and still answers the thread", async () => {
    if (!available) return;
    const value = await fixture();
    const { route, sessionId } = await startStopNoticeTask(
      value,
      "D_STOP_NOTICE_REPLACED_RUN",
      "1760450000.000001",
    );
    const { workspaceId } = value.owner;
    const turnId = await replaceScheduledTurn(value, sessionId);
    const postsBefore = value.slack.posts.length;
    await appendSessionEvents(client.db, workspaceId, sessionId, [
      {
        type: "turn.cancelled",
        turnId,
        turnAssociation: "current",
        payload: { reason: "stopped" },
      },
    ]);
    await drainAll(value.deps);
    expect(value.slack.posts).toHaveLength(postsBefore);
    expect(await deliveryState(workspaceId, route.id)).toBe("open");
    await appendSessionEvents(client.db, workspaceId, sessionId, [
      { type: "turn.completed", payload: { output: "The queue is empty." } },
    ]);
    await drainAll(value.deps);
    expect(value.slack.posts.at(-1)!.text).toContain("The queue is empty.");
    expect(await deliveryState(workspaceId, route.id)).toBe("completed");
  }, 60_000);

  test("an earlier API's close leaves the thread open for a replaced run's newer answer", async () => {
    if (!available) return;
    const value = await fixture();
    const { route, sessionId } = await startStopNoticeTask(
      value,
      "D_EARLIER_API_REPLACED_RUN",
      "1760450000.000002",
    );
    const { workspaceId } = value.owner;
    // How every API from before the replacement existed settles a thread.
    const close = async (errorCode: string | null = null, state = "cancelled") => {
      const before = await deliveredSequence(workspaceId, route.id);
      await shared!.admin`
        update slack_interactions
        set terminal_delivery_state = ${state}, delivery_last_error_code = ${errorCode},
          last_delivered_session_event_sequence = (
            select max(sequence) from session_events
            where workspace_id = ${workspaceId} and session_id = ${sessionId})
        where workspace_id = ${workspaceId} and id = ${route.id}`;
      const closed = await deliveryState(workspaceId, route.id);
      const after = await deliveredSequence(workspaceId, route.id);
      // Back to before the close, for the next case.
      await shared!.admin`
        update slack_interactions
        set terminal_delivery_state = 'open', delivery_last_error_code = null,
          last_delivered_session_event_sequence = ${before}
        where workspace_id = ${workspaceId} and id = ${route.id}`;
      return { closed, advanced: after > before };
    };
    const end = async (
      type: "turn.cancelled" | "turn.failed" | "turn.completed",
      payload: Record<string, unknown>,
      turnId?: string,
    ) => {
      await appendSessionEvents(client.db, workspaceId, sessionId, [
        { type, payload, ...(turnId ? { turnId } : {}) },
      ]);
    };
    const settled = async () => {
      await shared!.admin`
        update slack_interactions
        set last_delivered_session_event_sequence = (
          select max(sequence) from session_events
          where workspace_id = ${workspaceId} and session_id = ${sessionId})
        where workspace_id = ${workspaceId} and id = ${route.id}`;
    };
    const [turn] = await shared!.admin<{ id: string }[]>`
      select id from session_turns
      where workspace_id = ${workspaceId} and session_id = ${sessionId}`;
    // An ordinary stop closes the thread.
    await end("turn.cancelled", { reason: "stopped" }, turn!.id);
    expect(await close()).toEqual({ closed: "cancelled", advanced: true });
    await settled();

    const turnId = await replaceScheduledTurn(value, sessionId);
    await end("turn.cancelled", { reason: "stopped" }, turnId);
    // The cursor still moves on; only a failed delivery closes.
    expect(await close()).toEqual({ closed: "open", advanced: true });
    expect((await close("slack_unavailable")).closed).toBe("cancelled");
    expect((await close(null, "failed")).closed).toBe("failed");
    // A turn that ended without an answer doesn't settle the task either.
    await end("turn.completed", { output: " " });
    expect((await close()).closed).toBe("open");
    // Any other end in the same pass does.
    await end("turn.completed", { output: "Done." });
    expect((await close()).closed).toBe("cancelled");
  }, 60_000);

  test("a session link from another deployment is named as such instead of looked up here", async () => {
    if (!available) return;
    const value = await fixture();
    const otherWorkspaceId = crypto.randomUUID();
    const otherSessionId = crypto.randomUUID();
    const otherLink = `https://staging.app.example.test/workspaces/${otherWorkspaceId}/sessions/${otherSessionId}`;
    const ownLink = `https://app.example.test/workspaces/${value.owner.workspaceId}/sessions/${crypto.randomUUID()}`;
    const send = async (channel: string, ts: string, text: string) => {
      expect(
        (
          await postEvent(value.app, {
            teamId: value.teamId,
            eventId: `E_OTHER_DEPLOYMENT_${crypto.randomUUID()}`,
            event: {
              type: "message",
              channel_type: "im",
              user: value.ownerSlackUserId,
              channel,
              ts,
              text,
            },
          })
        ).status,
      ).toBe(200);
      await drainAll(value.deps);
    };
    const firstModelContext = async (text: string) => {
      const [message] = await shared!.admin<{ model_context: string | null }[]>`
        select event.payload ->> 'modelContext' as model_context
        from session_events event
        where event.workspace_id = ${value.owner.workspaceId}
          and event.type = 'user.message'
          and event.payload ->> 'text' = ${text}
        order by event.sequence asc
        limit 1`;
      expect(message).toBeDefined();
      return message!.model_context;
    };

    // Slack wraps a pasted URL in angle brackets.
    const otherText = `What went wrong in <${otherLink}>?`;
    await send("D_OTHER_DEPLOYMENT", "1764000000.000001", otherText);
    const context = await firstModelContext(otherText);
    expect(context).toContain(`${otherLink} is on staging.app.example.test.`);
    expect(context).toContain(
      "Tell the user the link is for staging.app.example.test, not app.example.test",
    );

    // A link to this deployment is looked up normally, with no note.
    const ownText = `What went wrong in <${ownLink}>?`;
    await send("D_OWN_DEPLOYMENT", "1764000000.000002", ownText);
    expect(await firstModelContext(ownText)).toBeNull();
  });

  test("a reaction on a message linking another deployment carries the same note", async () => {
    if (!available) return;
    const channelId = "C_REACTION_OTHER_DEPLOYMENT";
    const reactedTimestamp = "1706090000.000001";
    const value = await fixture({
      grantedScopes: [...OPENGENI_SLACK_BOT_REQUESTED_SCOPES],
      slackReactionSummon: {
        enabled: true,
        emoji: "genie",
        channelPolicy: { mode: "allowlist", channelIds: [channelId] },
      },
    });
    const otherLink = `https://staging.app.example.test/workspaces/${crypto.randomUUID()}/sessions/${crypto.randomUUID()}`;
    value.slack.reactionContexts.set(`${channelId}:${reactedTimestamp}`, {
      messages: [
        {
          ts: reactedTimestamp,
          user: value.ownerSlackUserId,
          text: `Why did <${otherLink}> stop?`,
        },
      ],
    });
    expect(
      (
        await postEvent(
          value.app,
          reactionEvent({
            teamId: value.teamId,
            eventId: `E_REACTION_OTHER_DEPLOYMENT_${crypto.randomUUID()}`,
            userId: value.ownerSlackUserId,
            channelId,
            timestamp: reactedTimestamp,
          }),
        )
      ).status,
    ).toBe(200);
    await drainAll(value.deps);
    const [session] = await shared!.admin<{ initial_model_context: string | null }[]>`
      select initial_model_context from sessions where workspace_id = ${value.owner.workspaceId}`;
    expect(session!.initial_model_context).toContain(
      `${otherLink} is on staging.app.example.test.`,
    );
    const [message] = await shared!.admin<{ model_context: string | null }[]>`
      select event.payload ->> 'modelContext' as model_context
      from session_events event
      where event.workspace_id = ${value.owner.workspaceId} and event.type = 'user.message'
      order by event.sequence asc
      limit 1`;
    expect(message!.model_context).toContain(
      "Tell the user the link is for staging.app.example.test, not app.example.test",
    );
  });

  test("an empty new-chat form starts a Slack task without repositories, whatever was used recently", async () => {
    if (!available) return;
    const value = await fixture({
      ownerPermissions: ["sessions:create", "sessions:read", "sessions:control", "github:use"],
    });
    await bindExampleGitHubInstallation(value.owner, value.owner.subjectId, [42]);
    const catalog = { calls: 0 };
    (value.deps as { githubAppApi?: ApiRouteDeps["githubAppApi"] }).githubAppApi = {
      getInstallation: async ({ installationId }) => ({
        installationId,
        accountId: 7100,
        accountLogin: "example-owner",
        accountType: "User",
        suspended: false,
      }),
      listRepositories: async () => {
        catalog.calls += 1;
        return [
          {
            id: 42,
            installationId: 71,
            fullName: "example-owner/project",
            name: "project",
            private: true,
            htmlUrl: "https://github.com/example-owner/project",
            cloneUrl: "https://github.com/example-owner/project.git",
            defaultBranch: "main",
            accountLogin: "example-owner",
            accountType: "User",
          },
        ];
      },
    };
    // The person worked on this repository in the app just now, but their
    // new-chat form is empty, as a new chat in the app would start.
    const ownerGrant = await getWorkspaceGrant(
      client.db,
      value.owner.subjectId,
      value.owner.workspaceId,
    );
    await seedRecentSession(value.deps, ownerGrant!, [appRepository(42, "project")], 0);
    await withWorkspaceSubjectRls(client.db, value.owner.workspaceId, value.owner.subjectId, (db) =>
      saveNewSessionDraftInTransaction(db, {
        accountId: value.owner.accountId,
        workspaceId: value.owner.workspaceId,
        subjectId: value.owner.subjectId,
        expectedRevision: 0,
        text: "",
        resources: [],
        tools: [],
        toolsProvided: false,
        model: value.deps.settings.openaiModel,
        reasoningEffort: "medium",
        latencyMode: "standard",
        options: {},
      }),
    );
    catalog.calls = 0;
    expect(
      (
        await postEvent(value.app, {
          teamId: value.teamId,
          eventId: `E_EMPTY_FORM_${crypto.randomUUID()}`,
          event: {
            type: "message",
            channel_type: "im",
            user: value.ownerSlackUserId,
            channel: "D_EMPTY_FORM",
            ts: "1764100000.000002",
            text: "Check the project build",
          },
        })
      ).status,
    ).toBe(200);
    await drainAll(value.deps);
    const [interaction] = await interactions(value.owner.workspaceId);
    expect(interaction?.session_id).toBeTruthy();
    const [session] = await shared!.admin<{ resources: unknown[] }[]>`
      select resources from sessions where id = ${interaction!.session_id}`;
    // Recent use no longer counts: no repositories, and GitHub is never asked.
    expect(session!.resources).toEqual([]);
    expect(catalog.calls).toBe(0);
  });

  test("a GitHub outage starts a Slack task without repositories instead of failing it", async () => {
    if (!available) return;
    const value = await fixture({
      ownerPermissions: ["sessions:create", "sessions:read", "sessions:control", "github:use"],
    });
    await bindExampleGitHubInstallation(value.owner, value.owner.subjectId, [42]);
    const catalog = { failing: false, calls: 0 };
    (value.deps as { githubAppApi?: ApiRouteDeps["githubAppApi"] }).githubAppApi = {
      getInstallation: async ({ installationId }) => ({
        installationId,
        accountId: 7100,
        accountLogin: "example-owner",
        accountType: "User",
        suspended: false,
      }),
      listRepositories: async () => {
        catalog.calls += 1;
        if (catalog.failing) throw new Error("GitHub is unavailable");
        return [];
      },
    };
    await withWorkspaceSubjectRls(client.db, value.owner.workspaceId, value.owner.subjectId, (db) =>
      saveNewSessionDraftInTransaction(db, {
        accountId: value.owner.accountId,
        workspaceId: value.owner.workspaceId,
        subjectId: value.owner.subjectId,
        expectedRevision: 0,
        text: "",
        resources: [appRepository(42, "project")],
        tools: [],
        toolsProvided: false,
        model: value.deps.settings.openaiModel,
        reasoningEffort: "medium",
        latencyMode: "standard",
        options: {},
      }),
    );
    catalog.failing = true;
    catalog.calls = 0;
    const errors: unknown[][] = [];
    const error = console.error;
    console.error = (...args: unknown[]) => {
      errors.push(args);
    };
    try {
      expect(
        (
          await postEvent(value.app, {
            teamId: value.teamId,
            eventId: `E_GITHUB_OUTAGE_${crypto.randomUUID()}`,
            event: {
              type: "message",
              channel_type: "im",
              user: value.ownerSlackUserId,
              channel: "D_GITHUB_OUTAGE",
              ts: "1764100000.000001",
              text: "Check the project build",
            },
          })
        ).status,
      ).toBe(200);
      await drainAll(value.deps);
    } finally {
      console.error = error;
    }
    const [interaction] = await interactions(value.owner.workspaceId);
    expect(interaction?.session_id).toBeTruthy();
    const [session] = await shared!.admin<{ resources: unknown[] }[]>`
      select resources from sessions where id = ${interaction!.session_id}`;
    expect(session!.resources).toEqual([]);
    // The form has a repository, so GitHub was asked, once, and failed.
    expect(catalog.calls).toBe(1);
    const acknowledgement = value.slack.posts.find(isStartMessage);
    expect(acknowledgement).toBeDefined();
    expect(acknowledgement!.text).not.toContain("Using connectors:");
    expect(
      errors.some((args) => args[0] === "[slack-interactions] workspace repositories unavailable"),
    ).toBe(true);
  });

  test("a Slack task freezes only the caller's own personal connection without listing connectors", async () => {
    if (!available) return;
    const value = await fixture();
    const { accountId, workspaceId } = value.owner;
    for (const subjectId of [value.owner.subjectId, value.otherSubjectId]) {
      await activeOrganizationMember(accountId, subjectId);
    }
    await upsertCapabilityCatalogItem(client.db, {
      accountId,
      workspaceId,
      id: "example-mail",
      kind: "mcp",
      source: "manual",
      name: "Example Mail",
      description: "Personal connector fixture",
      category: "integrations",
      tags: ["fixture"],
      endpointUrl: "https://mail.example.test/mcp",
      metadata: { mcpServerId: "example-mail" },
    });
    await enableCapabilityInstallation(client.db, {
      accountId,
      workspaceId,
      capabilityId: "example-mail",
      kind: "mcp",
      config: {
        connectionRef: {
          providerDomain: "mail.example.test",
          kind: "oauth2",
          subjectScope: "subject",
        },
      },
      metadata: { mcpConnectivity: { status: "ok" } },
    });
    const personalConnection = async (subjectId: string) =>
      await createConnection(client.db, {
        accountId,
        workspaceId,
        subjectId,
        providerDomain: "mail.example.test",
        kind: "oauth2",
        credentialEncrypted: "fixture-ciphertext",
        createdBySubjectId: subjectId,
      });
    // Another member connected their own mailbox; the caller has not.
    const others = await personalConnection(value.otherSubjectId);
    expect(others.authorityId).toBeTruthy();
    const startTask = async (channel: string, ts: string) => {
      expect(
        (
          await postEvent(value.app, {
            teamId: value.teamId,
            eventId: `E_PERSONAL_${crypto.randomUUID()}`,
            event: {
              type: "message",
              channel_type: "im",
              user: value.ownerSlackUserId,
              channel,
              ts,
              text: "Summarize my inbox",
            },
          })
        ).status,
      ).toBe(200);
      await drainAll(value.deps);
      const rows = await interactions(workspaceId);
      const sessionId = rows.at(-1)!.session_id;
      const [session] = await shared!.admin<{ tools: Array<{ id: string }> }[]>`
        select tools from sessions where id = ${sessionId}`;
      const [turn] = await shared!.admin<
        {
          personal_connection_delegations: Array<Record<string, unknown>>;
          mcp_account_bindings: Array<Record<string, unknown>> | null;
        }[]
      >`select personal_connection_delegations, mcp_account_bindings from session_turns
        where session_id = ${sessionId} order by position, created_at, id limit 1`;
      const [line] = await shared!.admin<{ session_defaults_line: string | null }[]>`
        select session_defaults_line from slack_interactions where id = ${rows.at(-1)!.id}`;
      return { tools: session!.tools, turn: turn!, line: line!.session_defaults_line };
    };

    const before = await startTask("D_PERSONAL_BEFORE", "1764200000.000001");
    // The connector is in the workspace policy, but nothing the caller holds
    // reaches it, and another member's mailbox never becomes theirs.
    expect(before.tools.map((tool) => tool.id)).toContain("example-mail");
    expect(before.turn.personal_connection_delegations).toEqual([]);
    expect(JSON.stringify(before.turn)).not.toContain(others.id);
    expect(before.line).toBeNull();

    const own = await personalConnection(value.owner.subjectId);
    const after = await startTask("D_PERSONAL_AFTER", "1764200000.000002");
    expect(after.turn.personal_connection_delegations).toEqual([
      expect.objectContaining({
        canonicalServerId: "example-mail",
        connectionId: own.id,
        ownerSubjectId: value.owner.subjectId,
      }),
    ]);
    expect(after.turn.mcp_account_bindings).toEqual([
      expect.objectContaining({ canonicalServerId: "example-mail", connectionId: own.id }),
    ]);
    expect(JSON.stringify(after.turn)).not.toContain(others.id);
    expect(after.line).toBeNull();
    expect(value.slack.posts.every((post) => !post.text.includes("Using connectors:"))).toBe(true);
  });

  test("a Slack task rides the workspace default Sandbox Environment without listing it", async () => {
    if (!available) return;
    const value = await fixture();
    const rig = await createRig(client.db, {
      accountId: value.owner.accountId,
      workspaceId: value.owner.workspaceId,
      name: "Build box",
      createdBy: value.owner.subjectId,
      initialVersion: { setupScript: "true", changelog: "fixture" },
    });
    await setWorkspaceDefaultRig(client.db, value.owner.workspaceId, rig.id);
    expect(
      (
        await postEvent(value.app, {
          teamId: value.teamId,
          eventId: `E_DEFAULT_ENVIRONMENT_${crypto.randomUUID()}`,
          event: {
            type: "message",
            channel_type: "im",
            user: value.ownerSlackUserId,
            channel: "D_DEFAULT_ENVIRONMENT",
            ts: "1764300000.000001",
            text: "Run the build",
          },
        })
      ).status,
    ).toBe(200);
    await drainAll(value.deps);
    const [interaction] = await interactions(value.owner.workspaceId);
    const [session] = await shared!.admin<
      { rig_id: string | null; rig_version_id: string | null }[]
    >`select rig_id, rig_version_id from sessions where id = ${interaction!.session_id}`;
    expect(session).toEqual({ rig_id: rig.id, rig_version_id: rig.activeVersion!.id });
    const acknowledgement = value.slack.posts.find(isStartMessage);
    expect(acknowledgement).toBeDefined();
    expect(acknowledgement!.text).not.toContain("Using connectors:");
  });

  test("a new task's first message is one linked sentence, a short hint, and a Stop button", async () => {
    if (!available) return;
    const value = await fixture();
    expect(
      (
        await postEvent(value.app, {
          teamId: value.teamId,
          eventId: `E_ACK_SHAPE_${crypto.randomUUID()}`,
          event: {
            type: "message",
            channel_type: "im",
            user: value.ownerSlackUserId,
            channel: "D_ACK_SHAPE",
            ts: "1762000000.000001",
            text: "Start a task and acknowledge it",
          },
        })
      ).status,
    ).toBe(200);
    await drainAll(value.deps);

    const [route] = await interactions(value.owner.workspaceId);
    const sessionUrl = `https://app.example.test/workspaces/${value.owner.workspaceId}/sessions/${route!.session_id}`;
    const ack = value.slack.posts.at(-1)!;
    const text = `<${sessionUrl}|Opengeni started this task>.\n\nFirst time here: reply in this thread to continue, or reply \`stop\` to stop. Run \`/opengeni info\` for more.`;
    expect(ack.text).toBe(text);
    const [stop] = await shared!.admin<{ id: string; message_operation_id: string }[]>`
      select id, message_operation_id from slack_interaction_action_handles
      where interaction_id = ${route!.id}`;
    expect(ack.clientMessageId).toBe(deterministicUuidForTest(`slack-ack:${route!.id}:start`));
    expect(stop!.message_operation_id).toBe(ack.clientMessageId);
    expect(ack.blocks).toEqual([
      { type: "section", text: { type: "mrkdwn", text } },
      {
        type: "actions",
        block_id: `opengeni_start_${ack.clientMessageId}`,
        elements: [
          {
            type: "button",
            action_id: "opengeni.session.pause",
            value: stop!.id,
            text: { type: "plain_text", text: "Stop", emoji: true },
            style: "danger",
          },
        ],
      },
    ]);
    // Frozen at bind, so every later render of this message is byte-identical.
    const [frozen] = await shared!.admin<{ start_message_line: string | null }[]>`
      select start_message_line from slack_interactions where id = ${route!.id}`;
    expect(frozen!.start_message_line).toBe(`<${sessionUrl}|Opengeni started this task>.`);
  });

  test("the first-task hint is claimed once per Slack identity per installation", async () => {
    if (!available) return;
    const value = await fixture({ linkOther: true });
    const start = async (userId: string, channel: string, ts: string) => {
      expect(
        (
          await postEvent(value.app, {
            teamId: value.teamId,
            eventId: `E_HINT_${crypto.randomUUID()}`,
            event: { type: "message", channel_type: "im", user: userId, channel, ts, text: "Task" },
          })
        ).status,
      ).toBe(200);
      await drainAll(value.deps);
      return value.slack.posts.at(-1)!.text;
    };

    const ownerFirst = await start(value.ownerSlackUserId, "D_HINT_OWNER", "1763000000.000001");
    expect(ownerFirst).toContain("First time here:");
    expect(ownerFirst).toContain("reply `stop` to stop");
    expect(ownerFirst).toContain("/opengeni info");

    // The same Slack identity in the same installation never sees it again.
    const ownerSecond = await start(value.ownerSlackUserId, "D_HINT_OWNER", "1763000000.000002");
    expect(ownerSecond).not.toContain("First time here:");

    // A different Slack identity still gets its own one-time hint.
    const otherFirst = await start(value.otherSlackUserId, "D_HINT_OTHER", "1763000000.000003");
    expect(otherFirst).toContain("First time here:");

    const claims = await shared!.admin<
      { slack_user_id: string; first_task_hint_interaction_id: string | null }[]
    >`
      select slack_user_id, first_task_hint_interaction_id
      from slack_bot_user_links
      where workspace_id = ${value.owner.workspaceId}
      order by slack_user_id`;
    expect(claims).toHaveLength(2);
    expect(claims.every((row) => row.first_task_hint_interaction_id !== null)).toBe(true);
    const routes = await interactions(value.owner.workspaceId);
    const claimed = new Set(claims.map((row) => row.first_task_hint_interaction_id));
    expect(claimed.size).toBe(2);
    for (const id of claimed) {
      expect(routes.some((route) => route.id === id)).toBe(true);
    }
  }, 60_000);

  test("an acknowledgement redelivered after the hint renders byte-identical text", async () => {
    if (!available) return;
    const value = await fixture();
    const channelId = "C_ACK_REPLAY";
    const mention = {
      teamId: value.teamId,
      eventId: `E_ACK_REPLAY_${crypto.randomUUID()}`,
      event: {
        type: "app_mention",
        user: value.ownerSlackUserId,
        channel: channelId,
        ts: "1766000000.000001",
        text: `<@${value.botUserId}> replay this acknowledgement`,
      },
    };
    expect((await postEvent(value.app, mention)).status).toBe(200);
    await drainAll(value.deps);
    const ack = value.slack.posts.at(-1)!;
    expect(ack.text).toContain("First time here:");
    expect(ack.text).not.toContain("Using connectors:");
    const [route] = await interactions(value.owner.workspaceId);
    const [frozen] = await shared!.admin<{ first_task_hint: boolean | null }[]>`
      select first_task_hint from slack_interactions where id = ${route!.id}`;
    expect(frozen!.first_task_hint).toBe(true);

    // Slack redelivers the same signed event. The acknowledgement is repaired
    // through the same fixed operation id, and `slack_bot_post_operations`
    // binds that id to a digest over the message text, so a re-render that
    // changed by one byte would be rejected as a conflict and churn the inbox
    // to its permanent close. Replaying the frozen decision keeps it identical.
    await shared!.admin`
      delete from slack_interaction_inbox
      where workspace_id = ${value.owner.workspaceId}
        and provider_event_id = ${mention.eventId}`;
    expect((await postEvent(value.app, mention)).status).toBe(200);
    await drainAll(value.deps);

    const [inbox] = await shared!.admin<{ status: string; last_error_code: string | null }[]>`
      select status, last_error_code
      from slack_interaction_inbox
      where workspace_id = ${value.owner.workspaceId}
        and provider_event_id = ${mention.eventId}`;
    expect(inbox).toEqual({ status: "processed", last_error_code: null });
    // A "completed" claim reuses the existing post; a "conflict" would have
    // thrown before any provider call and left the inbox retrying.
    const [ledger] = await shared!.admin<{ operations: number; status: string; digests: number }[]>`
      select count(*)::int as operations,
        min(status) as status,
        count(distinct request_digest)::int as digests
      from slack_bot_post_operations
      where workspace_id = ${value.owner.workspaceId}
        and target_id = ${channelId}`;
    expect(ledger).toEqual({ operations: 1, status: "completed", digests: 1 });
    expect(value.slack.posts.filter((post) => post.channel === channelId)).toHaveLength(1);
    expect(value.slack.posts.at(-1)!.text).toBe(ack.text);

    // Proof that the repair really re-renders and that a differing render is
    // fatal, which is exactly what the frozen fact prevents: clear only the
    // frozen decision and hand this identity's claim to some other interaction,
    // then redeliver. The acknowledgement now renders without the hint and the
    // digest-bound ledger rejects it, leaving the inbox retrying toward its
    // permanent close.
    await shared!.admin`
      update slack_interactions set first_task_hint = null where id = ${route!.id}`;
    await shared!.admin`
      update slack_bot_user_links
      set first_task_hint_interaction_id = ${crypto.randomUUID()}
      where workspace_id = ${value.owner.workspaceId}
        and slack_user_id = ${value.ownerSlackUserId}`;
    await shared!.admin`
      delete from slack_interaction_inbox
      where workspace_id = ${value.owner.workspaceId}
        and provider_event_id = ${mention.eventId}`;
    expect((await postEvent(value.app, mention)).status).toBe(200);
    await drainAll(value.deps);
    const [conflicted] = await shared!.admin<{ status: string; last_error_code: string | null }[]>`
      select status, last_error_code
      from slack_interaction_inbox
      where workspace_id = ${value.owner.workspaceId}
        and provider_event_id = ${mention.eventId}`;
    expect(conflicted!.status).toBe("pending");
    expect(conflicted!.last_error_code).not.toBeNull();
    expect(value.slack.posts.filter((post) => post.channel === channelId)).toHaveLength(1);

    // Undo the deliberate corruption. `claim_slack_interaction_inbox` claims the
    // next due row with no workspace or account scope and this file shares one
    // database, so a row left pending with a future `retry_at` would later be
    // claimed by an unrelated test's drain and burn its iterations. Restoring
    // the frozen fact and the identity claim also puts the render back in
    // agreement with the completed post operation's digest.
    await shared!.admin`
      delete from slack_interaction_inbox
      where workspace_id = ${value.owner.workspaceId}
        and provider_event_id = ${mention.eventId}`;
    await shared!.admin`
      update slack_interactions set first_task_hint = true where id = ${route!.id}`;
    await shared!.admin`
      update slack_bot_user_links
      set first_task_hint_interaction_id = ${route!.id}
      where workspace_id = ${value.owner.workspaceId}
        and slack_user_id = ${value.ownerSlackUserId}`;
    const [residue] = await shared!.admin<{ unsettled: number }[]>`
      select count(*)::int as unsettled
      from slack_interaction_inbox
      where workspace_id = ${value.owner.workspaceId}
        and status <> 'processed'`;
    expect(residue!.unsettled).toBe(0);
  }, 60_000);

  test("a transient hint-resolution failure never binds a hint-less acknowledgement", async () => {
    if (!available) return;
    const value = await fixture();
    const channelId = "C_ACK_CLAIM_FAIL";
    const mention = {
      teamId: value.teamId,
      eventId: `E_ACK_CLAIM_FAIL_${crypto.randomUUID()}`,
      event: {
        type: "app_mention",
        user: value.ownerSlackUserId,
        channel: channelId,
        ts: "1767000000.000001",
        text: `<@${value.botUserId}> fail the hint claim once`,
      },
    };
    // Injects a transient database failure into the exact statement that
    // freezes the hint decision, the way a deadlock or a lost connection would.
    await shared!.admin`
      create or replace function opengeni_test_fail_hint_claim() returns trigger as $$
      begin
        raise exception 'injected first-task hint claim failure';
      end
      $$ language plpgsql`;
    await shared!.admin`
      create trigger opengeni_test_fail_hint_claim
      before update on slack_bot_user_links
      for each row
      when (new.first_task_hint_interaction_id is distinct from old.first_task_hint_interaction_id)
      execute function opengeni_test_fail_hint_claim()`;
    try {
      expect((await postEvent(value.app, mention)).status).toBe(200);
      await drainAll(value.deps);
      // Resolution happens before the provider post, so nothing was posted and
      // no ledger row exists to be bound to a hint-less digest.
      expect(value.slack.posts.filter((post) => post.channel === channelId)).toHaveLength(0);
      const [failed] = await shared!.admin<
        { status: string; attempt_count: number; last_error_code: string | null }[]
      >`
        select status, attempt_count, last_error_code
        from slack_interaction_inbox
        where workspace_id = ${value.owner.workspaceId}
          and provider_event_id = ${mention.eventId}`;
      expect(failed!.status).toBe("pending");
      expect(failed!.attempt_count).toBe(1);
      expect(failed!.last_error_code).not.toBeNull();
      const [unresolved] = await shared!.admin<{ first_task_hint: boolean | null }[]>`
        select first_task_hint from slack_interactions
        where workspace_id = ${value.owner.workspaceId}`;
      expect(unresolved!.first_task_hint).toBeNull();
    } finally {
      await shared!.admin`drop trigger opengeni_test_fail_hint_claim on slack_bot_user_links`;
      await shared!.admin`drop function opengeni_test_fail_hint_claim()`;
    }

    await shared!.admin`
      update slack_interaction_inbox
      set retry_at = null, claim_holder_id = null, claim_expires_at = null
      where workspace_id = ${value.owner.workspaceId}
        and provider_event_id = ${mention.eventId}`;
    await drainAll(value.deps);

    const posted = value.slack.posts.filter((post) => post.channel === channelId);
    expect(posted).toHaveLength(1);
    expect(posted[0]!.text).toContain("First time here:");
    const [ledger] = await shared!.admin<{ operations: number; status: string }[]>`
      select count(*)::int as operations, min(status) as status
      from slack_bot_post_operations
      where workspace_id = ${value.owner.workspaceId}
        and target_id = ${channelId}`;
    expect(ledger).toEqual({ operations: 1, status: "completed" });
    const [settled] = await shared!.admin<{ status: string; last_error_code: string | null }[]>`
      select status, last_error_code
      from slack_interaction_inbox
      where workspace_id = ${value.owner.workspaceId}
        and provider_event_id = ${mention.eventId}`;
    expect(settled).toEqual({ status: "processed", last_error_code: null });
  }, 60_000);

  test("pressing an old Status on the acknowledgement preserves the one-time hint", async () => {
    if (!available) return;
    const value = await fixture();
    const channelId = "D_HINT_STATUS";
    const rootTimestamp = "1768000000.000001";
    const { ack: acknowledgement } = await startLegacyDmTask(value, {
      channelId,
      rootTimestamp,
      text: "Start a task and then press Status",
    });
    expect(acknowledgement.text).toContain("First time here:");

    // Select the handle by the exact message it was rendered on. The Slack post
    // ledger stores the operation id as the client message id, so a post's
    // `clientMessageId` is precisely the `message_operation_id` its buttons
    // carry; ordering by recency would silently press the wrong card.
    const pressStatus = async (post: SlackPost, actionTs: string) => {
      const [handle] = await shared!.admin<{ id: string }[]>`
        select id
        from slack_interaction_action_handles
        where workspace_id = ${value.owner.workspaceId}
          and action_kind = 'session_status'
          and status = 'pending'
          and message_operation_id = ${post.clientMessageId}::uuid`;
      expect(handle?.id).toBeTruthy();
      expect(
        (
          await value.app.request(
            signedRequest(
              "/v1/integrations/slack/interactions",
              new URLSearchParams({
                payload: JSON.stringify({
                  type: "block_actions",
                  team: { id: value.teamId },
                  user: { id: value.ownerSlackUserId },
                  channel: { id: channelId },
                  message: { ts: post.timestamp, thread_ts: rootTimestamp },
                  actions: [
                    {
                      action_id: "opengeni.session.status",
                      action_ts: actionTs,
                      value: handle!.id,
                    },
                  ],
                }),
              }).toString(),
              "application/x-www-form-urlencoded",
            ),
          )
        ).status,
      ).toBe(200);
      await drainAll(value.deps);
    };

    // The click replaces the acknowledgement in place. Without the carry the
    // only copy of the hint this Slack identity ever sees would be destroyed by
    // the very button the hint invites them to press.
    await pressStatus(acknowledgement, "1768000000.000002");
    expect(acknowledgement.text).toContain("Opengeni task status:");
    expect(acknowledgement.text).toContain("First time here:");
    expect(acknowledgement.text).not.toContain("Using connectors:");

    // The control card posted afterwards is not the acknowledgement, so the
    // hint still appears exactly once.
    const controlCard = value.slack.posts.at(-1)!;
    expect(controlCard.text).toContain("Opengeni task controls");
    expect(controlCard.text).not.toContain("First time here:");
    await pressStatus(controlCard, "1768000000.000003");
    expect(controlCard.text).toContain("Opengeni task status:");
    expect(controlCard.text).not.toContain("First time here:");
    expect(controlCard.text).not.toContain("Using connectors:");
  }, 60_000);

  test("a `stop` thread reply still pauses the mapped session", async () => {
    if (!available) return;
    const value = await fixture();
    expect(
      (
        await postEvent(value.app, {
          teamId: value.teamId,
          eventId: `E_STOP_START_${crypto.randomUUID()}`,
          event: {
            type: "message",
            channel_type: "im",
            user: value.ownerSlackUserId,
            channel: "D_STOP",
            ts: "1764000000.000001",
            text: "Start a task that will be stopped by keyword",
          },
        })
      ).status,
    ).toBe(200);
    await drainAll(value.deps);
    const [route] = await interactions(value.owner.workspaceId);
    const first = value.slack.posts.at(-1)!;
    const stop = await pendingHandle(first, "session_pause");

    expect(
      (
        await postEvent(value.app, {
          teamId: value.teamId,
          eventId: `E_STOP_REPLY_${crypto.randomUUID()}`,
          event: {
            type: "message",
            user: value.ownerSlackUserId,
            channel: "D_STOP",
            ts: "1764000000.000002",
            thread_ts: "1764000000.000001",
            text: " STOP ",
          },
        })
      ).status,
    ).toBe(200);
    await drainAll(value.deps);

    const paused = await shared!.admin<{ count: number }[]>`
      select count(*)::int as count
      from session_events
      where workspace_id = ${value.owner.workspaceId}
        and session_id = ${route!.session_id}
        and type = 'session.control.paused'`;
    expect(paused[0]!.count).toBe(1);
    // The keyword never becomes a user message on the session.
    const messages = await shared!.admin<{ count: number }[]>`
      select count(*)::int as count
      from session_events
      where workspace_id = ${value.owner.workspaceId}
        and session_id = ${route!.session_id}
        and type = 'user.message'`;
    expect(messages[0]!.count).toBe(1);
    // The first message says so the same way the Stop button does: it now
    // offers Resume, and nothing new is posted.
    expect(value.slack.posts).toHaveLength(1);
    expect(first.text.split("\n")[1]).toBe("Stopped.");
    const resume = await pendingHandle(first, "session_resume");
    expect(JSON.stringify(first.blocks)).toContain(resume);
    const [pressed] = await shared!.admin<{ status: string; result: string | null }[]>`
      select status, result from slack_interaction_action_handles where id = ${stop}::uuid`;
    expect(pressed).toEqual({ status: "completed", result: "paused" });
    await pressSlackButton(value, {
      post: first,
      rootTimestamp: "1764000000.000001",
      actionId: "opengeni.session.resume",
      handleId: resume,
      actionTs: "1764000000.000003",
    });
    const resumed = await shared!.admin<{ count: number }[]>`
      select count(*)::int as count from session_events
      where workspace_id = ${value.owner.workspaceId}
        and session_id = ${route!.session_id}
        and type = 'session.control.resumed'`;
    expect(resumed[0]!.count).toBe(1);
    expect(first.text).not.toContain("Stopped.");
  });

  test("an old Status card carries Make recurring only for a requester with schedule authority", async () => {
    if (!available) return;
    const value = await fixture({
      ownerPermissions: [
        "sessions:create",
        "sessions:read",
        "sessions:control",
        "scheduled_tasks:manage",
      ],
    });
    const channelId = "D_STATUS_RECURRING";
    const rootTimestamp = "1765000000.000001";
    // Only interactions bound before compact messages have a Status button.
    const { ack: acknowledgement } = await startLegacyDmTask(value, {
      channelId,
      rootTimestamp,
      text: "Start a task whose Status card offers recurrence",
    });
    expect(acknowledgement.text).not.toContain("Make recurring");
    const [statusHandle] = await shared!.admin<{ id: string }[]>`
      select id
      from slack_interaction_action_handles
      where workspace_id = ${value.owner.workspaceId}
        and action_kind = 'session_status'
        and status = 'pending'`;
    expect(
      (
        await value.app.request(
          signedRequest(
            "/v1/integrations/slack/interactions",
            new URLSearchParams({
              payload: JSON.stringify({
                type: "block_actions",
                team: { id: value.teamId },
                user: { id: value.ownerSlackUserId },
                channel: { id: channelId },
                message: { ts: acknowledgement.timestamp, thread_ts: rootTimestamp },
                actions: [
                  {
                    action_id: "opengeni.session.status",
                    action_ts: "1765000000.000002",
                    value: statusHandle!.id,
                  },
                ],
              }),
            }).toString(),
            "application/x-www-form-urlencoded",
          ),
        )
      ).status,
    ).toBe(200);
    await drainAll(value.deps);

    const [route] = await interactions(value.owner.workspaceId);
    expect(acknowledgement.text).toContain("Opengeni task status:");
    expect(acknowledgement.text).toContain(
      `<https://app.example.test/workspaces/${value.owner.workspaceId}/automations?sourceSessionId=${route!.session_id}|Make recurring>`,
    );
  }, 60_000);

  test("`/opengeni info` answers ephemerally without creating a session", async () => {
    if (!available) return;
    const value = await fixture();
    const response = await value.app.request(
      signedRequest(
        "/v1/integrations/slack/commands",
        new URLSearchParams({
          command: "/opengeni",
          team_id: value.teamId,
          user_id: value.ownerSlackUserId,
          channel_id: "C_INFO",
          trigger_id: `info-${crypto.randomUUID()}`,
          text: " Info ",
        }).toString(),
        "application/x-www-form-urlencoded",
      ),
    );
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      response_type: string;
      text: string;
      unfurl_links: boolean;
      blocks: Array<{ type: string }>;
    };
    expect(body.response_type).toBe("ephemeral");
    expect(body.unfurl_links).toBe(false);
    expect(body.blocks.map((block) => block.type)).toEqual(["section"]);
    expect(body.text).toContain("*Continue a task:* mention @Opengeni in its Slack thread.");
    expect(body.text).toContain("In a direct message with Opengeni, any reply in the thread");
    expect(body.text).toContain("reply `stop` in its thread");
    expect(body.text).toContain("*Start a new task:*");
    expect(body.text).toContain("send a new top-level direct message");
    expect(body.text).toContain("*Where work lands:* the *Slack interactions* workspace");
    expect(body.text).toContain(
      `<https://app.example.test/workspaces/${value.owner.workspaceId}|open Opengeni>`,
    );
    expect(body.text).toContain("press *Stop* on its first message");
    expect(body.text).not.toContain("*Status*");
    // No schedule authority in this fixture, so scheduling is not advertised.
    expect(body.text).not.toContain("Make recurring");
    expect(body.text).not.toContain("on a schedule");

    // The card is a projection, not work: nothing was accepted or posted.
    expect(await interactions(value.owner.workspaceId)).toHaveLength(0);
    const [inbox] = await shared!.admin<{ count: number }[]>`
      select count(*)::int as count
      from slack_interaction_inbox
      where workspace_id = ${value.owner.workspaceId}`;
    expect(inbox!.count).toBe(0);
    const [sessions] = await shared!.admin<{ count: number }[]>`
      select count(*)::int as count from sessions where workspace_id = ${value.owner.workspaceId}`;
    expect(sessions!.count).toBe(0);
    expect(value.slack.posts).toHaveLength(0);

    const withSchedules = await fixture({
      ownerPermissions: [
        "sessions:create",
        "sessions:read",
        "sessions:control",
        "scheduled_tasks:manage",
      ],
    });
    const scheduled = await withSchedules.app.request(
      signedRequest(
        "/v1/integrations/slack/commands",
        new URLSearchParams({
          command: "/opengeni",
          team_id: withSchedules.teamId,
          user_id: withSchedules.ownerSlackUserId,
          channel_id: "C_INFO",
          trigger_id: `info-${crypto.randomUUID()}`,
          text: "info",
        }).toString(),
        "application/x-www-form-urlencoded",
      ),
    );
    const scheduledBody = (await scheduled.json()) as { text: string };
    // New Slack tasks get the scheduling tool by default, and this requester
    // may use it, so both routes are named. No Status button is.
    expect(scheduledBody.text).toContain(
      `• *Repeat a task on a schedule:* ask Opengeni in its thread, or open <https://app.example.test/workspaces/${withSchedules.owner.workspaceId}/automations|Automations>.`,
    );
    expect(scheduledBody.text).not.toContain("Make recurring");

    // A workspace whose default tools leave scheduling out only links to it.
    await shared!.admin`
      update workspaces
      set settings = jsonb_set(
        coalesce(settings, '{}'::jsonb),
        '{sessionToolDefaults}',
        ${shared!.admin.json({ firstPartyMcpTools: ["sessions_list"] })}::jsonb
      )
      where id = ${withSchedules.owner.workspaceId}`;
    const withoutTool = await withSchedules.app.request(
      signedRequest(
        "/v1/integrations/slack/commands",
        new URLSearchParams({
          command: "/opengeni",
          team_id: withSchedules.teamId,
          user_id: withSchedules.ownerSlackUserId,
          channel_id: "C_INFO",
          trigger_id: `info-${crypto.randomUUID()}`,
          text: "info",
        }).toString(),
        "application/x-www-form-urlencoded",
      ),
    );
    const withoutToolBody = (await withoutTool.json()) as { text: string };
    expect(withoutToolBody.text).toContain(
      `• *Repeat a task on a schedule:* open <https://app.example.test/workspaces/${withSchedules.owner.workspaceId}/automations|Automations>.`,
    );
    expect(withoutToolBody.text).not.toContain("ask Opengeni in its thread");
  }, 60_000);

  test("`/opengeni info` lists only what the caller's grants authorize", async () => {
    if (!available) return;
    // `sessions:read` alone reaches the card, but authorizes none of its verbs.
    const readOnly = await fixture({ ownerPermissions: ["sessions:read"] });
    const response = await readOnly.app.request(
      signedRequest(
        "/v1/integrations/slack/commands",
        new URLSearchParams({
          command: "/opengeni",
          team_id: readOnly.teamId,
          user_id: readOnly.ownerSlackUserId,
          channel_id: "C_INFO_SCOPED",
          trigger_id: `info-${crypto.randomUUID()}`,
          text: "info",
        }).toString(),
        "application/x-www-form-urlencoded",
      ),
    );
    expect(response.status).toBe(200);
    const body = (await response.json()) as { text: string };
    expect(body.text).not.toContain("*Continue a task:*");
    expect(body.text).not.toContain("*Stop a task:*");
    expect(body.text).not.toContain("*Start a new task:*");
    expect(body.text).not.toContain("*Make a result recurring:*");
    expect(body.text).toContain("*Where work lands:* the *Slack interactions* workspace");

    // Creating without controlling lists only the start line.
    const createOnly = await fixture({ ownerPermissions: ["sessions:read", "sessions:create"] });
    const createOnlyResponse = await createOnly.app.request(
      signedRequest(
        "/v1/integrations/slack/commands",
        new URLSearchParams({
          command: "/opengeni",
          team_id: createOnly.teamId,
          user_id: createOnly.ownerSlackUserId,
          channel_id: "C_INFO_SCOPED",
          trigger_id: `info-${crypto.randomUUID()}`,
          text: "info",
        }).toString(),
        "application/x-www-form-urlencoded",
      ),
    );
    const createOnlyBody = (await createOnlyResponse.json()) as { text: string };
    expect(createOnlyBody.text).toContain("*Start a new task:*");
    expect(createOnlyBody.text).not.toContain("*Continue a task:*");
    expect(createOnlyBody.text).not.toContain("*Stop a task:*");
  }, 60_000);

  test("`/opengeni info` fails closed for an unlinked or access-revoked Slack identity", async () => {
    if (!available) return;
    const value = await fixture();
    const infoRequest = async (userId: string) =>
      await value.app.request(
        signedRequest(
          "/v1/integrations/slack/commands",
          new URLSearchParams({
            command: "/opengeni",
            team_id: value.teamId,
            user_id: userId,
            channel_id: "C_INFO_CLOSED",
            trigger_id: `info-${crypto.randomUUID()}`,
            text: "info",
          }).toString(),
          "application/x-www-form-urlencoded",
        ),
      );

    const unlinked = await infoRequest(`U_UNLINKED_${crypto.randomUUID()}`);
    expect(unlinked.status).toBe(200);
    const unlinkedBody = (await unlinked.json()) as { response_type: string; text: string };
    expect(unlinkedBody.response_type).toBe("ephemeral");
    expect(unlinkedBody.text).toContain("Link your Slack identity to Opengeni");
    expect(unlinkedBody.text).toContain("No session was created.");
    // No workspace-identifying text before the identity link is proven.
    expect(unlinkedBody.text).not.toContain("Slack interactions");
    expect(unlinkedBody.text).not.toContain("Where work lands");

    // A linked identity whose Opengeni subject holds no live workspace grant
    // is told to request access, never given workspace-identifying text.
    const revokedSlackUserId = `U_REVOKED_${crypto.randomUUID()}`;
    await saveSlackBotUserLink(client.db, {
      accountId: value.owner.accountId,
      workspaceId: value.owner.workspaceId,
      connectionId: value.connectionId,
      slackTeamId: value.teamId,
      slackUserId: revokedSlackUserId,
      subjectId: `user:revoked-${crypto.randomUUID()}`,
      linkedBySubjectId: value.owner.subjectId,
    });
    const revoked = await infoRequest(revokedSlackUserId);
    expect(revoked.status).toBe(200);
    const revokedBody = (await revoked.json()) as { text: string };
    expect(revokedBody.text).toContain("does not currently have access to this Opengeni workspace");
    expect(revokedBody.text).not.toContain("Slack interactions");
    expect(await interactions(value.owner.workspaceId)).toHaveLength(0);
    expect(value.slack.posts).toHaveLength(0);
  }, 60_000);

  test("slash commands and explicit message shortcuts each create one durable session surface", async () => {
    if (!available) return;
    const configuredCommand = "/opengeni-staging";
    const value = await fixture({ slackCommand: configuredCommand });
    const command = new URLSearchParams({
      command: configuredCommand,
      team_id: value.teamId,
      user_id: value.ownerSlackUserId,
      channel_id: "C_COMMAND",
      trigger_id: `command-${crypto.randomUUID()}`,
      text: "Start from the configured command",
    }).toString();
    const commandResponse = await value.app.request(
      signedRequest(
        "/v1/integrations/slack/commands",
        command,
        "application/x-www-form-urlencoded",
      ),
    );
    expect(commandResponse.status).toBe(200);
    expect(await commandResponse.text()).toContain("accepted this task");
    await drainAll(value.deps);
    const commandAck = value.slack.posts.at(-1)!;
    expect(commandAck).toMatchObject({
      channel: "C_COMMAND",
      threadTimestamp: null,
    });

    const shortcutPayload = JSON.stringify({
      type: "message_action",
      trigger_id: `shortcut-${crypto.randomUUID()}`,
      team: { id: value.teamId },
      user: { id: value.ownerSlackUserId },
      channel: { id: "C_SHORTCUT" },
      message: {
        ts: "1725000000.000001",
        text: "Explicitly send this channel message to Opengeni",
      },
    });
    const shortcut = new URLSearchParams({
      payload: shortcutPayload,
    }).toString();
    const shortcutResponse = await value.app.request(
      signedRequest(
        "/v1/integrations/slack/interactions",
        shortcut,
        "application/x-www-form-urlencoded",
      ),
    );
    expect(shortcutResponse.status).toBe(200);
    await drainAll(value.deps);

    const routes = await interactions(value.owner.workspaceId);
    expect(routes).toHaveLength(2);
    expect(routes).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          route_key: `C_COMMAND:${commandAck.timestamp}`,
          slack_thread_ts: commandAck.timestamp,
          visibility: "workspace",
        }),
        expect.objectContaining({
          route_key: "C_SHORTCUT:1725000000.000001",
          slack_thread_ts: "1725000000.000001",
          visibility: "workspace",
        }),
      ]),
    );
    expect(new Set(routes.map((route) => route.session_id)).size).toBe(2);

    const transientChannel = "C_TRANSIENT_PREFLIGHT";
    value.slack.channelAccessFailures.set(transientChannel, {
      status: 429,
      retryAfterSeconds: 30,
    });
    const transientTriggerId = `transient-command-${crypto.randomUUID()}`;
    const transientCommand = new URLSearchParams({
      command: configuredCommand,
      team_id: value.teamId,
      user_id: value.ownerSlackUserId,
      channel_id: transientChannel,
      trigger_id: transientTriggerId,
      text: "Preserve this task through a transient Slack preflight",
    }).toString();
    const transientResponse = await value.app.request(
      signedRequest(
        "/v1/integrations/slack/commands",
        transientCommand,
        "application/x-www-form-urlencoded",
      ),
    );
    expect(transientResponse.status).toBe(200);
    expect(await transientResponse.text()).toContain("accepted this task");
    expect(await interactions(value.owner.workspaceId)).toHaveLength(2);
    const [pendingTransient] = await shared!.admin<
      { status: string; attempt_count: number; retry_at: Date | null }[]
    >`
      select status, attempt_count, retry_at
      from slack_interaction_inbox
      where workspace_id = ${value.owner.workspaceId}
        and provider_event_id = ${`command:${transientTriggerId}`}`;
    expect(pendingTransient).toMatchObject({
      status: "pending",
      attempt_count: 0,
      retry_at: null,
    });
    value.slack.channelAccessFailures.delete(transientChannel);
    await expireSlackProviderCooldown(value, "conversations.info");
    await drainAll(value.deps);
    expect(await interactions(value.owner.workspaceId)).toHaveLength(3);

    for (const [channelId, failure] of [
      ["C_INVALID_AUTH", { error: "invalid_auth" }],
      ["C_HTTP_403", { status: 403 }],
    ] as const) {
      value.slack.channelAccessFailures.set(channelId, failure);
      const triggerId = `permanent-${crypto.randomUUID()}`;
      const permanentCommand = new URLSearchParams({
        command: configuredCommand,
        team_id: value.teamId,
        user_id: value.ownerSlackUserId,
        channel_id: channelId,
        trigger_id: triggerId,
        text: "Reject permanent preflight failure",
      }).toString();
      const permanentResponse = await value.app.request(
        signedRequest(
          "/v1/integrations/slack/commands",
          permanentCommand,
          "application/x-www-form-urlencoded",
        ),
      );
      expect(permanentResponse.status).not.toBe(200);
      const inbox = await shared!.admin<{ count: number }[]>`
        select count(*)::int as count
        from slack_interaction_inbox
        where workspace_id = ${value.owner.workspaceId}
          and provider_event_id = ${`command:${triggerId}`}`;
      expect(inbox[0]!.count).toBe(0);
    }
  });

  test("human-DM shortcuts stay owner-private and continue in the invoking user's bot DM", async () => {
    if (!available) return;
    const sourceDm = "D_HUMAN_TO_HUMAN";
    const value = await fixture({
      deniedChannels: [sourceDm],
      linkOther: true,
    });
    const shortcut = async (slackUserId: string, triggerId: string) => {
      const payload = JSON.stringify({
        type: "message_action",
        trigger_id: triggerId,
        team: { id: value.teamId },
        user: { id: slackUserId },
        channel: { id: sourceDm },
        message: {
          ts: "1725000000.000001",
          text: "Explicitly send this human DM message to Opengeni",
        },
      });
      return await value.app.request(
        signedRequest(
          "/v1/integrations/slack/interactions",
          new URLSearchParams({ payload }).toString(),
          "application/x-www-form-urlencoded",
        ),
      );
    };

    const ownerTriggerId = `shortcut-owner-${crypto.randomUUID()}`;
    expect((await shortcut(value.ownerSlackUserId, ownerTriggerId)).status).toBe(200);
    await drainAll(value.deps);

    const ownerAck = value.slack.posts.at(-1)!;
    expect(ownerAck).toMatchObject({
      channel: `D_${value.ownerSlackUserId}`,
      threadTimestamp: null,
    });
    expect(ownerAck.text).toMatch(
      /^<https:\/\/app\.example\.test\/workspaces\/[^|]+\|Opengeni started a private task> from the selected DM message\. The source DM was not opened to the bot or made workspace-visible\./u,
    );
    expect(
      value.slack.calls.some(
        (call) => call.method === "conversations.info" && call.channel === sourceDm,
      ),
    ).toBe(false);

    let routes = await interactions(value.owner.workspaceId);
    expect(routes).toHaveLength(1);
    expect(routes[0]).toMatchObject({
      route_key: `${ownerAck.channel}:${ownerAck.timestamp}`,
      slack_thread_ts: ownerAck.timestamp,
      visibility: "private",
    });

    // Reclaiming the exact durable event after acknowledgement reuses the same
    // session and post operation rather than recreating work after a crash.
    await shared!.admin`
      update slack_interaction_inbox
      set status = 'pending',
          claim_holder_id = null,
          claim_expires_at = null,
          retry_at = null,
          processed_at = null,
          updated_at = now()
      where workspace_id = ${value.owner.workspaceId}
        and provider_event_id = ${`shortcut:${ownerTriggerId}`}`;
    await drainAll(value.deps);
    expect(await interactions(value.owner.workspaceId)).toHaveLength(1);
    expect(value.slack.posts).toHaveLength(1);

    expect(
      (
        await postEvent(value.app, {
          teamId: value.teamId,
          eventId: `E_SHORTCUT_BOT_DM_REPLY_${crypto.randomUUID()}`,
          event: {
            type: "message",
            user: value.ownerSlackUserId,
            channel: ownerAck.channel,
            ts: "1725000000.000003",
            thread_ts: ownerAck.timestamp,
            text: "Continue the private shortcut task",
          },
        })
      ).status,
    ).toBe(200);
    await drainAll(value.deps);
    const [ownerMessages] = await shared!.admin<{ count: number }[]>`
      select count(*)::int as count
      from session_events
      where workspace_id = ${value.owner.workspaceId}
        and session_id = ${routes[0]!.session_id}
        and type = 'user.message'`;
    expect(ownerMessages!.count).toBe(2);

    // The same human-to-human DM may contain multiple linked workspace users.
    // Each explicit invocation receives a distinct private bot-DM route.
    expect(
      (await shortcut(value.otherSlackUserId, `shortcut-other-${crypto.randomUUID()}`)).status,
    ).toBe(200);
    await drainAll(value.deps);
    routes = await interactions(value.owner.workspaceId);
    expect(routes).toHaveLength(2);
    expect(routes.every((route) => route.visibility === "private")).toBe(true);
    expect(new Set(routes.map((route) => route.session_id)).size).toBe(2);
    expect(new Set(routes.map((route) => route.route_key)).size).toBe(2);
    expect(value.slack.posts.at(-1)?.channel).toBe(`D_${value.otherSlackUserId}`);

    const [persistence] = await shared!.admin<{ documents: number; memories: number }[]>`
      select
        (select count(*)::int from documents where workspace_id = ${value.owner.workspaceId}) as documents,
        (select count(*)::int from knowledge_memories where workspace_id = ${value.owner.workspaceId}) as memories`;
    expect(persistence).toEqual({ documents: 0, memories: 0 });
  });

  test("a reused human-DM shortcut route repairs a later durable session after bind failure", async () => {
    if (!available) return;
    const sourceDm = "D_REUSED_HUMAN_TO_HUMAN";
    const value = await fixture({
      deniedChannels: [sourceDm],
      linkOther: true,
    });
    const shortcut = async (triggerId: string) => {
      const payload = JSON.stringify({
        type: "message_action",
        trigger_id: triggerId,
        team: { id: value.teamId },
        user: { id: value.ownerSlackUserId },
        channel: { id: sourceDm },
        message: {
          ts: "1726000000.000001",
          text: "Recover this explicitly selected human DM message",
        },
      });
      return await value.app.request(
        signedRequest(
          "/v1/integrations/slack/interactions",
          new URLSearchParams({ payload }).toString(),
          "application/x-www-form-urlencoded",
        ),
      );
    };

    const firstTriggerId = `shortcut-failed-${crypto.randomUUID()}`;
    expect((await shortcut(firstTriggerId)).status).toBe(200);
    const firstFailureSuffix = crypto.randomUUID().replaceAll("-", "");
    const firstFailureFunction = `og_test_slack_first_session_failure_${firstFailureSuffix}`;
    const firstFailureTrigger = `og_test_slack_first_session_failure_${firstFailureSuffix}`;
    await shared!.admin.unsafe(`
      create function ${firstFailureFunction}() returns trigger language plpgsql as $$
      begin
        if new.workspace_id = '${value.owner.workspaceId}'::uuid then
          raise exception 'fixture first Slack shortcut session failure';
        end if;
        return new;
      end;
      $$;
      create trigger ${firstFailureTrigger}
        before insert on sessions
        for each row execute function ${firstFailureFunction}();
    `);
    try {
      expect(await drainSlackInteractionsOnce(value.deps)).toBe(true);
    } finally {
      await shared!.admin.unsafe(`
        drop trigger if exists ${firstFailureTrigger} on sessions;
        drop function if exists ${firstFailureFunction}();
      `);
    }

    const [failedCreator] = await shared!.admin<
      {
        interaction_id: string;
        session_reservation_id: string;
        session_id: string | null;
        triggering_provider_event_id: string;
        inbox_id: string;
        inbox_status: string;
      }[]
    >`
      select interaction.id as interaction_id,
        interaction.session_reservation_id,
        interaction.session_id,
        interaction.triggering_provider_event_id,
        inbox.id as inbox_id,
        inbox.status as inbox_status
      from slack_interactions interaction
      join slack_interaction_inbox inbox
        on inbox.workspace_id = interaction.workspace_id
        and inbox.connection_id = interaction.connection_id
        and inbox.provider_event_id = ${`shortcut:${firstTriggerId}`}
      where interaction.workspace_id = ${value.owner.workspaceId}`;
    if (!failedCreator) throw new Error("expected the failed shortcut creator route");
    const interactionId = failedCreator.interaction_id;
    const sessionReservationId = failedCreator.session_reservation_id;
    const firstInboxId = failedCreator.inbox_id;
    expect(typeof interactionId).toBe("string");
    expect(typeof sessionReservationId).toBe("string");
    expect(typeof firstInboxId).toBe("string");
    expect(failedCreator).toEqual({
      interaction_id: interactionId,
      session_reservation_id: sessionReservationId,
      session_id: null,
      triggering_provider_event_id: `shortcut:${firstTriggerId}`,
      inbox_id: firstInboxId,
      inbox_status: "pending",
    });
    expect(value.slack.posts).toHaveLength(0);
    await shared!.admin`
      update slack_interaction_inbox
      set status = 'failed', claim_holder_id = null, claim_expires_at = null,
        retry_at = null, last_error_code = 'fixture_failed_creator',
        processed_at = now(), updated_at = now()
      where id = ${firstInboxId}`;

    const secondTriggerId = `shortcut-success-${crypto.randomUUID()}`;
    expect((await shortcut(secondTriggerId)).status).toBe(200);
    const bindFailureSuffix = crypto.randomUUID().replaceAll("-", "");
    const bindFailureFunction = `og_test_slack_reused_bind_failure_${bindFailureSuffix}`;
    const bindFailureTrigger = `og_test_slack_reused_bind_failure_${bindFailureSuffix}`;
    await shared!.admin.unsafe(`
      create function ${bindFailureFunction}() returns trigger language plpgsql as $$
      begin
        if old.workspace_id = '${value.owner.workspaceId}'::uuid
          and old.session_id is null
          and new.session_id is not null
        then
          raise exception 'fixture reused Slack shortcut bind failure';
        end if;
        return new;
      end;
      $$;
      create trigger ${bindFailureTrigger}
        before update on slack_interactions
        for each row execute function ${bindFailureFunction}();
    `);
    try {
      expect(await drainSlackInteractionsOnce(value.deps)).toBe(true);
    } finally {
      await shared!.admin.unsafe(`
        drop trigger if exists ${bindFailureTrigger} on slack_interactions;
        drop function if exists ${bindFailureFunction}();
      `);
    }

    const [afterBindFailure] = await shared!.admin<
      {
        interaction_id: string;
        session_reservation_id: string;
        session_id: string | null;
        triggering_provider_event_id: string;
        inbox_id: string;
        inbox_status: string;
        session_count: number;
        message_count: number;
      }[]
    >`
      select interaction.id as interaction_id,
        interaction.session_reservation_id,
        interaction.session_id,
        interaction.triggering_provider_event_id,
        inbox.id as inbox_id,
        inbox.status as inbox_status,
        (select count(*)::int from sessions
          where workspace_id = ${value.owner.workspaceId}) as session_count,
        (select count(*)::int from session_events
          where workspace_id = ${value.owner.workspaceId}
            and session_id = interaction.session_reservation_id
            and client_event_id = ${`slack:shortcut:${secondTriggerId}`}
            and type = 'user.message') as message_count
      from slack_interactions interaction
      join slack_interaction_inbox inbox
        on inbox.workspace_id = interaction.workspace_id
        and inbox.connection_id = interaction.connection_id
        and inbox.provider_event_id = ${`shortcut:${secondTriggerId}`}
      where interaction.id = ${interactionId}`;
    if (!afterBindFailure) throw new Error("expected the durable unbound shortcut session");
    const secondInboxId = afterBindFailure.inbox_id;
    expect(typeof secondInboxId).toBe("string");
    expect(afterBindFailure).toEqual({
      interaction_id: interactionId,
      session_reservation_id: sessionReservationId,
      session_id: null,
      triggering_provider_event_id: `shortcut:${firstTriggerId}`,
      inbox_id: secondInboxId,
      inbox_status: "pending",
      session_count: 1,
      message_count: 1,
    });
    expect(value.slack.posts).toHaveLength(0);

    // Model a route stranded by the pre-gate race: a second pump delivered to
    // the source human DM, classified channel_not_found as permanent, and
    // closed delivery before the durable shortcut replay could acknowledge and
    // rekey it. Rekey must repair this exact pre-ack failure atomically.
    await shared!.admin`
      update slack_interactions
      set terminal_delivery_state = 'failed', delivery_attempt_count = 1,
        delivery_last_error_code = 'channel_not_found', updated_at = now()
      where id = ${interactionId}`;
    await shared!.admin`
      update slack_interaction_inbox
      set retry_at = now()
      where id = ${secondInboxId}`;
    expect(await drainSlackInteractionsOnce(value.deps)).toBe(true);

    const [repaired] = await shared!.admin<
      {
        session_reservation_id: string;
        session_id: string | null;
        triggering_provider_event_id: string;
        route_key: string;
        slack_channel_id: string;
        slack_thread_ts: string;
        ack_slack_message_ts: string;
        visibility: string;
        terminal_delivery_state: string;
        delivery_attempt_count: number;
        delivery_last_error_code: string | null;
        inbox_status: string;
        session_count: number;
        message_count: number;
      }[]
    >`
      select interaction.session_reservation_id,
        interaction.session_id,
        interaction.triggering_provider_event_id,
        interaction.route_key,
        interaction.slack_channel_id,
        interaction.slack_thread_ts,
        interaction.ack_slack_message_ts,
        interaction.visibility,
        interaction.terminal_delivery_state,
        interaction.delivery_attempt_count,
        interaction.delivery_last_error_code,
        inbox.status as inbox_status,
        (select count(*)::int from sessions
          where workspace_id = ${value.owner.workspaceId}) as session_count,
        (select count(*)::int from session_events
          where workspace_id = ${value.owner.workspaceId}
            and session_id = interaction.session_reservation_id
            and client_event_id = ${`slack:shortcut:${secondTriggerId}`}
            and type = 'user.message') as message_count
      from slack_interactions interaction
      join slack_interaction_inbox inbox
        on inbox.workspace_id = interaction.workspace_id
        and inbox.connection_id = interaction.connection_id
        and inbox.provider_event_id = ${`shortcut:${secondTriggerId}`}
      where interaction.id = ${interactionId}`;
    if (!repaired) throw new Error("expected the repaired private shortcut route");
    const acknowledgement = value.slack.posts[0]!;
    expect(acknowledgement).toMatchObject({
      channel: `D_${value.ownerSlackUserId}`,
      threadTimestamp: null,
    });
    expect(repaired).toMatchObject({
      session_reservation_id: sessionReservationId,
      session_id: sessionReservationId,
      triggering_provider_event_id: `shortcut:${firstTriggerId}`,
      route_key: `${acknowledgement.channel}:${acknowledgement.timestamp}`,
      slack_channel_id: acknowledgement.channel,
      slack_thread_ts: acknowledgement.timestamp,
      ack_slack_message_ts: acknowledgement.timestamp,
      visibility: "private",
      terminal_delivery_state: "open",
      delivery_attempt_count: 0,
      delivery_last_error_code: null,
      inbox_status: "processed",
      session_count: 1,
      message_count: 1,
    });
    expect(value.slack.posts).toHaveLength(1);
    expect(
      value.slack.calls.some(
        (call) => call.method === "conversations.info" && call.channel === sourceDm,
      ),
    ).toBe(false);

    await shared!.admin`
      update slack_interaction_inbox
      set status = 'pending', claim_holder_id = null, claim_expires_at = null,
        retry_at = now(), last_error_code = 'forced_retry', processed_at = null,
        updated_at = now()
      where id = ${secondInboxId}`;
    expect(await drainSlackInteractionsOnce(value.deps)).toBe(true);
    expect(value.slack.posts).toHaveLength(1);
    const [afterReplay] = await shared!.admin<{ sessions: number; messages: number }[]>`
      select
        (select count(*)::int from sessions
          where workspace_id = ${value.owner.workspaceId}) as sessions,
        (select count(*)::int from session_events
          where workspace_id = ${value.owner.workspaceId}
            and session_id = ${sessionReservationId}
            and type = 'user.message') as messages`;
    expect(afterReplay).toEqual({ sessions: 1, messages: 1 });

    expect(
      await getSessionForSubject(
        client.db,
        value.owner.workspaceId,
        sessionReservationId,
        value.owner.subjectId,
      ),
    ).not.toBeNull();
    expect(
      await getSessionForSubject(
        client.db,
        value.owner.workspaceId,
        sessionReservationId,
        value.otherSubjectId,
      ),
    ).toBeNull();

    expect(
      (
        await postEvent(value.app, {
          teamId: value.teamId,
          eventId: `E_REUSED_SHORTCUT_REPLY_${crypto.randomUUID()}`,
          event: {
            type: "message",
            user: value.ownerSlackUserId,
            channel: acknowledgement.channel,
            ts: "1726000000.000003",
            thread_ts: acknowledgement.timestamp,
            text: "Continue only in the private bot-DM route",
          },
        })
      ).status,
    ).toBe(200);
    await drainAll(value.deps);
    const [afterContinuation] = await shared!.admin<{ messages: number }[]>`
      select count(*)::int as messages
      from session_events
      where workspace_id = ${value.owner.workspaceId}
        and session_id = ${sessionReservationId}
        and type = 'user.message'`;
    expect(afterContinuation).toEqual({ messages: 2 });
  }, 60_000);

  test("private human-DM shortcut delivery waits for durable bot-DM rekey", async () => {
    if (!available) return;
    const [databasePosture] = await shared!.admin<
      {
        server_version_num: number;
        vector_version: string | null;
        app_is_superuser: boolean;
        interactions_force_rls: boolean;
      }[]
    >`
      select current_setting('server_version_num')::int as server_version_num,
        (select extversion from pg_extension where extname = 'vector') as vector_version,
        (select rolsuper from pg_roles where rolname = 'opengeni_app') as app_is_superuser,
        (select relrowsecurity and relforcerowsecurity
          from pg_class
          where oid = 'slack_interactions'::regclass) as interactions_force_rls`;
    expect(databasePosture!.server_version_num).toBeGreaterThanOrEqual(160000);
    expect(databasePosture!.vector_version).not.toBeNull();
    expect(databasePosture!.app_is_superuser).toBe(false);
    expect(databasePosture!.interactions_force_rls).toBe(true);

    const sourceDm = "D_BOUND_BEFORE_REKEY_SOURCE";
    const value = await fixture({
      deniedChannels: [sourceDm],
      linkOther: true,
    });
    value.slack.postFailuresByChannel.set(sourceDm, { error: "channel_not_found" });
    const acknowledgementPause = value.slack.pauseBeforePost(
      "Opengeni started a private task> from the selected DM message",
    );
    const triggerId = `shortcut-bound-before-rekey-${crypto.randomUUID()}`;
    const payload = JSON.stringify({
      type: "message_action",
      trigger_id: triggerId,
      team: { id: value.teamId },
      user: { id: value.ownerSlackUserId },
      channel: { id: sourceDm },
      message: {
        ts: "1727000000.000001",
        text: "Keep delivery private while the bot-DM route is not durable",
      },
    });
    expect(
      (
        await value.app.request(
          signedRequest(
            "/v1/integrations/slack/interactions",
            new URLSearchParams({ payload }).toString(),
            "application/x-www-form-urlencoded",
          ),
        )
      ).status,
    ).toBe(200);

    const firstPump = drainSlackInteractionsOnce(value.deps);
    let acknowledgementReleased = false;
    const releaseAcknowledgement = () => {
      if (acknowledgementReleased) return;
      acknowledgementReleased = true;
      acknowledgementPause.release();
    };
    try {
      await acknowledgementPause.entered;
      const [boundBeforeRekey] = await shared!.admin<
        {
          id: string;
          session_id: string;
          route_key: string;
          slack_channel_id: string;
          slack_thread_ts: string;
          ack_slack_message_ts: string | null;
          terminal_delivery_state: string;
          delivery_attempt_count: number;
          delivery_last_error_code: string | null;
        }[]
      >`
      select id, session_id, route_key, slack_channel_id, slack_thread_ts,
        ack_slack_message_ts, terminal_delivery_state, delivery_attempt_count,
        delivery_last_error_code
      from slack_interactions
      where workspace_id = ${value.owner.workspaceId}`;
      if (!boundBeforeRekey) throw new Error("expected the bound pre-rekey shortcut route");
      const interactionId = boundBeforeRekey.id;
      const sessionId = boundBeforeRekey.session_id;
      expect(typeof interactionId).toBe("string");
      expect(typeof sessionId).toBe("string");
      expect(boundBeforeRekey).toEqual({
        id: interactionId,
        session_id: sessionId,
        route_key: `${sourceDm}:1727000000.000001:shortcut-user:${value.ownerSlackUserId}`,
        slack_channel_id: sourceDm,
        slack_thread_ts: "1727000000.000001",
        ack_slack_message_ts: null,
        terminal_delivery_state: "open",
        delivery_attempt_count: 0,
        delivery_last_error_code: null,
      });
      expect(() =>
        assertSlackTaskUploadTarget({
          visibility: "private",
          slackChannelId: boundBeforeRekey.slack_channel_id,
          slackThreadTs: boundBeforeRekey.slack_thread_ts,
          routeKey: boundBeforeRekey.route_key,
          ackSlackMessageTs: boundBeforeRekey.ack_slack_message_ts,
        }),
      ).toThrow("committed bot-DM thread");
      await appendSessionEvents(client.db, value.owner.workspaceId, sessionId, [
        { type: "turn.completed", payload: { output: "Private rekeyed result" } },
      ]);

      const replicaDeps = {
        ...value.deps,
        bus: new MemoryEventBus(),
      } as ApiRouteDeps;
      expect(await drainSlackInteractionsOnce(replicaDeps)).toBe(false);
      expect(
        value.slack.calls.filter(
          (call) => call.method === "chat.postMessage" && call.channel === sourceDm,
        ),
      ).toHaveLength(0);
      const [beforeAcknowledgement] = await shared!.admin<
        {
          source_post_operations: number;
          terminal_delivery_state: string;
          delivery_attempt_count: number;
          delivery_last_error_code: string | null;
        }[]
      >`
      select
        (select count(*)::int from slack_bot_post_operations
          where workspace_id = ${value.owner.workspaceId}
            and target_kind = 'channel'
            and target_id = ${sourceDm}) as source_post_operations,
        terminal_delivery_state,
        delivery_attempt_count,
        delivery_last_error_code
      from slack_interactions
      where id = ${interactionId}`;
      expect(beforeAcknowledgement).toEqual({
        source_post_operations: 0,
        terminal_delivery_state: "open",
        delivery_attempt_count: 0,
        delivery_last_error_code: null,
      });
      expect(value.slack.posts).toHaveLength(0);

      releaseAcknowledgement();
      expect(await firstPump).toBe(true);
      expect(value.slack.posts).toHaveLength(1);
      const acknowledgement = value.slack.posts[0]!;
      expect(acknowledgement).toMatchObject({
        channel: `D_${value.ownerSlackUserId}`,
        threadTimestamp: null,
      });
      const [rekeyed] = await shared!.admin<
        {
          route_key: string;
          slack_channel_id: string;
          slack_thread_ts: string;
          ack_slack_message_ts: string;
          terminal_delivery_state: string;
          delivery_attempt_count: number;
          delivery_last_error_code: string | null;
        }[]
      >`
      select route_key, slack_channel_id, slack_thread_ts, ack_slack_message_ts,
        terminal_delivery_state, delivery_attempt_count, delivery_last_error_code
      from slack_interactions
      where id = ${interactionId}`;
      expect(rekeyed).toEqual({
        route_key: `${acknowledgement.channel}:${acknowledgement.timestamp}`,
        slack_channel_id: acknowledgement.channel,
        slack_thread_ts: acknowledgement.timestamp,
        ack_slack_message_ts: acknowledgement.timestamp,
        terminal_delivery_state: "open",
        delivery_attempt_count: 0,
        delivery_last_error_code: null,
      });
      expect(() =>
        assertSlackTaskUploadTarget({
          visibility: "private",
          slackChannelId: rekeyed!.slack_channel_id,
          slackThreadTs: rekeyed!.slack_thread_ts,
          routeKey: rekeyed!.route_key,
          ackSlackMessageTs: rekeyed!.ack_slack_message_ts,
        }),
      ).not.toThrow();

      expect(await drainSlackInteractionsOnce(replicaDeps)).toBe(true);
      expect(value.slack.posts).toHaveLength(2);
      const resultPost = value.slack.posts[1]!;
      expect(resultPost.channel).toBe(acknowledgement.channel);
      expect(resultPost.threadTimestamp).toBe(acknowledgement.timestamp);
      expect(resultPost.text).toContain("Private rekeyed result");
      expect(
        value.slack.calls.filter(
          (call) => call.method === "chat.postMessage" && call.channel === sourceDm,
        ),
      ).toHaveLength(0);
      expect((await interactions(value.owner.workspaceId))[0]).toMatchObject({
        terminal_delivery_state: "completed",
      });

      await shared!.admin`
      update slack_interactions
      set terminal_delivery_state = 'open',
        last_delivered_session_event_sequence = 0,
        delivery_claim_holder_id = null,
        delivery_claim_expires_at = null,
        updated_at = now()
      where id = ${interactionId}`;
      expect(await drainSlackInteractionsOnce(replicaDeps)).toBe(true);
      expect(value.slack.posts).toHaveLength(2);

      await shared!.admin`
      update slack_interaction_inbox
      set status = 'pending', claim_holder_id = null, claim_expires_at = null,
        retry_at = now(), processed_at = null, updated_at = now()
      where workspace_id = ${value.owner.workspaceId}
        and provider_event_id = ${`shortcut:${triggerId}`}`;
      expect(await drainSlackInteractionsOnce(replicaDeps)).toBe(true);
      expect(value.slack.posts).toHaveLength(2);
      expect((await interactions(value.owner.workspaceId))[0]).toMatchObject({
        terminal_delivery_state: "completed",
      });

      expect(
        await getSessionForSubject(
          client.db,
          value.owner.workspaceId,
          sessionId,
          value.owner.subjectId,
        ),
      ).not.toBeNull();
      expect(
        await getSessionForSubject(
          client.db,
          value.owner.workspaceId,
          sessionId,
          value.otherSubjectId,
        ),
      ).toBeNull();
      expect(
        (
          await postEvent(value.app, {
            teamId: value.teamId,
            eventId: `E_BOUND_BEFORE_REKEY_REPLY_${crypto.randomUUID()}`,
            event: {
              type: "message",
              user: value.ownerSlackUserId,
              channel: acknowledgement.channel,
              ts: "1727000000.000003",
              thread_ts: acknowledgement.timestamp,
              text: "Continue through the owner-only bot-DM route",
            },
          })
        ).status,
      ).toBe(200);
      await drainAll(replicaDeps);
      const [continuation] = await shared!.admin<{ messages: number }[]>`
      select count(*)::int as messages
      from session_events
      where workspace_id = ${value.owner.workspaceId}
        and session_id = ${sessionId}
        and type = 'user.message'`;
      expect(continuation).toEqual({ messages: 2 });
    } finally {
      releaseAcknowledgement();
      await firstPump.catch(() => undefined);
    }
  }, 60_000);

  test("unmapped identities receive a link affordance, denied channels fail closed, and bot loops create nothing", async () => {
    if (!available) return;
    const value = await fixture({ deniedChannels: ["C_DENIED"] });
    expect(
      (
        await postEvent(value.app, {
          teamId: value.teamId,
          eventId: `E_UNMAPPED_${crypto.randomUUID()}`,
          event: {
            type: "app_mention",
            user: "U_UNMAPPED",
            channel: "C_LINK",
            ts: "1730000000.000001",
            text: `<@${value.botUserId}> link me`,
          },
        })
      ).status,
    ).toBe(200);
    await drainAll(value.deps);
    expect(value.slack.posts.at(-1)?.text).toContain("Link your Slack identity");
    expect(value.slack.posts.at(-1)?.text).toContain("No session was created");
    expect(value.slack.posts.at(-1)?.text).toContain("/capabilities#slack_link=");
    expect(value.slack.posts.at(-1)?.text).not.toContain("/capabilities?slack_link=");
    expect(value.slack.posts.at(-1)?.channel).toBe("D_U_UNMAPPED");

    expect(
      (
        await postEvent(value.app, {
          teamId: value.teamId,
          eventId: `E_DENIED_${crypto.randomUUID()}`,
          event: {
            type: "app_mention",
            user: value.ownerSlackUserId,
            channel: "C_DENIED",
            ts: "1730000001.000001",
            text: `<@${value.botUserId}> inaccessible task`,
          },
        })
      ).status,
    ).toBe(200);
    expect(await drainSlackInteractionsOnce(value.deps)).toBe(true);
    expect(await drainSlackInteractionsOnce(value.deps)).toBe(false);

    const deniedCommand = new URLSearchParams({
      command: "/opengeni",
      team_id: value.teamId,
      user_id: value.ownerSlackUserId,
      channel_id: "C_DENIED",
      trigger_id: `denied-command-${crypto.randomUUID()}`,
      text: "Do not accept this command",
    }).toString();
    const deniedCommandResponse = await value.app.request(
      signedRequest(
        "/v1/integrations/slack/commands",
        deniedCommand,
        "application/x-www-form-urlencoded",
      ),
    );
    expect(deniedCommandResponse.status).toBe(200);
    expect(await deniedCommandResponse.text()).toContain("not a member of this channel");
    expect(await drainSlackInteractionsOnce(value.deps)).toBe(false);

    expect(
      (
        await postEvent(value.app, {
          teamId: value.teamId,
          eventId: `E_SELF_${crypto.randomUUID()}`,
          event: {
            type: "message",
            channel_type: "im",
            user: value.botUserId,
            channel: "D_SELF",
            ts: "1730000002.000001",
            text: "self reply",
          },
        })
      ).status,
    ).toBe(200);
    await drainAll(value.deps);
    expect(await interactions(value.owner.workspaceId)).toHaveLength(0);
    const inbox = await shared!.admin<{ status: string }[]>`
      select status from slack_interaction_inbox
      where workspace_id = ${value.owner.workspaceId}
      order by created_at, id`;
    expect(inbox.map((row) => row.status)).toEqual(["processed", "failed"]);
  });

  test("shared conversations fail closed by default and exact policy hands work off privately", async () => {
    if (!available) return;
    const deniedChannel = "C_SHARED_DENIED";
    const denied = await fixture({
      sharedChannels: [deniedChannel],
      externalOwnerTeamId: "T_PARTNER_DENIED",
    });
    expect(
      (
        await postEvent(denied.app, {
          teamId: denied.teamId,
          eventId: `E_SHARED_DENIED_${crypto.randomUUID()}`,
          event: {
            type: "app_mention",
            user: denied.ownerSlackUserId,
            channel: deniedChannel,
            ts: "1731000000.000001",
            text: `<@${denied.botUserId}> do not expose this`,
          },
        })
      ).status,
    ).toBe(200);
    await drainAll(denied.deps);
    expect(denied.slack.posts).toHaveLength(1);
    expect(denied.slack.posts[0]).toMatchObject({ channel: `D_${denied.ownerSlackUserId}` });
    expect(denied.slack.posts[0]!.text).toContain("No conversation content was read or retained");
    expect(denied.slack.calls.some((call) => call.method === "conversations.history")).toBe(false);
    expect(denied.slack.calls.some((call) => call.method === "files.info")).toBe(false);
    expect(await interactions(denied.owner.workspaceId)).toHaveLength(0);

    const allowedChannel = "C_SHARED_ALLOWED";
    const partnerTeamId = "T_PARTNER_ALLOWED";
    const allowed = await fixture({
      sharedChannels: [allowedChannel],
      externalOwnerTeamId: partnerTeamId,
    });
    const objectStore = reactionObjectStorage();
    Reflect.set(allowed.deps, "objectStorage", objectStore.storage);
    allowed.slack.privateFiles.set("F_SHARED_ALLOWED", {
      channelId: allowedChannel,
      filename: "partner-incident.png",
      contentType: "image/png",
      bytes: fixturePng(),
    });
    const policyUpdate = await updateSlackTaskPolicy(client.db, {
      accountId: allowed.owner.accountId,
      workspaceId: allowed.owner.workspaceId,
      policy: {
        allowedTeamIds: [allowed.teamId, partnerTeamId],
        allowedConversationIds: [allowedChannel],
        allowGuestInitiators: false,
        allowExternalInitiators: true,
        allowMpim: false,
        sharedConversationMode: "private_handoff",
        resultPublicationMode: "approval_required",
      },
      expectedCurrentRevisionId: null,
      expectedActivationVersion: 0,
      actorSubjectId: allowed.owner.subjectId,
      principalKind: "human_session",
      reason: "Allow this exact partner channel with private delivery",
    });
    allowed.slack.channelHistories.set(allowedChannel, {
      messages: [
        {
          ts: "1731000001.000001",
          user: allowed.ownerSlackUserId,
          text: `<@${allowed.botUserId}> investigate privately`,
          files: [
            {
              id: "F_SHARED_ALLOWED",
              name: "partner-incident.png",
              title: "Partner incident",
            },
          ],
        },
      ],
    });
    expect(
      (
        await postEvent(allowed.app, {
          teamId: allowed.teamId,
          eventId: `E_SHARED_ALLOWED_${crypto.randomUUID()}`,
          event: {
            type: "app_mention",
            user: allowed.ownerSlackUserId,
            channel: allowedChannel,
            ts: "1731000001.000001",
            text: `<@${allowed.botUserId}> investigate privately`,
            files: [
              {
                id: "F_SHARED_ALLOWED",
                name: "partner-incident.png",
                title: "Partner incident",
              },
            ],
          },
        })
      ).status,
    ).toBe(200);
    await drainAll(allowed.deps);
    const allowedRoutes = await interactions(allowed.owner.workspaceId);
    expect(allowedRoutes).toHaveLength(1);
    expect(allowedRoutes[0]).toMatchObject({ visibility: "private" });
    expect(allowed.slack.posts.at(-1)).toMatchObject({
      channel: `D_${allowed.ownerSlackUserId}`,
      threadTimestamp: null,
    });
    expect(allowed.slack.posts.at(-1)!.text).toContain("Results stay private");
    expect(allowed.slack.posts.some((post) => post.channel === allowedChannel)).toBe(false);
    const [allowedSession] = await shared!.admin<
      {
        resources: Array<{ kind: string; mountPath: string }>;
        initial_message: string;
        initial_model_context: string | null;
      }[]
    >`
      select resources, initial_message, initial_model_context
      from sessions
      where workspace_id = ${allowed.owner.workspaceId}
        and id = ${allowedRoutes[0]!.session_id}`;
    expect(allowedSession!.resources.map((resource) => resource.mountPath)).toEqual([
      "attachments/slack/01-partner-incident.png",
    ]);
    expect(allowedSession!.initial_message).toBe("investigate privately");
    expect(allowedSession!.initial_model_context).toContain("Imported invocation attachments");
    expect(allowed.slack.calls.filter((call) => call.method === "files.info")).toHaveLength(1);
    expect(objectStore.objects.size).toBe(1);

    const allowedRoute = allowedRoutes[0]!;
    const postsBeforeResult = allowed.slack.posts.length;
    await appendSessionEvents(client.db, allowed.owner.workspaceId, allowedRoute.session_id, [
      {
        type: "turn.completed",
        payload: { output: "Partner-safe result for the shared thread." },
      },
    ]);
    expect(await drainSlackInteractionsOnce(allowed.deps)).toBe(true);
    const [finalPost] = allowed.slack.posts.slice(postsBeforeResult);
    expect(finalPost).toBeDefined();
    expect(finalPost!.channel).toBe(`D_${allowed.ownerSlackUserId}`);
    expect(finalPost!.blocks).not.toBeNull();
    const [publishHandle] = await shared!.admin<{ id: string }[]>`
      select id from slack_interaction_action_handles
      where workspace_id = ${allowed.owner.workspaceId}
        and interaction_id = ${allowedRoute.id}::uuid
        and action_kind = 'shared_result_publish'
        and status = 'pending'`;
    expect(publishHandle?.id).toBeTruthy();
    const publicationPayload = JSON.stringify({
      type: "block_actions",
      team: { id: allowed.teamId },
      user: { id: allowed.ownerSlackUserId },
      channel: { id: finalPost!.channel },
      message: { ts: finalPost!.timestamp, thread_ts: finalPost!.threadTimestamp },
      actions: [
        {
          action_id: "opengeni.shared_result.publish",
          action_ts: "1731000002.000001",
          value: publishHandle!.id,
        },
      ],
    });
    expect(
      (
        await allowed.app.request(
          signedRequest(
            "/v1/integrations/slack/interactions",
            new URLSearchParams({ payload: publicationPayload }).toString(),
            "application/x-www-form-urlencoded",
          ),
        )
      ).status,
    ).toBe(200);
    await drainAll(allowed.deps);
    expect(allowed.slack.posts.at(-1)).toMatchObject({
      channel: allowedChannel,
      threadTimestamp: "1731000001.000001",
      text: expect.stringContaining("Partner-safe result for the shared thread."),
    });
    const [settledPublish] = await shared!.admin<{ status: string; result: string }[]>`
      select status, result from slack_interaction_action_handles
      where id = ${publishHandle!.id}::uuid`;
    expect(settledPublish).toEqual({ status: "completed", result: "published" });

    const emptyOutputSourceTs = "1731000002.500001";
    allowed.slack.channelHistories.set(allowedChannel, {
      messages: [
        {
          ts: emptyOutputSourceTs,
          user: allowed.ownerSlackUserId,
          text: `<@${allowed.botUserId}> keep fallback private`,
        },
      ],
    });
    await postEvent(allowed.app, {
      teamId: allowed.teamId,
      eventId: `E_SHARED_EMPTY_OUTPUT_${crypto.randomUUID()}`,
      event: {
        type: "app_mention",
        user: allowed.ownerSlackUserId,
        channel: allowedChannel,
        ts: emptyOutputSourceTs,
        text: `<@${allowed.botUserId}> keep fallback private`,
      },
    });
    await drainAll(allowed.deps);
    const emptyOutputRoute = (await interactions(allowed.owner.workspaceId)).find(
      (candidate) => candidate.id !== allowedRoute.id,
    )!;
    const postsBeforeEmptyOutput = allowed.slack.posts.length;
    await appendSessionEvents(client.db, allowed.owner.workspaceId, emptyOutputRoute.session_id, [
      {
        type: "agent.message.completed",
        payload: { text: "Fallback-only private result" },
      },
      { type: "turn.completed", payload: { output: "   " } },
    ]);
    await drainAll(allowed.deps);
    const [emptyOutputFinalPost] = allowed.slack.posts.slice(postsBeforeEmptyOutput);
    expect(emptyOutputFinalPost).toMatchObject({
      channel: `D_${allowed.ownerSlackUserId}`,
      blocks: null,
    });
    expect(emptyOutputFinalPost!.text).toContain("Fallback-only private result");
    const emptyOutputHandles = await shared!.admin<{ id: string }[]>`
      select id from slack_interaction_action_handles
      where workspace_id = ${allowed.owner.workspaceId}
        and interaction_id = ${emptyOutputRoute.id}::uuid
        and action_kind = 'shared_result_publish'`;
    expect(emptyOutputHandles).toHaveLength(0);

    const staleSourceTs = "1731000003.000001";
    allowed.slack.channelHistories.set(allowedChannel, {
      messages: [
        {
          ts: staleSourceTs,
          user: allowed.ownerSlackUserId,
          text: `<@${allowed.botUserId}> prepare another result`,
        },
      ],
    });
    await postEvent(allowed.app, {
      teamId: allowed.teamId,
      eventId: `E_SHARED_STALE_${crypto.randomUUID()}`,
      event: {
        type: "app_mention",
        user: allowed.ownerSlackUserId,
        channel: allowedChannel,
        ts: staleSourceTs,
        text: `<@${allowed.botUserId}> prepare another result`,
      },
    });
    await drainAll(allowed.deps);
    const staleRoute = (await interactions(allowed.owner.workspaceId)).find(
      (candidate) => candidate.id !== allowedRoute.id && candidate.id !== emptyOutputRoute.id,
    )!;
    await appendSessionEvents(client.db, allowed.owner.workspaceId, staleRoute.session_id, [
      { type: "turn.completed", payload: { output: "This result must remain private." } },
    ]);
    await drainAll(allowed.deps);
    const staleFinalPost = allowed.slack.posts.at(-1)!;
    const [staleHandle] = await shared!.admin<{ id: string }[]>`
      select id from slack_interaction_action_handles
      where workspace_id = ${allowed.owner.workspaceId}
        and interaction_id = ${staleRoute.id}::uuid
        and action_kind = 'shared_result_publish'
        and status = 'pending'`;
    expect(staleHandle?.id).toBeTruthy();
    await updateSlackTaskPolicy(client.db, {
      accountId: allowed.owner.accountId,
      workspaceId: allowed.owner.workspaceId,
      policy: {
        ...policyUpdate.revision.policy,
        sharedConversationMode: "deny",
        resultPublicationMode: "never",
      },
      expectedCurrentRevisionId: policyUpdate.revision.id,
      expectedActivationVersion: policyUpdate.head.activationVersion,
      actorSubjectId: allowed.owner.subjectId,
      principalKind: "human_session",
      reason: "Revoke shared publication before the requester acts",
    });
    const sharedPostsBeforeStaleClick = allowed.slack.posts.filter(
      (post) => post.channel === allowedChannel,
    ).length;
    const stalePayload = JSON.stringify({
      type: "block_actions",
      team: { id: allowed.teamId },
      user: { id: allowed.ownerSlackUserId },
      channel: { id: staleFinalPost.channel },
      message: { ts: staleFinalPost.timestamp, thread_ts: staleFinalPost.threadTimestamp },
      actions: [
        {
          action_id: "opengeni.shared_result.publish",
          action_ts: "1731000004.000001",
          value: staleHandle!.id,
        },
      ],
    });
    await allowed.app.request(
      signedRequest(
        "/v1/integrations/slack/interactions",
        new URLSearchParams({ payload: stalePayload }).toString(),
        "application/x-www-form-urlencoded",
      ),
    );
    await drainAll(allowed.deps);
    expect(allowed.slack.posts.filter((post) => post.channel === allowedChannel)).toHaveLength(
      sharedPostsBeforeStaleClick,
    );
    const [staleSettlement] = await shared!.admin<{ status: string; result: string }[]>`
      select status, result from slack_interaction_action_handles
      where id = ${staleHandle!.id}::uuid`;
    expect(staleSettlement).toEqual({ status: "stale", result: "stale" });
  });

  test("shared image import revalidates policy after file metadata and before byte fetch", async () => {
    if (!available) return;
    const channelId = "C_SHARED_IMAGE_DRIFT";
    const partnerTeamId = "T_PARTNER_IMAGE_DRIFT";
    const value = await fixture({
      sharedChannels: [channelId],
      externalOwnerTeamId: partnerTeamId,
    });
    const objectStore = reactionObjectStorage();
    Reflect.set(value.deps, "objectStorage", objectStore.storage);
    value.slack.privateFiles.set("F_SHARED_IMAGE_DRIFT", {
      channelId,
      filename: "must-not-download.png",
      contentType: "image/png",
      bytes: fixturePng(),
    });
    const policyUpdate = await updateSlackTaskPolicy(client.db, {
      accountId: value.owner.accountId,
      workspaceId: value.owner.workspaceId,
      policy: {
        allowedTeamIds: [value.teamId, partnerTeamId],
        allowedConversationIds: [channelId],
        allowGuestInitiators: false,
        allowExternalInitiators: true,
        allowMpim: false,
        sharedConversationMode: "private_handoff",
        resultPublicationMode: "never",
      },
      expectedCurrentRevisionId: null,
      expectedActivationVersion: 0,
      actorSubjectId: value.owner.subjectId,
      principalKind: "human_session",
      reason: "Authorize the exact shared image handoff",
    });
    const messageTimestamp = "1731000010.000001";
    value.slack.channelHistories.set(channelId, {
      messages: [
        {
          ts: messageTimestamp,
          user: value.ownerSlackUserId,
          text: `<@${value.botUserId}> inspect this privately`,
          files: [
            {
              id: "F_SHARED_IMAGE_DRIFT",
              name: "must-not-download.png",
              title: "Must not download",
            },
          ],
        },
      ],
    });
    const pause = value.slack.pauseChannelInfoAfterFile("F_SHARED_IMAGE_DRIFT", channelId);
    expect(
      (
        await postEvent(value.app, {
          teamId: value.teamId,
          eventId: `E_SHARED_IMAGE_DRIFT_${crypto.randomUUID()}`,
          event: {
            type: "app_mention",
            user: value.ownerSlackUserId,
            channel: channelId,
            ts: messageTimestamp,
            text: `<@${value.botUserId}> inspect this privately`,
            files: [
              {
                id: "F_SHARED_IMAGE_DRIFT",
                name: "must-not-download.png",
                title: "Must not download",
              },
            ],
          },
        })
      ).status,
    ).toBe(200);
    const draining = drainAll(value.deps);
    await pause.entered;
    expect(value.slack.calls.filter((call) => call.method === "files.info")).toHaveLength(1);
    await updateSlackTaskPolicy(client.db, {
      accountId: value.owner.accountId,
      workspaceId: value.owner.workspaceId,
      policy: {
        ...policyUpdate.revision.policy,
        sharedConversationMode: "deny",
      },
      expectedCurrentRevisionId: policyUpdate.revision.id,
      expectedActivationVersion: policyUpdate.head.activationVersion,
      actorSubjectId: value.owner.subjectId,
      principalKind: "human_session",
      reason: "Revoke the shared handoff before file bytes are fetched",
    });
    pause.release();
    await draining;

    expect(value.slack.calls.filter((call) => call.method === "files.info")).toHaveLength(1);
    expect(value.slack.privateFileFetches).toHaveLength(0);
    expect(objectStore.objects.size).toBe(0);
    expect(await interactions(value.owner.workspaceId)).toHaveLength(0);
    const [inbox] = await shared!.admin<{ status: string; last_error_code: string | null }[]>`
      select status, last_error_code
      from slack_interaction_inbox
      where workspace_id = ${value.owner.workspaceId}`;
    expect(inbox).toEqual({
      status: "failed",
      last_error_code: "slack_shared_policy_changed_before_read",
    });
  });

  test("shared image import revalidates policy before a redirected byte fetch", async () => {
    if (!available) return;
    const channelId = "C_SHARED_IMAGE_REDIRECT_DRIFT";
    const partnerTeamId = "T_PARTNER_IMAGE_REDIRECT_DRIFT";
    const value = await fixture({
      sharedChannels: [channelId],
      externalOwnerTeamId: partnerTeamId,
    });
    const objectStore = reactionObjectStorage();
    Reflect.set(value.deps, "objectStorage", objectStore.storage);
    const fileId = "F_SHARED_IMAGE_REDIRECT_DRIFT";
    value.slack.privateFiles.set(fileId, {
      channelId,
      filename: "must-not-follow.png",
      contentType: "image/png",
      bytes: fixturePng(),
    });
    const policyUpdate = await updateSlackTaskPolicy(client.db, {
      accountId: value.owner.accountId,
      workspaceId: value.owner.workspaceId,
      policy: {
        allowedTeamIds: [value.teamId, partnerTeamId],
        allowedConversationIds: [channelId],
        allowGuestInitiators: false,
        allowExternalInitiators: true,
        allowMpim: false,
        sharedConversationMode: "private_handoff",
        resultPublicationMode: "never",
      },
      expectedCurrentRevisionId: null,
      expectedActivationVersion: 0,
      actorSubjectId: value.owner.subjectId,
      principalKind: "human_session",
      reason: "Authorize the exact shared image handoff",
    });
    const messageTimestamp = "1731000011.000001";
    value.slack.channelHistories.set(channelId, {
      messages: [
        {
          ts: messageTimestamp,
          user: value.ownerSlackUserId,
          text: `<@${value.botUserId}> inspect this privately`,
          files: [
            {
              id: fileId,
              name: "must-not-follow.png",
              title: "Must not follow",
            },
          ],
        },
      ],
    });
    const pause = value.slack.redirectPrivateFileThenPausePolicy(fileId, channelId);
    expect(
      (
        await postEvent(value.app, {
          teamId: value.teamId,
          eventId: `E_SHARED_IMAGE_REDIRECT_DRIFT_${crypto.randomUUID()}`,
          event: {
            type: "app_mention",
            user: value.ownerSlackUserId,
            channel: channelId,
            ts: messageTimestamp,
            text: `<@${value.botUserId}> inspect this privately`,
            files: [
              {
                id: fileId,
                name: "must-not-follow.png",
                title: "Must not follow",
              },
            ],
          },
        })
      ).status,
    ).toBe(200);
    const draining = drainAll(value.deps);
    await pause.entered;
    expect(value.slack.privateFileFetches).toEqual([fileId]);
    await updateSlackTaskPolicy(client.db, {
      accountId: value.owner.accountId,
      workspaceId: value.owner.workspaceId,
      policy: {
        ...policyUpdate.revision.policy,
        sharedConversationMode: "deny",
      },
      expectedCurrentRevisionId: policyUpdate.revision.id,
      expectedActivationVersion: policyUpdate.head.activationVersion,
      actorSubjectId: value.owner.subjectId,
      principalKind: "human_session",
      reason: "Revoke the shared handoff before the redirected file fetch",
    });
    pause.release();
    await draining;

    expect(value.slack.calls.filter((call) => call.method === "files.info")).toHaveLength(1);
    expect(value.slack.privateFileFetches).toEqual([fileId]);
    expect(objectStore.objects.size).toBe(0);
    expect(await interactions(value.owner.workspaceId)).toHaveLength(0);
    const [sessionCount] = await shared!.admin<{ count: number }[]>`
      select count(*)::int as count
      from sessions
      where workspace_id = ${value.owner.workspaceId}`;
    expect(sessionCount?.count ?? 0).toBe(0);
    const [inbox] = await shared!.admin<{ status: string; last_error_code: string | null }[]>`
      select status, last_error_code
      from slack_interaction_inbox
      where workspace_id = ${value.owner.workspaceId}`;
    expect(inbox).toEqual({
      status: "failed",
      last_error_code: "slack_shared_policy_changed_before_read",
    });
  });

  test("reaction waits keep Slack delivery open until the later real result", async () => {
    if (!available) return;
    const channelId = "C_WAIT_RESULT";
    const timestamp = "1788876251.571219";
    const value = await fixture({
      grantedScopes: [...OPENGENI_SLACK_BOT_REQUESTED_SCOPES],
      slackReactionSummon: {
        enabled: true,
        emoji: "genie",
        channelPolicy: { mode: "allowlist", channelIds: [channelId] },
      },
    });
    value.slack.reactionContexts.set(`${channelId}:${timestamp}`, {
      messages: [{ ts: timestamp, user: value.ownerSlackUserId, text: "Review this change." }],
    });
    expect(
      (
        await postEvent(
          value.app,
          reactionEvent({
            teamId: value.teamId,
            eventId: `E_WAIT_RESULT_${crypto.randomUUID()}`,
            userId: value.ownerSlackUserId,
            channelId,
            timestamp,
          }),
        )
      ).status,
    ).toBe(200);
    await drainAll(value.deps);
    const [route] = await interactions(value.owner.workspaceId);
    const initialPosts = value.slack.posts.length;
    // wait_for_input settles a completed turn with no assistant output.
    // Consume it separately, as the delivery pump does while a child runs.
    for (const payload of [
      { output: "" },
      { output: "   " },
      { output: "", segmentLimit: "max_turns" },
      { output: "Segment ended before the task result.", segmentLimit: "max_turns" },
    ]) {
      await appendSessionEvents(client.db, value.owner.workspaceId, route!.session_id, [
        { type: "turn.completed", payload },
      ]);
      await drainAll({ ...value.deps, bus: new MemoryEventBus() });
      expect(value.slack.posts.length).toBe(initialPosts);
      expect((await interactions(value.owner.workspaceId))[0]!.terminal_delivery_state).toBe(
        "open",
      );
      expect(await drainSlackInteractionsOnce(value.deps)).toBe(false);
    }
    // Commentary before a wait stays progress, not a substitute final result.
    await appendSessionEvents(client.db, value.owner.workspaceId, route!.session_id, [
      { type: "agent.message.completed", payload: { text: "Waiting for the delegated review." } },
      { type: "turn.completed", payload: { output: "" } },
    ]);
    await drainAll(value.deps);
    expect(value.slack.posts.slice(initialPosts).map((post) => post.text)).toEqual([
      "Waiting for the delegated review.",
    ]);
    expect((await interactions(value.owner.workspaceId))[0]!.terminal_delivery_state).toBe("open");
    const result = "Review could not complete: repository access is missing.";
    await appendSessionEvents(client.db, value.owner.workspaceId, route!.session_id, [
      { type: "agent.message.completed", payload: { text: result } },
      { type: "turn.completed", payload: { output: result } },
    ]);
    await drainAll(value.deps);
    expect(value.slack.posts.at(-1)!.text).toContain(result);
    expect(value.slack.posts.filter((post) => post.text.includes(result))).toHaveLength(1);
    expect((await interactions(value.owner.workspaceId))[0]!.terminal_delivery_state).toBe(
      "completed",
    );
    expect(
      value.slack.posts.some((post) => post.text.includes("Opengeni finished this task.")),
    ).toBe(false);
    expect(await drainSlackInteractionsOnce(value.deps)).toBe(false);
  });

  test("budget exhaustion sends one actionable Slack notice instead of silently waiting", async () => {
    if (!available) return;
    const value = await fixture();
    await postEvent(value.app, {
      teamId: value.teamId,
      eventId: `E_CREDITS_${crypto.randomUUID()}`,
      event: {
        type: "message",
        channel_type: "im",
        user: value.ownerSlackUserId,
        channel: "D_CREDITS",
        ts: "1788876251.571220",
        text: "Run a task",
      },
    });
    await drainAll(value.deps);
    const [route] = await interactions(value.owner.workspaceId);
    const initialPosts = value.slack.posts.length;
    await appendSessionEvents(client.db, value.owner.workspaceId, route!.session_id, [
      {
        type: "turn.completed",
        payload: {
          output: "",
          segmentLimit: "budget_exhausted",
          detail: "internal credit diagnostics must not be echoed",
        },
      },
    ]);
    await drainAll(value.deps);
    const posts = value.slack.posts.slice(initialPosts);
    expect(posts).toHaveLength(1);
    expect(posts[0]!.text).toContain("Opengeni reached a billing or usage limit.");
    expect(posts[0]!.text).toContain(
      "Ask your organization owner to check credits and usage limits, then reply in this thread to resume.",
    );
    expect(posts[0]!.text).not.toContain("internal credit diagnostics");
    expect((await interactions(value.owner.workspaceId))[0]!.terminal_delivery_state).toBe(
      "failed",
    );
    expect(await drainSlackInteractionsOnce(value.deps)).toBe(false);
    expect(value.slack.posts.length).toBe(initialPosts + 1);
  });

  test("caps durable progress globally across pages, response loss, retries, restarts, and replica claims", async () => {
    if (!available) return;
    const value = await fixture({ failAfterAcceptTexts: ["Progress 2"] });
    await postEvent(value.app, {
      teamId: value.teamId,
      eventId: `E_DELIVERY_${crypto.randomUUID()}`,
      event: {
        type: "message",
        channel_type: "im",
        user: value.ownerSlackUserId,
        channel: "D_DELIVERY",
        ts: "1740000000.000001",
        text: "Run a task with progress",
      },
    });
    await drainAll(value.deps);
    const [route] = await interactions(value.owner.workspaceId);
    await appendSessionEvents(client.db, value.owner.workspaceId, route!.session_id, [
      ...Array.from({ length: 3 }, (_, index) => ({
        type: "agent.message.completed",
        payload: { text: `Progress ${index + 1}` },
      })),
    ]);
    const postsBeforeDelivery = value.slack.posts.length;
    // Slack accepts Progress 2 before the first process loses the response. The
    // delivery is durably deferred without advancing its event cursor.
    expect(await drainSlackInteractionsOnce(value.deps)).toBe(true);
    expect(value.slack.posts.slice(postsBeforeDelivery).map((post) => post.text)).toEqual([
      "Progress 1",
      "Progress 2",
    ]);
    const deferredProgress = await shared!.admin<
      { session_event_sequence: number; slot: number; status: string }[]
    >`
      select delivery.session_event_sequence, delivery.slot, operation.status
      from slack_interaction_progress_deliveries delivery
      join slack_bot_post_operations operation
        on operation.workspace_id = ${value.owner.workspaceId}
       and operation.operation_id = delivery.operation_id
      where delivery.interaction_id = ${route!.id}
      order by delivery.slot`;
    expect(deferredProgress.map((progress) => progress.status)).toEqual([
      "completed",
      "outcome_unknown",
    ]);
    expect(deferredProgress[1]!.slot).toBe(deferredProgress[0]!.slot + 1);
    const [deferredCursor] = await shared!.admin<
      { last_delivered_session_event_sequence: number; progress_count: number }[]
    >`
      select last_delivered_session_event_sequence, progress_count
      from slack_interactions
      where id = ${route!.id}`;
    expect(deferredCursor?.last_delivered_session_event_sequence).toBeLessThan(
      deferredProgress[0]!.session_event_sequence,
    );
    expect(deferredCursor?.progress_count).toBe(2);

    const restartedDeps = {
      ...value.deps,
      bus: new MemoryEventBus(),
    } as ApiRouteDeps;
    const replicaDeps = {
      ...value.deps,
      bus: new MemoryEventBus(),
    } as ApiRouteDeps;
    await shared!.admin`
      update slack_interactions set delivery_retry_at = now() where id = ${route!.id}`;
    expect(
      (
        await Promise.all([
          drainSlackInteractionsOnce(restartedDeps),
          drainSlackInteractionsOnce(replicaDeps),
        ])
      ).sort(),
    ).toEqual([false, true]);

    let deliveredProgress = value.slack.posts
      .slice(postsBeforeDelivery)
      .filter((post) => post.text.startsWith("Progress"));
    expect(deliveredProgress.map((post) => post.text)).toEqual([
      "Progress 1",
      "Progress 2",
      "Progress 3",
    ]);
    expect(new Set(deliveredProgress.map((post) => post.clientMessageId)).size).toBe(3);
    expect((await interactions(value.owner.workspaceId))[0]).toMatchObject({
      progress_count: 3,
      terminal_delivery_state: "open",
    });

    // Replaying after a crash that lost the page cursor reuses every durable
    // progress operation UUID, so duplicate provider posts are not created.
    await shared!.admin`
      update slack_interactions
      set last_delivered_session_event_sequence = 0,
          delivery_claim_holder_id = null,
          delivery_claim_expires_at = null,
          updated_at = now()
      where id = ${route!.id}`;
    expect(await drainSlackInteractionsOnce(restartedDeps)).toBe(true);
    deliveredProgress = value.slack.posts
      .slice(postsBeforeDelivery)
      .filter((post) => post.text.startsWith("Progress"));
    expect(deliveredProgress).toHaveLength(3);

    // A later delivery page cannot reserve or post a fourth progress message;
    // final delivery remains independent and still reaches the origin thread.
    await appendSessionEvents(client.db, value.owner.workspaceId, route!.session_id, [
      { type: "agent.message.completed", payload: { text: "Progress 4" } },
      { type: "turn.completed", payload: { output: "Final bounded result" } },
    ]);
    expect(await drainSlackInteractionsOnce(restartedDeps)).toBe(true);
    expect(await drainSlackInteractionsOnce(restartedDeps)).toBe(false);
    const delivered = value.slack.posts.slice(postsBeforeDelivery);
    expect(delivered.filter((post) => post.text.startsWith("Progress"))).toHaveLength(3);
    expect(delivered.some((post) => post.text === "Progress 4")).toBe(false);
    expect(delivered.at(-1)?.text).toContain("Final bounded result");
    expect(delivered.at(-1)?.text).not.toContain("Open in Opengeni");
    expect(delivered.at(-1)?.text).not.toContain("/sessions/");
    expect(delivered.every((post) => post.threadTimestamp === "1740000000.000001")).toBe(true);
    const progressLedger = await shared!.admin<
      { session_event_sequence: number; slot: number; operation_id: string }[]
    >`
      select session_event_sequence, slot, operation_id
      from slack_interaction_progress_deliveries
      where interaction_id = ${route!.id}
      order by slot`;
    expect(progressLedger.map((row) => row.slot)).toEqual([1, 2, 3]);
    expect(new Set(progressLedger.map((row) => row.session_event_sequence)).size).toBe(3);
    expect(new Set(progressLedger.map((row) => row.operation_id))).toEqual(
      new Set(deliveredProgress.map((post) => post.clientMessageId!)),
    );
    expect((await interactions(value.owner.workspaceId))[0]).toMatchObject({
      progress_count: 3,
      terminal_delivery_state: "completed",
    });
  }, 60_000);

  test("reconciles production-shaped final output across pages and replica claims", async () => {
    if (!available) return;
    const value = await fixture();
    await postEvent(value.app, {
      teamId: value.teamId,
      eventId: `E_PAGED_FINAL_${crypto.randomUUID()}`,
      event: {
        type: "message",
        channel_type: "im",
        user: value.ownerSlackUserId,
        channel: "D_PAGED_FINAL",
        ts: "1745000000.000001",
        text: "Run a task whose final output crosses a delivery page",
      },
    });
    await drainAll(value.deps);
    const [route] = await interactions(value.owner.workspaceId);
    const postsBeforeResult = value.slack.posts.length;

    await appendSessionEvents(client.db, value.owner.workspaceId, route!.session_id, [
      ...Array.from({ length: 101 }, (_, index) => ({
        type: "session.status.changed",
        payload: { status: "running", pageFixture: index },
      })),
      {
        type: "agent.message.completed",
        payload: { text: "Production-shaped final result" },
      },
    ]);

    // Delivery pages are chronological. The first page advances across only
    // the oldest status events; the streamed assistant result is on page two.
    expect(await drainSlackInteractionsOnce(value.deps)).toBe(true);
    expect(value.slack.posts).toHaveLength(postsBeforeResult);
    expect(await drainSlackInteractionsOnce(value.deps)).toBe(true);
    expect(value.slack.posts.slice(postsBeforeResult).map((post) => post.text)).toEqual([
      "Production-shaped final result",
    ]);

    // The terminal settlement writes a superset assistant shape plus
    // turn.completed atomically. Two replicas converge on the already-used
    // same-turn progress operation instead of posting a second result.
    await appendSessionEvents(client.db, value.owner.workspaceId, route!.session_id, [
      {
        type: "agent.message.completed",
        payload: { text: "Production-shaped final result\n\nAdditional final detail" },
      },
      {
        type: "turn.completed",
        payload: { output: "Production-shaped final result\n\nAdditional final detail" },
      },
    ]);
    const replicaDeps = {
      ...value.deps,
      bus: new MemoryEventBus(),
    } as ApiRouteDeps;
    expect(
      (
        await Promise.all([
          drainSlackInteractionsOnce(value.deps),
          drainSlackInteractionsOnce(replicaDeps),
        ])
      ).sort(),
    ).toEqual([false, true]);
    const resultPosts = value.slack.posts.slice(postsBeforeResult);
    expect(resultPosts).toHaveLength(1);
    expect(resultPosts[0]!.text).toBe("Production-shaped final result");
    expect(resultPosts[0]!.text).not.toContain("Open in Opengeni");
    expect(resultPosts[0]!.text).not.toContain("/sessions/");
    expect((await interactions(value.owner.workspaceId))[0]).toMatchObject({
      terminal_delivery_state: "completed",
    });
  }, 60_000);

  test("posts no streamed commentary and delivers the streamed final once as the turn result", async () => {
    if (!available) return;
    const value = await fixture();
    await postEvent(value.app, {
      teamId: value.teamId,
      eventId: `E_STREAMED_PHASE_${crypto.randomUUID()}`,
      event: {
        type: "message",
        channel_type: "im",
        user: value.ownerSlackUserId,
        channel: "D_STREAMED_PHASE",
        ts: "1746000000.000001",
        text: "Check the deploy",
      },
    });
    await drainAll(value.deps);
    const [route] = await interactions(value.owner.workspaceId);
    const postsBefore = value.slack.posts.length;
    const answer = "The deploy is healthy in every region.";

    // The worker streams one completion per provider message, each committed
    // before the turn settles, so the pump runs between every one of them.
    for (const payload of [
      { text: "Checking the deploy logs.", messageId: "msg_progress_1", phase: "commentary" },
      { text: "Still checking the last region.", messageId: "msg_progress_2", phase: "commentary" },
      { text: answer, messageId: "msg_answer", phase: "final_answer" },
    ]) {
      await appendSessionEvents(client.db, value.owner.workspaceId, route!.session_id, [
        { type: "agent.message.completed", payload },
      ]);
      await drainAll(value.deps);
      expect(value.slack.posts).toHaveLength(postsBefore);
      expect((await interactions(value.owner.workspaceId))[0]).toMatchObject({
        progress_count: 0,
        terminal_delivery_state: "open",
      });
    }

    await appendSessionEvents(client.db, value.owner.workspaceId, route!.session_id, [
      { type: "turn.completed", payload: { output: answer } },
    ]);
    await drainAll(value.deps);
    // One final post (not a progress slot), so it carries the requester
    // mention in production instead of editing it onto an earlier post.
    expect(value.slack.posts.slice(postsBefore).map((post) => post.text)).toEqual([answer]);
    expect((await interactions(value.owner.workspaceId))[0]).toMatchObject({
      progress_count: 0,
      terminal_delivery_state: "completed",
    });
    expect(await drainSlackInteractionsOnce(value.deps)).toBe(false);
  }, 60_000);

  test("posts the reply to a message whose turn waits for input and stays open for the result", async () => {
    if (!available) return;
    const value = await fixture();
    await postEvent(value.app, {
      teamId: value.teamId,
      eventId: `E_WAIT_REPLY_${crypto.randomUUID()}`,
      event: {
        type: "message",
        channel_type: "im",
        user: value.ownerSlackUserId,
        channel: "D_WAIT_REPLY",
        ts: "1746000000.000002",
        text: "How far along are the reviews?",
      },
    });
    await drainAll(value.deps);
    const [route] = await interactions(value.owner.workspaceId);
    const postsBefore = value.slack.posts.length;
    const status = "Two of the ten reviews are done; the rest are still running.";

    // The status answer shares its response with the wait_for_input call, so
    // it streams as commentary; the settlement records it as the reply.
    await appendSessionEvents(client.db, value.owner.workspaceId, route!.session_id, [
      {
        type: "agent.message.completed",
        payload: { text: status, messageId: "msg_status", phase: "commentary" },
      },
      { type: "turn.completed", payload: { output: "", reply: status } },
    ]);
    await drainAll(value.deps);
    expect(value.slack.posts.slice(postsBefore).map((post) => post.text)).toEqual([status]);
    expect((await interactions(value.owner.workspaceId))[0]).toMatchObject({
      progress_count: 0,
      terminal_delivery_state: "open",
    });
    expect(await drainSlackInteractionsOnce(value.deps)).toBe(false);

    const result = "All ten reviews are done: two modules need changes.";
    await appendSessionEvents(client.db, value.owner.workspaceId, route!.session_id, [
      {
        type: "agent.message.completed",
        payload: { text: result, messageId: "msg_result", phase: "final_answer" },
      },
      { type: "turn.completed", payload: { output: result } },
    ]);
    await drainAll(value.deps);
    expect(value.slack.posts.slice(postsBefore).map((post) => post.text)).toEqual([status, result]);
    expect((await interactions(value.owner.workspaceId))[0]).toMatchObject({
      terminal_delivery_state: "completed",
    });
  }, 60_000);

  test("terminalizes permanent Slack delivery errors without retrying", async () => {
    if (!available) return;
    const value = await fixture();
    await postEvent(value.app, {
      teamId: value.teamId,
      eventId: `E_PERMANENT_${crypto.randomUUID()}`,
      event: {
        type: "message",
        channel_type: "im",
        user: value.ownerSlackUserId,
        channel: "D_PERMANENT",
        ts: "1750000000.000001",
        text: "Start a task before permanent delivery failure",
      },
    });
    await drainAll(value.deps);
    const [route] = await interactions(value.owner.workspaceId);
    value.slack.failuresByText.set("Permanent delivery result", {
      error: "cannot_reply_to_message",
    });
    await appendSessionEvents(client.db, value.owner.workspaceId, route!.session_id, [
      {
        type: "turn.completed",
        payload: { output: "Permanent delivery result" },
      },
    ]);

    expect(await drainSlackInteractionsOnce(value.deps)).toBe(true);
    expect(await drainSlackInteractionsOnce(value.deps)).toBe(false);
    expect(
      value.slack.posts.filter((post) => post.text.includes("Permanent delivery result")),
    ).toHaveLength(0);
    expect(value.slack.calls.filter((call) => call.method === "chat.postMessage")).toHaveLength(2);
    const [delivery] = await shared!.admin<
      {
        terminal_delivery_state: string;
        delivery_attempt_count: number;
        delivery_last_error_code: string;
      }[]
    >`
      select terminal_delivery_state, delivery_attempt_count, delivery_last_error_code
      from slack_interactions where id = ${route!.id}`;
    expect(delivery).toEqual({
      terminal_delivery_state: "failed",
      delivery_attempt_count: 1,
      delivery_last_error_code: "cannot_reply_to_message",
    });
  });

  test("durably honors Slack Retry-After before retrying a rate-limited delivery", async () => {
    if (!available) return;
    const value = await fixture();
    await postEvent(value.app, {
      teamId: value.teamId,
      eventId: `E_RATE_LIMIT_${crypto.randomUUID()}`,
      event: {
        type: "message",
        channel_type: "im",
        user: value.ownerSlackUserId,
        channel: "D_RATE_LIMIT",
        ts: "1760000000.000001",
        text: "Start a task before a rate limit",
      },
    });
    await drainAll(value.deps);
    const [route] = await interactions(value.owner.workspaceId);
    value.slack.failuresByText.set("Rate limited result", {
      status: 429,
      retryAfterSeconds: 30,
    });
    await appendSessionEvents(client.db, value.owner.workspaceId, route!.session_id, [
      { type: "turn.completed", payload: { output: "Rate limited result" } },
    ]);

    const before = Date.now();
    expect(await drainSlackInteractionsOnce(value.deps)).toBe(true);
    expect(await drainSlackInteractionsOnce(value.deps)).toBe(false);
    const [deferred] = await shared!.admin<
      {
        terminal_delivery_state: string;
        delivery_retry_at: Date;
        delivery_last_error_code: string;
      }[]
    >`
      select terminal_delivery_state, delivery_retry_at, delivery_last_error_code
      from slack_interactions where id = ${route!.id}`;
    expect(deferred!.terminal_delivery_state).toBe("open");
    expect(new Date(deferred!.delivery_retry_at).getTime()).toBeGreaterThanOrEqual(before + 29_000);
    expect(deferred!.delivery_last_error_code).toBe("http_429");
    expect(
      value.slack.posts.filter((post) => post.text.includes("Rate limited result")),
    ).toHaveLength(0);

    value.slack.failuresByText.delete("Rate limited result");
    await expireSlackProviderCooldown(value);
    await shared!.admin`
      update slack_interactions set delivery_retry_at = now() where id = ${route!.id}`;
    expect(await drainSlackInteractionsOnce(value.deps)).toBe(true);
    expect(await drainSlackInteractionsOnce(value.deps)).toBe(false);
    expect(
      value.slack.posts.filter((post) => post.text.includes("Rate limited result")),
    ).toHaveLength(1);
    expect(value.slack.calls.filter((call) => call.method === "chat.postMessage")).toHaveLength(3);
    expect((await interactions(value.owner.workspaceId))[0]).toMatchObject({
      terminal_delivery_state: "completed",
    });
  });

  test("posts Markdown results in Slack formatting and stores the Markdown exact apart from provider markup", async () => {
    if (!available) return;
    const value = await fixture();
    await postEvent(value.app, {
      teamId: value.teamId,
      eventId: `E_MRKDWN_${crypto.randomUUID()}`,
      event: {
        type: "message",
        channel_type: "im",
        user: value.ownerSlackUserId,
        channel: "D_MRKDWN",
        ts: "1761000000.000001",
        text: "Check the deploy and summarize it",
      },
    });
    await drainAll(value.deps);
    const [route] = await interactions(value.owner.workspaceId);
    const postsBefore = value.slack.posts.length;
    const progress = "**Checking** the [deploy dashboard](https://example.com/deploys).";
    const output = [
      "## Deploy check",
      "**Healthy** in every region. \ue200cite\ue202turn1search0\ue201",
      "See [status](https://status.example.com/eu?region=north&utm_source=openai). \ue200cite\ue202\ue202",
      "- Error rate is flat",
      "",
      "```bash",
      "echo **kept** [as](https://written.example)",
      "```",
    ].join("\n");
    // What the session stores: the model's Markdown byte for byte, without
    // only the web-search citation handles and the search's link tracking.
    const storedOutput = [
      "## Deploy check",
      "**Healthy** in every region.",
      "See [status](https://status.example.com/eu?region=north).",
      "- Error rate is flat",
      "",
      "```bash",
      "echo **kept** [as](https://written.example)",
      "```",
    ].join("\n");

    await appendSessionEvents(client.db, value.owner.workspaceId, route!.session_id, [
      { type: "agent.message.completed", payload: { text: progress } },
    ]);
    await drainAll(value.deps);
    await appendSessionEvents(client.db, value.owner.workspaceId, route!.session_id, [
      { type: "turn.completed", payload: { output } },
    ]);
    await drainAll(value.deps);

    expect(value.slack.posts.slice(postsBefore).map((post) => post.text)).toEqual([
      "*Checking* the <https://example.com/deploys|deploy dashboard>.",
      [
        "*Deploy check*",
        "*Healthy* in every region.",
        "See <https://status.example.com/eu?region=north|status>.",
        "• Error rate is flat",
        "",
        "```",
        "echo **kept** [as](https://written.example)",
        "```",
      ].join("\n"),
    ]);
    // Formatting happens at the Slack sink only: the session keeps the
    // Markdown the model wrote, which is what the console renders.
    const stored = await shared!.admin<{ type: string; text: string }[]>`
      select type, coalesce(payload ->> 'text', payload ->> 'output') as text
      from session_events
      where session_id = ${route!.session_id}
        and type in ('agent.message.completed', 'turn.completed')
      order by sequence`;
    expect(stored).toEqual([
      { type: "agent.message.completed", text: progress },
      { type: "turn.completed", text: storedOutput },
    ]);
    expect((await interactions(value.owner.workspaceId))[0]).toMatchObject({
      terminal_delivery_state: "completed",
    });
  });

  test("coalesces a Markdown progress post into the result without a second post", async () => {
    if (!available) return;
    const value = await fixture();
    await postEvent(value.app, {
      teamId: value.teamId,
      eventId: `E_MRKDWN_COALESCE_${crypto.randomUUID()}`,
      event: {
        type: "message",
        channel_type: "im",
        user: value.ownerSlackUserId,
        channel: "D_MRKDWN_COALESCE",
        ts: "1761500000.000001",
        text: "Is the deploy healthy?",
      },
    });
    await drainAll(value.deps);
    const [route] = await interactions(value.owner.workspaceId);
    const postsBefore = value.slack.posts.length;
    const updatesBefore = value.slack.calls.filter((call) => call.method === "chat.update").length;
    const answer = "## Deploy\n**Healthy.** See [the dashboard](https://example.com/deploys).";
    const formatted = "*Deploy*\n*Healthy.* See <https://example.com/deploys|the dashboard>.";

    await appendSessionEvents(client.db, value.owner.workspaceId, route!.session_id, [
      { type: "agent.message.completed", payload: { text: answer } },
    ]);
    await drainAll(value.deps);
    expect(value.slack.posts.slice(postsBefore).map((post) => post.text)).toEqual([formatted]);
    const progressPost = value.slack.posts.at(-1)!;
    const updatesOf = (timestamp: string) =>
      value.slack.calls.filter(
        (call) => call.method === "chat.update" && call.timestamp === timestamp,
      ).length;

    // The progress reconciliation renders the same formatted bytes under the
    // progress operation, so the ledger finds the completed post instead of
    // conflicting, and the terminal update rewrites that one message. The only
    // other update is the first message losing its Stop button.
    await appendSessionEvents(client.db, value.owner.workspaceId, route!.session_id, [
      { type: "turn.completed", payload: { output: answer } },
    ]);
    await drainAll(value.deps);
    expect(value.slack.posts.slice(postsBefore).map((post) => post.text)).toEqual([formatted]);
    expect(updatesOf(progressPost.timestamp)).toBe(1);
    expect(updatesOf(value.slack.posts[0]!.timestamp)).toBe(1);
    expect(value.slack.calls.filter((call) => call.method === "chat.update").length).toBe(
      updatesBefore + 2,
    );
    expect((await interactions(value.owner.workspaceId))[0]).toMatchObject({
      terminal_delivery_state: "completed",
    });
  });

  test("keeps the unformatted bytes an earlier release bound to a Slack post operation", async () => {
    if (!available) return;
    const value = await fixture();
    await postEvent(value.app, {
      teamId: value.teamId,
      eventId: `E_MRKDWN_LEGACY_${crypto.randomUUID()}`,
      event: {
        type: "message",
        channel_type: "im",
        user: value.ownerSlackUserId,
        channel: "D_MRKDWN_LEGACY",
        ts: "1762000000.000001",
        text: "Do we need a rollback?",
      },
    });
    await drainAll(value.deps);
    const [route] = await interactions(value.owner.workspaceId);
    const output =
      "**Rollback** is not needed. See [the incident](https://example.com/incidents/7).";
    const formatted =
      "*Rollback* is not needed. See <https://example.com/incidents/7|the incident>.";
    value.slack.failuresByText.set("is not needed", { status: 429, retryAfterSeconds: 30 });
    await appendSessionEvents(client.db, value.owner.workspaceId, route!.session_id, [
      { type: "turn.completed", payload: { output } },
    ]);
    expect(await drainSlackInteractionsOnce(value.deps)).toBe(true);
    const attempted = value.slack.postAttempts.at(-1)!;
    expect(attempted.text).toBe(formatted);
    const operationId = attempted.clientMessageId!;
    const digestOf = (text: string) =>
      createHmac("sha256", environmentsEncryptionKeyBytes(value.deps.settings)!)
        .update(
          JSON.stringify({
            operationId,
            connectionId: value.connectionId,
            targetKind: "channel",
            targetId: attempted.channel,
            threadTimestamp: attempted.threadTimestamp || null,
            text,
            blocks: null,
          }),
        )
        .digest("hex");
    const [claimed] = await shared!.admin<{ request_digest: string; status: string }[]>`
      select request_digest, status from slack_bot_post_operations
      where connection_id = ${value.connectionId} and operation_id = ${operationId}`;
    expect(claimed).toEqual({ request_digest: digestOf(formatted), status: "pending" });

    // Seed the claim an older release would have left for this same operation:
    // bound to the unformatted bytes, with its provider call rejected.
    await shared!.admin`
      update slack_bot_post_operations set request_digest = ${digestOf(output)}
      where connection_id = ${value.connectionId} and operation_id = ${operationId}`;
    value.slack.failuresByText.clear();
    await expireSlackProviderCooldown(value);
    await shared!.admin`
      update slack_interactions set delivery_retry_at = now() where id = ${route!.id}`;
    const postsBefore = value.slack.posts.length;
    expect(await drainSlackInteractionsOnce(value.deps)).toBe(true);
    expect(await drainSlackInteractionsOnce(value.deps)).toBe(false);

    // The retry keeps the bound bytes under the same operation instead of
    // conflicting on every attempt, and no second message is posted.
    expect(value.slack.posts.slice(postsBefore)).toEqual([
      expect.objectContaining({ text: output, clientMessageId: operationId }),
    ]);
    const [completed] = await shared!.admin<{ request_digest: string; status: string }[]>`
      select request_digest, status from slack_bot_post_operations
      where connection_id = ${value.connectionId} and operation_id = ${operationId}`;
    expect(completed).toEqual({ request_digest: digestOf(output), status: "completed" });
    expect((await interactions(value.owner.workspaceId))[0]).toMatchObject({
      terminal_delivery_state: "completed",
    });
  });

  test("keeps the formatting an earlier release bound before Claude citation tags were rewritten", async () => {
    if (!available) return;
    const value = await fixture();
    await postEvent(value.app, {
      teamId: value.teamId,
      eventId: `E_MRKDWN_CITE_${crypto.randomUUID()}`,
      event: {
        type: "message",
        channel_type: "im",
        user: value.ownerSlackUserId,
        channel: "D_MRKDWN_CITE",
        ts: "1762000000.000002",
        text: "Is a rollback needed?",
      },
    });
    await drainAll(value.deps);
    const [route] = await interactions(value.owner.workspaceId);
    // Written with an escape so tools acting on the tags leave this file alone.
    const output =
      '**Rollback** is not needed: \u003ccite index="1-2">"the deploy was healthy"\u003c/cite>.';
    const formatted = slackMrkdwnFromMarkdown(output);
    const earlier = slackMrkdwnKeepingClaudeCiteTags(output);
    expect(formatted).toBe('*Rollback* is not needed: "the deploy was healthy".');
    expect(new Set([output, formatted, earlier]).size).toBe(3);
    value.slack.failuresByText.set("is not needed", { status: 429, retryAfterSeconds: 30 });
    await appendSessionEvents(client.db, value.owner.workspaceId, route!.session_id, [
      { type: "turn.completed", payload: { output } },
    ]);
    expect(await drainSlackInteractionsOnce(value.deps)).toBe(true);
    const attempted = value.slack.postAttempts.at(-1)!;
    expect(attempted.text).toBe(formatted);
    const operationId = attempted.clientMessageId!;
    const digestOf = (text: string) =>
      createHmac("sha256", environmentsEncryptionKeyBytes(value.deps.settings)!)
        .update(
          JSON.stringify({
            operationId,
            connectionId: value.connectionId,
            targetKind: "channel",
            targetId: attempted.channel,
            threadTimestamp: attempted.threadTimestamp || null,
            text,
            blocks: null,
          }),
        )
        .digest("hex");

    // The claim the previous release would have left: its formatting, which
    // kept the tags, with the provider call rejected.
    await shared!.admin`
      update slack_bot_post_operations set request_digest = ${digestOf(earlier)}
      where connection_id = ${value.connectionId} and operation_id = ${operationId}`;
    value.slack.failuresByText.clear();
    await expireSlackProviderCooldown(value);
    await shared!.admin`
      update slack_interactions set delivery_retry_at = now() where id = ${route!.id}`;
    const postsBefore = value.slack.posts.length;
    expect(await drainSlackInteractionsOnce(value.deps)).toBe(true);
    expect(await drainSlackInteractionsOnce(value.deps)).toBe(false);

    // The retry keeps the bound bytes under the same operation, and posts once.
    expect(value.slack.posts.slice(postsBefore)).toEqual([
      expect.objectContaining({ text: earlier, clientMessageId: operationId }),
    ]);
    const [completed] = await shared!.admin<{ request_digest: string; status: string }[]>`
      select request_digest, status from slack_bot_post_operations
      where connection_id = ${value.connectionId} and operation_id = ${operationId}`;
    expect(completed).toEqual({ request_digest: digestOf(earlier), status: "completed" });
  });

  test("keeps the formatting an earlier release bound before source links lost hosted-search tracking", async () => {
    if (!available) return;
    const value = await fixture();
    await postEvent(value.app, {
      teamId: value.teamId,
      eventId: `E_MRKDWN_TRACKING_${crypto.randomUUID()}`,
      event: {
        type: "message",
        channel_type: "im",
        user: value.ownerSlackUserId,
        channel: "D_MRKDWN_TRACKING",
        ts: "1762000000.000003",
        text: "Which rule applies?",
      },
    });
    await drainAll(value.deps);
    const [route] = await interactions(value.owner.workspaceId);
    const output =
      "**Rule 4-1** applies ([example.com](https://example.com/rules/4-1?_t_q=which+rule&utm_source=openai)).";
    const storedNow = "**Rule 4-1** applies ([example.com](https://example.com/rules/4-1)).";
    const formatted = slackMrkdwnFromMarkdown(output);
    const earlier = slackMrkdwnKeepingProviderTracking(output);
    expect(formatted).toBe("*Rule 4-1* applies (<https://example.com/rules/4-1|example.com>).");
    expect(new Set([output, formatted, earlier]).size).toBe(3);
    // A current release stores the answer without the tracking and posts the
    // same formatting, so only an answer an earlier release stored raw can
    // have an operation bound to the tracked bytes.
    expect(slackMrkdwnFromMarkdown(storedNow)).toBe(formatted);
    expect(slackMrkdwnKeepingProviderTracking(storedNow)).toBe(formatted);
    value.slack.failuresByText.set("applies", { status: 429, retryAfterSeconds: 30 });
    await appendSessionEvents(client.db, value.owner.workspaceId, route!.session_id, [
      { type: "turn.completed", payload: { output } },
    ]);
    const storedOutput = () => shared!.admin<{ output: string }[]>`
      select payload ->> 'output' as output from session_events
      where session_id = ${route!.session_id} and type = 'turn.completed'`;
    expect(await storedOutput()).toEqual([{ output: storedNow }]);
    // The answer as the earlier release stored it, before stored answers lost
    // the search's tracking: the raw bytes the model wrote.
    await shared!.admin`
      update session_events set payload = jsonb_set(payload, '{output}', to_jsonb(${output}::text))
      where session_id = ${route!.session_id} and type = 'turn.completed'`;
    expect(await storedOutput()).toEqual([{ output }]);
    expect(await drainSlackInteractionsOnce(value.deps)).toBe(true);
    const attempted = value.slack.postAttempts.at(-1)!;
    expect(attempted.text).toBe(formatted);
    const operationId = attempted.clientMessageId!;
    const digestOf = (text: string) =>
      createHmac("sha256", environmentsEncryptionKeyBytes(value.deps.settings)!)
        .update(
          JSON.stringify({
            operationId,
            connectionId: value.connectionId,
            targetKind: "channel",
            targetId: attempted.channel,
            threadTimestamp: attempted.threadTimestamp || null,
            text,
            blocks: null,
          }),
        )
        .digest("hex");

    // The claim the previous release would have left: its formatting, which
    // kept the tracking, with the provider call rejected.
    await shared!.admin`
      update slack_bot_post_operations set request_digest = ${digestOf(earlier)}
      where connection_id = ${value.connectionId} and operation_id = ${operationId}`;
    value.slack.failuresByText.clear();
    await expireSlackProviderCooldown(value);
    await shared!.admin`
      update slack_interactions set delivery_retry_at = now() where id = ${route!.id}`;
    const postsBefore = value.slack.posts.length;
    expect(await drainSlackInteractionsOnce(value.deps)).toBe(true);
    expect(await drainSlackInteractionsOnce(value.deps)).toBe(false);

    // The retry keeps the bound bytes under the same operation, and posts once.
    expect(value.slack.posts.slice(postsBefore)).toEqual([
      expect.objectContaining({ text: earlier, clientMessageId: operationId }),
    ]);
    const [completed] = await shared!.admin<{ request_digest: string; status: string }[]>`
      select request_digest, status from slack_bot_post_operations
      where connection_id = ${value.connectionId} and operation_id = ${operationId}`;
    expect(completed).toEqual({ request_digest: digestOf(earlier), status: "completed" });
  });

  test("keeps the formatting an earlier release bound before tables and Opengeni links were rewritten", async () => {
    if (!available) return;
    const value = await fixture();
    await postEvent(value.app, {
      teamId: value.teamId,
      eventId: `E_MRKDWN_OBJECTS_${crypto.randomUUID()}`,
      event: {
        type: "message",
        channel_type: "im",
        user: value.ownerSlackUserId,
        channel: "D_MRKDWN_OBJECTS",
        ts: "1762000000.000004",
        text: "Which rule applies?",
      },
    });
    await drainAll(value.deps);
    const [route] = await interactions(value.owner.workspaceId);
    const output = [
      "**Rule 4-1** applies ([example.com](https://example.com/rules/4-1?utm_source=openai)):",
      "",
      "| Rule | Fee |",
      "| --- | --- |",
      "| 4-1 | 10 |",
      "",
      "![Fee chart](artifact:5b2905c5-68c6-4d43-9c30-fdcefbd3a74e)",
    ].join("\n");
    // Delivery links Opengeni objects to the console, in this chat's workspace.
    const baseUrl = value.deps.settings.webBaseUrl ?? value.deps.settings.publicBaseUrl;
    expect(baseUrl).toBeTruthy();
    const formatted = slackMrkdwnFromMarkdown(
      output,
      slackObjectLinkUrl({
        baseUrl,
        workspaceId: value.owner.workspaceId,
        sessionId: route!.session_id,
      }),
    );
    const earlier = slackMrkdwnKeepingObjectLinks(output);
    expect(formatted).toBe(
      [
        "*Rule 4-1* applies (<https://example.com/rules/4-1|example.com>):",
        "",
        "```",
        "Rule | Fee",
        "-----|----",
        "4-1  | 10",
        "```",
        "",
        `<${new URL(`/workspaces/${value.owner.workspaceId}/artifacts/files/5b2905c5-68c6-4d43-9c30-fdcefbd3a74e?fromSession=${route!.session_id}`, baseUrl!).toString()}|Fee chart>`,
      ].join("\n"),
    );
    // Every earlier rendering differs, so only this one can match the claim.
    expect(
      new Set([
        output,
        formatted,
        earlier,
        slackMrkdwnKeepingProviderTracking(output),
        slackMrkdwnKeepingClaudeCiteTags(output),
      ]).size,
    ).toBe(4);
    value.slack.failuresByText.set("applies", { status: 429, retryAfterSeconds: 30 });
    await appendSessionEvents(client.db, value.owner.workspaceId, route!.session_id, [
      { type: "turn.completed", payload: { output } },
    ]);
    expect(await drainSlackInteractionsOnce(value.deps)).toBe(true);
    const attempted = value.slack.postAttempts.at(-1)!;
    expect(attempted.text).toBe(formatted);
    const operationId = attempted.clientMessageId!;
    const digestOf = (text: string) =>
      createHmac("sha256", environmentsEncryptionKeyBytes(value.deps.settings)!)
        .update(
          JSON.stringify({
            operationId,
            connectionId: value.connectionId,
            targetKind: "channel",
            targetId: attempted.channel,
            threadTimestamp: attempted.threadTimestamp || null,
            text,
            blocks: null,
          }),
        )
        .digest("hex");

    // The claim the previous release would have left: its formatting, which
    // kept tables and Opengeni links as written, with the provider call rejected.
    await shared!.admin`
      update slack_bot_post_operations set request_digest = ${digestOf(earlier)}
      where connection_id = ${value.connectionId} and operation_id = ${operationId}`;
    value.slack.failuresByText.clear();
    await expireSlackProviderCooldown(value);
    await shared!.admin`
      update slack_interactions set delivery_retry_at = now() where id = ${route!.id}`;
    const postsBefore = value.slack.posts.length;
    expect(await drainSlackInteractionsOnce(value.deps)).toBe(true);
    expect(await drainSlackInteractionsOnce(value.deps)).toBe(false);

    // The retry keeps the bound bytes under the same operation, and posts once.
    expect(value.slack.posts.slice(postsBefore)).toEqual([
      expect.objectContaining({ text: earlier, clientMessageId: operationId }),
    ]);
    const [completed] = await shared!.admin<{ request_digest: string; status: string }[]>`
      select request_digest, status from slack_bot_post_operations
      where connection_id = ${value.connectionId} and operation_id = ${operationId}`;
    expect(completed).toEqual({ request_digest: digestOf(earlier), status: "completed" });
  });

  test("posts one bounded pointer card when a worker the human started needs input", async () => {
    if (!available) return;
    const value = await fixture({ slackOrchestrationNotices: { childRequiresAction: true } });
    await postEvent(value.app, {
      teamId: value.teamId,
      eventId: `E_CHILD_BLOCKED_${crypto.randomUUID()}`,
      event: {
        type: "message",
        channel_type: "im",
        user: value.ownerSlackUserId,
        channel: "D_CHILD_BLOCKED",
        ts: "1770000000.000001",
        text: "Orchestrate some workers",
      },
    });
    await drainAll(value.deps);
    const [route] = await interactions(value.owner.workspaceId);
    const postsBefore = value.slack.posts.length;
    const childSessionId = crypto.randomUUID();
    const childTurnId = crypto.randomUUID();
    const added = await addSessionSystemUpdate(client.db, {
      accountId: value.owner.accountId,
      workspaceId: value.owner.workspaceId,
      sessionId: route!.session_id,
      kind: "child_requires_action",
      classification: "action_required",
      sourceId: childSessionId,
      dedupeKey: `child-requires-action:${childSessionId}:${childTurnId}:1`,
      summary: `Worker ${childSessionId} is blocked and needs input (turn ${childTurnId}).`,
      payload: {
        type: "child_requires_action",
        childSessionId,
        childTurnId,
        childTurnGeneration: 1,
        requests: [
          {
            kind: "human_input",
            requestId: crypto.randomUUID(),
            questionCount: 2,
            firstQuestion: "Which environment should I deploy to?",
            allowSkip: false,
            expiresAt: null,
          },
        ],
        truncated: false,
      },
    });
    expect(added.added).toBe(true);

    expect(await drainSlackInteractionsOnce(value.deps)).toBe(true);
    const delivered = value.slack.posts.slice(postsBefore);
    expect(delivered).toHaveLength(1);
    expect(delivered[0]!.text).toBe(
      [
        "A worker you started needs input.",
        "> Which environment should I deploy to? (+1 more)",
        `<https://app.example.test/workspaces/${value.owner.workspaceId}/sessions/${childSessionId}|Open in Opengeni>`,
      ].join("\n"),
    );
    expect(delivered[0]!.threadTimestamp).toBe("1770000000.000001");
    expect(delivered[0]!.text).not.toContain(childTurnId);
    expect((await interactions(value.owner.workspaceId))[0]).toMatchObject({
      terminal_delivery_state: "open",
    });

    // A reaper retry that lost the delivery cursor reuses the same durable post
    // operation instead of announcing the blocked worker a second time.
    await shared!.admin`
      update slack_interactions
      set last_delivered_session_event_sequence = 0,
          delivery_claim_holder_id = null,
          delivery_claim_expires_at = null,
          delivery_retry_at = null,
          updated_at = now()
      where id = ${route!.id}`;
    expect(await drainSlackInteractionsOnce(value.deps)).toBe(true);
    expect(await drainSlackInteractionsOnce(value.deps)).toBe(false);
    expect(value.slack.posts.slice(postsBefore)).toHaveLength(1);
    const [operations] = await shared!.admin<{ count: number }[]>`
      select count(*)::int as count
      from slack_bot_post_operations
      where workspace_id = ${value.owner.workspaceId}
        and target_id = 'D_CHILD_BLOCKED'`;
    expect(operations?.count).toBe(2);
  }, 60_000);

  test("stays quiet for deferred child lifecycle notices", async () => {
    if (!available) return;
    // The workspace opted in, so silence here is the notice-kind filter rather
    // than the per-workspace switch.
    const value = await fixture({ slackOrchestrationNotices: { childRequiresAction: true } });
    await postEvent(value.app, {
      teamId: value.teamId,
      eventId: `E_CHILD_QUIET_${crypto.randomUUID()}`,
      event: {
        type: "message",
        channel_type: "im",
        user: value.ownerSlackUserId,
        channel: "D_CHILD_QUIET",
        ts: "1771000000.000001",
        text: "Orchestrate some quiet workers",
      },
    });
    await drainAll(value.deps);
    const [route] = await interactions(value.owner.workspaceId);
    const postsBefore = value.slack.posts.length;
    const childSessionId = crypto.randomUUID();
    const childTurnId = crypto.randomUUID();
    const deferred = [
      {
        kind: "child_progress" as const,
        classification: "info" as const,
        dedupeKey: `child-progress:${childSessionId}:${crypto.randomUUID()}`,
        payload: {
          type: "child_progress" as const,
          childSessionId,
          goalId: crypto.randomUUID(),
          objectiveRevision: 1,
          operationId: crypto.randomUUID(),
          progressNote: "Halfway through the migration",
        },
      },
      {
        kind: "child_waiting_capacity" as const,
        classification: "info" as const,
        dedupeKey: `child-waiting-capacity:${childSessionId}:${crypto.randomUUID()}`,
        payload: {
          type: "child_waiting_capacity" as const,
          childSessionId,
          childTurnId,
          provider: "codex" as const,
          nextCheckAt: null,
        },
      },
      {
        kind: "child_requires_action_resolved" as const,
        classification: "info" as const,
        dedupeKey: `child-requires-action-resolved:${childSessionId}:${childTurnId}:1:${crypto.randomUUID()}`,
        payload: {
          type: "child_requires_action_resolved" as const,
          childSessionId,
          childTurnId,
          childTurnGeneration: 1,
          requestId: crypto.randomUUID(),
          approvalId: null,
          outcome: "answered" as const,
          respondedByKind: "human" as const,
        },
      },
      {
        kind: "child_paused" as const,
        classification: "action_required" as const,
        dedupeKey: `child-paused:${childSessionId}:${crypto.randomUUID()}`,
        payload: {
          type: "child_paused" as const,
          childSessionId,
          operationId: crypto.randomUUID(),
          actorKind: "human" as const,
          reason: null,
        },
      },
    ];
    for (const notice of deferred) {
      const added = await addSessionSystemUpdate(client.db, {
        accountId: value.owner.accountId,
        workspaceId: value.owner.workspaceId,
        sessionId: route!.session_id,
        sourceId: childSessionId,
        summary: `Worker ${childSessionId} lifecycle notice.`,
        ...notice,
      });
      expect(added.added).toBe(true);
    }

    await drainAll(value.deps);
    expect(value.slack.posts.slice(postsBefore)).toHaveLength(0);
  }, 60_000);

  test("posts one bounded line when a goal pauses for budget or the continuation cap", async () => {
    if (!available) return;
    const value = await fixture({ slackOrchestrationNotices: { goalPaused: true } });
    await postEvent(value.app, {
      teamId: value.teamId,
      eventId: `E_GOAL_PAUSED_${crypto.randomUUID()}`,
      event: {
        type: "message",
        channel_type: "im",
        user: value.ownerSlackUserId,
        channel: "D_GOAL_PAUSED",
        ts: "1772000000.000001",
        text: "Run a long goal",
      },
    });
    await drainAll(value.deps);
    const [route] = await interactions(value.owner.workspaceId);
    const postsBefore = value.slack.posts.length;
    const goalId = crypto.randomUUID();
    const sessionLink = `<https://app.example.test/workspaces/${value.owner.workspaceId}/sessions/${route!.session_id}|Open in Opengeni>`;

    await appendSessionEvents(client.db, value.owner.workspaceId, route!.session_id, [
      { type: "goal.paused", payload: { goalId, actor: "system", reason: "limits" } },
    ]);
    await drainAll(value.deps);
    expect(value.slack.posts.slice(postsBefore).map((post) => post.text)).toEqual([
      `Goal paused (budget). ${sessionLink}`,
    ]);

    await appendSessionEvents(client.db, value.owner.workspaceId, route!.session_id, [
      {
        type: "goal.paused",
        payload: { goalId, actor: "system", reason: "max_auto_continuations" },
      },
    ]);
    await drainAll(value.deps);
    expect(value.slack.posts.slice(postsBefore).map((post) => post.text)).toEqual([
      `Goal paused (budget). ${sessionLink}`,
      `Goal paused (continuation cap). ${sessionLink}`,
    ]);

    // Human/API/agent pauses are decisions the human already made, no_progress
    // is not a stop they must act on, and a resume is never announced. The
    // prototype keys are there because the announced set is a two-reason
    // invariant and its lookup must not answer for `constructor` or friends.
    await appendSessionEvents(client.db, value.owner.workspaceId, route!.session_id, [
      { type: "goal.paused", payload: { goalId, actor: "api", reason: "api" } },
      { type: "goal.paused", payload: { goalId, actor: "api", reason: "user_pause" } },
      { type: "goal.paused", payload: { goalId, actor: "agent", reason: "agent" } },
      { type: "goal.paused", payload: { goalId, actor: "system", reason: "no_progress" } },
      { type: "goal.paused", payload: { goalId, actor: "system", reason: "constructor" } },
      { type: "goal.paused", payload: { goalId, actor: "system", reason: "toString" } },
      { type: "goal.resumed", payload: { goalId, actor: "api", reason: "api" } },
    ]);
    await drainAll(value.deps);
    expect(value.slack.posts.slice(postsBefore)).toHaveLength(2);
  }, 60_000);

  test("stays quiet for a blocked worker that was already unblocked", async () => {
    if (!available) return;
    const value = await fixture({ slackOrchestrationNotices: { childRequiresAction: true } });
    await postEvent(value.app, {
      teamId: value.teamId,
      eventId: `E_CHILD_RESOLVED_${crypto.randomUUID()}`,
      event: {
        type: "message",
        channel_type: "im",
        user: value.ownerSlackUserId,
        channel: "D_CHILD_RESOLVED",
        ts: "1774000000.000001",
        text: "Orchestrate a worker that answers itself",
      },
    });
    await drainAll(value.deps);
    const [route] = await interactions(value.owner.workspaceId);
    let postsBefore = value.slack.posts.length;
    const childSessionId = crypto.randomUUID();
    const childTurnId = crypto.randomUUID();
    const blocked = async (childTurnGeneration: number) => {
      const added = await addSessionSystemUpdate(client.db, {
        accountId: value.owner.accountId,
        workspaceId: value.owner.workspaceId,
        sessionId: route!.session_id,
        kind: "child_requires_action",
        classification: "action_required",
        sourceId: childSessionId,
        dedupeKey: `child-requires-action:${childSessionId}:${childTurnId}:${childTurnGeneration}`,
        summary: `Worker ${childSessionId} is blocked and needs input (turn ${childTurnId}).`,
        payload: {
          type: "child_requires_action",
          childSessionId,
          childTurnId,
          childTurnGeneration,
          requests: [
            {
              kind: "human_input",
              requestId: crypto.randomUUID(),
              questionCount: 1,
              firstQuestion: "Which environment should I deploy to?",
              allowSkip: false,
              expiresAt: null,
            },
          ],
          truncated: false,
        },
      });
      expect(added.added).toBe(true);
      return added.update.id;
    };

    const resolve = async (childTurnGeneration: number) => {
      const resolved = await addSessionSystemUpdate(client.db, {
        accountId: value.owner.accountId,
        workspaceId: value.owner.workspaceId,
        sessionId: route!.session_id,
        kind: "child_requires_action_resolved",
        classification: "info",
        sourceId: childSessionId,
        dedupeKey: `child-requires-action-resolved:${childSessionId}:${childTurnId}:${childTurnGeneration}`,
        summary: `Worker ${childSessionId} was answered.`,
        payload: {
          type: "child_requires_action_resolved",
          childSessionId,
          childTurnId,
          childTurnGeneration,
          requestId: crypto.randomUUID(),
          approvalId: null,
          outcome: "answered",
          respondedByKind: "human",
        },
      });
      expect(resolved.added).toBe(true);
    };

    // A resolution supersedes a still-pending notice in the same commit, so the
    // superseded state alone already says "no longer blocked".
    const superseded = await blocked(1);
    await resolve(1);
    const [supersededRow] = await shared!.admin<{ state: string }[]>`
      select state from session_system_updates where id = ${superseded}`;
    expect(supersededRow?.state).toBe("superseded");

    // The state is not sufficient on its own, though: a notice that is not
    // pending when the resolution lands keeps whatever state it had, and a
    // notice a parent turn has claimed stays `delivered` forever. Only the
    // resolution row for that exact boundary proves those stale.
    const stale = await blocked(2);
    await shared!.admin`update session_system_updates set state = 'failed' where id = ${stale}`;
    await resolve(2);
    const [staleRow] = await shared!.admin<{ state: string }[]>`
      select state from session_system_updates where id = ${stale}`;
    expect(staleRow?.state).toBe("failed");

    await drainAll(value.deps);
    expect(value.slack.posts.slice(postsBefore)).toHaveLength(0);
    const [budget] = await shared!.admin<{ progress_count: number }[]>`
      select progress_count from slack_interactions where id = ${route!.id}`;
    // A notice nobody posts never consumes one of the shared post slots.
    expect(budget?.progress_count).toBe(0);

    // A child that can't start has nothing the answer settled.
    const why =
      "it needs a person's approval to use a personal machine or another personal resource. They can give it in the worker's chat, and the worker then starts by itself.";
    await addSessionSystemUpdate(client.db, {
      accountId: value.owner.accountId,
      workspaceId: value.owner.workspaceId,
      sessionId: route!.session_id,
      kind: "child_requires_action",
      classification: "action_required",
      sourceId: childSessionId,
      dedupeKey: crypto.randomUUID(),
      summary: `Worker ${childSessionId} can't start: ${why} No result comes until then.`,
      payload: {
        type: "child_requires_action",
        childSessionId,
        childTurnId,
        childTurnGeneration: 2,
        requests: [],
        truncated: false,
      },
    });
    await drainAll(value.deps);
    const [cannotStart] = value.slack.posts.slice(postsBefore);
    expect(cannotStart!.text).toBe(
      [
        "A worker you started can't start.",
        `> I${why.slice(1)} No result comes until then.`,
        `<https://app.example.test/workspaces/${value.owner.workspaceId}/sessions/${childSessionId}|Open in Opengeni>`,
      ].join("\n"),
    );
    postsBefore += 1;

    // A re-freeze is a new generation and a new block, and it does post.
    await blocked(3);
    await drainAll(value.deps);
    expect(value.slack.posts.slice(postsBefore).map((post) => post.text)).toEqual([
      [
        "A worker you started needs input.",
        "> Which environment should I deploy to?",
        `<https://app.example.test/workspaces/${value.owner.workspaceId}/sessions/${childSessionId}|Open in Opengeni>`,
      ].join("\n"),
    ]);
  }, 60_000);

  test("caps orchestration notices at the shared per-interaction post budget", async () => {
    if (!available) return;
    const value = await fixture({
      slackOrchestrationNotices: { childRequiresAction: true, goalPaused: true },
    });
    await postEvent(value.app, {
      teamId: value.teamId,
      eventId: `E_NOTICE_CAP_${crypto.randomUUID()}`,
      event: {
        type: "message",
        channel_type: "im",
        user: value.ownerSlackUserId,
        channel: "D_NOTICE_CAP",
        ts: "1775000000.000001",
        text: "Fan out to a lot of workers",
      },
    });
    await drainAll(value.deps);
    const [route] = await interactions(value.owner.workspaceId);
    const postsBefore = value.slack.posts.length;

    // Four blocked children, one more than the shared budget allows.
    for (let index = 0; index < 4; index += 1) {
      const childSessionId = crypto.randomUUID();
      const childTurnId = crypto.randomUUID();
      const added = await addSessionSystemUpdate(client.db, {
        accountId: value.owner.accountId,
        workspaceId: value.owner.workspaceId,
        sessionId: route!.session_id,
        kind: "child_requires_action",
        classification: "action_required",
        sourceId: childSessionId,
        dedupeKey: `child-requires-action:${childSessionId}:${childTurnId}:1`,
        summary: `Worker ${childSessionId} is blocked and needs input (turn ${childTurnId}).`,
        payload: {
          type: "child_requires_action",
          childSessionId,
          childTurnId,
          childTurnGeneration: 1,
          requests: [
            {
              kind: "human_input",
              requestId: crypto.randomUUID(),
              questionCount: 1,
              firstQuestion: `Worker ${index} needs a decision`,
              allowSkip: false,
              expiresAt: null,
            },
          ],
          truncated: false,
        },
      });
      expect(added.added).toBe(true);
    }
    await drainAll(value.deps);
    const delivered = value.slack.posts.slice(postsBefore);
    expect(delivered).toHaveLength(3);
    expect(
      delivered.every((post) => post.text.startsWith("A worker you started needs input.")),
    ).toBe(true);
    const [budget] = await shared!.admin<{ progress_count: number }[]>`
      select progress_count from slack_interactions where id = ${route!.id}`;
    expect(budget?.progress_count).toBe(3);

    // The budget is shared across every unsolicited post, so a later goal pause
    // and a later assistant progress message are both silent as well.
    await appendSessionEvents(client.db, value.owner.workspaceId, route!.session_id, [
      {
        type: "goal.paused",
        payload: { goalId: crypto.randomUUID(), actor: "system", reason: "limits" },
      },
      { type: "agent.message.completed", payload: { text: "Still working on it" } },
    ]);
    await drainAll(value.deps);
    expect(value.slack.posts.slice(postsBefore)).toHaveLength(3);

    // The terminal result is independent of the budget and still reaches Slack.
    await appendSessionEvents(client.db, value.owner.workspaceId, route!.session_id, [
      { type: "turn.completed", payload: { output: "Final bounded result" } },
    ]);
    await drainAll(value.deps);
    expect(value.slack.posts.slice(postsBefore).at(-1)?.text).toContain("Final bounded result");
  }, 60_000);

  test("keeps both orchestration notices silent until the workspace turns them on", async () => {
    if (!available) return;
    // No slackOrchestrationNotices option: the shipped default for every
    // workspace is both notices off. An unsolicited Slack post is worse than a
    // missed one, and the in-app rail and priority feed already carry this.
    const value = await fixture();
    await postEvent(value.app, {
      teamId: value.teamId,
      eventId: `E_NOTICES_OFF_${crypto.randomUUID()}`,
      event: {
        type: "message",
        channel_type: "im",
        user: value.ownerSlackUserId,
        channel: "D_NOTICES_OFF",
        ts: "1773000000.000001",
        text: "Run some work quietly",
      },
    });
    await drainAll(value.deps);
    const [route] = await interactions(value.owner.workspaceId);
    const postsBefore = value.slack.posts.length;
    const goalId = crypto.randomUUID();
    const postOperationCount = async () => {
      const [row] = await shared!.admin<{ count: number }[]>`
        select count(*)::int as count
        from slack_bot_post_operations
        where workspace_id = ${value.owner.workspaceId}
          and target_id = 'D_NOTICES_OFF'`;
      return row?.count ?? 0;
    };
    const addBlockedChild = async () => {
      const childSessionId = crypto.randomUUID();
      const childTurnId = crypto.randomUUID();
      const added = await addSessionSystemUpdate(client.db, {
        accountId: value.owner.accountId,
        workspaceId: value.owner.workspaceId,
        sessionId: route!.session_id,
        kind: "child_requires_action",
        classification: "action_required",
        sourceId: childSessionId,
        dedupeKey: `child-requires-action:${childSessionId}:${childTurnId}:1`,
        summary: `Worker ${childSessionId} is blocked and needs input (turn ${childTurnId}).`,
        payload: {
          type: "child_requires_action",
          childSessionId,
          childTurnId,
          childTurnGeneration: 1,
          requests: [
            {
              kind: "human_input",
              requestId: crypto.randomUUID(),
              questionCount: 1,
              firstQuestion: "Which environment should I deploy to?",
              allowSkip: false,
              expiresAt: null,
            },
          ],
          truncated: false,
        },
      });
      expect(added.added).toBe(true);
      return childSessionId;
    };
    const operationsBefore = await postOperationCount();

    await addBlockedChild();
    await appendSessionEvents(client.db, value.owner.workspaceId, route!.session_id, [
      { type: "goal.paused", payload: { goalId, actor: "system", reason: "limits" } },
    ]);
    await drainAll(value.deps);
    expect(value.slack.posts.slice(postsBefore)).toHaveLength(0);
    // Silence takes the ordinary "nothing to post for this event" path: the
    // delivery cursor still advanced past both events, no post operation was
    // reserved, and the interaction stays open rather than stuck or retrying.
    expect(await drainSlackInteractionsOnce(value.deps)).toBe(false);
    expect(await postOperationCount()).toBe(operationsBefore);
    const [cursor] = await shared!.admin<
      { last_delivered_session_event_sequence: number; delivery_retry_at: Date | null }[]
    >`
      select last_delivered_session_event_sequence, delivery_retry_at
      from slack_interactions
      where id = ${route!.id}`;
    const [pending] = await shared!.admin<{ sequence: number }[]>`
      select max(sequence)::int as sequence
      from session_events
      where session_id = ${route!.session_id}
        and type in ('system.update.pending', 'goal.paused')`;
    expect(cursor?.last_delivered_session_event_sequence).toBe(pending!.sequence);
    expect(cursor?.delivery_retry_at).toBeNull();
    expect((await interactions(value.owner.workspaceId))[0]).toMatchObject({
      terminal_delivery_state: "open",
    });

    // The switch owns only the two orchestration notices; every pre-existing
    // card type keeps posting exactly as before. This also takes the first of
    // the three shared per-interaction slots, leaving exactly two for the two
    // notices posted once the switch is on below.
    await appendSessionEvents(client.db, value.owner.workspaceId, route!.session_id, [
      { type: "agent.message.completed", payload: { text: "Still working on it" } },
    ]);
    await drainAll(value.deps);
    expect(value.slack.posts.slice(postsBefore).map((post) => post.text)).toEqual([
      "Still working on it",
    ]);

    // Turning both on posts exactly one message for each new notice.
    await updateWorkspaceSettings(client.db, value.owner.workspaceId, {
      slackOrchestrationNotices: { childRequiresAction: true, goalPaused: true },
    });
    const childSessionId = await addBlockedChild();
    await appendSessionEvents(client.db, value.owner.workspaceId, route!.session_id, [
      {
        type: "goal.paused",
        payload: { goalId, actor: "system", reason: "max_auto_continuations" },
      },
    ]);
    await drainAll(value.deps);
    expect(value.slack.posts.slice(postsBefore).map((post) => post.text)).toEqual([
      "Still working on it",
      [
        "A worker you started needs input.",
        "> Which environment should I deploy to?",
        `<https://app.example.test/workspaces/${value.owner.workspaceId}/sessions/${childSessionId}|Open in Opengeni>`,
      ].join("\n"),
      `Goal paused (continuation cap). <https://app.example.test/workspaces/${value.owner.workspaceId}/sessions/${route!.session_id}|Open in Opengeni>`,
    ]);
  }, 60_000);
});

/** A DM task waiting on one action whose login belongs to `owner` (default: the requester). */
async function slackOwnLoginApproval(
  value: SlackFixture,
  rootTimestamp: string,
  owner: string | null,
  call: Pick<
    Parameters<typeof prepareConnectorActionApproval>[2],
    "connectionId" | "serverId" | "toolName" | "arguments" | "defaultDecision" | "reviewContext"
  > = {
    connectionId: "session-mcp:mail:own-login",
    serverId: "mail",
    toolName: "batch_modify_messages",
    arguments: { messageIds: ["synthetic-a"], addLabelIds: ["TRASH"], removeLabelIds: ["INBOX"] },
    reviewContext: { kind: "gmail", accountLabel: "fixture-mail@example.test" },
  },
) {
  const { connectionId } = call;
  const name = `${call.serverId}__${call.toolName}`;
  await postEvent(value.app, {
    teamId: value.teamId,
    eventId: `E_OWNER_${crypto.randomUUID()}`,
    event: {
      type: "message",
      channel_type: "im",
      user: value.ownerSlackUserId,
      channel: "D_OWNER_REVIEW",
      ts: rootTimestamp,
      text: `<@${value.botUserId}> Tidy the synthetic messages`,
    },
  });
  await drainAll(value.deps);
  const route = (await interactions(value.owner.workspaceId)).find(
    (row) => row.slack_thread_ts === rootTimestamp,
  );
  if (!route) throw new Error("Fixture interaction missing");
  const attemptId = crypto.randomUUID();
  const claimed = await claimSessionWorkForAttempt(client.db, value.owner.workspaceId, {
    sessionId: route.session_id,
    workflowId: `session-${route.session_id}`,
    workflowRunId: crypto.randomUUID(),
    dispatchId: crypto.randomUUID(),
    attemptId,
    trigger: { kind: "next" },
  });
  if (claimed.action !== "claimed") throw new Error("Fixture claim unavailable");
  const approvalId = crypto.randomUUID();
  await prepareConnectorActionApproval(
    client.db,
    {
      accountId: value.owner.accountId,
      workspaceId: value.owner.workspaceId,
      sessionId: route.session_id,
      turnId: claimed.turn.id,
      attemptId,
      executionGeneration: claimed.turn.executionGeneration,
      initiator: claimed.turn.initiator,
    },
    { ...call, approvalId, approvalMode: "session_mcp" },
  );
  // Frozen authority is immutable once accepted, so the fixture skips that
  // trigger to say whose own login this synthetic call runs on.
  const runsOn = async (subjectId: string) =>
    await shared!.admin.begin(async (tx) => {
      await tx`set local session_replication_role = replica`;
      await tx`update session_turns
        set personal_connection_delegations = ${tx.json([
          { connectionId, ownerSubjectId: subjectId },
        ])}
        where id = ${claimed.turn.id}`;
    });
  if (owner) await runsOn(owner);
  await applySessionTurnSettlement(client.db, value.owner.workspaceId, {
    sessionId: route.session_id,
    turnId: claimed.turn.id,
    triggerEventId: claimed.turn.triggerEventId,
    attemptId,
    turnStatus: "requires_action",
    sessionStatus: "requires_action",
    activeTurnId: claimed.turn.id,
    runState: {
      serializedRunState: "{}",
      pendingApprovals: [{ id: approvalId, source: "codemode" }],
      humanInputRequests: [],
    },
    events: [
      {
        type: "session.requiresAction",
        payload: {
          approvals: [{ id: approvalId, name, arguments: call.arguments }],
        },
      },
      { type: "session.status.changed", payload: { status: "requires_action" } },
    ],
  });
  await drainAll(value.deps);
  const status = async () =>
    (
      await shared!
        .admin`select status from connector_action_requests where approval_id = ${approvalId}`
    )[0]!.status as string;
  return { card: value.slack.posts.at(-1)!, runsOn, status };
}

test("a long app action that waited with another title is still answered in Slack", async () => {
  if (!available) throw new Error("Real database is required");
  const value = await fixture({ linkOther: true });
  const rootTimestamp = "1770000000.000301";
  const { card, status } = await slackOwnLoginApproval(value, rootTimestamp, null, {
    connectionId: `session-mcp:opengeni:${"0".repeat(64)}`,
    serverId: "opengeni",
    toolName: "admin_action_call",
    arguments: {
      id: "createSession",
      pathParameters: { workspaceId: value.owner.workspaceId },
      body: { initialMessage: "Read the next note.\n".repeat(200) },
    },
    defaultDecision: "ask",
    reviewContext: { kind: "generic", title: "A title an earlier release saved?" },
  });
  const rendered = JSON.stringify(card);
  expect(rendered).toContain("A title an earlier release saved?");
  expect(rendered).toContain("First message, written by the agent: Read the next note.");
  await pressSlackButton(value, {
    post: card,
    rootTimestamp,
    actionId: "opengeni.approval.approve",
    handleId: await pendingHandle(card, "approval_approve"),
    actionTs: "1770000000.300001",
  });
  expect(await status()).toBe("approved");
}, 60_000);

/** The approval card for a thread's saved event, drawn again directly. */
async function drawnApprovalCard(value: SlackFixture, rootTimestamp: string) {
  const route = (await interactions(value.owner.workspaceId)).find(
    (row) => row.slack_thread_ts === rootTimestamp,
  )!;
  const event = (
    await shared!.admin`
      select event.sequence, event.payload, thread.connection_id
      from session_events event
      join slack_interactions thread on thread.session_id = event.session_id
      where event.session_id = ${route.session_id} and event.type = 'session.requiresAction'`
  )[0]!;
  const draw = (
    webBaseUrl: string | undefined,
    visibility: "private" | "workspace",
    payload: unknown = event.payload,
  ) =>
    slackApprovalCard(
      {
        ...value.deps,
        settings: { ...value.deps.settings, webBaseUrl, publicBaseUrl: webBaseUrl },
      } as ApiRouteDeps,
      {
        id: route.id,
        accountId: value.owner.accountId,
        workspaceId: value.owner.workspaceId,
        sessionId: route.session_id,
        connectionId: event.connection_id,
        owningSubjectId: value.owner.subjectId,
        initiatingSlackUserId: value.ownerSlackUserId,
        slackChannelId: "D_OWNER_REVIEW",
        visibility,
      } as SlackInteraction,
      { ...event, payload } as unknown as SessionEvent,
      "",
      true,
    );
  return { route, event, draw };
}

for (const shortened of [true, false]) {
  test(`an approval card's one link ${shortened ? "says it opens everything when a row is only a count" : "stays as it was when the card shows everything"}`, async () => {
    if (!available) throw new Error("Real database is required");
    const value = await fixture({ linkOther: true });
    const rootTimestamp = shortened ? "1770000000.000401" : "1770000000.000402";
    const { card } = await slackOwnLoginApproval(value, rootTimestamp, null, {
      connectionId: "session-mcp:tracker:fixture",
      serverId: "tracker",
      toolName: "update_record",
      arguments: shortened
        ? { recordId: "R-1", patch: { config: { mode: "off" } } }
        : { recordId: "R-1", title: "Fix the login" },
      defaultDecision: "ask",
    });
    const { route, event, draw } = await drawnApprovalCard(value, rootTimestamp);
    const url = `https://app.example.test/workspaces/${value.owner.workspaceId}/sessions/${route.session_id}`;
    const blocks = card.blocks as Array<{ text?: { type: string; text: string } }>;
    expect(blocks[0]!.text).toEqual({
      type: "mrkdwn",
      text: `${card.text.split("An action")[0]}An action needs review. <${url}|${shortened ? "Open the task to see everything" : "Open the task to review"}>`,
    });
    const rendered = JSON.stringify(card.blocks);
    expect(rendered.split(url)).toHaveLength(2);
    expect(rendered).toContain(shortened ? "Patch: 1 field" : "Title: Fix the login");
    expect(rendered).toContain("opengeni.approval.approve");
    expect(rendered).toContain("opengeni.approval.reject");
    // The notification text never changes, so it reveals nothing new.
    expect(card.text).toContain("|Open the task to review>");

    // A card holds eight approvals; a ninth is only in the task.
    const more = (count: number) => ({
      approvals: [
        ...event.payload.approvals,
        ...Array.from({ length: count }, (_, index) => ({ id: `other-${index}`, name: "other" })),
      ],
    });
    const wording = async (count: number) =>
      JSON.stringify((await draw("https://app.example.test", "private", more(count))).blocks![0]);
    expect(await wording(8)).toContain("Open the task to see everything");
    expect(await wording(7)).toContain(
      shortened ? "Open the task to see everything" : "Open the task to review>",
    );
    // Without a web address there is no link to word, and a shared chat's
    // card says nothing about what the action holds.
    expect((await draw(undefined, "private")).blocks![0]).toEqual({
      type: "section",
      text: { type: "mrkdwn", text: "An action needs review. Open the task to review it." },
    });
    expect(await draw("https://app.example.test", "workspace")).toEqual({
      text: `An action needs review. <${url}|Open the task to review>`,
      operationId: expect.any(String),
    });
  }, 60_000);
}

test("a server's question whose action has no room in Slack links to everything", async () => {
  if (!available) throw new Error("Real database is required");
  const value = await fixture({ linkOther: true });
  const rootTimestamp = "1770000000.000403";
  await slackOwnLoginApproval(value, rootTimestamp, null, {
    connectionId: "session-mcp:tracker:fixture",
    serverId: "tracker",
    toolName: "update_record",
    // Sixteen rows of 240 quotes, none cut, are still more than a card takes.
    arguments: Object.fromEntries(
      Array.from({ length: 16 }, (_, index) => [`note${index}`, '"'.repeat(240)]),
    ),
    defaultDecision: "ask",
  });
  const { event, draw } = await drawnApprovalCard(value, rootTimestamp);
  const [approval] = event.payload.approvals;
  const elicitation = {
    server: "Tracker",
    round: 1,
    requests: [
      { id: "q1", message: "Go ahead?", requestedSchema: { type: "object", properties: {} } },
    ],
  };
  const { blocks } = await draw("https://app.example.test", "private", {
    approvals: [{ ...approval, elicitation }],
  });
  const rendered = JSON.stringify(blocks);
  expect(rendered).toContain("Go ahead?");
  expect(rendered).toContain("opengeni.approval.approve");
  expect(rendered).not.toContain("Note0");
  expect(JSON.stringify(blocks![0])).toContain("Open the task to see everything");
}, 60_000);

test("an action on someone else's own login offers Slack only Decline", async () => {
  if (!available) throw new Error("Real database is required");
  const value = await fixture({ linkOther: true });
  const { card } = await slackOwnLoginApproval(value, "1770000000.000101", value.otherSubjectId);
  const rendered = JSON.stringify(card);
  expect(rendered).toContain("fixture-mail@example.test");
  expect(rendered).not.toContain("opengeni.approval.approve");
  expect(rendered).toContain("opengeni.approval.reject");
  expect(rendered).toContain("because it runs on their own account. You can decline it.");
}, 60_000);

test("an older card's Approve on someone else's own login is refused and keeps waiting", async () => {
  if (!available) throw new Error("Real database is required");
  const value = await fixture({ linkOther: true });
  const rootTimestamp = "1770000000.000201";
  const { card, runsOn, status } = await slackOwnLoginApproval(value, rootTimestamp, null);
  expect(JSON.stringify(card)).toContain("opengeni.approval.approve");
  const approve = await pendingHandle(card, "approval_approve");
  await runsOn(value.otherSubjectId);
  await pressSlackButton(value, {
    post: card,
    rootTimestamp,
    actionId: "opengeni.approval.approve",
    handleId: approve,
    actionTs: "1770000000.200001",
  });
  expect(card.text).toContain("Only the person whose own account runs this action can approve it.");
  expect(await status()).toBe("pending");
}, 60_000);

for (const audience of ["private", "shared"] as const) {
  test(`portable tool review uses saved facts and signed decisions in ${audience} Slack`, async () => {
    if (!available) throw new Error("Real database is required");
    const value = await fixture({ linkOther: true });
    const channel = audience === "private" ? "D_TOOL_REVIEW" : "C_TOOL_REVIEW";
    const rootTimestamp = "1770000000.000001";
    await postEvent(value.app, {
      teamId: value.teamId,
      eventId: `E_REVIEW_${crypto.randomUUID()}`,
      event: {
        type: audience === "private" ? "message" : "app_mention",
        channel_type: audience === "private" ? "im" : "channel",
        user: value.ownerSlackUserId,
        channel,
        ts: rootTimestamp,
        text: `<@${value.botUserId}> Review the synthetic messages`,
      },
    });
    await drainAll(value.deps);
    const [route] = await interactions(value.owner.workspaceId);
    if (!route) throw new Error("Fixture interaction missing");
    const attemptId = crypto.randomUUID();
    const claimed = await claimSessionWorkForAttempt(client.db, value.owner.workspaceId, {
      sessionId: route.session_id,
      workflowId: `session-${route.session_id}`,
      workflowRunId: crypto.randomUUID(),
      dispatchId: crypto.randomUUID(),
      attemptId,
      trigger: { kind: "next" },
    });
    if (claimed.action !== "claimed") throw new Error("Fixture claim unavailable");
    const approvalId = crypto.randomUUID();
    const args = {
      messageIds: ["synthetic-a", "synthetic-b"],
      addLabelIds: ["TRASH"],
      removeLabelIds: ["INBOX"],
    };
    await prepareConnectorActionApproval(
      client.db,
      {
        accountId: value.owner.accountId,
        workspaceId: value.owner.workspaceId,
        sessionId: route.session_id,
        turnId: claimed.turn.id,
        attemptId,
        executionGeneration: claimed.turn.executionGeneration,
        initiator: claimed.turn.initiator,
      },
      {
        approvalId,
        connectionId: "session-mcp:mail:fixture",
        serverId: "mail",
        toolName: "batch_modify_messages",
        arguments: args,
        approvalMode: "session_mcp",
        reviewContext: { kind: "gmail", accountLabel: "fixture-mail@example.test" },
      },
    );
    await applySessionTurnSettlement(client.db, value.owner.workspaceId, {
      sessionId: route.session_id,
      turnId: claimed.turn.id,
      triggerEventId: claimed.turn.triggerEventId,
      attemptId,
      turnStatus: "requires_action",
      sessionStatus: "requires_action",
      activeTurnId: claimed.turn.id,
      runState: {
        serializedRunState: "{}",
        pendingApprovals: [{ id: approvalId, source: "codemode" }],
        humanInputRequests: [],
      },
      events: [
        {
          type: "session.requiresAction",
          payload: {
            approvals: [{ id: approvalId, name: "mail__batch_modify_messages", arguments: args }],
          },
        },
        { type: "session.status.changed", payload: { status: "requires_action" } },
      ],
    });
    await drainAll(value.deps);
    const post = value.slack.posts.at(-1)!;
    const rendered = JSON.stringify(post);
    if (audience === "shared") {
      expect(rendered).not.toContain("fixture-mail@example.test");
      expect(rendered).not.toContain("synthetic-a");
      expect(rendered).not.toContain("opengeni.approval.approve");
      expect(rendered).toContain("Open the task to review");
      return;
    }
    expect(rendered).toContain("Move 2 messages to Trash");
    expect(rendered).toContain("fixture-mail@example.test");
    expect(rendered).toContain("Move to Trash");
    expect(rendered).not.toContain("mcp_");
    const approve = await pendingHandle(post, "approval_approve");
    // Another version wrote this post's intent with other wording, then
    // stopped. Either way the person ends up with exactly one card and the
    // conversation moves on.
    const [cursor] = await shared!
      .admin`select last_delivered_session_event_sequence as sequence from slack_interactions where id = ${route.id}`;
    for (const stopped of ["before Slack was called", "after Slack was called"] as const) {
      const sent = value.slack.posts.length;
      if (stopped === "before Slack was called") {
        value.slack.posts.pop();
        await shared!.admin`update slack_bot_post_operations
          set request_digest = repeat('e', 64), status = 'pending', completed_at = null,
              slack_channel_id = null, slack_message_timestamp = null, claim_mode = null,
              claim_holder_id = null, claim_expires_at = null
          where operation_id = ${post.clientMessageId!}`;
      } else {
        value.slack.posts.at(-1)!.text = "Another version's wording";
        await shared!.admin`update slack_bot_post_operations
          set request_digest = repeat('e', 64), status = 'provider_started', completed_at = null,
              slack_channel_id = null, slack_message_timestamp = null, claim_mode = 'send',
              claim_holder_id = ${crypto.randomUUID()}, claim_expires_at = now() - interval '1 second'
          where operation_id = ${post.clientMessageId!}`;
      }
      await shared!.admin`update slack_interactions
        set last_delivered_session_event_sequence = 0, delivery_claim_holder_id = null,
            delivery_claim_expires_at = null, delivery_retry_at = null
        where id = ${route.id}`;
      await drainAll(value.deps);
      const [operation] = await shared!
        .admin`select status from slack_bot_post_operations where operation_id = ${post.clientMessageId!}`;
      const [after] = await shared!
        .admin`select last_delivered_session_event_sequence as sequence, delivery_retry_at from slack_interactions where id = ${route.id}`;
      expect({ stopped, status: operation!.status, sequence: after!.sequence }).toEqual({
        stopped,
        status: "completed",
        sequence: cursor!.sequence,
      });
      expect(after!.delivery_retry_at).toBeNull();
      expect(value.slack.posts.length).toBe(sent);
    }
    const press = (userId = value.ownerSlackUserId, posted = post) =>
      pressSlackButton(value, {
        post: posted,
        rootTimestamp,
        actionId: "opengeni.approval.approve",
        handleId: approve,
        actionTs: `1770000000.${Math.floor(Math.random() * 1000000)}`,
        userId,
      });
    await press(value.otherSlackUserId);
    await press(value.ownerSlackUserId, { ...post, channel: "D_WRONG_CHANNEL" });
    const status = async () =>
      (
        await shared!
          .admin`select status from connector_action_requests where approval_id = ${approvalId}`
      )[0]!.status;
    expect(await status()).toBe("pending");
    await Promise.all([
      press(),
      acceptSessionApprovalDecision(client.db, {
        accountId: value.owner.accountId,
        workspaceId: value.owner.workspaceId,
        sessionId: route.session_id,
        subjectId: value.owner.subjectId,
        payload: { approvalId, decision: "reject" },
        clientEventId: crypto.randomUUID(),
      }),
    ]);
    expect(["approved", "rejected"]).toContain(await status());
    const [count] = await shared!
      .admin`select count(*)::int as count from session_events where session_id = ${route.session_id} and type = 'user.approvalDecision' and payload->>'approvalId' = ${approvalId}`;
    expect(count!.count).toBe(1);
    await press();
    expect(await status()).not.toBe("pending");
    // A lost delivery cursor after either surface decided must replay the same
    // post intent, without a digest conflict or another provider message.
    const countBeforeReplay = value.slack.posts.length;
    await shared!.admin`update slack_interactions
      set last_delivered_session_event_sequence = 0,
          delivery_claim_holder_id = null, delivery_claim_expires_at = null,
          delivery_retry_at = null, updated_at = now()
      where id = ${route.id}`;
    await drainAll(value.deps);
    expect(value.slack.posts.length).toBe(countBeforeReplay);
    const [replayed] = await shared!
      .admin`select last_delivered_session_event_sequence, delivery_retry_at from slack_interactions where id = ${route.id}`;
    expect(replayed!.last_delivered_session_event_sequence).toBeGreaterThan(0);
    expect(replayed!.delivery_retry_at).toBeNull();
    // A completed delivery from an older renderer has different immutable
    // bytes. Its recorded provider result still settles this exact event;
    // upgrading must never post a replacement or wedge the delivery cursor.
    await shared!.admin`update slack_bot_post_operations set request_digest = repeat('f', 64)
      where status = 'completed' and operation_id = (
        select message_operation_id from slack_interaction_action_handles where id = ${approve}
      )`;
    await shared!.admin`update slack_interactions
      set last_delivered_session_event_sequence = 0, delivery_retry_at = null
      where id = ${route.id}`;
    await drainAll(value.deps);
    expect(value.slack.posts.length).toBe(countBeforeReplay);
    const [upgraded] = await shared!
      .admin`select last_delivered_session_event_sequence, delivery_retry_at
      from slack_interactions where id = ${route.id}`;
    expect(upgraded!.last_delivered_session_event_sequence).toBeGreaterThan(0);
    expect(upgraded!.delivery_retry_at).toBeNull();
  }, 90_000);
}

test("an MCP server's question shows in private Slack; a confirmation is answered there and a form in the session", async () => {
  if (!available) throw new Error("Real database is required");
  const value = await fixture({ linkOther: true });
  const rootTimestamp = "1770000000.000001";
  await postEvent(value.app, {
    teamId: value.teamId,
    eventId: `E_QUESTION_${crypto.randomUUID()}`,
    event: {
      type: "message",
      channel_type: "im",
      user: value.ownerSlackUserId,
      channel: "D_SERVER_QUESTION",
      ts: rootTimestamp,
      text: `<@${value.botUserId}> Share the plan`,
    },
  });
  await drainAll(value.deps);
  const [route] = await interactions(value.owner.workspaceId);
  if (!route) throw new Error("Fixture interaction missing");
  const attemptId = crypto.randomUUID();
  const claimed = await claimSessionWorkForAttempt(client.db, value.owner.workspaceId, {
    sessionId: route.session_id,
    workflowId: `session-${route.session_id}`,
    workflowRunId: crypto.randomUUID(),
    dispatchId: crypto.randomUUID(),
    attemptId,
    trigger: { kind: "next" },
  });
  if (claimed.action !== "claimed") throw new Error("Fixture claim unavailable");
  const confirmationId = crypto.randomUUID();
  const formId = crypto.randomUUID();
  const question = (message: string, properties: Record<string, unknown>) => ({
    server: "Docs",
    round: 2,
    requests: [{ id: "q1", message, requestedSchema: { type: "object", properties } }],
  });
  await applySessionTurnSettlement(client.db, value.owner.workspaceId, {
    sessionId: route.session_id,
    turnId: claimed.turn.id,
    triggerEventId: claimed.turn.triggerEventId,
    attemptId,
    turnStatus: "requires_action",
    sessionStatus: "requires_action",
    activeTurnId: claimed.turn.id,
    runState: {
      serializedRunState: "{}",
      pendingApprovals: [
        {
          id: confirmationId,
          source: "codemode",
          elicitation: question("Share the plan with the whole team?", {}),
        },
        {
          id: formId,
          source: "codemode",
          elicitation: question("Which folder should the budget go in?", {
            folder: { type: "string", title: "Folder" },
          }),
        },
      ],
      humanInputRequests: [],
    },
    events: [
      {
        type: "session.requiresAction",
        payload: {
          approvals: [
            {
              id: confirmationId,
              name: "docs__share",
              arguments: { doc: "plan" },
              elicitation: question("Share the plan with the whole team?", {}),
            },
            {
              id: formId,
              name: "docs__share",
              arguments: { doc: "budget" },
              elicitation: question("Which folder should the budget go in?", {
                folder: { type: "string", title: "Folder" },
              }),
            },
          ],
        },
      },
      { type: "session.status.changed", payload: { status: "requires_action" } },
    ],
  });
  await drainAll(value.deps);
  const post = value.slack.posts.at(-1)!;
  const rendered = JSON.stringify(post);
  expect(rendered).toContain(JSON.stringify("Docs asks:\nShare the plan with the whole team?"));
  expect(rendered).toContain(JSON.stringify("Docs asks:\nWhich folder should the budget go in?"));
  expect(rendered).toContain(
    `<https://app.example.test/workspaces/${value.owner.workspaceId}/sessions/${route.session_id}|Answer in Opengeni>`,
  );
  // Allow for the confirmation, and Decline for both.
  const handles = await shared!.admin<
    { action_kind: string; target_id: string; target_value: string | null }[]
  >`
    select action_kind, target_id, target_value from slack_interaction_action_handles
    where message_operation_id = ${post.clientMessageId}::uuid order by action_kind, target_id`;
  // Allow carries the round the card shows, so it cannot answer a later question.
  expect(
    handles
      .map((handle) => `${handle.action_kind}:${handle.target_id}:${handle.target_value ?? ""}`)
      .sort(),
  ).toEqual(
    [
      `approval_approve:${confirmationId}:2`,
      `approval_reject:${confirmationId}:`,
      `approval_reject:${formId}:`,
    ].sort(),
  );
  expect(rendered.match(/"text":"Allow"/gu)?.length).toBe(1);
  expect(rendered.match(/"text":"Decline"/gu)?.length).toBe(2);
  const [confirmationHandle] = await shared!.admin<{ id: string }[]>`
    select id from slack_interaction_action_handles
    where message_operation_id = ${post.clientMessageId}::uuid
      and action_kind = 'approval_approve' and target_id = ${confirmationId}`;
  await pressSlackButton(value, {
    post,
    rootTimestamp,
    actionId: "opengeni.approval.approve",
    handleId: confirmationHandle!.id,
    actionTs: "1770000000.100001",
  });
  await drainAll(value.deps);
  const decisions = await shared!.admin<
    { approval_id: string; decision: string; round: string | null }[]
  >`
    select payload->>'approvalId' as approval_id, payload->>'decision' as decision,
      payload->>'elicitationRound' as round
    from session_events
    where session_id = ${route.session_id} and type = 'user.approvalDecision'`;
  expect(decisions).toEqual([{ approval_id: confirmationId, decision: "approve", round: "2" }]);
}, 90_000);

describe("Slack event source", () => {
  test("records channel activity for automations and keeps direct messages private", async () => {
    if (!available) return;
    const value = await fixture({ eventTriggers: true });
    const source = await createSlackEventSource({
      db: client.db,
      accountId: value.owner.accountId,
      workspaceId: value.owner.workspaceId,
      createdBySubjectId: value.owner.subjectId,
    });
    expect(source).toMatchObject({ kind: "slack", ownerSubjectId: null, visibility: "workspace" });
    const post = async (eventId: string, event: Record<string, unknown>) =>
      await value.app.request(
        signedRequest(
          "/v1/integrations/slack/events",
          JSON.stringify({
            type: "event_callback",
            team_id: value.teamId,
            api_app_id: "A_OPENGENI",
            event_id: eventId,
            event_time: 1_761_200_000,
            authorizations: [{ team_id: value.teamId, user_id: value.botUserId, is_bot: true }],
            event,
          }),
          "application/json",
        ),
      );
    const message = {
      type: "message",
      channel: "C_SUPPORT",
      channel_type: "channel",
      user: value.otherSlackUserId,
      text: "The export is broken again",
      ts: "1761200000.000100",
    };
    expect((await post("Ev_message", message)).status).toBe(200);
    // Slack retrying the same callback is recorded once.
    expect((await post("Ev_message", message)).status).toBe(200);
    const direct = await post("Ev_direct", {
      type: "message",
      channel: "D_OWNER",
      channel_type: "im",
      user: value.ownerSlackUserId,
      text: "Something private",
      ts: "1761200001.000100",
    });
    expect(direct.status).toBe(200);
    await post("Ev_own", {
      type: "message",
      channel: "C_SUPPORT",
      channel_type: "channel",
      user: value.botUserId,
      bot_id: "B_OPENGENI",
      bot_profile: { app_id: "A_OPENGENI" },
      text: "Looking into it",
      ts: "1761200002.000100",
      thread_ts: "1761200000.000100",
    });
    await post("Ev_reaction", {
      type: "reaction_added",
      user: value.ownerSlackUserId,
      reaction: "ticket",
      item_user: value.otherSlackUserId,
      item: { type: "message", channel: "C_SUPPORT", ts: "1761200000.000100" },
      event_ts: "1761200003.000100",
    });

    const { events } = await listInboundEvents(client.db, value.owner.workspaceId, {
      sourceIds: [source.id],
      limit: 10,
    });
    expect(events.map((event) => [event.type, event.actor.kind])).toEqual([
      ["reaction.added", "person"],
      ["message.posted", "opengeni"],
      ["message.posted", "person"],
    ]);
    expect(events[2]).toMatchObject({
      subject: "C_SUPPORT:1761200000.000100",
      summary: "Message in channel C_SUPPORT: The export is broken again",
      data: { channel: { id: "C_SUPPORT", type: "public" }, in_thread: false },
    });
    expect(events[1]!.data).toMatchObject({ in_thread: true });
    const [stored] = await shared!.admin`select count(*)::int as count,
      sum(duplicate_count)::int as duplicates from event_deliveries where source_id = ${source.id}`;
    expect(stored).toMatchObject({ count: 3, duplicates: 1 });
    const [private_] = await shared!.admin`select count(*)::int as count from event_deliveries
      where source_id = ${source.id} and convert_from(body, 'UTF8') like '%Something private%'`;
    expect(private_!.count).toBe(0);
  }, 90_000);

  test("a callback lost to a brief database failure is sent again without duplicates", async () => {
    if (!available) return;
    const channelId = "C_RESEND";
    const timestamp = "1761300000.000100";
    const value = await fixture({
      eventTriggers: true,
      grantedScopes: [...OPENGENI_SLACK_BOT_REQUESTED_SCOPES],
      slackReactionSummon: {
        enabled: true,
        emoji: "genie",
        channelPolicy: { mode: "allowlist", channelIds: [channelId] },
      },
    });
    const source = await createSlackEventSource({
      db: client.db,
      accountId: value.owner.accountId,
      workspaceId: value.owner.workspaceId,
      createdBySubjectId: value.owner.subjectId,
    });
    value.slack.reactionContexts.set(`${channelId}:${timestamp}`, {
      messages: [{ ts: timestamp, user: value.ownerSlackUserId, text: "Why did the export fail?" }],
    });
    const failDeliveries = async (sqlState: string) =>
      await shared!.admin.unsafe(`
        create or replace function public.test_fail_slack_delivery() returns trigger
        language plpgsql as $$
        begin
          if new.source_id = '${source.id}' then
            raise exception 'test failure' using errcode = '${sqlState}';
          end if;
          return new;
        end $$;
        create or replace trigger test_fail_slack_delivery before insert on event_deliveries
          for each row execute function public.test_fail_slack_delivery();`);
    const stopFailing = async () =>
      await shared!.admin.unsafe(`
        drop trigger if exists test_fail_slack_delivery on event_deliveries;
        drop function if exists public.test_fail_slack_delivery();`);
    const recorded = async () => {
      const [row] = await shared!.admin<{ deliveries: number; events: number; inbox: number }[]>`
        select
          (select count(*)::int from event_deliveries where source_id = ${source.id}) as deliveries,
          (select count(*)::int from inbound_events where source_id = ${source.id}) as events,
          (select count(*)::int from slack_interaction_inbox
            where workspace_id = ${value.owner.workspaceId}) as inbox`;
      return row!;
    };
    const summon = reactionEvent({
      teamId: value.teamId,
      eventId: "Ev_resend_reaction",
      userId: value.ownerSlackUserId,
      channelId,
      timestamp,
    });
    const message = {
      teamId: value.teamId,
      eventId: "Ev_resend_message",
      event: {
        type: "message",
        channel: channelId,
        channel_type: "channel",
        user: value.otherSlackUserId,
        text: "Still broken",
        ts: "1761300001.000100",
      },
    };
    try {
      await failDeliveries("57P01");
      expect((await postEvent(value.app, summon)).status).toBe(503);
      expect((await postEvent(value.app, message)).status).toBe(503);
      // The person's chat still starts: only the automation event is missing.
      expect(await recorded()).toEqual({ deliveries: 0, events: 0, inbox: 1 });
      await drainAll(value.deps);
      expect(await interactions(value.owner.workspaceId)).toHaveLength(1);

      await stopFailing();
      for (const callback of [summon, message, summon, message]) {
        expect((await postEvent(value.app, callback)).status).toBe(200);
      }
      await drainAll(value.deps);
      expect(await recorded()).toEqual({ deliveries: 2, events: 2, inbox: 1 });
      const started = await interactions(value.owner.workspaceId);
      expect(started).toHaveLength(1);
      const [messages] = await shared!.admin<{ count: number }[]>`
        select count(*)::int as count from session_events
        where session_id = ${started[0]!.session_id} and type = 'user.message'`;
      expect(messages!.count).toBe(1);

      // A failure that won't pass is not worth sending again.
      await failDeliveries("23514");
      const refused = await postEvent(value.app, { ...message, eventId: "Ev_refused" });
      expect(refused.status).toBe(200);
    } finally {
      await stopFailing();
    }
  }, 90_000);

  test("a reaction is recorded with its channel's real kind, and never from a group direct message", async () => {
    if (!available) return;
    const value = await fixture({ eventTriggers: true, mpimChannels: ["C_GROUP_DM"] });
    const source = await createSlackEventSource({
      db: client.db,
      accountId: value.owner.accountId,
      workspaceId: value.owner.workspaceId,
      createdBySubjectId: value.owner.subjectId,
    });
    const react = async (channelId: string, eventId = `Ev_${channelId}`) =>
      (
        await postEvent(
          value.app,
          reactionEvent({
            teamId: value.teamId,
            eventId,
            userId: value.ownerSlackUserId,
            channelId,
            timestamp: "1761400000.000100",
            reaction: "ticket",
          }),
        )
      ).status;
    const channels = async () =>
      (
        await listInboundEvents(client.db, value.owner.workspaceId, {
          sourceIds: [source.id],
          limit: 10,
        })
      ).events
        .map((event) => (event.data as { channel: { id: string; type?: string } }).channel)
        .sort((left, right) => left.id.localeCompare(right.id));

    expect(await react("C_OPEN")).toBe(200);
    expect(await react("G_CLOSED")).toBe(200);
    expect(await react("C_GROUP_DM")).toBe(200);
    // Slack refuses to say: the reaction may be from a group direct message.
    value.slack.channelAccessFailures.set("C_REFUSED", { error: "missing_scope" });
    expect(await react("C_REFUSED")).toBe(200);
    // Slack can't say right now: it sends the callback again.
    value.slack.channelAccessFailures.set("C_LATER", { status: 500 });
    expect(await react("C_LATER")).toBe(503);
    const beforeRecovery = [
      { id: "C_OPEN", type: "public" },
      { id: "G_CLOSED", type: "private" },
    ];
    expect(await channels()).toEqual(beforeRecovery);
    value.slack.channelAccessFailures.delete("C_LATER");
    expect(await react("C_LATER")).toBe(200);
    expect(await channels()).toEqual([{ id: "C_LATER", type: "public" }, ...beforeRecovery]);
    // Nothing about the group direct message is stored.
    const [group] = await shared!.admin<{ count: number }[]>`
      select count(*)::int as count from event_deliveries
      where source_id = ${source.id} and convert_from(body, 'UTF8') like '%C_GROUP_DM%'`;
    expect(group!.count).toBe(0);
  }, 90_000);

  test("reaches the workspaces the organization shares the bot with, until sharing stops", async () => {
    if (!available) return;
    const value = await fixture({ eventTriggers: true, routedWorkspaceName: "Support" });
    const target = value.routed!;
    const add = async (workspaceId: string) =>
      await createSlackEventSource({
        db: client.db,
        accountId: value.owner.accountId,
        workspaceId,
        createdBySubjectId: value.owner.subjectId,
      });
    // Not shared yet: the other workspace has no Slack bot.
    await expect(add(target.workspaceId)).rejects.toThrow("Connect Slack to this workspace first");
    await shared!.admin`
      insert into opengeni_private.organization_slack_bot_access(
        connection_id, account_id, home_workspace_id, enabled, generation, updated_by_subject_id)
      values (${value.connectionId}, ${value.owner.accountId}, ${value.owner.workspaceId},
        true, 1, ${value.owner.subjectId})`;
    const homeSource = await add(value.owner.workspaceId);
    const sharedSource = await add(target.workspaceId);
    expect(sharedSource).toMatchObject({
      kind: "slack",
      workspaceId: target.workspaceId,
      externalKey: `team:${value.teamId}`,
      visibility: "workspace",
    });
    // Adding it again returns the same source.
    expect((await add(target.workspaceId)).id).toBe(sharedSource.id);

    const post = async (eventId: string, ts: string, text: string) => {
      const response = await value.app.request(
        signedRequest(
          "/v1/integrations/slack/events",
          JSON.stringify({
            type: "event_callback",
            team_id: value.teamId,
            api_app_id: "A_OPENGENI",
            event_id: eventId,
            event_time: 1_761_200_000,
            authorizations: [{ team_id: value.teamId, user_id: value.botUserId, is_bot: true }],
            event: {
              type: "message",
              channel: "C_SUPPORT",
              channel_type: "channel",
              user: value.otherSlackUserId,
              text,
              ts,
            },
          }),
          "application/json",
        ),
      );
      expect(response.status).toBe(200);
      // Slack is answered first; the shared workspaces' deliveries land after.
      await settleSlackEventRecordings();
    };
    const summaries = async (workspaceId: string, sourceId: string) =>
      (await listInboundEvents(client.db, workspaceId, { sourceIds: [sourceId], limit: 10 })).events
        .map((event) => event.summary)
        .sort();
    const setAccess = async (enabled: boolean, workspaceIds: string[] | null) =>
      await shared!.admin`
        update opengeni_private.organization_slack_bot_access
        set enabled = ${enabled}, workspace_ids = ${workspaceIds}::uuid[], generation = generation + 1
        where connection_id = ${value.connectionId}`;

    await post("Ev_1", "1761200001.000100", "Shared with every workspace");
    // Narrowed to another workspace: the shared one no longer hears.
    await setAccess(true, [crypto.randomUUID()]);
    await post("Ev_2", "1761200002.000100", "Narrowed elsewhere");
    await setAccess(true, [target.workspaceId]);
    await post("Ev_3", "1761200003.000100", "Shared with this workspace");
    // Revoked: only the home workspace still hears.
    await setAccess(false, null);
    await post("Ev_4", "1761200004.000100", "Sharing turned off");

    const message = (text: string) => `Message in channel C_SUPPORT: ${text}`;
    expect(await summaries(value.owner.workspaceId, homeSource.id)).toEqual(
      [
        "Shared with every workspace",
        "Narrowed elsewhere",
        "Shared with this workspace",
        "Sharing turned off",
      ]
        .map(message)
        .sort(),
    );
    expect(await summaries(target.workspaceId, sharedSource.id)).toEqual(
      ["Shared with every workspace", "Shared with this workspace"].map(message).sort(),
    );
    // A revoked share also stops new shared sources.
    const other = await createWorkspace(client.db, {
      accountId: value.owner.accountId,
      name: "Unshared",
    });
    await expect(add(other.id)).rejects.toThrow("Connect Slack to this workspace first");
  }, 90_000);
});

describe("Slack agents", () => {
  async function agentFixture(options: { linkOther?: boolean } = {}) {
    const value = await fixture({
      ...options,
      slackWorkspaceRouting: true,
      routedWorkspaceName: "Analytics",
      grantedScopes: [...OPENGENI_SLACK_BOT_REQUIRED_SCOPES, OPENGENI_SLACK_BOT_IDENTITY_SCOPE],
    });
    const home = { accountId: value.owner.accountId, workspaceId: value.owner.workspaceId };
    const create = async (name: string, targetWorkspaceId: string, description: string) => {
      const created = await insertSlackAgent(client.db, home, {
        connectionId: value.connectionId,
        slackTeamId: value.teamId,
        targetAccountId: value.owner.accountId,
        targetWorkspaceId,
        name,
        nameKey: slackAgentNameKey(name),
        description,
        avatar: { kind: "emoji", emoji: "📊", hue: 210 },
        instructions: `Always sign off as ${name}.`,
        createdBySubjectId: value.owner.subjectId,
      });
      if (created === "name_taken") throw new Error("fixture agent name taken");
      return created;
    };
    const analytics = await create(
      "Analytics",
      value.routed!.workspaceId,
      "Answers revenue questions.",
    );
    const ops = await create("Ops Desk", value.owner.workspaceId, "Handles incidents.");
    return { value, home, analytics, ops, create };
  }

  async function agentInteractions(workspaceId: string) {
    return await shared!.admin<
      {
        id: string;
        session_id: string | null;
        route_key: string;
        slack_agent_id: string | null;
        handoff_from_slack_agent_id: string | null;
      }[]
    >`select id, session_id, route_key, slack_agent_id, handoff_from_slack_agent_id
      from slack_interactions where workspace_id = ${workspaceId} order by created_at, id`;
  }

  async function mention(
    value: Awaited<ReturnType<typeof fixture>>,
    channel: string,
    ts: string,
    text: string,
    threadTs?: string,
    user = value.ownerSlackUserId,
  ) {
    const response = await postEvent(value.app, {
      teamId: value.teamId,
      eventId: `E_AGENT_${crypto.randomUUID()}`,
      event: {
        type: "app_mention",
        user,
        channel,
        ts,
        ...(threadTs ? { thread_ts: threadTs } : {}),
        // The fixture's bot id is not Slack-shaped, so the mention event
        // carries only what the person typed after it.
        text,
      },
    });
    expect(response.status).toBe(200);
    await drainAll(value.deps);
  }

  test("an agent's own model decides its Slack chat, not the person's last model", async () => {
    if (!available) return;
    const { value, ops } = await agentFixture();
    await createSessionForRequest(value.deps, value.owner, value.owner.workspaceId, {
      initialMessage: "Previously selected model",
      model: "gpt-5.6-terra",
      sandboxBackend: "none",
    });
    const chatModels = async () =>
      await shared!.admin<{ model: string; reasoning_effort: string; agent_id: string | null }[]>`
        select s.model, s.reasoning_effort, s.agent_id::text
        from slack_interactions i
        join sessions s on s.workspace_id = i.workspace_id and s.id = i.session_id
        where i.workspace_id = ${value.owner.workspaceId}
        order by i.created_at, i.id`;

    // No model of its own: the chat starts on the person's last model, as before.
    await mention(value, "C_AGENT_MODEL", "1765000040.000100", "+ops-desk what is on fire?");
    expect(await chatModels()).toMatchObject([{ model: "gpt-5.6-terra", agent_id: ops.id }]);

    // Its own model and reasoning level: they decide, whatever the person used last.
    await shared!.admin`
      update agents set model = 'gpt-5.6-luna', reasoning_effort = 'low'
      where workspace_id = ${value.owner.workspaceId} and id = ${ops.id}`;
    await mention(value, "C_AGENT_MODEL", "1765000041.000100", "+ops-desk and now?");
    expect((await chatModels()).at(-1)).toMatchObject({
      model: "gpt-5.6-luna",
      reasoning_effort: "low",
      agent_id: ops.id,
    });

    // A reasoning level alone: the workspace default model with that level.
    await shared!.admin`
      update agents set model = null, reasoning_effort = 'low'
      where workspace_id = ${value.owner.workspaceId} and id = ${ops.id}`;
    await mention(value, "C_AGENT_MODEL", "1765000042.000100", "+ops-desk and again?");
    const levelOnly = (await chatModels()).at(-1)!;
    expect(levelOnly.model).not.toBe("gpt-5.6-terra");
    expect(levelOnly).toMatchObject({ reasoning_effort: "low", agent_id: ops.id });
  }, 180_000);

  test("a named agent starts its own chat in its workspace and posts as itself", async () => {
    if (!available) return;
    const { value, analytics } = await agentFixture();
    await mention(value, "C_AGENTS", "1765000000.000100", "+analytics revenue last week?");

    expect(await agentInteractions(value.owner.workspaceId)).toHaveLength(0);
    const [chat] = await agentInteractions(value.routed!.workspaceId);
    expect(chat).toMatchObject({ slack_agent_id: analytics.id });
    const [session] = await shared!.admin<
      {
        initial_message: string;
        instructions: string | null;
        metadata: Record<string, unknown>;
        agent_id: string | null;
        agent_prompt_revision: number | null;
      }[]
    >`select initial_message, instructions, metadata, agent_id::text, agent_prompt_revision
      from sessions where id = ${chat!.session_id}`;
    expect(session!.initial_message).toContain("revenue last week?");
    expect(session!.initial_message).not.toContain("+analytics");
    expect(session!.metadata).toMatchObject({
      slackAgent: { id: analytics.id, name: "Analytics" },
    });
    // The chat is bound to the agent at its current revision; the agent's own
    // Instructions reach it through the agent prompt layer, never copied here.
    expect(session).toMatchObject({ agent_id: analytics.id, agent_prompt_revision: 1 });
    expect(session!.instructions).toContain("You are Analytics");
    expect(session!.instructions).not.toContain("Always sign off as Analytics.");
    expect(session!.instructions).toContain("Handles incidents.");
    expect(session!.instructions).toContain("- Ops Desk (");
    expect(session!.instructions).not.toContain("+ops-desk");

    const first = value.slack.posts.find((post) => post.text.includes("Analytics is on it"));
    expect(first).toBeDefined();
    expect(first!.username).toBe("Analytics");
    // Someone who typed the name is not told how to call it.
    expect(first!.text).not.toContain("next time");

    // A plain mention in the thread continues the same chat.
    await mention(
      value,
      "C_AGENTS",
      "1765000000.000200",
      "and the week before?",
      "1765000000.000100",
    );
    expect(await agentInteractions(value.routed!.workspaceId)).toHaveLength(1);
  }, 90_000);

  test("an agent made in the app answers by name in Slack with no Slack step", async () => {
    if (!available) return;
    const { value, home } = await agentFixture();
    const { agent } = await createAgent(client.db, home, {
      visibility: "workspace",
      ownerSubjectId: null,
      name: "Growth Analyst",
      description: "Talks about growth and usage numbers.",
      avatar: null,
      instructions: "Answer with numbers.",
      firstMessage: "",
      memoryEnabled: false,
      origin: "app",
      sourceSessionId: null,
      createdBySubjectId: value.owner.subjectId,
      maxPerWorkspace: 100,
    });

    await mention(value, "C_AGENTS", "1765000000.000300", "+growth analyst how many users?");

    const [chat] = await agentInteractions(value.owner.workspaceId);
    expect(chat).toMatchObject({ slack_agent_id: agent.id });
    const [session] = await shared!.admin<{ agent_id: string | null; initial_message: string }[]>`
      select agent_id::text, initial_message from sessions where id = ${chat!.session_id}`;
    expect(session!.agent_id).toBe(agent.id);
    expect(session!.initial_message).toContain("how many users?");
  }, 90_000);

  test("a channel set to an agent answers plain mentions; naming another agent switches the thread", async () => {
    if (!available) return;
    const { value, home, analytics, ops } = await agentFixture();
    await upsertSlackChannelRoute(client.db, home, {
      connectionId: value.connectionId,
      slackTeamId: value.teamId,
      slackChannelId: "C_OPS",
      targetAccountId: value.owner.accountId,
      targetWorkspaceId: value.owner.workspaceId,
      decidedBySubjectId: value.owner.subjectId,
      decidedBySlackUserId: "admin",
      source: "admin",
      slackAgentId: ops.id,
    });
    await mention(value, "C_OPS", "1765000001.000100", "the API is slow");
    const [opsChat] = await agentInteractions(value.owner.workspaceId);
    expect(opsChat).toMatchObject({ slack_agent_id: ops.id });
    const first = value.slack.posts.find((post) => post.text.includes("Ops Desk is on it"));
    // The fixture's bot id is not Slack-shaped, so the mention is plain text.
    expect(first!.text).toContain(
      "_Ops Desk: Handles incidents. Next time, ask directly with @Opengeni Ops Desk.",
    );
    // The channel's setting chose the agent: a workspace prefix reaches Opengeni itself.
    expect(first!.text).toContain("To ask Opengeni itself here, start with `in ");

    await mention(
      value,
      "C_OPS",
      "1765000001.000200",
      "+analytics did revenue drop?",
      "1765000001.000100",
    );
    const [moved] = await agentInteractions(value.owner.workspaceId);
    expect(moved!.route_key).toBe(`C_OPS:1765000001.000100:switched:${moved!.id}`);
    const [analyticsChat] = await agentInteractions(value.routed!.workspaceId);
    expect(analyticsChat).toMatchObject({ slack_agent_id: analytics.id });
    expect(analyticsChat!.route_key).toBe("C_OPS:1765000001.000100");
  }, 90_000);

  test("someone who cannot use a thread's workspace cannot move it to another agent", async () => {
    if (!available) return;
    const { value, analytics } = await agentFixture({ linkOther: true });
    await mention(value, "C_TAKE", "1765000005.000100", "+analytics revenue?");
    const [analyticsChat] = await agentInteractions(value.routed!.workspaceId);
    expect(analyticsChat).toMatchObject({ slack_agent_id: analytics.id });

    // The other person can use Ops Desk, but not the Analytics workspace, and
    // did not start the thread.
    await mention(
      value,
      "C_TAKE",
      "1765000005.000200",
      "+ops-desk take this over",
      "1765000005.000100",
      value.otherSlackUserId,
    );
    const [still] = await agentInteractions(value.routed!.workspaceId);
    expect(still!.route_key).toBe("C_TAKE:1765000005.000100");
    expect(await agentInteractions(value.owner.workspaceId)).toHaveLength(0);
    expect(value.slack.posts.some((post) => post.text.includes("can't be moved"))).toBe(true);
  }, 90_000);

  test("unknown and unusable agents get a private reply and start nothing", async () => {
    if (!available) return;
    const { value, create } = await agentFixture();
    const secret = await createWorkspace(client.db, {
      accountId: value.owner.accountId,
      name: "Secret",
    });
    await create("Vault", secret.id, "Keeps secrets.");
    await mention(value, "C_REFUSE", "1765000002.000100", "+vault open it");
    await mention(value, "C_REFUSE", "1765000002.000200", "+nobody hello");
    expect(await agentInteractions(secret.id)).toHaveLength(0);
    expect(await agentInteractions(value.owner.workspaceId)).toHaveLength(0);
    const dm = `D_${value.ownerSlackUserId}`;
    const replies = value.slack.posts
      .filter((post) => post.channel === dm)
      .map((post) => post.text);
    expect(
      replies.some((text) =>
        text.startsWith(
          "Vault works in the Secret workspace, which you don't have access to. Request access: https://app.example.test/",
        ),
      ),
    ).toBe(true);
    expect(replies).toContain(
      "No agent called nobody. Available: Analytics, Ops Desk. No chat was started.",
    );
  }, 90_000);

  test("a chat hands a misrouted request to another agent once, never back", async () => {
    if (!available) return;
    const { value, analytics, ops } = await agentFixture();
    await mention(
      value,
      "C_HANDOFF",
      "1765000003.000100",
      "+ops-desk how did revenue do? Ask Analytics.",
    );
    const [opsChat] = await agentInteractions(value.owner.workspaceId);
    const grant = value.owner as AccessGrant;

    expect(
      await handOffSlackAgentChat(value.deps, {
        grant,
        sessionId: opsChat!.session_id!,
        agent: "Ops Desk",
      }),
    ).toMatchObject({ status: "refused" });
    expect(
      await handOffSlackAgentChat(value.deps, {
        grant,
        sessionId: opsChat!.session_id!,
        agent: "+analytics",
        note: "Revenue question.",
      }),
    ).toMatchObject({ status: "passed_on", agent: "Analytics" });
    // A retried call reports the same hand-off and queues nothing more.
    expect(
      await handOffSlackAgentChat(value.deps, {
        grant,
        sessionId: opsChat!.session_id!,
        agent: "+analytics",
        note: "Revenue question.",
      }),
    ).toMatchObject({ status: "passed_on", agent: "Analytics" });
    await drainAll(value.deps);

    const [analyticsChat, ...more] = await agentInteractions(value.routed!.workspaceId);
    expect(more).toEqual([]);
    expect(analyticsChat).toMatchObject({
      slack_agent_id: analytics.id,
      handoff_from_slack_agent_id: ops.id,
      route_key: "C_HANDOFF:1765000003.000100",
    });
    const passed = value.slack.posts.find((post) => post.text.includes("Analytics is on it"));
    expect(passed!.text).toContain("Passed on by *Ops Desk*");
    expect(passed!.threadTimestamp).toBe("1765000003.000100");
    const [session] = await shared!.admin<{ initial_message: string }[]>`
      select initial_message from sessions where id = ${analyticsChat!.session_id}`;
    expect(session!.initial_message).toContain("(Ops Desk passed this on: Revenue question.)");
    // Analytics gets the request, not the address meant for Ops Desk.
    expect(session!.initial_message).not.toContain("+ops-desk");
    expect(session!.initial_message).toContain("how did revenue do?");

    // One hop per message, and never back to the agent that passed it on.
    const routedGrant = { ...grant, workspaceId: value.routed!.workspaceId } as AccessGrant;
    expect(
      await handOffSlackAgentChat(value.deps, {
        grant: routedGrant,
        sessionId: analyticsChat!.session_id!,
        agent: "Ops Desk",
      }),
    ).toMatchObject({ status: "refused" });
    // A later message in the thread that names the agent which passed it on is
    // still not handed back: the server refuses it, so the chat's instructions
    // need not say so.
    await mention(
      value,
      "C_HANDOFF",
      "1765000003.000200",
      "can you ask ops desk about this instead?",
      "1765000003.000100",
    );
    const handBack = await handOffSlackAgentChat(value.deps, {
      grant: routedGrant,
      sessionId: analyticsChat!.session_id!,
      agent: "Ops Desk",
    });
    expect(handBack).toMatchObject({ status: "refused" });
    expect(JSON.stringify(handBack)).toContain("Do not hand it back");

    // Same-agent chats are listed by agent, and only that agent's.
    const listed = await listSlackAgentChatsForSession(value.deps, {
      grant,
      sessionId: opsChat!.session_id!,
    });
    expect(listed.chats).toEqual([]);
  }, 90_000);

  test("a hand-off passes on the message the turn answers, not a later one", async () => {
    if (!available) return;
    const { value, analytics } = await agentFixture({ linkOther: true });
    await mention(
      value,
      "C_TURN",
      "1765000006.000100",
      "+ops-desk how did revenue do? Ask Analytics.",
    );
    const [opsChat] = await agentInteractions(value.owner.workspaceId);
    const [turn] = await shared!.admin<{ id: string }[]>`
      select id from session_turns where session_id = ${opsChat!.session_id} order by created_at limit 1`;
    expect(turn).toBeDefined();
    // Someone else writes in the thread before the chat hands off. They cannot
    // use Analytics; the person who asked can.
    await mention(
      value,
      "C_TURN",
      "1765000006.000200",
      "also what about churn?",
      "1765000006.000100",
      value.otherSlackUserId,
    );
    const grant = { ...value.owner, metadata: { turnId: turn!.id } } as unknown as AccessGrant;
    expect(
      await handOffSlackAgentChat(value.deps, {
        grant,
        sessionId: opsChat!.session_id!,
        agent: "Analytics",
      }),
    ).toMatchObject({ status: "passed_on", agent: "Analytics" });
    await drainAll(value.deps);
    const [analyticsChat] = await agentInteractions(value.routed!.workspaceId);
    expect(analyticsChat).toMatchObject({ slack_agent_id: analytics.id });
    const [session] = await shared!.admin<{ initial_message: string }[]>`
      select initial_message from sessions where id = ${analyticsChat!.session_id}`;
    expect(session!.initial_message).toContain("how did revenue do? Ask Analytics.");
    expect(session!.initial_message).not.toContain("+ops-desk");
    expect(session!.initial_message).not.toContain("churn");
  }, 90_000);

  test("handing off again for someone who can't use the agent still refuses, telling them once", async () => {
    if (!available) return;
    const { value } = await agentFixture({ linkOther: true });
    await mention(
      value,
      "C_DENIED_TWICE",
      "1765000009.000100",
      "+ops-desk how did revenue do? Ask Analytics.",
      undefined,
      value.otherSlackUserId,
    );
    const [opsChat] = await agentInteractions(value.owner.workspaceId);
    const [turn] = await shared!.admin<{ id: string }[]>`
      select id from session_turns where session_id = ${opsChat!.session_id} order by created_at limit 1`;
    const grant = { ...value.owner, metadata: { turnId: turn!.id } } as unknown as AccessGrant;
    const handOff = () =>
      handOffSlackAgentChat(value.deps, {
        grant,
        sessionId: opsChat!.session_id!,
        agent: "Analytics",
      });
    expect(await handOff()).toMatchObject({ status: "refused" });
    // A later attempt mints a different link; the person was already told.
    await new Promise((resolve) => setTimeout(resolve, 1_100));
    expect(await handOff()).toMatchObject({ status: "refused" });
    const refusals = value.slack.posts.filter(
      (post) =>
        post.channel === `D_${value.otherSlackUserId}` &&
        post.text.includes("which you don't have access to"),
    );
    expect(refusals).toHaveLength(1);
    expect(await agentInteractions(value.routed!.workspaceId)).toHaveLength(0);
  }, 90_000);

  test("a chat whose thread was moved to another agent cannot hand it off", async () => {
    if (!available) return;
    const { value, create } = await agentFixture();
    await create("Support", value.owner.workspaceId, "Answers customer questions.");
    await mention(value, "C_MOVED", "1765000007.000100", "+ops-desk the API is slow");
    const [opsChat] = await agentInteractions(value.owner.workspaceId);
    await mention(
      value,
      "C_MOVED",
      "1765000007.000200",
      "+analytics did revenue drop?",
      "1765000007.000100",
    );
    expect(
      await handOffSlackAgentChat(value.deps, {
        grant: value.owner as AccessGrant,
        sessionId: opsChat!.session_id!,
        agent: "Support",
      }),
    ).toMatchObject({ status: "refused" });
    await drainAll(value.deps);
    const chats = await agentInteractions(value.owner.workspaceId);
    expect(chats).toHaveLength(1);
  }, 90_000);

  test("a hand-off is dropped, with a note, when another chat took the thread meanwhile", async () => {
    if (!available) return;
    const { value } = await agentFixture();
    await mention(
      value,
      "C_STALE",
      "1765000008.000100",
      "+ops-desk how did revenue do? Ask Analytics.",
    );
    await mention(value, "C_ELSEWHERE", "1765000008.000300", "+ops-desk unrelated");
    const [opsChat, otherChat] = await agentInteractions(value.owner.workspaceId);
    expect(
      await handOffSlackAgentChat(value.deps, {
        grant: value.owner as AccessGrant,
        sessionId: opsChat!.session_id!,
        agent: "Analytics",
      }),
    ).toMatchObject({ status: "passed_on" });
    // Another chat holds the thread before the queued hand-off runs.
    await shared!.admin`update slack_interactions set route_key = 'C_STALE:1765000008.000100'
      where id = ${otherChat!.id}`;
    await drainAll(value.deps);
    expect(await agentInteractions(value.routed!.workspaceId)).toHaveLength(0);
    expect(
      value.slack.posts.some((post) =>
        post.text.startsWith("Your request couldn't be passed on because the thread has moved"),
      ),
    ).toBe(true);
  }, 90_000);

  test("a chat hands off only a message that asks for the agent", async () => {
    if (!available) return;
    const { value } = await agentFixture();
    const firstTurn = async (sessionId: string) => {
      const [turn] = await shared!.admin<{ id: string }[]>`
        select id from session_turns where session_id = ${sessionId} order by created_at desc limit 1`;
      return { ...value.owner, metadata: { turnId: turn!.id } } as unknown as AccessGrant;
    };
    const handOff = async (channel: string, ts: string, text: string, agent = "Analytics") => {
      await mention(value, channel, ts, text);
      const chats = await agentInteractions(value.owner.workspaceId);
      const chat = chats.at(-1)!;
      return await handOffSlackAgentChat(value.deps, {
        grant: await firstTurn(chat.session_id!),
        sessionId: chat.session_id!,
        agent,
        reason: "test",
      });
    };
    // Greetings, tests, questions about agents and requests that only fit
    // another agent stay with the chat.
    let ts = 1765000010;
    for (const text of [
      "+ops-desk hi",
      "+ops-desk test I am testing",
      "+ops-desk what agents are there?",
      "+ops-desk how did revenue do last week?",
    ]) {
      ts += 1;
      expect(await handOff(`C_STRICT_${ts}`, `${ts}.000100`, text)).toEqual({
        status: "refused",
        message:
          "The message doesn't ask for Analytics. Answer it yourself; you may suggest the agent.",
      });
    }
    // Asking for it, even misspelled, passes it on.
    expect(
      await handOff("C_STRICT_TYPO", "1765000020.000100", "+ops-desk ask analytcs about revenue"),
    ).toMatchObject({ status: "passed_on", agent: "Analytics" });
    await drainAll(value.deps);

    // Mid-thread, the message the turn answers counts, not the thread's first.
    await mention(value, "C_STRICT_MID", "1765000021.000100", "+ops-desk ask analytics later");
    const midChat = (await agentInteractions(value.owner.workspaceId)).find((chat) =>
      chat.route_key.startsWith("C_STRICT_MID:"),
    );
    await mention(
      value,
      "C_STRICT_MID",
      "1765000021.000200",
      "and how is the API doing?",
      "1765000021.000100",
    );
    expect(midChat).toBeDefined();
    expect(
      await handOffSlackAgentChat(value.deps, {
        grant: await firstTurn(midChat!.session_id!),
        sessionId: midChat!.session_id!,
        agent: "Analytics",
      }),
    ).toMatchObject({ status: "refused" });
  }, 120_000);

  test("a chat suggests an agent with a button that asks it as the person who clicks", async () => {
    if (!available) return;
    const { value, analytics } = await agentFixture({ linkOther: true });
    await mention(value, "C_SUGGEST", "1765000030.000100", "+ops-desk how did revenue do?");
    const [opsChat] = await agentInteractions(value.owner.workspaceId);
    const [turn] = await shared!.admin<{ id: string }[]>`
      select id from session_turns where session_id = ${opsChat!.session_id} order by created_at limit 1`;
    const grant = { ...value.owner, metadata: { turnId: turn!.id } } as unknown as AccessGrant;

    expect(
      await suggestSlackAgentForChat(value.deps, {
        grant,
        sessionId: opsChat!.session_id!,
        agent: "Ops Desk",
      }),
    ).toMatchObject({ status: "refused" });
    expect(
      await suggestSlackAgentForChat(value.deps, {
        grant,
        sessionId: opsChat!.session_id!,
        agent: "Analytics",
      }),
    ).toMatchObject({ status: "suggested", agent: "Analytics" });
    // Without a turn there is no answer to put it under.
    expect(
      await suggestSlackAgentForChat(value.deps, {
        grant: value.owner as AccessGrant,
        sessionId: opsChat!.session_id!,
        agent: "Analytics",
      }),
    ).toMatchObject({ status: "refused" });

    // The answer is posted, then the suggestion under it.
    const before = value.slack.posts.length;
    await appendSessionEvents(client.db, value.owner.workspaceId, opsChat!.session_id!, [
      { type: "turn.completed", payload: { output: "Revenue was flat." }, turnId: turn!.id },
    ]);
    await drainAll(value.deps);
    const posted = value.slack.posts.slice(before);
    const answerIndex = posted.findIndex((post) => post.text.includes("Revenue was flat."));
    const suggestion = posted.find((post) =>
      post.text.includes("Analytics handles questions like this."),
    );
    expect(answerIndex).toBeGreaterThanOrEqual(0);
    expect(suggestion).toBeDefined();
    expect(posted.indexOf(suggestion!)).toBeGreaterThan(answerIndex);
    expect(suggestion!.threadTimestamp).toBe("1765000030.000100");
    const button = (
      suggestion!.blocks!.at(-1) as {
        elements: Array<{ action_id: string; value: string; text: { text: string } }>;
      }
    ).elements[0]!;
    expect(button).toMatchObject({
      action_id: SLACK_AGENT_SUGGESTION_ASK_ACTION_ID,
      text: { text: "Ask Analytics" },
    });

    const suggestionUpdates = () =>
      value.slack.calls.filter(
        (call) => call.method === "chat.update" && call.timestamp === suggestion!.timestamp,
      ).length;

    // Someone who can't use Analytics clicks: nothing starts for them, and the
    // button stays for the person who asked.
    await pressSlackButton(value, {
      post: { channel: suggestion!.channel, timestamp: suggestion!.timestamp },
      rootTimestamp: "1765000030.000100",
      actionId: SLACK_AGENT_SUGGESTION_ASK_ACTION_ID,
      handleId: button.value,
      actionTs: "1765000030.000300",
      userId: value.otherSlackUserId,
    });
    await drainAll(value.deps);
    expect(await agentInteractions(value.routed!.workspaceId)).toHaveLength(0);
    expect(suggestionUpdates()).toBe(0);

    // The person who asked clicks: the same message goes to Analytics in the thread.
    await pressSlackButton(value, {
      post: { channel: suggestion!.channel, timestamp: suggestion!.timestamp },
      rootTimestamp: "1765000030.000100",
      actionId: SLACK_AGENT_SUGGESTION_ASK_ACTION_ID,
      handleId: button.value,
      actionTs: "1765000030.000400",
    });
    const [analyticsChat] = await agentInteractions(value.routed!.workspaceId);
    expect(analyticsChat).toMatchObject({
      slack_agent_id: analytics.id,
      route_key: "C_SUGGEST:1765000030.000100",
    });
    const [session] = await shared!.admin<{ initial_message: string }[]>`
      select initial_message from sessions where id = ${analyticsChat!.session_id}`;
    expect(session!.initial_message).toContain("how did revenue do?");
    // The first agent's address is not sent on, so Analytics can't pass it straight back.
    expect(session!.initial_message).not.toContain("+ops-desk");
    // Once Analytics' chat has started, the line says who asked and loses its button.
    await drainAll(value.deps);
    expect(suggestionUpdates()).toBe(1);

    // A button pressed on any other message starts nothing and says so privately.
    await pressSlackButton(value, {
      post: { channel: suggestion!.channel, timestamp: "1765000030.999999" },
      rootTimestamp: "1765000030.000100",
      actionId: SLACK_AGENT_SUGGESTION_ASK_ACTION_ID,
      handleId: button.value,
      actionTs: "1765000030.000500",
      userId: value.otherSlackUserId,
    });
    await drainAll(value.deps);
    expect(await agentInteractions(value.routed!.workspaceId)).toHaveLength(1);
    expect(
      value.slack.posts.some(
        (post) => post.text === "This suggestion is no longer available. No chat was started.",
      ),
    ).toBe(true);
  }, 120_000);

  test("a chat never suggests an agent the person who asked can't use", async () => {
    if (!available) return;
    const { value, create } = await agentFixture();
    const secret = await createWorkspace(client.db, {
      accountId: value.owner.accountId,
      name: "Secret",
    });
    await create("Vault", secret.id, "Keeps secrets.");
    await mention(value, "C_SUGGEST_NO", "1765000031.000100", "+ops-desk where is the key?");
    const [opsChat] = await agentInteractions(value.owner.workspaceId);
    const [turn] = await shared!.admin<{ id: string }[]>`
      select id from session_turns where session_id = ${opsChat!.session_id} order by created_at limit 1`;
    expect(
      await suggestSlackAgentForChat(value.deps, {
        grant: { ...value.owner, metadata: { turnId: turn!.id } } as unknown as AccessGrant,
        sessionId: opsChat!.session_id!,
        agent: "Vault",
      }),
    ).toMatchObject({ status: "refused" });
  }, 90_000);

  test("info lists the agents the caller can use", async () => {
    if (!available) return;
    const { value } = await agentFixture();
    for (const text of ["info"]) {
      const response = await value.app.request(
        signedRequest(
          "/v1/integrations/slack/commands",
          new URLSearchParams({
            command: "/opengeni",
            team_id: value.teamId,
            user_id: value.ownerSlackUserId,
            channel_id: "C_INFO",
            trigger_id: `info-${crypto.randomUUID()}`,
            text,
          }).toString(),
          "application/x-www-form-urlencoded",
        ),
      );
      expect(response.status).toBe(200);
      const body = (await response.json()) as { text: string };
      expect(body.text).toContain("*Agents you can ask*");
      expect(body.text).toContain(
        "• *Analytics:* Answers revenue questions. `@Opengeni Analytics`",
      );
    }
    expect(await agentInteractions(value.owner.workspaceId)).toHaveLength(0);
  }, 90_000);

  test("the channel picker offers agents and workspaces as separate menu groups", async () => {
    if (!available) return;
    const { value, analytics } = await agentFixture();
    await mention(value, "C_WHO_ANSWERS", "1765000003.000100", "what changed this week?");

    const card = value.slack.posts.find((post) => post.text.startsWith("Who should answer"));
    expect(card).toBeDefined();
    type Menu = {
      type: string;
      option_groups?: Array<{
        label: { text: string };
        options: Array<{ text: { text: string }; value: string }>;
      }>;
      text?: { text: string };
    };
    const blocks = card!.blocks as Array<{ type: string; elements?: Menu[] }>;
    const row = blocks.find((block) => block.type === "actions")!.elements!;
    expect(row.map((element) => element.type)).toEqual(["static_select", "button"]);
    expect(row[1]!.text!.text).toBe("Not now");
    const groups = row[0]!.option_groups!.map((group) => [
      group.label.text,
      group.options.map((option) => option.text.text),
    ]);
    const names = await shared!.admin<{ name: string }[]>`
      select name from workspaces
      where id in (${value.owner.workspaceId}, ${value.routed!.workspaceId})`;
    // The fixture agents' avatar is the 📊 emoji.
    expect(groups[0]).toEqual(["Agents", ["📊 Analytics", "📊 Ops Desk"]]);
    expect(groups[1]![0]).toBe("Workspaces");
    expect([...(groups[1]![1] as string[])].sort()).toEqual(names.map((r) => r.name).sort());
    expect(JSON.stringify(card!.blocks)).not.toContain("Opengeni in ");

    // Asking again while the card is open re-posts through the same operation
    // and puts no second card up.
    const cards = value.slack.posts.length;
    await mention(value, "C_WHO_ANSWERS", "1765000003.000200", "and another thing");
    expect(value.slack.posts).toHaveLength(cards);
    expect(await agentInteractions(value.owner.workspaceId)).toHaveLength(0);
    expect(await agentInteractions(value.routed!.workspaceId)).toHaveLength(0);

    // Picking the agent in the menu starts its chat and remembers it.
    const chosen = row[0]!.option_groups![0]!.options[0]!.value;
    const response = await value.app.request(
      signedRequest(
        "/v1/integrations/slack/interactions",
        new URLSearchParams({
          payload: JSON.stringify({
            type: "block_actions",
            team: { id: value.teamId },
            user: { id: value.ownerSlackUserId },
            channel: { id: card!.channel },
            message: { ts: card!.timestamp },
            actions: [
              {
                type: "static_select",
                action_id: "opengeni.route.select",
                block_id: "opengeni-route-choice",
                action_ts: "1765000003.000300",
                selected_option: {
                  text: { type: "plain_text", text: "📊 Analytics" },
                  value: chosen,
                },
              },
            ],
          }),
        }).toString(),
        "application/x-www-form-urlencoded",
      ),
    );
    expect(response.status).toBe(200);
    await drainAll(value.deps);
    const [chat] = await agentInteractions(value.routed!.workspaceId);
    expect(chat).toMatchObject({ slack_agent_id: analytics.id });
    const stored = await getSlackChannelRoute(
      client.db,
      { accountId: value.owner.accountId, workspaceId: value.owner.workspaceId },
      { connectionId: value.connectionId, slackChannelId: "C_WHO_ANSWERS" },
    );
    expect(stored?.slackAgentId).toBe(analytics.id);
  }, 90_000);

  test("with no agents, routing reads a +name as ordinary text", async () => {
    if (!available) return;
    const value = await fixture({ slackWorkspaceRouting: true });
    await mention(value, "C_PLAIN", "1765000004.000100", "+analytics hello");
    const [chat] = await agentInteractions(value.owner.workspaceId);
    expect(chat).toMatchObject({ slack_agent_id: null });
    const [session] = await shared!.admin<{ initial_message: string; instructions: string }[]>`
      select initial_message, instructions from sessions where id = ${chat!.session_id}`;
    expect(session!.initial_message).toContain("+analytics hello");
    expect(session!.instructions).toBe(SLACK_SESSION_INSTRUCTIONS);
    expect(value.slack.posts.some((post) => post.text.includes("is on it"))).toBe(false);
  }, 90_000);

  async function slashCommand(
    value: Awaited<ReturnType<typeof fixture>>,
    text: string,
    options: { userId?: string; channel?: string; triggerId?: string } = {},
  ) {
    return await value.app.request(
      signedRequest(
        "/v1/integrations/slack/commands",
        new URLSearchParams({
          command: "/opengeni",
          team_id: value.teamId,
          user_id: options.userId ?? value.ownerSlackUserId,
          channel_id: options.channel ?? "C_ASK",
          trigger_id: options.triggerId ?? `trigger-${crypto.randomUUID()}`,
          text,
        }).toString(),
        "application/x-www-form-urlencoded",
      ),
    );
  }

  async function postInteraction(
    value: Awaited<ReturnType<typeof fixture>>,
    payload: Record<string, unknown>,
  ) {
    return await value.app.request(
      signedRequest(
        "/v1/integrations/slack/interactions",
        new URLSearchParams({ payload: JSON.stringify(payload) }).toString(),
        "application/x-www-form-urlencoded",
      ),
    );
  }

  type OpenedView = { triggerId: string; view: Record<string, unknown> };
  type ViewBlock = {
    type: string;
    block_id?: string;
    label?: { text: string };
    optional?: boolean;
    text?: { text: string };
    element?: { options?: { value: string }[]; initial_option?: { value: string } };
  };

  function viewBlock(opened: OpenedView, blockId: string): ViewBlock | undefined {
    return (opened.view.blocks as ViewBlock[]).find((block) => block.block_id === blockId);
  }

  function viewMetadata(opened: OpenedView) {
    return JSON.parse(String(opened.view.private_metadata)) as Record<string, unknown>;
  }

  async function submitForm(
    value: Awaited<ReturnType<typeof fixture>>,
    opened: OpenedView,
    input: { viewId: string; agent: string; request: string; userId?: string },
  ) {
    const response = await postInteraction(value, {
      type: "view_submission",
      team: { id: value.teamId },
      user: { id: input.userId ?? value.ownerSlackUserId },
      view: {
        id: input.viewId,
        callback_id: opened.view.callback_id,
        private_metadata: opened.view.private_metadata,
        state: {
          values: {
            opengeni_ask_agent: {
              agent: { type: "static_select", selected_option: { value: input.agent } },
            },
            opengeni_ask_request: {
              request: { type: "plain_text_input", value: input.request },
            },
          },
        },
      },
    });
    expect(response.status).toBe(200);
    return (await response.json()) as {
      response_action: string;
      errors?: Record<string, string>;
    };
  }

  function shortcutPayload(
    value: Awaited<ReturnType<typeof fixture>>,
    input: { channel: string; ts: string; text: string; threadTs?: string },
  ) {
    return {
      type: "message_action",
      callback_id: "opengeni_message",
      trigger_id: `shortcut-${crypto.randomUUID()}`,
      team: { id: value.teamId },
      user: { id: value.ownerSlackUserId },
      channel: { id: input.channel },
      message: {
        ts: input.ts,
        text: input.text,
        ...(input.threadTs ? { thread_ts: input.threadTs } : {}),
      },
    };
  }

  test("the bare command opens the Ask form, and falls back to the info card", async () => {
    if (!available) return;
    const { value, analytics, ops } = await agentFixture();
    const response = await slashCommand(value, "", { triggerId: "trigger-ask-1" });
    expect(response.status).toBe(200);
    expect(await response.text()).toBe("");
    expect(value.slack.openedViews).toHaveLength(1);
    const opened = value.slack.openedViews[0]!;
    expect(opened.triggerId).toBe("trigger-ask-1");
    expect(opened.view).toMatchObject({
      type: "modal",
      callback_id: "opengeni.ask",
      title: { text: "Ask Opengeni" },
      submit: { text: "Ask" },
    });
    const picker = viewBlock(opened, "opengeni_ask_agent")!;
    expect(picker.element!.options!.map((option) => option.value)).toEqual([
      "opengeni",
      analytics.id,
      ops.id,
    ]);
    expect(picker.element!.initial_option!.value).toBe("opengeni");
    expect(viewBlock(opened, "opengeni_ask_request")).toMatchObject({
      label: { text: "Request" },
    });
    expect(viewMetadata(opened)).toEqual({
      v: 1,
      src: "command",
      c: value.connectionId,
      t: value.teamId,
      ch: "C_ASK",
      f: null,
    });

    // Slack refusing the modal (an expired trigger) answers like `info`.
    value.slack.viewOpenFailure.error = "expired_trigger_id";
    const fallback = await slashCommand(value, "");
    expect(fallback.status).toBe(200);
    expect(((await fallback.json()) as { text: string }).text).toContain("*Agents you can ask*");
    value.slack.viewOpenFailure.error = null;

    // Someone who has not linked Slack gets today's link prompt, not the form.
    const unlinked = await slashCommand(value, "", { userId: value.otherSlackUserId });
    expect(((await unlinked.json()) as { text: string }).text).toContain(
      "Link your Slack identity to Opengeni before starting work",
    );
    expect(value.slack.openedViews).toHaveLength(1);
    await drainAll(value.deps);
    expect(await agentInteractions(value.owner.workspaceId)).toHaveLength(0);
    expect(await agentInteractions(value.routed!.workspaceId)).toHaveLength(0);
  }, 90_000);

  test("an Ask form submission starts the agent's chat in the command's channel", async () => {
    if (!available) return;
    const { value, analytics } = await agentFixture();
    await slashCommand(value, "");
    const opened = value.slack.openedViews[0]!;

    expect(
      await submitForm(value, opened, { viewId: "V_ASK_EMPTY", agent: analytics.id, request: " " }),
    ).toEqual({
      response_action: "errors",
      errors: { opengeni_ask_request: "Write a request." },
    });
    expect(
      await submitForm(value, opened, {
        viewId: "V_ASK_GONE",
        agent: crypto.randomUUID(),
        request: "hello",
      }),
    ).toEqual({
      response_action: "errors",
      errors: { opengeni_ask_agent: "This agent no longer exists. Choose another." },
    });
    // Someone else's submission of a form carrying another team is refused.
    const forged = await postInteraction(value, {
      type: "view_submission",
      team: { id: value.teamId },
      user: { id: value.ownerSlackUserId },
      view: {
        id: "V_ASK_FORGED",
        callback_id: "opengeni.ask",
        private_metadata: JSON.stringify({ ...viewMetadata(opened), t: "T_OTHER" }),
        state: { values: {} },
      },
    });
    expect(forged.status).toBe(400);

    expect(
      await submitForm(value, opened, {
        viewId: "V_ASK_1",
        agent: analytics.id,
        request: "revenue last week?",
      }),
    ).toEqual({ response_action: "clear" });
    // Slack may deliver the same submission twice; it is one request.
    await submitForm(value, opened, {
      viewId: "V_ASK_1",
      agent: analytics.id,
      request: "revenue last week?",
    });
    await drainAll(value.deps);

    expect(await agentInteractions(value.owner.workspaceId)).toHaveLength(0);
    const chats = await agentInteractions(value.routed!.workspaceId);
    expect(chats).toHaveLength(1);
    expect(chats[0]).toMatchObject({ slack_agent_id: analytics.id });
    expect(chats[0]!.route_key.startsWith("C_ASK:")).toBe(true);
    const [session] = await shared!.admin<{ initial_message: string }[]>`
      select initial_message from sessions where id = ${chats[0]!.session_id}`;
    expect(session!.initial_message).toContain("revenue last week?");
    const first = value.slack.posts.find((post) => post.text.includes("Analytics is on it"));
    expect(first).toMatchObject({ channel: "C_ASK", threadTimestamp: null, username: "Analytics" });

    // Choosing Opengeni is ordinary routing, as if no agent was named.
    await submitForm(value, opened, { viewId: "V_ASK_2", agent: "opengeni", request: "hello" });
    const queued = await shared!.admin<
      { trigger_kind: string; slack_channel_id: string; target_slack_agent_id: string | null }[]
    >`select trigger_kind, slack_channel_id, target_slack_agent_id from slack_interaction_inbox
      where provider_event_id = 'ask:V_ASK_2' and connection_id = ${value.connectionId}`;
    expect(queued).toEqual([
      { trigger_kind: "slash_command", slack_channel_id: "C_ASK", target_slack_agent_id: null },
    ]);
    await drainAll(value.deps);
    expect(value.slack.posts.filter((post) => post.text.includes("is on it"))).toHaveLength(1);
  }, 90_000);

  test("with agents, the message shortcut opens the form on that message and continues the shortcut", async () => {
    if (!available) return;
    const { value, analytics } = await agentFixture();
    const response = await postInteraction(
      value,
      shortcutPayload(value, {
        channel: "C_SHORT",
        ts: "1765000010.000100",
        text: "Revenue dipped on Tuesday.",
      }),
    );
    expect(response.status).toBe(200);
    await drainAll(value.deps);
    // Nothing is queued until the form is sent.
    expect(await agentInteractions(value.owner.workspaceId)).toHaveLength(0);
    expect(await agentInteractions(value.routed!.workspaceId)).toHaveLength(0);
    expect(value.slack.openedViews).toHaveLength(1);
    const opened = value.slack.openedViews[0]!;
    expect(viewBlock(opened, "opengeni_ask_message")!.text!.text).toBe(
      ">Revenue dipped on Tuesday.",
    );
    expect(viewBlock(opened, "opengeni_ask_request")).toMatchObject({
      label: { text: "Anything to add?" },
      optional: true,
    });
    expect(viewMetadata(opened)).toMatchObject({ src: "shortcut", ch: null });

    expect(
      await submitForm(value, opened, {
        viewId: "V_SHORT_1",
        agent: analytics.id,
        request: "why?",
      }),
    ).toEqual({ response_action: "clear" });
    await drainAll(value.deps);
    const [chat] = await agentInteractions(value.routed!.workspaceId);
    expect(chat).toMatchObject({
      slack_agent_id: analytics.id,
      route_key: "C_SHORT:1765000010.000100",
    });
    const [session] = await shared!.admin<{ initial_message: string }[]>`
      select initial_message from sessions where id = ${chat!.session_id}`;
    expect(session!.initial_message).toContain("why?");
    expect(session!.initial_message).toContain("Revenue dipped on Tuesday.");

    // The stored message is used once.
    expect(
      await submitForm(value, opened, { viewId: "V_SHORT_2", agent: analytics.id, request: "" }),
    ).toEqual({
      response_action: "errors",
      errors: {
        opengeni_ask_request: "This form expired. Close it and use the shortcut again.",
      },
    });
  }, 90_000);

  test("choosing another agent on the form for a message in a thread moves the thread", async () => {
    if (!available) return;
    const { value, analytics, ops } = await agentFixture();
    await mention(value, "C_FORM_T", "1765000011.000100", "+analytics revenue?");
    const [analyticsChat] = await agentInteractions(value.routed!.workspaceId);
    expect(analyticsChat).toMatchObject({ slack_agent_id: analytics.id });

    const response = await postInteraction(
      value,
      shortcutPayload(value, {
        channel: "C_FORM_T",
        ts: "1765000011.000300",
        text: "The API timed out too.",
        threadTs: "1765000011.000100",
      }),
    );
    expect(response.status).toBe(200);
    const opened = value.slack.openedViews.at(-1)!;
    expect(
      await submitForm(value, opened, { viewId: "V_FORM_T", agent: ops.id, request: "check it" }),
    ).toEqual({ response_action: "clear" });
    await drainAll(value.deps);

    const [moved] = await agentInteractions(value.routed!.workspaceId);
    expect(moved!.route_key).toBe(`C_FORM_T:1765000011.000100:switched:${moved!.id}`);
    const [opsChat] = await agentInteractions(value.owner.workspaceId);
    expect(opsChat).toMatchObject({
      slack_agent_id: ops.id,
      route_key: "C_FORM_T:1765000011.000100",
    });
    const [session] = await shared!.admin<{ initial_message: string }[]>`
      select initial_message from sessions where id = ${opsChat!.session_id}`;
    expect(session!.initial_message).toContain("check it");
  }, 90_000);

  test("with no agents, the bare command and the shortcut behave as before", async () => {
    if (!available) return;
    const value = await fixture({ slackWorkspaceRouting: true });
    const response = await slashCommand(value, "");
    expect(response.status).toBe(200);
    const body = (await response.json()) as { text: string };
    expect(body.text).not.toContain("Agents you can ask");

    const shortcut = await postInteraction(
      value,
      shortcutPayload(value, { channel: "C_PLAINSHORT", ts: "1765000011.000100", text: "hi" }),
    );
    expect(shortcut.status).toBe(200);
    await drainAll(value.deps);
    expect(value.slack.openedViews).toHaveLength(0);
    expect(value.slack.calls.some((call) => call.method === "views.open")).toBe(false);
    const [chat] = await agentInteractions(value.owner.workspaceId);
    expect(chat).toMatchObject({
      slack_agent_id: null,
      route_key: "C_PLAINSHORT:1765000011.000100",
    });
    // Nothing about the chat changes.
    const [session] = await shared!.admin<{ instructions: string; tool_policy: unknown }[]>`
      select instructions, tool_policy from sessions where id = ${chat!.session_id}`;
    expect(session!.instructions).toBe(SLACK_SESSION_INSTRUCTIONS);
    expect(JSON.stringify(session!.tool_policy)).not.toContain("slack_agent_propose");
    expect(JSON.stringify(session!.tool_policy)).not.toContain("slack_agent_handoff");

    // Only a request about agents can propose the first one.
    await mention(
      value,
      "C_FIRSTAGENT",
      "1765000011.000200",
      "create a Slack agent called Analytics for revenue questions",
    );
    const chats = await agentInteractions(value.owner.workspaceId);
    const proposing = chats.find((row) => row.route_key === "C_FIRSTAGENT:1765000011.000200");
    const [first] = await shared!.admin<{ instructions: string; tool_policy: unknown }[]>`
      select instructions, tool_policy from sessions where id = ${proposing!.session_id}`;
    expect(first!.instructions).toBe(SLACK_SESSION_INSTRUCTIONS);
    expect(JSON.stringify(first!.tool_policy)).toContain("slack_agent_propose");
    expect(JSON.stringify(first!.tool_policy)).not.toContain("slack_agent_handoff");
  }, 90_000);

  test("App Home's Ask button opens the form with that agent, answered in the person's messages", async () => {
    if (!available) return;
    const { value, analytics } = await agentFixture();
    const response = await postInteraction(value, {
      type: "block_actions",
      trigger_id: "trigger-home-1",
      team: { id: value.teamId },
      user: { id: value.ownerSlackUserId },
      view: { type: "home" },
      actions: [{ action_id: "opengeni.home.ask", action_ts: "1.0", value: analytics.id }],
    });
    expect(response.status).toBe(200);
    expect(value.slack.openedViews).toHaveLength(1);
    const opened = value.slack.openedViews[0]!;
    expect(opened.triggerId).toBe("trigger-home-1");
    expect(viewBlock(opened, "opengeni_ask_agent")!.element!.initial_option!.value).toBe(
      analytics.id,
    );
    expect(viewMetadata(opened)).toMatchObject({ src: "home", ch: null });

    expect(
      await submitForm(value, opened, {
        viewId: "V_HOME_1",
        agent: analytics.id,
        request: "top customers?",
      }),
    ).toEqual({ response_action: "clear" });
    await drainAll(value.deps);
    const [chat] = await agentInteractions(value.routed!.workspaceId);
    expect(chat).toMatchObject({ slack_agent_id: analytics.id });
    expect(chat!.route_key.startsWith(`D_${value.ownerSlackUserId}:`)).toBe(true);
  }, 90_000);

  async function proposalFixture() {
    const value = await fixture({
      slackWorkspaceRouting: true,
      routedWorkspaceName: "Analytics",
      linkOther: true,
      ownerPermissions: ["sessions:create", "sessions:read", "sessions:control", "workspace:admin"],
      grantedScopes: [...OPENGENI_SLACK_BOT_REQUIRED_SCOPES, OPENGENI_SLACK_BOT_IDENTITY_SCOPE],
    });
    const home = { accountId: value.owner.accountId, workspaceId: value.owner.workspaceId };
    const ops = await insertSlackAgent(client.db, home, {
      connectionId: value.connectionId,
      slackTeamId: value.teamId,
      targetAccountId: value.owner.accountId,
      targetWorkspaceId: value.owner.workspaceId,
      name: "Ops Desk",
      nameKey: slackAgentNameKey("Ops Desk"),
      description: "Handles incidents.",
      avatar: { kind: "emoji", emoji: "🛠️", hue: 20 },
      instructions: "",
      createdBySubjectId: value.owner.subjectId,
    });
    if (ops === "name_taken") throw new Error("fixture agent name taken");
    await mention(value, "C_PROPOSE", "1765000020.000100", "+ops-desk make a finance agent");
    const [chat] = await agentInteractions(value.owner.workspaceId);
    return { value, home, sessionId: chat!.session_id! };
  }

  function proposalCard(value: Awaited<ReturnType<typeof fixture>>, proposalId: string) {
    return value.slack.posts.find((post) =>
      JSON.stringify(post.blocks ?? []).includes(`"value":"${proposalId}"`),
    );
  }

  test("a chat proposes an agent; only an admin of its workspace can create it, once", async () => {
    if (!available) return;
    const { value, sessionId } = await proposalFixture();
    const proposed = await proposeSlackAgentFromChat(value.deps, {
      grant: value.owner as AccessGrant,
      sessionId,
      proposal: {
        name: "Finance",
        description: "Answers finance questions.",
        instructions: "Be precise.",
        avatar: { kind: "emoji", emoji: "💰", hue: 120 },
      },
    });
    expect(proposed.status).toBe("proposed");
    const proposalId = (proposed as { proposalId: string }).proposalId;
    const card = proposalCard(value, proposalId)!;
    expect(card).toMatchObject({
      channel: "C_PROPOSE",
      threadTimestamp: "1765000020.000100",
      text: "New agent: Finance",
    });
    const cardJson = JSON.stringify(card.blocks);
    expect(cardJson).toContain("*New agent: Finance*");
    expect(cardJson).toContain("Be precise.");
    expect(cardJson).toContain("Works in *Slack interactions*");
    expect(cardJson).toContain("Ask it with @Opengeni Finance");
    expect(cardJson).not.toContain("+finance");

    const agents = async () =>
      await shared!.admin<{ id: string; name: string; knowledge_collection_id: string | null }[]>`
        select a.id, a.name, a.memory_collection_id as knowledge_collection_id
        from agents a join agent_slack_installs i on i.agent_id = a.id
        where i.connection_id = ${value.connectionId} and a.name = 'Finance'`;
    const press = async (actionId: string, userId: string) =>
      await pressSlackButton(value, {
        post: card,
        rootTimestamp: "1765000020.000100",
        actionId,
        handleId: proposalId,
        actionTs: `${Date.now()}.${Math.floor(Math.random() * 1e6)}`,
        userId,
      });

    // Someone who is not an admin of the workspace is told privately.
    await press("opengeni.agent_proposal.create", value.otherSlackUserId);
    await press("opengeni.agent_proposal.cancel", value.otherSlackUserId);
    expect(await agents()).toHaveLength(0);
    const otherDm = value.slack.posts
      .filter((post) => post.channel === `D_${value.otherSlackUserId}`)
      .map((post) => post.text);
    expect(otherDm).toEqual([
      "Only an admin of the Slack interactions workspace can create Finance.",
      "Only the person who asked or an admin of the Slack interactions workspace can cancel this.",
    ]);
    expect(card.text).toBe("New agent: Finance");

    await press("opengeni.agent_proposal.create", value.ownerSlackUserId);
    const created = await agents();
    expect(created).toHaveLength(1);
    expect(created[0]!.id).toBe(proposalId);
    expect(created[0]!.knowledge_collection_id).not.toBeNull();
    expect(card.text).toBe("Finance is ready. Ask it with @Opengeni Finance");
    expect(JSON.stringify(card.blocks)).toContain(`Created by <@${value.ownerSlackUserId}>`);
    expect(JSON.stringify(card.blocks)).not.toContain("opengeni.agent_proposal.create");

    // A second press, or a late Cancel, changes nothing.
    await press("opengeni.agent_proposal.create", value.ownerSlackUserId);
    await press("opengeni.agent_proposal.cancel", value.ownerSlackUserId);
    expect(await agents()).toHaveLength(1);
    expect(card.text).toBe("Finance is ready. Ask it with @Opengeni Finance");

    // The same name cannot be proposed again.
    expect(
      await proposeSlackAgentFromChat(value.deps, {
        grant: value.owner as AccessGrant,
        sessionId,
        proposal: {
          name: "finance",
          description: "Again.",
          avatar: { kind: "emoji", emoji: "💰", hue: 120 },
        },
      }),
    ).toMatchObject({ status: "refused" });
  }, 90_000);

  test("a proposal can be cancelled, and creating needs the Opengeni app in its workspace", async () => {
    if (!available) return;
    const { value, sessionId } = await proposalFixture();
    const propose = async (name: string, workspace?: string) => {
      const result = await proposeSlackAgentFromChat(value.deps, {
        grant: value.owner as AccessGrant,
        sessionId,
        proposal: {
          name,
          description: "Does things.",
          ...(workspace ? { workspace } : {}),
          avatar: { kind: "icon", icon: "chart-line", hue: 200 },
        },
      });
      expect(result.status).toBe("proposed");
      const proposalId = (result as { proposalId: string }).proposalId;
      return { proposalId, card: proposalCard(value, proposalId)! };
    };
    const cancelled = await propose("Scratch");
    await pressSlackButton(value, {
      post: cancelled.card,
      rootTimestamp: "1765000020.000100",
      actionId: "opengeni.agent_proposal.cancel",
      handleId: cancelled.proposalId,
      actionTs: "1765000021.000001",
    });
    expect(cancelled.card.text).toBe("Scratch was not created.");
    await pressSlackButton(value, {
      post: cancelled.card,
      rootTimestamp: "1765000020.000100",
      actionId: "opengeni.agent_proposal.create",
      handleId: cancelled.proposalId,
      actionTs: "1765000021.000002",
    });
    expect(cancelled.card.text).toBe("Scratch was not created.");

    // Analytics is a workspace the person administers, but the Opengeni app
    // is not available there, so Create explains and leaves the card.
    const elsewhere = await propose("Revenue", "analytics");
    expect(JSON.stringify(elsewhere.card.blocks)).toContain("Works in *Analytics*");
    await pressSlackButton(value, {
      post: elsewhere.card,
      rootTimestamp: "1765000020.000100",
      actionId: "opengeni.agent_proposal.create",
      handleId: elsewhere.proposalId,
      actionTs: "1765000021.000003",
    });
    expect(elsewhere.card.text).toBe("New agent: Revenue");
    expect(
      value.slack.posts.some(
        (post) =>
          post.channel === `D_${value.ownerSlackUserId}` &&
          post.text.startsWith("The Opengeni app is not available in the Analytics workspace"),
      ),
    ).toBe(true);
    const [row] = await shared!.admin<{ status: string }[]>`
      select status from slack_agent_proposals where id = ${elsewhere.proposalId}`;
    expect(row!.status).toBe("pending");

    // A workspace the person cannot use is refused before any card.
    expect(
      await proposeSlackAgentFromChat(value.deps, {
        grant: value.owner as AccessGrant,
        sessionId,
        proposal: {
          name: "Nowhere",
          description: "Does things.",
          workspace: "Nowhere",
          avatar: { kind: "emoji", emoji: "🌀", hue: 10 },
        },
      }),
    ).toMatchObject({ status: "refused" });
  }, 90_000);
});

describe("Open Slack agents", () => {
  const STRANGER = "U_STRANGER";
  const GUEST = "U_GUEST";
  const EXTERNAL = "U_EXTERNAL";
  const MEMBER = "U_ORG_MEMBER";
  const SUSPENDED = "U_ORG_SUSPENDED";

  /**
   * An install whose "Front Desk" agent works in Analytics. The owner is a
   * member of Analytics; the other linked person is a member of the home
   * workspace only, not of the organization; MEMBER is linked to an active
   * organization member with no access to either workspace; SUSPENDED is
   * linked to a suspended one; STRANGER never linked.
   */
  async function openFixture(options: { open?: boolean } = {}) {
    const value = await fixture({
      slackWorkspaceRouting: true,
      routedWorkspaceName: "Analytics",
      linkOther: true,
      mpimChannels: ["G_MPIM_OPEN"],
      sharedChannels: ["C_SHARED_OPEN"],
      guestSlackUserIds: [GUEST],
      externalSlackUserIds: [EXTERNAL],
      grantedScopes: [...OPENGENI_SLACK_BOT_REQUIRED_SCOPES, OPENGENI_SLACK_BOT_IDENTITY_SCOPE],
    });
    const home = { accountId: value.owner.accountId, workspaceId: value.owner.workspaceId };
    const memberSubjectId = `user:org-member-${crypto.randomUUID()}`;
    await activeOrganizationMember(value.owner.accountId, memberSubjectId);
    await linkSlackUser(value, MEMBER, memberSubjectId);
    const suspendedSubjectId = `user:org-suspended-${crypto.randomUUID()}`;
    await activeOrganizationMember(value.owner.accountId, suspendedSubjectId);
    await setOrganizationMembershipStatus(value.owner.accountId, suspendedSubjectId, "suspended");
    await linkSlackUser(value, SUSPENDED, suspendedSubjectId);
    const created = await insertSlackAgent(client.db, home, {
      connectionId: value.connectionId,
      slackTeamId: value.teamId,
      targetAccountId: value.owner.accountId,
      targetWorkspaceId: value.routed!.workspaceId,
      name: "Front Desk",
      nameKey: slackAgentNameKey("Front Desk"),
      description: "Answers questions about our products.",
      avatar: { kind: "emoji", emoji: "🛎️", hue: 30 },
      instructions: "Be friendly.",
      createdBySubjectId: value.owner.subjectId,
    });
    if (created === "name_taken") throw new Error("fixture agent name taken");
    let agent = created;
    const setOpen = async (open: boolean) => {
      const updated = await updateSlackAgent(client.db, home, {
        agentId: agent.id,
        expectedVersion: agent.version,
        patch: { open },
      });
      if (!updated || typeof updated === "string") throw new Error("fixture agent update failed");
      agent = updated;
    };
    if (options.open !== false) await setOpen(true);
    return { value, home, agent: () => agent, setOpen, memberSubjectId };
  }

  async function linkSlackUser(
    value: Awaited<ReturnType<typeof fixture>>,
    slackUserId: string,
    subjectId: string,
  ) {
    await saveSlackBotUserLink(client.db, {
      accountId: value.owner.accountId,
      workspaceId: value.owner.workspaceId,
      connectionId: value.connectionId,
      slackTeamId: value.teamId,
      slackUserId,
      subjectId,
      linkedBySubjectId: subjectId,
    });
  }

  async function setOrganizationMembershipStatus(
    accountId: string,
    subjectId: string,
    status: "active" | "suspended",
  ) {
    await shared!.admin`
      update organization_memberships set status = ${status}
      where account_id = ${accountId} and subject_id = ${subjectId}`;
  }

  async function ask(
    value: Awaited<ReturnType<typeof fixture>>,
    input: { user: string; channel: string; ts: string; text: string; threadTs?: string },
  ) {
    const response = await postEvent(value.app, {
      teamId: value.teamId,
      eventId: `E_OPEN_${crypto.randomUUID()}`,
      event: {
        type: "app_mention",
        user: input.user,
        channel: input.channel,
        ts: input.ts,
        ...(input.threadTs ? { thread_ts: input.threadTs } : {}),
        text: input.text,
      },
    });
    expect(response.status).toBe(200);
    await drainAll(value.deps);
  }

  async function chats(workspaceId: string) {
    return await shared!.admin<
      {
        id: string;
        session_id: string | null;
        route_key: string;
        owning_subject_id: string;
        visibility: string;
        initiating_slack_user_id: string | null;
      }[]
    >`select id, session_id, route_key, owning_subject_id, visibility, initiating_slack_user_id
      from slack_interactions where workspace_id = ${workspaceId} order by created_at, id`;
  }

  async function sessionRow(sessionId: string) {
    const [row] = await shared!.admin<
      {
        created_by_kind: string;
        created_by_subject_id: string;
        created_by_context: Record<string, unknown>;
        visibility: string;
        owner_subject_id: string | null;
        agent_access: string;
        memory_scope: string;
        metadata: Record<string, unknown>;
        first_party_mcp_tools: string[];
        first_party_mcp_permissions: string[] | null;
        vault_policy: Record<string, unknown>;
        rig_id: string | null;
        instructions: string | null;
      }[]
    >`select created_by_kind, created_by_subject_id, created_by_context, visibility,
        owner_subject_id, agent_access, memory_scope, metadata, first_party_mcp_tools,
        first_party_mcp_permissions, vault_policy, rig_id, instructions
      from sessions where id = ${sessionId}`;
    return row!;
  }

  async function turns(sessionId: string) {
    return await shared!.admin<
      {
        initiator_kind: string;
        initiator_subject_id: string;
        initiator_context: Record<string, unknown>;
        personal_connection_delegations: unknown[];
        mcp_account_bindings: unknown[] | null;
      }[]
    >`select initiator_kind, initiator_subject_id, initiator_context,
        personal_connection_delegations, mcp_account_bindings
      from session_turns where session_id = ${sessionId} order by position, created_at, id`;
  }

  const dmTexts = (value: Awaited<ReturnType<typeof fixture>>, user: string) =>
    value.slack.posts.filter((post) => post.channel === `D_${user}`).map((post) => post.text);

  test("an organization member outside the workspace gets a chat that runs as the agent, never as a person", async () => {
    if (!available) return;
    const { value, agent, memberSubjectId } = await openFixture();
    const analytics = value.routed!.workspaceId;
    await ask(value, {
      user: MEMBER,
      channel: "C_OPEN",
      ts: "1766000000.000100",
      text: "+front-desk what is the refund policy?",
    });

    const [chat] = await chats(analytics);
    const service = openSlackAgentSubjectId(agent().id);
    expect(chat).toMatchObject({
      owning_subject_id: service,
      visibility: "workspace",
      initiating_slack_user_id: MEMBER,
    });
    const session = await sessionRow(chat!.session_id!);
    expect(session).toMatchObject({
      created_by_kind: "service",
      created_by_subject_id: service,
      visibility: "workspace_shared",
      agent_access: "session",
      memory_scope: "off",
      rig_id: null,
      vault_policy: { mode: "selected", vaultIds: [] },
    });
    // Nobody is waited on: approvals are refused and nothing asks a person.
    expect(sessionMetadataUnattended(session.metadata)).toBe(true);
    // The real asker is on the record.
    expect(session.created_by_context).toMatchObject({
      slackAgentId: agent().id,
      slackTeamId: value.teamId,
      slackUserId: MEMBER,
      slackChannelId: "C_OPEN",
    });
    // Read-only tools and permissions: no secrets, writes, schedules, Slack
    // channel reads, handoff or other chats.
    for (const tool of session.first_party_mcp_tools) {
      expect(OPEN_SLACK_AGENT_FIRST_PARTY_MCP_TOOLS).toContain(tool as never);
    }
    expect(session.first_party_mcp_tools).not.toContain("slack_agent_handoff");
    expect(session.first_party_mcp_tools).not.toContain("slack_bot_channel_history");
    expect(session.first_party_mcp_tools).not.toContain("knowledge_save");
    expect(session.first_party_mcp_permissions).not.toBeNull();
    for (const permission of session.first_party_mcp_permissions!) {
      expect(permission).not.toMatch(/^(secrets|schedules|knowledge|members|workspace:admin)/u);
      expect(permission).not.toMatch(/:(write|manage|admin|publish)$/u);
    }
    expect(session.instructions).toContain("You are Front Desk");
    expect(session.instructions).toContain("You act as yourself, not as the asker");

    const [turn] = await turns(chat!.session_id!);
    expect(turn).toMatchObject({
      initiator_kind: "service",
      initiator_subject_id: service,
      personal_connection_delegations: [],
    });
    // The linked person is on the record as context, never as the actor.
    expect(turn!.initiator_context).toMatchObject({
      slackUserId: MEMBER,
      opengeniSubjectId: memberSubjectId,
    });

    // The first message: no link (only members can open the chat), no button,
    // and the one-time notice.
    const first = value.slack.posts.find((post) => post.text.includes("*Front Desk* is on it"));
    expect(first).toBeDefined();
    expect(first!.username).toBe("Front Desk");
    expect(first!.text).toContain(
      "_What you tell Front Desk is visible to members of the *Analytics* workspace._",
    );
    expect(first!.text).not.toContain("https://");
    expect(JSON.stringify(first!.blocks ?? [])).not.toContain("opengeni.session.pause");
    expect(JSON.stringify(first!.blocks ?? [])).not.toContain("https://");

    // The notice is shown once per person and agent.
    await ask(value, {
      user: MEMBER,
      channel: "C_OPEN",
      ts: "1766000000.000300",
      text: "+front-desk and shipping?",
    });
    const starts = value.slack.posts.filter((post) => post.text.includes("*Front Desk* is on it"));
    expect(starts).toHaveLength(2);
    expect(starts[1]!.text).not.toContain("visible to members");
  }, 90_000);

  test("Opengeni must know the person: unlinked people, non-members and suspended members are refused on every message", async () => {
    if (!available) return;
    const { value, agent, memberSubjectId } = await openFixture();
    const analytics = value.routed!.workspaceId;
    // Never linked: one private reply with the link, nothing starts.
    await ask(value, {
      user: STRANGER,
      channel: "C_OPEN_WHO",
      ts: "1766000001.000100",
      text: "+front-desk hello",
    });
    // Linked, and a member of the home workspace, but not of the organization.
    await ask(value, {
      user: value.otherSlackUserId,
      channel: "C_OPEN_WHO",
      ts: "1766000001.000200",
      text: "+front-desk hello",
    });
    // Linked to a suspended organization member.
    await ask(value, {
      user: SUSPENDED,
      channel: "C_OPEN_WHO",
      ts: "1766000001.000300",
      text: "+front-desk hello",
    });
    expect(await chats(analytics)).toHaveLength(0);
    const [linkPrompt, ...moreStranger] = dmTexts(value, STRANGER);
    expect(moreStranger).toHaveLength(0);
    expect(linkPrompt).toStartWith("To ask Front Desk, link your Slack account to Opengeni: ");
    expect(linkPrompt).toContain("https://app.example.test/");
    expect(linkPrompt).toEndWith(". No chat was started.");
    const membersOnly =
      "Front Desk only answers members of this Opengeni organization. No chat was started.";
    expect(dmTexts(value, value.otherSlackUserId)).toEqual([membersOnly]);
    expect(dmTexts(value, SUSPENDED)).toEqual([membersOnly]);
    // Nothing about the agent's workspace leaks to them.
    for (const text of [linkPrompt!, membersOnly]) expect(text).not.toContain("Analytics");

    // An active member can ask...
    await ask(value, {
      user: MEMBER,
      channel: "C_OPEN_WHO",
      ts: "1766000001.000400",
      text: "+front-desk hello",
    });
    const [chat] = await chats(analytics);
    expect(chat!.owning_subject_id).toBe(openSlackAgentSubjectId(agent().id));
    expect(await turns(chat!.session_id!)).toHaveLength(1);
    // ...and nobody else continues their open chat without being known.
    await ask(value, {
      user: STRANGER,
      channel: "C_OPEN_WHO",
      ts: "1766000001.000500",
      text: "and me?",
      threadTs: "1766000001.000400",
    });
    await ask(value, {
      user: value.otherSlackUserId,
      channel: "C_OPEN_WHO",
      ts: "1766000001.000600",
      text: "and me?",
      threadTs: "1766000001.000400",
    });
    expect(await turns(chat!.session_id!)).toHaveLength(1);
    expect(dmTexts(value, STRANGER).at(-1)).toStartWith("To ask Front Desk, link your Slack");
    expect(dmTexts(value, value.otherSlackUserId).at(-1)).toBe(membersOnly);

    // Checked on every message: once suspended, the member's next reply is refused.
    await setOrganizationMembershipStatus(value.owner.accountId, memberSubjectId, "suspended");
    await ask(value, {
      user: MEMBER,
      channel: "C_OPEN_WHO",
      ts: "1766000001.000700",
      text: "one more thing",
      threadTs: "1766000001.000400",
    });
    expect(await turns(chat!.session_id!)).toHaveLength(1);
    expect(dmTexts(value, MEMBER).at(-1)).toBe(membersOnly);
    // Reactivated, they can continue.
    await setOrganizationMembershipStatus(value.owner.accountId, memberSubjectId, "active");
    await ask(value, {
      user: MEMBER,
      channel: "C_OPEN_WHO",
      ts: "1766000001.000800",
      text: "one more thing",
      threadTs: "1766000001.000400",
    });
    expect(await turns(chat!.session_id!)).toHaveLength(2);
  }, 90_000);

  test("asking gives an organization member no workspace access; nobody can sign in as the agent", async () => {
    if (!available) return;
    const { value, agent, memberSubjectId } = await openFixture();
    const analytics = value.routed!.workspaceId;
    // The linked organization member has no access to Analytics.
    await ask(value, {
      user: MEMBER,
      channel: "C_OPEN_LINKED",
      ts: "1766000001.000100",
      text: "+front-desk hello",
    });
    const [chat] = await chats(analytics);
    expect(chat!.owning_subject_id).toBe(openSlackAgentSubjectId(agent().id));
    expect(await getWorkspaceGrant(client.db, memberSubjectId, analytics)).toBeNull();
    expect(
      await resolveSlackTargetAuthority(client.db, {
        subjectId: memberSubjectId,
        targetAccountId: value.owner.accountId,
        targetWorkspaceId: analytics,
      }),
    ).toBeNull();
    // The agent's principal holds no stored grant anywhere: it exists only
    // for the message it was minted for.
    expect(
      await getWorkspaceGrant(client.db, openSlackAgentSubjectId(agent().id), analytics),
    ).toBeNull();
    // A member of Analytics can read it, as with any workspace chat.
    expect(await getWorkspaceGrant(client.db, value.owner.subjectId, analytics)).not.toBeNull();
    expect(
      await getSessionForSubject(client.db, analytics, chat!.session_id!, value.owner.subjectId),
    ).not.toBeNull();
  }, 90_000);

  test("members' personal connections never reach an open chat, even when a member asks in it", async () => {
    if (!available) return;
    const { value, agent } = await openFixture();
    const { accountId } = value.owner;
    const analytics = value.routed!.workspaceId;
    await activeOrganizationMember(accountId, value.owner.subjectId);
    await upsertCapabilityCatalogItem(client.db, {
      accountId,
      workspaceId: analytics,
      id: "example-mail",
      kind: "mcp",
      source: "manual",
      name: "Example Mail",
      description: "Personal connector fixture",
      category: "integrations",
      tags: ["fixture"],
      endpointUrl: "https://mail.example.test/mcp",
      metadata: { mcpServerId: "example-mail" },
    });
    await enableCapabilityInstallation(client.db, {
      accountId,
      workspaceId: analytics,
      capabilityId: "example-mail",
      kind: "mcp",
      config: {
        connectionRef: {
          providerDomain: "mail.example.test",
          kind: "oauth2",
          subjectScope: "subject",
        },
      },
      metadata: { mcpConnectivity: { status: "ok" } },
    });
    // A member connected their own mailbox in the agent's workspace.
    const personal = await createConnection(client.db, {
      accountId,
      workspaceId: analytics,
      subjectId: value.owner.subjectId,
      providerDomain: "mail.example.test",
      kind: "oauth2",
      credentialEncrypted: "fixture-ciphertext",
      createdBySubjectId: value.owner.subjectId,
    });

    await ask(value, {
      user: MEMBER,
      channel: "C_OPEN_MAIL",
      ts: "1766000002.000100",
      text: "+front-desk summarize the inbox",
    });
    const [chat] = await chats(analytics);
    // The member then asks in the same open chat: it stays the agent's.
    await ask(value, {
      user: value.ownerSlackUserId,
      channel: "C_OPEN_MAIL",
      ts: "1766000002.000200",
      text: "use my mailbox",
      threadTs: "1766000002.000100",
    });
    const all = await turns(chat!.session_id!);
    expect(all).toHaveLength(2);
    for (const turn of all) {
      expect(turn.initiator_kind).toBe("service");
      expect(turn.initiator_subject_id).toBe(openSlackAgentSubjectId(agent().id));
      expect(turn.personal_connection_delegations).toEqual([]);
      expect(JSON.stringify(turn)).not.toContain(personal.id);
    }
    expect(all[1]!.initiator_context).toMatchObject({ slackUserId: value.ownerSlackUserId });
    // A member writing in it does not make it wait on a person either.
    expect(sessionMetadataUnattended((await sessionRow(chat!.session_id!)).metadata)).toBe(true);

    // The grant every open message runs with names no person, so no
    // personal connection is ever its own.
    const grant = openSlackAgentGrant(agent(), {
      slackTeamId: value.teamId,
      slackUserId: MEMBER,
      slackChannelId: "C_OPEN_MAIL",
      providerEventId: "E_PROBE",
      opengeniSubjectId: value.owner.subjectId,
    });
    expect(personalConnectionDelegationSourceForGrant(grant)).toEqual({ kind: "none" });
    const own = await listOwnConnectionAccountsForGrant(client.db, grant);
    expect(own.map((connection) => connection.id)).not.toContain(personal.id);
    expect(own.every((connection) => connection.subjectId === null)).toBe(true);
  }, 90_000);

  test("guests, external people and shared conversations are refused before anything starts", async () => {
    if (!available) return;
    const { value } = await openFixture();
    const analytics = value.routed!.workspaceId;
    // Being a linked, active organization member doesn't make a Slack guest
    // or an external person eligible: Slack's facts are checked first.
    for (const slackUserId of [GUEST, EXTERNAL]) {
      const subjectId = `user:org-member-${crypto.randomUUID()}`;
      await activeOrganizationMember(value.owner.accountId, subjectId);
      await linkSlackUser(value, slackUserId, subjectId);
    }
    await ask(value, {
      user: GUEST,
      channel: "C_OPEN_GUEST",
      ts: "1766000003.000100",
      text: "+front-desk hi",
    });
    await ask(value, {
      user: EXTERNAL,
      channel: "C_OPEN_GUEST",
      ts: "1766000003.000200",
      text: "+front-desk hi",
    });
    await ask(value, {
      user: MEMBER,
      channel: "G_MPIM_OPEN",
      ts: "1766000003.000300",
      text: "+front-desk hi",
    });
    // So is a channel shared with another organization (Slack Connect).
    await ask(value, {
      user: MEMBER,
      channel: "C_SHARED_OPEN",
      ts: "1766000003.000400",
      text: "+front-desk hi",
    });
    expect(await chats(analytics)).toHaveLength(0);
    const refusal =
      "Front Desk doesn't take requests from guests or people outside this Slack workspace. No chat was started.";
    expect(dmTexts(value, GUEST)).toEqual([refusal]);
    expect(dmTexts(value, EXTERNAL)).toEqual([refusal]);
    // A group DM is shared under the workspace's shared-conversation policy,
    // which refuses first; an open agent never relaxes it.
    expect(dmTexts(value, MEMBER)).toHaveLength(2);
    for (const text of dmTexts(value, MEMBER)) {
      expect(text).toContain("No conversation content was read");
    }
  }, 90_000);

  test("a member's chat stays theirs, and a closed agent's open chat stops", async () => {
    if (!available) return;
    const { value, agent, setOpen } = await openFixture();
    const analytics = value.routed!.workspaceId;
    // A member naming the open agent uses it exactly as before, as themselves.
    await ask(value, {
      user: value.ownerSlackUserId,
      channel: "C_OPEN_MEMBER",
      ts: "1766000004.000100",
      text: "+front-desk check my dashboards",
    });
    const [memberChat] = await chats(analytics);
    expect(memberChat).toMatchObject({ owning_subject_id: value.owner.subjectId });
    const memberSession = await sessionRow(memberChat!.session_id!);
    expect(memberSession).toMatchObject({
      created_by_kind: "subject",
      created_by_subject_id: value.owner.subjectId,
      agent_access: "workspace",
    });
    expect(sessionMetadataUnattended(memberSession.metadata)).toBe(false);
    const memberStart = value.slack.posts.find((post) => post.text.includes("Front Desk is on it"));
    expect(memberStart!.text).toContain("https://app.example.test/");
    expect(memberStart!.text).not.toContain("visible to members");

    // Someone outside the workspace can't continue or take over it, even an
    // organization member.
    await ask(value, {
      user: STRANGER,
      channel: "C_OPEN_MEMBER",
      ts: "1766000004.000200",
      text: "what did it find?",
      threadTs: "1766000004.000100",
    });
    await ask(value, {
      user: value.otherSlackUserId,
      channel: "C_OPEN_MEMBER",
      ts: "1766000004.000300",
      text: "+front-desk what did it find?",
      threadTs: "1766000004.000100",
    });
    await ask(value, {
      user: MEMBER,
      channel: "C_OPEN_MEMBER",
      ts: "1766000004.000400",
      text: "+front-desk what did it find?",
      threadTs: "1766000004.000100",
    });
    expect(await turns(memberChat!.session_id!)).toHaveLength(1);
    expect(await chats(analytics)).toHaveLength(1);
    const membersOnly =
      "Only members of the Analytics workspace can continue this chat. Ask Front Desk in a new message instead.";
    expect(dmTexts(value, STRANGER)).toEqual([membersOnly]);
    expect(dmTexts(value, value.otherSlackUserId)).toEqual([membersOnly]);
    expect(dmTexts(value, MEMBER)).toEqual([membersOnly]);

    // An open chat ends when the agent is closed.
    await ask(value, {
      user: MEMBER,
      channel: "C_OPEN_CLOSE",
      ts: "1766000005.000100",
      text: "+front-desk hello",
    });
    const openChat = (await chats(analytics)).find(
      (chat) => chat.owning_subject_id === openSlackAgentSubjectId(agent().id),
    );
    expect(openChat).toBeDefined();
    // A member's shortcut or Ask form there doesn't continue the open chat:
    // it continues only from a mention or a reply, and the member is told so.
    await enqueueSlackInteractionInbox(client.db, {
      accountId: value.owner.accountId,
      workspaceId: value.owner.workspaceId,
      connectionId: value.connectionId,
      providerEventId: `shortcut:open-${crypto.randomUUID()}`,
      providerMessageId: `shortcut:open-${crypto.randomUUID()}`,
      slackTeamId: value.teamId,
      slackUserId: value.ownerSlackUserId,
      slackChannelId: "C_OPEN_CLOSE",
      slackMessageTs: "1766000005.000150",
      slackThreadTs: "1766000005.000100",
      triggerKind: "message_shortcut",
      text: "look at this",
      hasFiles: false,
    });
    await drainAll(value.deps);
    expect(await turns(openChat!.session_id!)).toHaveLength(1);
    expect(dmTexts(value, value.ownerSlackUserId).at(-1)).toBe(
      "To ask Front Desk in this thread, mention Opengeni here. Your request wasn't sent.",
    );
    await setOpen(false);
    await ask(value, {
      user: MEMBER,
      channel: "C_OPEN_CLOSE",
      ts: "1766000005.000200",
      text: "still there?",
      threadTs: "1766000005.000100",
    });
    expect(await turns(openChat!.session_id!)).toHaveLength(1);
    expect(dmTexts(value, MEMBER).at(-1)).toBe(
      "Front Desk no longer answers people outside its workspace, so this chat can't continue. Start a new message to ask again.",
    );
    // And closed, it answers only members again.
    await ask(value, {
      user: STRANGER,
      channel: "C_OPEN_CLOSE",
      ts: "1766000005.000300",
      text: "+front-desk hello again",
    });
    expect(dmTexts(value, STRANGER).at(-1)).toContain("Link your Slack identity to Opengeni");
  }, 90_000);

  test("an open chat never passes a request on to another chat", async () => {
    if (!available) return;
    const { value, home } = await openFixture();
    const analytics = value.routed!.workspaceId;
    const other = await insertSlackAgent(client.db, home, {
      connectionId: value.connectionId,
      slackTeamId: value.teamId,
      targetAccountId: value.owner.accountId,
      targetWorkspaceId: value.owner.workspaceId,
      name: "Ops Desk",
      nameKey: slackAgentNameKey("Ops Desk"),
      description: "Handles incidents.",
      avatar: { kind: "emoji", emoji: "📟", hue: 10 },
      instructions: "",
      createdBySubjectId: value.owner.subjectId,
    });
    expect(other).not.toBe("name_taken");
    await ask(value, {
      user: MEMBER,
      channel: "C_OPEN_HANDOFF",
      ts: "1766000006.000100",
      text: "+front-desk the site is down",
    });
    const [chat] = await chats(analytics);
    const grant = { ...(value.owner as AccessGrant), workspaceId: analytics };
    expect(
      await handOffSlackAgentChat(value.deps, {
        grant,
        sessionId: chat!.session_id!,
        agent: "Ops Desk",
        note: "Please look.",
      }),
    ).toMatchObject({ status: "refused" });
    expect(await chats(value.owner.workspaceId)).toHaveLength(0);
  }, 90_000);

  test("with the agent not open, nothing changes for anyone", async () => {
    if (!available) return;
    const { value } = await openFixture({ open: false });
    await ask(value, {
      user: STRANGER,
      channel: "C_CLOSED",
      ts: "1766000007.000100",
      text: "+front-desk hello",
    });
    expect(await chats(value.routed!.workspaceId)).toHaveLength(0);
    expect(dmTexts(value, STRANGER)).toHaveLength(1);
    expect(dmTexts(value, STRANGER)[0]).toStartWith(
      "Link your Slack identity to Opengeni before starting work:",
    );
  }, 90_000);

  test("suggesting or handing off to an open agent needs a linked organization member too", async () => {
    if (!available) return;
    const { value, home, agent } = await openFixture();
    const analytics = value.routed!.workspaceId;
    const ops = await insertSlackAgent(client.db, home, {
      connectionId: value.connectionId,
      slackTeamId: value.teamId,
      targetAccountId: value.owner.accountId,
      targetWorkspaceId: value.owner.workspaceId,
      name: "Ops Desk",
      nameKey: slackAgentNameKey("Ops Desk"),
      description: "Handles incidents.",
      avatar: { kind: "emoji", emoji: "📟", hue: 10 },
      instructions: "",
      createdBySubjectId: value.owner.subjectId,
    });
    expect(ops).not.toBe("name_taken");
    // The other person is a member of the home workspace, not of the organization.
    await ask(value, {
      user: value.otherSlackUserId,
      channel: "C_OPEN_PASS",
      ts: "1766000008.000100",
      text: "+ops-desk what is the refund policy? Ask Front Desk.",
    });
    const [opsChat] = await chats(value.owner.workspaceId);
    expect(opsChat!.owning_subject_id).toBe(value.otherSubjectId);
    const [turnRow] = await shared!.admin<{ id: string }[]>`
      select id from session_turns where session_id = ${opsChat!.session_id} order by created_at limit 1`;
    expect(turnRow).toBeDefined();
    const otherGrant = await getWorkspaceGrant(
      client.db,
      value.otherSubjectId,
      value.owner.workspaceId,
    );
    const grant = { ...otherGrant!, metadata: { turnId: turnRow!.id } } as unknown as AccessGrant;

    expect(
      await suggestSlackAgentForChat(value.deps, {
        grant,
        sessionId: opsChat!.session_id!,
        agent: "Front Desk",
      }),
    ).toMatchObject({ status: "refused" });
    expect(
      await handOffSlackAgentChat(value.deps, {
        grant,
        sessionId: opsChat!.session_id!,
        agent: "Front Desk",
      }),
    ).toMatchObject({ status: "refused" });
    await drainAll(value.deps);
    expect(await chats(analytics)).toHaveLength(0);
    expect(dmTexts(value, value.otherSlackUserId).at(-1)).toBe(
      "Front Desk only answers members of this Opengeni organization. No chat was started.",
    );

    // Once they are an active member of the organization, both work, and the
    // passed-on chat runs as the agent.
    await activeOrganizationMember(value.owner.accountId, value.otherSubjectId);
    expect(
      await suggestSlackAgentForChat(value.deps, {
        grant,
        sessionId: opsChat!.session_id!,
        agent: "Front Desk",
      }),
    ).toMatchObject({ status: "suggested", agent: "Front Desk" });
    expect(
      await handOffSlackAgentChat(value.deps, {
        grant,
        sessionId: opsChat!.session_id!,
        agent: "Front Desk",
      }),
    ).toMatchObject({ status: "passed_on", agent: "Front Desk" });
    await drainAll(value.deps);
    const [openChat] = await chats(analytics);
    expect(openChat!.owning_subject_id).toBe(openSlackAgentSubjectId(agent().id));
    const [openTurn] = await turns(openChat!.session_id!);
    expect(openTurn!.initiator_context).toMatchObject({
      slackUserId: value.otherSlackUserId,
      opengeniSubjectId: value.otherSubjectId,
    });
    expect(openTurn!.personal_connection_delegations).toEqual([]);
  }, 90_000);
});
