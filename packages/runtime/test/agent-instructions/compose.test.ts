import { describe, expect, test } from "bun:test";
import { DEFAULT_AGENT_INSTRUCTIONS } from "@opengeni/config";
import {
  AGENT_PROMPT_MODULE_IDS,
  allAgentCapabilities,
  noneAgentCapabilities,
  type AgentCapabilityId,
  type AgentRenderer,
  type ResolvedAgentCapabilities,
  type ResolvedAgentConfig,
} from "@opengeni/contracts";
import { testSettings } from "@opengeni/testing/settings";
import {
  AGENT_INSTRUCTIONS_PREAMBLE,
  AGENT_PROMPT_MODULES,
  CODE_SEARCH_DIRECTIVE,
  CODEMODE_PROGRAMMATIC_DIRECTIVE,
  DEFAULT_AGENT_IDENTITY,
  NEUTRAL_AGENT_IDENTITY,
  INSTRUCTION_PRECEDENCE,
  SESSION_INSTRUCTIONS_PREAMBLE,
  agentPromptResourcesFor,
  buildOpenGeniAgent,
  composeModularAgentInstructions,
  inspectPersistentAgentInstructions,
  joinPersistentAgentInstructionLayers,
  resolveAgentIdentity,
  type AgentPromptResources,
} from "../../src/index";
import { ALL_RESOURCES } from "./prompt-sentences";

/**
 * Module ids kept in contracts so stored model-context snapshots still parse,
 * but no longer rendered: secrets are used by reference, nothing is exported
 * (`workspace_environment`), and per-turn attachment guidance travels with the
 * turn's attachment notice so it never changes the cached prefix (`attachments`).
 */
const RETIRED_MODULE_IDS: readonly string[] = ["workspace_environment", "attachments"];

const NO_RESOURCES: AgentPromptResources = {
  managedSandbox: false,
  connectedMachine: false,
  repositories: false,
  gitCredentials: false,
};

function config(
  capabilities: ResolvedAgentCapabilities,
  overrides: Partial<ResolvedAgentConfig> = {},
): ResolvedAgentConfig {
  return {
    version: 1,
    from: "all",
    capabilities,
    unavailable: [],
    identity: null,
    renderer: "opengeni",
    source: "request",
    ...overrides,
  };
}

function compose(
  capabilities: ResolvedAgentCapabilities,
  resources: AgentPromptResources,
  renderer: AgentRenderer = "opengeni",
) {
  return composeModularAgentInstructions({
    capabilities,
    renderer,
    identity: DEFAULT_AGENT_IDENTITY,
    resources,
  });
}

function moduleIds(result: ReturnType<typeof compose>): string[] {
  return (result.layers.find((layer) => layer.id === "operational_contract")?.modules ?? []).map(
    (module) => module.id,
  );
}

/** Text that belongs to exactly one capability or resource (AC12). */
const MARKERS: Record<string, RegExp> = {
  goals:
    /goal_(?:set|complete|update|pause|resume)|goal pause|active goal|goal is active|goal tools|goal\.completed|completing a goal/u,
  knowledge: /knowledge_|instruction_policy|task_note|Knowledge|durable storage/u,
  subagents: /session_(?:events|wait|get|send_message)|child worker|Session coordination|a child,/u,
  artifacts:
    /documents|visualize|sites|document Artifact|an app reaches|saved as an app|a saved app|Apps and native|documents, apps|artifact:<|Visuals in chat/u,
  repositories: /repos\/<host>|pull request|git reset|dirty worktree|gh, glab/u,
  machines: /Connected Machine|\/home\/u\/proj|C:\/repo/u,
  admin: /capability_catalog_search|custom_mcp_setup_request|rig_propose_change|rig_get/u,
  skills: /# Using skills|Skill index/u,
  media: /# Images and video|generate_image|generate_video|image_generation/u,
  sandbox: /apply_patch|exec_command|rg --files|mktemp|sandbox:\/workspace/u,
  secrets: /# Secrets|\{\{secret:/u,
};

