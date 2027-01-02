import PostalMime from "postal-mime";
import {
  reviewEmailSamples,
  reviewSender,
  reviewSubject,
  type LocalMcpBridgeAdapter,
  type LocalMcpBridgeDescriptor,
  type LocalMcpBridgeServer,
  type ReviewEmailSample,
} from "@opengeni/capabilities";
import { TOOL_REVIEW_SELECTION_LABELS_MAX, toolScopeShortfallReason } from "@opengeni/contracts";
import type { ToolReviewCurrentValueRead } from "@opengeni/contracts/tool-review-current-values";
import { bearerTokenRefused, type FetchLike, readResponseJsonBounded } from "@opengeni/network";
import { AsyncLocalStorage } from "node:async_hooks";
import { Buffer } from "node:buffer";
import { decodeWords } from "postal-mime";
import { projectGmailToolResultForModel } from "./gmail-model-projection";
import {
  booleanArg,
  boundedPageSize,
  enumArg,
  labelPageOffset,
  optionalEmailArray,
  optionalString,
  optionalStrings,
  requiredId,
  requiredString,
  requiredStringArray,
} from "./gmail-rest-mcp/arguments";
import {
  type ApprovedEmail,
  approvedEmailNote,
  editedDraftMime,
  takeApprovedEmail,
} from "./gmail-rest-mcp/approved-email";
import {
  GMAIL_BINARY_RESPONSE_MAX_BYTES,
  GMAIL_DOWNLOAD_MAX_BYTES,
  GMAIL_MORE_ACCESS_NEEDED,
  GMAIL_NOT_AVAILABLE_FOR_CONNECTION,
  GMAIL_REST_API_BASE,
  GOOGLE_RESPONSE_MAX_BYTES,
  MAX_ATTACHMENT_BYTES,
  MAX_BODY_CHARS,
  REQUEST_TIMEOUT_MS,
  SAMPLE_LABELS,
  SELECTION_LABELS_BUDGET_MS,
  SELECTION_LABEL_CONCURRENCY,
} from "./gmail-rest-mcp/constants";
import {
  GmailRestAuthError,
  GmailRestInputError,
  GmailRestOutcomeUnknownError,
  GmailRestProviderError,
  gmailOutcomeUncertain,
  gmailProviderError,
  gmailProviderReason,
  gmailRetryAfter,
  safeErrorMessage,
  safeIdentity,
  safeProviderTransportMessage,
} from "./gmail-rest-mcp/errors";
import { headerMap, senderOf } from "./gmail-rest-mcp/headers";
import { labelChanges, labelDefinition } from "./gmail-rest-mcp/labels";
import { mailboxAddress } from "./gmail-rest-mcp/mailboxes";
import {
  MESSAGE_HEADERS,
  decodeBinary,
  draftView,
  isTextBody,
  messageView,
  projectMessage,
  threadView,
  walkParts,
} from "./gmail-rest-mcp/messages";
import {
  APPROVED_EMPTY_SUBJECT,
  assertContentHash,
  attachmentMetadata,
  buildDraftMime,
  safeFileName,
  sha256,
} from "./gmail-rest-mcp/mime";
import { addPagination, boundedMap, headersRecord, unlessDeleted } from "./gmail-rest-mcp/requests";
import {
  GMAIL_COMPOSE_REVIEW_TOOLS,
  GMAIL_REST_MCP_BRIDGE_DESCRIPTOR,
  GMAIL_REST_MCP_TOOLS,
  type GmailTool,
  gmailToolScopeNeed,
  isOfficialGmailMcpConfig,
} from "./gmail-rest-mcp/tools";
import type {
  GmailLabel,
  GmailMessage,
  GmailPart,
  GmailRestMcpBridgeConfig,
  GmailRestMcpBridgeContext,
  GmailRestMcpServerOptions,
  ResolveCredentialResult,
} from "./gmail-rest-mcp/types";
import { gmailToolAvailableOnDeployment, gmailToolSupportsScopes } from "./gmail-rest-tools";
import { NANGO_PROXY_TRANSPORTS, sendWithCredential } from "./nango-transport";
import { isRoutingMutationOutcomeUnknownError } from "./sandbox/routing/routing-session/errors";
import { GMAIL_UPDATE_DRAFT_READ } from "./tool-review-known-reads";

export { gmailToolAvailableOnDeployment, gmailToolSupportsScopes } from "./gmail-rest-tools";
export {
  OFFICIAL_GMAIL_MCP_URL,
  GMAIL_REST_API_BASE,
  GMAIL_DOWNLOAD_MAX_BYTES,
} from "./gmail-rest-mcp/constants";
export { gmailRestResultOutcome } from "./gmail-rest-mcp/errors";
export {
  GMAIL_REST_MCP_BRIDGE_DESCRIPTOR,
  GMAIL_REST_MCP_TOOLS,
  isOfficialGmailMcpConfig,
  gmailRestToolIsMutation,
} from "./gmail-rest-mcp/tools";
export type {
  GmailRestMcpServerOptions,
  GmailFileMaterializationRequest,
  GmailRestMcpBridgeConfig,
  GmailRestMcpBridgeContext,
} from "./gmail-rest-mcp/types";

export class GmailRestMcpServer implements LocalMcpBridgeServer {
  readonly name: string;
  readonly cacheToolsList = false;
  readonly bridge: LocalMcpBridgeDescriptor = GMAIL_REST_MCP_BRIDGE_DESCRIPTOR;
  private readonly fetchImpl: FetchLike;
  private pinnedConnectionId?: string;
  /** What the account was last read to allow, or undefined when it doesn't say. */
  private lastGrant?: { scopes: readonly string[]; fixed: boolean } | undefined;
  private readonly requestContext = new AsyncLocalStorage<{
    signal: AbortSignal | undefined;
    mutationSubmitted: boolean;
  }>();

  constructor(private readonly options: GmailRestMcpServerOptions) {
    this.name = `opengeni-gmail-rest-${safeIdentity(options.serverId)}`;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
  }

  async connect(): Promise<void> {
    const result = await this.options.resolveCredential({
      workspaceId: this.options.workspaceId,
      serverId: this.options.serverId,
      connectionRef: this.options.connectionRef,
      destinationUrl: `${GMAIL_REST_API_BASE}/labels`,
      forceRefresh: false,
      acceptedTransports: NANGO_PROXY_TRANSPORTS,
      ...(this.options.subjectId ? { subjectId: this.options.subjectId } : {}),
    });
    if (result.status === "auth_needed") {
      await this.reportAuthNeeded(result);
      throw new GmailRestAuthError("Authentication required for Gmail");
    }
    this.options.onResolvedConnectionId?.(result.connectionId);
    this.rememberGrant(result);
  }
  async close(): Promise<void> {}
  async invalidateToolsCache(): Promise<void> {}

  async listTools(): Promise<GmailTool[]> {
    return structuredClone(
      GMAIL_REST_MCP_TOOLS.filter((tool) =>
        gmailToolAvailableOnDeployment(tool.name, this.options),
      ),
    );
  }

  private rememberGrant(result: Extract<ResolveCredentialResult, { status: "ok" }>): void {
    this.lastGrant = result.grantedScopes
      ? { scopes: result.grantedScopes, fixed: !!result.proxy }
      : undefined;
  }

  missingToolAccess(toolName: string): "can_allow" | "fixed" | undefined {
    if (!this.lastGrant || !gmailToolScopeNeed(toolName, this.lastGrant.scopes)) return undefined;
    return this.lastGrant.fixed ? "fixed" : "can_allow";
  }

  /** update_draft rewrites the whole draft; its approval reads the draft first with get_draft. */
  currentValueRead(toolName: string): ToolReviewCurrentValueRead | undefined {
    return toolName === "update_draft" ? GMAIL_UPDATE_DRAFT_READ : undefined;
  }

  async reviewContext(
    toolName: string,
    args: Record<string, unknown>,
  ): Promise<Partial<import("@opengeni/contracts").ToolReviewContext>> {
    const account = await this.resolveAccount(toolName, `${GMAIL_REST_API_BASE}/profile`, false);
    // Access the person can allow is asked with the action itself: approving
    // first asks Google for it, so there is one decision, not a card first.
    const accessNeeded = this.reviewAccessNeed(toolName, account);
    if (!accessNeeded) {
      // Ask for missing access before the person is asked to approve the action.
      await this.checkToolGrant(toolName, account);
      return await this.reviewFacts(toolName, args, false);
    }
    // The email being approved must be shown. It is read with the account's
    // read access; without that the review is refused and access asked first.
    const canRead = (tool: string) => gmailToolSupportsScopes(tool, account.grantedScopes ?? []);
    if (GMAIL_COMPOSE_REVIEW_TOOLS.includes(toolName)) {
      if (!canRead(toolName === "send_draft" ? "get_draft" : "get_message"))
        await this.checkToolGrant(toolName, account);
    } else if (!canRead("get_message")) {
      // Message samples only enrich the card; without read access it lists ids.
      return { accessNeeded };
    }
    return { ...(await this.reviewFacts(toolName, args, true)), accessNeeded };
  }

