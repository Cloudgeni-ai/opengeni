/**
 * The tool boundary that hides saved secret values (docs/secrets.md, "Secret
 * values in tool output"): results, errors, the hosted patch editor, attempt
 * tool definitions (model and Codemode callers), the oversized-result store's
 * copy, and the one exemption, `secret_get`. Every value here is fake.
 */
import { describe, expect, test } from "bun:test";
import { RunContext, tool, type Tool } from "@openai/agents";
import type { AttemptToolDefinition, AttemptToolExecutionContext } from "@opengeni/codemode";
import { parseSecretReference, type ResolvedSecretValue } from "@opengeni/contracts";
import {
  SecretOutputRedactor,
  SecretRedactionKey,
  secretRedactionEntriesFor,
} from "@opengeni/vaults";
import { z } from "zod";
import {
  installModelToolResultStore,
  type ModelToolResultStore,
} from "../src/model-tool-result-store";
import {
  installToolOutputSecretRedaction,
  redactingAttemptToolDefinitions,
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
    redactError: async (error) => {
      if (error instanceof Error) redactor.redactError(error);
    },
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

  test("redacts attempt tool definitions for model and Codemode callers", async () => {
    const { redaction } = createRedaction();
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
    const context = {
      operationId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      caller: { kind: "codemode", subjectId: "codemode:test" },
    } as AttemptToolExecutionContext;
    expect(await wrapped!.execute({}, context)).toEqual({
      content: [{ type: "text", text: `value ${MARKER}` }],
      structuredContent: { nested: { value: MARKER } },
    });
    expect(JSON.stringify(await exempt!.execute({}, context))).toContain(VALUE);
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