describe("modular composer: module selection (AC12)", () => {
  test("none + no resources keeps only identity, base behavior, and runtime mechanics", () => {
    const capabilities = { ...noneAgentCapabilities(), skills: false as const };
    const result = compose(capabilities, NO_RESOURCES);
    expect(moduleIds(result)).toEqual(["base_behavior", "runtime_mechanics"]);
    for (const [name, marker] of Object.entries(MARKERS)) {
      expect({ name, match: result.composed.match(marker)?.[0] ?? null }).toEqual({
        name,
        match: null,
      });
    }
    expect(result.composed).toContain(INSTRUCTION_PRECEDENCE);
    expect(result.composed).toContain("# Runtime mechanics");
    expect(result.composed).toContain("`wait_for_input`");
  });

  test("all + every resource includes every module", () => {
    const result = compose(allAgentCapabilities(), {
      ...ALL_RESOURCES,
      secretReferences: true,
      unattended: true,
    });
    // The rig module is workspace-specific, so it renders after the
    // session-independent modules.
    const expected = AGENT_PROMPT_MODULE_IDS.filter(
      (id) => id !== "renderer_markdown" && !RETIRED_MODULE_IDS.includes(id),
    );
    expect(moduleIds(result)).toEqual([...expected.filter((id) => id !== "rig"), "rig"]);
    for (const marker of Object.values(MARKERS)) expect(result.composed).toMatch(marker);
  });

  test("goal completion retains upstream final-answer guidance only when goals are enabled", () => {
    const enabled = compose(allAgentCapabilities(), NO_RESOURCES).composed;
    const disabled = compose({ ...allAgentCapabilities(), goals: false }, NO_RESOURCES).composed;
    for (const sentence of [
      "Goal completion records short ledger proof, not the user-facing deliverable.",
      "Put the requested answer, or a concise summary and retained artifact link, in goal_complete's reply: it is shown exactly as written and ends the turn, so call goal_complete on its own once you have seen your last results.",
      "Without a reply, finish the same turn with that answer after goal_complete succeeds.",
      "Never use evidence as the final reply.",
      "A later child result after completion is context to integrate, not a reason to stay silent or restart the completed goal.",
      "A task that seems infeasible, missing data or a result you cannot verify is not by itself a reason to pause: try the plausible in-scope alternatives, and if you still pause, name the ones you tried in the rationale.",
      "A definitive missing permission or required human decision can justify an immediate goal pause with evidence and the change needed to resume.",
    ]) {
      expect(enabled).toContain(sentence);
      expect(disabled).not.toContain(sentence);
    }
  });

  const capabilityCases: Array<[AgentCapabilityId, keyof typeof MARKERS, string]> = [
    ["goals", "goals", "goals"],
    ["knowledge", "knowledge", "knowledge"],
    ["subagents", "subagents", "subagents"],
    ["artifacts", "artifacts", "artifacts"],
    ["media", "media", "media"],
    ["workspaceAdmin", "admin", "admin"],
  ];
  for (const [capability, marker, promptModule] of capabilityCases) {
    test(`${capability} toggles only its own text`, () => {
      const off = { ...allAgentCapabilities(), [capability]: false };
      const on = { ...noneAgentCapabilities(), skills: false as const, [capability]: true };
      expect(compose(off, ALL_RESOURCES).composed).not.toMatch(MARKERS[marker]!);
      const enabled = compose(on, NO_RESOURCES);
      expect(enabled.composed).toMatch(MARKERS[marker]!);
      expect(moduleIds(enabled)).toEqual(["base_behavior", "runtime_mechanics", promptModule]);
    });
  }

  test("secrets needs the capability and runtime reference resolution", () => {
    const wired = { ...NO_RESOURCES, secretReferences: true };
    const on = { ...noneAgentCapabilities(), skills: false as const, secrets: true };
    expect(moduleIds(compose(on, wired))).toEqual([
      "base_behavior",
      "runtime_mechanics",
      "secrets",
    ]);
    expect(compose(on, NO_RESOURCES).composed).not.toMatch(MARKERS.secrets!);
    const off = { ...allAgentCapabilities(), secrets: false };
    expect(compose(off, { ...ALL_RESOURCES, secretReferences: true }).composed).not.toMatch(
      MARKERS.secrets!,
    );
  });

  test("skills: read and manage include the skills module; false removes it", () => {
    for (const skills of ["read", "manage"] as const) {
      expect(moduleIds(compose({ ...allAgentCapabilities(), skills }, NO_RESOURCES))).toContain(
        "skills",
      );
    }
    const off = compose({ ...allAgentCapabilities(), skills: false }, NO_RESOURCES);
    expect(off.composed).not.toMatch(MARKERS.skills!);
  });

  const resourceCases: Array<[keyof AgentPromptResources, keyof typeof MARKERS]> = [
    ["repositories", "repositories"],
    ["connectedMachine", "machines"],
    ["managedSandbox", "sandbox"],
  ];
  for (const [resource, marker] of resourceCases) {
    test(`${resource} guidance appears only when the resource is present`, () => {
      const capabilities = allAgentCapabilities();
      const without = { ...ALL_RESOURCES, [resource]: false };
      if (resource === "managedSandbox") without.connectedMachine = false;
      if (resource === "repositories") {
        without.gitCredentials = false;
        without.connectedMachine = false;
      }
      if (resource === "connectedMachine") without.managedSandbox = true;
      expect(compose(capabilities, without).composed).not.toMatch(MARKERS[marker]!);
      expect(
        compose(capabilities, { ...NO_RESOURCES, managedSandbox: true, [resource]: true }).composed,
      ).toMatch(MARKERS[marker]!);
    });
  }

  test("attachment guidance never enters the instructions; it travels with the turn", () => {
    const composed = compose(allAgentCapabilities(), ALL_RESOURCES).composed;
    expect(composed).not.toContain("# Attached files");
    expect(composed).not.toContain(".opengeni/files");
  });

  test("background-command guidance needs a sandbox or Connected Machine", () => {
    for (const capabilities of [allAgentCapabilities(), noneAgentCapabilities()]) {
      const detached = compose(capabilities, NO_RESOURCES).composed;
      expect(detached).not.toContain("## Background commands");
      expect(detached).not.toContain("command_wait");
      expect(detached).not.toContain("command_read");
      expect(detached).not.toContain("a command");
      expect(detached).toContain("`wait_for_input`");
      for (const resources of [
        { ...NO_RESOURCES, managedSandbox: true },
        { ...NO_RESOURCES, connectedMachine: true },
      ]) {
        const attached = compose(capabilities, resources).composed;
        expect(attached).toContain("## Background commands");
        expect(attached).toContain("`command_read`");
        expect(attached).toContain("`command_wait`");
      }
    }
  });

  test("the do-not-poll sentence renders only when finished commands are delivered", () => {
    const sentence = "reports its exit status and output on its own";
    const withoutDelivery = { ...NO_RESOURCES, managedSandbox: true };
    const withDelivery = { ...withoutDelivery, commandCompletionDelivery: true };
    for (const capabilities of [allAgentCapabilities(), noneAgentCapabilities()]) {
      expect(compose(capabilities, withoutDelivery).composed).not.toContain(sentence);
      const delivered = compose(capabilities, withDelivery).composed;
      expect(delivered).toContain(sentence);
      // Follows the terminal-read sentence in the same paragraph.
      expect(delivered).toContain(
        "a running read does not. A command that finishes while you work reports",
      );
    }
    expect(
      compose(allAgentCapabilities(), { ...NO_RESOURCES, commandCompletionDelivery: true })
        .composed,
    ).not.toContain(sentence);
    expect(
      agentPromptResourcesFor(testSettings({ sandboxBackend: "docker" }), [], {}),
    ).toHaveProperty("commandCompletionDelivery", true);
    expect(
      agentPromptResourcesFor(testSettings({ sandboxBackend: "none" }), [], {}),
    ).not.toHaveProperty("commandCompletionDelivery");
  });

  test("a chat with decision cards is told to ask on one, and nothing else changes", () => {
    const reply = "End the turn with a question only when the step is destructive,";
    const card = "Ask the user only when the step is destructive,";
    const rule =
      " Unless you are just talking something through with them, ask with decision_card, never at the end of a reply, even while they are in the chat, then carry on or end your turn.";
    for (const capabilities of [allAgentCapabilities(), noneAgentCapabilities()]) {
      const without = compose(capabilities, NO_RESOURCES).composed;
      const withCards = compose(capabilities, { ...NO_RESOURCES, decisionCards: true }).composed;
      expect(without).toContain(reply);
      expect(without).not.toContain("decision_card");
      expect(withCards.replace(card, reply).replace(rule, "")).toBe(without);
      expect(withCards.length).toBe(without.length + card.length - reply.length + rule.length);
    }
    const settings = testSettings({ sandboxBackend: "docker" });
    expect(agentPromptResourcesFor(settings, [], { decisionCards: true })).toHaveProperty(
      "decisionCards",
      true,
    );
    expect(agentPromptResourcesFor(settings, [], { decisionCards: false })).toEqual(
      agentPromptResourcesFor(settings, [], {}),
    );
  });

  test("a chat that can't get decision_card is told nothing about it", () => {
    const prompt = (decisionCards: boolean) =>
      composeModularAgentInstructions({
        capabilities: allAgentCapabilities(),
        renderer: "opengeni",
        identity: DEFAULT_AGENT_IDENTITY,
        resources: { ...NO_RESOURCES, ...(decisionCards ? { decisionCards } : {}) },
        toolAvailability: { unavailable: ["decision_card"] },
      }).composed;
    expect(prompt(true)).toBe(prompt(false));
  });

  test("sandbox guidance appears for a Connected Machine alone", () => {
    const result = compose(allAgentCapabilities(), { ...NO_RESOURCES, connectedMachine: true });
    expect(moduleIds(result)).toEqual(expect.arrayContaining(["sandbox", "connected_machine"]));
    expect(result.composed).not.toContain("In managed sandboxes, never link directly to `/tmp`");
    expect(result.composed).not.toContain("Provider CLIs such as gh, glab, and az");
    expect(result.composed).not.toContain("Repository resources are mounted");
  });

  test("the rig block follows its resource; a workspace environment never renders", () => {
    const withBoth = compose(allAgentCapabilities(), ALL_RESOURCES).composed;
    expect(withBoth).not.toContain("workspace environment named");
    expect(withBoth).not.toContain("exported in the sandbox shell environment");
    expect(withBoth).not.toContain("DEPLOY_KEY");
    expect(withBoth).not.toContain("# Workspace environment");
    expect(withBoth).toContain("rig_propose_change");
    const noAdmin = compose(
      { ...allAgentCapabilities(), workspaceAdmin: false },
      ALL_RESOURCES,
    ).composed;
    expect(noAdmin).toContain('This session uses sandbox environment "python"');
    expect(noAdmin).not.toMatch(/rig_propose_change|rig_get/u);
    const none = compose(allAgentCapabilities(), NO_RESOURCES).composed;
    expect(none).not.toContain("workspace environment named");
    expect(none).not.toContain("sandbox environment");
  });

  test("every module id has exactly one module definition in composition order", () => {
    expect([
      "base_behavior",
      "runtime_mechanics",
      ...AGENT_PROMPT_MODULES.map((m) => m.id),
    ]).toEqual(AGENT_PROMPT_MODULE_IDS.filter((id) => !RETIRED_MODULE_IDS.includes(id)));
  });
});

