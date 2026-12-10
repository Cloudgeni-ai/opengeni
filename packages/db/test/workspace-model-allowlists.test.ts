import { afterEach, describe, expect, test } from "bun:test";
import {
  modelIdsAllowedByWorkspacePolicy,
  sessionModelAllowlists,
} from "../src/subscription-core-placement-world";
import { configurePolicyPredecessorResolver } from "../src/workspace-model-allowlists";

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
  test("exact lists and older query rows keep exact matching", async () => {
    configurePolicyPredecessorResolver(() => ["codex/gpt-6.1-sol"]);
    expect(sessionModelAllowlists(row(null, null))).toEqual({});
    expect(sessionModelAllowlists(row(false, false))).toEqual({});
    expect(sessionModelAllowlists({})).toEqual({});
    expect(
      await modelIdsAllowedByWorkspacePolicy(
        { ...narrowed, ...sessionModelAllowlists(row(false, null)) },
        models,
        providerIds,
      ),
    ).toEqual(["codex/gpt-6.1-sol"]);
  });

  test("a list that includes newer versions allows them through the catalog resolver", async () => {
    const policy = { ...narrowed, ...sessionModelAllowlists(row(true, null)) };
    // Without a resolver: exact, never wider.
    expect(await modelIdsAllowedByWorkspacePolicy(policy, models, providerIds)).toEqual([
      "codex/gpt-6.1-sol",
    ]);
    const asked: string[] = [];
    configurePolicyPredecessorResolver((modelId) => {
      asked.push(modelId);
      return modelId === "codex/gpt-6.2-sol" ? ["codex/gpt-6.1-sol"] : [];
    });
    expect(await modelIdsAllowedByWorkspacePolicy(policy, models, providerIds)).toEqual([
      "codex/gpt-6.1-sol",
      "codex/gpt-6.2-sol",
    ]);
    // Listed models never consult the catalog.
    expect([...asked].sort()).toEqual(["codex/gpt-6-astra", "codex/gpt-6.2-sol"]);
    // A failing catalog read leaves the list exact.
    configurePolicyPredecessorResolver(() => {
      throw new Error("catalog unavailable");
    });
    expect(await modelIdsAllowedByWorkspacePolicy(policy, models, providerIds)).toEqual([
      "codex/gpt-6.1-sol",
    ]);
  });

  test("a workspace's exact list stays exact under an organization that includes newer", async () => {
    configurePolicyPredecessorResolver((modelId) =>
      modelId === "codex/gpt-6.2-sol" ? ["codex/gpt-6.1-sol"] : [],
    );
    const policy = {
      ...narrowed,
      ...sessionModelAllowlists({
        ...row(true, false),
        workspace_allowed_models: ["codex/gpt-6.1-sol"],
      }),
    };
    expect(await modelIdsAllowedByWorkspacePolicy(policy, models, providerIds)).toEqual([
      "codex/gpt-6.1-sol",
    ]);
  });
});
