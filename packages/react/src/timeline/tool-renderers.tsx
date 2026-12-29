import {
  type ToolRegistry,
  type ToolRegistryEntry,
  type ToolRenderer,
  createToolRegistry,
} from "./registry";
import { type PresentedToolKind } from "./tool-presentation/types";
import { presentedToolKind, presentsToolOutputPreview } from "./tool-presentation";
import {
  BrowserScreenshotRenderer,
  ComputerCallRenderer,
} from "./tool-renderers/computer-renderers";
import {
  AppActionCallRenderer,
  GenericRenderer,
  KnowledgeSaveRenderer,
} from "./tool-renderers/generic-renderers";
import {
  DocsSearchRenderer,
  MemoryProposeRenderer,
  SecretSetRenderer,
  SetSessionTitleRenderer,
  ToolSearchRenderer,
} from "./tool-renderers/lazy-renderers";
import {
  GeneratedImageRenderer,
  GeneratedVideoRenderer,
  ViewImageRenderer,
} from "./tool-renderers/media-renderers";
import { SandboxFilePublishRenderer, SiteArtifactRenderer } from "./tool-renderers/published-files";
import {
  ApplyPatchRenderer,
  AskRenderer,
  ExecRenderer,
  MachineRenderer,
  RunOnRenderer,
  WebSearchRenderer,
  WriteStdinRenderer,
} from "./tool-renderers/run-renderers";
import type { ToolCallItem } from "./types";

/** Every built-in tool renderer entry (exported for the renderer-wide redaction test). */
export const BASE_ENTRIES: ToolRegistryEntry[] = [
  ...[
    "knowledge_save",
    "knowledge_archive",
    "knowledge_retain_file",
    "knowledge_retain_message",
    "task_note_promote_knowledge",
  ].flatMap((name) =>
    [name, `opengeni__${name}`, `mcp__opengeni__${name}`].map((trustedName) => ({
      match: "name" as const,
      name: trustedName,
      matchPrefixedLeaf: false,
      render: KnowledgeSaveRenderer,
    })),
  ),
  // Only the Opengeni server's own app actions: a page another server returns
  // is never drawn as a payment button. Spelled out here, like the knowledge
  // tools above, because this registry is built while its chunk loads and the
  // payment-page parser lives in a lazily shared chunk (the same names as its
  // TRUSTED_APP_ACTION_CALL_NAMES, which a test keeps equal).
  ...["admin_action_call", "opengeni__admin_action_call", "mcp__opengeni__admin_action_call"].map(
    (trustedName) => ({
      match: "name" as const,
      name: trustedName,
      matchPrefixedLeaf: false,
      render: AppActionCallRenderer,
    }),
  ),
  // Provider-native items carry `raw.type` on the wire — this is their source of
  // truth and is consulted first by the registry.
  { match: "rawType", type: "apply_patch_call", render: ApplyPatchRenderer },
  { match: "rawType", type: "computer_call", render: ComputerCallRenderer },
  { match: "rawType", type: "tool_search_call", render: ToolSearchRenderer },
  // First-party sandbox + MCP tools resolve by name (exact or MCP leaf).
  { match: "name", name: "exec_command", render: ExecRenderer },
  { match: "name", name: "request_human_input", render: AskRenderer },
  { match: "name", name: "run_on", render: RunOnRenderer },
  { match: "name", name: "sandboxes_list", render: MachineRenderer },
  { match: "name", name: "sandbox_swap", render: MachineRenderer },
  { match: "name", name: "computer_open", render: MachineRenderer },
  { match: "name", name: "computer_observe", render: MachineRenderer },
  { match: "name", name: "computer_act", render: MachineRenderer },
  { match: "name", name: "write_stdin", render: WriteStdinRenderer },
  { match: "name", name: "apply_patch_call", render: ApplyPatchRenderer },
  { match: "name", name: "apply_patch", render: ApplyPatchRenderer },
  { match: "name", name: "computer_call", render: ComputerCallRenderer },
  {
    match: "name",
    name: "browser_screenshot",
    render: BrowserScreenshotRenderer,
  },
  { match: "name", name: "browser_observe", render: BrowserScreenshotRenderer },
  { match: "name", name: "browser_act", render: BrowserScreenshotRenderer },
  // Function-mode computer tools (codex / chat-wire transports).
  { match: "name", name: "computer_screenshot", render: ComputerCallRenderer },
  { match: "name", name: "computer_click", render: ComputerCallRenderer },
  {
    match: "name",
    name: "computer_double_click",
    render: ComputerCallRenderer,
  },
  { match: "name", name: "computer_move", render: ComputerCallRenderer },
  { match: "name", name: "computer_scroll", render: ComputerCallRenderer },
  { match: "name", name: "computer_type", render: ComputerCallRenderer },
  { match: "name", name: "computer_keypress", render: ComputerCallRenderer },
  { match: "name", name: "computer_drag", render: ComputerCallRenderer },
  { match: "name", name: "web_search_call", render: WebSearchRenderer },
  {
    match: "name",
    name: "image_generation_call",
    render: GeneratedImageRenderer,
  },
  { match: "name", name: "generate_image", render: GeneratedImageRenderer },
  { match: "name", name: "generate_video", render: GeneratedVideoRenderer },
  { match: "name", name: "tool_search", render: ToolSearchRenderer },
  { match: "name", name: "view_image", render: ViewImageRenderer },
  {
    match: "name",
    name: "sandbox_file_publish",
    render: SandboxFilePublishRenderer,
  },
  {
    match: "name",
    name: "artifacts_create",
    render: SiteArtifactRenderer,
    matchPrefixedLeaf: false,
  },
  {
    match: "name",
    name: "artifacts_publish",
    render: SiteArtifactRenderer,
    matchPrefixedLeaf: false,
  },
  {
    match: "name",
    name: "opengeni__artifacts_create",
    render: SiteArtifactRenderer,
    matchPrefixedLeaf: false,
  },
  {
    match: "name",
    name: "opengeni__artifacts_publish",
    render: SiteArtifactRenderer,
    matchPrefixedLeaf: false,
  },
  {
    match: "name",
    name: "environment_set_variable",
    render: SecretSetRenderer,
  },
  {
    match: "name",
    name: "variable_set_set_variable",
    render: SecretSetRenderer,
  },
  { match: "name", name: "search_documents", render: DocsSearchRenderer },
  { match: "name", name: "knowledge_search", render: DocsSearchRenderer },
  { match: "name", name: "memory_propose", render: MemoryProposeRenderer },
  { match: "name", name: "set_session_title", render: SetSessionTitleRenderer },
  {
    match: "name",
    name: "set_other_session_title",
    render: SetSessionTitleRenderer,
  },
];

