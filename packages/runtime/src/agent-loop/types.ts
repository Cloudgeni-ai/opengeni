import type { ApplyPatchTool, FunctionTool, RunItem, protocol } from "@openai/agents-core";

export type FunctionCall = {
  toolCall: protocol.FunctionCallItem;
  tool: FunctionTool<any>;
};

export type UnknownFunctionCall = {
  toolCall: protocol.FunctionCallItem;
  toolName: string;
};

export type ApplyPatchCall = {
  toolCall: protocol.ApplyPatchCallItem;
  tool: ApplyPatchTool;
};

/** A model response sorted into its items and the calls it asks for. */
export type ProcessedResponse = {
  newItems: RunItem[];
  functionCalls: FunctionCall[];
  unknownFunctionCalls: UnknownFunctionCall[];
  applyPatchCalls: ApplyPatchCall[];
  /** The response asked for something whose result the model has to see. */
  hasToolResults: boolean;
};
