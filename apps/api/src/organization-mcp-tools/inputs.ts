import {
  KnowledgeEntryListRequest,
  KnowledgeEntrySaveRequest,
  SiteDataBadgeRuleToolInput,
  SiteDataCollectionDefinitionRequest,
  SiteDataQueryRequest,
  SiteDataWriteRequest,
  SiteHostnameLabel,
  SitePublishWarningFix,
  SiteSqlRunRequest,
  WORKSPACE_ARTIFACT_TITLE_MAX_CHARS,
  WorkspaceArtifactRequestedTools,
} from "@opengeni/contracts";
import { z } from "zod";

/* ----------------------------------------------------------------------------
   Named tools on the organization MCP server (`/v1/mcp`) for coding agents
   on someone's computer (Claude Code, Codex, Cursor, Copilot): hand work to
   Opengeni and follow it, use the workspace's apps, tools, Skills and
   Knowledge. Each is a thin wrapper over the same public actions
   `opengeni_action_call` runs, as the same caller, so the routes' own checks
   decide exactly as in the app. See docs/mcp-surfaces.md.

   - The workspace: the one a call names, else the connection's default
     (`workspace_use`), else the caller's only workspace; otherwise the
     answer lists the choices.
   - Retries never start work twice: `delegate`, `session_send`,
     `skills_sync` and `knowledge_save` send a key derived from the request
     when the caller passes none, and say whether a retry is safe.
   - Approval-gated tools are listed; `tool_call` answers with a link where
     the person approves, then the same call runs once.
   -------------------------------------------------------------------------- */

const uuid = () => z.string().uuid();

const workspaceIdInput = () =>
  uuid()
    .optional()
    .describe(
      "The workspace. Omit to use this connection's default (workspace_use) or your only workspace.",
    );

/** The first-party server's identity in a workspace's tool gateway. */
export const FIRST_PARTY_SERVER_ID = "opengeni";

export const INVOKE_ACTION = "POST /v1/workspaces/:workspaceId/tools/invoke";

export const WAIT_MAX_SECONDS = 50;

/** The approval link carries the call in its fragment; past this it is too long to open. */
export const APPROVAL_LINK_MAX_BYTES = 16 * 1024;

/** Identical delegations inside this window are one retried request. */
export const DELEGATE_RETRY_WINDOW_MS = 60 * 60 * 1000;

export const DelegateInput = z
  .object({
    message: z.string().min(1).max(100_000).describe("The task, as you would write it in a chat."),
    agent: z
      .string()
      .min(1)
      .max(200)
      .optional()
      .describe("An agent's id or name (agents_list). Omit for the workspace's default agent."),
    repository: z
      .string()
      .min(1)
      .max(500)
      .optional()
      .describe("A Git repository to work in: owner/name or its https URL."),
    branch: z
      .string()
      .min(1)
      .max(255)
      .optional()
      .describe("The branch to check out. Omit for the repository's default branch."),
    sandboxEnvironment: z
      .string()
      .min(1)
      .max(200)
      .optional()
      .describe("A sandbox environment's id or name (sandbox_environments_list)."),
    title: z.string().trim().min(1).max(200).optional().describe("The chat's name."),
    visibility: z
      .enum(["private", "workspace"])
      .optional()
      .describe("Who sees the chat. Omit for the person's default."),
    idempotencyKey: z
      .string()
      .min(1)
      .max(200)
      .optional()
      .describe(
        "Reuse it to retry safely. Omit and an identical request within an hour is the same chat.",
      ),
    workspaceId: workspaceIdInput(),
  })
  .strict();

export const WaitForInput = z
  .object({
    sessionId: uuid(),
    cursor: z
      .number()
      .int()
      .nonnegative()
      .default(0)
      .describe("The cursor from delegate, session_send or the last wait_for; 0 for everything."),
    maxWaitSeconds: z.number().int().min(1).max(WAIT_MAX_SECONDS).default(WAIT_MAX_SECONDS),
    turnId: z
      .string()
      .min(1)
      .max(128)
      .optional()
      .describe("The turnId from session_send: done only when that turn finishes."),
    workspaceId: workspaceIdInput(),
  })
  .strict();

export const SessionSendInput = z
  .object({
    sessionId: uuid(),
    message: z.string().min(1).max(100_000),
    mode: z
      .enum(["queue", "steer"])
      .default("queue")
      .describe("queue (default) waits for the current turn; steer changes it now."),
    idempotencyKey: uuid().optional().describe("Reuse it to retry safely."),
    workspaceId: workspaceIdInput(),
  })
  .strict();

