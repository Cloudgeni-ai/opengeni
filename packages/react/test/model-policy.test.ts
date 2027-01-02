import { describe, expect, test } from "bun:test";
import {
  DirectModelProvider,
  directModelProviderOfProviderId,
  type ClientModelResidencyV1,
} from "@opengeni/contracts";
import type { WorkspaceModelCatalogModel } from "@opengeni/sdk";

import {
  advancedSourceSummary,
  billingClassForModel,
  coerceReasoningEffortForModel,
  compactModelPill,
  connectedSubscriptionProvider,
  effortOptionsForModel,
  groupPickerRowsByBillingClass,
  payerSummaryForModel,
  modelUsesCredits,
  projectClientModelRows,
  projectPickerRows,
  requiredPlanHint,
} from "../src/model-policy";
import { createOpenGeniText } from "../src/messages/runtime";
import { modelPickerMenuView } from "../src/model-picker-model";

const englishText = createOpenGeniText();

function catalogModel(
  overrides: Partial<WorkspaceModelCatalogModel> & Pick<WorkspaceModelCatalogModel, "id" | "label">,
): WorkspaceModelCatalogModel {
  return {
    provider: "openai",
    providerLabel: "OpenAI",
    api: "responses",
    credentialReadiness: {
      status: "ready",
      reason: null,
      basis: "configuration",
      checkedAt: null,
    },
    policyAllowed: true,
    availability: {
      status: "available",
      selectable: true,
      reason: null,
      checkedAt: null,
    },
    ...overrides,
  };
}

