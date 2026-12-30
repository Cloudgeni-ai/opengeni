// Claude Code starts this stdio process. The private socket is unique to
// this send; there is no HTTP listener on the network for MCP.
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { request } from "node:http";
import { interfaceTools } from "./protocol.ts";

const server = new Server({ name: "opengeni", version: "1.0.0" }, { capabilities: { tools: {} } });
server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: interfaceTools }));
server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
  const text = await new Promise<string>((resolve, reject) => {
    const req = request({ socketPath: process.argv[2], method: "POST", path: "/" }, (res) => {
      let data = "";
      res.setEncoding("utf8");
      res.on("data", (s) => {
        data += s;
      });
      res.on("error", reject);
      res.on("end", () =>
        res.statusCode === 200 ? resolve(data) : reject(new Error("Host unavailable")),
      );
    });
    req.on("error", reject);
    req.end(JSON.stringify(params));
  });
  return { content: [{ type: "text", text }] };
});
await server.connect(new StdioServerTransport());
