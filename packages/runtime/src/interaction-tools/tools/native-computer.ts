import {
  type AttemptToolJsonSchema,
  AttemptToolResult,
  type AttemptToolResult as AttemptToolResultValue,
  CUA_DESKTOP_TOOLS,
  ComputerNativeReceipt,
  cuaDesktopToolVariants,
} from "@opengeni/contracts";
import { boundComputerNativeReceipt } from "@opengeni/interaction";
import { OpenGeniApiError } from "@opengeni/sdk";
import { sharedJson } from "@opengeni/tool-gateway";
import { z } from "zod";
import {
  ComputerTargetResolutionError,
  type ResolvedComputerSession,
} from "../../computer-current-window";
import { compactComputerImageContent } from "../../computer-image-encoding";
import type { InteractionToolContext } from "../context";
import { goneComputerPart, isGoneBrowserError } from "../gone-targets";
import { explainMissingSession } from "../missing-sessions";
import { sandboxCardRequiredRefusal } from "../setup-refusals";
import {
  boundedErrorMessage,
  interactionErrorResult,
  interactionToolErrorOutput,
  secretReferenceToolResult,
} from "../tool-errors";
import { hasToolPermission } from "../tool-names";

/** The desktop tools a machine offers itself. */
export function addNativeComputerTools(tools: InteractionToolContext): void {
  if (
    tools.selected.has("computer_act") &&
    tools.selected.has("computer_open") &&
    hasToolPermission(tools.permissions, "sessions:control") &&
    tools.input.transport.callNativeComputerTool
  ) {
    for (const tool of CUA_DESKTOP_TOOLS) {
      const variants = cuaDesktopToolVariants(tool.name);
      const inputSchema = nativeCuaSchema(
        variants.map(({ inputSchema: variantInputSchema }) => {
          const properties = { ...(variantInputSchema.properties as Record<string, unknown>) };
          delete properties.session;
          properties.computerSessionId = {
            type: "string",
            format: "uuid",
            description:
              "CUA ComputerSession from computer_open. Omit to use the computer you used last.",
          };
          return {
            ...variantInputSchema,
            properties,
            required: ((variantInputSchema.required as string[] | undefined) ?? []).filter(
              (name) => name !== "session",
            ),
          };
        }),
      );
      const outputSchema = variants.every((variant) => variant.outputSchema)
        ? nativeCuaSchema(variants.map((variant) => variant.outputSchema!))
        : undefined;
      tools.definitions.push({
        identity: { serverId: "interaction", toolName: "cua_" + tool.name },
        modelName: "interaction__cua_" + tool.name,
        codemodePath: ["interaction", "cua", tool.name],
        title: tool.name,
        description:
          "Native CUA computer tool; requires a CUA-backed computer_open session. Other CUA tools it names are interaction__cua_<name> (in Code Mode interaction.cua.<name>); steps inside run_steps keep the plain name. " +
          tool.description,
        inputSchema: sharedJson(inputSchema),
        ...(outputSchema ? { outputSchema: sharedJson(outputSchema) } : {}),
        // Read-like tools can write screenshots to files; all native calls use
        // the existing computer control authority, including ordered batches.
        annotations: { ...tool.annotations, readOnlyHint: false, idempotentHint: false },
        source: "interaction",
        approval: "none",
        execute: async (raw, context) => {
          const { computerSessionId, ...args } = raw;
          let computer: ResolvedComputerSession;
          try {
            computer = await tools.currentComputer.session(
              z.string().uuid().optional().parse(computerSessionId),
            );
          } catch (error) {
            if (error instanceof ComputerTargetResolutionError) {
              return interactionErrorResult(error.code, error.message);
            }
            throw error;
          }
          const id = computer.computerSessionId;
          let response: unknown;
          try {
            response = await tools.input.transport.callNativeComputerTool!(
              tools.input.workspaceId,
              id,
              {
                operationId: context.operationId,
                tool: tool.name,
                arguments: args,
              },
            );
            tools.currentComputer.use(id);
          } catch (error) {
            if (isGoneBrowserError(error))
              tools.currentComputer.failed(computer, goneComputerPart(error));
            // The API refused the call before dispatching it (a retired or
            // ended ComputerSession, a missing permission, invalid
            // arguments): a definite failure the model can act on, not an
            // operation of unknown outcome or a failure worth retrying.
            const explained = await explainMissingSession(
              tools,
              error,
              "ComputerSession",
              z.string().uuid().optional().parse(computerSessionId),
            );
            const refused = refusedNativeCallResult(explained);
            if (refused) return refused;
            throw explained;
          }
          const receipt = boundComputerNativeReceipt(ComputerNativeReceipt.parse(response));
          const evidence = {
            operationId: receipt.operationId,
            state: receipt.state,
            error: receipt.error,
          };
          const result = receipt.observation
            ? AttemptToolResult.parse(receipt.observation.result)
            : interactionErrorResult(
                receipt.error?.code ?? "driver_failed",
                receipt.error?.message ?? "Native CUA result is unavailable",
              );
          result.content = await compactComputerImageContent(result.content);
          if (receipt.state !== "completed") {
            result.isError = true;
            result.content.push({
              type: "text",
              text: JSON.stringify({
                opengeniOperation: evidence,
                guidance:
                  receipt.state === "outcome_unknown"
                    ? "Do not replay this operation. Observe current state before deciding the next action."
                    : "Operation failed. Inspect the retained CUA result before deciding the next action.",
              }),
            });
          }
          return AttemptToolResult.parse({
            ...result,
            _meta: { ...result._meta, opengeniOperation: evidence },
          });
        },
      });
    }
  }
}

