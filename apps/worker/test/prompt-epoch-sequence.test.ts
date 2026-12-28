/**
 * Prompt epochs over a long chat (docs/prompt-epochs.md).
 *
 * One session runs many turns while everything that used to rewrite its
 * prefix happens in between: releases that reword the system prompt and tool
 * descriptions, Skill saves, edits of the session's instructions, goal
 * changes, tools added and removed, compaction and model switches. Every
 * request goes through the production request path (the capture model that
 * applies the epoch, with the worker's epoch binding) to a fake provider,
 * and the harness checks the bytes the provider received.
 *
 * The invariant: within an epoch, every request starts with the previous
 * request's system prompt, tools and conversation, byte for byte. A change
 * of the tool set is the one remaining miss: the earlier tools keep their
 * bytes and order and the new ones follow them. Only compaction (a new live
 * history) or a model switch starts a new epoch, which renders afresh.
 */
import { describe, expect, test } from "bun:test";
import type { Model, ModelRequest, ModelResponse } from "@openai/agents";
import {
  effectiveSkillCatalog,
  promptEpochModelKey,
  readSessionInstructionsContext,
  readSkillCatalogContext,
  readSkillCatalogUpdateContext,
  readSkillUpdatesContext,
  parseSkillContentVersions,
  sameSkillCatalog,
  sessionInstructionsContextItem,
  sessionInstructionsContextText,
  sessionInstructionsUnchangedContextText,
  skillCatalogContextItem,
  skillCatalogUpdate,
  skillCatalogUpdateContextItem,
  skillContentUpdate,
  skillContentVersionsText,
  skillUpdatesContextItem,
} from "@opengeni/contracts";
import type { SessionPromptEpoch } from "@opengeni/db";
import {
  buildCompactionReplacementHistory,
  formatSkillCatalog,
  type SkillCatalogDescriptor,
} from "@opengeni/runtime";
import { withModelCallLifecycle } from "../../../packages/runtime/src/model-call-lifecycle";
import { ModelRequestCaptureModel } from "../../../packages/runtime/src/model-request-capture";
import {
  createPromptEpochBinding,
  promptEpochSkillVersions,
} from "../src/activities/agent-turn/prompt-epoch";

type Item = Record<string, unknown>;

type State = {
  /** The deployed release: it words the system prompt and tool descriptions. */
  release: number;
  model: "model-a" | "model-b";
  sessionInstructions: string | null;
  skills: SkillCatalogDescriptor[];
  /** Tool names; the render lists them sorted, so an added tool may land in the middle. */
  tools: string[];
  /** Tools whose parameters have a second, optional property (a changed shape). */
  reshaped?: string[];
  /** Tools a release gave one more optional argument. */
  extended?: string[];
  goal: string | null;
};

type Sent = {
  label: string;
  system: string;
  tools: string[];
  items: string[];
};

function skill(index: number, description = `Guidance for area ${index}.`): SkillCatalogDescriptor {
  return {
    id: `11111111-1111-4111-8111-${String(index).padStart(12, "0")}`,
    name: `skill-${String(index).padStart(3, "0")}`,
    description,
    version: "v1",
  };
}

function renderTool(name: string, release: number, reshaped = false, extended = false) {
  return {
    type: "function",
    name,
    description: `Use ${name}. Worded by release ${release}.`,
    parameters: {
      type: "object",
      properties: {
        input: { type: "string", description: `The ${name} input (release ${release}).` },
        ...(reshaped || extended
          ? { limit: { type: "integer", description: `At most (release ${release}).` } }
          : {}),
      },
      // A call the earlier definition allowed can now be refused.
      required: reshaped ? ["input", "limit"] : ["input"],
      additionalProperties: false,
    },
    strict: true,
  };
}

/** The system prompt a fresh render produces for this state. */
function renderSystem(state: State): string {
  return [
    `You are a workspace agent. Base behaviour, release ${state.release}.`,
    state.sessionInstructions?.trim()
      ? `# Session instructions\n${state.sessionInstructions.trim()}`
      : null,
  ]
    .filter((part): part is string => part !== null)
    .join("\n\n");
}

