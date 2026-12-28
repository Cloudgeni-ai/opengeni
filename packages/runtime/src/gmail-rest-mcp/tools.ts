import type { MCPServer } from "@openai/agents";
import { defineLocalMcpBridgeDescriptor } from "@opengeni/capabilities";
import type { McpServerConnectionRef } from "@opengeni/contracts";
import { nangoProviderDomain } from "@opengeni/contracts/nango";
import {
  GMAIL_ATTACHMENT_SOURCE_PROPERTIES,
  GMAIL_COMPOSE_PROPERTIES,
  GMAIL_EXTRA_MUTATIONS,
  GMAIL_EXTRA_TOOLS,
  gmailToolRequiredScope,
  gmailToolSupportsScopes,
} from "../gmail-rest-tools";
import { MAX_PAGE_SIZE, OFFICIAL_GMAIL_MCP_URL } from "./constants";
import { canonicalUrl } from "./errors";

const MUTATION_TOOLS = new Set([
  ...GMAIL_EXTRA_MUTATIONS,
  "create_draft",
  "send_message",
  "send_draft",
  "label_message",
  "label_thread",
  "unlabel_message",
  "unlabel_thread",
]);

/** Tools whose review composes the email, which needs the tool's own access. */
export const GMAIL_COMPOSE_REVIEW_TOOLS = [
  "send_draft",
  "send_message",
  "create_draft",
  "update_draft",
];

export const GMAIL_REST_MCP_BRIDGE_DESCRIPTOR = defineLocalMcpBridgeDescriptor({
  adapterId: "gmail-rest",
  providerId: "google-gmail",
  catalogIdentity: `mcp:${OFFICIAL_GMAIL_MCP_URL}`,
  authority: "connection",
  toolSurface: "static_reviewed",
  mutationReplay: "safe_reads_only",
  destinations: [{ origin: "https://gmail.googleapis.com", pathPrefix: "/gmail/v1/users/me/" }],
});

export type GmailTool = Awaited<ReturnType<MCPServer["listTools"]>>[number] & {
  annotations?: {
    readOnlyHint: boolean;
    destructiveHint: boolean;
    idempotentHint: boolean;
    openWorldHint: boolean;
  };
};

const messageFormatSchema = {
  type: "string",
  enum: ["MESSAGE_FORMAT_UNSPECIFIED", "MINIMAL", "FULL_CONTENT", "METADATA_ONLY"],
  description: "Controls whether metadata, snippets, or full message bodies are returned.",
} as const;

const labelMutationProperties = {
  labelIds: {
    type: "array",
    items: { type: "string" },
    description: "Label IDs returned by list_labels.",
  },
} as const;