describe("modular composer: secrets module (AG-2)", () => {
  const WIRED: AgentPromptResources = { ...NO_RESOURCES, secretReferences: true };
  const SECRETS_ONLY = {
    ...noneAgentCapabilities(),
    skills: "read" as const,
    humanInput: true,
    secrets: true,
  };

  function secretsSection(
    capabilities: ResolvedAgentCapabilities,
    unavailable: readonly string[] = [],
  ): string | undefined {
    const composed = composeModularAgentInstructions({
      capabilities,
      renderer: "opengeni",
      identity: DEFAULT_AGENT_IDENTITY,
      resources: WIRED,
      toolAvailability: { unavailable: unavailable as never },
    }).composed;
    const start = composed.indexOf("# Secrets\n");
    if (start === -1) return undefined;
    const end = composed.indexOf("\n\n# ", start + 1);
    return composed.slice(start, end === -1 ? undefined : end);
  }

  test("renders the exact text: a heading and at most six lines", () => {
    const section = secretsSection(SECRETS_ONLY)!;
    expect(section).toBe(
      [
        "# Secrets",
        "",
        "- Use saved passwords, keys and codes by reference: `{{secret:Item}}`, `{{secret:Item/field}}` or `{{secret:Vault/Item/field}}`, plus `/otp` for the current one-time code (`{{secret:GitHub/otp}}`). A reference is replaced by its value where something runs: shell commands, files, browser typing and connector tool calls. Built-in workspace tools that store or send text (messages to other sessions, schedules, goals, notes, Slack or social posts) keep the reference as text, and the work that receives it resolves it when it runs something. Write `\\{{secret:Item}}` to keep a reference as literal text, in files as well as commands, for example to document one or to pass one on through `ogtool call`. Find saved items and their ready references with `secret_search`.",
        "- Sign in yourself, in this order: reuse a saved browser session; sign in with the saved login and its `/otp` code; after signing in, enroll your own 2FA and save it with `secret_save`; get email or SMS codes through connected tools; when the task allows creating accounts, create the account without asking, saving a generated password with `secret_save` first.",
        '- Never ask for passwords, keys or codes in chat or in a plain text question. Ask only for what only the user has, with a `kind: "secret"` question in `request_human_input`; a tool error about a missing secret already contains that call, so make it, adjusting only `saveTo` or `prompt`, and continue with the returned reference.',
        "- Hand the browser to the user with `interaction_request_human` only for push approvals or hardware keys.",
        "- For playbooks, read the `secrets` Skill.",
      ].join("\n"),
    );
    const lines = section.split("\n").filter((line) => line.trim().length > 0);
    expect(lines[0]).toBe("# Secrets");
    expect(lines.length - 1).toBeLessThanOrEqual(6);
  });

  test("stays within six lines for every capability and tool combination", () => {
    for (const humanInput of [false, true])
      for (const skills of [false, "read"] as const)
        for (const unavailable of [[], ["secret_search", "secret_save"]]) {
          const section = secretsSection({ ...SECRETS_ONLY, humanInput, skills }, unavailable)!;
          const lines = section.split("\n").filter((line) => line.trim().length > 0);
          expect(lines.length - 1).toBeLessThanOrEqual(6);
          expect(section).toContain("Never ask for passwords, keys or codes in chat");
          // The CAPTCHA rule lives with the browser and computer entry tools.
          expect(section).not.toContain("CAPTCHA");
        }
  });

  test("is absent without the capability or without runtime reference resolution", () => {
    expect(secretsSection({ ...SECRETS_ONLY, secrets: false })).toBeUndefined();
    const unwired = compose(SECRETS_ONLY, NO_RESOURCES).composed;
    expect(unwired).not.toContain("# Secrets");
    expect(unwired).not.toContain("{{secret:");
    const off = compose({ ...allAgentCapabilities(), secrets: false }, ALL_RESOURCES).composed;
    expect(off).not.toMatch(MARKERS.secrets!);
    expect(off).not.toContain('`kind: "secret"`');
  });

  test("each tool-naming clause follows its tool", () => {
    const noSearch = secretsSection(SECRETS_ONLY, ["secret_search"])!;
    expect(noSearch).not.toContain("secret_search");
    expect(noSearch).not.toContain("secrets");
    expect(noSearch).toContain("{{secret:Item}}");

    const noSave = secretsSection(SECRETS_ONLY, ["secret_save"])!;
    expect(noSave).not.toContain("secret_save");
    expect(noSave).not.toContain("create the account");
    expect(noSave).not.toContain("enroll your own 2FA");
    expect(noSave).toContain(
      "Sign in yourself, in this order: reuse a saved browser session; sign in with the saved login and its `/otp` code; get email or SMS codes through connected tools.",
    );

    const noHandoff = secretsSection(SECRETS_ONLY, ["interaction_request_human"])!;
    expect(noHandoff).not.toContain("interaction_request_human");
    expect(noHandoff).not.toContain("Hand the browser");

    const noHumanInput = secretsSection({ ...SECRETS_ONLY, humanInput: false })!;
    expect(noHumanInput).not.toContain("request_human_input");
    expect(noHumanInput).toContain(
      "Never ask for passwords, keys or codes in chat or in a plain text question.",
    );

    const noSkills = secretsSection({ ...SECRETS_ONLY, skills: false })!;
    expect(noSkills).not.toContain("secrets");
  });

  test("integration setup points to the secret question only with secrets and human input", () => {
    const sentence =
      'For a password, key or code only the user has, use a `kind: "secret"` question in `request_human_input`; you get a saved reference back, never the value.';
    const admin = { ...noneAgentCapabilities(), skills: false as const, workspaceAdmin: true };
    const both = compose({ ...admin, secrets: true, humanInput: true }, NO_RESOURCES).composed;
    expect(both).toContain(`Never invent URLs or request credentials in chat. ${sentence}`);
    expect(
      compose({ ...admin, secrets: true, humanInput: false }, NO_RESOURCES).composed,
    ).not.toContain(sentence);
    expect(
      compose({ ...admin, secrets: false, humanInput: true }, NO_RESOURCES).composed,
    ).not.toContain(sentence);
  });

  test("the secrets section is session-stable and changes nothing else", () => {
    const settings = testSettings();
    const options = {
      agentConfig: config(allAgentCapabilities()),
      codemodeAvailable: true,
      agentPromptResources: ALL_RESOURCES,
    };
    const first = inspectPersistentAgentInstructions(settings, options).composed;
    expect(inspectPersistentAgentInstructions(settings, options).composed).toBe(first);
    expect(first).toContain("# Secrets");
    const unwired = inspectPersistentAgentInstructions(settings, {
      ...options,
      agentPromptResources: { ...options.agentPromptResources, secretReferences: false },
    }).composed;
    const section = first.slice(
      first.indexOf("# Secrets"),
      first.indexOf("\n\n# ", first.indexOf("# Secrets")) + 2,
    );
    expect(unwired).toBe(first.replace(section, ""));
  });
});