describe("model-policy", () => {
  test("treats rows without readiness or availability as ready and selectable", () => {
    const rows = projectPickerRows(englishText, [
      { id: "gpt-5.6-sol" } as unknown as WorkspaceModelCatalogModel,
      catalogModel({
        id: "blocked",
        label: "Blocked",
        credentialReadiness: {
          status: "not_ready",
          reason: "missing_credential",
          basis: "configuration",
          checkedAt: null,
        },
      }),
    ]);
    expect(rows.map((row) => [row.id, row.selectable, row.unavailableReason])).toEqual([
      ["gpt-5.6-sol", true, null],
    ]);
  });
  test("shows promotional coverage and general credit requirements in model rows", () => {
    const models = (["promotional", "general", "unavailable"] as const).map((creditFunding) =>
      catalogModel({ id: creditFunding, label: creditFunding, cost: "credits", creditFunding }),
    );
    expect(projectPickerRows(englishText, models).map((row) => row.fundingHint)).toEqual([
      "Free credits",
      "Uses credits",
      "Not covered by your credits",
    ]);
  });
  test("names the plan an own subscription waits for, and keeps it selectable", () => {
    const team = { key: "team", label: "Team", monthlyPriceMicros: 30_000_000 };
    const rows = projectPickerRows(englishText, [
      catalogModel({
        id: "codex/gpt-6-astra",
        label: "GPT-6 Astra",
        cost: "subscription",
        requiredPlan: team,
      }),
      catalogModel({ id: "codex/gpt-6-luna", label: "GPT-6 Luna", cost: "subscription" }),
    ]);
    expect(rows.map((row) => [row.id, row.selectable, row.fundingHint ?? null])).toEqual([
      ["codex/gpt-6-astra", true, "Needs Team"],
      ["codex/gpt-6-luna", true, null],
    ]);
    expect(requiredPlanHint(englishText, rows[0]!.catalog)).toBe("Needs Team");
    expect(requiredPlanHint(englishText, rows[1]!.catalog)).toBe(null);
  });
  test("purchase-free rows and plan hints keep eligibility without naming a paid plan", () => {
    const model = catalogModel({
      id: "codex/gpt-6-astra",
      label: "Astra",
      cost: "subscription",
      requiredPlan: { key: "pro", label: "Pro", monthlyPriceMicros: 20_000_000 },
    });
    const options = { showPurchasePrompts: false };
    expect(requiredPlanHint(englishText, model, options)).toBe(
      "Not available on your current plan",
    );
    expect(projectPickerRows(englishText, [model], options)[0]).toMatchObject({
      selectable: true,
      fundingHint: "Not available on your current plan",
    });
    expect(requiredPlanHint(englishText, model)).toBe("Needs Pro");
  });
  test.each([
    {
      name: "free-only with blocked paid",
      paid: false,
      codex: true,
      free: true,
      codexOnly: false,
      first: "Codex",
    },
    {
      name: "selectable paid",
      paid: true,
      codex: true,
      free: true,
      codexOnly: false,
      first: "Models",
    },
    {
      name: "no usable Codex",
      paid: false,
      codex: false,
      free: true,
      codexOnly: false,
      first: "Models",
    },
    {
      name: "no selectable Opengeni",
      paid: false,
      codex: true,
      free: false,
      codexOnly: false,
      first: "Models",
    },
    {
      name: "Codex-only session",
      paid: false,
      codex: true,
      free: false,
      codexOnly: true,
      first: "Codex",
    },
    {
      name: "Codex-only without usable Codex",
      paid: false,
      codex: false,
      free: false,
      codexOnly: true,
      first: "Models",
    },
  ])("conditionally promotes the UI group: $name", ({ paid, codex, free, codexOnly, first }) => {
    const rows = projectPickerRows(englishText, [
      catalogModel({ id: "free", label: "Free", source: "opengeni", cost: "free" }),
      catalogModel({ id: "paid", label: "Paid", source: "opengeni", cost: "credits" }),
      catalogModel({ id: "codex/test", label: "Codex", source: "codex", cost: "subscription" }),
    ]).map((row, index) => ({
      ...row,
      selectable: [free, paid, codex][index]!,
      unavailableReason: [free, paid, codex][index] ? null : "Blocked by workspace policy",
    }));
    const snapshot = structuredClone(rows);
    const groups = groupPickerRowsByBillingClass(englishText, rows, { codexOnly });
    expect(groups[0]?.label).toBe(first);
    expect(groups.flatMap((group) => group.rows)).toHaveLength(3);
    expect(groups.flatMap((group) => group.rows).find((row) => row.id === "paid")).toEqual(rows[1]);
    expect(rows).toEqual(snapshot);
    expect(groupPickerRowsByBillingClass(englishText, rows.slice(0, 2))[0]?.label).toBe("Models");
  });

  test("unknown legacy cost is not treated as free", () => {
    const rows = projectPickerRows(englishText, [
      catalogModel({ id: "legacy", label: "Legacy", source: "opengeni" }),
      catalogModel({ id: "codex/test", label: "Codex", source: "codex" }),
    ]);
    expect(groupPickerRowsByBillingClass(englishText, rows).map((group) => group.label)).toEqual([
      "Models",
      "Codex",
    ]);
  });

  test("credit notices follow cost policy rather than the Opengeni group", () => {
    for (const cost of ["free", "credits", "workspace", "organization", "subscription"] as const) {
      const model = catalogModel({
        id: "model",
        label: "Model",
        cost,
        billing: { upstreamPayer: "deployment", metering: "opengeni_credits" },
      });
      expect(modelUsesCredits(model)).toBe(cost === "credits");
    }
    expect(modelUsesCredits(undefined)).toBe(false);
    expect(
      modelUsesCredits(
        catalogModel({
          id: "legacy",
          label: "Legacy",
          billing: { upstreamPayer: "deployment", metering: "external" },
        }),
      ),
    ).toBe(false);
    expect(
      modelUsesCredits(
        catalogModel({
          id: "legacy",
          label: "Legacy",
          billing: { upstreamPayer: "deployment", metering: "opengeni_credits" },
        }),
      ),
    ).toBe(true);
  });
  test("omits deployment models that have no credential", () => {
    const model = catalogModel({
      id: "openrouter/starter:free",
      label: "Starter",
      cost: "free",
      billing: { upstreamPayer: "deployment", metering: "external" },
      credentialReadiness: {
        status: "not_ready",
        reason: "missing_credential",
        basis: "configuration",
        checkedAt: null,
      },
      availability: {
        status: "unavailable",
        selectable: false,
        reason: "missing_credential",
        checkedAt: null,
      },
    });
    expect(projectPickerRows(englishText, [model])).toEqual([]);
  });
  test("labels organization API keys like workspace ones, without connection scope", () => {
    const model = catalogModel({
      id: "organization-openrouter/openai/gpt-org",
      label: "Org GPT",
      provider: "organization-openrouter",
      providerLabel: "Organization OpenRouter",
      credentialSource: { kind: "organization_connection", mechanism: "api_key" },
      billing: { upstreamPayer: "organization", metering: "external" },
      cost: "organization",
    });
    expect(billingClassForModel(model)).toBe("organization_byok");
    expect(projectPickerRows(englishText, [model])[0]?.billingClassLabel).toBe("API keys");
    expect(payerSummaryForModel(englishText, model)).toBe(
      "Billed to the organization OpenRouter account",
    );
    expect(payerSummaryForModel(englishText, { ...model, cost: undefined })).toBe(
      "Billed to the organization OpenRouter account",
    );
    expect(payerSummaryForModel(englishText, { ...model, provider: "organization-gateway" })).toBe(
      "Billed to the organization Vercel account",
    );
  });
  test("omits disconnected subscription and workspace Gateway rails", () => {
    const rows = projectPickerRows(englishText, [
      catalogModel({ id: "managed", label: "Managed", source: "opengeni" }),
      catalogModel({
        id: "codex/gpt-5.6-sol",
        label: "Codex",
        source: "codex",
        credentialReadiness: {
          status: "not_ready",
          reason: "needs_reauth",
          basis: "connection",
          checkedAt: null,
        },
      }),
      catalogModel({
        id: "workspace-gateway/deepseek-v4-flash-0731",
        label: "DeepSeek",
        source: "workspace_gateway",
        credentialReadiness: {
          status: "not_ready",
          reason: "needs_reauth",
          basis: "connection",
          checkedAt: null,
        },
      }),
    ]);
    expect(rows.map((row) => row.id)).toEqual(["managed"]);
  });

  test("labels a connected workspace Gateway as a workspace provider", () => {
    const rows = projectPickerRows(englishText, [
      catalogModel({
        id: "workspace-gateway/kimi-k3",
        label: "Kimi K3",
        provider: "workspace-gateway",
        source: "workspace_gateway",
        cost: "workspace",
      }),
    ]);
    expect(rows[0]).toMatchObject({
      billingClass: "byok",
      billingClassLabel: "API keys",
    });
    expect(payerSummaryForModel(englishText, rows[0]!.catalog)).toBe(
      "Billed to the workspace Vercel account",
    );
  });

  test("keeps workspace OpenRouter billing separate from deployment OpenRouter", () => {
    const workspaceModel = catalogModel({
      id: "workspace-openrouter/anthropic/claude-sonnet-4.6",
      label: "Claude Sonnet 4.6",
      provider: "workspace-openrouter",
      providerLabel: "Workspace OpenRouter",
      source: "openrouter",
      cost: "workspace",
      credentialSource: { kind: "workspace_connection", mechanism: "api_key" },
    });
    const deploymentModel = catalogModel({
      id: "openrouter/anthropic/claude-sonnet-4.6:free",
      label: "Claude Sonnet 4.6 Free",
      provider: "openrouter",
      providerLabel: "OpenRouter",
      source: "openrouter",
      cost: "free",
      billing: { upstreamPayer: "deployment", metering: "external" },
    });

    expect(billingClassForModel(workspaceModel)).toBe("byok");
    expect(payerSummaryForModel(englishText, workspaceModel)).toBe(
      "Billed to the workspace OpenRouter account",
    );
    expect(advancedSourceSummary(englishText, workspaceModel)).toBe(
      "Workspace OpenRouter connection",
    );
    expect(billingClassForModel(deploymentModel)).toBe("opengeni_credits");
    expect(payerSummaryForModel(englishText, deploymentModel)).toBe("Free in this deployment");
  });

  test("bills every kind of workspace direct model connection to the workspace", () => {
    const providerIds = [
      "workspace-openai-c1",
      "workspace-azure-openai-c2",
      "workspace-compatible-c3",
    ];
    // The picker inlines these prefixes; every direct provider kind must be covered.
    expect(providerIds.map((id) => directModelProviderOfProviderId(id)).sort()).toEqual(
      [...DirectModelProvider.options].sort(),
    );
    for (const provider of providerIds) {
      const model = catalogModel({ id: `${provider}/some-model`, label: "Some model", provider });
      expect(billingClassForModel(model)).toBe("byok");
    }
  });

  test("names the subscription of catalog models, which carry no credential source", () => {
    const subscription = { upstreamPayer: "connected_subscription", metering: "external" } as const;
    const claude = catalogModel({
      id: "organization-claude-subscription/claude-opus-5-5",
      label: "Claude Opus 5.5",
      provider: "organization-claude-subscription",
      providerLabel: "Claude subscription",
      cost: "subscription",
      billing: subscription,
    });
    const supergrok = catalogModel({
      id: "supergrok/grok-4.7",
      label: "Grok 4.7",
      provider: "supergrok",
      providerLabel: "SuperGrok",
      source: "supergrok",
      cost: "subscription",
      billing: subscription,
    });
    const codex = catalogModel({
      id: "codex/gpt-6-astra",
      label: "GPT-6 Astra",
      provider: "codex",
      providerLabel: "Codex",
      source: "codex",
      cost: "subscription",
      billing: subscription,
    });
    expect(connectedSubscriptionProvider(claude)).toBe("claude");
    expect(connectedSubscriptionProvider(supergrok)).toBe("xai");
    expect(connectedSubscriptionProvider(codex)).toBe("codex");
    expect(payerSummaryForModel(englishText, claude)).toBe(
      "Claude subscription · external billing",
    );
    expect(payerSummaryForModel(englishText, { ...claude, cost: undefined })).toBe(
      "Claude subscription · external billing",
    );
    expect(advancedSourceSummary(englishText, claude)).toBe("Connected Claude subscription");
    expect(advancedSourceSummary(englishText, codex)).toBe("Connected Codex subscription");
  });

  test("keeps workspace and organization Opper billing separate from deployment Opper", () => {
    const workspaceModel = catalogModel({
      id: "workspace-opper/aws/claude-sonnet-4-6-eu",
      label: "Claude Sonnet 4.6 (EU)",
      provider: "workspace-opper",
      providerLabel: "Your Opper",
      cost: "workspace",
      credentialSource: { kind: "workspace_connection", mechanism: "api_key" },
    });
    const organizationModel = catalogModel({
      id: "organization-opper/aws/claude-sonnet-4-6-eu",
      label: "Claude Sonnet 4.6 (EU)",
      provider: "organization-opper",
      providerLabel: "Organization Opper",
      credentialSource: { kind: "organization_connection", mechanism: "api_key" },
      billing: { upstreamPayer: "organization", metering: "external" },
      cost: "organization",
    });
    const deploymentModel = catalogModel({
      id: "opper/vertexai/gemini-3.8-flash-eu",
      label: "Gemini 3.8 Flash (EU)",
      provider: "opper",
      providerLabel: "Opper",
      cost: "credits",
      billing: { upstreamPayer: "deployment", metering: "opengeni_credits" },
    });

    expect(billingClassForModel(workspaceModel)).toBe("byok");
    expect(payerSummaryForModel(englishText, workspaceModel)).toBe(
      "Billed to the workspace Opper account",
    );
    expect(advancedSourceSummary(englishText, workspaceModel)).toBe("Workspace Opper connection");
    expect(billingClassForModel({ ...workspaceModel, cost: undefined })).toBe("byok");
    expect(billingClassForModel(organizationModel)).toBe("organization_byok");
    expect(billingClassForModel({ ...organizationModel, cost: undefined })).toBe(
      "organization_byok",
    );
    expect(payerSummaryForModel(englishText, organizationModel)).toBe(
      "Billed to the organization Opper account",
    );
    expect(billingClassForModel(deploymentModel)).toBe("opengeni_credits");
  });

  test("groups an anonymous deployment route under Opengeni without assuming free access", () => {
    const model = catalogModel({
      id: "opencode/x-preview-f-free",
      label: "OpenCode Ox Alpha",
      billing: { upstreamPayer: "deployment", metering: "external" },
    });
    expect(billingClassForModel(model)).toBe("opengeni_credits");
    expect(projectPickerRows(englishText, [model])[0]).toMatchObject({
      billingClass: "opengeni_credits",
      billingClassLabel: "Models",
    });
    expect(advancedSourceSummary(englishText, model)).toBe("Deployment-provided connection");
    expect(payerSummaryForModel(englishText, model)).toBe("Opengeni · no model credits");
  });

  test("uses deployment cost before upstream settlement in the payer summary", () => {
    const externallySettled = {
      billing: { upstreamPayer: "deployment", metering: "external" },
      source: "openrouter",
    } as const;

    expect(
      payerSummaryForModel(
        englishText,
        catalogModel({
          id: "openrouter/model:free",
          label: "OpenRouter model",
          ...externallySettled,
          cost: "free",
        }),
      ),
    ).toBe("Free in this deployment");
    expect(
      payerSummaryForModel(
        englishText,
        catalogModel({
          id: "openrouter/model:free",
          label: "OpenRouter model",
          ...externallySettled,
          cost: "credits",
        }),
      ),
    ).toBe("Opengeni credits");
  });

  test("uses explicit ownership cost labels independently of legacy billing metadata", () => {
    expect(
      payerSummaryForModel(
        englishText,
        catalogModel({
          id: "supergrok/grok",
          label: "Grok",
          source: "supergrok",
          cost: "subscription",
          billing: { upstreamPayer: "deployment", metering: "opengeni_credits" },
        }),
      ),
    ).toBe("SuperGrok subscription · external billing");
    expect(
      payerSummaryForModel(
        englishText,
        catalogModel({
          id: "workspace-gateway/model",
          label: "Gateway model",
          provider: "workspace-gateway",
          source: "workspace_gateway",
          cost: "workspace",
          billing: { upstreamPayer: "deployment", metering: "opengeni_credits" },
        }),
      ),
    ).toBe("Billed to the workspace Vercel account");
  });

  test("projects curated shortLabel into picker rows", () => {
    const rows = projectPickerRows(englishText, [
      catalogModel({
        id: "gpt-5.6-sol",
        label: "GPT-5.6 Sol",
        shortLabel: "5.6 Sol",
      }),
      catalogModel({
        id: "deepseek-v4-flash-0731",
        label: "DeepSeek V4 Flash 0731",
        shortLabel: "V4 Flash",
      }),
    ]);
    expect(rows.find((row) => row.id === "gpt-5.6-sol")?.shortLabel).toBe("5.6 Sol");
    expect(rows.find((row) => row.id === "deepseek-v4-flash-0731")?.shortLabel).toBe("V4 Flash");
  });

  test("groups catalog rows by billing class", () => {
    const rows = projectPickerRows(englishText, [
      catalogModel({
        id: "gpt-5.6-sol",
        label: "Sol",
        billing: { upstreamPayer: "deployment", metering: "opengeni_credits" },
      }),
      catalogModel({
        id: "codex/gpt-5.6-sol",
        label: "Codex Sol",
        credentialSource: { kind: "connected_subscription", provider: "codex" },
        billing: { upstreamPayer: "connected_subscription", metering: "external" },
      }),
      catalogModel({
        id: "supergrok/grok-4.6",
        label: "Grok 4.6",
        source: "supergrok",
        credentialSource: { kind: "connected_subscription", provider: "xai" },
        billing: { upstreamPayer: "connected_subscription", metering: "external" },
      }),
    ]);
    const groups = groupPickerRowsByBillingClass(englishText, rows);
    expect(groups.map((group) => group.billingClass)).toEqual([
      "opengeni_credits",
      "codex_subscription",
      "supergrok_subscription",
    ]);
  });

  test("uses per-model reasoning efforts and coerces invalid selections", () => {
    // A subscription only a newer server knows is never shown as Codex.
    const newcomer = {
      ...catalogModel({
        id: "newcomer/model",
        label: "Newcomer",
        cost: "subscription",
        billing: { upstreamPayer: "connected_subscription", metering: "external" },
      }),
      source: "newcomer",
      credentialSource: { kind: "connected_subscription", provider: "newcomer" },
    } as never;
    expect(billingClassForModel(newcomer)).toBe("external");
    expect(payerSummaryForModel(englishText, newcomer)).not.toContain("Codex");

    const model = catalogModel({
      id: "gpt-5.6-sol",
      label: "Sol",
      capabilities: {
        reasoning: {
          upstream: "supported",
          runnable: true,
          efforts: ["low", "high", "max"],
          defaultEffort: "low",
          required: false,
        },
        functionCalling: { upstream: "supported", runnable: true },
        structuredOutput: { upstream: "supported", runnable: true },
        hostedTools: {
          webSearch: { upstream: "unsupported", runnable: false },
          xSearch: { upstream: "unsupported", runnable: false },
          codeExecution: { upstream: "unsupported", runnable: false },
        },
        inputModalities: ["text"],
        outputModalities: ["text"],
        transports: {
          sse: { upstream: "supported", runnable: true },
          responsesWebSocket: { upstream: "unsupported", runnable: false },
          realtimeAudio: { upstream: "unsupported", runnable: false },
        },
        latencyModes: [{ id: "standard", upstream: "supported", runnable: true }],
      },
    });
    expect(effortOptionsForModel(model)).toEqual(["low", "high", "max"]);
    expect(coerceReasoningEffortForModel(model, "xhigh")).toBe("low");
    expect(billingClassForModel(model)).toBe("opengeni_credits");
    // The composer pill: compact name, effort only when effort is a choice.
    expect(
      compactModelPill(englishText, [{ ...model, shortLabel: "5.6 Sol" }], model.id, "high"),
    ).toEqual({
      name: "5.6 Sol",
      effort: "High",
    });
    expect(compactModelPill(englishText, [model], model.id, "low")).toEqual({
      name: "Sol",
      effort: "Low",
    });
    const single = {
      ...model,
      capabilities: {
        ...model.capabilities!,
        reasoning: { ...model.capabilities!.reasoning, efforts: ["low" as const] },
      },
    };
    expect(compactModelPill(englishText, [single], model.id, "low")).toEqual({
      name: "Sol",
      effort: null,
    });
    expect(compactModelPill(englishText, [], "codex/gpt-6-luna", "low").effort).toBeNull();
  });

  test("marks blocked models non-selectable in picker rows", () => {
    const rows = projectPickerRows(englishText, [
      catalogModel({
        id: "blocked",
        label: "Blocked",
        availability: {
          status: "unavailable",
          selectable: false,
          reason: "policy_blocked",
          checkedAt: null,
        },
      }),
    ]);
    expect(rows[0]?.selectable).toBe(false);
    expect(rows[0]?.unavailableReason).toBe("Blocked by workspace policy");
  });

  test("names the credit switch when it is the only reason a model is blocked", () => {
    const rows = projectPickerRows(englishText, [
      catalogModel({
        id: "paid",
        label: "Paid",
        cost: "credits",
        availability: {
          status: "unavailable",
          selectable: false,
          reason: "credits_disabled",
          checkedAt: null,
        },
      }),
    ]);
    expect(rows[0]?.selectable).toBe(false);
    expect(rows[0]?.unavailableReason).toBe("Opengeni credits off");
  });
});

