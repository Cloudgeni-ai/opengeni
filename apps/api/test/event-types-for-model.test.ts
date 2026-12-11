import { describe, expect, test } from "bun:test";
import { workspaceEventTypeCatalog } from "@opengeni/core";
import { eventTypesForModel } from "../src/mcp/event-tools";

type ModelField = string | { field: string; description: string };

describe("event types as the agent reads them", () => {
  test("This workspace's types give each shared field description once, losing nothing", () => {
    const catalog = workspaceEventTypeCatalog();
    const shown = eventTypesForModel(catalog) as {
      fieldDescriptions?: Record<string, string>;
      eventTypes: Array<{ type: string; description: string; fields?: ModelField[] }>;
    };
    // Every type's fields and descriptions read back exactly.
    const described = shown.fieldDescriptions ?? {};
    expect(Object.keys(described).length).toBeGreaterThan(0);
    for (const [index, type] of catalog.entries()) {
      const read = shown.eventTypes[index]!;
      expect(read.type).toBe(type.type);
      expect(read.description).toBe(type.description);
      expect(
        (read.fields ?? []).map((field) =>
          typeof field === "string"
            ? { field, description: described[field] ?? "" }
            : { field: field.field, description: field.description },
        ),
      ).toEqual(type.fields);
    }
    // Before, each type repeated every field's description in full.
    const repeated = JSON.stringify({
      eventTypes: catalog.map((type) => ({
        type: type.type,
        description: type.description,
        fields: type.fields,
      })),
    });
    expect(JSON.stringify(shown).length).toBeLessThan(repeated.length * 0.6);
  });
});