  /**
   * The scopes this tool still needs on the pinned account, when the person
   * can grant them (a native sign-in Opengeni can ask Google again for), or
   * null. A fixed-access or host-owned account is refused as before.
   */
  private reviewAccessNeed(
    toolName: string,
    result: Extract<ResolveCredentialResult, { status: "ok" }>,
  ): import("@opengeni/contracts").ToolReviewAccessNeeded | null {
    const scopeNeed = result.grantedScopes
      ? gmailToolScopeNeed(toolName, result.grantedScopes)
      : null;
    if (!scopeNeed || result.proxy || result.authoritySource === "host") return null;
    return {
      providerDomain: this.options.connectionRef.providerDomain,
      connectionId: result.connectionId,
      scopes: [...scopeNeed],
    };
  }

  private async reviewFacts(
    toolName: string,
    args: Record<string, unknown>,
    readOnly: boolean,
  ): Promise<Partial<import("@opengeni/contracts").ToolReviewContext>> {
    if (GMAIL_COMPOSE_REVIEW_TOOLS.includes(toolName)) {
      // Reading for the preview uses read access when the tool's own is missing.
      const messageTool = readOnly ? "get_message" : toolName;
      const reply = toolName === "send_draft" ? null : await this.readReply(args, messageTool);
      const raw =
        toolName === "send_draft"
          ? (
              await this.readDraft(
                requiredId(args.draftId, "draftId"),
                readOnly ? "get_draft" : toolName,
              )
            ).raw
          : await this.composeMime(args, reply, messageTool);
      if (toolName === "send_draft") assertContentHash(raw, args.expectedContentSha256);
      return await this.emailFacts(raw, reply);
    }
    if (toolName === "delete_draft") {
      // Which draft goes, as the email it is. A draft that can't be read
      // never stops its deletion from being asked.
      try {
        const draft = requiredId(args.draftId, "draftId");
        return await this.emailFacts((await this.readDraft(draft, "get_draft")).raw, null);
      } catch (error) {
        if (reviewReadRefused(error)) throw error;
        return {};
      }
    }
    const labels = await this.labelNames(toolName, args);
    return { ...(await this.selectionFacts(toolName, args)), ...labels };
  }

  /** The mailbox's names for the label ids a call uses, best effort. */
  private async labelNames(
    toolName: string,
    args: Record<string, unknown>,
  ): Promise<Pick<import("@opengeni/contracts").ToolReviewContext, "labelNames">> {
    const ids = new Set(
      [args.labelId, args.labelIds, args.addLabelIds, args.removeLabelIds]
        .flat()
        // Gmail's own labels are named by their ids ("INBOX").
        .filter((id): id is string => typeof id === "string" && !/^[A-Z_]+$/u.test(id)),
    );
    if (toolName === "create_label" || ids.size === 0) return {};
    try {
      const { labels } = await this.request<{ labels?: GmailLabel[] }>(
        "list_labels",
        new URL(`${GMAIL_REST_API_BASE}/labels`),
        {},
        true,
      );
      const names = (labels ?? []).flatMap((label) =>
        label.id && label.name && ids.has(label.id)
          ? [[label.id, reviewText(label.name, 256)] as const]
          : [],
      );
      return names.length > 0 ? { labelNames: Object.fromEntries(names) } : {};
    } catch (error) {
      if (reviewReadRefused(error)) throw error;
      return {};
    }
  }

  /** An email's own parts, as the person approving it reads them. */
  private async emailFacts(
    raw: Buffer,
    reply: GmailMessage | null,
  ): Promise<Partial<import("@opengeni/contracts").ToolReviewContext>> {
    const parsed = await PostalMime.parse(raw, {
      maxHeadersSize: 128 * 1024,
      maxNestingDepth: 128,
    });
    if (
      (parsed.text?.length ?? 0) > MAX_BODY_CHARS ||
      (parsed.html?.length ?? 0) > MAX_BODY_CHARS ||
      parsed.attachments.length > 100
    )
      throw new GmailRestInputError("Email exceeds the review size limit");
    const clean = (value: string) => value.replaceAll("\u0000", "").replace(/\p{Surrogate}/gu, "�");
    // Every line of a repeated header, so the card never leaves an address out.
    const addresses = (name: string) =>
      clean(
        parsed.headers
          .filter((header) => header.key === name && header.value.trim() !== "")
          .map((header) => header.value)
          .join(", "),
      );
    const replyTo = addresses("reply-to");
    const answered = reply ? headerMap(reply.payload?.headers) : undefined;
    return {
      protectedFields: ["raw"],
      email: {
        from: addresses("from"),
        to: addresses("to"),
        cc: addresses("cc"),
        bcc: addresses("bcc"),
        ...(replyTo ? { replyTo } : {}),
        subject: clean(parsed.subject ?? ""),
        textBody: clean(parsed.text ?? ""),
        htmlBody: clean(parsed.html ?? ""),
        contentSha256: sha256(raw),
        attachments: parsed.attachments.map((attachment) => ({
          name: clean(attachment.filename ?? "(Unnamed attachment)"),
          mediaType: attachment.mimeType,
          bytes:
            typeof attachment.content === "string"
              ? Buffer.byteLength(attachment.content)
              : attachment.content.byteLength,
        })),
        ...(answered
          ? {
              inReplyTo: {
                from: clean(decodeWords(answered.from ?? "")).slice(0, 4096),
                subject: clean(decodeWords(answered.subject ?? "")).slice(0, 32768),
              },
            }
          : {}),
      },
    };
  }

  /** The messages or the conversation a call acts on, by subject and sender. */
  private async selectionFacts(
    toolName: string,
    args: Record<string, unknown>,
  ): Promise<Partial<import("@opengeni/contracts").ToolReviewContext>> {
    const thread = ["modify", "trash", "restore", "label", "unlabel"].some(
      (action) => toolName === `${action}_thread`,
    );
    if (
      !thread &&
      ![
        "batch_modify_messages",
        "modify_message",
        "trash_message",
        "restore_message",
        "label_message",
        "unlabel_message",
      ].includes(toolName)
    )
      return {};
    const ids = thread
      ? [args.threadId]
      : Array.isArray(args.messageIds)
        ? args.messageIds
        : args.messageId
          ? [args.messageId]
          : [];
    const selected = [...new Set(ids.filter((id): id is string => typeof id === "string"))].slice(
      0,
      TOOL_REVIEW_SELECTION_LABELS_MAX,
    );
    const describe = async (
      id: string,
      skippable: (error: unknown) => boolean,
    ): Promise<ReviewEmailSample | null> => {
      const url = new URL(
        `${GMAIL_REST_API_BASE}/${thread ? "threads" : "messages"}/${encodeURIComponent(requiredId(id, thread ? "threadId" : "messageId"))}`,
      );
      url.searchParams.set("format", "metadata");
      url.searchParams.set(
        "fields",
        thread
          ? "id,messages(id,internalDate,payload(headers))"
          : "id,internalDate,payload(headers)",
      );
      for (const name of ["Subject", "From"]) url.searchParams.append("metadataHeaders", name);
      let message: GmailMessage;
      try {
        if (thread) {
          // A conversation is known by the message that started it.
          const read = await this.request<{ id?: string; messages?: GmailMessage[] }>(
            "get_thread",
            url,
            {},
            true,
          );
          message = { ...read.messages?.[0], id: read.id ?? "" };
        } else message = await this.request<GmailMessage>("get_message", url, {}, true);
      } catch (error) {
        if (skippable(error)) return null;
        throw error;
      }
      if (message.id !== id)
        throw new GmailRestProviderError(
          "Gmail review metadata did not match the selected message",
        );
      const headers = headerMap(message.payload?.headers);
      const arrived = Number(message.internalDate);
      return {
        id,
        subject: decodeWords(headers.subject ?? ""),
        from: senderOf(headers.from),
        at: message.internalDate && Number.isFinite(arrived) ? arrived : undefined,
      };
    };
    // A message Gmail cannot read for the card (missing, malformed id, rate
    // limit, outage, transport) is said to be unread there, and the action
    // itself reports any real problem when it runs. Authentication and access
    // refusals still fail closed: the grant cannot act on this message either.
    const samples = await Promise.all(
      selected
        .slice(0, SAMPLE_LABELS)
        .map((id) =>
          describe(
            id,
            (error) =>
              error instanceof GmailRestProviderError &&
              error.status !== 401 &&
              error.status !== 403,
          ),
        ),
    );
    // The rest only label the full list in details, so they are best effort:
    // bounded concurrency and time. A missing message is skipped; any other
    // failure (often a rate limit) stops further reads and leaves the
    // remaining rows as ids.
    const rest: Array<Awaited<ReturnType<typeof describe>>> = [];
    const queue = selected.slice(SAMPLE_LABELS);
    const deadline = Date.now() + SELECTION_LABELS_BUDGET_MS;
    let next = 0;
    let stopped = false;
    await Promise.all(
      Array.from({ length: Math.min(SELECTION_LABEL_CONCURRENCY, queue.length) }, async () => {
        while (!stopped && next < queue.length && Date.now() < deadline) {
          const index = next++;
          try {
            rest[index] = await describe(
              queue[index]!,
              (error) => error instanceof GmailRestProviderError && error.status === 404,
            );
          } catch {
            stopped = true;
          }
        }
      }),
    );
    const labels = [...samples, ...rest].filter((label) => label != null);
    return {
      ...reviewEmailSamples(
        samples.map(
          (sample, index) =>
            sample ?? {
              id: selected[index]!,
              unread: thread ? ("conversation" as const) : ("message" as const),
            },
        ),
      ),
      ...(labels.length > 0
        ? {
            selectionLabels: labels.map(({ id, subject, from, at }) => {
              const subtitle = reviewSender(from);
              return {
                id: id.slice(0, 256),
                title: reviewSubject(subject),
                ...(subtitle ? { subtitle } : {}),
                ...(at === undefined ? {} : { at: new Date(at).toISOString() }),
                provenance: "provider_metadata" as const,
              };
            }),
          }
        : {}),
    };
  }