function fakeProvider(sent: (request: ModelRequest) => void): Model {
  const response = (): ModelResponse =>
    ({
      usage: { requests: 1, inputTokens: 1, outputTokens: 1, totalTokens: 2 },
      output: [
        {
          type: "message",
          role: "assistant",
          status: "completed",
          content: [{ type: "output_text", text: "Done.", annotations: [] }],
        },
      ],
      responseId: "response",
    }) as unknown as ModelResponse;
  return {
    async getResponse(request) {
      sent(request);
      return response();
    },
    async *getStreamedResponse(request) {
      sent(request);
      yield { type: "response_done", response: response() } as never;
    },
  };
}

/**
 * A session as the worker and database keep it: durable history with the
 * context channels written before the turn that sees a change, and prompt
 * epochs keyed by live-history generation and model.
 */
function session(options: { promptEpochs: boolean }) {
  let history: Item[] = [];
  let generation = 0;
  let turnNumber = 0;
  const epochs = new Map<string, SessionPromptEpoch>();
  const key = (modelKey: string) => JSON.stringify([generation, modelKey]);
  const sent: Sent[] = [];
  const writes = { fullCatalogs: 0, catalogUpdates: 0, catalogUpdateBytes: 0, fullCatalogBytes: 0 };

  const binding = (state: State) => {
    turnNumber += 1;
    const suffix = String(turnNumber).padStart(12, "0");
    const modelKey = promptEpochModelKey({
      providerId: "provider",
      upstreamModelId: state.model,
      wireApi: "responses",
    });
    return createPromptEpochBinding({
      db: {} as never,
      accountId: "00000000-0000-4000-8000-000000000001",
      workspaceId: "00000000-0000-4000-8000-000000000002",
      sessionId: "00000000-0000-4000-8000-000000000003",
      turnId: `00000000-0000-4000-8001-${suffix}`,
      executionGeneration: 1,
      attemptId: `00000000-0000-4000-8002-${suffix}`,
      modelKey,
      sessionInstructions: state.sessionInstructions?.trim() ?? "",
      skills: promptEpochSkillVersions(state.skills),
      // The database's settle and read (packages/db/src/session-prompt-epochs.ts):
      // the epoch of the live generation and model, or the fresh render as a
      // new one, which replaces the epochs of earlier generations and takes
      // over the live history's Skill versions from another model's epoch.
      settle: async (_db, input) => {
        const stored = epochs.get(key(input.modelKey));
        if (stored) return stored;
        for (const [existing, epoch] of epochs)
          if (epoch.generation !== generation) epochs.delete(existing);
        const sibling = [...epochs.values()].find((epoch) => epoch.generation === generation);
        const epoch: SessionPromptEpoch = {
          generation,
          modelKey: input.modelKey,
          ...input.fresh,
          ...(sibling ? { skillVersions: sibling.skillVersions } : {}),
        };
        epochs.set(key(input.modelKey), epoch);
        return epoch;
      },
      read: async () => epochs.get(key(modelKey)) ?? null,
      // Replaces the live epoch's tools when it still holds the expected ones.
      extend: async (_db, input) => {
        const stored = epochs.get(key(input.modelKey));
        if (
          !stored ||
          stored.generation !== input.generation ||
          stored.tools !== input.expectedTools
        )
          return null;
        stored.tools = input.tools;
        return stored;
      },
      onError: (error) => {
        throw error;
      },
    });
  };

  /** The context channels, as ensureSessionTurnContextSnapshots writes them. */
  async function writeChannels(state: State, stored: SessionPromptEpoch | null) {
    const catalog = formatSkillCatalog(state.skills);
    const held = effectiveSkillCatalog(history);
    if (held === null || !sameSkillCatalog(held, catalog)) {
      const update =
        options.promptEpochs && held !== null ? skillCatalogUpdate(held, catalog) : null;
      const item =
        update === null ? skillCatalogContextItem(catalog) : skillCatalogUpdateContextItem(update);
      const bytes = Buffer.byteLength(String(item.content), "utf8");
      if (update === null) {
        writes.fullCatalogs += 1;
        writes.fullCatalogBytes += bytes;
      } else {
        writes.catalogUpdates += 1;
        writes.catalogUpdateBytes += bytes;
      }
      history.push(item);
    }
    if (!options.promptEpochs) return;
    // The session's instructions against the epoch's: written when the text
    // differs from what the model already reads.
    const text = sessionInstructionsContextText(
      stored ? stored.sessionInstructions : state.sessionInstructions,
      state.sessionInstructions,
    );
    const delivered =
      history
        .map(readSessionInstructionsContext)
        .filter((item) => item !== null)
        .at(-1) ?? sessionInstructionsUnchangedContextText();
    if (text !== delivered) history.push(sessionInstructionsContextItem(text));
    // Skills whose content changed since the live history last told the
    // model, whichever model it told.
    const baseline =
      stored ?? [...epochs.values()].find((epoch) => epoch.generation === generation);
    if (baseline) {
      const known = parseSkillContentVersions(baseline.skillVersions);
      const update = skillContentUpdate(known, promptEpochSkillVersions(state.skills));
      if (update.text !== null) history.push(skillUpdatesContextItem(update.text));
      for (const epoch of epochs.values())
        if (epoch.generation === generation)
          epoch.skillVersions = skillContentVersionsText(update.known);
    }
  }

  async function turn(label: string, state: State, goalChanged = false) {
    const promptEpoch = binding(state);
    await writeChannels(state, options.promptEpochs ? await promptEpoch.stored() : null);
    // Goals reach the model in the turn's own input, never in the system prompt.
    if (goalChanged)
      history.push({
        type: "message",
        role: "user",
        content: `<session_goal>${state.goal ?? "The goal was cleared."}</session_goal>`,
      });
    history.push({ type: "message", role: "user", content: `Message ${sent.length + 1}.` });
    const fresh = {
      systemInstructions: renderSystem(state),
      input: structuredClone(history),
      modelSettings: {},
      tools: [...state.tools]
        .sort()
        .map((name) =>
          renderTool(
            name,
            state.release,
            state.reshaped?.includes(name),
            state.extended?.includes(name),
          ),
        ),
      outputType: "text",
      handoffs: [],
      tracing: false,
    } as unknown as ModelRequest;
    let received: ModelRequest | undefined;
    const model = new ModelRequestCaptureModel(fakeProvider((request) => (received = request)));
    await withModelCallLifecycle(
      options.promptEpochs ? { promptEpoch: promptEpoch.resolver() } : {},
      async () => {
        for await (const event of model.getStreamedResponse(fresh)) void event;
      },
    );
    if (!received) throw new Error(`${label}: nothing was sent`);
    sent.push({
      label,
      system: received.systemInstructions ?? "",
      tools: received.tools.map((tool) => JSON.stringify(tool)),
      items: (received.input as Item[]).map((item) => JSON.stringify(item)),
    });
    history.push({ type: "message", role: "assistant", content: `Reply ${sent.length}.` });
    return sent.at(-1)!;
  }

  function compact() {
    history = buildCompactionReplacementHistory(history, "Summary so far.") as Item[];
    generation += 1;
  }

  return { turn, compact, sent, writes, history: () => history };
}

