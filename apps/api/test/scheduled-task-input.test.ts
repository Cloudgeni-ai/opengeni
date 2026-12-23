import { describe, expect, test } from "bun:test";
import { CreateScheduledTaskRequest, UpdateScheduledTaskRequest } from "@opengeni/contracts";
import { z } from "zod";
import { contractToolInput } from "../src/mcp/contract-input";
import {
  resolveScheduledTaskCreateInput,
  scheduledTaskAgentNameRefusal,
  scheduledTaskCreateToolInput,
  scheduledTaskCreateToolValidation,
  scheduledTaskUpdateToolValidation,
  withResolvedScheduledTaskAgent,
  withScheduledTaskOverlapChoice,
} from "../src/mcp/scheduled-task-input";

const sessionId = "00000000-0000-4000-8000-000000000001";
const otherSessionId = "00000000-0000-4000-8000-000000000002";
const message = {
  name: "Morning review",
  schedule: { type: "interval", everySeconds: 3600 },
  prompt: "Review new activity.",
} as const;

describe("conversational scheduling input", () => {
  test("interrupting a busy chat is its own choice, off unless asked for", () => {
    // One field for the agent; the contract's own flag isn't a second way.
    const shape = scheduledTaskCreateToolInput().shape;
    expect(shape).not.toHaveProperty("steersAnyTurn");
    expect(shape.overlapPolicy.description).toContain("interrupt: like steer, but whoever");
    expect(resolveScheduledTaskCreateInput({ ...message }, sessionId)).not.toHaveProperty(
      "steersAnyTurn",
    );
    expect(
      resolveScheduledTaskCreateInput({ ...message, overlapPolicy: "interrupt" }, sessionId),
    ).toMatchObject({ runMode: "existing_session", overlapPolicy: "steer", steersAnyTurn: true });
    // An edit that names another choice ends interrupting; one that names none leaves it.
    expect(withScheduledTaskOverlapChoice({ overlapPolicy: "interrupt" })).toEqual({
      overlapPolicy: "steer",
      steersAnyTurn: true,
    });
    expect(withScheduledTaskOverlapChoice({ overlapPolicy: "steer" })).toEqual({
      overlapPolicy: "steer",
      steersAnyTurn: false,
    });
    expect(withScheduledTaskOverlapChoice({ name: "New name" })).toEqual({ name: "New name" });
    expect(
      scheduledTaskUpdateToolValidation().safeParse({ overlapPolicy: "interrupt" }).success,
    ).toBe(true);
  });

  test("an update can change the agent by name; the tool sends agentConfigPatch.agentId", async () => {
    const agentId = "00000000-0000-4000-8000-0000000000aa";
    const validation = scheduledTaskUpdateToolValidation();
    const call = { agentConfigPatch: { agentName: "Triage" } };
    expect(validation.safeParse(call).success).toBe(true);
    expect(validation.safeParse({ agentConfigPatch: { agentId: null } }).success).toBe(true);
    expect(
      validation.safeParse({ agentConfigPatch: { agentName: "Triage", agentId } }).success,
    ).toBe(false);
    expect(validation.safeParse({ agentConfigPatch: { agentName: " " } }).success).toBe(false);
    const resolved = await withResolvedScheduledTaskAgent(
      call,
      async () => ({ ok: true, agentId }),
      "agentConfigPatch",
    );
    expect(UpdateScheduledTaskRequest.parse(resolved).agentConfigPatch).toEqual({ agentId });
    expect(
      scheduledTaskAgentNameRefusal("Nobody", { code: "agent_not_found" }, "agentConfigPatch"),
    ).toContain("agentConfigPatch.agentId");
  });

  test("a separate agent's chat can name its agent; the tool sends the contract's agentId", async () => {
    const agentId = "00000000-0000-4000-8000-0000000000aa";
    const { prompt, ...base } = message;
    const schema = contractToolInput(
      scheduledTaskCreateToolInput({ events: true }),
      scheduledTaskCreateToolValidation(sessionId),
    );
    const call = schema.parse({
      ...base,
      runMode: "new_session_per_run",
      agentConfig: { prompt, agentName: "Triage" },
    }) as Record<string, unknown>;
    const refs: string[] = [];
    const resolved = await withResolvedScheduledTaskAgent(call, async (ref) => {
      refs.push(ref);
      return { ok: true, agentId };
    });
    expect(refs).toEqual(["Triage"]);
    expect(resolveScheduledTaskCreateInput(resolved, sessionId).agentConfig).toMatchObject({
      agentId,
      prompt,
    });
    expect(resolved.agentConfig).not.toHaveProperty("agentName");

    // Without a name nothing is looked up.
    const plain = { ...base, runMode: "new_session_per_run", agentConfig: { prompt } };
    expect(
      await withResolvedScheduledTaskAgent(plain, async () => {
        throw new Error("not called");
      }),
    ).toBe(plain);
    await expect(
      withResolvedScheduledTaskAgent(
        { ...plain, agentConfig: { prompt, agentName: "Triage", agentId } },
        async () => ({ ok: true, agentId }),
      ),
    ).rejects.toThrow("not both");
    await expect(
      withResolvedScheduledTaskAgent(
        { ...plain, agentConfig: { prompt, agentName: "Nobody" } },
        async () => ({ ok: false, message: 'No agent named "Nobody"' }),
      ),
    ).rejects.toThrow('No agent named "Nobody"');
  });

  test("an agent name that names no agent, or several, is refused in scheduling words", () => {
    const missing = scheduledTaskAgentNameRefusal(" Nobody ", { code: "agent_not_found" });
    expect(missing).toBe(
      'No agent named "Nobody" is available here to the person this chat acts for. Check the agent\'s name, or give agentConfig.agentId; leave out agentConfig.agentName to schedule without an agent.',
    );
    expect(missing).not.toContain("do the work yourself");
    expect(
      scheduledTaskAgentNameRefusal("Triage", {
        code: "agent_name_ambiguous",
        agentIds: ["a1", "a2"],
      }),
    ).toBe(
      'More than one agent is named "Triage". Give agentConfig.agentId instead, one of: a1, a2.',
    );
    expect(scheduledTaskAgentNameRefusal("Triage", { code: "agent_archived" })).toBeNull();
  });

  test("published MCP schema admits the minimal call without injecting separate-agent defaults", () => {
    const schema = contractToolInput(
      scheduledTaskCreateToolInput(),
      scheduledTaskCreateToolValidation(sessionId),
    );
    expect(schema.parse(message)).toEqual(message);
    expect(resolveScheduledTaskCreateInput(schema.parse(message), sessionId)).toMatchObject({
      targetSessionId: sessionId,
      runMode: "existing_session",
      overlapPolicy: "steer",
      agentConfig: { prompt: message.prompt, tools: [], resources: [], metadata: {} },
    });
  });

  test("agents' schedule tools never offer Runs as: The workspace", () => {
    for (const events of [false, true]) {
      const input = scheduledTaskCreateToolInput({ events });
      expect(Object.keys(input.shape)).not.toContain("runAs");
      expect(JSON.stringify(z.toJSONSchema(input, { io: "input" }))).not.toContain("runAs");
      expect(input.safeParse({ ...message, runAs: "workspace" }).success).toBe(false);
    }
    // The HTTP contract a signed-in person uses does accept it.
    expect(
      CreateScheduledTaskRequest.parse({
        name: "Dev watch",
        schedule: { type: "interval", everySeconds: 3600 },
        runMode: "new_session_per_run",
        agentConfig: { prompt: "Check." },
        runAs: "workspace",
      }),
    ).toMatchObject({ runAs: "workspace" });
  });

  test("REST accepts an existing-chat message with no duplicated execution settings", () => {
    const result = CreateScheduledTaskRequest.parse({ ...message, targetSessionId: sessionId });
    expect(result.runMode).toBe("existing_session");
    expect(result.agentConfig.model).toBeUndefined();
    expect(result.agentConfig.machineTarget).toBeUndefined();
  });

  test("an explicit destination overrides only the destination, never the calling authority", () => {
    expect(
      resolveScheduledTaskCreateInput({ ...message, targetSessionId: otherSessionId }, sessionId)
        .targetSessionId,
    ).toBe(otherSessionId);
    expect(() => resolveScheduledTaskCreateInput(message, null)).toThrow("Choose an existing chat");
  });

  test("separate agents require an explicit mode and creation configuration", () => {
    const { prompt, ...base } = message;
    for (const runMode of ["reusable_session", "new_session_per_run"] as const) {
      expect(
        resolveScheduledTaskCreateInput({ ...base, runMode, agentConfig: { prompt } }, sessionId),
      ).toMatchObject({ runMode });
      expect(() => resolveScheduledTaskCreateInput({ ...message, runMode }, sessionId)).toThrow();
    }
    expect(
      resolveScheduledTaskCreateInput({ ...base, agentConfig: { prompt } }, sessionId)
        .targetSessionId,
    ).toBe(sessionId);
  });

  test("invalid and ambiguous messages fail as validation results, including escape expansion", () => {
    for (const value of [
      { ...message, agentConfig: { prompt: "Other instructions" } },
      { ...message, sandboxBackend: "selfhosted" },
      { ...message, prompt: "\n".repeat(40_000) },
      { ...message, prompt: "" },
    ])
      expect(
        CreateScheduledTaskRequest.safeParse({ ...value, targetSessionId: sessionId }).success,
      ).toBe(false);
    expect(
      UpdateScheduledTaskRequest.safeParse({ prompt: "A", agentConfigPatch: { prompt: "B" } })
        .success,
    ).toBe(false);
    expect(UpdateScheduledTaskRequest.parse({ prompt: "Updated message" })).toEqual({
      prompt: "Updated message",
    });
  });

  test("each overlap choice is explained, and new automations steer by default", () => {
    const overlap = scheduledTaskCreateToolInput().shape.overlapPolicy;
    expect(overlap.unwrap().options).toEqual([
      "allow_concurrent",
      "skip",
      "buffer_one",
      "steer",
      "interrupt",
    ]);
    for (const value of ["buffer_one", "allow_concurrent", "skip", "steer", "interrupt"])
      expect(overlap.description).toContain(value);
    expect(overlap.description).toContain("steer (the default)");

    expect(
      resolveScheduledTaskCreateInput({ ...message, overlapPolicy: "buffer_one" }, sessionId),
    ).toMatchObject({ runMode: "existing_session", overlapPolicy: "buffer_one" });
    const { prompt, ...base } = message;
    // Runs in a new chat never overlap, so every choice, the default too, is accepted there.
    for (const runMode of ["reusable_session", "new_session_per_run"] as const)
      expect(
        resolveScheduledTaskCreateInput({ ...base, runMode, agentConfig: { prompt } }, sessionId)
          .overlapPolicy,
      ).toBe("steer");
    expect(
      UpdateScheduledTaskRequest.safeParse({
        runMode: "new_session_per_run",
        overlapPolicy: "steer",
      }).success,
    ).toBe(true);
    expect(UpdateScheduledTaskRequest.parse({ overlapPolicy: "steer" })).toEqual({
      overlapPolicy: "steer",
    });
  });
});
