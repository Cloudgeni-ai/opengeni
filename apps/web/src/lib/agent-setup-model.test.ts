import { describe, expect, test } from "bun:test";
import type { WorkspaceModelCatalogModel } from "@opengeni/sdk";

import { resolveFirstRunnableModel } from "@/lib/agent-brain-prompt-model";
import { agentSetupModelPreferences, agentSetupReturnHref } from "@/lib/agent-setup-model";

function model(id: string, selectable = true): WorkspaceModelCatalogModel {
  return {
    id,
    label: id,
    provider: "opengeni",
    providerLabel: "Opengeni",
    source: "opengeni",
    api: "responses",
    credentialReadiness: { status: "ready", reason: null, basis: "configuration", checkedAt: null },
    policyAllowed: selectable,
    availability: {
      status: selectable ? "available" : "unavailable",
      selectable,
      reason: selectable ? null : "policy_blocked",
      checkedAt: null,
    },
  };
}

const app = { model: "deployment-model", reasoningEffort: "low", latencyMode: "standard" } as const;
const models = [model("deployment-model"), model("org-default"), model("paid-credits")];
const orgDefault = {
  model: "org-default",
  reasoningEffort: "low",
  source: "organization",
} as const;

describe("a guided setup's chat model", () => {
  test("checkout, then Connect, then Continue still starts on the checkout's model", () => {
    // The checkout returned with its credits model; Connect sends the person
    // back to the setup's own URL, which keeps it and drops the receipt keys.
    const back = agentSetupReturnHref(
      "/workspaces/personal/agents/setup?template=incident-responder",
      { model: "paid-credits", effort: "low" },
    );
    expect(back).toBe(
      "/workspaces/personal/agents/setup?template=incident-responder&model=paid-credits&effort=low",
    );
    expect(back).not.toContain("checkout");
    const search = new URL(back, "https://app.example.test").searchParams;
    const launch = {
      model: search.get("model") ?? undefined,
      effort: search.get("effort") ?? undefined,
    };
    expect(
      resolveFirstRunnableModel(
        models,
        agentSetupModelPreferences({ launch, chosen: null, defaultSelection: orgDefault }),
        app,
      )?.model,
    ).toBe("paid-credits");
    // Without a checkout model the URL is unchanged.
    expect(agentSetupReturnHref("/workspaces/w/agents/setup?describe=x", {})).toBe(
      "/workspaces/w/agents/setup?describe=x",
    );
  });

  test("an inherited organization default wins over the app's model, after the person's choice", () => {
    const pick = (chosen: Parameters<typeof agentSetupModelPreferences>[0]["chosen"]) =>
      resolveFirstRunnableModel(
        models,
        agentSetupModelPreferences({ launch: {}, chosen, defaultSelection: orgDefault }),
        app,
      )?.model;
    expect(pick(null)).toBe("org-default");
    expect(pick({ model: "paid-credits", reasoningEffort: "low", latencyMode: "standard" })).toBe(
      "paid-credits",
    );
    // A default the workspace can't run gives way to the app's model.
    expect(
      resolveFirstRunnableModel(
        [model("deployment-model"), model("org-default", false)],
        agentSetupModelPreferences({ launch: {}, chosen: null, defaultSelection: orgDefault }),
        app,
      )?.model,
    ).toBe("deployment-model");
  });
});
