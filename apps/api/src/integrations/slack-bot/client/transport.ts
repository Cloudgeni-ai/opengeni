import type { Settings } from "@opengeni/config";
import {
  type ConnectionMetadata,
  OPENGENI_SLACK_BOT_CREDENTIAL_LABEL,
  OPENGENI_SLACK_BOT_CREDENTIAL_ROLE,
  OPENGENI_SLACK_BOT_REQUIRED_SCOPES,
  OPENGENI_SLACK_FILE_UPLOAD_REQUIRED_SCOPE,
  type OpenGeniSlackBotConnectionMetadata,
  hasOpenGeniSlackFileUploadScope,
} from "@opengeni/contracts";
import { openGeniSlackBotMetadata, requireOpenGeniSlackBotConnection } from "@opengeni/core";
import {
  type Database,
  buildConnectionTokenResolver,
  buildSlackApiRateLimiter,
  recordAuditEvent,
  setConnectionStatus,
} from "@opengeni/db";
import type { FetchLike } from "@opengeni/network";
import {
  SLACK_API_BASE,
  type SlackBotContext,
  SlackBotProviderError,
  type SlackPayload,
  type SlackProviderAuthorization,
  boundedSlackString,
  safeFailureCode,
  slackApiFetchWithHeaders,
  slackHistoryRateLimited,
} from "../api";
import { assertSlackPrivateTaskRecipient, projectChannel } from "../projections";
import { recordOrNull } from "@opengeni/contracts/values";

export const MAX_HISTORY_PAGE = 100;

export const MAX_THREAD_PAGE = 100;

const MAX_SLACK_POST_RECONCILIATION_PAGES = 8;

export type SlackBotReceipt = {
  credentialRole: typeof OPENGENI_SLACK_BOT_CREDENTIAL_ROLE;
  credentialLabel: typeof OPENGENI_SLACK_BOT_CREDENTIAL_LABEL;
  connectionId: string;
  slackTeamId: string;
  operation: SlackBotOperation;
  operationId?: string;
  clientMessageId?: string;
};

type SlackBotOperation =
  | "channels.list"
  | "search.context"
  | "channel_history.read"
  | "thread_replies.read"
  | "users.list"
  | "files.list"
  | "file.info"
  | "file.content.read"
  | "file.upload"
  | "home.publish"
  | "view.open"
  | "dm.open"
  | "message.post"
  | "message.update"
  | "message.delete";

export type SlackCallAuthority = Readonly<{ operation: SlackBotOperation }>;

const SLACK_CREDENTIAL_REJECTION_CODES = new Set([
  "account_inactive",
  "invalid_auth",
  "not_authed",
  "token_expired",
  "token_revoked",
]);

function slackCredentialRejected(error: unknown): error is SlackBotProviderError {
  return error instanceof SlackBotProviderError && SLACK_CREDENTIAL_REJECTION_CODES.has(error.code);
}

/** Authorized Slack API calls for one installation, their audit records and the channel checks every operation starts with. @internal */
export class SlackBotTransport {
  private readonly resolveCredential: ReturnType<typeof buildConnectionTokenResolver>;
  private readonly rateLimit: ReturnType<typeof buildSlackApiRateLimiter>;

  constructor(
    protected readonly db: Database,
    protected readonly settings: Settings,
    protected readonly connection: ConnectionMetadata,
    protected readonly metadata: OpenGeniSlackBotConnectionMetadata,
    protected readonly context: SlackBotContext,
    protected readonly fetchImpl: FetchLike = fetch,
    private readonly authorizeProviderRequest?: SlackProviderAuthorization,
    private readonly authorizeBotAccess?: (method: string) => Promise<boolean | void>,
  ) {
    this.resolveCredential = buildConnectionTokenResolver(db, settings);
    this.rateLimit = buildSlackApiRateLimiter(db, settings);
  }

  protected historyPageLimit(approvedLimit: number): number {
    return this.settings.slackAccessMode === "full" ? approvedLimit : 15;
  }

