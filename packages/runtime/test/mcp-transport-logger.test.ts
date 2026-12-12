import { expect, spyOn, test } from "bun:test";
import { createMcpTransportLogger } from "../src/mcp-transport-logger";

test("SDK teardown warnings remain distinct from connection failures without exposing diagnostics", () => {
  const warnings: unknown[][] = [];
  const warn = spyOn(console, "warn").mockImplementation((...args) => {
    warnings.push(args);
  });
  const logger = createMcpTransportLogger("test-server", (_error, code, serverId) => ({
    code,
    serverId,
  }));
  const secret = "secret-provider-diagnostic";
  try {
    logger.warn("Failed to terminate MCP session:", new Error(`HTTP 405 ${secret}`));
    logger.warn("Failed to close discarded MCP client:", new Error(secret));
    logger.error(`Error initializing MCP server: ${secret}`, new Error(secret));
    expect(warnings).toEqual([
      ["[mcp] cleanup operation failed", { code: "mcp_cleanup_failed", serverId: "test-server" }],
      ["[mcp] cleanup operation failed", { code: "mcp_cleanup_failed", serverId: "test-server" }],
      [
        "[mcp] transport operation failed",
        { code: "mcp_transport_failed", serverId: "test-server" },
      ],
    ]);
    expect(JSON.stringify(warnings)).not.toContain(secret);
    expect(logger.dontLogToolData).toBe(true);
  } finally {
    warn.mockRestore();
  }
});

test("after the owner's cancellation a transport error is not logged as a transport failure", () => {
  const warnings: unknown[][] = [];
  const infos: unknown[][] = [];
  const warn = spyOn(console, "warn").mockImplementation((...args) => {
    warnings.push(args);
  });
  const info = spyOn(console, "info").mockImplementation((...args) => {
    infos.push(args);
  });
  let cancelled = false;
  const logger = createMcpTransportLogger(
    "test-server",
    (_error, code, serverId) => ({ code, serverId }),
    () => cancelled,
  );
  try {
    logger.error("Error POSTing to endpoint:", new Error("aborted"));
    cancelled = true;
    logger.error("Error POSTing to endpoint:", new Error("aborted"));
    // Cleanup failures keep their own label either way.
    logger.warn("Failed to close MCP transport:", new Error("closed"));
    expect(warnings).toEqual([
      [
        "[mcp] transport operation failed",
        { code: "mcp_transport_failed", serverId: "test-server" },
      ],
      ["[mcp] cleanup operation failed", { code: "mcp_cleanup_failed", serverId: "test-server" }],
    ]);
    expect(infos).toEqual([
      ["[mcp] transport operation ended by cancellation", { serverId: "test-server" }],
    ]);
  } finally {
    warn.mockRestore();
    info.mockRestore();
  }
});