  projectModelToolResult(
    toolName: string,
    result: import("@opengeni/contracts").AttemptToolResult,
    budget: { readonly maxTextBytes: number },
  ): import("@opengeni/contracts").AttemptToolResult {
    return projectGmailToolResultForModel(toolName, result, budget);
  }

  async callTool(toolName: string, args: Record<string, unknown> | null): Promise<any> {
    return (await this.callToolResult(toolName, args)).content;
  }

  async callToolResult(
    toolName: string,
    args: Record<string, unknown> | null,
    meta?: Record<string, unknown> | null,
    options?: { signal?: AbortSignal },
  ): Promise<any> {
    const requestContext = { signal: options?.signal, mutationSubmitted: false };
    // The agent reads what the person changed, also when sending it failed.
    let personsVersion: Record<string, unknown> | undefined;
    try {
      const input = args ?? {};
      if (options?.signal?.aborted) throw new GmailRestInputError("Gmail operation cancelled");
      const approved = takeApprovedEmail(input);
      if (approved) personsVersion = approvedEmailNote(approved.email);
      const operation = async () =>
        approved
          ? await this.executeApprovedEmail(toolName, approved, meta, options?.signal)
          : await this.execute(toolName, input, meta, options?.signal);
      const executed = await this.requestContext.run(requestContext, operation);
      const output = personsVersion
        ? { ...(executed as Record<string, unknown>), ...personsVersion }
        : executed;
      return {
        content: [{ type: "text", text: JSON.stringify(output) }],
        structuredContent: output,
      };
    } catch (error) {
      if (
        isRoutingMutationOutcomeUnknownError(error) ||
        error instanceof GmailRestOutcomeUnknownError
      )
        throw error;
      const refused =
        error instanceof GmailRestProviderError &&
        error.status !== undefined &&
        !gmailOutcomeUncertain(error.status);
      if (requestContext.mutationSubmitted && !refused)
        throw new GmailRestOutcomeUnknownError(
          "Gmail mutation was submitted but its result could not be delivered; outcome is uncertain",
        );
      return {
        isError: true,
        content: [
          { type: "text", text: safeErrorMessage(error) },
          ...(personsVersion ? [{ type: "text", text: JSON.stringify(personsVersion) }] : []),
        ],
        structuredContent: {
          ...personsVersion,
          error: {
            connectorActionOutcome: "not_executed",
            outcomeUnknown: false,
            ...(error instanceof GmailRestProviderError
              ? {
                  status: error.status ?? null,
                  code: error.code,
                  retryable: error.retryable,
                  ...(error.retryAfterMs === undefined ? {} : { retryAfterMs: error.retryAfterMs }),
                }
              : {
                  code:
                    error instanceof GmailRestAuthError
                      ? "authentication_required"
                      : error instanceof GmailRestInputError
                        ? "invalid_input"
                        : "tool_failed",
                  retryable: false,
                }),
          },
        },
      };
    }
  }

  private async execute(
    toolName: string,
    args: Record<string, unknown>,
    meta?: Record<string, unknown> | null,
    signal?: AbortSignal,
  ): Promise<unknown> {
    switch (toolName) {
      case "list_labels":
        return await this.listLabels(args);
      case "get_message":
        return await this.getMessage(args);
      case "get_thread":
        return await this.getThread(args);
      case "search_threads":
        return await this.searchThreads(args);
      case "list_drafts":
        return await this.listDrafts(args);
      case "create_draft":
        return await this.createDraft(args);
      case "send_message":
        return await this.sendMessage(args);
      case "send_draft":
        return await this.sendDraft(args);
      case "label_message":
        return await this.modifyLabels("messages", args, true, false);
      case "unlabel_message":
        return await this.modifyLabels("messages", args, false, false);
      case "label_thread":
        return await this.modifyLabels("threads", args, true, true);
      case "unlabel_thread":
        return await this.modifyLabels("threads", args, false, true);
      default:
        return await this.executeExtra(toolName, args, meta, signal);
    }
  }

  private async executeApprovedEmail(
    toolName: string,
    { args, email }: { args: Record<string, unknown>; email: ApprovedEmail },
    meta?: Record<string, unknown> | null,
    signal?: AbortSignal,
  ): Promise<unknown> {
    // A draft is sent from its saved bytes, so those are changed instead.
    if (toolName === "send_draft") return await this.sendDraft(args, email);
    const { body, ...headers } = email.values;
    return await this.execute(
      toolName,
      {
        ...args,
        ...headers,
        ...(headers.subject === "" ? { subject: APPROVED_EMPTY_SUBJECT } : {}),
        // Formatting written for the old words can't be kept with new ones.
        ...(body === undefined ? {} : { body, htmlBody: undefined }),
      },
      meta,
      signal,
    );
  }

  private async listLabels(args: Record<string, unknown>): Promise<unknown> {
    const pageSize = boundedPageSize(args.pageSize);
    const offset = labelPageOffset(args.pageToken);
    const payload = await this.request<{ labels?: GmailLabel[] }>(
      "list_labels",
      `${GMAIL_REST_API_BASE}/labels`,
      {},
      true,
    );
    const labels = (payload.labels ?? [])
      .filter(
        (label) =>
          (args.includeSystem === true || label.type?.toLowerCase() === "user") &&
          Boolean(label.id),
      )
      .map((label) => ({
        labelId: label.id!,
        name: label.name ?? "",
        ...(args.includeSystem === true ? { type: label.type ?? null } : {}),
        ...(label.color
          ? {
              color: {
                ...(label.color.textColor ? { textColor: label.color.textColor } : {}),
                ...(label.color.backgroundColor
                  ? { backgroundColor: label.color.backgroundColor }
                  : {}),
              },
            }
          : {}),
        ...(Number.isInteger(label.threadsTotal) ? { threadsTotal: label.threadsTotal } : {}),
        ...(Number.isInteger(label.threadsUnread) ? { threadsUnread: label.threadsUnread } : {}),
      }));
    const page = labels.slice(offset, offset + pageSize);
    const nextOffset = offset + page.length;
    return {
      labels: page,
      ...(nextOffset < labels.length ? { nextPageToken: `opengeni-rest:${nextOffset}` } : {}),
    };
  }

  private async getMessage(args: Record<string, unknown>): Promise<unknown> {
    const messageId = requiredId(args.messageId, "messageId");
    const view = messageView(args.messageFormat);
    const url = new URL(`${GMAIL_REST_API_BASE}/messages/${encodeURIComponent(messageId)}`);
    url.searchParams.set("format", view === "full" ? "full" : "metadata");
    if (view !== "full") {
      for (const header of MESSAGE_HEADERS) url.searchParams.append("metadataHeaders", header);
    }
    const message = await this.request<GmailMessage>(
      "get_message",
      url,
      {},
      true,
      GMAIL_BINARY_RESPONSE_MAX_BYTES,
    );
    if (view === "full") await this.hydrateBody(message, "get_message");
    return projectMessage(message, view);
  }

  private async getThread(args: Record<string, unknown>): Promise<unknown> {
    const threadId = requiredId(args.threadId, "threadId");
    const view = messageView(args.messageFormat);
    const url = new URL(`${GMAIL_REST_API_BASE}/threads/${encodeURIComponent(threadId)}`);
    url.searchParams.set("format", view === "full" ? "full" : "metadata");
    if (view !== "full") {
      for (const header of MESSAGE_HEADERS) url.searchParams.append("metadataHeaders", header);
    }
    const thread = await this.request<{
      id?: string;
      historyId?: string;
      messages?: GmailMessage[];
    }>("get_thread", url, {}, true, GMAIL_BINARY_RESPONSE_MAX_BYTES);
    if (view === "full")
      for (const message of thread.messages ?? []) await this.hydrateBody(message, "get_thread");
    return {
      id: thread.id ?? threadId,
      historyId: thread.historyId ?? null,
      messages: (thread.messages ?? []).map((message) => projectMessage(message, view)),
    };
  }

