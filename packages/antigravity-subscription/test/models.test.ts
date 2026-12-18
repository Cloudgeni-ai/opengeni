import { expect, test } from "bun:test";
import {
  antigravityAllowedSlugs,
  antigravityModelFamilies,
  antigravityModelIdForms,
  antigravityProductModelId,
  antigravityProductModelIds,
  antigravityWireSlug,
} from "../src/models";

test("configured CLI slugs group into one model per family, levels lowest first", () => {
  expect(
    antigravityModelFamilies([
      "gemini-4-neon-xhigh",
      "gemini-3-flash",
      "gemini-4-neon-low",
      "gemini-4-carbon-medium",
      "gemini-4-neon-high",
    ]),
  ).toEqual([
    { family: "gemini-4-neon", levels: ["low", "high", "xhigh"], defaultLevel: "high" },
    { family: "gemini-3-flash", levels: [], defaultLevel: null },
    { family: "gemini-4-carbon", levels: ["medium"], defaultLevel: "medium" },
  ]);
  // Without the CLI's default level, the highest offered one.
  expect(antigravityModelFamilies(["gemini-4-neon-low", "gemini-4-neon-medium"])[0]).toEqual({
    family: "gemini-4-neon",
    levels: ["low", "medium"],
    defaultLevel: "medium",
  });
  expect(antigravityProductModelIds(["gemini-4-neon-high", "gemini-4-neon-xhigh"])).toEqual([
    "antigravity/gemini-4-neon",
  ]);
});

test("a level's id, as earlier releases stored it, names its family", () => {
  expect(antigravityProductModelId("antigravity/gemini-4-neon-xhigh")).toBe(
    "antigravity/gemini-4-neon",
  );
  expect(antigravityProductModelId("gemini-4-neon")).toBe("antigravity/gemini-4-neon");
  expect(antigravityProductModelId("antigravity/gemini-3-flash")).toBe(
    "antigravity/gemini-3-flash",
  );
  expect(antigravityModelIdForms("antigravity/gemini-4-neon-high")).toEqual([
    "antigravity/gemini-4-neon-high",
    "antigravity/gemini-4-neon",
  ]);
  expect(antigravityModelIdForms("antigravity/gemini-4-neon")).toEqual([
    "antigravity/gemini-4-neon",
  ]);
});

test("verified levels limit a family; a bare family id admits all configured levels", () => {
  const slugs = [
    "gemini-4-neon-low",
    "gemini-4-neon-high",
    "gemini-4-neon-xhigh",
    "gemini-3-flash",
  ];
  expect(
    antigravityAllowedSlugs(slugs, [
      "antigravity/gemini-4-neon",
      "antigravity/gemini-4-neon-high",
      "antigravity/gemini-4-neon-xhigh",
    ]),
  ).toEqual(["gemini-4-neon-high", "gemini-4-neon-xhigh"]);
  expect(antigravityAllowedSlugs(slugs, ["antigravity/gemini-4-neon"])).toEqual([
    "gemini-4-neon-low",
    "gemini-4-neon-high",
    "gemini-4-neon-xhigh",
  ]);
  expect(antigravityAllowedSlugs(slugs, ["antigravity/gemini-3-flash"])).toEqual([
    "gemini-3-flash",
  ]);
  expect(antigravityAllowedSlugs(slugs, [])).toEqual([]);
});

test("the wire slug is the family at the requested level, or at its default", () => {
  const [neon] = antigravityModelFamilies(["gemini-4-neon-high", "gemini-4-neon-xhigh"]);
  expect(antigravityWireSlug(neon!, "xhigh")).toBe("gemini-4-neon-xhigh");
  expect(antigravityWireSlug(neon!, "low")).toBe("gemini-4-neon-high");
  expect(antigravityWireSlug(neon!, undefined)).toBe("gemini-4-neon-high");
});
