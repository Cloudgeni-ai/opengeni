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
 */
const LOCKED: Record<string, string> = {
  "all/none": "31759:015664433f8eb0f0dd608b13a562d5a7247c0ce29f7e0dd1b78b8e52c9fe3227",
  "all/docker": "37327:233ca9f0a3a0d74b9c19deb9f14cb9ee4ad3d2051054c8ca48c26211a2ad65ac",
  "all/selfhosted": "39125:a6ed4ca0a148c60f84462ea0a7b2c10ed86e77f9b31def4f90b8561968aae9fb",
  "all/markdown/none": "30785:bc792a1f594249a45f56d915fe1f94e21e17a18a1f9a007604aa96ad72604279",
  "all/markdown/docker": "35140:128dcf6834d62c060c1848235363d3b757d23b5990384a908ea8e1eb5989bd31",
  "all/markdown/selfhosted":
    "36791:41c446c3e747c8ad00e4f68539eb91d6031ec2a9da56381496a73c3176b1fa05",
  "all/unattended/none": "32166:37f8cf29e2583bc72a00519642ab01a3b038158964af71f7cbb379f9917e71a4",
  "all/unattended/docker": "37734:48f48bbb02c39a87ab749c39efa53de249b4f269a71e334767300f3e19198cbb",
  "all/unattended/selfhosted":
    "39532:92ba2aa2e33016bf66a2619071df147a497d1be4602471d6e0d3d1a63fca9c2e",
  "all/secret-references/none":
    "33380:35a4fcd1acf109eefb7a5fdc26eb173ac617da7df10c97597ba78d15ecb92d07",
  "all/secret-references/docker":
    "38948:c97ad0461a59872e6181d3de861fa9714bb602ee0ef17df987c0305332dce012",
  "all/secret-references/selfhosted":
    "40746:56b1c5ab73e1f130a2575d20bb6e2ffe6de59f9daa3596eb93a77393d5643b68",
  "all/skills-read/none": "31759:015664433f8eb0f0dd608b13a562d5a7247c0ce29f7e0dd1b78b8e52c9fe3227",
  "all/skills-read/docker":
    "37327:233ca9f0a3a0d74b9c19deb9f14cb9ee4ad3d2051054c8ca48c26211a2ad65ac",
  "all/skills-read/selfhosted":
    "39125:a6ed4ca0a148c60f84462ea0a7b2c10ed86e77f9b31def4f90b8561968aae9fb",
  "all/identity/none": "31479:bda96e8b81dd77d772b9729b554d075804d4a7ed0eda0184390c246da8b7ec9c",
  "all/identity/docker": "37047:6fab4b42bf9e20b9e43135bf94b627e42ccabedad23b52502053cca5cb0485a9",
  "all/identity/selfhosted":
    "38845:670dc9610e141744cd5bd53c3577e9b0208d5311598d72878ec8d9cb2818bf51",
  "all-without-humanInput/none":
    "31605:5c58baa79cfe6f09823ba02ff612939b22bb1cacbb3c7049bcc5f655c396206c",
  "all-without-humanInput/docker":
    "37173:489ec6f53f02f5f5cc68102a3ad718ff1fc3547a87ac4b18b0b63c40a502d22b",
  "all-without-humanInput/selfhosted":
    "38971:be3e5c77d74aa8e01429448f5cb7eac2fd70f8b582615e530ff2c126023afb6f",
  "all-without-notifications/none":
    "31759:015664433f8eb0f0dd608b13a562d5a7247c0ce29f7e0dd1b78b8e52c9fe3227",
  "all-without-notifications/docker":
    "37327:233ca9f0a3a0d74b9c19deb9f14cb9ee4ad3d2051054c8ca48c26211a2ad65ac",
  "all-without-notifications/selfhosted":
    "39125:a6ed4ca0a148c60f84462ea0a7b2c10ed86e77f9b31def4f90b8561968aae9fb",
  "all-without-media/none":
    "30862:a82a5cc2efb46b92a2f480801ca55f8cf5fab16fe036f9191b59bb0bc46064f3",
  "all-without-media/docker":
    "36408:f22a88048ceb68ee7e166e67e2b7c53f3292d35b0f9e11a2e1b93d4e668b4e0c",
  "all-without-media/selfhosted":
    "38206:373f101b2129b99e3d128f1cd4f670e223f12e0e7fd7942e8172d25a1fd431de",
  "all-without-subagents/none":
    "25439:3037501d307b74b55b99d2d73b266d67cf2e4835249e94dd55ebf0e803387c85",
  "all-without-subagents/docker":
    "30864:03aecfdb1481fe46e688c0899ed2c2555966b70f934fbce19c7ac0f004ac918c",
  "all-without-subagents/selfhosted":
    "32662:89ac085e9871d51487f7b03de078f5195c28a2326359aedeb5308b806b79902f",
  "all-without-schedules/none":
    "31759:015664433f8eb0f0dd608b13a562d5a7247c0ce29f7e0dd1b78b8e52c9fe3227",
  "all-without-schedules/docker":
    "37327:233ca9f0a3a0d74b9c19deb9f14cb9ee4ad3d2051054c8ca48c26211a2ad65ac",
  "all-without-schedules/selfhosted":
    "39125:a6ed4ca0a148c60f84462ea0a7b2c10ed86e77f9b31def4f90b8561968aae9fb",
  "all-without-browser/none":
    "31759:015664433f8eb0f0dd608b13a562d5a7247c0ce29f7e0dd1b78b8e52c9fe3227",
  "all-without-browser/docker":
    "37327:233ca9f0a3a0d74b9c19deb9f14cb9ee4ad3d2051054c8ca48c26211a2ad65ac",
  "all-without-browser/selfhosted":
    "39125:a6ed4ca0a148c60f84462ea0a7b2c10ed86e77f9b31def4f90b8561968aae9fb",
  "all-without-secrets/none":
    "31605:5c58baa79cfe6f09823ba02ff612939b22bb1cacbb3c7049bcc5f655c396206c",
  "all-without-secrets/docker":
    "37173:489ec6f53f02f5f5cc68102a3ad718ff1fc3547a87ac4b18b0b63c40a502d22b",
  "all-without-secrets/selfhosted":
    "38971:be3e5c77d74aa8e01429448f5cb7eac2fd70f8b582615e530ff2c126023afb6f",
  "all-without-knowledge/none":
    "28788:2b2a55417ddb21dce1d27efa1661d972bcbc0444566761b42eddc293d3d7b974",
  "all-without-knowledge/docker":
    "34356:d25361b4bb0407aec59d1558226bdd5a6cc1cc55a897273d87d715986727ace9",
  "all-without-knowledge/selfhosted":
    "36154:d796631848e98a7e818b48348ccce4eb64e8baab3060c924f44b1c7a7de1d649",
  "all-without-workspaceFiles/none":
    "31759:015664433f8eb0f0dd608b13a562d5a7247c0ce29f7e0dd1b78b8e52c9fe3227",
  "all-without-workspaceFiles/docker":
    "37327:233ca9f0a3a0d74b9c19deb9f14cb9ee4ad3d2051054c8ca48c26211a2ad65ac",
  "all-without-workspaceFiles/selfhosted":
    "39125:a6ed4ca0a148c60f84462ea0a7b2c10ed86e77f9b31def4f90b8561968aae9fb",
  "all-without-workspaceConnectors/none":
    "31759:015664433f8eb0f0dd608b13a562d5a7247c0ce29f7e0dd1b78b8e52c9fe3227",
  "all-without-workspaceConnectors/docker":
    "37327:233ca9f0a3a0d74b9c19deb9f14cb9ee4ad3d2051054c8ca48c26211a2ad65ac",
  "all-without-workspaceConnectors/selfhosted":
    "39125:a6ed4ca0a148c60f84462ea0a7b2c10ed86e77f9b31def4f90b8561968aae9fb",
  "all-without-workspaceAdmin/none":
    "30917:27a4de0fedf41399ba9d059cf96f081cb3fd498bc4ecea94fc1814c4b3e0ccb9",
  "all-without-workspaceAdmin/docker":
    "36485:1c38c8012cfdbe19b7b0a513b5b5aaad3be2f95eb4b2eacd6ef45f3affe912a5",
  "all-without-workspaceAdmin/selfhosted":
    "38283:aff51a25c564b0f9ceb12d9c0eaef093fb0e1c223c307b215cedb5b6a502a64b",
  "none-with-features/docker":
    "28944:c21c5f8a93db7a77f955986138d1efb274f369b268968745dafadcaca516f09f",
  "none-with-features/selfhosted":
    "30742:c8257037bbe63e3f1a6a0cda5e0599ba9e1b0d5afe8ed42be1bb0684dedeeea5",
  "none-with-features-and-workspace/none":
    "23541:0b9229a010e69e1d202bb3e96b68fc3ec697d6c1804103bb201d79c42867a966",
  "none-with-features-manage/none":
    "21258:ede492790026bd1b713211fc316fbbf36d975d054ce74470caddb45406d9448d",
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
