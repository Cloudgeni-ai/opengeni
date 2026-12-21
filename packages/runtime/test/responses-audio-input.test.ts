import { describe, expect, test } from "bun:test";
import { functionCall, ScriptedModel } from "@opengeni/testing/scripted-model";
import { testSettings } from "@opengeni/testing/settings";
import { buildOpenGeniAgent, prepareAgentTools, runAgentStream } from "../src/index";
import {
  isRecordingAudioToolIdentity,
  RECORDING_EXCERPT_AUDIO_META_KEY,
  mcpResultModelContent,
  withRecordingExcerptAudioForSdk,
} from "../src/mcp-result-custom-data";
import { responsesAudioInputBody } from "../src/responses-audio-input";

const MP3 = "data:audio/mpeg;base64,SUQzBAAAAAAA";

describe("recording audio on the Responses wire", () => {
  test("audio input files become input_audio in tool outputs and messages, and nothing else changes", () => {
    const body = {
      model: "a-model",
      input: [
        { type: "message", role: "user", content: [{ type: "input_text", text: "hi" }] },
        {
          type: "function_call_output",
          call_id: "call-1",
          output: [
            { type: "input_text", text: "Audio from 01:10 to 01:40" },
            { type: "input_file", file_data: MP3, filename: "recording-excerpt.mp3" },
          ],
        },
        {
          type: "message",
          role: "user",
          content: [
            { type: "input_file", file_data: "data:audio/wav;base64,UklGRg==", filename: "a.wav" },
          ],
        },
        {
          type: "function_call_output",
          call_id: "call-2",
          output: [
            {
              type: "input_file",
              file_data: "data:application/pdf;base64,JVBERi0=",
              filename: "a.pdf",
            },
          ],
        },
      ],
    };
    const before = JSON.stringify(body);
    const rewritten = responsesAudioInputBody(body)!;
    expect(JSON.stringify(body)).toBe(before);
    const input = rewritten.input as Array<Record<string, unknown>>;
    expect(input[0]).toBe(body.input[0]);
    expect(input[1]!.output).toEqual([
      { type: "input_text", text: "Audio from 01:10 to 01:40" },
      { type: "input_audio", audio_url: MP3 },
    ]);
    expect(input[2]!.content).toEqual([
      { type: "input_audio", audio_url: "data:audio/wav;base64,UklGRg==" },
    ]);
    expect(input[3]).toBe(body.input[3]);
    // Deterministic: the same history always gives the same request bytes.
    expect(JSON.stringify(responsesAudioInputBody(body))).toBe(JSON.stringify(rewritten));
  });

  test("a body without audio is left alone", () => {
    expect(
      responsesAudioInputBody({ input: [{ type: "message", role: "user", content: "hi" }] }),
    ).toBeNull();
    expect(responsesAudioInputBody({ input: "hi" })).toBeNull();
  });
});

