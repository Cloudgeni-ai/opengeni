import type { Settings } from "@opengeni/config";
import type { ToolRef } from "@opengeni/contracts";

export function allGatewayToolRefs(settings: Settings): ToolRef[] {
  return settings.mcpServers.map((server) => ({
    kind: "mcp" as const,
    id: server.id,
    ...(server.connectionRef ? { optional: true } : {}),
  }));
}
