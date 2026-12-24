import { type LocalMcpBridgeAdapter, localMcpBridgeToolScopeNeed } from "@opengeni/capabilities";
import type { McpServerConnectionRef } from "@opengeni/contracts";
import {
  BUSINESS_CENTRAL_API_MCP_BRIDGE_ADAPTER,
  BUSINESS_CENTRAL_API_TOOLS,
  type BusinessCentralApiMcpBridgeContext,
  isBusinessCentralApiConfig,
} from "../business-central-api-mcp";
import {
  DATAVERSE_WEB_API_MCP_BRIDGE_ADAPTER,
  DATAVERSE_WEB_API_TOOLS,
  type DataverseWebApiMcpBridgeContext,
  isDataverseMcpConfig,
} from "../dataverse-web-api-mcp";
import { DRIVE_MCP_BRIDGE_ADAPTER, type DriveMcpBridgeContext } from "../drive-mcp";
import {
  FINANCE_OPERATIONS_ODATA_MCP_BRIDGE_ADAPTER,
  FINANCE_OPERATIONS_ODATA_TOOLS,
  type FinanceOperationsODataMcpBridgeContext,
  isFinanceOperationsMcpConfig,
} from "../finance-operations-odata-mcp";
import { GMAIL_REST_MCP_BRIDGE_ADAPTER } from "../gmail-rest-mcp";
import { type GmailRestMcpBridgeContext } from "../gmail-rest-mcp/types";
import {
  GOOGLE_CALENDAR_REST_MCP_BRIDGE_ADAPTER,
  type GoogleCalendarRestMcpBridgeContext,
} from "../google-calendar-rest-mcp";
import {
  NANGO_TOOLS_MCP_BRIDGE_ADAPTER,
  type NangoToolsMcpBridgeContext,
} from "../nango-tools-mcp";
import { SLACK_REST_MCP_BRIDGE_ADAPTER, type SlackRestMcpBridgeContext } from "../slack-rest-mcp";

/**
 * The fixed tool set of a built-in bridge that runs instead of a connector's
 * hosted MCP server, or null when the connector's own server serves its tools.
 * Anything that lists a connector's tools outside a run (such as its tool
 * permissions) uses this, so it shows the tools agents actually call without
 * asking a hosted server the bridge never uses.
 */
export function fixedBridgeConnectorTools(
  url: string,
  connectionRef: McpServerConnectionRef | undefined,
): ReadonlyArray<{
  name: string;
  description?: string | undefined;
  annotations?: Readonly<Record<string, boolean>>;
  _meta?: Readonly<Record<string, unknown>>;
}> | null {
  if (isDataverseMcpConfig(url, connectionRef)) return DATAVERSE_WEB_API_TOOLS;
  if (isBusinessCentralApiConfig(url, connectionRef)) return BUSINESS_CENTRAL_API_TOOLS;
  if (isFinanceOperationsMcpConfig(url, connectionRef)) return FINANCE_OPERATIONS_ODATA_TOOLS;
  return null;
}

// The Agents SDK's debug namespaces can otherwise serialize complete model
// inputs/outputs and tool arguments/results. These getters read process.env on
// every log call, so keep the process-global guard permanently enabled rather
// than toggling it around concurrent turns.
process.env.OPENAI_AGENTS_DONT_LOG_MODEL_DATA = "1";

process.env.OPENAI_AGENTS_DONT_LOG_TOOL_DATA = "1";

/** What every built-in bridge adapter matches a configured MCP server on. */
export type BuiltInMcpBridgeConfig = {
  readonly url: string;
  readonly connectionRef?: McpServerConnectionRef;
};

export type BuiltInMcpBridgeContext = GmailRestMcpBridgeContext &
  GoogleCalendarRestMcpBridgeContext &
  SlackRestMcpBridgeContext &
  DataverseWebApiMcpBridgeContext &
  BusinessCentralApiMcpBridgeContext &
  FinanceOperationsODataMcpBridgeContext &
  DriveMcpBridgeContext &
  NangoToolsMcpBridgeContext;

export const BUILT_IN_MCP_BRIDGE_ADAPTERS: readonly LocalMcpBridgeAdapter<
  BuiltInMcpBridgeConfig,
  BuiltInMcpBridgeContext
>[] = Object.freeze([
  GMAIL_REST_MCP_BRIDGE_ADAPTER,
  GOOGLE_CALENDAR_REST_MCP_BRIDGE_ADAPTER,
  SLACK_REST_MCP_BRIDGE_ADAPTER,
  DATAVERSE_WEB_API_MCP_BRIDGE_ADAPTER,
  BUSINESS_CENTRAL_API_MCP_BRIDGE_ADAPTER,
  FINANCE_OPERATIONS_ODATA_MCP_BRIDGE_ADAPTER,
  DRIVE_MCP_BRIDGE_ADAPTER,
  NANGO_TOOLS_MCP_BRIDGE_ADAPTER,
]);

/**
 * The access a tool of a first-party bridge needs beyond the account's
 * recorded grants, or null when nothing is missing or the server is not such
 * a bridge. Never contacts the provider; the bridge still decides each call.
 */
export function mcpToolScopeNeed(
  config: BuiltInMcpBridgeConfig,
  toolName: string,
  grantedScopes: readonly string[],
): readonly string[] | null {
  return localMcpBridgeToolScopeNeed(BUILT_IN_MCP_BRIDGE_ADAPTERS, config, toolName, grantedScopes);
}
