import { defineConfig } from "tsup";

// @opengeni/runtime has sixteen public entry points:
//   .             -> the full agent loop
//   ./sandbox     -> the API-safe sandbox leaf
//   ./skill-library -> immutable bundled skill metadata
//   ./mcp-list-repair -> drops a malformed tool instead of its server's whole list
//   ./mcp-network -> the credential-bearing MCP network leaf
//   ./mcp-sent-credentials -> takes what a tool server was sent out of its answers
//   ./calling-workspace -> the EU-only calling-workspace header leaf
//   ./model-call  -> stateless single model calls (no tools, no agent loop)
//   ./bedrock     -> Amazon Bedrock signing, attribution and model discovery
//   ./aws-ses     -> Amazon SES (SESv2) email delivery signed with the AWS credential chain
//   ./gmail-rest-mcp -> the bounded API-safe Gmail transport adapter
//   ./google-calendar-rest-mcp -> the bounded API-safe Google Calendar transport adapter
//   ./github-rest-mcp -> the bounded dual-authority GitHub REST transport adapter
//   ./slack-rest-mcp -> the bounded personal Slack REST transport adapter
//   ./workspace-tool-gateway -> the canonical API-facing gateway preparation seam
//   ./web-search  -> provider-agnostic web search and page fetch adapters
//
// The runtime ships `src/` as well as `dist/` because the bundled skill library
// is data, not compiled JS; index.ts resolves it from src when running from dist.
export default defineConfig({
  entry: {
    index: "src/index.ts",
    "sandbox/index": "src/sandbox/index.ts",
    "skill-library": "src/skill-library.ts",
    "mcp-list-repair": "src/mcp-list-repair.ts",
    "mcp-network": "src/mcp-network.ts",
    "mcp/sent-credentials": "src/mcp/sent-credentials.ts",
    "calling-workspace": "src/calling-workspace.ts",
    "model-call": "src/model-call.ts",
    bedrock: "src/bedrock.ts",
    "aws-ses": "src/aws-ses.ts",
    "gmail-rest-mcp": "src/gmail-rest-mcp.ts",
    "google-calendar-rest-mcp": "src/google-calendar-rest-mcp.ts",
    "github-rest-mcp": "src/github-rest-mcp.ts",
    "slack-rest-mcp": "src/slack-rest-mcp.ts",
    "workspace-tool-gateway": "src/workspace-tool-gateway.ts",
    "web-search/index": "src/web-search/index.ts",
    // Not a public entry point: modal-sdk-loader requires it on first use.
    "modal-sdk": "src/modal-sdk.ts",
  },
  format: ["esm"],
  target: "es2022",
  dts: true,
  sourcemap: true,
  clean: true,
  external: [
    /^@opengeni\//,
    /^bun:/,
    /^@modelcontextprotocol\/sdk(?:$|\/)/,
    /^debug$/,
    /^openai(?:$|\/)/,
    /^ws$/,
    /^\.\/modal-sdk\.js$/,
  ],
  // The Modal wrapper is loaded with a literal require, also under Node.
  banner: {
    js: 'import { createRequire } from "node:module"; const require = createRequire(import.meta.url);',
  },
  // The OpenAI Agents packages require Zod 4 as a peer. Bundle that complete
  // implementation boundary so an embedding host can use another Zod major
  // without changing Agents' runtime schema identity underneath it.
  noExternal: [/^@openai\/agents(?:$|\/|-)/, /^zod(?:$|\/)/],
});