/** How `next` fails to extend `previous`, in words; empty when it extends it. */
function prefixBreaks(previous: Sent, next: Sent, options: { toolsChange?: boolean } = {}) {
  const breaks: string[] = [];
  if (previous.system !== next.system) breaks.push("system prompt changed");
  if (options.toolsChange) {
    if (!previous.tools.every((tool, index) => next.tools[index] === tool))
      breaks.push("an earlier tool changed or moved");
  } else if (JSON.stringify(previous.tools) !== JSON.stringify(next.tools)) {
    breaks.push("tools changed");
  }
  if (!previous.items.every((item, index) => next.items[index] === item))
    breaks.push("an earlier conversation item changed");
  return breaks;
}

const SKILLS = Array.from({ length: 200 }, (_, index) =>
  skill(
    index,
    `Use when working on area ${index}: ${"reviews, releases, incidents and handovers ".repeat(5).trim()}.`,
  ),
);

const START: State = {
  release: 1,
  model: "model-a",
  sessionInstructions: "Track the database migration.",
  skills: SKILLS.slice(0, 150),
  tools: ["exec_command", "read_file", "web_search"],
  goal: null,
};

/**
 * The steps between turns. Each changes state the way production does; the
 * request after it must extend the request before it (with a new tool, the
 * earlier tools must keep their place).
 */
