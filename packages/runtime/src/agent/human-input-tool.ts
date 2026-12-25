import { tool as agentTool } from "@openai/agents";
import {
  type HumanInputQuestionFeatures,
  RequestHumanInputToolInput,
  SECRET_USE_APPROVAL_QUESTION_PREFIX,
} from "@opengeni/contracts";
import { z } from "zod";
import { exactErrorMessage } from "../mcp/transport-errors";
import { HUMAN_INPUT_TOOL_NAME } from "../run-events";

/**
 * Resource facts for modular module selection. Every output is a session-level
 * fact, so the composed prefix changes only when they change. Per-turn file
 * attachments deliberately select nothing here: a turn with a file must share
 * the cached instructions of a turn without one.
 */
type HumanInputWireSchemaNode = {
  properties?: Record<string, HumanInputWireSchemaNode>;
  required?: string[];
  enum?: unknown[];
  items?: HumanInputWireSchemaNode;
};

let fullHumanInputWireParameters: unknown;

/**
 * The model-facing schema of `request_human_input`: the full contract exactly
 * as the Agents SDK converts it, with only fields removed. Always removed are
 * the `$schema` marker and `allowOther`, which the model never needs: new
 * choice requests always offer Other (`serializeHumanInputRequests`), a Skill
 * review always drops it, and a text question that sets it is rejected. The disabled
 * features are removed too. Converting a reduced zod schema directly would
 * take the SDK's other converter, which adds length keywords and can make the
 * reduced schema larger than the full one. Calls are still parsed by the zod
 * schema, so an omitted `allowOther` takes its contract default.
 */
function humanInputWireParameters(features: HumanInputQuestionFeatures): unknown {
  fullHumanInputWireParameters ??= agentTool({
    name: HUMAN_INPUT_TOOL_NAME,
    description: "",
    parameters: RequestHumanInputToolInput,
    execute: () => "",
  }).parameters;
  const schema = structuredClone(fullHumanInputWireParameters) as HumanInputWireSchemaNode & {
    $schema?: unknown;
  };
  delete schema.$schema;
  const question = schema.properties?.questions?.items;
  if (!question?.properties) throw new Error("request_human_input schema has no question object");
  const drop = (field: string) => {
    delete question.properties![field];
    if (question.required) question.required = question.required.filter((name) => name !== field);
  };
  drop("allowOther");
  if (!features.secrets) {
    drop("secret");
    const kind = question.properties.kind;
    if (kind?.enum) kind.enum = kind.enum.filter((value) => value !== "secret");
  }
  if (!features.skillReview) drop("skillReview");
  if (!features.decisionCards) {
    delete schema.properties!.priority;
    schema.required &&= schema.required.filter((name) => name !== "priority");
  }
  return schema;
}

export function withHumanInputWireParameters<T extends { parameters: unknown }>(
  features: HumanInputQuestionFeatures,
  built: T,
): T {
  return { ...built, parameters: humanInputWireParameters(features) as T["parameters"] };
}

/**
 * What the Agents SDK parses a `request_human_input` call against before the
 * tool's input guardrail runs: any JSON object. The SDK redacts every
 * argument it cannot parse (Opengeni sets OPENAI_AGENTS_DONT_LOG_TOOL_DATA),
 * hands the guardrail blank arguments and replaces its rejection with "Tool
 * execution failed. Error details are redacted.", so the model could not
 * learn what to fix. The guardrail validates the full contract instead and
 * names each invalid field; turns run it before the approval pause
 * (`preApprovalInputGuardrails`), so no invalid request reaches the person.
 * The model-facing schema is set separately (`withHumanInputWireParameters`),
 * so this changes nothing the model sees.
 */
export const HumanInputSdkArguments = z.looseObject({});

const HUMAN_INPUT_ISSUES_SHOWN = 5;

const holdsNul = (value: unknown): boolean =>
  typeof value === "string"
    ? value.includes("\0")
    : value !== null && typeof value === "object" && Object.values(value).some(holdsNul);

/** A model-facing explanation of invalid `request_human_input` arguments. */
export function humanInputArgumentsRejection(input: unknown): string | null {
  // The database stores no such text, so the pause would fail with the question.
  if (holdsNul(input)) {
    return "Nothing was asked: a text in the request_human_input arguments contains a NUL character (U+0000). Remove it and call request_human_input again.";
  }
  const parsed = RequestHumanInputToolInput.safeParse(input);
  if (parsed.success) return null;
  const questionsText =
    input !== null &&
    typeof input === "object" &&
    typeof (input as { questions?: unknown }).questions === "string";
  const issues = parsed.error.issues.map(
    (issue) => `${issue.path.map(String).join(".") || "arguments"}: ${issue.message}`,
  );
  const shown = issues.slice(0, HUMAN_INPUT_ISSUES_SHOWN);
  if (issues.length > shown.length) shown.push(`and ${issues.length - shown.length} more`);
  return [
    "Nothing was asked: the request_human_input arguments do not match its schema.",
    questionsText ? "questions must be an array of question objects, not JSON text." : null,
    `Fix ${issues.length === 1 ? "this" : "these"} and call request_human_input again: ${shown.join("; ")}.`,
  ]
    .filter((part): part is string => part !== null)
    .join(" ");
}