describe("modular composer: renderer (AC15)", () => {
  test("markdown removes sandbox:/artifact: link rules and visual rules", () => {
    const markdown = compose(allAgentCapabilities(), ALL_RESOURCES, "markdown");
    expect(moduleIds(markdown)[2]).toBe("renderer_markdown");
    for (const rule of [
      "](sandbox:",
      "](artifact:",
      "Clickable file links",
      "## File links",
      "Visuals in chat",
      "Use inline HTML when",
      "Display images with",
      "Source-code navigation may still use workspace file links.",
    ]) {
      expect(markdown.composed).not.toContain(rule);
    }
    expect(markdown.composed).toContain("# Links and rendering");
    // Delivery rules that do not depend on the renderer stay.
    expect(markdown.composed).toContain("Create a document Artifact only when");
    expect(markdown.composed).toContain(
      "Apps and native documents keep their tool-returned canonical links.",
    );

    const opengeni = compose(allAgentCapabilities(), ALL_RESOURCES, "opengeni");
    expect(opengeni.composed).toContain("](sandbox:");
    expect(opengeni.composed).not.toContain("# Links and rendering");
  });
});

describe("modular composer: text that needs attached compute", () => {
  const SANDBOX: AgentPromptResources = { ...NO_RESOURCES, managedSandbox: true };
  const MACHINE: AgentPromptResources = { ...NO_RESOURCES, connectedMachine: true };
  // Sandbox files, publishing new files, workspace file links, sandbox paths,
  // background commands and CLI lists exist only with a sandbox or machine.
  // Apps are created from inline HTML by the app tools, so they stay.
  const COMPUTE_ONLY = [
    "edited in the sandbox with ordinary tools",
    "do not write a sandbox Markdown report first",
    "A sandbox path, a raw file ID",
    "fall back to a sandbox link",
    "source-code navigation",
    "Publish files you deliberately deliver",
    "Source-code navigation may still use workspace file links.",
    "or a sandbox path for a published artifact reference",
    "For a sandbox image, publish the file first",
    "Audit reads do not acknowledge command completion.",
    "holding the inference and sandbox",
    "sandbox CLI lists",
  ];
  // Said only without compute, where the sandbox file-format sentence is gone.
  const NO_COMPUTE_ONLY = [
    "export the native document if the artifact export tool lists that format",
  ];
  const KEPT = [
    "# Documents, files, and visuals",
    "Create a document Artifact only when",
    "## Visuals in chat",
    "Never substitute a storage URL",
    "Inline HTML stays in chat unless explicitly saved as an app.",
    "read the sites Skill",
    "Apps and native documents keep their tool-returned canonical links.",
    "documents, apps, and visuals",
    "an app reaches the model and workspace tools",
    "# Session coordination",
    "Decide the design before building it.",
    "# Images and video",
  ];

  test("renders with a sandbox or a Connected Machine and is left out without one", () => {
    const without = compose(allAgentCapabilities(), NO_RESOURCES).composed;
    for (const resources of [SANDBOX, MACHINE]) {
      const withCompute = compose(allAgentCapabilities(), resources).composed;
      for (const text of COMPUTE_ONLY) expect(withCompute).toContain(text);
      for (const text of NO_COMPUTE_ONLY) expect(withCompute).not.toContain(text);
      for (const text of KEPT) expect(withCompute).toContain(text);
    }
    for (const text of COMPUTE_ONLY) expect(without).not.toContain(text);
    for (const text of NO_COMPUTE_ONLY) expect(without).toContain(text);
    for (const text of KEPT) expect(without).toContain(text);
    expect(without).toContain("Do not invent an artifact reference or claim success.");
    expect(without).toContain(
      "Ordinary in-chat answers, brief progress updates, and internal worker findings do not become report deliverables merely because they contain Markdown.",
    );
    expect(without).toContain("integration catalogs do not enumerate it.");
    expect(without).toContain("rather than looping while holding the inference.");
  });

  test("a smaller configuration without compute drops the same text", () => {
    const features = {
      ...noneAgentCapabilities(),
      artifacts: true,
      media: true,
      subagents: true,
      goals: true,
    };
    const without = compose(features, NO_RESOURCES).composed;
    const withCompute = compose(features, SANDBOX).composed;
    for (const text of COMPUTE_ONLY) expect(without).not.toContain(text);
    for (const text of NO_COMPUTE_ONLY) expect(without).toContain(text);
    expect(withCompute).toContain("edited in the sandbox with ordinary tools");
    expect(withCompute).toContain("For a sandbox image, publish the file first");
  });

  test("the markdown renderer without compute keeps only renderer-neutral delivery rules", () => {
    const markdown = compose(allAgentCapabilities(), NO_RESOURCES, "markdown").composed;
    for (const text of COMPUTE_ONLY) expect(markdown).not.toContain(text);
    expect(markdown).toContain(
      "Apps and native documents keep their tool-returned canonical links.",
    );
    expect(markdown).not.toContain("Inline HTML stays in chat");
  });

  test("the image paragraph names no sandbox path without compute, with or without file publishing", () => {
    for (const unavailable of [[], ["sandbox_file_publish"]] as const) {
      const render = (resources: AgentPromptResources) =>
        composeModularAgentInstructions({
          capabilities: allAgentCapabilities(),
          renderer: "opengeni",
          identity: DEFAULT_AGENT_IDENTITY,
          resources,
          toolAvailability: { unavailable: [...unavailable] },
        }).composed;
      const without = render(NO_RESOURCES);
      expect(without).toContain(
        "Display images with ![descriptive alt text](artifact:<artifactId>).",
      );
      expect(without).not.toContain("A sandbox path is not an inline image source.");
      expect(without).not.toContain("a sandbox path is not an inline image source.");
      expect(render(SANDBOX)).toMatch(/[Aa] sandbox path is not an inline image source\./u);
    }
  });

  test("the verification rule names goals and Skills only when the session has them", () => {
    const rule = (capabilities: ResolvedAgentCapabilities) =>
      compose(capabilities, NO_RESOURCES)
        .composed.split("\n")
        .find((line) => line.startsWith("- Match verification"))!;
    expect(rule(allAgentCapabilities())).toContain(
      "requested by the goal, user, or applicable Skill are substantive work",
    );
    expect(rule(allAgentCapabilities())).toContain(
      "without dropping the full completion audit or required evidence.",
    );
    const noGoals = rule({ ...allAgentCapabilities(), goals: false });
    expect(noGoals).toContain("requested by the user or applicable Skill are substantive work");
    expect(noGoals).toContain("without dropping required evidence.");
    const none = rule({ ...noneAgentCapabilities(), skills: false });
    expect(none).toContain("requested by the user are substantive work");
    expect(none).not.toMatch(/goal|Skill|completion audit/u);
    // Compute does not change the rule: a sandbox session without goals gets
    // the same goal-free wording.
    const sandboxNoGoals = compose({ ...allAgentCapabilities(), goals: false }, SANDBOX)
      .composed.split("\n")
      .find((line) => line.startsWith("- Match verification"))!;
    expect(sandboxNoGoals).toBe(noGoals);
    const sandboxGoals = compose(allAgentCapabilities(), SANDBOX)
      .composed.split("\n")
      .find((line) => line.startsWith("- Match verification"))!;
    expect(sandboxGoals).toBe(rule(allAgentCapabilities()));
  });
});

