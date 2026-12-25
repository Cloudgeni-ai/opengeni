import { describe, expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { FIRST_PARTY_TOOL_ARGUMENT_REJECTED_META_KEY, type AccessGrant } from "@opengeni/contracts";
import { MissingPermissionRefusal, SessionAuthorizationDeniedError } from "@opengeni/core";
import {
  AgentCommandAuthorityError,
  SessionCommandIdempotencyError,
  SessionControlConflictError,
} from "@opengeni/db";
import { HTTPException } from "hono/http-exception";
import * as z4 from "zod/v4";

import { FirstPartyMcpServer } from "../src/mcp/database-tool-failure";
import { PolicyMcpServer } from "../src/mcp/policy-server";
import { ToolArgumentError, ToolRefusal, appToolErrorResult } from "../src/mcp/tool-refusal";

const grant: AccessGrant = {
  accountId: crypto.randomUUID(),
  workspaceId: crypto.randomUUID(),
  subjectId: "user:test",
  principalKind: "human_session",
  permissions: ["files:read", "files:upload"],
};

/** Errors a tool refuses a call with: recorded as `rejected`. */
const refusals: Record<string, () => Error> = {
  argument: () => new ToolArgumentError("Pass exactly one of path or artifactId."),
  badRequest: () => new HTTPException(400, { message: "sandbox artifact path must name a file" }),
  unprocessable: () => new HTTPException(422, { message: "sandbox artifact file is empty" }),
  wrappedBadRequest: () => {
    const cause = new HTTPException(400, { message: "The format is not valid" });
    return new Error(cause.message, { cause });
  },
  // An ID that names nothing, or no longer does.
  notFound: () => new HTTPException(404, { message: "Artifact not found" }),
  gone: () => new HTTPException(410, { message: "The upload expired" }),
  // The current state does not allow the call.
  goalAlreadyActive: () =>
    new ToolRefusal(
      "this session's goal is active at objective revision 2; use goal_update to revise it",
    ),
  noticesOff: () =>
    new ToolRefusal(
      "Bea hasn't allowed other people's agents to notify them in this workspace. They can turn it on in their inbox settings; until then, tell the person you work for instead.",
    ),
  // Typed refusals from the shared session code, also re-thrown under their message.
  operationKeyReused: () => new SessionCommandIdempotencyError(),
  goalRevisionChanged: () =>
    new SessionControlConflictError("goal objective revision changed: expected 1, current 2"),
  callerStale: () =>
    new AgentCommandAuthorityError("CALLER_STALE", "The calling turn is no longer current"),
  sessionDenied: () => new SessionAuthorizationDeniedError("not_found"),
  wrappedControlConflict: () => {
    const cause = new SessionControlConflictError();
    return new Error(cause.message, { cause });
  },
};

/** Errors that are failures and must keep counting as failures. */
const failures: Record<string, () => Error> = {
  unavailable: () => new HTTPException(503, { message: "object storage is not configured" }),
  // A conflict can also report an unknown outcome, so a bare 409 is not a refusal.
  conflict: () => new HTTPException(409, { message: "sandbox not available" }),
  forbidden: () => new MissingPermissionRefusal("files:upload"),
  internal: () => new Error("database connection lost"),
  bug: () => new TypeError("undefined is not an object (evaluating 'style.fontFamily')"),
  // A plain error that only shares a refusal's text is not a refusal.
  wrappedElsewhere: () =>
    new Error("The sandbox is not available", {
      cause: new HTTPException(404, { message: "sandbox missing" }),
    }),
};

const errors = { ...refusals, ...failures };

/** The same tool on a first-party server and on a plain SDK server. */
async function connect(server: McpServer) {
  server.registerTool(
    "sandbox_file_publish",
    {
      description: "Publish one file.",
      inputSchema: { path: z4.string().min(1).describe("The file.") },
    },
    async ({ path }) => {
      throw errors[path]!();
    },
  );
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "tool-refusal", version: "1" });
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  return client;
}

const servers = {
  // The catalog server.
  policy: () => new PolicyMcpServer(grant, crypto.randomUUID(), null),
  // The base every first-party surface is built on (also files and docs).
  base: () =>
    new FirstPartyMcpServer(
      { name: "opengeni-files", version: "1" },
      undefined,
      crypto.randomUUID(),
    ),
};

describe("first-party tool refusals", () => {
  test("an app tool's error is a refusal only when the app refused the call", () => {
    const marked = [
      "validation",
      "not_found",
      "forbidden",
      "quota_exceeded",
      "rate_limited",
      "conflict",
      "sql_error",
      "unavailable",
      "tool_failed",
    ].filter((code) => {
      const result = appToolErrorResult({ code, message: "No.", details: { a: 1 } });
      const { _meta, ...visible } = result as typeof result & { _meta?: Record<string, unknown> };
      const envelope = { error: { code, message: "No.", details: { a: 1 } } };
      expect(visible).toEqual({
        content: [{ type: "text", text: JSON.stringify(envelope, null, 2) }],
        structuredContent: envelope,
        isError: true,
      });
      return _meta?.[FIRST_PARTY_TOOL_ARGUMENT_REJECTED_META_KEY] === true;
    });
    expect(marked).toEqual([
      "validation",
      "not_found",
      "forbidden",
      "quota_exceeded",
      "rate_limited",
    ]);
    // Work that began before the refusal may have changed something.
    for (const details of [{ partialRebuild: true }, { outcomeUnknown: true }])
      expect(
        appToolErrorResult({ code: "validation", message: "No.", details }),
      ).not.toHaveProperty("_meta");
  });

  for (const [name, build] of Object.entries(servers)) {
    test(`are marked on the ${name} server, with exactly the error result the SDK would give`, async () => {
      const firstParty = await connect(build());
      const plain = await connect(new McpServer({ name: "plain", version: "1" }));
      const calls: Array<Record<string, unknown>> = [
        ...Object.keys(errors).map((path) => ({ path })),
        // The SDK's own refusal of arguments that do not match the schema.
        { path: 42 },
        {},
      ];
      const marked: string[] = [];
      for (const args of calls) {
        const call = { name: "sandbox_file_publish", arguments: args };
        const result = await firstParty.callTool(call);
        const { _meta, ...visible } = result;
        // What the caller sees does not change.
        expect(visible).toEqual(await plain.callTool(call));
        expect(result.isError).toBe(true);
        if (_meta?.[FIRST_PARTY_TOOL_ARGUMENT_REJECTED_META_KEY] === true) {
          marked.push(typeof args.path === "string" ? args.path : "schema");
        }
      }
      expect(marked).toEqual([...Object.keys(refusals), "schema", "schema"]);
      // A tool the server does not have is not a refusal of a call.
      const unknown = await firstParty.callTool({ name: "no_such_tool", arguments: {} });
      expect(unknown.isError).toBe(true);
      expect(unknown._meta).toBeUndefined();
    });
  }
});
