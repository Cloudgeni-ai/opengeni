import type { MCPServer } from "@openai/agents";
import type { AttemptToolEnvironment } from "@opengeni/codemode";
import {
  ToolGatewayInputValidationError,
  ToolGatewaySchemaCompilationError,
} from "@opengeni/tool-gateway";

/** An MCP server whose model calls run through the attempt tool gateway. */
export type ModelArgumentAdmittingServer = MCPServer & {
  /**
   * The arguments a call to `toolName` would run with, checked by the same
   * gateway check the call itself gets. Undefined when this server does not
   * check them here (no gateway bound, or not its tool): the call path then
   * decides as before. Throws the gateway's own rejection otherwise.
   */
  admitModelArguments(
    toolName: string,
    args: Record<string, unknown>,
  ): Promise<Record<string, unknown> | undefined>;
  /** Whether this server listed `toolName` to the model. Reads no tool list. */
  ownsModelTool(toolName: string): boolean;
};

export function admitsModelArguments(server: MCPServer): server is ModelArgumentAdmittingServer {
  return (
    typeof (server as Partial<ModelArgumentAdmittingServer>).admitModelArguments === "function" &&
    typeof (server as Partial<ModelArgumentAdmittingServer>).ownsModelTool === "function"
  );
}

/**
 * Run the gateway's argument check without calling the tool. Only the
 * rejections the call itself would return to the model propagate; anything
 * else (for example a tool the catalog does not hold) is left to the call.
 */
export function admitGatewayModelArguments(
  environment: AttemptToolEnvironment,
  input: Parameters<AttemptToolEnvironment["admitModelArguments"]>[0],
): Record<string, unknown> | undefined {
  try {
    return environment.admitModelArguments(input);
  } catch (error) {
    if (
      error instanceof ToolGatewayInputValidationError ||
      error instanceof ToolGatewaySchemaCompilationError
    ) {
      throw error;
    }
    return undefined;
  }
}

export function isArgumentRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