describe("model display across connection scopes", () => {
  const claude = (scope: "organization" | "workspace", upstream: string, label = upstream) =>
    catalogModel({
      id: `${scope}-claude-subscription/${upstream}`,
      label,
      provider: `${scope}-claude-subscription`,
      providerLabel: "Claude subscription",
      cost: scope,
    });
  const anthropic = (scope: "organization" | "workspace", upstream: string) =>
    catalogModel({
      id: `${scope}-anthropic/${upstream}`,
      label: upstream,
      provider: `${scope}-anthropic`,
      providerLabel: "Anthropic API",
      cost: scope,
    });

  test("rows carry the clean display name, never the raw catalog label", () => {
    const rows = projectPickerRows(englishText, [
      claude("organization", "claude-opus-4-8"),
      anthropic("workspace", "claude-haiku-4-5-20251001"),
    ]);
    expect(rows.map((row) => row.label)).toEqual(["Opus 4.8", "Haiku 4.5"]);
  });

  test("org- and workspace-connected copies collapse to one row, keeping the selection", () => {
    const rows = projectPickerRows(englishText, [
      claude("organization", "claude-opus-5-5", "Claude Opus 5.5"),
      claude("workspace", "claude-opus-5-5", "Claude Opus 5.5"),
      anthropic("organization", "claude-sonnet-4-6"),
      anthropic("workspace", "claude-sonnet-4-6"),
    ]);
    const groups = groupPickerRowsByBillingClass(englishText, rows, {
      selectedId: "workspace-claude-subscription/claude-opus-5-5",
    });
    expect(groups.map((group) => group.label)).toEqual(["Claude", "API keys"]);
    expect(groups[0]!.rows.map((row) => row.id)).toEqual([
      "workspace-claude-subscription/claude-opus-5-5",
    ]);
    expect(groups[1]!.rows.map((row) => row.label)).toEqual(["Sonnet 4.6"]);
  });

  test("Claude rows already show the family-free name, with no extra compact label", () => {
    const rows = projectPickerRows(englishText, [
      claude("organization", "claude-opus-5-5", "Claude Opus 5.5"),
    ]);
    expect(rows[0]?.label).toBe("Opus 5.5");
    expect(rows[0]?.shortLabel).toBeUndefined();
  });

  test("uncurated long names drop trailing access and stage qualifiers for narrow triggers", () => {
    const rows = projectPickerRows(englishText, [
      catalogModel({
        id: "opencode/muse-spark-1.3-contributor-free",
        label: "Muse Spark 1.3 Contributor Free",
      }),
      catalogModel({ id: "google/gemini-3.1-pro-preview", label: "Gemini 3.1 Pro (Preview)" }),
      catalogModel({ id: "plain/model", label: "Plain Model 2" }),
      catalogModel({ id: "only/free", label: "Free" }),
    ]);
    const short = (id: string) => rows.find((row) => row.id === id)?.shortLabel;
    expect(short("opencode/muse-spark-1.3-contributor-free")).toBe("Muse Spark 1.3");
    expect(short("google/gemini-3.1-pro-preview")).toBe("Gemini 3.1 Pro");
    expect(short("plain/model")).toBeUndefined();
    expect(short("only/free")).toBeUndefined();
    expect(
      compactModelPill(
        englishText,
        [catalogModel({ id: "opencode/muse", label: "Muse Spark 1.3 Contributor Free" })],
        "opencode/muse",
        null,
      ).name,
    ).toBe("Muse Spark 1.3");
  });

  test("deployment models with the same name stay separate choices", () => {
    const rows = projectPickerRows(englishText, [
      catalogModel({ id: "azure/gpt-6-sol", label: "GPT-6 Sol", cost: "credits" }),
      catalogModel({ id: "openai/gpt-6-sol", label: "GPT-6 Sol", cost: "credits" }),
    ]);
    expect(groupPickerRowsByBillingClass(englishText, rows)[0]!.rows).toHaveLength(2);
  });
});

