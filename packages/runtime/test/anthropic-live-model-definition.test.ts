import { expect, test } from "bun:test";
import { setTracingDisabled, type ModelRequest } from "@openai/agents";
import {
  claudeNativeModelProfile,
  configuredModels,
  withClaudeConnectionCatalog,
  type ResolvedModelProvider,
  type Settings,
} from "@opengeni/config";
import { testSettings } from "@opengeni/testing/settings";
import { AnthropicMessagesModel } from "../src/anthropic-messages";
import { buildAnthropicRequest } from "../src/anthropic-messages/request";
import { createAnthropicCompactionSizer } from "../src/anthropic-compaction";
import { resolveTurnModel } from "../src/model-provider-routing";

// A Claude model that no compiled profile knows. Everything the runtime needs
// for it comes from a live model definition in the deployment catalog.
setTracingDisabled(true);
const LIVE_ONLY = "claude-nova-9";
const definitions = {
  [`claude/${LIVE_ONLY}`]: {
    label: "Claude Nova 9",
    contextWindowTokens: 1_000_000,
    maxOutputTokens: 128_000,
    autoCompactTokenLimit: 600_000,
    reasoningEfforts: ["low", "medium", "high", "xhigh", "max"],
    defaultReasoningEffort: "high",
    claude: { prefixBoundThinking: true, progressUpdates: true, conversationSystemMessages: true },
  },
};
const provider: ResolvedModelProvider = {
  id: "claude",
  label: "Claude",
  kind: "api-key",
  api: "anthropic-messages",
  wireProfile: "openai",
  builtin: false,
  baseUrl: "https://api.anthropic.com/v1",
  apiKey: "test-key",
  credentialSource: { kind: "deployment", mechanism: "api_key" },
  billing: { upstreamPayer: "deployment", metering: "external" },
};

function catalog(withDefinitions: boolean): Settings {
  const settings = testSettings({
    claudeSubscriptionEnabled: true,
    ...(withDefinitions ? { resolvedModelDefinitionsJson: JSON.stringify(definitions) } : {}),
  });
  const models = [{ upstreamModelId: LIVE_ONLY }, { upstreamModelId: "claude-opus-5-5" }];
  return withClaudeConnectionCatalog(settings, {
    anthropic: { active: true, models },
    claude_subscription: { active: true, models },
  });
}

const configured = (settings: Settings, upstream: string) =>
  configuredModels(settings).find((model) => model.id === `organization-anthropic/${upstream}`)!;

// A mid-conversation system message after an assistant turn, with a tool.
const request = (effort?: string): ModelRequest => ({
  input: [
    { type: "message", role: "user", content: "Plan the migration" },
    {
      type: "message",
      role: "assistant",
      status: "completed",
      content: [{ type: "output_text", text: "Starting." }],
    },
    { type: "message", role: "system", content: "A background check finished." },
    { type: "message", role: "user", content: "Continue" },
  ] as ModelRequest["input"],
  systemInstructions: "Instructions",
  modelSettings: effort ? { reasoning: { effort: effort as never } } : {},
  tools: [
    {
      type: "function",
      name: "inspect",
      description: "Inspect",
      parameters: { type: "object", properties: {} },
      strict: false,
    },
  ],
  handoffs: [],
  outputType: "text",
  tracing: false,
});

async function send(model: AnthropicMessagesModel, req: ModelRequest) {
  let captured: { body: any; betas: string[] } | undefined;
  const fetch = (async (_url: string, init?: RequestInit) => {
    captured = {
      body: JSON.parse(String(init?.body)),
      betas: (new Headers(init?.headers).get("anthropic-beta") ?? "").split(",").filter(Boolean),
    };
    return Response.json({
      id: "msg_live",
      content: [{ type: "text", text: "Done" }],
      stop_reason: "end_turn",
      usage: { input_tokens: 1, output_tokens: 1 },
    });
  }) as typeof globalThis.fetch;
  const bound = new AnthropicMessagesModel(model.provider, model.model, fetch, model.profile);
  await bound.getResponse(req);
  return captured!;
}

