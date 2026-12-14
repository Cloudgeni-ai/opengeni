/**
 * Recognizes a tool result that says the call's arguments did not match the
 * tool's input schema, in each shape the runtime renders one: an MCP tool's
 * `isError` content (mcpToolErrorOutput), a built-in tool's text
 * (invalidToolInputOnlyErrorFunction), the Agents SDK default for a function
 * tool's InvalidToolInputError, and an input guardrail's rejection
 * (`request_human_input`'s humanInputArgumentsRejection).
 */

const SCHEMA_FAILURE =
  /^(?:The (?:\S+ )?tool was not called because its arguments do not match (?:the tool's|its) input schema|An error occurred while running the tool\. Please try again\. Error: InvalidToolInputError\b|Nothing was asked: the \S+ arguments do not match its schema)/u;

type TextPart = { type: "text"; text: string };

function isTextPart(value: unknown): value is TextPart {
  return (
    typeof value === "object" &&
    value !== null &&
    (value as { type?: unknown }).type === "text" &&
    typeof (value as { text?: unknown }).text === "string"
  );
}

function errorContent(output: unknown): TextPart[] | null {
  if (typeof output !== "object" || output === null) return null;
  const { isError, content } = output as { isError?: unknown; content?: unknown };
  return isError === true &&
    Array.isArray(content) &&
    content.length > 0 &&
    content.every(isTextPart)
    ? content
    : null;
}

/** True when the tool result reports arguments that do not match its schema. */
export function isArgumentSchemaFailure(output: unknown): boolean {
  if (typeof output === "string") return SCHEMA_FAILURE.test(output);
  const content = errorContent(output);
  return content !== null && SCHEMA_FAILURE.test(content[0]!.text);
}

/** The schema-failure result with `sentence` appended to its last text. */
export function withAppendedSentence(output: unknown, sentence: string): unknown {
  if (typeof output === "string") return `${output} ${sentence}`;
  const content = errorContent(output);
  if (!content) return output;
  const last = content.length - 1;
  return {
    ...(output as object),
    content: content.map((part, index) =>
      index === last ? { ...part, text: `${part.text} ${sentence}` } : part,
    ),
  };
}

type ObjectSchema = { properties: Record<string, unknown>; required: string[]; closed: boolean };

function objectSchema(parameters: unknown): ObjectSchema | null {
  if (typeof parameters !== "object" || parameters === null) return null;
  const { properties, required, additionalProperties } = parameters as Record<string, unknown>;
  return {
    properties:
      typeof properties === "object" && properties !== null && !Array.isArray(properties)
        ? (properties as Record<string, unknown>)
        : {},
    required: Array.isArray(required)
      ? required.filter((key): key is string => typeof key === "string")
      : [],
    closed: additionalProperties === false,
  };
}

/**
 * Positive evidence that a call meant for another tool reached this one: a
 * required property is missing or the arguments name properties this tool
 * does not accept, and they exactly fit one of `loaded` (every key declared,
 * every required key present). A wrong type, an accepted extra property or a
 * missing property alone is not evidence. False whenever the arguments or
 * schemas cannot be read.
 */
export function showsMisroutedCall(
  input: unknown,
  parameters: unknown,
  loaded: Iterable<unknown>,
): boolean {
  try {
    const args = typeof input === "string" ? (JSON.parse(input) as unknown) : input;
    if (typeof args !== "object" || args === null || Array.isArray(args)) return false;
    const called = objectSchema(parameters);
    if (!called) return false;
    const keys = Object.keys(args);
    const missingRequired = called.required.some((key) => !keys.includes(key));
    const unknownToClosed =
      called.closed && keys.some((key) => !Object.hasOwn(called.properties, key));
    if ((!missingRequired && !unknownToClosed) || keys.length === 0) return false;
    for (const candidate of loaded) {
      const schema = objectSchema(candidate);
      if (
        schema &&
        keys.every((key) => Object.hasOwn(schema.properties, key)) &&
        schema.required.every((key) => keys.includes(key))
      )
        return true;
    }
    return false;
  } catch {
    return false;
  }
}