export const GMAIL_REST_MCP_TOOLS: GmailTool[] = [
  {
    name: "create_draft",
    description: "Creates a Gmail draft. This never sends the message.",
    inputSchema: {
      type: "object",
      required: [],
      additionalProperties: false,
      properties: {
        to: { type: "array", items: { type: "string" } },
        cc: { type: "array", items: { type: "string" } },
        bcc: { type: "array", items: { type: "string" } },
        subject: { type: "string" },
        body: { type: "string" },
        htmlBody: { type: "string" },
        replyToMessageId: { type: "string" },
        attachments: {
          type: "array",
          items: {
            type: "object",
            required: ["content"],
            properties: {
              content: { type: "string", description: "Base64-encoded attachment bytes." },
              filename: { type: "string" },
              mimeType: { type: "string" },
              inline: { type: "boolean" },
            },
          },
        },
      },
    },
  },
  {
    name: "send_message",
    description:
      "Sends a new email immediately from the connected Gmail account. Uses the selected approval setting; sending cannot be undone.",
    inputSchema: {
      type: "object",
      required: ["to"],
      additionalProperties: false,
      properties: {
        to: { type: "array", items: { type: "string" }, minItems: 1 },
        cc: { type: "array", items: { type: "string" } },
        bcc: { type: "array", items: { type: "string" } },
        subject: { type: "string" },
        body: { type: "string" },
        htmlBody: { type: "string" },
        replyToMessageId: { type: "string" },
        attachments: {
          type: "array",
          items: {
            type: "object",
            required: ["content"],
            properties: {
              content: { type: "string", description: "Base64-encoded attachment bytes." },
              filename: { type: "string" },
              mimeType: { type: "string" },
              inline: { type: "boolean" },
            },
          },
        },
      },
    },
  },
  {
    name: "send_draft",
    description:
      "Sends an existing Gmail draft as-is. Uses the selected approval setting; sending cannot be undone. Use get_message on the draft's message ID to review its content first.",
    inputSchema: {
      type: "object",
      required: ["draftId"],
      additionalProperties: false,
      properties: {
        draftId: { type: "string" },
      },
    },
  },
  {
    name: "list_drafts",
    description: "Lists Gmail drafts with bounded pagination.",
    inputSchema: {
      type: "object",
      required: [],
      additionalProperties: false,
      properties: {
        pageSize: { type: "integer", minimum: 1, maximum: MAX_PAGE_SIZE },
        pageToken: { type: "string" },
        query: { type: "string" },
        view: {
          type: "string",
          enum: ["DRAFT_VIEW_UNSPECIFIED", "DRAFT_VIEW_METADATA_ONLY", "DRAFT_VIEW_FULL"],
        },
      },
    },
  },
  {
    name: "get_thread",
    description: "Retrieves one Gmail thread and its messages.",
    inputSchema: {
      type: "object",
      required: ["threadId"],
      additionalProperties: false,
      properties: { threadId: { type: "string" }, messageFormat: messageFormatSchema },
    },
  },
  {
    name: "get_message",
    description: "Retrieves one Gmail message by ID.",
    inputSchema: {
      type: "object",
      required: ["messageId"],
      additionalProperties: false,
      properties: { messageId: { type: "string" }, messageFormat: messageFormatSchema },
    },
  },
  {
    name: "search_threads",
    description:
      "Searches Gmail threads using Gmail query syntax. IDS_ONLY returns thread IDs with one request per page and no message reads.",
    inputSchema: {
      type: "object",
      required: [],
      additionalProperties: false,
      properties: {
        query: { type: "string" },
        pageSize: { type: "integer", minimum: 1, maximum: MAX_PAGE_SIZE },
        pageToken: { type: "string" },
        includeTrash: { type: "boolean" },
        view: {
          type: "string",
          enum: [
            "THREAD_VIEW_UNSPECIFIED",
            "THREAD_VIEW_METADATA_ONLY",
            "THREAD_VIEW_MINIMAL",
            "IDS_ONLY",
          ],
        },
      },
    },
  },
  {
    name: "label_thread",
    description: "Adds labels to a Gmail thread.",
    inputSchema: {
      type: "object",
      required: ["threadId", "labelIds"],
      additionalProperties: false,
      properties: { threadId: { type: "string" }, ...labelMutationProperties },
    },
  },
  {
    name: "unlabel_thread",
    description: "Removes labels from a Gmail thread.",
    inputSchema: {
      type: "object",
      required: ["threadId", "labelIds"],
      additionalProperties: false,
      properties: { threadId: { type: "string" }, ...labelMutationProperties },
    },
  },
  {
    name: "list_labels",
    description: "Lists user-defined Gmail labels with bounded pagination.",
    inputSchema: {
      type: "object",
      properties: {
        pageSize: { type: "integer", minimum: 1, maximum: MAX_PAGE_SIZE },
        pageToken: { type: "string" },
      },
      required: [],
      additionalProperties: false,
    },
  },
  {
    name: "label_message",
    description: "Adds labels to a Gmail message.",
    inputSchema: {
      type: "object",
      required: ["messageId", "labelIds"],
      additionalProperties: false,
      properties: { messageId: { type: "string" }, ...labelMutationProperties },
    },
  },
  {
    name: "unlabel_message",
    description: "Removes labels from a Gmail message.",
    inputSchema: {
      type: "object",
      required: ["messageId", "labelIds"],
      additionalProperties: false,
      properties: { messageId: { type: "string" }, ...labelMutationProperties },
    },
  },
];

