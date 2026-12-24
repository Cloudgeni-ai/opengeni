import type { AttemptToolExecutionContext } from "@opengeni/codemode";
import type {
  AttemptToolJsonSchema,
  AttemptToolResult as AttemptToolResultValue,
} from "@opengeni/contracts";
import { OpenGeniApiError } from "@opengeni/sdk";
import { sharedJson } from "@opengeni/tool-gateway";
import { z } from "zod";
import { BrowserTargetResolutionError } from "../browser-current-tab";
import { ComputerTargetResolutionError } from "../computer-current-window";
import {
  cachedJsonSchemaConversion,
  describeInvalidToolArguments,
  interactionToolInputJsonSchema,
} from "../interaction-tool-json-schema";
import type { InteractionToolContext } from "./context";
import { InteractionExecutionResult } from "./schemas/browser-pages";
import { withUserSetupCard } from "./setup-refusals";
import {
  boundedErrorMessage,
  interactionErrorResult,
  interactionToolErrorOutput,
  secretReferenceToolResult,
} from "./tool-errors";
import { type InteractionAttemptToolName, TOOL_PERMISSION, hasToolPermission } from "./tool-names";

export function add<TInput extends z.ZodType, TOutput extends z.ZodType>(
  tools: InteractionToolContext,
  options: {
    name: InteractionAttemptToolName;
    codemodePath: readonly string[];
    title: string;
    description: string;
    input: TInput;
    /** Adjusts the model's view of the input schema; validation is unchanged. */
    modelInputSchema?: (schema: AttemptToolJsonSchema) => AttemptToolJsonSchema;
    output: TOutput;
    readOnly: boolean;
    idempotent: boolean;
    approval?: "none" | "human" | "policy";
    /** The model's text view of a successful result. The complete typed value
     * stays in structuredContent; without this the text is that value as JSON.
     * `context.caller` says whether the model or a Code Mode program reads it. */
    modelText?: (output: z.output<TOutput>, context: AttemptToolExecutionContext) => string;
    execute: (
      value: z.output<TInput>,
      context: AttemptToolExecutionContext,
    ) => Promise<z.input<TOutput> | InteractionExecutionResult<z.input<TOutput>>>;
  },
) {
  if (
    !tools.selected.has(options.name) ||
    !hasToolPermission(tools.permissions, TOOL_PERMISSION[options.name])
  ) {
    return;
  }
  tools.definitions.push({
    identity: { serverId: "interaction", toolName: options.name },
    modelName: `interaction__${options.name}`,
    codemodePath: options.codemodePath,
    title: options.title,
    description: options.description,
    inputSchema: options.modelInputSchema
      ? sharedJson(options.modelInputSchema(modelInputJsonSchema(options.input)))
      : modelInputJsonSchema(options.input),
    outputSchema: outputJsonSchema(options.output),
    annotations: {
      title: options.title,
      readOnlyHint: options.readOnly,
      destructiveHint: !options.readOnly && options.name.endsWith("lifecycle"),
      idempotentHint: options.idempotent,
      openWorldHint: true,
    },
    source: "interaction",
    approval: options.approval ?? "none",
    execute: async (raw, context) =>
      await safeInteractionExecution(
        options.input,
        options.output,
        raw,
        context,
        async (value, executionContext) => {
          try {
            return await options.execute(value, executionContext);
          } catch (error) {
            throw await withUserSetupCard(
              error,
              options.name,
              tools.input.postSetupCard,
              tools.selected.has("capability_authorization_request"),
              tools.extension.installUrl,
              tools.input.postCardRequired,
            );
          }
        },
        options.readOnly,
        options.modelText,
      ),
  });
}

/** A tool's model text, or its JSON when it has none. Rendering is a pure view
 * of a value that already passed its output schema; should it ever fail, the
 * model still gets the complete value rather than an error for a call that
 * succeeded. */
function resultModelText<T>(
  output: T,
  modelText: ((output: T, context: AttemptToolExecutionContext) => string) | undefined,
  context: AttemptToolExecutionContext,
): string {
  if (modelText) {
    try {
      return modelText(output, context);
    } catch {
      // Fall through to the complete value.
    }
  }
  return JSON.stringify(output);
}

async function safeInteractionExecution<TInput extends z.ZodType, TOutput extends z.ZodType>(
  inputSchema: TInput,
  outputSchema: TOutput,
  raw: Record<string, unknown>,
  context: AttemptToolExecutionContext,
  execute: (
    value: z.output<TInput>,
    context: AttemptToolExecutionContext,
  ) => Promise<z.input<TOutput> | InteractionExecutionResult<z.input<TOutput>>>,
  readOnly: boolean,
  modelText?: (output: z.output<TOutput>, context: AttemptToolExecutionContext) => string,
): Promise<AttemptToolResultValue> {
  try {
    const value = inputSchema.parse(raw);
    const executed = await execute(value, context);
    const structuredContent = outputSchema.parse(
      executed instanceof InteractionExecutionResult ? executed.output : executed,
    );
    const result = {
      content: [
        { type: "text" as const, text: resultModelText(structuredContent, modelText, context) },
        ...(executed instanceof InteractionExecutionResult ? executed.additionalContent : []),
      ],
      structuredContent: structuredContent as NonNullable<
        AttemptToolResultValue["structuredContent"]
      >,
    };
    return result;
  } catch (error) {
    if (error instanceof z.ZodError) {
      return interactionErrorResult("invalid_arguments", describeInvalidToolArguments(error));
    }
    if (
      error instanceof BrowserTargetResolutionError ||
      error instanceof ComputerTargetResolutionError
    ) {
      return interactionErrorResult(error.code, error.message);
    }
    // A failed read is still a useful tool result. Preserve the API's public
    // explanation; mutations and uncertain outcomes retain their failure path.
    const secretReferenceFailure = secretReferenceToolResult(error);
    if (secretReferenceFailure) return secretReferenceFailure;
    if (
      error instanceof OpenGeniApiError &&
      !error.outcomeUnknown &&
      (error.status < 500 || readOnly)
    ) {
      const controlFailure = interactionToolErrorOutput(error);
      if (controlFailure) return controlFailure;
      return interactionErrorResult(
        error.code ?? `http_${error.status}`,
        boundedErrorMessage(error.message),
        error.retryable,
        error.correlationId,
      );
    }
    throw error;
  }
}

function jsonSchema(schema: z.ZodType): AttemptToolJsonSchema {
  return z.toJSONSchema(schema, { target: "draft-2020-12" }) as AttemptToolJsonSchema;
}

// Tool schemas are module constants, so each is converted once per process.
const modelInputJsonSchema = cachedJsonSchemaConversion(interactionToolInputJsonSchema);

const outputJsonSchema = cachedJsonSchemaConversion(jsonSchema);