/**
 * One top-level object schema for every platform variant of a native CUA tool.
 * Model providers require a plain object at the top level of a function schema
 * (a top-level anyOf is rejected or ignored, so the model loses every argument
 * type). Properties are the union across platforms; a property whose platform
 * schemas differ in more than wording keeps those alternatives at property
 * level, unless they differ only in their nested properties (a step field one
 * platform lacks), which merge the same way. Only properties every platform
 * requires stay required. The session's CUA worker still validates arguments
 * against its own exact platform schema.
 */
export function nativeCuaSchema(variants: Record<string, unknown>[]): AttemptToolJsonSchema {
  const unique = [...new Map(variants.map((schema) => [JSON.stringify(schema), schema])).values()];
  if (unique.length === 1) return unique[0] as AttemptToolJsonSchema;
  const { properties, required } = mergedProperties(unique);
  return {
    type: "object",
    properties,
    ...(required.length > 0 ? { required } : {}),
    ...(unique.every((schema) => schema.additionalProperties === false)
      ? { additionalProperties: false }
      : {}),
  } as AttemptToolJsonSchema;
}

/** The union of the schemas' properties; required only where all require it. */
function mergedProperties(schemas: Record<string, unknown>[]): {
  properties: Record<string, unknown>;
  required: string[];
} {
  const properties: Record<string, unknown> = {};
  const names = [...new Set(schemas.flatMap((schema) => Object.keys(objectProperties(schema))))];
  for (const name of names)
    properties[name] = mergedProperty(
      schemas
        .map((schema) => objectProperties(schema)[name])
        .filter((value): value is Record<string, unknown> => isJsonObject(value)),
    );
  const required = names.filter((name) =>
    schemas.every((schema) =>
      Array.isArray(schema.required) ? schema.required.includes(name) : false,
    ),
  );
  return { properties, required };
}

function mergedProperty(alternatives: Record<string, unknown>[]): Record<string, unknown> {
  // The first platform's wording wins for constraint-identical schemas.
  const distinct = new Map<string, Record<string, unknown>>();
  for (const schema of alternatives) {
    const key = JSON.stringify(withoutWording(schema));
    if (!distinct.has(key)) distinct.set(key, schema);
  }
  const options = [...distinct.values()];
  if (options.length === 1) return options[0]!;
  return mergedShape(options) ?? { anyOf: options };
}

const NESTED_KEYS = new Set(["properties", "required", "items"]);

/**
 * One schema for alternatives that agree on everything but their nested
 * properties or items, or undefined when they differ anywhere else.
 */
function mergedShape(options: Record<string, unknown>[]): Record<string, unknown> | undefined {
  const shell = (schema: Record<string, unknown>) =>
    JSON.stringify(
      withoutWording(
        Object.fromEntries(Object.entries(schema).filter(([key]) => !NESTED_KEYS.has(key))),
      ),
    );
  const first = options[0]!;
  if (options.some((schema) => shell(schema) !== shell(first))) return undefined;
  const merged: Record<string, unknown> = { ...first };
  if (options.some((schema) => "items" in schema)) {
    const items = options.map((schema) => schema.items);
    if (!items.every(isJsonObject)) return undefined;
    merged.items = mergedProperty(items);
  }
  if (options.some((schema) => "properties" in schema || "required" in schema)) {
    if (!options.every((schema) => isJsonObject(schema.properties))) return undefined;
    const { properties, required } = mergedProperties(options);
    merged.properties = properties;
    if (required.length > 0) merged.required = required;
    else delete merged.required;
  }
  return merged;
}

function objectProperties(schema: Record<string, unknown>): Record<string, unknown> {
  return isJsonObject(schema.properties) ? schema.properties : {};
}

function isJsonObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Compare platform property schemas by constraint, not by explanatory text. */
function withoutWording(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withoutWording);
  if (!isJsonObject(value)) return value;
  return Object.fromEntries(
    Object.entries(value)
      .filter(([key]) => key !== "description" && key !== "title" && key !== "default")
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([key, entry]) => [key, withoutWording(entry)]),
  );
}

/** A native computer call the API rejected with a definite client error. */
function refusedNativeCallResult(error: unknown): AttemptToolResultValue | null {
  const secretReferenceFailure = secretReferenceToolResult(error);
  if (secretReferenceFailure) return secretReferenceFailure;
  if (!(error instanceof OpenGeniApiError) || error.outcomeUnknown || error.status >= 500) {
    return null;
  }
  const refusal = sandboxCardRequiredRefusal(error) ?? error;
  return (
    interactionToolErrorOutput(refusal) ??
    interactionErrorResult(
      refusal.code ?? `http_${refusal.status}`,
      boundedErrorMessage(refusal.message),
      refusal.retryable,
      refusal.correlationId,
    )
  );
}