describe("modular composer: identity and precedence (AC12, AC14)", () => {
  test("identity tiers replace each other in order", () => {
    const deploymentTemplate = "You are Deploy Bot. {{core}}";
    expect(
      resolveAgentIdentity({
        sessionIdentity: "Session identity.",
        workspaceIdentity: "Workspace identity.",
        deploymentTemplate,
      }),
    ).toBe("Session identity.");
    expect(resolveAgentIdentity({ workspaceIdentity: "Acme. {{core}}", deploymentTemplate })).toBe(
      "Acme.",
    );
    expect(resolveAgentIdentity({ deploymentTemplate })).toBe("You are Deploy Bot.");
    expect(resolveAgentIdentity({ deploymentTemplate: DEFAULT_AGENT_INSTRUCTIONS })).toBe(
      DEFAULT_AGENT_IDENTITY,
    );
    expect(resolveAgentIdentity({})).toBe(DEFAULT_AGENT_IDENTITY);
  });

  test("an identity replaces only the identity slot", () => {
    const settings = testSettings();
    const base = config(allAgentCapabilities());
    const standard = inspectPersistentAgentInstructions(settings, { agentConfig: base });
    const custom = inspectPersistentAgentInstructions(settings, {
      agentConfig: { ...base, identity: "You are Acme Assistant." },
    });
    expect(custom.layers[0]).toMatchObject({ id: "identity", content: "You are Acme Assistant." });
    expect(custom.composed).not.toContain("Opengeni workspace agent");
    expect(custom.layers.slice(1)).toEqual(standard.layers.slice(1));
  });

  test("workspace identity survives an active instruction policy (D9)", () => {
    const inspection = inspectPersistentAgentInstructions(testSettings(), {
      agentConfig: config(allAgentCapabilities()),
      workspaceAgentIdentity: "You are Acme Assistant. {{core}}",
      workspaceGovernance: "Active workspace governance follows.\n\nWorkspace charter: be kind.",
    });
    expect(inspection.layers.map((layer) => layer.id)).toEqual([
      "identity",
      "operational_contract",
      "workspace_governance",
    ]);
    expect(inspection.layers[0]?.content).toBe("You are Acme Assistant.");
    expect(inspection.composed).toContain("Workspace charter: be kind.");
  });

  test("layer order: identity, contract, directives, governance, memory, session last", () => {
    const inspection = inspectPersistentAgentInstructions(testSettings(), {
      agentConfig: config(allAgentCapabilities()),
      codemodeAvailable: true,
      codeSearchAvailable: true,
      gitCredentialBindings: [
        { credentialBindingId: "a", provider: "github", token: "x" },
        { credentialBindingId: "b", provider: "github", token: "y" },
      ],
      workspaceGovernance: "GOVERNANCE",
      workspaceMemory: "MEMORY",
      sessionInstructions: "Always answer in exactly one sentence.",
    });
    expect(inspection.layers.map((layer) => layer.id)).toEqual([
      "identity",
      "operational_contract",
      "codemode",
      "code_search",
      "git_bindings",
      "workspace_governance",
      "workspace_memory",
      "session_instructions",
    ]);
    expect(inspection.composed).toBe(joinPersistentAgentInstructionLayers(inspection.layers));
    expect(inspection.composed).toContain(CODEMODE_PROGRAMMATIC_DIRECTIVE);
    expect(inspection.composed).toContain(CODE_SEARCH_DIRECTIVE);
    expect(
      inspection.composed.endsWith(
        `${SESSION_INSTRUCTIONS_PREAMBLE}Always answer in exactly one sentence.`,
      ),
    ).toBe(true);
    expect(inspection.composed.indexOf(INSTRUCTION_PRECEDENCE)).toBeLessThan(
      inspection.composed.indexOf("# Personality"),
    );
  });
});

