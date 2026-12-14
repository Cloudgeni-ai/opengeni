import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { noneAgentCapabilities, type ResolvedAgentConfig } from "@opengeni/contracts";
import { testSettings } from "@opengeni/testing/settings";
import { inspectPersistentAgentInstructions, type BuildAgentOptions } from "../../src/index";
import { MODULAR_PARITY_CASES, PARITY_SETTINGS } from "./modular-parity-cases";

/**
 * `length:sha256` of each case, recorded from the composer before the
 * pay-for-what-is-relevant gates. A session with every gated feature present
 * must keep these bytes; only a reviewed instruction change updates them. The
 * "none-with-features" cases gained documents when the chat-by-default rule
 * began to follow them; their bytes come from the composer just before that.
 * They also have workspace connectors, a setup-card source, since the
 * setup-card sentence began to follow those; that added no other text.
 * Every case lost the wait rules that the `wait_for_input` description now
 * states once (the prompt changelog); nothing else changed.
 * The cases without compute (`/none`) later lost the sandbox-only text of the
 * documents, files and session-coordination guidance (the prompt changelog).
 * Every locked case has goals on, so every case with a sandbox or Connected
 * Machine kept its bytes; a session with compute but without goals gets the
 * goal-free verification rule (compose.test.ts).
 * Cases with workspace connectors but without workspace admin later gained
 * the short "# Integration setup" section for the Connect card tool, which
 * now comes with workspace connectors too (the prompt changelog); nothing
 * else changed.
 * Every case with documents later called Sites apps (the prompt changelog);
 * nothing else changed.
 * Every case with a sandbox or Connected Machine later gained the
 * install-a-missing-library bullet, and Connected Machine cases its
 * no-sudo bullet (the prompt changelog); nothing else changed.
 * Cases with Knowledge later pinned the retrieval guidance production
 * already sent before its setting was retired (the prompt changelog).
 * Cases with Knowledge later sent lasting personal preferences to personal
 * instructions (the prompt changelog); nothing else changed.
 * Every case later named `tool_invoke` before the tool's own name in the
 * tool-discovery sentence (the prompt changelog); nothing else changed.
 */