  private async searchThreads(args: Record<string, unknown>): Promise<unknown> {
    const pageSize = boundedPageSize(args.pageSize);
    const idsOnly = args.view === "IDS_ONLY";
    const view = idsOnly ? "minimal" : threadView(args.view);
    const url = new URL(`${GMAIL_REST_API_BASE}/threads`);
    url.searchParams.set("maxResults", String(pageSize));
    const query = optionalString(args.query, "query", 4_096);
    if (query) url.searchParams.set("q", query);
    const pageToken = optionalString(args.pageToken, "pageToken", 4_096);
    if (pageToken) url.searchParams.set("pageToken", pageToken);
    if (args.includeTrash === true) url.searchParams.set("includeSpamTrash", "true");
    if (idsOnly) url.searchParams.set("fields", "threads(id),nextPageToken,resultSizeEstimate");
    const listed = await this.request<{
      threads?: Array<{ id?: string; snippet?: string; historyId?: string }>;
      nextPageToken?: string;
      resultSizeEstimate?: number;
    }>("search_threads", url, {}, true);
    if (idsOnly)
      return {
        threads: (listed.threads ?? []).map((thread) => ({
          id: requiredId(thread.id, "provider thread ID"),
        })),
        ...(listed.nextPageToken ? { nextPageToken: listed.nextPageToken } : {}),
        resultCountEstimate:
          listed.resultSizeEstimate === undefined ? null : String(listed.resultSizeEstimate),
      };
    const threads = await boundedMap(listed.threads ?? [], 5, async (thread) => {
      if (!thread.id) return null;
      const detailUrl = new URL(`${GMAIL_REST_API_BASE}/threads/${encodeURIComponent(thread.id)}`);
      detailUrl.searchParams.set("format", "metadata");
      for (const header of MESSAGE_HEADERS)
        detailUrl.searchParams.append("metadataHeaders", header);
      const detail = await unlessDeleted(
        this.request<{ id?: string; messages?: GmailMessage[] }>(
          "search_threads",
          detailUrl,
          {},
          true,
          GMAIL_BINARY_RESPONSE_MAX_BYTES,
        ),
      );
      if (!detail) return null;
      return {
        id: detail.id ?? thread.id,
        messages: (detail.messages ?? []).map((message) =>
          projectMessage(message, view === "metadata" ? "metadata" : "minimal"),
        ),
      };
    });
    return {
      threads: threads.filter((thread): thread is NonNullable<typeof thread> => thread !== null),
      ...(listed.nextPageToken ? { nextPageToken: listed.nextPageToken } : {}),
      ...(Number.isFinite(listed.resultSizeEstimate)
        ? { resultCountEstimate: String(listed.resultSizeEstimate) }
        : {}),
    };
  }

  private async listDrafts(args: Record<string, unknown>): Promise<unknown> {
    const pageSize = boundedPageSize(args.pageSize);
    const full = draftView(args.view) === "full";
    const url = new URL(`${GMAIL_REST_API_BASE}/drafts`);
    url.searchParams.set("maxResults", String(pageSize));
    const query = optionalString(args.query, "query", 4_096);
    if (query) url.searchParams.set("q", query);
    const pageToken = optionalString(args.pageToken, "pageToken", 4_096);
    if (pageToken) url.searchParams.set("pageToken", pageToken);
    const listed = await this.request<{
      drafts?: Array<{ id?: string; message?: GmailMessage }>;
      nextPageToken?: string;
    }>("list_drafts", url, {}, true);
    const drafts = await boundedMap(listed.drafts ?? [], 5, async (draft) => {
      if (!draft.id) return null;
      const detailUrl = new URL(`${GMAIL_REST_API_BASE}/drafts/${encodeURIComponent(draft.id)}`);
      detailUrl.searchParams.set("format", full ? "full" : "metadata");
      if (!full) {
        for (const header of MESSAGE_HEADERS)
          detailUrl.searchParams.append("metadataHeaders", header);
      }
      const detail = await unlessDeleted(
        this.request<{ id?: string; message?: GmailMessage }>(
          "list_drafts",
          detailUrl,
          {},
          true,
          full ? GMAIL_BINARY_RESPONSE_MAX_BYTES : GOOGLE_RESPONSE_MAX_BYTES,
        ).then(async (found) => {
          if (full && found.message) await this.hydrateBody(found.message, "list_drafts");
          return found;
        }),
      );
      if (!detail) return null;
      return {
        ...(detail.message ? projectMessage(detail.message, full ? "full" : "metadata") : {}),
        id: detail.id ?? draft.id,
        draftId: detail.id ?? draft.id,
        messageId: detail.message?.id ?? null,
      };
    });
    return {
      drafts: drafts.filter((draft): draft is NonNullable<typeof draft> => draft !== null),
      ...(listed.nextPageToken ? { nextPageToken: listed.nextPageToken } : {}),
    };
  }