export const SessionsListInput = z
  .object({
    query: z.string().max(500).optional(),
    limit: z.number().int().min(1).max(100).optional(),
    cursor: z.string().max(512).optional(),
    activeOnly: z.boolean().optional(),
    workspaceId: workspaceIdInput(),
  })
  .strict();

export const SessionGetInput = z
  .object({
    sessionId: uuid(),
    detail: z.enum(["compact", "full"]).optional(),
    workspaceId: workspaceIdInput(),
  })
  .strict();

export const SessionEventsInput = z
  .object({
    sessionId: uuid(),
    after: z.number().int().nonnegative().optional(),
    limit: z.number().int().min(1).max(100).optional(),
    view: z.enum(["conversation", "results", "tools"]).optional(),
    workspaceId: workspaceIdInput(),
  })
  .strict();

export const SessionControlInput = z
  .object({
    sessionId: uuid(),
    reason: z.string().min(1).max(500).optional(),
    idempotencyKey: uuid().optional(),
    workspaceId: workspaceIdInput(),
  })
  .strict();

export const WorkspaceOnlyInput = z.object({ workspaceId: workspaceIdInput() }).strict();

export const WorkspaceUseInput = z.object({ workspaceId: uuid() }).strict();

export const AppsListInput = z
  .object({
    query: z.string().max(200).optional(),
    limit: z.number().int().min(1).max(100).optional(),
    cursor: z.string().max(2048).optional(),
    workspaceId: workspaceIdInput(),
  })
  .strict();

const appId = () => z.string().min(1).max(128).describe("The app's id (apps_list).");

export const AppDescribeInput = z
  .object({ appId: appId(), workspaceId: workspaceIdInput() })
  .strict();

export const AppQueryInput = SiteDataQueryRequest.extend({
  appId: appId(),
  sqlQuery: z
    .string()
    .min(1)
    .max(128)
    .optional()
    .describe("Run this named SQL query of the app instead of a collection query."),
  params: SiteSqlRunRequest.shape.params.optional(),
  workspaceId: workspaceIdInput(),
})
  .partial({ collection: true })
  .strict();

export const AppWriteInput = SiteDataWriteRequest.extend({
  appId: appId(),
  workspaceId: workspaceIdInput(),
}).strict();

const AppFileInput = z
  .object({
    path: z
      .string()
      .min(1)
      .max(512)
      .describe("Relative path, such as index.html or assets/app.js."),
    content: z.string().optional().describe("The file as text."),
    base64: z.string().optional().describe("Binary files (images, fonts) as base64."),
  })
  .strict();

// The defineSiteDataCollection action validates the full badge rule.
export const AppCollectionInput = SiteDataCollectionDefinitionRequest.extend({
  badge: SiteDataBadgeRuleToolInput,
});

export const AppSaveInput = z
  .object({
    appId: appId()
      .optional()
      .describe("Omit to create a new app. Pass it to save a new version or roll back."),
    name: z
      .string()
      .trim()
      .min(1)
      .max(WORKSPACE_ARTIFACT_TITLE_MAX_CHARS)
      .optional()
      .describe("The app's name. Needed for a new app."),
    html: z
      .string()
      .min(1)
      .optional()
      .describe("The whole app as one HTML document, with its JS and CSS inline."),
    files: z
      .array(AppFileInput)
      .min(1)
      .max(1000)
      .optional()
      .describe(
        "A multi-file build instead of html: the entry HTML and its JS, CSS and asset files, with paths relative to it.",
      ),
    entry: z
      .string()
      .min(1)
      .max(512)
      .optional()
      .describe("The entry HTML among files. Default index.html."),
    uploadId: uuid()
      .optional()
      .describe("A large build you uploaded after prepareUpload, instead of html or files."),
    prepareUpload: z
      .boolean()
      .optional()
      .describe("Only get upload URLs for a large build; then call app_save with its uploadId."),
    requestedTools: WorkspaceArtifactRequestedTools.optional().describe(
      "Workspace tools the app calls (serverId and toolName from tools_search).",
    ),
    collections: z
      .record(z.string().min(1).max(64), AppCollectionInput)
      .optional()
      .describe("App data collections to define or change, by name, with their rules."),
    rollbackTo: z
      .number()
      .int()
      .positive()
      .optional()
      .describe("Make this earlier version current again (needs appId)."),
    idempotencyKey: z
      .string()
      .min(1)
      .max(200)
      .optional()
      .describe("Reuse it to retry safely; omit and the same save within an hour is a retry."),
    workspaceId: workspaceIdInput(),
  })
  .strict();