/**
 * The tool output emitted for an MCP tool call that FAILED with a THROWN error
 * — a JSON-RPC protocol error (e.g. -32602 invalid params), an auth 401/403, a
 * transport failure, a timeout, or tool-not-found. Shaped as an MCP
 * `{ isError: true, content }` result so the failure is CARRIED on the tool
 * output rather than erased.
 *
 * The SDK's `defaultToolErrorFunction` would instead turn a thrown tool error
 * into a plain STRING ("An error occurred while running the tool…") returned as
 * a NORMAL, successful-looking result — so `agent.toolCall.output` carried no
 * error signal and the timeline rendered the failure as success. `normalizeSdkEvent`
 * captures `RunToolCallOutputItem.output` (the raw function return) verbatim, so
 * returning this object makes the emitted payload's `output.isError === true`,
 * which the timeline projection's `isErrorOutput` (packages/react/src/timeline/
 * projection.ts) settles to "failed" and downstream client normalizers read the same field.
 *
 * SCOPE: this covers only THROWN MCP failures (the ones that reach an
 * errorFunction). Provider-returned CallToolResult values, including an inline
 * `isError`, cross the SDK through `callToolResult` plus
 * `McpResultCustomDataBridge`; their complete exact result is retained
 * separately from this compatibility fallback.
 *
 * A gateway argument-validation rejection is not a transient failure: the
 * identical call would be rejected again. It names the missing or mistyped
 * properties and asks the model to correct them instead of "Please try again".
 */
export const HUMAN_INPUT_TOOL_DESCRIPTION =
  "Pause the turn to ask a person for a decision or information only they can give. Mark the option you suggest as recommended (shown, never pre-selected), and give an option a short preview, such as a code or text sample, when seeing it helps the choice. For a yes/no decision, set confirm on a single_select with exactly two options, the action first and the way out second; their labels become the buttons. Choice questions always offer an Other free-text answer; interpret it normally and ask again only if genuine clarification is still needed.";

/**
 * Rendered for a session with a parent agent (nested depth above zero). When
 * the caller does not say whether there is a parent, the same text is
 * conditioned on being a sub-session instead.
 */
export const HUMAN_INPUT_PARENT_DESCRIPTION =
  "Your parent agent also sees this request and may answer it; the first answer wins. When what you need is agent work rather than a person's decision (for example starting a reviewer or worker you cannot start yourself), message your parent agent instead if you can; otherwise say in the question that it is for your parent agent.";

/**
 * Appended to the tool result when the person chose "Let the agent decide".
 * It is the only place the model learns what to do then, so the tool
 * description does not repeat it.
 */
export const HUMAN_INPUT_AGENT_DECIDES_NOTE =
  "The person let you decide. Make your own best choice for every question, continue, and say in one short sentence what you chose.";

/** Rendered where the agent also has `decision_card`: which of the two to use. */
export const HUMAN_INPUT_CARDS_DESCRIPTION =
  "Except for a secret, use it only when this turn can't go on without the answer. It then waits in their stack of cards too, so post no card about the same thing. Unless you are just talking something through with them, never end a reply with a question you need answered, even while they are in the chat: post it with decision_card, then carry on or end your turn.";

export const HUMAN_INPUT_SECRET_DESCRIPTION =
  'For a password, API key, token or one-time setup key, ask with a question of kind "secret" and a secret spec (item, field, saveTo); never use a text question or chat for secrets. The answer is saved to a vault and you receive a reference such as {{secret:GitHub/password}} plus the plain username, never the value; use the reference right away.';

/**
 * Secret approval cards are Opengeni's own: when a secret use is blocked, the
 * person is already asked in the chat and by notification. An agent cannot
 * ask with one. Returns a model-facing reason, or null.
 */
export function secretApprovalQuestionRejection(input: RequestHumanInputToolInput): string | null {
  if (
    !input.questions.some((question) => question.id.startsWith(SECRET_USE_APPROVAL_QUESTION_PREFIX))
  ) {
    return null;
  }
  return "Nothing was asked. The person was already asked, in this chat and by notification, to allow that use of the secret, and their answer reaches you as an update in this chat. Do not ask them again; if they allow it, retry the same call.";
}

/**
 * Secret-question rules the schema cannot express (AC-1): the capability is
 * on, Only-me saves have an acting human, and a named vault can take the answer.
 * Returns a model-facing reason, or null when the request may proceed.
 */
export async function secretQuestionRejection(
  input: RequestHumanInputToolInput,
  context: {
    enabled: boolean;
    hasActingHuman: boolean;
    validateQuestionVault?: (input: {
      vault: string;
      saveTo: "user" | "task" | "workspace";
    }) => Promise<string | null>;
  },
): Promise<string | null> {
  const secretQuestions = input.questions.filter((question) => question.kind === "secret");
  if (secretQuestions.length === 0) return null;
  if (!context.enabled) {
    return 'Secrets are turned off for this agent, so questions of kind "secret" are not available. Ask for something else or continue without the secret.';
  }
  for (const question of secretQuestions) {
    const spec = question.secret;
    if (!spec) continue;
    const saveTo = spec.saveTo ?? "user";
    if (saveTo === "user" && !context.hasActingHuman) {
      return `Question "${question.id}" saves to "Only me", but no person is acting in this run. Use saveTo "task" or "workspace" and call request_human_input again.`;
    }
    if (spec.vault && context.validateQuestionVault) {
      let reason: string | null;
      try {
        reason = await context.validateQuestionVault({ vault: spec.vault, saveTo });
      } catch (error) {
        // This runs in a tool input guardrail, and a guardrail that throws fails
        // the whole turn. A vault lookup that cannot complete is a tool error.
        return `Question "${question.id}" names vault "${spec.vault}", which could not be checked, so nothing was asked. Omit vault to use the default vault for saveTo, or call request_human_input again. Error: ${exactErrorMessage(error)}`;
      }
      if (reason) {
        return `Question "${question.id}" names vault "${spec.vault}": ${reason} Omit vault to use the default vault for saveTo, then call request_human_input again.`;
      }
    }
  }
  return null;
}