  private async createDraft(args: Record<string, unknown>): Promise<unknown> {
    const replyToMessageId = optionalString(args.replyToMessageId, "replyToMessageId", 256);
    let reply: GmailMessage | null = null;
    if (replyToMessageId) {
      const url = new URL(
        `${GMAIL_REST_API_BASE}/messages/${encodeURIComponent(replyToMessageId)}`,
      );
      url.searchParams.set("format", "metadata");
      for (const header of ["Message-ID", "References", "Subject", "To", "From"])
        url.searchParams.append("metadataHeaders", header);
      reply = await this.request<GmailMessage>("create_draft", url, {}, true);
    }
    const mime = await this.composeMime(args, reply, "create_draft");
    const created = await this.request<{
      id?: string;
      message?: { id?: string; threadId?: string };
    }>(
      "create_draft",
      `${GMAIL_REST_API_BASE}/drafts`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          message: {
            raw: Buffer.from(mime).toString("base64url"),
            ...(reply?.threadId ? { threadId: reply.threadId } : {}),
          },
        }),
      },
      false,
    );
    return {
      id: created.id ?? null,
      draftId: created.id ?? null,
      messageId: created.message?.id ?? null,
      threadId: created.message?.threadId ?? null,
    };
  }

  /**
   * Sends a freshly composed message immediately. Distinct from create_draft:
   * a message actually needs a recipient, and there is no reviewable
   * intermediate state - the human-approval gate on this tool IS the review.
   */
  private async sendMessage(args: Record<string, unknown>): Promise<unknown> {
    const to = optionalEmailArray(args.to, "to");
    if (
      !args.raw &&
      !args.rawFile &&
      to.length +
        optionalEmailArray(args.cc, "cc").length +
        optionalEmailArray(args.bcc, "bcc").length ===
        0
    ) {
      throw new GmailRestInputError(
        "At least one To, Cc or Bcc recipient is required to send a message",
      );
    }
    const replyToMessageId = optionalString(args.replyToMessageId, "replyToMessageId", 256);
    let reply: GmailMessage | null = null;
    if (replyToMessageId) {
      const url = new URL(
        `${GMAIL_REST_API_BASE}/messages/${encodeURIComponent(replyToMessageId)}`,
      );
      url.searchParams.set("format", "metadata");
      for (const header of ["Message-ID", "References", "Subject", "To", "From"])
        url.searchParams.append("metadataHeaders", header);
      reply = await this.request<GmailMessage>("send_message", url, {}, true);
    }
    const mime = await this.composeMime(args, reply, "send_message");
    const sent = await this.request<{ id?: string; threadId?: string }>(
      "send_message",
      `${GMAIL_REST_API_BASE}/messages/send`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          raw: Buffer.from(mime).toString("base64url"),
          ...(reply?.threadId ? { threadId: reply.threadId } : {}),
        }),
      },
      false,
    );
    return { id: sent.id ?? null, threadId: sent.threadId ?? null };
  }

  /**
   * Sends an existing draft exactly as stored; the draft's own content is the
   * review surface. With `approved`, sends that same draft with the parts the
   * person changed. The bytes go along, so what is sent is what was reviewed.
   * Gmail then takes the message as new and needs the draft's thread named too,
   * or the mailbox files a sent reply as a conversation of its own.
   */
  private async sendDraft(
    args: Record<string, unknown>,
    approved?: ApprovedEmail,
  ): Promise<unknown> {
    const draftId = requiredId(args.draftId, "draftId");
    const stored = await this.readDraft(draftId, "send_draft");
    assertContentHash(stored.raw, args.expectedContentSha256);
    const raw = approved ? await editedDraftMime(stored.raw, approved.values) : stored.raw;
    await this.validateRawSender(raw, "send_draft");
    const sent = await this.request<{ id?: string; threadId?: string }>(
      "send_draft",
      `${GMAIL_REST_API_BASE}/drafts/send`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          id: draftId,
          message: {
            raw: raw.toString("base64url"),
            ...(stored.threadId ? { threadId: stored.threadId } : {}),
          },
        }),
      },
      false,
    );
    return { id: sent.id ?? null, threadId: sent.threadId ?? null };
  }

  private async modifyLabels(
    resource: "messages" | "threads",
    args: Record<string, unknown>,
    add: boolean,
    thread: boolean,
  ): Promise<unknown> {
    const idKey = thread ? "threadId" : "messageId";
    const id = requiredId(args[idKey], idKey);
    const labelIds = requiredStringArray(args.labelIds, "labelIds", 100, 256);
    const toolName = `${add ? "label" : "unlabel"}_${thread ? "thread" : "message"}`;
    const output = await this.request<GmailMessage>(
      toolName,
      `${GMAIL_REST_API_BASE}/${resource}/${encodeURIComponent(id)}/modify`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(add ? { addLabelIds: labelIds } : { removeLabelIds: labelIds }),
      },
      false,
    );
    return {
      id: output.id ?? id,
      threadId: output.threadId ?? (thread ? id : null),
      labelIds: output.labelIds ?? [],
    };
  }

  private async executeExtra(
    tool: string,
    args: Record<string, unknown>,
    meta?: Record<string, unknown> | null,
    signal?: AbortSignal,
  ): Promise<unknown> {
    const json = (body: unknown, method = "POST"): RequestInit => ({
      method,
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      ...(signal ? { signal: signal ?? null } : {}),
    });
    const urlFor = (path: string) => new URL(`${GMAIL_REST_API_BASE}/${path}`);
    if (tool === "get_profile")
      return await this.request(tool, urlFor("profile"), { signal: signal ?? null }, true);
    if (tool === "search_messages") {
      const url = urlFor("messages");
      addPagination(url, args);
      const query = optionalString(args.query, "query", 4096);
      if (query) url.searchParams.set("q", query);
      for (const id of optionalStrings(args.labelIds, "labelIds"))
        url.searchParams.append("labelIds", id);
      if (booleanArg(args.includeSpamTrash, "includeSpamTrash"))
        url.searchParams.set("includeSpamTrash", "true");
      const idsOnly = args.messageFormat === "IDS_ONLY";
      if (idsOnly)
        url.searchParams.set("fields", "messages(id,threadId),nextPageToken,resultSizeEstimate");
      const listed = await this.request<{
        messages?: GmailMessage[];
        nextPageToken?: string;
        resultSizeEstimate?: number;
      }>(tool, url, { signal: signal ?? null }, true);
      if (idsOnly)
        return {
          messages: (listed.messages ?? []).map((message) => ({
            id: requiredId(message.id, "provider message ID"),
            ...(message.threadId ? { threadId: message.threadId } : {}),
          })),
          ...(listed.nextPageToken ? { nextPageToken: listed.nextPageToken } : {}),
          resultCountEstimate: listed.resultSizeEstimate ?? null,
        };
      const view = args.messageFormat === undefined ? "minimal" : messageView(args.messageFormat);
      const messages = await boundedMap(listed.messages ?? [], 5, async (message) => {
        const detailUrl = urlFor(
          `messages/${encodeURIComponent(requiredId(message.id, "provider message ID"))}`,
        );
        detailUrl.searchParams.set("format", view === "full" ? "full" : "metadata");
        if (view !== "full") {
          for (const header of MESSAGE_HEADERS)
            detailUrl.searchParams.append("metadataHeaders", header);
          detailUrl.searchParams.set(
            "fields",
            "id,threadId,labelIds,snippet,internalDate,sizeEstimate,historyId,payload(headers)",
          );
        }
        const detail = await unlessDeleted(
          this.request<GmailMessage>(
            tool,
            detailUrl,
            { signal: signal ?? null },
            true,
            GMAIL_BINARY_RESPONSE_MAX_BYTES,
          ).then(async (found) => {
            if (view === "full") await this.hydrateBody(found, tool, signal);
            return found;
          }),
        );
        if (!detail) return null;
        return projectMessage(detail, view);
      });
      return {
        messages: messages.filter((message) => message !== null),
        ...(listed.nextPageToken ? { nextPageToken: listed.nextPageToken } : {}),
        resultCountEstimate: listed.resultSizeEstimate ?? null,
      };
    }
    if (tool === "get_draft") {
      const draftId = requiredId(args.draftId, "draftId");
      const view = messageView(args.messageFormat);
      const url = urlFor(`drafts/${encodeURIComponent(draftId)}`);
      url.searchParams.set("format", "raw");
      const draft = await this.request<{ id?: string; message?: GmailMessage }>(
        tool,
        url,
        { signal: signal ?? null },
        true,
        GMAIL_BINARY_RESPONSE_MAX_BYTES,
      );
      const raw = decodeBinary(
        requiredString(draft.message?.raw, "provider draft raw", GMAIL_BINARY_RESPONSE_MAX_BYTES),
      );
      const parsed = await PostalMime.parse(raw, {
        maxHeadersSize: 128 * 1024,
        maxNestingDepth: 128,
      });
      const message: GmailMessage = {
        ...draft.message,
        payload: {
          headers: parsed.headers.map((header) => ({
            name: header.originalKey,
            value: header.value,
          })),
        },
      };
      return {
        ...projectMessage(message, view === "full" ? "minimal" : view),
        ...(view === "full"
          ? {
              plaintextBody: parsed.text?.slice(0, MAX_BODY_CHARS) ?? null,
              htmlBody: parsed.html?.slice(0, MAX_BODY_CHARS) ?? null,
              contentTruncated:
                (parsed.text?.length ?? 0) > MAX_BODY_CHARS ||
                (parsed.html?.length ?? 0) > MAX_BODY_CHARS,
              attachments: parsed.attachments.map((attachment) => ({
                filename: attachment.filename,
                mimeType: attachment.mimeType,
                contentId: attachment.contentId ?? null,
                size:
                  typeof attachment.content === "string"
                    ? Buffer.byteLength(attachment.content)
                    : attachment.content.byteLength,
              })),
            }
          : {}),
        id: draft.id ?? draftId,
        draftId: draft.id ?? draftId,
        messageId: draft.message?.id ?? null,
        contentSha256: sha256(raw),
      };
    }
    if (tool === "delete_draft") {
      const id = requiredId(args.draftId, "draftId");
      await this.request(
        tool,
        urlFor(`drafts/${encodeURIComponent(id)}`),
        { method: "DELETE", signal: signal ?? null },
        false,
      );
      return { draftId: id, deleted: true };
    }
    if (tool === "update_draft") {
      const id = requiredId(args.draftId, "draftId");
      if (args.expectedContentSha256 !== undefined)
        assertContentHash((await this.readDraft(id, tool, signal)).raw, args.expectedContentSha256);
      const reply = await this.readReply(args, tool, signal);
      const mime = await this.composeMime(args, reply, tool);
      const draft = await this.request<{ id?: string; message?: GmailMessage }>(
        tool,
        urlFor(`drafts/${encodeURIComponent(id)}`),
        json(
          {
            message: {
              raw: mime.toString("base64url"),
              ...(reply?.threadId ? { threadId: reply.threadId } : {}),
            },
          },
          "PUT",
        ),
        false,
      );
      return {
        draftId: draft.id ?? id,
        id: draft.id ?? id,
        messageId: draft.message?.id ?? null,
        contentSha256: sha256(mime),
      };
    }
    if (["get_label", "create_label", "update_label", "delete_label"].includes(tool)) {
      const id = tool === "create_label" ? undefined : requiredId(args.labelId, "labelId");
      if (id && tool !== "get_label" && !id.startsWith("Label_"))
        throw new GmailRestInputError("Only user-defined Label_ labels can be changed or deleted");
      const url = urlFor(`labels${id ? `/${encodeURIComponent(id)}` : ""}`);
      if (tool === "get_label")
        return await this.request(tool, url, { signal: signal ?? null }, true);
      if (tool === "delete_label") {
        await this.request(tool, url, { method: "DELETE", signal: signal ?? null }, false);
        return { labelId: id, deleted: true };
      }
      const body = labelDefinition(
        args,
        tool === "create_label" || booleanArg(args.replace, "replace"),
      );
      return await this.request(
        tool,
        url,
        json(body, tool === "create_label" ? "POST" : args.replace === true ? "PUT" : "PATCH"),
        false,
      );
    }
    if (["modify_message", "modify_thread", "batch_modify_messages"].includes(tool)) {
      const body: Record<string, unknown> = labelChanges(args);
      let path: string;
      if (tool === "batch_modify_messages") {
        body.ids = [...new Set(requiredStringArray(args.messageIds, "messageIds", 1000, 256))];
        path = "messages/batchModify";
      } else {
        const thread = tool === "modify_thread";
        const id = requiredId(
          args[thread ? "threadId" : "messageId"],
          thread ? "threadId" : "messageId",
        );
        path = `${thread ? "threads" : "messages"}/${encodeURIComponent(id)}/modify`;
      }
      const result = await this.request(tool, urlFor(path), json(body), false);
      return tool === "batch_modify_messages"
        ? {
            status: "acknowledged",
            submittedCount: (body.ids as string[]).length,
            reconciliation: "not_checked",
            message:
              "Gmail accepted changes for this batch. Individual message state has not been checked.",
          }
        : result;
    }
    if (/^(?:trash|restore)_(?:message|thread)$/u.test(tool)) {
      const thread = tool.endsWith("_thread");
      const id = requiredId(
        args[thread ? "threadId" : "messageId"],
        thread ? "threadId" : "messageId",
      );
      return await this.request(
        tool,
        urlFor(
          `${thread ? "threads" : "messages"}/${encodeURIComponent(id)}/${tool.startsWith("trash_") ? "trash" : "untrash"}`,
        ),
        { method: "POST", signal: signal ?? null },
        false,
      );
    }
    if (tool === "get_history") {
      const url = urlFor("history");
      addPagination(url, args);
      const start = requiredString(args.startHistoryId, "startHistoryId", 256);
      if (!/^[0-9]+$/u.test(start))
        throw new GmailRestInputError("startHistoryId must be the opaque numeric Gmail cursor");
      url.searchParams.set("startHistoryId", start);
      const labelId = optionalString(args.labelId, "labelId", 256);
      if (labelId) url.searchParams.set("labelId", labelId);
      for (const type of optionalStrings(args.historyTypes, "historyTypes")) {
        enumArg(type, "historyTypes", [
          "messageAdded",
          "messageDeleted",
          "labelAdded",
          "labelRemoved",
        ]);
        url.searchParams.append("historyTypes", type);
      }
      try {
        return await this.request(tool, url, { signal: signal ?? null }, true);
      } catch (error) {
        if (error instanceof GmailRestProviderError && error.status === 404)
          return { resyncRequired: true, reason: "history_cursor_expired" };
        throw error;
      }
    }
    if (tool === "watch_mailbox") {
      const topic = this.options.watchTopicName;
      if (!topic || !gmailToolAvailableOnDeployment(tool, this.options))
        throw new GmailRestInputError("Gmail watch requires a deployment-configured Pub/Sub topic");
      const labelIds = optionalStrings(args.labelIds, "labelIds");
      const behavior = enumArg(args.labelFilterBehavior, "labelFilterBehavior", [
        "include",
        "exclude",
      ]);
      const result = await this.request<Record<string, unknown>>(
        tool,
        urlFor("watch"),
        json({
          topicName: topic,
          ...(labelIds.length ? { labelIds } : {}),
          ...(behavior ? { labelFilterBehavior: behavior } : {}),
        }),
        false,
      );
      return {
        ...result,
        requiresRenewal: true,
        notificationDelivery: "operator_managed",
        reconciliation: "get_history",
      };
    }
    if (tool === "stop_watch") {
      await this.request(tool, urlFor("stop"), { method: "POST", signal: signal ?? null }, false);
      return { stopped: true };
    }
    if (tool === "get_settings" || tool === "list_settings") {
      const resource = requiredString(args.resource, "resource", 64);
      const roots: Record<string, string> = {
        autoForwarding: "settings/autoForwarding",
        imap: "settings/imap",
        language: "settings/language",
        pop: "settings/pop",
        vacation: "settings/vacation",
        sendAs: "settings/sendAs",
        filters: "settings/filters",
        forwardingAddresses: "settings/forwardingAddresses",
        cseIdentities: "settings/cse/identities",
        cseKeypairs: "settings/cse/keypairs",
      };
      const singleton = ["autoForwarding", "imap", "language", "pop", "vacation"].includes(
        resource,
      );
      let path = roots[resource];
      if (resource === "smimeInfo")
        path = `settings/sendAs/${encodeURIComponent(requiredId(args.sendAsEmail, "sendAsEmail"))}/smimeInfo`;
      if (!path || (singleton && tool === "list_settings"))
        throw new GmailRestInputError("Unsupported Gmail settings resource");
      if (tool === "get_settings" && !singleton)
        path += `/${encodeURIComponent(requiredId(args.id, "id"))}`;
      const url = urlFor(path);
      if (tool === "list_settings" && ["cseIdentities", "cseKeypairs"].includes(resource))
        addPagination(url, args, "pageSize");
      return await this.request(tool, url, { signal: signal ?? null }, true);
    }
    if (tool === "import_message" || tool === "insert_message") {
      const raw = await this.rawInput(args);
      if (!raw) throw new GmailRestInputError("raw or rawFile is required");
      const url = urlFor(tool === "import_message" ? "messages/import" : "messages");
      const date = enumArg(args.internalDateSource, "internalDateSource", [
        "receivedTime",
        "dateHeader",
      ]);
      if (date) url.searchParams.set("internalDateSource", date);
      if (tool === "import_message") {
        url.searchParams.set(
          "processForCalendar",
          String(booleanArg(args.processForCalendar, "processForCalendar")),
        );
        if (booleanArg(args.neverMarkSpam, "neverMarkSpam"))
          url.searchParams.set("neverMarkSpam", "true");
      }
      return await this.request(
        tool,
        url,
        json({
          raw: raw.toString("base64url"),
          labelIds: optionalStrings(args.labelIds, "labelIds"),
        }),
        false,
      );
    }
    if (tool === "download_message" || tool === "download_attachment") {
      if (!this.options.materializeGmailFile)
        throw new GmailRestInputError("Gmail file delivery requires an available agent filesystem");
      const operationId = requiredString(meta?.opengeniOperationId, "trusted operation ID", 36);
      if (
        !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(
          operationId,
        )
      )
        throw new GmailRestInputError("Gmail file delivery requires trusted operation context");
      const id = requiredId(args.messageId, "messageId");
      const url = urlFor(`messages/${encodeURIComponent(id)}`);
      url.searchParams.set("format", tool === "download_message" ? "raw" : "full");
      let destinationUrl = url.toString();
      let bytes: Buffer, filename: string, mediaType: string, identity: string;
      if (tool === "download_message") {
        const message = await this.request<GmailMessage>(
          tool,
          url,
          { signal: signal ?? null },
          true,
          GMAIL_BINARY_RESPONSE_MAX_BYTES,
        );
        bytes = decodeBinary(
          requiredString(message.raw, "provider raw message", GMAIL_BINARY_RESPONSE_MAX_BYTES),
        );
        filename = `message-${safeIdentity(id)}.eml`;
        mediaType = "message/rfc822";
        identity = `message:${id}:raw`;
      } else {
        const partId = args.partId === "" ? "" : optionalString(args.partId, "partId", 256);
        // Attachment IDs are opaque and can be longer than message or part IDs.
        const attachmentId = optionalString(args.attachmentId, "attachmentId", 4096);
        if (partId === undefined && !attachmentId)
          throw new GmailRestInputError("partId or attachmentId is required");
        if (partId === undefined) {
          // Provider attachment tokens can change between metadata reads. Use
          // the original token on its message-scoped endpoint, without trying
          // to match it against a new snapshot. A stable part ID preserves MIME
          // metadata; callers with only a token may supply the known filename.
          bytes = await this.partBytes(id, { body: { attachmentId: attachmentId! } }, tool, signal);
          destinationUrl = `${GMAIL_REST_API_BASE}/messages/${encodeURIComponent(id)}/attachments/${encodeURIComponent(attachmentId!)}`;
          filename = safeFileName(
            optionalString(args.fileName, "fileName", 1024) ??
              `attachment-${sha256(Buffer.from(attachmentId!)).slice(0, 24)}.bin`,
          );
          mediaType = "application/octet-stream";
          identity = `message:${id}:attachment:${sha256(Buffer.from(attachmentId!))}`;
        } else {
          const message = await this.request<GmailMessage>(
            tool,
            url,
            { signal: signal ?? null },
            true,
            GMAIL_BINARY_RESPONSE_MAX_BYTES,
          );
          const part = walkParts(message.payload).find((item) => (item.partId ?? "") === partId);
          if (!part || part.parts?.length)
            throw new GmailRestInputError("Requested MIME leaf part was not found in this message");
          bytes = await this.partBytes(id, part, tool, signal);
          filename = safeFileName(part.filename || `part-${safeIdentity(part.partId || "0")}.bin`);
          mediaType = part.mimeType ?? "application/octet-stream";
          identity = `message:${id}:part:${part.partId ?? ""}`;
        }
      }
      if (bytes.byteLength > GMAIL_DOWNLOAD_MAX_BYTES)
        throw new GmailRestInputError("Gmail download exceeds 50 MiB");
      const connectionId = this.pinnedConnectionId!;
      return await this.options.materializeGmailFile({
        serverId: this.options.serverId,
        connectionId,
        operationId,
        providerAttachmentId: { provider: "google-gmail", kind: "attachment", value: identity },
        fileName: filename,
        mediaType,
        bytes,
        authorizeProviderRequest: async () => {
          if (signal?.aborted) return false;
          const current = await this.options.resolveCredential({
            workspaceId: this.options.workspaceId,
            ...(this.options.subjectId ? { subjectId: this.options.subjectId } : {}),
            serverId: this.options.serverId,
            toolName: tool,
            connectionRef: this.options.connectionRef,
            destinationUrl,
            acceptedTransports: NANGO_PROXY_TRANSPORTS,
          });
          return (
            current.status === "ok" &&
            current.connectionId === connectionId &&
            (!current.authorizeProviderRequest || (await current.authorizeProviderRequest()))
          );
        },
      });
    }
    throw new GmailRestInputError(`Unsupported Gmail tool: ${tool}`);
  }

  private async partBytes(
    messageId: string,
    part: GmailPart,
    tool: string,
    signal?: AbortSignal,
  ): Promise<Buffer> {
    if ((part.body?.size ?? 0) > GMAIL_DOWNLOAD_MAX_BYTES)
      throw new GmailRestInputError("Gmail MIME part exceeds 50 MiB");
    let data = part.body?.data;
    let expectedSize = part.body?.size;
    if (data === undefined && part.body?.attachmentId) {
      const body = await this.request<{ data?: string; size?: number }>(
        tool,
        `${GMAIL_REST_API_BASE}/messages/${encodeURIComponent(messageId)}/attachments/${encodeURIComponent(part.body.attachmentId)}`,
        { signal: signal ?? null },
        true,
        GMAIL_BINARY_RESPONSE_MAX_BYTES,
      );
      data = body.data;
      expectedSize ??= body.size;
    }
    if (data === undefined && expectedSize === 0) return Buffer.alloc(0);
    if (data === undefined)
      throw new GmailRestProviderError("Gmail did not provide the requested MIME part bytes");
    const bytes = decodeBinary(data);
    if (
      bytes.byteLength > GMAIL_DOWNLOAD_MAX_BYTES ||
      (expectedSize !== undefined && bytes.byteLength !== expectedSize)
    )
      throw new GmailRestProviderError("Gmail MIME part size verification failed");
    return bytes;
  }

  private async hydrateBody(
    message: GmailMessage,
    tool: string,
    signal?: AbortSignal,
  ): Promise<void> {
    if (!message.id) return;
    for (const part of walkParts(message.payload)) {
      if (isTextBody(part) && part.body?.attachmentId && part.body.data === undefined) {
        part.body.data = (await this.partBytes(message.id, part, tool, signal)).toString(
          "base64url",
        );
      }
    }
  }

  private async readDraft(
    id: string,
    tool: string,
    signal?: AbortSignal,
  ): Promise<{ raw: Buffer; threadId: string | undefined }> {
    const url = new URL(`${GMAIL_REST_API_BASE}/drafts/${encodeURIComponent(id)}`);
    url.searchParams.set("format", "raw");
    const draft = await this.request<{ message?: GmailMessage }>(
      tool,
      url,
      { signal: signal ?? null },
      true,
      GMAIL_BINARY_RESPONSE_MAX_BYTES,
    );
    return {
      raw: decodeBinary(
        requiredString(draft.message?.raw, "provider draft raw", GMAIL_BINARY_RESPONSE_MAX_BYTES),
      ),
      threadId: draft.message?.threadId,
    };
  }

  private async readReply(
    args: Record<string, unknown>,
    tool: string,
    signal?: AbortSignal,
  ): Promise<GmailMessage | null> {
    const id = optionalString(args.replyToMessageId, "replyToMessageId", 256);
    if (!id) return null;
    const url = new URL(`${GMAIL_REST_API_BASE}/messages/${encodeURIComponent(id)}`);
    url.searchParams.set("format", "metadata");
    return await this.request(tool, url, { signal: signal ?? null }, true);
  }

  private async rawInput(args: Record<string, unknown>): Promise<Buffer | null> {
    if (args.raw !== undefined && args.rawFile !== undefined)
      throw new GmailRestInputError("Choose raw or rawFile, not both");
    const raw = args.rawFile
      ? Buffer.from(await this.readFileInput(args.rawFile, 35 * 1024 * 1024))
      : args.raw !== undefined
        ? decodeBinary(requiredString(args.raw, "raw", GMAIL_BINARY_RESPONSE_MAX_BYTES))
        : null;
    if (raw && (raw.length === 0 || raw.length > 35 * 1024 * 1024))
      throw new GmailRestInputError("RFC 5322 message must contain 1 byte to 35 MiB");
    return raw;
  }

  private fileInputReference(value: unknown): { path: string; sha256: string } {
    if (!value || typeof value !== "object" || Array.isArray(value))
      throw new GmailRestInputError("file must contain path and sha256");
    const file = value as Record<string, unknown>;
    const path = requiredString(file.path, "file.path", 4096),
      hash = requiredString(file.sha256, "file.sha256", 64);
    if (!/^[0-9a-f]{64}$/iu.test(hash))
      throw new GmailRestInputError("file.sha256 must be an exact SHA-256");
    if (!this.options.readGmailFile)
      throw new GmailRestInputError("Gmail file input requires an available agent filesystem");
    return { path, sha256: hash.toLowerCase() };
  }

  private async readFileInput(
    value: unknown,
    maxBytes = MAX_ATTACHMENT_BYTES,
  ): Promise<Uint8Array> {
    const reference = this.fileInputReference(value);
    const bytes = await this.options.readGmailFile!({ ...reference, maxBytes });
    if (bytes.byteLength > maxBytes || sha256(bytes) !== reference.sha256)
      throw new GmailRestInputError("Gmail file bytes changed or exceed the input size limit");
    return bytes;
  }

  private async composeMime(
    args: Record<string, unknown>,
    reply: GmailMessage | null,
    tool: string,
  ): Promise<Buffer> {
    const raw = await this.rawInput(args);
    if (raw) {
      if (
        ["to", "cc", "bcc", "subject", "body", "htmlBody", "attachments", "from", "replyTo"].some(
          (key) => args[key] !== undefined,
        )
      )
        throw new GmailRestInputError("raw/rawFile cannot be combined with composing fields");
      await this.validateRawSender(raw, tool);
      return raw;
    }
    if (
      args.attachments !== undefined &&
      (!Array.isArray(args.attachments) || args.attachments.length > 100)
    )
      throw new GmailRestInputError("attachments must be an array of at most 100 items");
    // Validate the complete descriptor list before any filesystem work. A
    // request-local cache shares exact reads, never attachment occurrences or
    // authorization across operations. Distinct files retain parallel I/O.
    const descriptors = (args.attachments as unknown[] | undefined)?.map((value) => {
      if (!value || typeof value !== "object" || Array.isArray(value))
        throw new GmailRestInputError("Invalid attachment");
      const item = value as Record<string, unknown>;
      if (item.file !== undefined && item.content !== undefined)
        throw new GmailRestInputError("Choose attachment file or content, not both");
      const reference = item.file === undefined ? undefined : this.fileInputReference(item.file);
      return { item, reference };
    });
    for (const [index, { item }] of (descriptors ?? []).entries()) attachmentMetadata(item, index);
    const reads = new Map<string, Promise<string>>();
    const settled =
      descriptors &&
      (await Promise.allSettled(
        descriptors.map(async ({ item, reference }) => {
          if (!reference) return item;
          const key = JSON.stringify([reference.path, reference.sha256]);
          let read = reads.get(key);
          if (!read) {
            read = this.readFileInput(reference).then((bytes) =>
              Buffer.from(bytes).toString("base64"),
            );
            reads.set(key, read);
          }
          return { ...item, content: await read };
        }),
      ));
    const failed = settled?.find(
      (result): result is PromiseRejectedResult => result.status === "rejected",
    );
    if (failed) throw failed.reason;
    const attachments = settled?.map(
      (result) => (result as PromiseFulfilledResult<Record<string, unknown>>).value,
    );
    const mime = Buffer.from(
      buildDraftMime({ ...args, ...(attachments ? { attachments } : {}) }, reply),
    );
    if (mime.length > 35 * 1024 * 1024)
      throw new GmailRestInputError("Encoded Gmail message exceeds 35 MiB");
    await this.validateRawSender(mime, tool);
    return mime;
  }

  private async validateRawSender(raw: Buffer, tool: string): Promise<void> {
    const headerEnd = raw.indexOf("\r\n\r\n") >= 0 ? raw.indexOf("\r\n\r\n") : raw.indexOf("\n\n");
    if (headerEnd < 0 || headerEnd > 128 * 1024)
      throw new GmailRestInputError("Invalid RFC 5322 message headers");
    const headers = raw
      .subarray(0, headerEnd)
      .toString("latin1")
      .replace(/\r?\n[ \t]+/gu, " ");
    const froms = headers.match(/^From:.*$/gimu) ?? [];
    if (froms.length > 1)
      throw new GmailRestInputError("A message must have at most one From header");
    if (froms.length === 0) return;
    const from = mailboxAddress(froms[0]!.slice(5).trim());
    const aliases = await this.request<{
      sendAs?: Array<{ sendAsEmail?: string; isPrimary?: boolean; verificationStatus?: string }>;
    }>(tool, `${GMAIL_REST_API_BASE}/settings/sendAs`, {}, true);
    if (
      !aliases.sendAs?.some(
        (alias) =>
          alias.sendAsEmail?.toLowerCase() === from.toLowerCase() &&
          (alias.isPrimary || alias.verificationStatus === "accepted"),
      )
    )
      throw new GmailRestInputError(
        "From must match the connected account or a verified send-as alias",
      );
  }

  private async reportAuthNeeded(
    result: Extract<ResolveCredentialResult, { status: "auth_needed" }>,
    toolName?: string,
  ): Promise<void> {
    await this.options.onAuthNeeded?.({
      serverId: this.options.serverId,
      ...(toolName ? { toolName } : {}),
      providerDomain: result.providerDomain,
      ...(result.provider ? { provider: result.provider } : {}),
      reason: result.reason,
      ...(result.connectionId ? { connectionId: result.connectionId } : {}),
      ...(result.authoritySource === "host" || this.options.connectionRef.authoritySource === "host"
        ? { authoritySource: "host" as const }
        : {}),
      ...(result.scopes ? { scopes: result.scopes } : {}),
      ...(result.resource ? { resource: result.resource } : {}),
      ...(result.selectedResources ? { selectedResources: result.selectedResources } : {}),
      ...(result.authorizationUrl ? { authorizationUrl: result.authorizationUrl } : {}),
      ...(this.options.subjectId ? { subjectId: this.options.subjectId } : {}),
    });
  }

  /** Resolve the pinned account's credential for one tool and check its grant. */
  private async resolveForTool(
    toolName: string,
    destinationUrl: string,
    forceRefresh: boolean,
  ): Promise<Extract<ResolveCredentialResult, { status: "ok" }>> {
    const result = await this.resolveAccount(toolName, destinationUrl, forceRefresh);
    return await this.checkToolGrant(toolName, result);
  }

  /** Resolve and pin the account's credential, without checking its grant. */
  private async resolveAccount(
    toolName: string,
    destinationUrl: string,
    forceRefresh: boolean,
  ): Promise<Extract<ResolveCredentialResult, { status: "ok" }>> {
    const result = await this.options.resolveCredential({
      workspaceId: this.options.workspaceId,
      serverId: this.options.serverId,
      connectionRef: this.options.connectionRef,
      destinationUrl,
      toolName,
      forceRefresh,
      acceptedTransports: NANGO_PROXY_TRANSPORTS,
      ...(this.options.subjectId ? { subjectId: this.options.subjectId } : {}),
    });
    if (result.status === "auth_needed") {
      await this.reportAuthNeeded(result, toolName);
      throw new GmailRestAuthError("Authentication required for Gmail");
    }
    this.options.onResolvedConnectionId?.(result.connectionId);
    if (this.pinnedConnectionId && this.pinnedConnectionId !== result.connectionId) {
      throw new GmailRestAuthError("Gmail account changed during this tool session");
    }
    this.pinnedConnectionId = result.connectionId;
    this.rememberGrant(result);
    return result;
  }

  /** Refuse a tool its account's grant doesn't cover, asking for the access in the chat. */
  private async checkToolGrant(
    toolName: string,
    result: Extract<ResolveCredentialResult, { status: "ok" }>,
  ): Promise<Extract<ResolveCredentialResult, { status: "ok" }>> {
    // A host-supplied credential may not report grants; Google then decides.
    const scopeNeed = result.grantedScopes
      ? gmailToolScopeNeed(toolName, result.grantedScopes)
      : null;
    if (scopeNeed) {
      // A proxy-managed account (Nango) has fixed access: asking for more
      // would only reopen the same consent, so the tool is simply not
      // available for it and no step-up is offered.
      const fixedAccess = !!result.proxy;
      await this.options.onAuthNeeded?.({
        serverId: this.options.serverId,
        toolName,
        providerDomain: this.options.connectionRef.providerDomain,
        ...(this.options.connectionRef.provider
          ? { provider: this.options.connectionRef.provider }
          : {}),
        ...toolScopeShortfallReason(fixedAccess),
        connectionId: result.connectionId,
        ...(result.authoritySource === "host" ? { authoritySource: "host" as const } : {}),
        scopes: [...scopeNeed],
        ...(this.options.connectionRef.resource
          ? { resource: this.options.connectionRef.resource }
          : {}),
        ...(this.options.subjectId ? { subjectId: this.options.subjectId } : {}),
      });
      if (fixedAccess) throw new GmailRestProviderError(GMAIL_NOT_AVAILABLE_FOR_CONNECTION, 403);
      throw new GmailRestAuthError(GMAIL_MORE_ACCESS_NEEDED);
    }
    return result;
  }

  private async request<T>(
    toolName: string,
    urlInput: string | URL,
    init: RequestInit,
    replaySafe: boolean,
    maxBytes = GOOGLE_RESPONSE_MAX_BYTES,
  ): Promise<T> {
    const url = new URL(urlInput);
    if (
      url.protocol !== "https:" ||
      url.hostname !== "gmail.googleapis.com" ||
      !url.pathname.startsWith("/gmail/v1/users/me/")
    ) {
      throw new Error("Gmail REST destination binding mismatch");
    }
    const resolve = async (forceRefresh: boolean) =>
      await this.resolveForTool(toolName, url.toString(), forceRefresh);
    const send = async (credential: Extract<ResolveCredentialResult, { status: "ok" }>) => {
      const context = this.requestContext.getStore();
      const request: RequestInit & { headers: Record<string, string> } = {
        ...init,
        headers: headersRecord(init.headers),
        redirect: "error",
        signal: AbortSignal.any([
          ...(init.signal || context?.signal ? [init.signal || context!.signal!] : []),
          AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        ]),
      };
      if (!replaySafe && context) context.mutationSubmitted = true;
      return await sendWithCredential(this.fetchImpl, url, request, credential, {
        ...(this.options.recordNangoUsage ? { recorder: this.options.recordNangoUsage } : {}),
        toolName,
      });
    };
    const sendBounded = async (credential: Extract<ResolveCredentialResult, { status: "ok" }>) => {
      if (credential.authorizeProviderRequest && !(await credential.authorizeProviderRequest())) {
        throw new GmailRestAuthError("Authentication required for Gmail");
      }
      try {
        return await send(credential);
      } catch (error) {
        if (error instanceof GmailRestAuthError) throw error;
        if (!replaySafe)
          throw new GmailRestOutcomeUnknownError(
            "Gmail mutation request failed after submission; outcome is uncertain",
          );
        throw new GmailRestProviderError(
          `Gmail request failed: ${safeProviderTransportMessage(error)}`,
        );
      }
    };
    const first = await resolve(false);
    let response = await sendBounded(first);
    if (response.status === 401) {
      await response.body?.cancel().catch(() => undefined);
      const uncertain = () =>
        new GmailRestOutcomeUnknownError(
          "Gmail authentication expired after the mutation was submitted; outcome is uncertain",
        );
      // A change is sent again only when Google itself said it refused the
      // token. Nango answers a proxied request, so its 401 is no such proof.
      if (!replaySafe && (first.proxy || !bearerTokenRefused(response))) throw uncertain();
      response = await sendBounded(await resolve(true));
      if (!replaySafe && response.status === 401) {
        await response.body?.cancel().catch(() => undefined);
        throw uncertain();
      }
    }
    if (
      response.ok &&
      (response.status === 204 ||
        response.headers.get("content-length") === "0" ||
        (!replaySafe &&
          ["delete_draft", "delete_label", "batch_modify_messages", "stop_watch"].includes(
            toolName,
          )))
    ) {
      await response.body?.cancel().catch(() => undefined);
      return {} as T;
    }
    const payload = await readResponseJsonBounded<unknown>(
      response,
      maxBytes,
      "Gmail REST response",
    ).catch((error) => {
      // A refusal stays one when its body is not JSON, as Google's front end
      // answers in HTML: the change did not happen.
      if (!replaySafe && (response.ok || gmailOutcomeUncertain(response.status)))
        throw new GmailRestOutcomeUnknownError(
          `Gmail mutation returned an unreadable response (${response.status}); outcome is uncertain`,
        );
      throw new GmailRestProviderError(
        `Gmail returned an unreadable response (${response.status}): ${safeErrorMessage(error)}`,
        // Keep a refusal's status even when its body is not JSON, so 401/403
        // are still recognized as authentication and access refusals.
        response.ok ? undefined : response.status,
        undefined,
        gmailRetryAfter(response.headers.get("retry-after")),
      );
    });
    if (!response.ok) {
      if (!replaySafe && gmailOutcomeUncertain(response.status))
        throw new GmailRestOutcomeUnknownError(
          `Gmail mutation returned ${response.status}; outcome is uncertain`,
        );
      throw new GmailRestProviderError(
        gmailProviderError(response.status, payload),
        response.status,
        gmailProviderReason(payload),
        gmailRetryAfter(response.headers.get("retry-after")),
      );
    }
    return payload as T;
  }
}

