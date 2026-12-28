import { type FunctionTool, type MCPServer, type Tool, mcpToFunctionTool } from "@openai/agents";

type AnyFunctionTool = FunctionTool<any, any, any>;
type ListedMcpDescriptor = Parameters<typeof mcpToFunctionTool>[0];
type ConversionOptions = Parameters<typeof mcpToFunctionTool>[3];
type ToolWrapper = (tool: AnyFunctionTool) => AnyFunctionTool;
type SchemaProjection = Pick<AnyFunctionTool, "parameters" | "strict">;

/**
 * The model SDK builds a runnable function tool for every listed MCP tool
 * before every model request, and each of our wrappers adds its own copy and
 * closures. A turn lists hundreds of tools, sends a few dozen and calls a
 * handful. A tool made here is a stand-in: it answers what a listing, a search
 * or a request reads (`type`, `name`, `description`, `parameters`, `strict`,
 * `deferLoading`) from the descriptor, and becomes the SDK's own tool, with
 * every wrapper applied, the first time anything else about it is read or
 * changed: a call, a spread, an approval check, an unknown key. A property can
 * therefore be answered late but never missing or different.
 */
abstract class OnDemandSource {
  built: AnyFunctionTool | undefined;
  deferLoading = false;
  abstract readonly name: string;
  abstract readonly description: string;
  abstract readonly projection: SchemaProjection;
  protected abstract build(): AnyFunctionTool;

  tool(): AnyFunctionTool {
    if (!this.built) {
      const built = this.build();
      built.deferLoading = this.deferLoading;
      this.built = built;
    }
    return this.built;
  }
}

/** The schema a request carries, per listed input schema, as the SDK converts it. */
const strictProjections = new WeakMap<object, SchemaProjection>();
const looseProjections = new WeakMap<object, SchemaProjection>();

class ListedMcpTool extends OnDemandSource {
  wrap: ToolWrapper | undefined;

  constructor(
    private readonly descriptor: ListedMcpDescriptor,
    private readonly server: MCPServer,
    private readonly convertSchemasToStrict: boolean,
    private readonly options: ConversionOptions,
  ) {
    super();
  }

  get name(): string {
    return this.descriptor.name;
  }

  get description(): string {
    return this.descriptor.description || "";
  }

  get projection(): SchemaProjection {
    const known = this.knownProjection();
    if (known) return known;
    this.convert();
    return this.knownProjection() ?? this.tool();
  }

  private knownProjection(): SchemaProjection | undefined {
    const schema: unknown = this.descriptor.inputSchema;
    return schema && typeof schema === "object" ? this.projections().get(schema) : undefined;
  }

  private projections(): WeakMap<object, SchemaProjection> {
    return this.convertSchemasToStrict ? strictProjections : looseProjections;
  }

  /** The SDK's tool. Every tool made from one input schema shares one converted copy. */
  private convert(): AnyFunctionTool {
    const tool = mcpToFunctionTool(
      this.descriptor,
      this.server,
      this.convertSchemasToStrict,
      this.options,
    ) as AnyFunctionTool;
    const known = this.knownProjection();
    const schema: unknown = this.descriptor.inputSchema;
    if (known) tool.parameters = known.parameters;
    else if (schema && typeof schema === "object")
      this.projections().set(schema, { parameters: tool.parameters, strict: tool.strict });
    return tool;
  }

  protected build(): AnyFunctionTool {
    const tool = this.convert();
    return this.wrap ? this.wrap(tool) : tool;
  }
}

/** A stand-in seen through one more wrapper that changes only how it runs. */
class WrappedOnDemandTool extends OnDemandSource {
  constructor(
    private readonly inner: AnyFunctionTool,
    private readonly wrap: ToolWrapper,
  ) {
    super();
    this.deferLoading = inner.deferLoading === true;
  }

  get name(): string {
    return this.inner.name;
  }

  get description(): string {
    return this.inner.description;
  }

  get projection(): SchemaProjection {
    return this.inner;
  }

  protected build(): AnyFunctionTool {
    return this.wrap(this.inner);
  }
}

const SOURCE = Symbol("opengeni.onDemandTool");

const handler: ProxyHandler<OnDemandSource> = {
  get(source, key) {
    if (key === SOURCE) return source;
    if (!source.built) {
      switch (key) {
        case "type":
          return "function";
        case "name":
          return source.name;
        case "description":
          return source.description;
        case "parameters":
          return source.projection.parameters;
        case "strict":
          return source.projection.strict;
        case "deferLoading":
          return source.deferLoading;
      }
    }
    return Reflect.get(source.tool(), key);
  },
  set(source, key, value) {
    if (key === "deferLoading" && !source.built) {
      source.deferLoading = value === true;
      return true;
    }
    return Reflect.set(source.tool(), key, value);
  },
  has: (source, key) => Reflect.has(source.tool(), key),
  ownKeys: (source) => Reflect.ownKeys(source.tool()),
  getOwnPropertyDescriptor(source, key) {
    const descriptor = Reflect.getOwnPropertyDescriptor(source.tool(), key);
    // A proxy may not report a property its target lacks as non-configurable.
    return descriptor && { ...descriptor, configurable: true };
  },
  defineProperty: (source, key, descriptor) =>
    Reflect.defineProperty(source.tool(), key, { configurable: true, ...descriptor }),
  deleteProperty: (source, key) => Reflect.deleteProperty(source.tool(), key),
  getPrototypeOf: () => Object.prototype,
};

function standIn(source: OnDemandSource): AnyFunctionTool {
  return new Proxy(source, handler) as unknown as AnyFunctionTool;
}

function sourceOf(tool: Tool<any>): OnDemandSource | undefined {
  return (tool as { [SOURCE]?: OnDemandSource })[SOURCE];
}

/** Whether the tool is a stand-in whose runnable tool nobody has needed yet. */
export function isUnbuiltTool(tool: Tool<any>): boolean {
  const source = sourceOf(tool);
  return source !== undefined && source.built === undefined;
}

/** Names the SDK keeps as they are; it rewrites every other character. */
const UNCHANGED_TOOL_NAME = /^[A-Za-z0-9_]+$/;

/** The agent's `mcpConfig.functionToolFactory`: the SDK's tool, made when first needed. */
export const onDemandMcpTool: typeof mcpToFunctionTool = (
  descriptor,
  server,
  convertSchemasToStrict,
  options,
) =>
  options?.toolNameOverride === undefined && UNCHANGED_TOOL_NAME.test(descriptor.name)
    ? (standIn(
        new ListedMcpTool(descriptor, server, convertSchemasToStrict, options),
      ) as ReturnType<typeof mcpToFunctionTool>)
    : mcpToFunctionTool(descriptor, server, convertSchemasToStrict, options);

/**
 * A freshly listed tool with its wrapper, applied when a stand-in is first
 * needed and at once for any other tool. A wrapper changes how a tool runs or
 * is approved, never its name, description or schema.
 */
export function wrapListedTool(tool: AnyFunctionTool, wrap: ToolWrapper): AnyFunctionTool {
  const source = sourceOf(tool);
  if (!(source instanceof ListedMcpTool) || source.built || source.wrap) return wrap(tool);
  source.wrap = wrap;
  return tool;
}

/** A second stand-in that shows an unbuilt one through one more such wrapper. */
export function wrappedStandIn(tool: AnyFunctionTool, wrap: ToolWrapper): AnyFunctionTool {
  return standIn(new WrappedOnDemandTool(tool, wrap));
}