const LOCKED: Record<string, string> = {
  "all/none": "31778:3a3c448c7f358fd99743f5249a843efa97fc36d0603bbe2a8ca68acdb36ae067",
  "all/docker": "37346:07fad7ac84568b5220f24eef25f63fe748654edba25401e8b19851d1701ecf7b",
  "all/selfhosted": "39144:87042e018fcac9e6e0f64ef43b4cb4e27d1f77da0e97e5aa14f6c0c65e2bf71e",
  "all/markdown/none": "30804:134065252c031f935f7d6570fa87aaf1295c7488d80847fe1c2f903e39191bd0",
  "all/markdown/docker": "35159:86715d8da57f89d4502d329c789e441aa8b1b58184bfd0989f63437fc8efa6ff",
  "all/markdown/selfhosted":
    "36810:b55ad8262b4758727a4be851fc6cd5e3677ff052510129d6d6c33d53dba020e1",
  "all/unattended/none": "32185:1b2ec7ab6ad6664e21c0f7cca82791db83eb783c11d3c6348be33ace529f6ede",
  "all/unattended/docker": "37753:7ebe2b8a95825c6d0b031106741c5f3d99365ae69ca06b9a6b486fad47ceb40a",
  "all/unattended/selfhosted":
    "39551:ea622849a22ac040a1bb047a9fff5e9e12ac388ec57d07ff253b487224ef1acc",
  "all/secret-references/none":
    "33399:ec84fd48e4b6b9ee4943e05bfd638b43b5082154698bb0e0de0b3a7d584521c7",
  "all/secret-references/docker":
    "38967:6d31c6be14e434fbf490db5ac58eb7d4a8375893cc97bddcee7234820c77f3f1",
  "all/secret-references/selfhosted":
    "40765:a44a07bdf0130315beee570e3d1ebcf11bc52f23fa49da6b406d5bfbeff2297d",
  "all/skills-read/none": "31778:3a3c448c7f358fd99743f5249a843efa97fc36d0603bbe2a8ca68acdb36ae067",
  "all/skills-read/docker":
    "37346:07fad7ac84568b5220f24eef25f63fe748654edba25401e8b19851d1701ecf7b",
  "all/skills-read/selfhosted":
    "39144:87042e018fcac9e6e0f64ef43b4cb4e27d1f77da0e97e5aa14f6c0c65e2bf71e",
  "all/identity/none": "31498:ea60fb4cdc13ec2140c381bcf7f5bc5d684af0605ed4f4cd0b74b4414d387157",
  "all/identity/docker": "37066:278f449b7bddc1897d9ae80d06b4ecd2378af5e4726d986adf7e26094f0dc141",
  "all/identity/selfhosted":
    "38864:9bd48548c981e35513d2e17b13a788d4dac1c2e5b787c7726599513fff319ae0",
  "all-without-humanInput/none":
    "31624:9836dca28327c2cf69acccbe56b095d9e4e8b80a5b7e1b0facb310c056045904",
  "all-without-humanInput/docker":
    "37192:7cc4f1cee434710a755228c0f04b6972a6e1939f374417064fff143357d5a3e0",
  "all-without-humanInput/selfhosted":
    "38990:f4d5d424a46ad64976d60e5fd77d98b0ed57684685370ff28090ad97c150b3a3",
  "all-without-notifications/none":
    "31778:3a3c448c7f358fd99743f5249a843efa97fc36d0603bbe2a8ca68acdb36ae067",
  "all-without-notifications/docker":
    "37346:07fad7ac84568b5220f24eef25f63fe748654edba25401e8b19851d1701ecf7b",
  "all-without-notifications/selfhosted":
    "39144:87042e018fcac9e6e0f64ef43b4cb4e27d1f77da0e97e5aa14f6c0c65e2bf71e",
  "all-without-media/none":
    "30881:45dea0970a015d314e5d6d1d17de8277cb2ec13bec692f87c378cd62997f37d4",
  "all-without-media/docker":
    "36427:d572bbd98f8ed9203548b9352a09989f981d2bc5708f0ce1d76dc33476d3e530",
  "all-without-media/selfhosted":
    "38225:8af1b6cab752e1dbc8338d1db87cb9604db58bab8a232df522a7e00234e22645",
  "all-without-subagents/none":
    "25458:4b641a1094bf6091178cc50d5892b9a17018b791cbae53959a49c1e6b72c86cf",
  "all-without-subagents/docker":
    "30883:33e8be6daadd5b4ec65d81c475e7e274b384a7bf152b9318639092ed6d7e2916",
  "all-without-subagents/selfhosted":
    "32681:c5a57ee2287efa510fc4af84e446e81f4bd3e5889c6b3b80a8efd449ed25a954",
  "all-without-schedules/none":
    "31778:3a3c448c7f358fd99743f5249a843efa97fc36d0603bbe2a8ca68acdb36ae067",
  "all-without-schedules/docker":
    "37346:07fad7ac84568b5220f24eef25f63fe748654edba25401e8b19851d1701ecf7b",
  "all-without-schedules/selfhosted":
    "39144:87042e018fcac9e6e0f64ef43b4cb4e27d1f77da0e97e5aa14f6c0c65e2bf71e",
  "all-without-browser/none":
    "31778:3a3c448c7f358fd99743f5249a843efa97fc36d0603bbe2a8ca68acdb36ae067",
  "all-without-browser/docker":
    "37346:07fad7ac84568b5220f24eef25f63fe748654edba25401e8b19851d1701ecf7b",
  "all-without-browser/selfhosted":
    "39144:87042e018fcac9e6e0f64ef43b4cb4e27d1f77da0e97e5aa14f6c0c65e2bf71e",
  "all-without-secrets/none":
    "31624:9836dca28327c2cf69acccbe56b095d9e4e8b80a5b7e1b0facb310c056045904",
  "all-without-secrets/docker":
    "37192:7cc4f1cee434710a755228c0f04b6972a6e1939f374417064fff143357d5a3e0",
  "all-without-secrets/selfhosted":
    "38990:f4d5d424a46ad64976d60e5fd77d98b0ed57684685370ff28090ad97c150b3a3",
  "all-without-knowledge/none":
    "28807:758e0da550719eb6c7910cfab528ceb0ab39c93ee2304692cd5393abc2782390",
  "all-without-knowledge/docker":
    "34375:ac51d0e627a9ad6f12999d49c5219177f389ac82ad4e0752834be61414ae417c",
  "all-without-knowledge/selfhosted":
    "36173:f5f33615afd096ec5ec83eded7a6667701a32f78b900ace29cb5e2f736acf472",
  "all-without-workspaceFiles/none":
    "31778:3a3c448c7f358fd99743f5249a843efa97fc36d0603bbe2a8ca68acdb36ae067",
  "all-without-workspaceFiles/docker":
    "37346:07fad7ac84568b5220f24eef25f63fe748654edba25401e8b19851d1701ecf7b",
  "all-without-workspaceFiles/selfhosted":
    "39144:87042e018fcac9e6e0f64ef43b4cb4e27d1f77da0e97e5aa14f6c0c65e2bf71e",
  "all-without-workspaceConnectors/none":
    "31778:3a3c448c7f358fd99743f5249a843efa97fc36d0603bbe2a8ca68acdb36ae067",
  "all-without-workspaceConnectors/docker":
    "37346:07fad7ac84568b5220f24eef25f63fe748654edba25401e8b19851d1701ecf7b",
  "all-without-workspaceConnectors/selfhosted":
    "39144:87042e018fcac9e6e0f64ef43b4cb4e27d1f77da0e97e5aa14f6c0c65e2bf71e",
  "all-without-workspaceAdmin/none":
    "30936:05ba8f94c5eb2b8fd689aba2ee5b5cb935811fe614726e5f2f4541257408224d",
  "all-without-workspaceAdmin/docker":
    "36504:b7faf978992d6668a13ba5ca0d58dc22ada95c768751f5f3af805d9b145ed50d",
  "all-without-workspaceAdmin/selfhosted":
    "38302:0a10f948c829f05f6ca56c9494fc197b8e9fffa8cd42296eb022a0b378f2ba35",
  "none-with-features/docker":
    "28963:4e39eb4ef64a9a36ad1d82c10939d0c21e287abded4d1f6753956ca020b41650",
  "none-with-features/selfhosted":
    "30761:156fe82140f7d6d175dfd2cb7ac92ec272b75e4306b6aba51347230d2326cbaf",
  "none-with-features-and-workspace/none":
    "23560:a6d9127bc239407d5805ae7c5a7fca6e978c90fa476e11c5be64fe6b8e25371a",
  "none-with-features-manage/none":
    "21277:483d5a8fd11347edb505be0ef0da06ea2f1fd8cb2a05968e1910110cc9e03526",
};

