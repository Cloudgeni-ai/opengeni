import type {
  Agent,
  AgentInputItem,
  AgentSpanData,
  ModelResponse,
  RunContext,
  RunItem,
  RunState as SdkRunState,
  RunToolApprovalItem,
  Span,
  Tool,
  TurnSpanData,
  Usage,
  protocol,
} from "@openai/agents-core";
import { getToolSearchOutputReplacementKey } from "@openai/agents-core/utils";
import { historyItemsOf } from "./items";
import type { NextStep } from "./steps";
import { toolKey } from "./tool-identity";

type LoadedTools = { order: number; tools: Tool<any>[] };

/** The tools that client tool searches loaded for one agent. */
type LoadedToolRegistry = {
  /** One entry per search call, so a repeated call replaces what it loaded before. */
  keyedEntries: Map<string, LoadedTools>;
  /** The latest load wins a tool name. */
  routedOwners: Map<string, { entry: LoadedTools; tool: Tool<any>; toolIndex: number }>;
  nextOrder: number;
};

/** What one run knows about itself while it runs. It is never stored. */
export class RunState {
  /** Model calls started so far. */
  _currentTurn = 0;
  /** Everything the run produced, with the calls that wait for a person's approval. */
  readonly _generatedItems: RunItem[] = [];
  /**
   * The conversation: what the run started with and what it produced, as the next
   * request sends it. Items are only ever added, never changed, moved or removed.
   */
  readonly history: readonly AgentInputItem[];
  _lastTurnResponse: ModelResponse | undefined;
  _currentStep: NextStep | undefined;
  _currentAgentSpan: Span<AgentSpanData> | undefined;
  /** Parent of the spans of the current model call and its tool calls. */
  _currentTurnSpan: Span<TurnSpanData> | undefined;
  /** Written and read by the SDK's sandbox runtime. */
  _sandbox: SdkRunState<any, any>["_sandbox"];
  private readonly loadedTools = new Map<Agent<any, any>, LoadedToolRegistry>();

  constructor(
    readonly _context: RunContext<any>,
    readonly _originalInput: AgentInputItem[],
    readonly _currentAgent: Agent<any, any>,
    /** `null` means no limit. */
    readonly _maxTurns: number | null,
  ) {
    this.history = [..._originalInput];
  }

  /**
   * Adds a model response together with the results of its calls. A call and its
   * result always arrive in one addition, so a call without a result here has
   * none: it waits for approval, and stays out of the history.
   */
  addResponse(items: RunItem[]): void {
    this._generatedItems.push(...items);
    (this.history as AgentInputItem[]).push(...historyItemsOf(items));
  }

  /** What the run's model calls used together, as far as the provider reported it. */
  get usage(): Usage {
    return this._context.usage;
  }

  getInterruptions(): RunToolApprovalItem[] {
    return this._currentStep?.type === "next_step_interruption"
      ? this._currentStep.data.interruptions
      : [];
  }

  recordToolSearchRuntimeTools(
    agent: Agent<any, any>,
    toolSearchOutput: protocol.ToolSearchOutputItem,
    tools: Tool<any>[],
  ): void {
    let registry = this.loadedTools.get(agent);
    if (!registry) {
      registry = { keyedEntries: new Map(), routedOwners: new Map(), nextOrder: 0 };
      this.loadedTools.set(agent, registry);
    }
    const entry: LoadedTools = { order: registry.nextOrder++, tools };
    const replacementKey = getToolSearchOutputReplacementKey(toolSearchOutput);
    if (replacementKey) {
      const previousEntry = registry.keyedEntries.get(replacementKey);
      for (const [routingKey, owner] of registry.routedOwners) {
        if (owner.entry === previousEntry) {
          registry.routedOwners.delete(routingKey);
        }
      }
      registry.keyedEntries.set(replacementKey, entry);
    }
    for (const [toolIndex, tool] of tools.entries()) {
      const routingKey = toolKey(tool);
      if (routingKey) {
        registry.routedOwners.set(routingKey, { entry, tool, toolIndex });
      }
    }
  }

  getToolSearchRuntimeToolsForOutput(
    agent: Agent<any, any>,
    toolSearchOutput: protocol.ToolSearchOutputItem,
  ): Tool<any>[] {
    const registry = this.loadedTools.get(agent);
    const replacementKey = getToolSearchOutputReplacementKey(toolSearchOutput);
    const entry = replacementKey ? registry?.keyedEntries.get(replacementKey) : undefined;
    if (!registry || !entry) {
      return [];
    }
    return entry.tools.filter((tool) => {
      const routingKey = toolKey(tool);
      return routingKey !== undefined && registry.routedOwners.get(routingKey)?.entry === entry;
    });
  }

  getToolSearchRuntimeTools(agent: Agent<any, any>): Tool<any>[] {
    return [...(this.loadedTools.get(agent)?.routedOwners.values() ?? [])]
      .sort(
        (left, right) => left.entry.order - right.entry.order || left.toolIndex - right.toolIndex,
      )
      .map((owner) => owner.tool);
  }
}

/** The SDK's sandbox runtime and errors take its own run state, of which they use these fields. */
export function asSdkRunState(state: RunState): SdkRunState<any, Agent<any, any>> {
  return state as unknown as SdkRunState<any, Agent<any, any>>;
}
