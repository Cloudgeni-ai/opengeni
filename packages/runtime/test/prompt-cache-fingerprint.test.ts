import { describe, expect, test } from "bun:test";
import type { PromptCacheRequestFingerprint } from "@opengeni/contracts";
import { SUMMARY_PREFIX } from "../src/compaction/constants";
import {
  observePromptCacheRequestBody,
  promptCacheRequestFingerprint,
  withPromptCacheFingerprintObserver,
} from "../src/prompt-cache-fingerprint";
import { ReplayableJsonBody, requestBodyText } from "../src/replayable-json-body";

const responsesBody = {
  model: "gpt-test",
  instructions: "You are a helpful agent.",
  tools: [{ type: "function", name: "lookup", parameters: { type: "object" } }],
  input: [
    { role: "user", content: "Hello" },
    { role: "assistant", content: "Hi" },
    { role: "user", content: "Next" },
  ],
};

async function observed(body: unknown): Promise<PromptCacheRequestFingerprint | null | undefined> {
  let seen: Promise<PromptCacheRequestFingerprint | null> | undefined;
  withPromptCacheFingerprintObserver(
    (fingerprint) => {
      seen = fingerprint;
    },
    () => observePromptCacheRequestBody(body),
  );
  return seen ? await seen : undefined;
}

describe("observePromptCacheRequestBody", () => {
  test("fingerprints a JSON text body", async () => {
    expect(await observed(JSON.stringify(responsesBody))).toEqual(
      promptCacheRequestFingerprint(responsesBody),
    );
  });

  test("fingerprints the replayable stream OpenAI-family clients send, without consuming it", async () => {
    const stream = new ReplayableJsonBody(responsesBody).createStream();
    const fingerprint = await observed(stream);
    expect(fingerprint).not.toBeNull();
    expect(fingerprint).toEqual(await observed(JSON.stringify(responsesBody)));
    expect(fingerprint?.items).toBe(3);
    expect(JSON.parse(await requestBodyText(stream))).toEqual(responsesBody);
  });

  test("ignores bodies it cannot read", async () => {
    expect(await observed(new ReadableStream())).toBeUndefined();
    expect(await observed(undefined)).toBeUndefined();
  });
});

describe("compaction summary", () => {
  const summary = (text: string) => `${SUMMARY_PREFIX}\n${text}`;

  test("the latest summary is recorded on every wire, and only the summary", () => {
    const claude = (text: string) => ({
      system: [{ type: "text", text: "Agent." }],
      messages: [
        {
          role: "user",
          content: [
            { type: "text", text: "Context." },
            { type: "text", text },
          ],
        },
        { role: "assistant", content: [{ type: "text", text: "Ok." }] },
        { role: "user", content: [{ type: "text", text: "Next" }] },
      ],
    });
    const responses = (content: unknown) => ({
      instructions: "Agent.",
      input: [
        { role: "user", content: "Context." },
        { role: "user", content },
        { role: "user", content: "Next" },
      ],
    });
    const bodies = [
      [claude(summary("one")), claude(summary("two"))],
      [responses(summary("one")), responses(summary("two"))],
      [
        responses([{ type: "input_text", text: summary("one") }]),
        responses([{ type: "input_text", text: summary("two") }]),
      ],
      [
        { input: [{ type: "compaction", encrypted_content: "one" }] },
        { input: [{ type: "compaction", encrypted_content: "two" }] },
      ],
    ];
    for (const [first, second] of bodies) {
      const one = promptCacheRequestFingerprint(first)?.summary;
      expect(one).toMatch(/^[0-9a-f]{16}$/);
      expect(promptCacheRequestFingerprint(second)?.summary).not.toBe(one);
      expect(promptCacheRequestFingerprint(first)?.summary).toBe(one);
    }
    expect(promptCacheRequestFingerprint(claude("Not a summary."))?.summary).toBeUndefined();
    expect(promptCacheRequestFingerprint(responsesBody)).not.toHaveProperty("summary");
  });
});