describe("modular composer: prompt-cache stability", () => {
  test("composition is deterministic and the prefix ignores per-turn context", () => {
    const settings = testSettings();
    const options = {
      agentConfig: config(allAgentCapabilities()),
      codemodeAvailable: true,
      agentPromptResources: ALL_RESOURCES,
    };
    const first = inspectPersistentAgentInstructions(settings, options);
    const second = inspectPersistentAgentInstructions(settings, options);
    expect(second.composed).toBe(first.composed);
    const withContext = inspectPersistentAgentInstructions(settings, {
      ...options,
      workspaceGovernance: "GOVERNANCE v2",
      workspaceMemory: "MEMORY",
      sessionInstructions: "SESSION",
    });
    expect(withContext.composed.startsWith(first.composed)).toBe(true);
  });

  test("resource facts come from the build resources and options", () => {
    const settings = testSettings({ sandboxBackend: "docker" });
    expect(
      agentPromptResourcesFor(
        settings,
        [
          { kind: "repository", uri: "https://github.com/acme/app" },
          { kind: "file", fileId: "11111111-1111-4111-8111-111111111111" },
        ] as never,
        { gitTokenSeeds: { github: "t" } },
      ),
    ).toEqual({
      managedSandbox: true,
      connectedMachine: false,
      repositories: true,
      gitCredentials: true,
      commandCompletionDelivery: true,
    });
    // The kind of compute is the deployment's: moving the session to a
    // Connected Machine leaves the facts (and the system prompt) unchanged.
    expect(
      agentPromptResourcesFor(settings, [{ kind: "repository", uri: "x" }] as never, {
        activeSandboxBackend: "selfhosted",
      }),
    ).toEqual(agentPromptResourcesFor(settings, [{ kind: "repository", uri: "x" }] as never, {}));
    expect(
      agentPromptResourcesFor(
        testSettings({ sandboxBackend: "selfhosted" }),
        [{ kind: "repository", uri: "x" }] as never,
        { activeSandboxBackend: "selfhosted" },
      ),
    ).toEqual({
      managedSandbox: false,
      connectedMachine: true,
      repositories: false,
      gitCredentials: false,
      commandCompletionDelivery: true,
    });
    // A chat created on a Connected Machine keeps those facts on the managed
    // sandbox the worker routes it to (the route rewrote the settings' backend).
    expect(
      agentPromptResourcesFor(settings, [{ kind: "repository", uri: "x" }] as never, {
        activeSandboxBackend: "docker",
        homeSandboxBackend: "selfhosted",
      }),
    ).toEqual(
      agentPromptResourcesFor(
        testSettings({ sandboxBackend: "selfhosted" }),
        [{ kind: "repository", uri: "x" }] as never,
        { activeSandboxBackend: "selfhosted" },
      ),
    );
    // Compute itself still follows the turn.
    expect(
      agentPromptResourcesFor(settings, [], { activeSandboxBackend: "none" }).managedSandbox,
    ).toBe(false);
    expect(
      agentPromptResourcesFor(settings, [{ kind: "repository", uri: "x" }] as never, {}),
    ).toEqual(
      agentPromptResourcesFor(
        settings,
        [
          { kind: "repository", uri: "x" },
          { kind: "file", fileId: "11111111-1111-4111-8111-111111111111" },
        ] as never,
        {},
      ),
    );
    expect(agentPromptResourcesFor(testSettings({ sandboxBackend: "none" }), [], {})).toEqual(
      NO_RESOURCES,
    );
  });

  test("buildOpenGeniAgent uses the modular composer only with a configuration", () => {
    const settings = testSettings({ sandboxBackend: "none" });
    const legacy = buildOpenGeniAgent(settings, [], {});
    const modular = buildOpenGeniAgent(settings, [], {
      agentConfig: config(noneAgentCapabilities(), { from: "none", renderer: "markdown" }),
    });
    expect(String(legacy.instructions)).toStartWith("You are an agent for the current workspace.");
    // "none" shares no workspace, so the default identity is the neutral one.
    expect(String(modular.instructions)).toStartWith(NEUTRAL_AGENT_IDENTITY);
    expect(String(modular.instructions)).toContain("# Links and rendering");
    expect(String(modular.instructions)).not.toMatch(MARKERS.knowledge!);
    // A capability-free modular prompt is a little over half the legacy one
    // (17.1k vs 34.2k chars). The bound was "< half" until the secrets overhaul
    // trimmed 329 chars of retired Variable Set text from the legacy prompt
    // alone; the modular prompt did not grow.
    expect(String(modular.instructions).length).toBeLessThan(
      String(legacy.instructions).length * 0.55,
    );
  });
});