const STEPS: ReadonlyArray<{
  label: string;
  change: (state: State) => State;
  goal?: true;
  toolsChange?: true;
}> = [
  { label: "an ordinary turn", change: (state) => state },
  {
    label: "a release rewords the system prompt and tools",
    change: (state) => ({ ...state, release: 2 }),
  },
  {
    label: "a Skill is installed",
    change: (state) => ({ ...state, skills: [...state.skills, SKILLS[150]!] }),
  },
  {
    label: "a Skill's description is saved",
    change: (state) => ({
      ...state,
      skills: state.skills.map((entry, index) =>
        index === 7 ? { ...entry, description: "Use for the new release checklist." } : entry,
      ),
    }),
  },
  {
    label: "a Skill's files change but its name and description don't",
    change: (state) => ({
      ...state,
      skills: state.skills.map((entry, index) =>
        index === 10 ? { ...entry, version: "v2" } : entry,
      ),
    }),
  },
  { label: "a Skill is removed", change: (state) => ({ ...state, skills: state.skills.slice(1) }) },
  {
    label: "the goal is set",
    change: (state) => ({ ...state, goal: "Finish the migration." }),
    goal: true,
  },
  {
    label: "the session's instructions are edited",
    change: (state) => ({ ...state, sessionInstructions: "Track the migration and its rollback." }),
  },
  { label: "another release", change: (state) => ({ ...state, release: 3 }) },
  { label: "the goal is completed", change: (state) => ({ ...state, goal: null }), goal: true },
  {
    label: "the session's instructions are removed",
    change: (state) => ({ ...state, sessionInstructions: null }),
  },
  {
    label: "a tool is added",
    change: (state) => ({ ...state, tools: [...state.tools, "browser_open"] }),
    toolsChange: true,
  },
  { label: "an ordinary turn after the tool", change: (state) => state },
  {
    label: "several Skills are saved at once",
    change: (state) => ({ ...state, skills: [...state.skills, ...SKILLS.slice(151, 160)] }),
  },
  {
    label: "the session's instructions are set again",
    change: (state) => ({ ...state, sessionInstructions: "Track the database migration." }),
  },
  { label: "an ordinary turn at the end", change: (state) => state },
];

