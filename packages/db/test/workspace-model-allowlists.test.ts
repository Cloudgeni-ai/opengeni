import { afterEach, describe, expect, test } from "bun:test";
import {
  modelIdsAllowedByWorkspacePolicy,
  sessionModelAllowlists,
} from "../src/subscription-core-placement-world";
import {
  configurePolicyPredecessorResolver,
  resolvePolicyPredecessors,
} from "../src/workspace-model-allowlists";

// Subscription placement and failover read the policy layers from SQL and
// check each list with its own newer-version switch, through the process's
// catalog resolver.

const models = [
  { id: "codex/gpt-6.1-sol", provider: "codex" },
  { id: "codex/gpt-6.2-sol", provider: "codex" },
  { id: "codex/gpt-6-astra", provider: "codex" },
];
const providerIds = () => ["codex-subscription"];
const row = (organization: boolean | null, workspace: boolean | null) => ({
  organization_allowed_models: ["codex/gpt-6.1-sol"],
  organization_include_newer_models: organization,
  workspace_allowed_models: null,
  workspace_include_newer_models: workspace,
});
const narrowed = { allowedProviders: null, allowedModels: ["codex/gpt-6.1-sol"] };

afterEach(() => configurePolicyPredecessorResolver(undefined));

describe("subscription placement model lists", () => {
  test("exact lists and older query rows keep exact matching", () => {
    expect(sessionModelAllowlists(row(null, null))).toEqual({});
    expect(sessionModelAllowlists(row(false, false))).toEqual({});
    expect(sessionModelAllowlists({})).toEqual({});
    const predecessors = new Map([["codex/gpt-6.2-sol", ["codex/gpt-6.1-sol"]]]);
    expect(
      modelIdsAllowedByWorkspacePolicy(
        { ...narrowed, ...sessionModelAllowlists(row(false, null)) },
        models,
        providerIds,
        predecessors,
      ),
    ).toEqual(["codex/gpt-6.1-sol"]);
  });

  test("a list that includes newer versions allows them through predecessors read beforehand", async () => {
    const policy = { ...narrowed, ...sessionModelAllowlists(row(true, null)) };
    // Without a resolver nothing is read: exact, never wider.
    const none = await resolvePolicyPredecessors(models.map((model) => model.id));
    expect(none.size).toBe(0);
    expect(modelIdsAllowedByWorkspacePolicy(policy, models, providerIds, none)).toEqual([
      "codex/gpt-6.1-sol",
    ]);
    configurePolicyPredecessorResolver(async (modelId) =>
      modelId === "codex/gpt-6.2-sol" ? ["codex/gpt-6.1-sol"] : [],
    );
    const read = await resolvePolicyPredecessors(models.map((model) => model.id));
    expect([...read]).toEqual([["codex/gpt-6.2-sol", ["codex/gpt-6.1-sol"]]]);
    expect(modelIdsAllowedByWorkspacePolicy(policy, models, providerIds, read)).toEqual([
      "codex/gpt-6.1-sol",
      "codex/gpt-6.2-sol",
    ]);
    // A failing catalog read leaves the list exact.
    configurePolicyPredecessorResolver(() => {
      throw new Error("catalog unavailable");
    });
    const failed = await resolvePolicyPredecessors(models.map((model) => model.id));
    expect(modelIdsAllowedByWorkspacePolicy(policy, models, providerIds, failed)).toEqual([
      "codex/gpt-6.1-sol",
    ]);
  });

  test("a workspace's exact list stays exact under an organization that includes newer", () => {
    const policy = {
      ...narrowed,
      ...sessionModelAllowlists({
        ...row(true, false),
        workspace_allowed_models: ["codex/gpt-6.1-sol"],
      }),
    };
    const predecessors = new Map([["codex/gpt-6.2-sol", ["codex/gpt-6.1-sol"]]]);
    expect(modelIdsAllowedByWorkspacePolicy(policy, models, providerIds, predecessors)).toEqual([
      "codex/gpt-6.1-sol",
    ]);
  });
});
