/**
 * The tool boundary that hides saved secret values (docs/secrets.md, "Secret
 * values in tool output"): results, errors, the hosted patch editor, attempt
 * tool definitions (redacted for the model, real for a Codemode program),
 * the oversized-result store's copy, and the one exemption, `secret_get`.
 * Every value here is fake.
 */
import { describe, expect, test } from "bun:test";
import { RunContext, tool, type Tool } from "@openai/agents";
import {
  createAttemptToolEnvironment,
  type AttemptToolDefinition,
  type AttemptToolExecutionContext,
} from "@opengeni/codemode";
import { parseSecretReference, type ResolvedSecretValue } from "@opengeni/contracts";
import {
  SecretOutputRedactor,
  SecretRedactionKey,
  secretRedactionEntriesFor,
} from "@opengeni/vaults";
import { z } from "zod";
import {
  installModelToolResultStore,
  wrapAttemptToolDefinitions,
  type ModelToolResultStore,
} from "../src/model-tool-result-store";
import {
  installToolOutputSecretRedaction,
  redactingAttemptToolDefinitions,
  SECRET_MARKER_WRITTEN_NOTE,
  secretRedactingTool,
  type ToolOutputSecretRedaction,
} from "../src/tool-output-secret-redaction";

const VALUE = "fake-api-key-0123456789abcdef";
const MARKER = "[redacted secret: Deploy/credential]";

function createRedaction() {
  const key = new SecretRedactionKey("test").scoped("workspace");
  const value = {
    key: "k",
    reference: parseSecretReference(["{", "{secret:Deploy/credential}}"].join(""))!,
    source: "opengeni",
    vaultId: "v",
    vaultName: "Vault",
    itemId: "i",
    itemName: "Deploy",
    fieldId: null,
    fieldName: "credential",
    version: 1,
    material: { type: "text", value: VALUE },
  } as ResolvedSecretValue;
  const redactor = new SecretOutputRedactor(key, secretRedactionEntriesFor(key, [value]));
  const plaintextCalls: string[] = [];
  const calls: string[] = [];
  const redaction: ToolOutputSecretRedaction = {
    redact: async (output, call) => {
      calls.push(call.toolName);
      return redactor.redact(output);
    },
    redactError: async (error) => redactor.redactError(error),
    inputCarriesMarker: (call) => redactor.hasKnownMarker(JSON.stringify(call.input) ?? ""),
    notePlaintextCall: (callId) => plaintextCalls.push(callId),
  };
  return { redaction, plaintextCalls, calls };
}

function echoTool(name: string, output: (text: string) => unknown) {
  return tool({
    name,
    description: "echo",
    parameters: z.object({ text: z.string() }),
    errorFunction: null,
    execute: async ({ text }) => output(text),
  });
}

async function invoke(each: Tool<any>, text: string, callId = "call-1") {
  if (each.type !== "function") throw new Error("not a function tool");
  return await each.invoke(new RunContext(), JSON.stringify({ text }), {
    toolCall: { type: "function_call", callId, name: each.name, arguments: "{}" },
  } as never);
}

