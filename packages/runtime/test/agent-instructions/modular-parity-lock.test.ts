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
 * Unattended cases later got the effort profile for work no person waits on
 * (the prompt changelog); nothing else changed.
 */
const LOCKED: Record<string, string> = {
  "all/none": "31433:bfd6320a23550f11f777aaad2bf115ac125fc8fa5deaf2a47acbdf1c57b276a7",
  "all/docker": "37001:73c6d587051d3953a5f2fb89a2a9960824075e1f206b75791bd8fb0aee62d810",
  "all/selfhosted": "38799:139bd35c2803f346d4fcb99ca925688119ccfd2cf6164922ea5aafc954446a8f",
  "all/markdown/none": "30459:c225a43cdbe7eaa967932c6c53a0fec863997f49fde0daee3f4f2fb117eae8fc",
  "all/markdown/docker": "34814:fee658000206b519af86896ac490067549e84e3c0f5f2baa41c55c098f1c44b8",
  "all/markdown/selfhosted":
    "36465:69c8e4f35f8d82c741f9d6e91bc98e85c87264e94e67adb12476f087567c0264",
  "all/unattended/none": "31348:85b1362e67d7a0b6e4782526b79bf06f51b862ea8d126163f839c48b1cb478fc",
  "all/unattended/docker": "36916:fa08ff71495abd0efb09cc1cc6e09c9df64fc1258004446dac9cbab85a399b63",
  "all/unattended/selfhosted":
    "38714:49f40ec5e61e481cbd143c28b3578c8ad4d19bd95de946b6138cb9171e5d6f8b",
  "all/secret-references/none":
    "33054:37a6f130b10398c9828b7d44d0071f5bf9de536080c3f6579197e21411ed1bc3",
  "all/secret-references/docker":
    "38622:e7311f38e4d5bfa88b4c5143debb34c008f25f95e5373094156579c74d26f7a2",
  "all/secret-references/selfhosted":
    "40420:7d7e595e02e88d790a668691cf550708b5efafc3c35e4c1825f34d74292554b1",
  "all/skills-read/none": "31397:d48e486acf94dadbfad2a64463337e537069ec2e6d640908828d0eda0ca65bb3",
  "all/skills-read/docker":
    "36965:e4dd5368459684e95954670b173243f719c17d59fee1858d2181d61bccd7863b",
  "all/skills-read/selfhosted":
    "38763:906d7888f81101cbc2ab9755146e427dae57ca4698eb7eb055faf43af5f5d6b1",
  "all/identity/none": "31153:28cd133eaafaefc747f0903faf942decd7e0e5b1aec345e23a10d342564cee26",
  "all/identity/docker": "36721:2648eb453d460a9c121e315b83a7f545302ff09f84740cb7033a9ec9f186af2b",
  "all/identity/selfhosted":
    "38519:9ee1bb6a0eb2b7c8f0d395fad1b9a4a4ff20c8b8f51fb45d744dff1987c15127",
  "all-without-humanInput/none":
    "31279:8e4367a7804f89714eb2f1c1033c4e49d52e805de767b741edf3addcd4c33cbf",
  "all-without-humanInput/docker":
    "36847:ab4c14c89b0e51da6e2ea7400c978bf00b4663c33aa2b6623f2b27bd023e76fa",
  "all-without-humanInput/selfhosted":
    "38645:7c59e96277993da1833adcf51ab27a086e7eb1ab0211184b911685b1a0559059",
  "all-without-notifications/none":
    "31433:bfd6320a23550f11f777aaad2bf115ac125fc8fa5deaf2a47acbdf1c57b276a7",
  "all-without-notifications/docker":
    "37001:73c6d587051d3953a5f2fb89a2a9960824075e1f206b75791bd8fb0aee62d810",
  "all-without-notifications/selfhosted":
    "38799:139bd35c2803f346d4fcb99ca925688119ccfd2cf6164922ea5aafc954446a8f",
  "all-without-media/none":
    "30536:ef30836d85bda45e62ed3c95d11f10f514bc9b4d32451d3372f6e79c69b83c62",
  "all-without-media/docker":
    "36082:160a77a80a0a61ca872d1643399df31b1e34e19bb03afc0c202a94ff55e8bbce",
  "all-without-media/selfhosted":
    "37880:4947daecd6d52cd9248c7bf7c361f43cffda23d365f5117962fbd1dc09e8a81c",
  "all-without-subagents/none":
    "25113:8b30b677009336f6d17931c9af36d083000f139c29d1cf8acb0fec2121bf50fd",
  "all-without-subagents/docker":
    "30538:460550b147b72a5dc962690eee2834ef18ccebfc89b962b55f045a72538d73fe",
  "all-without-subagents/selfhosted":
    "32336:db693411ae128afb6762f17b5a66261bf54bf2a1f826d18f7f43995b674ab1b6",
  "all-without-schedules/none":
    "31433:bfd6320a23550f11f777aaad2bf115ac125fc8fa5deaf2a47acbdf1c57b276a7",
  "all-without-schedules/docker":
    "37001:73c6d587051d3953a5f2fb89a2a9960824075e1f206b75791bd8fb0aee62d810",
  "all-without-schedules/selfhosted":
    "38799:139bd35c2803f346d4fcb99ca925688119ccfd2cf6164922ea5aafc954446a8f",
  "all-without-browser/none":
    "31433:bfd6320a23550f11f777aaad2bf115ac125fc8fa5deaf2a47acbdf1c57b276a7",
  "all-without-browser/docker":
    "37001:73c6d587051d3953a5f2fb89a2a9960824075e1f206b75791bd8fb0aee62d810",
  "all-without-browser/selfhosted":
    "38799:139bd35c2803f346d4fcb99ca925688119ccfd2cf6164922ea5aafc954446a8f",
  "all-without-secrets/none":
    "31279:8e4367a7804f89714eb2f1c1033c4e49d52e805de767b741edf3addcd4c33cbf",
  "all-without-secrets/docker":
    "36847:ab4c14c89b0e51da6e2ea7400c978bf00b4663c33aa2b6623f2b27bd023e76fa",
  "all-without-secrets/selfhosted":
    "38645:7c59e96277993da1833adcf51ab27a086e7eb1ab0211184b911685b1a0559059",
  "all-without-knowledge/none":
    "28520:56f2e58af34c369e4661b174676b79dad307510af104ebf13667bc65c1975ee7",
  "all-without-knowledge/docker":
    "34088:6c775cac7930ec858c3977a71eda536be11b7f9ee142d215e373bbfca9cf3d7f",
  "all-without-knowledge/selfhosted":
    "35886:4047a00d98c046143006e9dfefab669a486c6590c8958853cc945b8b192e7ffe",
  "all-without-workspaceFiles/none":
    "31433:bfd6320a23550f11f777aaad2bf115ac125fc8fa5deaf2a47acbdf1c57b276a7",
  "all-without-workspaceFiles/docker":
    "37001:73c6d587051d3953a5f2fb89a2a9960824075e1f206b75791bd8fb0aee62d810",
  "all-without-workspaceFiles/selfhosted":
    "38799:139bd35c2803f346d4fcb99ca925688119ccfd2cf6164922ea5aafc954446a8f",
  "all-without-workspaceConnectors/none":
    "31433:bfd6320a23550f11f777aaad2bf115ac125fc8fa5deaf2a47acbdf1c57b276a7",
  "all-without-workspaceConnectors/docker":
    "37001:73c6d587051d3953a5f2fb89a2a9960824075e1f206b75791bd8fb0aee62d810",
  "all-without-workspaceConnectors/selfhosted":
    "38799:139bd35c2803f346d4fcb99ca925688119ccfd2cf6164922ea5aafc954446a8f",
  "all-without-workspaceAdmin/none":
    "30591:8c4a01672384cc0518e85a66ba56ed62a6d7cd84e92fcaaa2eefd351236bdcfe",
  "all-without-workspaceAdmin/docker":
    "36159:c17ba3e5109bb4bdabc2242f6ed6e9c31e537b23c9292d20f4fdf0b009188952",
  "all-without-workspaceAdmin/selfhosted":
    "37957:2cdb9ae0782d9c9c2a628ba5e406575004a1e3c699c45e868946e1e4ceae3e07",
  "none-with-features/docker":
    "28582:06dc4157fba19c35a5a552c5a8f1009776fd7316fb9dcf8106c98315173beda5",
  "none-with-features/selfhosted":
    "30380:715ccc1296961054aaa3ce3cacbced5773d9cd2a98f619de5d9bcc4cad9d7a7c",
  "none-with-features-and-workspace/none":
    "23179:a0c1115efa63ffbddd517c4c1f1ac462ddf043c63874e029cfc519789debab38",
  "none-with-features-manage/none":
    "20990:0f45c26fe121201488c434bbb6ab07d2042ed242d5d5d5c2d36322f720b724da",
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