/** Built-in renderers that draw their row from the shared presentation. */
const PRESENTATION_RENDERERS: ReadonlyMap<ToolRenderer, PresentedToolKind> = new Map<
  ToolRenderer,
  PresentedToolKind
>([
  [ExecRenderer, "exec"],
  [WriteStdinRenderer, "write_stdin"],
  [ApplyPatchRenderer, "apply_patch"],
  [GenericRenderer, "generic"],
  [AppActionCallRenderer, "generic"],
  [RunOnRenderer, "run_on"],
]);

/**
 * Whether `renderer` can draw `item` while its output is a bounded preview
 * (see {@link presentsToolOutputPreview}). Every other row (media, receipts,
 * cards that parse their result, consumer renderers) needs its exact output
 * before it renders.
 */
export function rendersToolOutputPreview(renderer: ToolRenderer, item: ToolCallItem): boolean {
  if (!item.outputPreview) return true;
  return (
    PRESENTATION_RENDERERS.get(renderer) === presentedToolKind(item) &&
    presentsToolOutputPreview(item)
  );
}

/** The built-in tool renderer registry: every first-party tool plus a fallback. */
export const defaultToolRegistry: ToolRegistry = createToolRegistry(BASE_ENTRIES, GenericRenderer);

/** Build a registry that extends the built-ins with consumer entries/fallback. */
export function createDefaultToolRegistry(
  options: Parameters<typeof createToolRegistry>[2] = {},
): ToolRegistry {
  return createToolRegistry(BASE_ENTRIES, GenericRenderer, options);
}
