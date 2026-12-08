import { expect, test } from "bun:test";
import { ACTION_CATALOG } from "@opengeni/contracts/app-actions";
import { appActionCurrentValueReadPlan } from "@opengeni/contracts/app-action-current-values";
import { appActionTargetLookupKey } from "../src/app-action-targets";

// Targets whose lookup reads current values from Opengeni's own records
// when the card is worded. An update of one is never paired with its GET
// as well, so each approval reads its values once.
const LOOKUPS_WITH_CURRENT_VALUES = new Set([
  "agents/:agentId",
  "bot-templates/:templateId",
  "scheduled-tasks/:taskId",
  "channels/:channelId",
  "document-bases/:baseId",
  "automation-templates/:templateId",
]);

test("no app action update is read twice", () => {
  const twice: string[] = [];
  for (const entry of ACTION_CATALOG) {
    const names = [...entry.path.matchAll(/:([A-Za-z][A-Za-z0-9]*)/g)].map((match) => match[1]!);
    const last = names.at(-1);
    if (!last) continue;
    const key = appActionTargetLookupKey(entry.path, last);
    if (!key || !LOOKUPS_WITH_CURRENT_VALUES.has(key)) continue;
    const pathParameters = Object.fromEntries(names.map((name) => [name, "id"]));
    if (appActionCurrentValueReadPlan({ id: entry.id, pathParameters, body: { name: "x" } }))
      twice.push(entry.id);
  }
  expect(twice).toEqual([]);
});