test("a Claude model defined only in live config runs with its efforts, limits and wire features", async () => {
  const settings = catalog(true);
  const model = configured(settings, LIVE_ONLY);
  expect(model.label).toBe("Claude Nova 9");
  expect(model.contextWindowTokens).toBe(1_000_000);
  expect(model.autoCompactTokenLimit).toBe(600_000);
  expect(model.capabilities.reasoning).toMatchObject({
    efforts: ["low", "medium", "high", "xhigh", "max"],
    defaultEffort: "high",
  });
  // A deployment route to the same upstream model: the turn's model instance
  // carries the resolved profile, not a static lookup by id.
  const deployment = testSettings({
    resolvedModelDefinitionsJson: JSON.stringify(definitions),
    modelProvidersJson: JSON.stringify([
      {
        id: "direct",
        api: "anthropic-messages",
        baseUrl: "https://api.anthropic.com/v1",
        apiKey: "test-key",
        models: [{ id: `direct/${LIVE_ONLY}`, upstreamModelId: LIVE_ONLY }],
      },
    ]),
  });
  const turn = resolveTurnModel(deployment, `direct/${LIVE_ONLY}`)!;
  expect(turn.configured.label).toBe("Claude Nova 9");
  expect(turn.configured.claudeProfile).toEqual(model.claudeProfile);
  expect((turn.model as AnthropicMessagesModel).profile).toEqual(model.claudeProfile!);
  expect(claudeNativeModelProfile(LIVE_ONLY)).toBeUndefined();

  const live = new AnthropicMessagesModel(provider, LIVE_ONLY, undefined, model.claudeProfile);
  const sent = await send(live, request("xhigh"));
  expect(sent.body.model).toBe(LIVE_ONLY);
  expect(sent.body.thinking).toEqual({
    type: "adaptive",
    display: "summarized",
    block_binding: { prefix_mismatch_behavior: "drop_block" },
  });
  expect(sent.body.output_config).toMatchObject({ effort: "xhigh" });
  expect(sent.body.max_tokens).toBe(128_000);
  expect(sent.betas).toContain("context-1m-2025-08-07");
  expect(sent.betas).toContain("thinking-binding-controls-2026-08-01");
  // Mid-conversation system messages stay in `messages`.
  expect(sent.body.messages.map((message: any) => message.role)).toContain("system");

  // Compaction sizes against the same profile.
  const sizer = createAnthropicCompactionSizer(provider, LIVE_ONLY, model.claudeProfile);
  expect(typeof sizer).toBe("function");
});

test("without a live definition the same model runs with the generic profile", async () => {
  const settings = catalog(false);
  const model = configured(settings, LIVE_ONLY);
  expect(model.claudeProfile).toBeUndefined();
  expect(model.contextWindowTokens).toBe(200_000);
  // An organization's connected Claude account.
  const plain = new AnthropicMessagesModel(
    { ...provider, kind: "anthropic-organization" },
    LIVE_ONLY,
  );
  const sent = await send(plain, request("xhigh"));
  expect(sent.body.thinking).toBeUndefined();
  expect(sent.body.max_tokens).toBe(32_000);
  expect(sent.betas).not.toContain("context-1m-2025-08-07");
  expect(sent.betas).not.toContain("thinking-binding-controls-2026-08-01");
  expect(sent.body.messages.map((message: any) => message.role)).not.toContain("system");
});

test("a compiled model with no live override sends byte-identical requests", async () => {
  for (const withDefinitions of [false, true]) {
    const model = configured(catalog(withDefinitions), "claude-opus-5-5");
    // No definition names it: it keeps no resolved profile of its own.
    expect(model.claudeProfile).toBeUndefined();
  }
  const compiled = claudeNativeModelProfile("claude-opus-5-5")!;
  for (const effort of [undefined, "low", "max"]) {
    const req = request(effort);
    const implicit = JSON.stringify(buildAnthropicRequest(req, "claude-opus-5-5", provider, true));
    const explicit = JSON.stringify(
      buildAnthropicRequest(req, "claude-opus-5-5", provider, true, { profile: compiled }),
    );
    expect(explicit).toBe(implicit);
    const before = await send(new AnthropicMessagesModel(provider, "claude-opus-5-5"), req);
    const after = await send(
      new AnthropicMessagesModel(provider, "claude-opus-5-5", undefined, undefined),
      req,
    );
    expect(JSON.stringify(after)).toBe(JSON.stringify(before));
  }
});
