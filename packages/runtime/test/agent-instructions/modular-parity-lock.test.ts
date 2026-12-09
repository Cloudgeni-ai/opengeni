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
  "all/none": "31491:e4133636abc219aea8b5a37186efe225dee51a69ff11a22a1a8c1f302a751315",
  "all/docker": "37059:664a92e2e37f95f2187336a71e56733d1b4d9b3eba555d33dfc3f6eb8f14dd2e",
  "all/selfhosted": "38857:1b9d4fd65d261982514a9092427cd5e55a7ff80ed666b52701c27efd0bca5212",
  "all/markdown/none": "30517:d5fea7e88594aa02875c3a431ee520e4aa098ba21935ddf7a00f6e9add4186f1",
  "all/markdown/docker": "34872:0cd76827be9d892e843c23bb911871f40b38989ae9c5a52da9d1ec9dc2dacae7",
  "all/markdown/selfhosted":
    "36523:39b5f6e22a17d68573dad0f8b6d29419f731ae1f146fdb53e70e698c268eec0d",
  "all/unattended/none": "31898:f0f8cd78603d0265ad3a28554ff156f09d272b6fda2dd141c409257a2175cd3a",
  "all/unattended/docker": "37466:54ddd7b83d3b2e2343f89b9e2f50b807fdcd1d818f2c795ed9c1ab66e9612ee3",
  "all/unattended/selfhosted":
    "39264:8bfcff9a74a72cde51257b40cbf60e2760a72258637fcb062d5e8c1b4821b7fe",
  "all/secret-references/none":
    "33112:8f6ec6341066173cb5357b3925caf305c920ea461553ca6764b011cd241ea5a7",
  "all/secret-references/docker":
    "38680:f0f180919133ed795ae98179241955544b142954fedfaeb953583b4421a95993",
  "all/secret-references/selfhosted":
    "40478:ddc39f024a8cdb29e4809e0f751de12c5d531670f09fd3923bb96f6858b45633",
  "all/skills-read/none": "31491:e4133636abc219aea8b5a37186efe225dee51a69ff11a22a1a8c1f302a751315",
  "all/skills-read/docker":
    "37059:664a92e2e37f95f2187336a71e56733d1b4d9b3eba555d33dfc3f6eb8f14dd2e",
  "all/skills-read/selfhosted":
    "38857:1b9d4fd65d261982514a9092427cd5e55a7ff80ed666b52701c27efd0bca5212",
  "all/identity/none": "31211:2e9659abaa23bfaaeadb99aac4923d652ff295188847bb23815f6e9cab1b31b9",
  "all/identity/docker": "36779:ff572b6278805f5adebb824b8f1df2a60ef753850970b246a1b6b74fdf97b6c9",
  "all/identity/selfhosted":
    "38577:189f47fce4b2af62fe6539bff790749d88de49cfe12aa9a455eb09f1e00a210b",
  "all-without-humanInput/none":
    "31337:7fee2be8cab6ae3e58f3d970e8f6d318b7841d343c6260a869595ff1d66b2498",
  "all-without-humanInput/docker":
    "36905:e53949c5f46b7855a4ac12968163dd47206f31875467a53151971d6ca2eeb685",
  "all-without-humanInput/selfhosted":
    "38703:9fe2f37e4bf949ed564a0563cf5cfbec3f1267016b3480fc10894db92db36149",
  "all-without-notifications/none":
    "31491:e4133636abc219aea8b5a37186efe225dee51a69ff11a22a1a8c1f302a751315",
  "all-without-notifications/docker":
    "37059:664a92e2e37f95f2187336a71e56733d1b4d9b3eba555d33dfc3f6eb8f14dd2e",
  "all-without-notifications/selfhosted":
    "38857:1b9d4fd65d261982514a9092427cd5e55a7ff80ed666b52701c27efd0bca5212",
  "all-without-media/none":
    "30594:c5565c4c3dcdb37bc84d9dc55f779826c329b25421786d8c90561ea6218833ef",
  "all-without-media/docker":
    "36140:db3f50677a18bc633a40d2f876861a2a9103580def10f1bde2c5b174d548998a",
  "all-without-media/selfhosted":
    "37938:789b11826e247f2ffb77a01d361563128274cf386fedc0e6d2bcfdaf5a183e1a",
  "all-without-subagents/none":
    "25171:3741c7f1ccae2b64c0fc05bec0b00a0a1cc038bb07c0c5b4b2b82120de71b440",
  "all-without-subagents/docker":
    "30596:d8900afca316bb2069db18a50139db92473f6862eecfaa82c495a296ac7d493f",
  "all-without-subagents/selfhosted":
    "32394:9930b436d79490122e4416433f76f5366c07638b518ad05477b2d4e19f544c44",
  "all-without-schedules/none":
    "31491:e4133636abc219aea8b5a37186efe225dee51a69ff11a22a1a8c1f302a751315",
  "all-without-schedules/docker":
    "37059:664a92e2e37f95f2187336a71e56733d1b4d9b3eba555d33dfc3f6eb8f14dd2e",
  "all-without-schedules/selfhosted":
    "38857:1b9d4fd65d261982514a9092427cd5e55a7ff80ed666b52701c27efd0bca5212",
  "all-without-browser/none":
    "31491:e4133636abc219aea8b5a37186efe225dee51a69ff11a22a1a8c1f302a751315",
  "all-without-browser/docker":
    "37059:664a92e2e37f95f2187336a71e56733d1b4d9b3eba555d33dfc3f6eb8f14dd2e",
  "all-without-browser/selfhosted":
    "38857:1b9d4fd65d261982514a9092427cd5e55a7ff80ed666b52701c27efd0bca5212",
  "all-without-secrets/none":
    "31337:7fee2be8cab6ae3e58f3d970e8f6d318b7841d343c6260a869595ff1d66b2498",
  "all-without-secrets/docker":
    "36905:e53949c5f46b7855a4ac12968163dd47206f31875467a53151971d6ca2eeb685",
  "all-without-secrets/selfhosted":
    "38703:9fe2f37e4bf949ed564a0563cf5cfbec3f1267016b3480fc10894db92db36149",
  "all-without-knowledge/none":
    "28520:56f2e58af34c369e4661b174676b79dad307510af104ebf13667bc65c1975ee7",
  "all-without-knowledge/docker":
    "34088:6c775cac7930ec858c3977a71eda536be11b7f9ee142d215e373bbfca9cf3d7f",
  "all-without-knowledge/selfhosted":
    "35886:4047a00d98c046143006e9dfefab669a486c6590c8958853cc945b8b192e7ffe",
  "all-without-workspaceFiles/none":
    "31491:e4133636abc219aea8b5a37186efe225dee51a69ff11a22a1a8c1f302a751315",
  "all-without-workspaceFiles/docker":
    "37059:664a92e2e37f95f2187336a71e56733d1b4d9b3eba555d33dfc3f6eb8f14dd2e",
  "all-without-workspaceFiles/selfhosted":
    "38857:1b9d4fd65d261982514a9092427cd5e55a7ff80ed666b52701c27efd0bca5212",
  "all-without-workspaceConnectors/none":
    "31491:e4133636abc219aea8b5a37186efe225dee51a69ff11a22a1a8c1f302a751315",
  "all-without-workspaceConnectors/docker":
    "37059:664a92e2e37f95f2187336a71e56733d1b4d9b3eba555d33dfc3f6eb8f14dd2e",
  "all-without-workspaceConnectors/selfhosted":
    "38857:1b9d4fd65d261982514a9092427cd5e55a7ff80ed666b52701c27efd0bca5212",
  "all-without-workspaceAdmin/none":
    "30649:9617874b1e09d9695a56f7b0a6ec3b4f1b36d764ac16b6175de365464ba4ed74",
  "all-without-workspaceAdmin/docker":
    "36217:2e46a27d23da4f3f1c766b0658108a5dac61fd05fcb81560d65a9f2bc1774780",
  "all-without-workspaceAdmin/selfhosted":
    "38015:cfe3489d098d4c075db13d46e71aec21f571528e670160ee95cf1388b33f1505",
  "none-with-features/docker":
    "28676:a754485c8d0c907881c604f19dc5e6782062da6882015b091bfbd30bdb1be28d",
  "none-with-features/selfhosted":
    "30474:e5794ce2c410b9d2d4629d4f97a681c47b3893431aa1a13477342997449e5af3",
  "none-with-features-and-workspace/none":
    "23273:6a2a8b6ee1b708dccdf76205639b309d007de28bbbbe6e1f38cef6e66419e412",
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
