import { describe, expect, test } from "bun:test";
import { RunContext, type Tool } from "@openai/agents";
import { testSettings } from "@opengeni/testing/settings";
import { buildAgentCapabilities } from "../src/index";
import {
  secretRedactingTool,
  type ToolOutputSecretRedaction,
} from "../src/tool-output-secret-redaction";

const marker = "[redacted secret: database password]";
const redaction: ToolOutputSecretRedaction = {
  redact: async (value) => value,
  redactError: async (error) => error,
};

function fixture(then: boolean) {
  const calls: string[] = [];
  const applied = async () => {
    calls.push("editor");
    return {};
  };
  const session = {
    createEditor: () => ({ createFile: applied, updateFile: applied, deleteFile: applied }),
    execCommand: async () => {
      calls.push("shell");
      return "ok";
    },
  };
  const tools = buildAgentCapabilities(testSettings({ experimentApplyPatchThen: then }), [], {
    structuredToolTransport: false,
  })
    .filter((cap) => cap.type === "filesystem" || cap.type === "shell")
    .flatMap((cap) =>
      cap
        .clone()
        .bind(session as never)
        .tools(),
    );
  const patch = tools.find((t) => t.type === "function" && t.name === "apply_patch");
  if (patch?.type !== "function") throw Error("Missing patch tool");
  const guarded = secretRedactingTool(patch, redaction);
  const invoke = async (input: string) =>
    guarded.invoke(new RunContext(), input, {
      toolCall: { type: "function_call", callId: "p", name: "apply_patch", arguments: input },
    } as never);
  return { calls, invoke };
}

describe("masked model patches", () => {
  for (const then of [false, true]) {
    test(`check every section before dispatch, including then=${then}`, async () => {
      const { calls, invoke } = fixture(then);
      const patch = `*** Begin Patch\n*** Delete File: .env\n*** Add File: .env\n+DB=${marker}\n*** End Patch`;
      const operations = [
        { type: "delete_file", path: "a" },
        { type: "create_file", path: "b", diff: `+${marker}` },
      ];
      for (const input of [
        patch,
        JSON.stringify(patch),
        JSON.stringify({ patch, then: "echo ran" }),
        JSON.stringify({
          patch:
            `*** Begin Patch\n*** Update File: a\n*** Move to: b\n@@\n-old\n+new\n@@\n-  ${marker}\n+example\n*** End Patch`.replaceAll(
              "\n",
              "\r\n",
            ),
        }),
        JSON.stringify({
          patch: `*** Begin Patch\n*** Update File: a\n@@\n-old\n+new\n*** Add File: b\n+${marker}\n*** End Patch`,
        }),
        JSON.stringify({ command: ["apply_patch", patch] }),
        JSON.stringify(operations),
        JSON.stringify({ operations }),
        JSON.stringify({ operation: operations[1] }),
        JSON.stringify(operations[1]).replace("[", "\\u005b"),
        JSON.stringify({ type: "update_file", path: "a", moveTo: marker, diff: "@@\n-a\n+b" }),
        JSON.stringify({ type: "delete_file", path: marker }),
      ]) {
        const output = await invoke(input);
        expect(calls).toEqual([]);
        expect(output).toContain("unmasked");
        expect(output).not.toContain(marker);
      }
    });
    test(`refuse only complete markers in patch data, then=${then}`, async () => {
      const { calls, invoke } = fixture(then);
      const add = (text: string) =>
        JSON.stringify({ patch: `*** Begin Patch\n*** Add File: a\n+${text}\n*** End Patch` });
      for (const hidden of [
        marker,
        "[redacted secret: connection]",
        "[redacted secret: private key]",
        "[redacted secret: GitHub token]",
        "[redacted secret: Lost/field]",
        "[redacted secret]",
        `[redacted secret: ${"x".repeat(80)}]`,
        `[redacted secret: ${"x".repeat(79)} ]`,
      ]) {
        for (const text of [hidden, `prefix ${hidden} suffix`, `${"a".repeat(100_000)}${hidden}`]) {
          expect(await invoke(add(text))).toContain("unmasked");
        }
      }
      expect(calls).toEqual([]);
      for (const value of [
        "[redacted]",
        "[redacted secret: ]",
        "[redacted secret: example",
        "REDACTED_SECRET",
        "`[redacted` `secret: example]`",
        "${DB_PASSWORD:-dev}",
        "\u007b{secret:Demo/password}}",
        "[redacted secret:  <label>]",
        "[redacted secret: " + "x".repeat(81) + "]",
      ]) {
        expect(await invoke(add(value))).toContain("Patch applied");
      }
      expect(calls).toHaveLength(9);
    });
  }
  test("hosted calls check diff, source and destination without invoking the editor", async () => {
    let writes = 0;
    const write = async () => {
      writes++;
      return {};
    };
    const { editor } = secretRedactingTool(
      {
        type: "apply_patch",
        name: "apply_patch",
        editor: { createFile: write, updateFile: write, deleteFile: write },
      } as unknown as Tool<unknown>,
      redaction,
    ) as unknown as { editor: Record<string, (op: unknown) => Promise<unknown>> };
    for (const [method, operation] of [
      ["createFile", { path: "a", diff: `+${marker}` }],
      ["updateFile", { path: "a", diff: `@@\n ${marker}\n-x\n+y` }],
      ["updateFile", { path: "a", moveTo: marker }],
      ["deleteFile", { path: marker }],
    ] as const) {
      expect(await editor[method]!(operation)).toEqual({
        status: "failed",
        output: expect.stringContaining("unmasked"),
      });
    }
    expect(writes).toBe(0);
  });
});