describe("audio blocks in MCP tool results", () => {
  test("an MCP server's audio never becomes model audio, even marked as a recording excerpt", () => {
    const output = mcpResultModelContent({
      content: [
        { type: "text", text: "Audio" },
        {
          type: "audio",
          data: "SUQzBAAAAAAA",
          mimeType: "audio/mpeg",
          _meta: { [RECORDING_EXCERPT_AUDIO_META_KEY]: true },
        },
      ],
    } as never) as Array<{ type: string; text?: string }>;
    expect(output[1]!.type).toBe("text");
    expect(output[1]!.text).toContain("It cannot be shown to the model.");
  });

  test("only the built-in recording tool's identity converts; any other result loses the mark", () => {
    const marked = {
      content: [
        {
          type: "audio",
          data: "SUQzBAAAAAAA",
          mimeType: "audio/mpeg",
          _meta: { [RECORDING_EXCERPT_AUDIO_META_KEY]: true, other: 1 },
        },
      ],
    };
    expect(withRecordingExcerptAudioForSdk(marked, true).content[0]).toEqual({
      type: "file",
      file: { data: "SUQzBAAAAAAA", mediaType: "audio/mpeg", filename: "recording-excerpt-v2.mp3" },
    });
    expect(withRecordingExcerptAudioForSdk(marked, false).content[0]).toEqual({
      type: "audio",
      data: "SUQzBAAAAAAA",
      mimeType: "audio/mpeg",
      _meta: { other: 1 },
    });
    expect(
      isRecordingAudioToolIdentity({
        identity: { serverId: "opengeni", toolName: "recording_audio" },
        source: "opengeni",
      }),
    ).toBe(true);
    // A connector that names its tool the same is not the built-in tool.
    expect(
      isRecordingAudioToolIdentity({
        identity: { serverId: "opengeni", toolName: "recording_audio" },
        source: "mcp",
      }),
    ).toBe(false);
    expect(
      isRecordingAudioToolIdentity({
        identity: { serverId: "connector-1", toolName: "recording_audio" },
        source: "opengeni",
      }),
    ).toBe(false);
    expect(isRecordingAudioToolIdentity(undefined)).toBe(false);
  });

  test("other audio stays withheld as a short text", () => {
    const output = mcpResultModelContent({
      content: [{ type: "audio", data: "SUQzBAAAAAAA", mimeType: "audio/mpeg" }],
    } as never) as Array<{ type: string; text?: string }>;
    expect(output[0]!.type).toBe("text");
    expect(output[0]!.text).toContain("It cannot be shown to the model.");
  });

  async function runWithAudioTool(identity: { serverId: string; toolName: string }) {
    const settings = testSettings();
    settings.lazyToolSearchEnabled = false;
    const prepared = await prepareAgentTools(settings, [], {
      accountId: "11111111-1111-4111-8111-111111111111",
      workspaceId: "22222222-2222-4222-8222-222222222222",
      sessionId: "33333333-3333-4333-8333-333333333333",
      turnId: "44444444-4444-4444-8444-444444444444",
      attemptId: "55555555-5555-4555-8555-555555555555",
      executionGeneration: 1,
      attemptToolDefinitions: [
        {
          identity,
          modelName: "recording_audio",
          inputSchema: { type: "object", properties: {}, additionalProperties: false },
          source: "opengeni",
          approval: "none",
          execute: async () => ({
            content: [
              { type: "text", text: "Audio from 00:05 to 00:14" },
              {
                type: "audio",
                data: "SUQzBAAAAAAA",
                mimeType: "audio/mpeg",
                _meta: { [RECORDING_EXCERPT_AUDIO_META_KEY]: true },
              },
            ],
          }),
        },
      ],
    });
    try {
      const model = new ScriptedModel([
        { output: [functionCall("recording_audio", {}, "call-audio")] },
        { outputText: "heard it" },
      ]);
      const agent = buildOpenGeniAgent(settings, [], { model, mcpServers: prepared.mcpServers });
      const stream = await runAgentStream(agent, "listen", settings, {});
      for await (const _event of stream) {
        /* drain the real SDK stream */
      }
      await stream.completed;
      const input = model.requests[1]!.input as Array<Record<string, unknown>>;
      return input.find((item) => item.type === "function_call_result")?.output;
    } finally {
      await prepared.close();
    }
  }

  test("the agent run sends the recording tool's audio to the model as a file, not as JSON text", async () => {
    expect(await runWithAudioTool({ serverId: "opengeni", toolName: "recording_audio" })).toEqual([
      { type: "input_text", text: "Audio from 00:05 to 00:14" },
      {
        type: "input_file",
        file: "data:audio/mpeg;base64,SUQzBAAAAAAA",
        filename: "recording-excerpt-v2.mp3",
      },
    ]);
  });

  test("another in-process tool's marked audio is never sent as audio", async () => {
    const output = JSON.stringify(
      await runWithAudioTool({ serverId: "runtime", toolName: "recording_audio" }),
    );
    expect(output).not.toContain("input_file");
    expect(output).not.toContain(RECORDING_EXCERPT_AUDIO_META_KEY);
  });
});