  protected postReconciliationPageLimit(): number {
    // Ambiguous writes stay unknown when the one bounded pilot page cannot
    // prove the provider identity. Never crawl or resend an unknown message.
    return this.settings.slackAccessMode === "full" ? MAX_SLACK_POST_RECONCILIATION_PAGES : 1;
  }

  protected async requireMemberChannel(headers: SlackCallAuthority, channelId: string) {
    const payload = await this.call(headers, "conversations.info", {
      channel: channelId,
    });
    const projected = projectChannel(payload.channel);
    // Slack omits `is_member` for a bot's one-to-one App Home conversation.
    // A successful conversations.info response with `is_im` is itself proof
    // that this installation can address that direct conversation.
    if (!projected || (projected.isMember !== true && projected.isDirectMessage !== true)) {
      throw new SlackBotProviderError("not_in_channel");
    }
    return projected;
  }

  protected async requireActiveNonSharedMemberChannel(
    headers: SlackCallAuthority,
    channelId: string,
    privateRecipientSlackUserId?: string,
  ) {
    const projected = await this.requireMemberChannel(headers, channelId);
    if (projected.isArchived) {
      throw new SlackBotProviderError("is_archived");
    }
    if (projected.isShared || projected.isExternallyShared || projected.isOrgShared) {
      throw new SlackBotProviderError("slack_connect_unsupported");
    }
    if (privateRecipientSlackUserId) {
      assertSlackPrivateTaskRecipient(projected, privateRecipientSlackUserId);
    }
    return projected;
  }

  protected async call(
    authority: SlackCallAuthority,
    method: string,
    params: Record<string, string>,
    beforeSend?: () => Promise<void>,
  ): Promise<SlackPayload> {
    let providerRequestStarted = false;
    try {
      const destination = `${SLACK_API_BASE}${method}`;
      // Refused or stale authority cannot consume another installation's quota.
      await this.headersForDestination(authority.operation, destination, "preflight");
      const retryAfterSeconds = await this.rateLimit(this.metadata.slackTeamId, method);
      if (retryAfterSeconds > 0) {
        throw new SlackBotProviderError("rate_limited", retryAfterSeconds * 1_000);
      }
      await beforeSend?.();
      // Quota reservation and beforeSend are awaits: recheck live authority
      // after them, as the final await before each physical provider request.
      const headers = await this.headersForDestination(authority.operation, destination);
      providerRequestStarted = true;
      return (await slackApiFetchWithHeaders(this.fetchImpl, method, headers, params)).payload;
    } catch (error) {
      if (providerRequestStarted && slackHistoryRateLimited(error)) {
        await this.rateLimit(
          this.metadata.slackTeamId,
          method,
          Math.max(1, Math.ceil((error.retryAfterMs ?? 60_000) / 1_000)),
        );
      }
      if (slackCredentialRejected(error)) {
        await setConnectionStatus(this.db, this.context.workspaceId, "needs_reauth", error.code, {
          id: this.connection.id,
          version: this.connection.version,
          subjectId: null,
        }).catch(() => false);
      }
      throw error;
    }
  }

  protected async withAudit<T extends Record<string, unknown>>(
    operation: SlackBotOperation,
    run: (authority: SlackCallAuthority) => Promise<T>,
  ): Promise<T & { receipt: SlackBotReceipt }> {
    try {
      const result = await run(await this.headersFor(operation));
      await this.recordAudit(operation, "succeeded");
      return { ...result, receipt: this.receipt(operation) };
    } catch (error) {
      await this.recordAudit(operation, "failed", safeFailureCode(error));
      throw error;
    }
  }

  protected async headersFor(operation: SlackBotOperation): Promise<SlackCallAuthority> {
    return Object.freeze({ operation });
  }

