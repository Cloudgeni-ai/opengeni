import type { Settings } from "@opengeni/config";
import type { CapabilityCatalogItem } from "@opengeni/contracts";
import { errorMessage } from "@opengeni/contracts/values";
import { pinnedFetch } from "@opengeni/network";
import { HTTPException } from "hono/http-exception";
import { legacyMcpClientError, withMcpStreamableHttpClient } from "../mcp-streamable-http-client";

const mcpCapabilityProbeTimeoutMs = 15000;

export function authDeferredMcpConnectivity(): Record<string, unknown> {
  return {
    mcpConnectivity: {
      status: "auth_deferred",
      checkedAt: new Date().toISOString(),
    },
  };
}

export type McpCapabilityProbeInput = {
  id: string;
  name: string;
  url: string;
  timeoutMs: number;
  headers?: Record<string, string>;
  settings?: Settings;
};

export type McpCapabilityProbeResult = {
  toolCount: number;
  /** The server's `initialize` Implementation (serverInfo), when the probe saw it. */
  serverInfo?: unknown;
};

export type McpCapabilityProbe = (
  input: McpCapabilityProbeInput,
) => Promise<McpCapabilityProbeResult>;

export async function validateMcpCapabilityConnection(
  item: CapabilityCatalogItem,
  probe: McpCapabilityProbe = probeStreamableHttpMcpServer,
  headers?: Record<string, string>,
  settings?: Settings,
  onServerInfo?: (serverInfo: unknown) => void,
  /** What didn't happen when the server can't be reached, for the message. */
  refused = "could not be enabled",
): Promise<Record<string, unknown>> {
  if (item.kind !== "mcp") {
    return {};
  }
  if (!item.endpointUrl || !item.runtime.mcpServerId) {
    throw new HTTPException(422, {
      message: "MCP capabilities need a remote streamable HTTP endpoint before they can be enabled",
    });
  }
  try {
    const result = await probe({
      id: item.runtime.mcpServerId,
      name: item.name,
      url: item.endpointUrl,
      timeoutMs: mcpCapabilityProbeTimeoutMs,
      ...(headers ? { headers } : {}),
      ...(settings ? { settings } : {}),
    });
    if (result.serverInfo !== undefined) onServerInfo?.(result.serverInfo);
    return {
      mcpConnectivity: {
        status: "ok",
        checkedAt: new Date().toISOString(),
        toolCount: result.toolCount,
      },
    };
  } catch (error) {
    throw new HTTPException(422, {
      message: `MCP capability "${item.name}" ${refused} because ${mcpProbeErrorMessage(error, item.endpointUrl)}`,
    });
  }
}

async function probeStreamableHttpMcpServer(
  input: McpCapabilityProbeInput,
): Promise<McpCapabilityProbeResult> {
  const settings = input.settings;
  if (!settings) throw new Error("Network policy is unavailable for MCP validation");
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), input.timeoutMs);
  try {
    return await withMcpStreamableHttpClient(
      {
        url: input.url,
        clientName: "opengeni-capability-probe",
        clientVersion: "0.1.0",
        timeoutMs: input.timeoutMs,
        requestInit: {
          signal: controller.signal,
          ...(input.headers ? { headers: input.headers } : {}),
        },
        fetch: (url, init) =>
          pinnedFetch(url, init, settings, {
            label: "MCP capability probe",
            requireHttpsOutsideLocalTest: true,
          }),
      },
      async (client) => {
        const tools = await client
          .listTools(undefined, {
            timeout: input.timeoutMs,
            maxTotalTimeout: input.timeoutMs,
          })
          .catch((error: unknown) => {
            throw legacyMcpClientError(error);
          });
        return { toolCount: tools.tools.length, serverInfo: client.getServerVersion() };
      },
    );
  } finally {
    clearTimeout(timeout);
  }
}

function mcpProbeErrorMessage(error: unknown, endpointUrl: string): string {
  const message = errorMessage(error);
  const normalized = message.replace(/\s+/g, " ").trim();
  const endpoint = safeEndpointLabel(endpointUrl);
  if (
    /404|405|not found|unexpected token|not valid json|invalid json|failed to parse|streamable http error|unable to connect|fetch failed|econnrefused|enotfound|timeout|aborted/i.test(
      normalized,
    )
  ) {
    return `the workspace could not reach a valid Streamable HTTP MCP server at ${endpoint}. Check the endpoint URL or choose a different catalog entry.`;
  }
  return `the workspace could not initialize ${endpoint}. Check the endpoint configuration or try again.`;
}

function safeEndpointLabel(endpointUrl: string): string {
  try {
    return new URL(endpointUrl).hostname || "the configured endpoint";
  } catch {
    return "the configured endpoint";
  }
}