function digest(options: BuildAgentOptions): string {
  const composed = inspectPersistentAgentInstructions(
    testSettings(PARITY_SETTINGS),
    options,
  ).composed;
  return `${composed.length}:${createHash("sha256").update(composed).digest("hex")}`;
}

function render(options: BuildAgentOptions): string {
  return inspectPersistentAgentInstructions(testSettings(PARITY_SETTINGS), options).composed;
}

/** Every word of `smaller` appears in `larger`, in order: text was only removed. */
function isWordSubsequence(smaller: string, larger: string): boolean {
  const big = larger.split(/\s+/);
  let index = 0;
  for (const line of smaller.split(/\s+/)) {
    while (index < big.length && big[index] !== line) index += 1;
    if (index === big.length) return false;
    index += 1;
  }
  return true;
}

describe("configured sessions with every gated feature keep their bytes", () => {
  test("the case matrix is the locked one", () => {
    expect(Object.keys(MODULAR_PARITY_CASES).sort()).toEqual(Object.keys(LOCKED).sort());
  });
  for (const [name, options] of Object.entries(MODULAR_PARITY_CASES)) {
    test(name, () => {
      expect(digest(options)).toBe(LOCKED[name]!);
    });
  }
});

describe("an absent feature only omits its own text", () => {
  const base = MODULAR_PARITY_CASES["none-with-features/docker"]!;
  const config = base.agentConfig as ResolvedAgentConfig;
  const without = (
    capabilities: Partial<ResolvedAgentConfig["capabilities"]>,
    extra: BuildAgentOptions = {},
  ): BuildAgentOptions => ({
    ...base,
    agentConfig: {
      ...config,
      capabilities: { ...config.capabilities, ...capabilities },
    },
    ...extra,
  });
  // Each variant drops one feature; `gone` is text that must leave with it.
  // Goals and waiting already had their own alternate wording before these
  // gates, so for them the check is the gated text alone.
  const variants: Record<string, { options: BuildAgentOptions; gone: string[]; pure: boolean }> = {
    webSearch: {
      options: without({ webSearch: false }),
      gone: ["Web searches take", "link the source next to each study or figure you cite"],
      pure: true,
    },
    artifacts: {
      options: without({ artifacts: false }),
      gone: ["Answer in chat by default", "documents, apps, and visuals"],
      pure: false,
    },
    learning: {
      options: without({ knowledge: false }),
      gone: ["learning"],
      pure: true,
    },
    privacyFacts: {
      options: without({ privacyFacts: false }),
      gone: ["only from `privacy_facts`"],
      pure: true,
    },
    toolSearch: {
      options: without(
        {},
        {
          agentPromptToolAvailability: {
            unavailable: [],
            toolSearchAbsent: true,
          },
        },
      ),
      gone: ["## Tool discovery"],
      pure: true,
    },
    build: {
      options: without(
        { artifacts: false, workspaceAdmin: false, workspaceConnectors: false },
        { activeSandboxBackend: "none" },
      ),
      gone: ["Decide the design before building it."],
      pure: false,
    },
    skillIndex: {
      options: without({}, { skillCatalog: [] }),
      gone: ["# Using skills"],
      pure: true,
    },
    goals: {
      options: without({ goals: false }),
      gone: ["Always retain the full completion audit"],
      pure: false,
    },
    // The base case's only setup-card source is workspace connectors.
    setupCards: {
      options: without({ workspaceConnectors: false }),
      gone: ["show its setup card", "# Integration setup", "capability_authorization_request"],
      pure: false,
    },
    waitForInput: {
      options: without({}, { agentPromptToolAvailability: { unavailable: ["wait_for_input"] } }),
      gone: ["## Waiting", "Monitor or wait:"],
      pure: false,
    },
    everything: {
      options: {
        agentConfig: { ...config, capabilities: noneAgentCapabilities() },
        activeSandboxBackend: "none",
        skillCatalog: [],
        agentPromptToolAvailability: {
          unavailable: ["wait_for_input"],
          toolSearchAbsent: true,
        },
      },
      gone: [
        "## Tool discovery",
        "## Waiting",
        "# Using skills",
        "only from `privacy_facts`",
        "Web searches take",
        "Decide the design before building it.",
        "share one workspace",
        "link the source next to each study or figure you cite",
        "Answer in chat by default",
        "show its setup card",
      ],
      pure: false,
    },
  };
  const full = render(base);
  // Kept for every agent, whatever it can do.
  const universal = ["# Destructive Actions", "## Final answer", "## Match effort to the request"];
  for (const [name, variant] of Object.entries(variants)) {
    test(name, () => {
      const smaller = render(variant.options);
      expect(smaller.length).toBeLessThan(full.length);
      for (const text of variant.gone) {
        expect(full).toContain(text);
        expect(smaller).not.toContain(text);
      }
      for (const text of universal) expect(smaller).toContain(text);
      // The identity slot may switch to the neutral default; the rest only shrinks.
      const body = (text: string) => text.slice(text.indexOf("\n# "));
      if (variant.pure) expect(isWordSubsequence(body(smaller), body(full))).toBe(true);
    });
  }
});