export const GMAIL_REST_MCP_BRIDGE_ADAPTER: LocalMcpBridgeAdapter<
  GmailRestMcpBridgeConfig,
  GmailRestMcpBridgeContext
> = Object.freeze({
  adapterId: GMAIL_REST_MCP_BRIDGE_DESCRIPTOR.adapterId,
  matches: (config: GmailRestMcpBridgeConfig) =>
    isOfficialGmailMcpConfig(config.url, config.connectionRef),
  create: (config: GmailRestMcpBridgeConfig, context: GmailRestMcpBridgeContext) => {
    if (!config.connectionRef) {
      throw new Error("Gmail REST bridge requires a connection reference");
    }
    return new GmailRestMcpServer({
      ...context,
      connectionRef: config.connectionRef,
    });
  },
  toolScopeNeed: gmailToolScopeNeed,
});

/** Whether a read for a review failed because the account may not make it. */
function reviewReadRefused(error: unknown): boolean {
  return (
    error instanceof GmailRestAuthError ||
    (error instanceof GmailRestProviderError && (error.status === 401 || error.status === 403))
  );
}

/** Mailbox text as a review can hold it. */
function reviewText(value: string, max: number): string {
  return value
    .replaceAll("\u0000", "")
    .replace(/\p{Surrogate}/gu, "\uFFFD")
    .slice(0, max);
}
