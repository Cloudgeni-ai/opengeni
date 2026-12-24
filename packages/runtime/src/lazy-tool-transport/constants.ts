import { isRecordingMediaToolName } from "@opengeni/contracts";
import { isRecord } from "@opengeni/contracts/values";

/**
 * Deferred tools that are never ranked, listed or grouped: a query, a tool
 * list or a group never shows them. They are reached only by exact name,
 * through tool_invoke or a names search, by an agent a turn notice told
 * about them. The recording tools are these: nearly every chat never needs
 * them, so they cost no request bytes and no search results.
 */
export function isUnlistedDeferredToolName(name: string): boolean {
  return isRecordingMediaToolName(name);
}

export const TOOL_SEARCH_NAME = "tool_search";

export const TOOL_LIST_NAME = "tool_list";

export const TOOL_INVOKE_NAME = "tool_invoke";

/** How deep each keyword ranking reaches when it is fused with a meaning ranking. */
export const FUSION_DEPTH = 300;

/** The repository Skill reader; searchable in a chat whose epoch began without it. */
export const REPOSITORY_SKILL_READ_TOOL_NAME = "repository_skill_read";

/**
 * Base runtime tools that stay in the first request on every transport. These
 * have no MCP connection to prepare, so "eager" here means schema visibility
 * only, not a first-request preparation barrier. Literal rather than
 * HUMAN_INPUT_TOOL_NAME: run-events imports this module.
 * `list_models` and `privacy_facts` are not here: a session's frozen
 * first-request tools revision decides theirs (see RARELY_USED_RUNTIME_TOOL_NAMES).
 */
export const ALWAYS_VISIBLE_BASE_TOOL_NAMES: ReadonlySet<string> = new Set([
  "exec_command",
  "write_stdin",
  "view_image",
  // A plain function tool on Chat Completions; Responses uses type apply_patch.
  "apply_patch",
  // The server-backed reader needs neither sandbox setup nor tool search.
  "skill_read",
  // Repository descriptors route to the live sandbox reader.
  "repository_skill_read",
  "request_human_input",
  // Jev-backed code search. Present only when the deployment and workspace
  // enable it; hiding it behind search would spend a model round trip to find
  // the tool that exists to save round trips.
  "code_search",
  // Provider web search, offered where the model has no hosted search. Hosted
  // search is never deferred, so neither is its replacement.
  "web_search",
  "web_fetch",
]);

/** True for a base runtime tool that is in the first request on every transport. */
export function isAlwaysVisibleBaseToolName(name: string): boolean {
  return ALWAYS_VISIBLE_BASE_TOOL_NAMES.has(name);
}

/**
 * The attempt's own sandbox tools. They run in the attempt's sandbox and need
 * nothing the deferred preparation (remote MCP connects and tool lists, and
 * the attempt catalog) produces, so they dispatch without waiting for it. A
 * command that calls Codemode before the attempt catalog is stored waits for
 * it at the API (requireActiveCodemodeCatalog).
 */
export const PREPARATION_INDEPENDENT_SANDBOX_TOOL_NAMES: readonly string[] = [
  "exec_command",
  "write_stdin",
  "apply_patch",
  "view_image",
];

export const DISPATCH_MARKER_KEY = "opengeni.lazy_dispatch.v1";

export const SEARCH_MARKER_KEY = "opengeni.lazy_search.v1";

/** Frozen companion schemas an entry-tool call disclosed, kept on the call itself. */
export const FAMILY_DISCLOSURE_MARKER_KEY = "opengeni.family_disclosure.v1";

export const INTERNAL_REGISTRATION_TOOL_MARKER_KEY = "opengeni.internal_lazy_registration.v1";

/**
 * Marks the local response that loads a new session's opening tools (see
 * LazyToolRuntime.openingToolLoad). No provider produced it, so it carries no
 * usage, timing or billing.
 */
export const OPENING_TOOL_LOAD_MARKER_KEY = "opengeni.opening_tool_load.v1";

/** The one opening load a session can have, so its call ID is constant. */
export const OPENING_TOOL_LOAD_CALL_ID = "call_opening_tools";

/** Whether a model stream event or response is the local opening tool load, not a provider response. */
export function isOpeningToolLoadResponse(value: unknown): boolean {
  const response =
    isRecord(value) && value.type === "response_done" && isRecord(value.response)
      ? value.response
      : value;
  return (
    isRecord(response) &&
    isRecord(response.providerData) &&
    response.providerData[OPENING_TOOL_LOAD_MARKER_KEY] === true
  );
}

export const INTERNAL_DISPATCH_REGISTRATION_CALL_PREFIX = "opengeni:lazy-dispatch:register:";

export const SEARCH_DESCRIPTION =
  "Find currently authorized tools by capability. Describe the action and resource you need; separate independent tasks with semicolons and include useful context. Loads the strongest few matches and returns compact alternatives; ranking is not certainty, so check the match. If a decision model is configured, it can select tools for ambiguous searches. With schemasLoaded:true, only tools have loaded schemas; suggestions are unloaded alternatives. With schemasLoaded:false, load chosen exact names with query:'' before invoking. Known exact names bypass ranking and inference. Call loaded tools through tool_invoke, not by their own names. Search is not exhaustive: tool_list view:'groups' shows available groups. Discovery never grants access.";

export const NATIVE_SEARCH_DESCRIPTION =
  "Find currently authorized tools by capability. Describe the action and resource you need; separate independent tasks with semicolons and include useful context. Loads complete schemas for the strongest matches; ranking is not certainty, so check the match. If a decision model is configured, it can select tools for ambiguous searches. Call loaded functions directly. For compact alternatives or an empty result, use tool_list view:'groups' and browse a group, then load chosen exact names with query:''. Known exact names bypass ranking and inference. Discovery never grants access.";

export const INVOKE_DESCRIPTION =
  "Invoke a tool whose complete schema was loaded by tool_search or an entry-tool disclosure. Pass its exact name and put its arguments in the nested arguments object. Call such a tool only this way: a call by its own name may run a different tool.";

/**
 * Appended to a listed tool's argument-schema failure on a tool_invoke route:
 * a provider that accepts only declared names can turn a call to a loaded
 * tool into a listed one, which then fails its schema.
 */
export const LOADED_TOOL_CALL_HINT =
  "If you meant a tool loaded by tool_search, call it through tool_invoke.";

export const SEARCH_PARAMETERS = {
  type: "object",
  properties: {
    query: {
      type: "string",
      description: "Plain-language description of the capability you need.",
    },
    limit: {
      type: "number",
      minimum: 1,
      maximum: 20,
      description: "Maximum matching tools to return (default 8).",
    },
    names: {
      type: "array",
      items: { type: "string", maxLength: 512 },
      maxItems: 20,
      description:
        "Exact tool names to load with complete schemas. Replaces ranking; use query: ''.",
    },
  },
  required: ["query"],
  additionalProperties: false,
} as const;

export const INVOKE_PARAMETERS = {
  type: "object",
  properties: {
    name: {
      type: "string",
      description: "Exact tool name returned by tool_search.",
    },
    arguments: {
      type: "object",
      description: "Arguments matching that tool's returned input schema.",
      additionalProperties: true,
    },
  },
  required: ["name", "arguments"],
  additionalProperties: false,
} as const;
