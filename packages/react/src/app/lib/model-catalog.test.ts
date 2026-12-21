import { t } from "./console-text";
import { describe, expect, test } from "bun:test";
import type { WorkspaceModelCatalogModel } from "@opengeni/sdk";
import { findPickerRow, projectPickerRows, sortPickerRows } from "../../model-policy";

function catalogModel(id: string): WorkspaceModelCatalogModel {
  return {
    id,
    label: id,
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
  };
}

describe("workspace model catalog projection", () => {
  test("does not duplicate the same model id in projected rows", () => {
    const rows = sortPickerRows(
      projectPickerRows(t, [catalogModel("gpt-5.6-sol"), catalogModel("gpt-5.6-terra")]),
    );
    expect(new Set(rows.map((row) => row.id)).size).toBe(2);
  });

  test("unknown selection is simply absent — no invented catalog row", () => {
    const rows = projectPickerRows(t, [catalogModel("gpt-5.6-sol")]);
    expect(findPickerRow(rows, "legacy-model")).toBeNull();
    expect(findPickerRow(rows, "codex/gpt-5.6-luna")).toBeNull();
    expect(rows.map((row) => row.id)).toEqual(["gpt-5.6-sol"]);
  });

  test("a redirected model id finds the row of the model it now runs on", () => {
    const successor = {
      ...catalogModel("azure-sol/gpt-6.2-sol"),
      aliases: ["azure-sol/gpt-6.1-sol"],
    };
    const rows = projectPickerRows(t, [successor, catalogModel("azure-sol/gpt-6.1-sol-other")]);
    expect(findPickerRow(rows, "azure-sol/gpt-6.1-sol")?.id).toBe("azure-sol/gpt-6.2-sol");
    expect(findPickerRow(rows, "azure-sol/gpt-6.1-sol-other")?.id).toBe(
      "azure-sol/gpt-6.1-sol-other",
    );
  });

  test("Amazon Bedrock (deployment IAM) rows from the catalog are selectable", () => {
    // The row the API returns for a Bedrock model with only IAM credentials.
    const bedrock: WorkspaceModelCatalogModel = {
      ...catalogModel("bedrock/eu.anthropic.claude-sonnet-5-5"),
      label: "Claude Sonnet 5.5 (EU)",
      provider: "opengeni",
      providerLabel: "Opengeni",
      api: "anthropic-messages",
      billing: { upstreamPayer: "deployment", metering: "opengeni_credits" },
      availability: { status: "unknown", selectable: true, reason: null, checkedAt: null },
    };
    const rows = projectPickerRows(t, [bedrock]);
    expect(findPickerRow(rows, bedrock.id)).toMatchObject({
      id: bedrock.id,
      selectable: true,
      unavailableReason: null,
    });
  });
});
