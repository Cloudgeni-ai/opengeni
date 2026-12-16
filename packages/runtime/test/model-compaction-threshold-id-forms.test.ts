import { describe, expect, test } from "bun:test";
import { modelCompactionThresholdsPatchForEveryIdForm } from "@opengeni/contracts";
import {
  configuredModels,
  getSettings,
  settingsWithResolvedModelContext,
  withClaudeConnectionCatalog,
  workspaceModelCompactionPolicy,
} from "@opengeni/config";
import { CompactionNeededError, contextRobustnessFilterForSettings } from "../src";

// A Claude subscription model is listed by both the organization's and the
// workspace's model list, so the same model has more than one product id.
const base = getSettings({ OPENGENI_ENV: "test", OPENGENI_CLAUDE_SUBSCRIPTION_ENABLED: "true" });
const haikuList = { claude_subscription: { models: [{ upstreamModelId: "claude-haiku-5-5" }] } };
const catalog = withClaudeConnectionCatalog(
  withClaudeConnectionCatalog(base, haikuList, "organization"),
  haikuList,
  "workspace",
);
const organizationForm = "organization-claude-subscription/claude-haiku-5-5";
const workspaceForm = "workspace-claude-subscription/claude-haiku-5-5";
const canonicalForm = "claude/claude-haiku-5-5";
const haiku = configuredModels(catalog).find((model) => model.id === organizationForm)!;

// Earlier work in the conversation. An automatic checkpoint is taken only when
// the history it can replace is at least the summary budget (at most 20k), so
// a turn this large has enough new history for the limit alone to decide.
const earlierWork = `Build log:\n${"x".repeat(96_000)}`;

/** Whether a request whose provider-reported size is `signalTokens` asks for a checkpoint. */
async function compactsAt(workspaceSettings: unknown, signalTokens: number): Promise<boolean> {
  const settings = settingsWithResolvedModelContext(catalog, haiku, workspaceSettings);
  let reported: { revision: number; totalTokens: number } | null = null;
  const guard = contextRobustnessFilterForSettings(settings, {
    throwOnCompactionNeeded: true,
    contextCompactionSignal: () => reported,
  });
  const input = [
    { type: "message", role: "user", content: earlierWork },
    { type: "message", role: "user", content: "keep going" },
  ];
  await guard({ modelData: { input: input as never, instructions: "" }, agent: {} as never });
  reported = { revision: 1, totalTokens: signalTokens };
  const outcome = await guard({
    modelData: {
      input: [
        ...input,
        {
          type: "message",
          role: "assistant",
          status: "completed",
          content: [{ type: "output_text", text: "Working on it." }],
        },
      ] as never,
      instructions: "",
    },
    agent: {} as never,
  }).catch((error: unknown) => error);
  if (outcome instanceof CompactionNeededError) return true;
  if (outcome instanceof Error) throw outcome;
  return false;
}

describe("a model's compaction preference under another id of the same model", () => {
  test("the model's own default applies without a preference", async () => {
    expect(haiku.autoCompactTokenLimit).toBe(95_000);
    expect(await compactsAt({}, 99_000)).toBe(true);
  });

  test.each([workspaceForm, canonicalForm, organizationForm])(
    "a workspace preference saved under %s reaches the turn's compaction decision",
    async (savedUnder) => {
      const workspace = { modelCompactionThresholds: { [savedUnder]: 200_000 } };
      expect(workspaceModelCompactionPolicy(catalog, haiku, workspace).effectiveTokens).toBe(
        200_000,
      );
      expect(await compactsAt(workspace, 99_000)).toBe(false);
      expect(await compactsAt(workspace, 200_000)).toBe(true);
    },
  );

  test("an organization preference under another id applies too", () => {
    const organization = { modelCompactionThresholds: { [workspaceForm]: 150_000 } };
    expect(
      settingsWithResolvedModelContext(catalog, haiku, {}, organization)
        .contextAutoCompactThresholdTokens,
    ).toBe(150_000);
  });

  test("two ids of one model with different values: the lower one wins", () => {
    const workspace = {
      modelCompactionThresholds: { [workspaceForm]: 200_000, [canonicalForm]: 120_000 },
    };
    expect(workspaceModelCompactionPolicy(catalog, haiku, workspace).effectiveTokens).toBe(120_000);
  });

  test("other models keep exact-id preferences", () => {
    const workspace = { modelCompactionThresholds: { "other/claude-haiku-5-5": 200_000 } };
    expect(workspaceModelCompactionPolicy(catalog, haiku, workspace).overrideTokens).toBeNull();
  });

  test("a write sets or resets every id of the model, so one key stays", () => {
    expect(modelCompactionThresholdsPatchForEveryIdForm({ [workspaceForm]: 200_000 })).toEqual({
      [workspaceForm]: 200_000,
      [canonicalForm]: null,
      [organizationForm]: null,
    });
    expect(modelCompactionThresholdsPatchForEveryIdForm({ [canonicalForm]: null })).toEqual({
      [canonicalForm]: null,
      [workspaceForm]: null,
      [organizationForm]: null,
    });
    expect(modelCompactionThresholdsPatchForEveryIdForm({ "other/model": 50_000 })).toEqual({
      "other/model": 50_000,
    });
  });
});