  protected async headersForDestination(
    operation: SlackBotOperation,
    destinationUrl: string,
    credentialResolutionMode: "execution" | "preflight" = "execution",
  ): Promise<Record<string, string>> {
    const result = await this.resolveCredential({
      workspaceId: this.context.workspaceId,
      serverId: "opengeni-slack-bot",
      toolName: `slack_bot_${operation.replaceAll(".", "_")}`,
      connectionRef: {
        connectionId: this.connection.id,
        providerDomain: "slack.com",
        kind: "app_install",
        scopes: [
          ...OPENGENI_SLACK_BOT_REQUIRED_SCOPES,
          ...(operation === "file.upload" ? [OPENGENI_SLACK_FILE_UPLOAD_REQUIRED_SCOPE] : []),
        ],
        subjectScope: "workspace",
      },
      destinationUrl,
      credentialResolutionMode,
    });
    if (result.status !== "ok" || result.connectionId !== this.connection.id) {
      throw new Error("Opengeni Slack bot connection needs to be reinstalled");
    }
    // Caller revalidation may await arbitrary adapter work. Verify bot authority
    // only after it, immediately before the final provider access fence.
    if (this.authorizeProviderRequest && (await this.authorizeProviderRequest()) === false) {
      throw new Error("Opengeni Slack bot provider request is no longer authorized");
    }
    const current = await requireOpenGeniSlackBotConnection(
      this.db,
      this.context.workspaceId,
      this.connection.id,
    );
    const currentMetadata = openGeniSlackBotMetadata(current.metadata);
    if (operation === "file.upload" && !hasOpenGeniSlackFileUploadScope(current.grantedScopes)) {
      throw new SlackBotProviderError("slack_bot_file_upload_scope_missing");
    }
    if (
      current.accountId !== this.context.accountId ||
      current.version !== this.connection.version ||
      result.connectionVersion !== this.connection.version ||
      !currentMetadata ||
      currentMetadata.slackTeamId !== this.metadata.slackTeamId ||
      currentMetadata.botId !== this.metadata.botId ||
      currentMetadata.botUserId !== this.metadata.botUserId
    ) {
      throw new Error("Opengeni Slack bot connection authority changed");
    }
    // Recheck the canonical credential after adapter work, then the exact bot
    // sharing/destination fence immediately before the physical fetch.
    if (
      credentialResolutionMode === "execution" &&
      result.authorizeProviderRequest &&
      !(await result.authorizeProviderRequest())
    ) {
      throw new Error("Opengeni Slack bot provider request is no longer authorized");
    }
    if (
      this.authorizeBotAccess &&
      (await this.authorizeBotAccess(new URL(destinationUrl).pathname.split("/").at(-1) ?? "")) ===
        false
    ) {
      throw new Error("Opengeni Slack bot organization access is no longer authorized");
    }
    return result.headers;
  }

  protected receipt(operation: SlackBotOperation, operationId?: string): SlackBotReceipt {
    return {
      credentialRole: OPENGENI_SLACK_BOT_CREDENTIAL_ROLE,
      credentialLabel: OPENGENI_SLACK_BOT_CREDENTIAL_LABEL,
      connectionId: this.connection.id,
      slackTeamId: this.metadata.slackTeamId,
      operation,
      ...(operationId ? { operationId } : {}),
      ...(operation === "message.post" && operationId ? { clientMessageId: operationId } : {}),
    };
  }

  protected async recordAudit(
    operation: SlackBotOperation,
    outcome: "succeeded" | "failed" | "ambiguous",
    failureCode?: string,
    operationId?: string,
  ): Promise<void> {
    await recordAuditEvent(this.db, {
      accountId: this.context.accountId,
      workspaceId: this.context.workspaceId,
      subjectId: this.context.subjectId,
      action: `slack_bot.${operation}`,
      targetType: "connection",
      targetId: this.connection.id,
      metadata: this.auditMetadata(operation, outcome, failureCode, operationId),
    });
  }

  protected auditMetadata(
    operation: SlackBotOperation,
    outcome: "succeeded" | "failed" | "ambiguous",
    failureCode?: string,
    operationId?: string,
  ): Record<string, unknown> {
    return {
      ...this.receipt(operation, operationId),
      outcome,
      ...(failureCode ? { failureCode } : {}),
      ...(this.context.sessionId ? { sessionId: this.context.sessionId } : {}),
      ...(this.context.scheduledTaskId ? { scheduledTaskId: this.context.scheduledTaskId } : {}),
    };
  }
}

export function responseCursor(payload: SlackPayload): string | null {
  return boundedSlackString(recordOrNull(payload.response_metadata)?.next_cursor, 1_024) || null;
}
