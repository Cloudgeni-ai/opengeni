import { type Tool, tool as agentTool } from "@openai/agents";
import { withCodexAddFileApplyPatchInput, withCodexAddFileEditor } from "../apply-patch-add-file";
import { APPLY_PATCH_THEN_PARAMETER } from "../apply-patch-then";

/**
 * The SDK filesystem fallback's never-approve policy is a plain closure the SDK
 * does not register as a static policy, so its runner treats `apply_patch` as
 * a DYNAMIC approval tool. For a dynamic tool whose arguments are not valid
 * JSON, the SDK fails safe by forcing a human approval interruption instead of
 * returning the parse error to the model: a malformed patch from a weak model
 * became a confusing approval card and stalled the session in
 * `requires_action`. `apply_patch` never needs approval, so give it the SDK's
 * own registered static `false` policy (minted by `tool({ needsApproval: false })`);
 * malformed arguments then take the SDK's ordinary model-visible parse error.
 * Genuine approval tools keep their own policies untouched.
 */
const STATIC_NEVER_APPROVAL: Extract<Tool<unknown>, { type: "function" }>["needsApproval"] =
  agentTool({
    name: "opengeni_static_never_approval",
    description: "Policy source only; never exposed to a model.",
    parameters: { type: "object", properties: {}, required: [], additionalProperties: false },
    strict: true,
    needsApproval: false,
    execute: () => "",
  }).needsApproval;

const APPLY_PATCH_EXAMPLE =
  "*** Begin Patch\n*** Add File: notes/example.txt\n+first line\n+second line\n*** End Patch";

/** The `then` variant's example shows that one patch can change several files. */
const APPLY_PATCH_WITH_THEN_EXAMPLE =
  '*** Begin Patch\n*** Update File: src/app.py\n@@\n-greeting = "hi"\n+greeting = "hello"\n*** Add File: notes/example.txt\n+first line\n*** End Patch';

const APPLY_PATCH_FILE_SECTIONS =
  'File sections: "*** Add File: <path>" followed by lines each prefixed with "+"; "*** Delete File: <path>"; "*** Update File: <path>" (optionally followed by "*** Move to: <path>") with "@@" hunks whose lines start with " " (context), "-" (remove), or "+" (add).';

const APPLY_PATCH_DESCRIPTION = [
  "Create, update, move, or delete files in the sandbox workspace.",
  'Pass exactly one argument, `patch`: a single string in apply_patch format that starts with "*** Begin Patch" and ends with "*** End Patch".',
  APPLY_PATCH_FILE_SECTIONS,
  `Example arguments: ${JSON.stringify({ patch: APPLY_PATCH_EXAMPLE })}`,
].join(" ");

/** The description when the tool also offers `then` (see apply-patch-then.ts). */
const APPLY_PATCH_WITH_THEN_DESCRIPTION = [
  "Create, update, move, or delete files in the sandbox workspace.",
  'Pass `patch`: a single string in apply_patch format that starts with "*** Begin Patch" and ends with "*** End Patch".',
  APPLY_PATCH_FILE_SECTIONS,
  "One patch can change several files.",
  `Example arguments: ${JSON.stringify({ patch: APPLY_PATCH_WITH_THEN_EXAMPLE })}`,
].join(" ");

const APPLY_PATCH_PATCH_PARAMETER = {
  type: "string",
  description: `The whole patch as one string, from "*** Begin Patch" to "*** End Patch". Example: ${JSON.stringify(APPLY_PATCH_EXAMPLE)}`,
} as const;

const APPLY_PATCH_WITH_THEN_PATCH_PARAMETER = {
  type: "string",
  description: `The whole patch as one string, from "*** Begin Patch" to "*** End Patch". Example: ${JSON.stringify(APPLY_PATCH_WITH_THEN_EXAMPLE)}`,
} as const;

const APPLY_PATCH_PARAMETERS = {
  type: "object",
  properties: { patch: APPLY_PATCH_PATCH_PARAMETER },
  required: ["patch"],
  // The SDK parser still accepts its legacy structured/tuple forms at runtime.
  additionalProperties: true,
} as const;

const APPLY_PATCH_WITH_THEN_PARAMETERS = {
  type: "object",
  properties: { patch: APPLY_PATCH_WITH_THEN_PATCH_PARAMETER, then: APPLY_PATCH_THEN_PARAMETER },
  required: ["patch"],
  additionalProperties: true,
} as const;

/** Reject a JSON object the SDK parser cannot recognize with a corrective error. */
function unrecognizedApplyPatchArgumentsError(input: string): string | null {
  if (input.trimStart().startsWith("*** Begin Patch")) return null;
  let payload: unknown;
  try {
    payload = JSON.parse(input);
  } catch {
    return null;
  }
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return null;
  const record = payload as Record<string, unknown>;
  if (
    typeof record.patch === "string" ||
    Array.isArray(record.command) ||
    Array.isArray(record.operations) ||
    record.operation !== undefined ||
    typeof record.type === "string"
  ) {
    return null;
  }
  const keys = Object.keys(record);
  return `Invalid apply_patch arguments: expected ${JSON.stringify({ patch: APPLY_PATCH_EXAMPLE })} (one string field named "patch"); got ${keys.length ? `keys ${keys.join(", ")}` : "no keys"}. Retry apply_patch with the whole patch in "patch".`;
}

/**
 * Present the SDK's function `apply_patch` fallback (Chat Completions and
 * Codex function transports) as one unambiguous string field, give it a static
 * never-approval policy, and answer unrecognized argument objects with a
 * corrective tool error the model can retry from.
 */
export function withModelFacingApplyPatchFunction(
  tools: Tool<unknown>[],
  options: { then?: boolean } = {},
): Tool<unknown>[] {
  return tools.map((capabilityTool) => {
    if (capabilityTool.type !== "function" || capabilityTool.name !== "apply_patch") {
      return capabilityTool;
    }
    const invoke = capabilityTool.invoke;
    return {
      ...capabilityTool,
      description: options.then ? APPLY_PATCH_WITH_THEN_DESCRIPTION : APPLY_PATCH_DESCRIPTION,
      parameters: (options.then
        ? APPLY_PATCH_WITH_THEN_PARAMETERS
        : APPLY_PATCH_PARAMETERS) as unknown as typeof capabilityTool.parameters,
      strict: false,
      needsApproval: STATIC_NEVER_APPROVAL,
      invoke: async (runContext, input, details) => {
        const error =
          typeof input === "string" ? unrecognizedApplyPatchArgumentsError(input) : null;
        return error ?? invoke(runContext, input, details);
      },
    };
  });
}

/**
 * Give the model-facing `apply_patch` tool (function fallback and hosted) Codex
 * Add File semantics: created files end with a newline. See
 * `apply-patch-add-file.ts`; the sandbox editors keep their exact-content
 * `create_file` behavior for internal writers.
 */
export function withCodexAddFileApplyPatch(tools: Tool<unknown>[]): Tool<unknown>[] {
  return tools.map((capabilityTool) => {
    if (capabilityTool.type === "function" && capabilityTool.name === "apply_patch") {
      const invoke = capabilityTool.invoke;
      return {
        ...capabilityTool,
        invoke: (runContext, input, details) =>
          invoke(
            runContext,
            typeof input === "string" ? withCodexAddFileApplyPatchInput(input) : input,
            details,
          ),
      };
    }
    if (capabilityTool.type === "apply_patch") {
      return { ...capabilityTool, editor: withCodexAddFileEditor(capabilityTool.editor) };
    }
    return capabilityTool;
  });
}