GMAIL_REST_MCP_TOOLS.push(...GMAIL_EXTRA_TOOLS);
for (const tool of GMAIL_REST_MCP_TOOLS) {
  const schema = tool.inputSchema as { properties: Record<string, any>; required: string[] };
  if (["create_draft", "send_message", "update_draft"].includes(tool.name)) {
    const original = GMAIL_REST_MCP_TOOLS.find((item) => item.name === "create_draft")!
      .inputSchema as typeof schema;
    schema.properties = {
      ...original.properties,
      ...schema.properties,
      ...GMAIL_COMPOSE_PROPERTIES,
    };
    const attachments = schema.properties.attachments;
    attachments.items = {
      ...attachments.items,
      required: [],
      additionalProperties: false,
      properties: { ...attachments.items.properties, ...GMAIL_ATTACHMENT_SOURCE_PROPERTIES },
    };
    if (tool.name === "send_message") schema.required = [];
  }
  if (tool.name === "send_draft") {
    schema.properties.expectedContentSha256 = {
      type: "string",
      description:
        "SHA-256 returned by get_draft. Required to bind sending to reviewed draft bytes.",
    };
    schema.required.push("expectedContentSha256");
    tool.description =
      "Sends the exact reviewed draft bytes. Obtain contentSha256 from get_draft; changed draft content is rejected before submission. Uses the selected approval setting.";
  }
  if (tool.name === "list_labels") {
    schema.properties.includeSystem = {
      type: "boolean",
      description:
        "Include INBOX, UNREAD, STARRED, IMPORTANT, SPAM, TRASH and other system labels.",
    };
  }
  tool.annotations = {
    readOnlyHint: !MUTATION_TOOLS.has(tool.name),
    // These are provider-effect hints, never permission decisions or replay authorization.
    destructiveHint:
      MUTATION_TOOLS.has(tool.name) &&
      !["create_draft", "create_label", "import_message", "insert_message"].includes(tool.name),
    idempotentHint:
      !MUTATION_TOOLS.has(tool.name) ||
      [
        "update_draft",
        "delete_draft",
        "update_label",
        "delete_label",
        "modify_message",
        "modify_thread",
        "batch_modify_messages",
        "trash_message",
        "restore_message",
        "trash_thread",
        "restore_thread",
        "label_message",
        "label_thread",
        "unlabel_message",
        "unlabel_thread",
        "stop_watch",
      ].includes(tool.name),
    openWorldHint: true,
  };
}

export function isOfficialGmailMcpConfig(
  url: string,
  connectionRef: McpServerConnectionRef | undefined,
): boolean {
  const domain = connectionRef?.providerDomain.toLowerCase();
  return (
    canonicalUrl(url) === canonicalUrl(OFFICIAL_GMAIL_MCP_URL) &&
    // The same reviewed bridge serves the native grant and, when the operator
    // routes Gmail through Nango, the Nango connection (docs/nango.md).
    (domain === "gmailmcp.googleapis.com" || domain === nangoProviderDomain("gmail")) &&
    connectionRef?.kind === "oauth2"
  );
}

/** The Gmail access a tool needs beyond `grantedScopes`, or null when they are enough. */
export function gmailToolScopeNeed(
  toolName: string,
  grantedScopes: readonly string[],
): string[] | null {
  return gmailToolSupportsScopes(toolName, grantedScopes)
    ? null
    : [gmailToolRequiredScope(toolName)];
}

export function gmailRestToolIsMutation(toolName: string): boolean {
  return MUTATION_TOOLS.has(toolName);
}
