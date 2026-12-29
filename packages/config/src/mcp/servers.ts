import { errorMessage } from "@opengeni/contracts/values";
import type { Settings } from "../settings/schema";

export type McpServerConfig = Settings["mcpServers"][number];

export function parseMcpServers(raw: string | undefined): unknown[] | undefined {
  if (!raw) {
    return undefined;
  }
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) {
      throw new Error("value must be a JSON array");
    }
    return parsed;
  } catch (error) {
    const message = errorMessage(error);
    throw new Error(`OPENGENI_MCP_SERVERS must be a JSON array: ${message}`, {
      cause: error,
    });
  }
}