describe("scope collapse never merges different accounts", () => {
  const row = (id: string, provider: string, label: string, cost: "organization" | "workspace") =>
    catalogModel({ id, label, provider, providerLabel: provider, cost });

  test("the same model through OpenRouter and the Anthropic API stays two rows", () => {
    const rows = projectPickerRows(englishText, [
      row(
        "workspace-openrouter/anthropic/claude-sonnet-4.6",
        "workspace-openrouter",
        "Claude Sonnet 4.6",
        "workspace",
      ),
      row(
        "organization-anthropic/claude-sonnet-4.6",
        "organization-anthropic",
        "Claude Sonnet 4.6",
        "organization",
      ),
      row(
        "workspace-anthropic/claude-sonnet-4.6",
        "workspace-anthropic",
        "Claude Sonnet 4.6",
        "workspace",
      ),
    ]);
    const [keys] = groupPickerRowsByBillingClass(englishText, rows);
    expect(keys!.label).toBe("API keys");
    // Org + workspace Anthropic collapse; OpenRouter is a different account.
    expect(
      keys!.rows
        .map((candidate) => candidate.provider.replace(/^(organization|workspace)-/, ""))
        .sort(),
    ).toEqual(["anthropic", "openrouter"]);
  });

  test("collapseScopes false keeps every row and scoped groups", () => {
    const rows = projectPickerRows(englishText, [
      row(
        "organization-anthropic/claude-sonnet-4.6",
        "organization-anthropic",
        "Claude Sonnet 4.6",
        "organization",
      ),
      row(
        "workspace-anthropic/claude-sonnet-4.6",
        "workspace-anthropic",
        "Claude Sonnet 4.6",
        "workspace",
      ),
    ]);
    const groups = groupPickerRowsByBillingClass(englishText, rows, { collapseScopes: false });
    expect(groups.map((group) => group.billingClass)).toEqual(["byok", "organization_byok"]);
  });
});

