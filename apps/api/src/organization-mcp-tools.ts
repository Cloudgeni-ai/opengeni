import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import type { OrganizationActionContext } from "./organization-mcp";
import {
  appDescribe,
  appPublish,
  appQuery,
  appSave,
  appWrite,
  appsList,
} from "./organization-mcp-tools/app-tools";
import { type ToolSpec, failure } from "./organization-mcp-tools/call-context";
import { fileSave } from "./organization-mcp-tools/file-tools";
import {
  knowledgeGet,
  knowledgeSave,
  knowledgeSearch,
} from "./organization-mcp-tools/knowledge-tools";
import {
  agentsList,
  delegate,
  sandboxEnvironmentsList,
  sessionEvents,
  sessionGet,
  sessionPause,
  sessionResume,
  sessionSend,
  sessionsList,
  waitFor,
  workspaceUse,
  workspacesList,
} from "./organization-mcp-tools/session-tools";
import { skillsList, skillsSync } from "./organization-mcp-tools/skill-tools";
import { toolCall, toolsSearch } from "./organization-mcp-tools/tool-call-tools";

export { resolveToolWorkspace } from "./organization-mcp-tools/call-context";
export {
  DelegateInput,
  WaitForInput,
  SessionSendInput,
  AppQueryInput,
  AppWriteInput,
  AppSaveInput,
  AppPublishInput,
  FILE_SAVE_INLINE_MAX_BYTES,
  FileSaveInput,
  ToolCallInput,
  SkillsSyncInput,
  KnowledgeSearchInput,
  KnowledgeSaveInput,
} from "./organization-mcp-tools/inputs";
export { waitState } from "./organization-mcp-tools/session-tools";
export { skillFrontmatterName, skillKey } from "./organization-mcp-tools/skill-tools";
export { toolsSearchApproval, toolApprovalUrl } from "./organization-mcp-tools/tool-call-tools";

/** Every named tool, in the order clients list them. */
export const NAMED_TOOLS: readonly ToolSpec[] = [
  delegate,
  waitFor,
  sessionSend,
  sessionsList,
  sessionGet,
  sessionEvents,
  sessionPause,
  sessionResume,
  agentsList,
  sandboxEnvironmentsList,
  workspacesList,
  workspaceUse,
  appsList,
  appDescribe,
  appQuery,
  appWrite,
  appSave,
  appPublish,
  fileSave,
  toolsSearch,
  toolCall,
  skillsSync,
  skillsList,
  knowledgeSearch,
  knowledgeGet,
  knowledgeSave,
];

/**
 * Hidden aliases: older or alternative names that keep working but aren't
 * listed. App tools also answer to their Site names.
 */
export const NAMED_TOOL_ALIASES: Readonly<Record<string, string>> = {
  sites_list: "apps_list",
  site_describe: "app_describe",
  site_query: "app_query",
  site_write: "app_write",
  session_wait_for: "wait_for",
};

const BY_NAME = new Map(NAMED_TOOLS.map((spec) => [spec.name, spec] as const));

export function findNamedTool(name: string): ToolSpec | undefined {
  return BY_NAME.get(NAMED_TOOL_ALIASES[name] ?? name);
}

export function namedToolDescriptors() {
  return NAMED_TOOLS.map((spec) => ({
    name: spec.name,
    title: spec.title,
    description: spec.description,
    inputSchema: z.toJSONSchema(spec.input, {
      io: "input",
      unrepresentable: "any",
    }) as never,
    annotations: {
      readOnlyHint: spec.readOnly,
      ...(spec.readOnly ? {} : { openWorldHint: spec.openWorld === true }),
    },
  }));
}

export async function callNamedTool(
  context: OrganizationActionContext,
  spec: ToolSpec,
  args: unknown,
): Promise<CallToolResult> {
  const parsed = spec.input.safeParse(args ?? {});
  if (!parsed.success) return failure(`Invalid input: ${z.prettifyError(parsed.error)}`);
  return await spec.run(context, parsed.data as never);
}
