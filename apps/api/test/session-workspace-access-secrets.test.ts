import { expect, test } from "bun:test";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { AccessGrant } from "@opengeni/contracts";

import {
  createSessionAdminReach,
  registerSessionAdminAccessTools,
} from "../src/mcp/session-admin-access-tools";

/* A call the person confirmed with a secret reference runs with the secret's
   value in the reference's place, only in a field the action keeps as a
   credential, and with everything else exactly as confirmed. */

type Handler = (args: Record<string, unknown>) => Promise<CallToolResult>;

// Built from parts, so a tool that writes this file never looks it up.
const REFERENCE = `${"{".repeat(2)}secret:GitHub/token${"}".repeat(2)}`;
const grant = { accountId: crypto.randomUUID(), workspaceId: crypto.randomUUID() } as AccessGrant;

/** Whether a call runs, after the person confirmed `saved`. */
async function runs(saved: unknown, call: Record<string, unknown>): Promise<boolean> {
  let ran = 0;
  const real = createSessionAdminReach({
    db: {} as never,
    grant,
    sessionId: "chat-1",
    turnId: "turn-1",
    attemptId: "attempt-1",
    inWorkspaceOnly: true,
    access: {
      origin: "http://opengeni.test",
      dispatch: async () => {
        ran += 1;
        return Response.json({});
      },
    },
    authorize: async () => undefined,
  });
  const handlers = new Map<string, Handler>();
  registerSessionAdminAccessTools({
    server: {
      registerTool: (name: string, _config: unknown, handler: Handler) => {
        handlers.set(name, handler);
      },
    } as never,
    db: {} as never,
    grant,
    reach: {
      ...real,
      authority: async () => ({
        kind: "workspace_access",
        subjectId: "user:anna",
        canConfirm: true,
      }),
      confirmed: async (_subjectId, _toolName, matches) => matches(JSON.stringify(saved)),
    },
  });
  const result = await handlers.get("admin_action_call")!({
    pathParameters: {},
    query: {},
    ...call,
  });
  expect(ran === 1).toBe(result.isError !== true);
  return ran === 1;
}

const connection = (credential: unknown, more: object = {}) => ({
  id: "createConnection",
  body: { providerDomain: "github.com", kind: "api_key", credential, ...more },
});
const token = (value: string) => ({ headers: { authorization: value } });

test("the value stands where the confirmed call had its reference", async () => {
  const confirmed = connection(token(`Bearer ${REFERENCE}`));
  expect(await runs(confirmed, connection(token("Bearer s3cr3t")))).toBe(true);
  // The text around the reference is the confirmed one.
  expect(await runs(confirmed, connection(token("Basic s3cr3t")))).toBe(false);
  expect(
    await runs(
      connection(token(`${REFERENCE}@example.com`)),
      connection(token("s3cr3t@evil.test")),
    ),
  ).toBe(false);
  // Another field, another header or another action is another call.
  expect(
    await runs(confirmed, connection(token("Bearer s3cr3t"), { providerDomain: "evil.test" })),
  ).toBe(false);
  expect(
    await runs(confirmed, connection({ headers: { authorization: "Bearer s3cr3t", extra: "x" } })),
  ).toBe(false);
  expect(await runs(confirmed, { ...connection(token("Bearer s3cr3t")), id: "createApiKey" })).toBe(
    false,
  );
});

test("a value confirmed as written runs only as written", async () => {
  const confirmed = connection(token("Bearer plain"));
  expect(await runs(confirmed, connection(token("Bearer plain")))).toBe(true);
  expect(await runs(confirmed, connection(token("Bearer other")))).toBe(false);
});

test("outside a credential field a reference never stands for another value", async () => {
  const confirmed = connection(token(REFERENCE), { displayName: REFERENCE });
  expect(await runs(confirmed, connection(token("s3cr3t"), { displayName: REFERENCE }))).toBe(true);
  expect(await runs(confirmed, connection(token("s3cr3t"), { displayName: "anything" }))).toBe(
    false,
  );
});
