import { describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { moduleSource } from "@opengeni/testing/module-source";

describe("personal-resource direct-read authority", () => {
  // Native Google Drive publication admission retired with the Drive MCP
  // connection; the local title admission remains.
  test("local title admission uses the linked effective permission ceiling", async () => {
    const source = moduleSource("apps/worker/src/activities/agent-turn/tool-environment");
    const start = source.indexOf("const needsTitle = shouldRequestMissingSessionTitle(");
    const end = source.indexOf("const attemptConnectorActionBindings", start);
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    const admission = source.slice(start, end);
    expect(admission).not.toContain("session.firstPartyMcpPermissions");
    expect(admission).toContain("firstPartyMcpPermissions: effectiveFirstPartyPermissions");
    expect(admission).toContain("shouldRequestTitle: needsTitle &&");
    expect(admission).not.toContain("?.length");
  });
  test("revalidates Rig reads early and never materializes Variable Sets into the turn", async () => {
    const governance = await readFile(
      new URL("../src/activities/agent-turn/governance-model.ts", import.meta.url),
      "utf8",
    );
    const toolEnvironment = moduleSource("apps/worker/src/activities/agent-turn/tool-environment");
    const orchestrator = await readFile(
      new URL("../src/activities/agent-turn/run.ts", import.meta.url),
      "utf8",
    );
    const authorize = governance.indexOf("resolveSessionAttemptPersonalResources(db");
    // turn-start-read-overlap.test.ts runs this block: the rig is read only
    // once the fence has passed.
    const passed = governance.indexOf("await personalResourcesResolved;", authorize);
    const rigRead = governance.indexOf("await materializeRigVersionForAttempt(db");
    expect(authorize).toBeGreaterThan(0);
    expect(authorize).toBeLessThan(passed);
    expect(passed).toBeLessThan(rigRead);
    expect(governance.indexOf("materializeRigVersionForAttempt(db", rigRead + 40)).toBe(-1);
    expect(governance.slice(authorize - 300, authorize)).toContain("zero-row no-op");
    // W1 (secrets delivery): the turn no longer materializes Variable Sets at all.
    expect(toolEnvironment).not.toContain("loadWorkspaceEnvironmentForRunWithCredentials(");
    expect(toolEnvironment).not.toContain("variableSetAuthority");
    expect(orchestrator.indexOf("prepareGovernanceAndModel(")).toBeGreaterThan(0);
    expect(orchestrator.indexOf("prepareGovernanceAndModel(")).toBeLessThan(
      orchestrator.indexOf("prepareTurnToolPolicy("),
    );
    expect(governance).not.toContain(
      'throw new Error("variable-set materialization requires an initiating human subject")',
    );
    expect(toolEnvironment).not.toContain(
      'throw new Error("variable-set materialization requires an initiating human subject")',
    );
  });
});
