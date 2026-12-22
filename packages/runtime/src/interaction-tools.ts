import type { AttemptToolDefinition } from "@opengeni/codemode";
import {
  type CreateInteractionAttemptToolsInput,
  InteractionToolContext,
} from "./interaction-tools/context";
import { addBrowserActTool } from "./interaction-tools/tools/browser-act";
import { addBrowserDataTools } from "./interaction-tools/tools/browser-data";
import { addBrowserOpenTool } from "./interaction-tools/tools/browser-open";
import { addBrowserReadingTools } from "./interaction-tools/tools/browser-reading";
import { addBrowserRecordTool } from "./interaction-tools/tools/browser-record";
import { addBrowserSessionTools } from "./interaction-tools/tools/browser-sessions";
import { addBrowserSignInTools } from "./interaction-tools/tools/browser-sign-in";
import { addComputerActTools } from "./interaction-tools/tools/computer-act";
import { addComputerOpenTool } from "./interaction-tools/tools/computer-open";
import { addComputerReadingTools } from "./interaction-tools/tools/computer-reading";
import { addDiscoveryTool } from "./interaction-tools/tools/discover";
import { addNativeComputerTools } from "./interaction-tools/tools/native-computer";

export * from "./interaction-tools/computer-apps";
export type { CreateInteractionAttemptToolsInput } from "./interaction-tools/context";
export {
  type CreateFirstPartyInteractionAttemptToolsInput,
  createFirstPartyInteractionAttemptToolDefinitions,
} from "./interaction-tools/first-party";
export { launchCarrier, launchReceiptOnAppWindow } from "./interaction-tools/open-computer";
export * from "./interaction-tools/request-target";
export { BROWSER_OPEN_RESULT_GUIDANCE } from "./interaction-tools/schemas/browser-pages";
export type { InteractionInterventionResume } from "./interaction-tools/schemas/browser-sessions";
export {
  type UserSetupCardPoster,
  type CardRequiredPoster,
  sandboxCardRequiredRefusal,
} from "./interaction-tools/setup-refusals";
export {
  type InteractionToolErrorResult,
  interactionToolErrorOutput,
  secretReferenceToolResult,
} from "./interaction-tools/tool-errors";
export {
  INTERACTION_ATTEMPT_TOOL_NAMES,
  type InteractionAttemptToolName,
} from "./interaction-tools/tool-names";
export { nativeCuaSchema } from "./interaction-tools/tools/native-computer";

export function createInteractionAttemptToolDefinitions(
  input: CreateInteractionAttemptToolsInput,
): AttemptToolDefinition[] {
  const tools = new InteractionToolContext(input);

  addDiscoveryTool(tools);

  addBrowserOpenTool(tools);

  addBrowserReadingTools(tools);

  addBrowserActTool(tools);

  addBrowserDataTools(tools);

  addBrowserRecordTool(tools);

  addBrowserSignInTools(tools);

  addBrowserSessionTools(tools);

  addComputerOpenTool(tools);

  addComputerReadingTools(tools);

  addComputerActTools(tools);

  addNativeComputerTools(tools);
  return tools.definitions;
}