test("final answers disclose material gaps even with a custom persona or no tools", () => {
  const settings = testSettings({ sandboxBackend: "none" });
  for (const options of [
    {},
    { instructionsTemplate: "Custom legacy persona" },
    { agentConfig: config(noneAgentCapabilities(), { from: "none", identity: "Custom agent" }) },
    { agentConfig: config(allAgentCapabilities()) },
  ]) {
    const { composed } = inspectPersistentAgentInstructions(settings, options);
    const finalAnswer = composed.split("## Final answer\n")[1]!.split("\n### Formatting rules")[0]!;
    expect(finalAnswer).toContain("compare what you did and verified with what the user asked for");
    expect(finalAnswer).toContain("If a gap or substitution changes what the user can rely on");
    expect(finalAnswer).toContain("in the final answer even if you mentioned it earlier");
    expect(finalAnswer).toContain("Omit setbacks that didn't affect the result.");
  }
});

describe("deployment environment instructions", () => {
  test("survive workspace and child identity overrides, governance and legacy rendering", () => {
    const settings = testSettings({
      deploymentAgentInstructions: "Read /operator/AGENTS.md before host work.",
    });
    for (const identity of [null, "Research specialist", "Child critic"]) {
      const result = inspectPersistentAgentInstructions(settings, {
        agentConfig: { ...config(allAgentCapabilities()), identity },
        workspaceAgentIdentity: "Project workspace",
        workspaceGovernance: "Project charter",
        sessionInstructions: "Investigate the dataset",
      });
      expect(result.composed).toContain(
        "# Deployment environment\n\nRead /operator/AGENTS.md before host work.",
      );
      expect(result.composed).toContain(identity ?? "Project workspace");
      expect(result.composed).toContain("Project charter");
      expect(result.composed.match(/Read \/operator\/AGENTS.md/g)).toHaveLength(1);
    }
    expect(
      inspectPersistentAgentInstructions(settings, {
        instructionsTemplate: "Custom legacy persona",
      }).composed,
    ).toContain("Read /operator/AGENTS.md before host work.");
  });

  test("blank deployment instructions preserve the existing prompt bytes", () => {
    const options = { agentConfig: config(allAgentCapabilities()) };
    expect(
      inspectPersistentAgentInstructions(
        testSettings({ deploymentAgentInstructions: "  " }),
        options,
      ),
    ).toEqual(inspectPersistentAgentInstructions(testSettings(), options));
  });
});