export const AppPublishInput = z
  .object({
    appId: appId(),
    access: z
      .enum(["only_me", "workspace", "public"])
      .describe(
        "only_me: only you. workspace: the workspace's members. public: anyone with the link, on its own hostname.",
      ),
    hostname: SiteHostnameLabel.optional().describe(
      "The label of its own address, <label>.<apps domain>. Omit to keep the current one or get a suggested one.",
    ),
    fixes: z
      .array(SitePublishWarningFix)
      .max(50)
      .optional()
      .describe("Readiness fixes to apply (the fix objects of the warnings a publish returned)."),
    workspaceId: workspaceIdInput(),
  })
  .strict();

/** What file_save takes inline; larger files go through putUrl. */
export const FILE_SAVE_INLINE_MAX_BYTES = 4 * 1024 * 1024;

export const FileSaveInput = z
  .object({
    name: z
      .string()
      .trim()
      .min(1)
      .max(255)
      .optional()
      .describe("The file name with its extension, such as report.pdf."),
    content: z.string().optional().describe("A text file's content."),
    base64: z.string().optional().describe("A binary file's content as base64."),
    contentType: z
      .string()
      .min(1)
      .max(255)
      .optional()
      .describe("Its media type. Omit to infer it from the name."),
    sizeBytes: z
      .number()
      .int()
      .positive()
      .optional()
      .describe("For a file over 4 MB: its size, to get an upload URL instead of sending it here."),
    uploadId: uuid().optional().describe("Finish an upload you sent to its putUrl."),
    visibility: z
      .enum(["private", "workspace"])
      .default("private")
      .describe("private (default): only you. workspace: everyone in the workspace."),
    workspaceId: workspaceIdInput(),
  })
  .strict();

export const ToolsSearchInput = z
  .object({
    query: z.string().max(200).default(""),
    limit: z.number().int().min(1).max(50).default(20),
    includeSchemas: z.boolean().default(true),
    workspaceId: workspaceIdInput(),
  })
  .strict();

export const ToolCallInput = z
  .object({
    serverId: z.string().min(1).max(256).describe("From tools_search."),
    toolName: z.string().min(1).max(256).describe("From tools_search."),
    arguments: z.record(z.string(), z.unknown()).default({}),
    operationId: uuid()
      .optional()
      .describe(
        "Reuse it to retry, and after the person approves. A new one is a new call that may run again.",
      ),
    workspaceId: workspaceIdInput(),
  })
  .strict();

const SkillFileInput = z
  .object({
    path: z.string().min(1).max(512),
    content: z.string().max(512 * 1024),
  })
  .strict();

export const SkillsSyncInput = z
  .object({
    direction: z
      .enum(["upload", "pull", "repository"])
      .describe(
        "upload sends local Skill folders; pull returns the workspace's Skills; repository syncs every Skill folder of a public GitHub repository.",
      ),
    repository: z
      .string()
      .url()
      .max(2048)
      .optional()
      .describe(
        "For repository: a github.com repository or folder URL, such as https://github.com/owner/repo/tree/main/skills.",
      ),
    skills: z
      .array(
        z
          .object({
            name: z
              .string()
              .min(1)
              .max(96)
              .optional()
              .describe("Its key. Omit to use the name in SKILL.md."),
            files: z.array(SkillFileInput).min(1).max(64),
          })
          .strict(),
      )
      .max(50)
      .default([])
      .describe("For upload: each Skill folder, with SKILL.md and its other text files."),
    names: z
      .array(z.string().min(1).max(96))
      .max(100)
      .optional()
      .describe("For pull: only these Skills. Omit for all."),
    scope: z
      .enum(["user", "workspace", "organization"])
      .default("user")
      .describe("user (default) is Personal; workspace and organization share them."),
    workspaceId: workspaceIdInput(),
  })
  .strict();

export const KnowledgeSearchInput = KnowledgeEntryListRequest.extend({
  workspaceId: workspaceIdInput(),
}).strict();

export const KnowledgeGetInput = z
  .object({
    entryId: uuid(),
    revisionId: uuid().optional(),
    view: z.enum(["published", "needs_review"]).optional(),
    workspaceId: workspaceIdInput(),
  })
  .strict();

export const KnowledgeSaveInput = KnowledgeEntrySaveRequest.extend({
  operationId: uuid().optional().describe("Reuse it to retry safely; omit to derive one."),
  workspaceId: workspaceIdInput(),
}).strict();