describe("models listed under the same name", () => {
  const eu: ClientModelResidencyV1 = {
    geography: "eu",
    deploymentType: "azure_data_zone",
    regions: ["swedencentral"],
    evidenceSource: "operator_declaration",
    eu: true,
  };
  const unknown: ClientModelResidencyV1 = {
    geography: "unknown",
    deploymentType: "unknown",
    regions: [],
    evidenceSource: "none",
    eu: false,
  };
  const sol = (id: string, residency: ClientModelResidencyV1) =>
    catalogModel({
      id,
      label: "GPT-6.1 Sol",
      shortLabel: "6.1 Sol",
      provider: "opengeni",
      providerLabel: "Opengeni",
      cost: "credits",
      residency,
    });

  test("an EU route of a model says so, and the other keeps its name", () => {
    const rows = projectPickerRows(englishText, [
      sol("azure-sol/gpt-6.1-sol", unknown),
      sol("azure-eu/gpt-6.1-sol", eu),
      catalogModel({ id: "azure-terra/gpt-6.1-terra", label: "GPT-6.1 Terra", cost: "credits" }),
    ]);
    expect(rows.map((row) => [row.id, row.label, row.shortLabel])).toEqual([
      ["azure-sol/gpt-6.1-sol", "GPT-6.1 Sol", "6.1 Sol"],
      ["azure-eu/gpt-6.1-sol", "GPT-6.1 Sol (EU)", "6.1 Sol (EU)"],
      ["azure-terra/gpt-6.1-terra", "GPT-6.1 Terra", undefined],
    ]);
    expect(
      groupPickerRowsByBillingClass(englishText, rows)[0]!.rows.map((row) => row.label),
    ).toEqual(["GPT-6.1 Sol", "GPT-6.1 Sol (EU)", "GPT-6.1 Terra"]);
  });

  test("the picker finds the EU route by its hint and keeps it in the scoped settings view", () => {
    const models = [sol("azure-sol/gpt-6.1-sol", unknown), sol("azure-eu/gpt-6.1-sol", eu)];
    const input = {
      models,
      model: "azure-eu/gpt-6.1-sol",
      effort: "medium",
      latencyMode: "standard",
    } as const;
    const view = modelPickerMenuView(englishText, input, "sol eu");
    expect(view.matchCount).toBe(1);
    expect(view.groups[0]!.rows.map((row) => row.label)).toEqual(["GPT-6.1 Sol (EU)"]);
    expect(view.selected?.label).toBe("GPT-6.1 Sol (EU)");
    const scoped = modelPickerMenuView(englishText, { ...input, collapseScopes: false }, "");
    expect(scoped.rows.map((row) => row.label)).toEqual(["GPT-6.1 Sol", "GPT-6.1 Sol (EU)"]);
  });

  test("the picker can give neutral plan status even when the host supplies rows", () => {
    const model = {
      ...sol("azure-sol/gpt-6.1-sol", unknown),
      requiredPlan: { key: "pro" as const, label: "Pro", monthlyPriceMicros: 20_000_000 },
    };
    const rows = projectPickerRows(englishText, [model]);
    const props = { rows, model: model.id, effort: "medium", latencyMode: "standard" } as const;
    const normal = modelPickerMenuView(englishText, props, "");
    const quiet = modelPickerMenuView(englishText, { ...props, showPurchasePrompts: false }, "");
    expect(normal.rows[0]?.fundingHint).toBe("Needs Pro");
    expect(quiet.rows[0]?.fundingHint).toBe("Not available on your current plan");
    expect(quiet.rows[0]?.selectable).toBe(normal.rows[0]?.selectable);
  });

  test("an EU-only workspace still tells the restricted twin from the EU one", () => {
    const rows = projectClientModelRows(englishText, [
      {
        ...sol("azure-sol/gpt-6.1-sol", unknown),
        availability: {
          status: "unavailable",
          selectable: false,
          reason: "region_restricted",
          checkedAt: null,
        },
      },
      sol("azure-eu/gpt-6.1-sol", eu),
    ]);
    expect(rows.map((row) => [row.label, row.selectable, row.unavailableReason])).toEqual([
      ["GPT-6.1 Sol", false, "Not supported in EU"],
      ["GPT-6.1 Sol (EU)", true, null],
    ]);
  });

  test("the same model through two connections names each connection", () => {
    const key = (id: string, provider: string, providerLabel: string) =>
      catalogModel({ id, label: "claude-sonnet-4-6", provider, providerLabel, cost: "workspace" });
    const rows = projectPickerRows(englishText, [
      key(
        "workspace-openrouter/anthropic/claude-sonnet-4-6",
        "workspace-openrouter",
        "Your OpenRouter",
      ),
      key(
        "organization-anthropic/claude-sonnet-4-6",
        "organization-anthropic",
        "Organization Anthropic",
      ),
      key("workspace-anthropic/claude-sonnet-4-6", "workspace-anthropic", "Anthropic"),
    ]);
    expect(rows.map((row) => row.label)).toEqual([
      "Sonnet 4.6 (Your OpenRouter)",
      "Sonnet 4.6 (Organization Anthropic)",
      "Sonnet 4.6 (Anthropic)",
    ]);
  });

  test("organization and workspace copies of one model are one choice and keep the plain name", () => {
    const rows = projectPickerRows(englishText, [
      catalogModel({
        id: "organization-anthropic/claude-sonnet-4-6",
        label: "claude-sonnet-4-6",
        provider: "organization-anthropic",
        providerLabel: "Organization Anthropic",
        cost: "organization",
      }),
      catalogModel({
        id: "workspace-anthropic/claude-sonnet-4-6",
        label: "claude-sonnet-4-6",
        provider: "workspace-anthropic",
        providerLabel: "Anthropic",
        cost: "workspace",
      }),
    ]);
    expect(rows.map((row) => row.label)).toEqual(["Sonnet 4.6", "Sonnet 4.6"]);
  });
});