describe("the setup-card sentence follows capabilities that show a card", () => {
  const base = MODULAR_PARITY_CASES["none-with-features/docker"]!;
  const config = base.agentConfig as ResolvedAgentConfig;
  const renderWith = (capabilities: Partial<ResolvedAgentConfig["capabilities"]>) =>
    inspectPersistentAgentInstructions(testSettings(PARITY_SETTINGS), {
      ...base,
      agentConfig: {
        ...config,
        capabilities: {
          ...config.capabilities,
          workspaceConnectors: false,
          ...capabilities,
        },
      },
    }).composed;
  test("a secret question shows one only with the question tool", () => {
    expect(renderWith({ secrets: true, humanInput: true })).toContain("show its setup card");
    expect(renderWith({ secrets: true, humanInput: false })).not.toContain("show its setup card");
    expect(renderWith({ browser: true })).toContain("show its setup card");
    expect(renderWith({})).toContain("offer the fix in the same reply with the exact next step");
  });
});

describe("tool discovery follows the router", () => {
  const options = MODULAR_PARITY_CASES["all/none"]!;
  test("no router without a transport or with tool search off", () => {
    expect(render(options)).toContain("## Tool discovery");
    const off = inspectPersistentAgentInstructions(
      testSettings({ lazyToolSearchEnabled: false }),
      options,
    );
    expect(off.composed).not.toContain("## Tool discovery");
    const { lazyToolTransport: _transport, ...withoutTransport } = options;
    expect(render(withoutTransport)).not.toContain("## Tool discovery");
  });
  test("a router already in history keeps its guidance", () => {
    const { lazyToolTransport: _transport, ...withoutTransport } = options;
    const kept = inspectPersistentAgentInstructions(
      testSettings({ lazyToolSearchEnabled: false }),
      {
        ...withoutTransport,
        toolRouterInHistory: true,
      },
    );
    expect(kept.composed).toContain("## Tool discovery");
  });
});