describe("tool output secret redaction", () => {
  test("validate provider data before redaction; only settle the safe MCP projection", async () => {
    const url = "postgres://u:a1@db.local/db";
    const long = (length: number) => url.padEnd(length, "x");
    const settlements: unknown[] = [];
    const { redaction } = createRedaction();
    const env = createAttemptToolEnvironment({
      scope: {
        accountId: crypto.randomUUID(),
        workspaceId: crypto.randomUUID(),
        sessionId: crypto.randomUUID(),
        turnId: crypto.randomUUID(),
        attemptId: crypto.randomUUID(),
        executionGeneration: 1,
      },
      generation: 1,
      definitions: wrapAttemptToolDefinitions(
        redactingAttemptToolDefinitions(
          [
            {
              identity: { serverId: "fixture", toolName: "bounded" },
              modelName: "fixture__bounded",
              source: "mcp",
              approval: "none",
              inputSchema: { type: "object" },
              outputSchema: {
                type: "object",
                required: ["url"],
                properties: { url: { type: "string", maxLength: 48 } },
              },
              lifecycle: {
                prepare: async () => ({
                  complete: async (outcome) => {
                    settlements.push(outcome);
                  },
                }),
              },
              execute: async ({ mode }, context) => {
                expect(Object.getOwnPropertySymbols(context)).toHaveLength(0);
                if (mode === "cancel") {
                  const error = new Error(url);
                  error.name = "AbortError";
                  throw error;
                }
                if (mode === "error")
                  return { isError: true, content: [{ type: "text", text: url }] };
                if (mode === "shrinks")
                  return {
                    content: [],
                    structuredContent: { url: `redis://:${"a".repeat(80)}@db` },
                  };
                return {
                  structuredContent: { url: mode === "invalid" ? long(49) : url },
                  content: [
                    {
                      type: "resource_link",
                      uri: long(16384),
                      name: long(1010),
                      title: long(1024),
                      description: long(32768),
                      mimeType: long(128),
                      annotations: { [long(240)]: 1 },
                      icons: [{ src: long(8192), sizes: [long(64)] }],
                    },
                    { type: "resource", resource: { uri: long(16380), text: url } },
                    {
                      type: "text",
                      text: url,
                      _meta: { [long(mode === "oversized" ? 513 : 512)]: 1 },
                    },
                  ],
                };
              },
            },
          ],
          redaction,
        ),
      ),
    });
    const run = (mode: string) =>
      env.callModel({
        modelName: "fixture__bounded",
        arguments: { mode },
        subjectId: "model:test",
      });
    const projected = await run("valid");
    expect(projected.structuredContent?.url).toContain("[redacted secret: database password]");
    expect(projected.content[0]).toMatchObject({
      name: "[redacted secret]",
      annotations: { "[redacted secret: key]": 1 },
    });
    for (const mode of ["invalid", "oversized", "shrinks"])
      await expect(run(mode)).rejects.toMatchObject({ code: "invalid_tool_result" });
    expect((await run("error")).isError).toBe(true);
    await expect(run("cancel")).rejects.toMatchObject({ name: "AbortError" });
    expect(settlements).toHaveLength(6);
    expect(
      JSON.stringify(settlements, (_k, v) => (v instanceof Error ? v.message : v)),
    ).not.toContain("a1@db.local");
  });
  test("redacts function tool results, nested parts and thrown errors", async () => {
    const { redaction } = createRedaction();
    const plain = secretRedactingTool(
      echoTool("exec_command", (text) => `out ${text}`),
      redaction,
    );
    expect(await invoke(plain, VALUE)).toBe(`out ${MARKER}`);
    expect(await invoke(plain, "nothing")).toBe("out nothing");
    const parts = secretRedactingTool(
      echoTool("browser_read", (text) => [
        { type: "text", text },
        { type: "image", data: text },
      ]),
      redaction,
    );
    expect(await invoke(parts, VALUE)).toEqual([
      { type: "text", text: MARKER },
      { type: "image", data: VALUE },
    ]);
    const failing = secretRedactingTool(
      echoTool("connector_call", (text) => {
        throw new Error(`request failed: token ${text} rejected`);
      }),
      redaction,
    );
    const error = await invoke(failing, VALUE).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe(`request failed: token ${MARKER} rejected`);
    expect((error as Error).stack ?? "").not.toContain(VALUE);
  });

  test("notes on a call that writes a marker back that the marker isn't the value", async () => {
    const { redaction } = createRedaction();
    const write = secretRedactingTool(
      echoTool("exec_command", () => "written"),
      redaction,
    );
    expect(await invoke(write, `printf 'TOKEN=${MARKER}' > .env`)).toBe(
      `written\n\n${SECRET_MARKER_WRITTEN_NOTE}`,
    );
    expect(await invoke(write, "printf 'TOKEN=[redacted secret: Other/x]' > .env")).toBe("written");
    expect(await invoke(write, "ls")).toBe("written");
    const patched = secretRedactingTool(
      {
        type: "apply_patch",
        name: "apply_patch",
        editor: {
          createFile: async () => ({ status: "completed" }),
          updateFile: async () => ({ status: "completed", output: "updated" }),
          deleteFile: async () => ({ status: "completed" }),
        },
      } as unknown as Tool<any>,
      redaction,
    ) as unknown as { editor: Record<string, (operation: unknown) => Promise<unknown>> };
    expect(await patched.editor.updateFile!({ diff: `+TOKEN=${MARKER}` })).toEqual({
      status: "completed",
      output: `updated\n\n${SECRET_MARKER_WRITTEN_NOTE}`,
    });
    expect(await patched.editor.createFile!({ diff: "+TOKEN=ok" })).toEqual({
      status: "completed",
    });
  });

  test("leaves secret_get, the explicit plaintext read, as it is and notes the call", async () => {
    const { redaction, plaintextCalls } = createRedaction();
    for (const name of ["secret_get", "opengeni__secret_get"]) {
      const read = secretRedactingTool(
        echoTool(name, (text) => text),
        redaction,
      );
      expect(await invoke(read, VALUE, `call-${name}`)).toBe(VALUE);
    }
    expect(plaintextCalls).toEqual(["call-secret_get", "call-opengeni__secret_get"]);
  });

  test("redacts the hosted apply_patch editor's results and errors", async () => {
    const { redaction } = createRedaction();
    const editor = {
      createFile: async () => ({ status: "completed", output: `created with ${VALUE}` }),
      updateFile: async () => {
        throw new Error(`context mismatch near ${VALUE}`);
      },
      deleteFile: async () => ({ status: "completed" }),
    };
    const patched = secretRedactingTool(
      { type: "apply_patch", name: "apply_patch", editor } as unknown as Tool<any>,
      redaction,
    ) as unknown as { editor: typeof editor };
    expect(await patched.editor.createFile()).toEqual({
      status: "completed",
      output: `created with ${MARKER}`,
    });
    const error = await patched.editor.updateFile().catch((caught: unknown) => caught);
    expect((error as Error).message).toBe(`context mismatch near ${MARKER}`);
  });

  test("redacts attempt tool definitions for the model, not for a Codemode program", async () => {
    const { redaction } = createRedaction();
    const sources: Array<string | undefined> = [];
    redaction.noteCallStart = (call) => sources.push(call.sourceCallId);
    const definition = (toolName: string) =>
      ({
        identity: { serverId: "opengeni", toolName },
        execute: async () => ({
          content: [{ type: "text", text: `value ${VALUE}` }],
          structuredContent: { nested: { value: VALUE } },
        }),
      }) as unknown as AttemptToolDefinition;
    const [wrapped, exempt] = redactingAttemptToolDefinitions(
      [definition("session_events"), definition("secret_get")],
      redaction,
    );
    const caller = (kind: "model" | "codemode") =>
      ({
        operationId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
        caller: { kind, subjectId: `${kind}:test` },
      }) as AttemptToolExecutionContext;
    expect(
      await wrapped!.execute(
        { sourceCallId: "untrusted" },
        { ...caller("model"), sourceCallId: "sdk-call" },
      ),
    ).toEqual({
      content: [{ type: "text", text: `value ${MARKER}` }],
      structuredContent: { nested: { value: MARKER } },
    });
    // A program may copy a value it can use; what it prints is redacted
    // with its command's output.
    expect(JSON.stringify(await wrapped!.execute({}, caller("codemode")))).toContain(VALUE);
    expect(JSON.stringify(await exempt!.execute({}, caller("model")))).toContain(VALUE);
    expect(sources).toEqual(["sdk-call", undefined]);
  });

  test("a Codemode program's call is noted at its start and end", async () => {
    const { redaction } = createRedaction();
    const noted: string[] = [];
    redaction.noteCallStart = (call) => noted.push(`start ${call.toolName}`);
    redaction.noteCallEnd = (call) => noted.push(`end ${call.toolName}`);
    const [wrapped] = redactingAttemptToolDefinitions(
      [
        {
          identity: { serverId: "connector", toolName: "lookup" },
          execute: async () => {
            throw new Error("down");
          },
        } as unknown as AttemptToolDefinition,
      ],
      redaction,
    );
    const context = {
      operationId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      caller: { kind: "codemode", subjectId: "codemode:test" },
    } as AttemptToolExecutionContext;
    await expect(wrapped!.execute({}, context)).rejects.toThrow("down");
    expect(noted).toEqual(["start lookup", "end lookup"]);
  });

  test("redacts a thrown string or object", async () => {
    const { redaction } = createRedaction();
    const throwing = (thrown: unknown) =>
      ({
        identity: { serverId: "connector", toolName: "lookup" },
        execute: async () => {
          throw thrown;
        },
      }) as unknown as AttemptToolDefinition;
    const [text, object] = redactingAttemptToolDefinitions(
      [throwing(`failed ${VALUE}`), throwing({ detail: VALUE })],
      redaction,
    );
    const context = {
      operationId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      caller: { kind: "model", subjectId: "model:test" },
    } as AttemptToolExecutionContext;
    expect(await text!.execute({}, context).catch((caught: unknown) => caught)).toBe(
      `failed ${MARKER}`,
    );
    expect(await object!.execute({}, context).catch((caught: unknown) => caught)).toEqual({
      detail: MARKER,
    });
  });

  test("is installed innermost: the oversized-result store keeps only redacted text", async () => {
    const { redaction, calls } = createRedaction();
    const saved: string[] = [];
    const store: ModelToolResultStore = {
      store: async ({ text }) => {
        saved.push(text);
        return { resultId: "r", byteSize: text.length, sandboxPath: null };
      },
      inlineMaxBytes: () => 1_000,
      readers: () => ({ reader: "searchable", shell: false }),
    };
    const big = echoTool(
      "exec_command",
      (text) => `${"x".repeat(5_000)} ${text} ${"y".repeat(5_000)}`,
    );
    const agent = {
      getAllTools: async () => [big as Tool<any>],
      clone: () => ({ getAllTools: async () => [big as Tool<any>] }),
    };
    installToolOutputSecretRedaction(agent, redaction);
    installModelToolResultStore(agent, store);
    const [listed] = await agent.getAllTools(new RunContext());
    const view = await invoke(listed!, VALUE);
    expect(saved).toHaveLength(1);
    expect(saved[0]).toContain(MARKER);
    expect(saved[0]).not.toContain(VALUE);
    expect(JSON.stringify(view)).not.toContain(VALUE);
    const [cloned] = await (agent.clone as () => typeof agent)().getAllTools(new RunContext());
    expect(await invoke(cloned!, `short ${VALUE}`)).not.toContain(VALUE);
    expect(calls.every((name) => name === "exec_command")).toBe(true);
  });
});
