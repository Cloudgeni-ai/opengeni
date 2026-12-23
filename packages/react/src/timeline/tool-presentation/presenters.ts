import type { PresentedToolKind } from "./types";

/* ---- resolution ------------------------------------------------------------ */

export const PRESENTERS_BY_RAW_TYPE: Record<string, PresentedToolKind> = {
  apply_patch_call: "apply_patch",
  // Web renders these with richer media renderers; keep them off name matches.
  computer_call: "generic",
  tool_search_call: "tool_search",
};

export const PRESENTERS_BY_NAME: Record<string, PresentedToolKind> = {
  exec_command: "exec",
  request_human_input: "ask",
  run_on: "run_on",
  write_stdin: "write_stdin",
  apply_patch_call: "apply_patch",
  apply_patch: "apply_patch",
  web_search_call: "web_search",
  tool_search: "tool_search",
  search_documents: "docs_search",
  knowledge_search: "docs_search",
  set_session_title: "session_title",
  set_other_session_title: "session_title",
  sandboxes_list: "machine",
  sandbox_swap: "machine",
  computer_open: "machine",
  computer_observe: "machine",
  computer_act: "machine",
  interaction_discover: "machine",
};