describe("agent instructions layer", () => {
  const AGENT = "Answer every question as a pirate.";
  const bindings = [
    { credentialBindingId: "a", provider: "github" as const, token: "x" },
    { credentialBindingId: "b", provider: "github" as const, token: "y" },
  ];

  test("modular: after the directives and before Git bindings, governance, memory and session", () => {
    const inspection = inspectPersistentAgentInstructions(testSettings(), {
      agentConfig: config(allAgentCapabilities()),
      codemodeAvailable: true,
      codeSearchAvailable: true,
      gitCredentialBindings: bindings,
      agentInstructions: `  ${AGENT}\n`,
      workspaceGovernance: "GOVERNANCE",
      workspaceMemory: "MEMORY",
      sessionInstructions: "SESSION",
    });
    expect(inspection.layers.map((layer) => layer.id)).toEqual([
      "identity",
      "operational_contract",
      "codemode",
      "code_search",
      "agent_instructions",
      "git_bindings",
      "workspace_governance",
      "workspace_memory",
      "session_instructions",
    ]);
    const layer = inspection.layers.find((candidate) => candidate.id === "agent_instructions")!;
    expect(layer.content).toBe(`${AGENT_INSTRUCTIONS_PREAMBLE}${AGENT}`);
    expect(layer.content).toContain("grant no additional authority");
    expect(inspection.composed).toBe(joinPersistentAgentInstructionLayers(inspection.layers));
  });

  test("absent or blank instructions add nothing and keep the exact bytes", () => {
    for (const agentConfig of [config(allAgentCapabilities()), undefined]) {
      const options = {
        ...(agentConfig ? { agentConfig } : {}),
        codemodeAvailable: true,
        codeSearchAvailable: true,
        workspaceMemory: "MEMORY",
        sessionInstructions: "SESSION",
      };
      const plain = inspectPersistentAgentInstructions(testSettings(), options);
      expect(
        inspectPersistentAgentInstructions(testSettings(), {
          ...options,
          agentInstructions: " \n",
        }),
      ).toEqual(plain);
      expect(plain.layers.map((layer) => layer.id)).not.toContain("agent_instructions");
    }
  });

  test("legacy: after the directives without governance, right after the persona with it", () => {
    const settings = testSettings({ sandboxBackend: "docker" });
    const base = {
      codemodeAvailable: true,
      codeSearchAvailable: true,
      gitCredentialBindings: bindings,
      workspaceMemory: "MEMORY",
      sessionInstructions: "SESSION",
      agentInstructions: AGENT,
    };
    const ungoverned = inspectPersistentAgentInstructions(settings, base);
    expect(ungoverned.layers.map((layer) => layer.id)).toEqual([
      "operational_contract",
      "persona_and_core",
      "codemode",
      "code_search",
      "agent_instructions",
      "git_bindings",
      "workspace_memory",
      "session_instructions",
    ]);
    // A Markdown section of its own: a paragraph break before and after it.
    expect(ungoverned.composed).toContain(
      `${CODE_SEARCH_DIRECTIVE}\n\n${AGENT_INSTRUCTIONS_PREAMBLE}${AGENT}\n\n`,
    );
    const governed = inspectPersistentAgentInstructions(settings, {
      ...base,
      workspaceGovernance: "GOVERNANCE",
    });
    expect(governed.layers.map((layer) => layer.id).slice(0, 4)).toEqual([
      "operational_contract",
      "persona_and_core",
      "agent_instructions",
      "workspace_governance",
    ]);
    // Removing the layer gives back the historical legacy bytes.
    const { agentInstructions: _omitted, ...legacy } = base;
    expect(inspectPersistentAgentInstructions(settings, legacy).composed.includes(AGENT)).toBe(
      false,
    );
    expect(
      joinPersistentAgentInstructionLayers(
        ungoverned.layers
          .filter((layer) => layer.id !== "agent_instructions")
          .map(({ joinBefore: _join, ...layer }) => layer),
      ),
    ).toBe(inspectPersistentAgentInstructions(settings, legacy).composed);
  });
});