describe("prompt epochs over a long chat", () => {
  test("every request extends the previous one until compaction or a model switch", async () => {
    const chat = session({ promptEpochs: true });
    let state = START;
    let previous = await chat.turn("first turn", state);
    const firstSystem = previous.system;
    for (const step of STEPS) {
      state = step.change(state);
      const next = await chat.turn(step.label, state, step.goal);
      expect({ step: step.label, breaks: prefixBreaks(previous, next, step) }).toEqual({
        step: step.label,
        breaks: [],
      });
      previous = next;
    }
    // The epoch still sends the first request's system prompt: three releases
    // and every instruction edit later.
    expect(previous.system).toBe(firstSystem);
    expect(previous.system).toContain("release 1");
    // The changes arrived as appended items: one full index, then updates.
    expect(chat.writes.fullCatalogs).toBe(1);
    expect(chat.writes.catalogUpdates).toBe(4);
    const conversation = previous.items.join("\n");
    expect(conversation).toContain("Track the migration and its rollback.");
    expect(conversation).toContain("instructions were removed");
    // A Skill whose files changed is named once, so the model reads it again.
    const notices = chat
      .history()
      .map(readSkillUpdatesContext)
      .filter((text) => text !== null);
    expect(notices).toHaveLength(1);
    expect(notices[0]).toContain('{"name":"skill-010"}');
    expect(notices[0]).toContain("read it again with skill_read");
    // What the model reads after the updates is the current index.
    expect(
      sameSkillCatalog(effectiveSkillCatalog(chat.history())!, formatSkillCatalog(state.skills)),
    ).toBe(true);
  });

  test("compaction starts a new epoch with the current prompt and one folded Skill index", async () => {
    const chat = session({ promptEpochs: true });
    let state = START;
    await chat.turn("first turn", state);
    state = { ...state, release: 2, sessionInstructions: "Track the rollback too." };
    state = { ...state, skills: [...state.skills.slice(2), SKILLS[150]!] };
    const beforeCompaction = await chat.turn("changes arrive", state);
    expect(beforeCompaction.system).toContain("release 1");

    chat.compact();
    const compacted = await chat.turn("after compaction", state);
    // The new epoch renders afresh: the current release and instructions.
    expect(compacted.system).toBe(renderSystem(state));
    expect(compacted.tools).toEqual(
      [...state.tools].sort().map((name) => JSON.stringify(renderTool(name, state.release))),
    );
    // Instruction items fold into the system prompt; Skill updates into one full index.
    const items = chat.history().slice(0, -2);
    expect(items.filter((item) => readSessionInstructionsContext(item) !== null)).toEqual([]);
    expect(items.filter((item) => readSkillCatalogUpdateContext(item) !== null)).toEqual([]);
    expect(items.filter((item) => readSkillUpdatesContext(item) !== null)).toEqual([]);
    const indexes = items.map(readSkillCatalogContext).filter((text) => text !== null);
    expect(indexes).toHaveLength(1);
    expect(sameSkillCatalog(indexes[0]!, formatSkillCatalog(state.skills))).toBe(true);

    // The new epoch is as stable as the first one.
    let previous = compacted;
    for (const step of STEPS) {
      state = step.change(state);
      const next = await chat.turn(step.label, state, step.goal);
      expect({ step: step.label, breaks: prefixBreaks(previous, next, step) }).toEqual({
        step: step.label,
        breaks: [],
      });
      previous = next;
    }
    expect(previous.system).toBe(compacted.system);
  });

  test("an edit of long instructions arrives as a line diff; the prefix keeps its bytes", async () => {
    const chat = session({ promptEpochs: true });
    const rules = Array.from({ length: 300 }, (_, i) => `- Rule ${i}: follow the house style.`);
    let state: State = { ...START, sessionInstructions: rules.join("\n") };
    const first = await chat.turn("first turn", state);
    state = {
      ...state,
      sessionInstructions: [
        ...rules.slice(0, 120),
        "- Rule 120: ask before deleting.",
        ...rules.slice(121),
      ].join("\n"),
    };
    const edited = await chat.turn("one rule is replaced", state);
    expect(prefixBreaks(first, edited)).toEqual([]);
    const [item] = chat
      .history()
      .map(readSessionInstructionsContext)
      .filter((text) => text !== null);
    expect(item).toContain("+ - Rule 120: ask before deleting.");
    expect(item).toContain("- - Rule 120: follow the house style.");
    // A diff, not the 300 rules again.
    expect(Buffer.byteLength(item!, "utf8")).toBeLessThan(1_000);
    state = { ...state, sessionInstructions: `${state.sessionInstructions}\n- Rule 300: new.` };
    const again = await chat.turn("a rule is added", state);
    expect(prefixBreaks(edited, again)).toEqual([]);
    const latest = chat
      .history()
      .map(readSessionInstructionsContext)
      .filter((text) => text !== null)
      .at(-1);
    // Cumulative against the epoch: both changes, so it replaces the first item.
    expect(latest).toContain("+ - Rule 120: ask before deleting.");
    expect(latest).toContain("+ - Rule 300: new.");
  });

  test("a model switch has its own epoch, and switching back returns to the first one", async () => {
    const chat = session({ promptEpochs: true });
    let state = START;
    const onA = await chat.turn("first turn", state);
    state = { ...state, release: 2, model: "model-b" };
    const onB = await chat.turn("the model is switched", state);
    expect(onB.system).toBe(renderSystem(state));
    state = { ...state, release: 3 };
    const stillB = await chat.turn("a release on the new model", state);
    expect(prefixBreaks(onB, stillB)).toEqual([]);
    state = { ...state, model: "model-a" };
    const backOnA = await chat.turn("the model is switched back", state);
    // The first model's cache still holds its epoch's prefix.
    expect(backOnA.system).toBe(onA.system);
    expect(backOnA.tools).toEqual(onA.tools);
  });

  test("a Skill update across a model switch is named once, and not again on switching back", async () => {
    const chat = session({ promptEpochs: true });
    let state = START;
    await chat.turn("first turn", state);
    const notices = () =>
      chat
        .history()
        .map(readSkillUpdatesContext)
        .filter((text) => text !== null);
    // A Skill's files change, and the next turn runs on another model that
    // has no epoch yet: the earlier history may hold a read of the old text.
    state = {
      ...state,
      model: "model-b",
      skills: state.skills.map((entry, index) =>
        index === 10 ? { ...entry, version: "v2" } : entry,
      ),
    };
    const onB = await chat.turn("the model is switched after a Skill update", state);
    expect(notices()).toHaveLength(1);
    expect(notices()[0]).toContain(START.skills[10]!.name);
    state = { ...state, model: "model-a" };
    const backOnA = await chat.turn("the model is switched back", state);
    expect(notices()).toHaveLength(1);
    expect(backOnA.items.slice(0, onB.items.length)).toEqual(onB.items);
  });

  test("tools added or reshaped later keep their first-sent text and place across releases", async () => {
    const chat = session({ promptEpochs: true });
    let state = START;
    let previous = await chat.turn("first turn", state);
    const steps: ReadonlyArray<{
      label: string;
      change: (state: State) => State;
      toolsChange?: true;
      expected?: string[];
    }> = [
      {
        label: "a tool that sorts last is added",
        change: (s) => ({ ...s, tools: [...s.tools, "zeta_tool"] }),
        toolsChange: true,
      },
      { label: "a release rewords it", change: (s) => ({ ...s, release: 2 }) },
      {
        label: "a tool that sorts first is added",
        change: (s) => ({ ...s, tools: [...s.tools, "alpha_tool"] }),
        toolsChange: true,
      },
      { label: "another release", change: (s) => ({ ...s, release: 3 }) },
      {
        // Every call the earlier definition allowed still runs, so nothing is sent again.
        label: "a release adds an optional argument to a tool",
        change: (s) => ({ ...s, extended: ["read_file"] }),
      },
      {
        // What the running tool accepts changed: the one break no epoch can avoid.
        label: "a tool's parameters change shape",
        change: (s) => ({ ...s, reshaped: ["read_file"] }),
        expected: ["tools changed"],
      },
      { label: "a release rewords the reshaped tool", change: (s) => ({ ...s, release: 4 }) },
      { label: "an ordinary turn at the end", change: (s) => s },
    ];
    for (const step of steps) {
      state = step.change(state);
      const next = await chat.turn(step.label, state);
      expect({ step: step.label, breaks: prefixBreaks(previous, next, step) }).toEqual({
        step: step.label,
        breaks: step.expected ?? [],
      });
      previous = next;
    }
    const sent = previous.tools.map(
      (tool) => JSON.parse(tool) as { name: string; description: string },
    );
    expect(sent.map((tool) => tool.name)).toEqual([
      "exec_command",
      "read_file",
      "web_search",
      "zeta_tool",
      "alpha_tool",
    ]);
    // Each kept the text of the request that first sent it.
    expect(sent.map((tool) => tool.description.at(-2))).toEqual(["1", "3", "1", "1", "2"]);
  });

  test("the same chat without epochs rewrites its prefix (the harness sees the breaks)", async () => {
    const chat = session({ promptEpochs: false });
    let state = START;
    let previous = await chat.turn("first turn", state);
    const broken: string[] = [];
    for (const step of STEPS) {
      state = step.change(state);
      const next = await chat.turn(step.label, state, step.goal);
      if (prefixBreaks(previous, next, step).length) broken.push(step.label);
      previous = next;
    }
    expect(broken).toEqual([
      "a release rewords the system prompt and tools",
      "the session's instructions are edited",
      "another release",
      "the session's instructions are removed",
      "a tool is added",
      "the session's instructions are set again",
    ]);
    // And every Skill save appended the whole index again.
    expect(chat.writes.fullCatalogs).toBe(5);
    expect(chat.writes.catalogUpdates).toBe(0);
  });

  test("a Skill save appends a small fraction of the index it changes", async () => {
    const withEpochs = session({ promptEpochs: true });
    const without = session({ promptEpochs: false });
    let state = START;
    await withEpochs.turn("first turn", state);
    await without.turn("first turn", state);
    const fullIndexBytes = withEpochs.writes.fullCatalogBytes;
    state = {
      ...state,
      skills: state.skills.map((entry, index) =>
        index === 3 ? { ...entry, description: "Use for the new on-call rota." } : entry,
      ),
    };
    await withEpochs.turn("one Skill saved", state);
    await without.turn("one Skill saved", state);
    const updateBytes = withEpochs.writes.catalogUpdateBytes;
    const reappendedBytes = without.writes.fullCatalogBytes - fullIndexBytes;
    expect(reappendedBytes).toBeGreaterThan(fullIndexBytes * 0.99);
    expect(updateBytes).toBeLessThan(reappendedBytes / 50);
  });
});
