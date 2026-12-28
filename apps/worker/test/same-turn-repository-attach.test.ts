import { describe, expect, test } from "bun:test";
import { ScriptedModel } from "@opengeni/testing/scripted-model";
import { testSettings } from "@opengeni/testing/settings";
import { buildManifest, buildOpenGeniAgent } from "@opengeni/runtime";
import { createSameTurnRepositoryAttach } from "../src/activities/agent-turn/same-turn-repository-attach";
import { turnGitCredentialResources } from "../src/activities/agent-turn/run-credentials";

const environment = { HOME: "/workspace" };
const resource = {
  kind: "repository" as const,
  provider: "github" as const,
  uri: "https://github.com/codefreezefi/registration.git",
  ref: "main",
  optional: true,
};
const apiResult = {
  status: "attached",
  repository: "codefreezefi/registration",
  ref: "main",
  mountPath: "repos/github.com/codefreezefi/registration",
  reattached: false,
  message:
    "Attached codefreezefi/registration (branch main). It is one of this chat's repositories from the next turn; a managed sandbox clones it at repos/github.com/codefreezefi/registration.",
};
const credentials = {
  bindings: [],
  gitTokens: { github: "fixture-token" },
  expiresAt: {},
};

function setup(options: {
  /**
   * `starting`: a lazy box another call starts while this attach mints;
   * `startFails`: that start fails and the turn remembers it;
   * `startFailsRetryable`: it fails and the turn forgets it (the next use starts a box).
   */
  sandbox: "live" | "lazy" | "machine" | "starting" | "startFails" | "startFailsRetryable";
  mintFails?: boolean;
  /** Each mint's outcome, by call number from 1; overrides `mintFails`. */
  mint?: (call: number) => "fail" | "none" | "ok";
  cloneFails?: boolean;
  /** Clone output: the folders the clone reports skipping. */
  skipped?: string[];
  resources?: (typeof resource)[];
  mintDelayMs?: (uri: string) => number;
}) {
  const settings = testSettings({ sandboxBackend: "modal", webSearchEnabled: false });
  const agent = buildOpenGeniAgent(settings, [], {
    model: new ScriptedModel([]),
    sandboxEnvironment: environment,
  });
  const sent: string[] = [];
  const box = {
    state: { manifest: buildManifest(settings, [], environment) },
    exec: async ({ cmd }: { cmd: string }) => {
      sent.push(cmd);
      if (options.cloneFails) throw new Error("sandbox unreachable");
      return {
        exitCode: 0,
        output: (options.skipped ?? [])
          .map((path) => `Warning: skipped optional repository resource ${path} (unreachable)`)
          .join("\n"),
      };
    },
    createEditor: () => ({
      createFile: async () => undefined,
      updateFile: async () => undefined,
      deleteFile: async () => undefined,
    }),
  };
  const sandbox = {
    established: {
      session: box,
      backendId: options.sandbox === "machine" ? "selfhosted" : "modal",
    },
  };
  const minted: unknown[] = [];
  const renewed: unknown[] = [];
  const mutations: string[] = [];
  const order: string[] = [];
  const concurrency = { active: 0, max: 0 };
  let mints = 0;
  let liveBox: unknown =
    options.sandbox === "lazy" ||
    options.sandbox === "starting" ||
    options.sandbox === "startFails" ||
    options.sandbox === "startFailsRetryable"
      ? null
      : sandbox;
  let starting: Promise<unknown> | null = null;
  const followUp = createSameTurnRepositoryAttach({
    sessionId: "session-1",
    liveResources: async () => options.resources ?? [resource],
    agent: () => agent,
    sandbox: () => liveBox as never,
    startingSandbox: () => starting as never,
    setupSession: (live) => live.established.session,
    sandboxEnvironment: environment,
    commandFence: () => null,
    mintGitCredentials: async (repository) => {
      mints += 1;
      if (options.sandbox === "starting" && !starting) {
        // Another call starts the box; its setup ran before this attach was added.
        starting = new Promise((resolve) =>
          setTimeout(() => {
            liveBox = sandbox;
            resolve(sandbox);
          }, 20),
        );
      }
      if (options.sandbox === "startFails" && !starting) {
        // Another call's box start fails; the turn remembers it and starts no other.
        starting = new Promise((resolve) => setTimeout(() => resolve(null), 20));
      }
      if (options.sandbox === "startFailsRetryable" && !starting) {
        // A retryable failure: the provisioner forgets the start.
        starting = new Promise((resolve) =>
          setTimeout(() => {
            starting = null;
            resolve(null);
          }, 20),
        );
      }
      const planned = options.mint?.(mints) ?? (options.mintFails ? "fail" : "ok");
      if (planned === "fail") throw new Error("mint refused");
      if (planned === "none") return undefined;
      concurrency.active += 1;
      concurrency.max = Math.max(concurrency.max, concurrency.active);
      const delay = options.mintDelayMs?.(repository.uri) ?? 0;
      if (delay > 0) await new Promise((resolve) => setTimeout(resolve, delay));
      minted.push(repository);
      concurrency.active -= 1;
      return { ...credentials, gitTokens: { github: `token-for-${repository.uri}` } };
    },
    stopGitCredentialRenewal: async () => {
      order.push("stop renewal");
    },
    attachGitCredentialRenewal: async (_session, renewedCredentials, _sandbox, renewal) => {
      order.push(renewal?.refreshNow ? "renew now" : "renew");
      renewed.push(renewedCredentials);
    },
    runWorkspaceMutationForSandbox: async (_sandbox, operation, mutation) => {
      mutations.push(operation);
      order.push("clone");
      return await mutation();
    },
    publish: async () => undefined,
    warn: () => undefined,
  });
  const call = async (output: unknown, toolName = "opengeni__github_repository_attach") =>
    await followUp({ toolName, input: "{}", output });
  return { call, sent, minted, renewed, mutations, order, concurrency };
}

const mcpText = (value: unknown) => ({ type: "text", text: JSON.stringify(value) });
const messageOf = (output: unknown) =>
  JSON.parse((output as { text: string }).text).message as string;

describe("same-turn repository attach", () => {
  test("clones an approved repository into the live sandbox and says push works now", async () => {
    const { call, sent, minted, renewed, mutations, order } = setup({ sandbox: "live" });
    const output = await call(mcpText(apiResult));
    expect(messageOf(output)).toBe(
      "Attached codefreezefi/registration (branch main) and cloned at repos/github.com/codefreezefi/registration; Git can use it in this turn.",
    );
    // Everything else in the result stays as the API returned it.
    expect({ ...JSON.parse((output as { text: string }).text), message: "" }).toEqual({
      ...apiResult,
      message: "",
    });
    expect(minted).toEqual([resource]);
    expect(renewed).toEqual([
      { ...credentials, gitTokens: { github: `token-for-${resource.uri}` } },
    ]);
    expect(mutations).toEqual(["sameTurnRepositoryAttach"]);
    // A renewal write still under way must not land after the clone's.
    expect(order).toEqual(["stop renewal", "clone", "renew"]);
    expect(sent.length).toBeGreaterThan(0);
  });

  test("two attaches approved together take turns, so the later mint is the one kept", async () => {
    const second = {
      ...resource,
      uri: "https://github.com/codefreezefi/codefreeze.fi.git",
    };
    const { call, minted, renewed, concurrency } = setup({
      sandbox: "live",
      resources: [resource, second],
      // The first mint is the slow one: run in parallel, it would finish last.
      mintDelayMs: (uri) => (uri === resource.uri ? 40 : 0),
    });
    await Promise.all([
      call(mcpText(apiResult)),
      call(
        mcpText({
          ...apiResult,
          repository: "codefreezefi/codefreeze.fi",
          mountPath: "repos/github.com/codefreezefi/codefreeze.fi",
        }),
      ),
    ]);
    expect(concurrency.max).toBe(1);
    expect(minted).toEqual([resource, second]);
    expect(
      renewed.map((entry) => (entry as { gitTokens: { github: string } }).gitTokens.github),
    ).toEqual([`token-for-${resource.uri}`, `token-for-${second.uri}`]);
  });

  test("a lazy turn without a box yet clones it when the box starts", async () => {
    const { call, sent, minted } = setup({ sandbox: "lazy" });
    const output = await call([mcpText(apiResult)]);
    expect(Array.isArray(output)).toBe(true);
    expect(messageOf((output as unknown[])[0])).toContain("when this turn first uses it");
    expect(minted).toEqual([resource]);
    expect(sent).toEqual([]);
  });

  // Regression (round-4 review): a retryable start failure is forgotten, so
  // the next use starts a box that clones it this turn.
  test("a box start that fails retryably still says it clones on first use", async () => {
    const { call, sent } = setup({ sandbox: "startFailsRetryable" });
    expect(messageOf(await call(mcpText(apiResult)))).toContain("when this turn first uses it");
    expect(sent).toEqual([]);
  });

  test("a box another call starts during the mint gets the repository cloned once its setup ran", async () => {
    const { call, sent, mutations } = setup({ sandbox: "starting" });
    expect(messageOf(await call(mcpText(apiResult)))).toBe(
      "Attached codefreezefi/registration (branch main) and cloned at repos/github.com/codefreezefi/registration; Git can use it in this turn.",
    );
    expect(mutations).toEqual(["sameTurnRepositoryAttach"]);
    expect(sent.length).toBeGreaterThan(0);
  });

  // Regression (round-3 review): the reply said the repository is cloned on
  // first use although the failed start meant no box this turn.
  test("a box start already under way that fails says the repository wasn't cloned", async () => {
    const { call, sent } = setup({ sandbox: "startFails" });
    expect(messageOf(await call(mcpText(apiResult)))).toContain(
      "could not be cloned at repos/github.com/codefreezefi/registration in this turn",
    );
    expect(sent).toEqual([]);
  });

  test("another optional repository the clone skips again does not fail this attach", async () => {
    const other = { ...resource, uri: "https://github.com/codefreezefi/codefreeze.fi.git" };
    const otherPath = "repos/github.com/codefreezefi/codefreeze.fi";
    const { call } = setup({
      sandbox: "live",
      resources: [other, resource],
      skipped: [otherPath],
    });
    // The other repository is attached first, and its clone is skipped.
    expect(
      messageOf(
        await call(
          mcpText({ ...apiResult, repository: "codefreezefi/codefreeze.fi", mountPath: otherPath }),
        ),
      ),
    ).toContain("could not be cloned");
    expect(messageOf(await call(mcpText(apiResult)))).toBe(
      "Attached codefreezefi/registration (branch main) and cloned at repos/github.com/codefreezefi/registration; Git can use it in this turn.",
    );
  });

  test("keeps the API's next-turn result when it can't clone now", async () => {
    const original = mcpText(apiResult);
    const failing = setup({ sandbox: "live", mintFails: true });
    expect(await failing.call(original)).toBe(original);
    expect(failing.sent).toEqual([]);
    const machine = setup({ sandbox: "machine" });
    expect(await machine.call(original)).toBe(original);
    expect(machine.minted).toEqual([]);
  });

  test("a mint that fails or returns nothing changes nothing, so a later attach still works", async () => {
    for (const first of ["fail", "none"] as const) {
      const original = mcpText(apiResult);
      const { call, sent, minted, renewed } = setup({
        sandbox: "live",
        mint: (count) => (count === 1 ? first : "ok"),
      });
      expect(await call(original)).toBe(original);
      expect(sent).toEqual([]);
      expect(renewed).toEqual([]);
      // Not left half-added: the retry mints, clones and says so.
      expect(messageOf(await call(original))).toEndWith("; Git can use it in this turn.");
      expect(minted).toEqual([resource]);
      expect(sent.length).toBeGreaterThan(0);
    }
  });

  test("a clone that fails after the mint tells the model", async () => {
    const { call, order } = setup({ sandbox: "live", cloneFails: true });
    expect(messageOf(await call(mcpText(apiResult)))).toBe(
      "Attached codefreezefi/registration (branch main), but it could not be cloned at repos/github.com/codefreezefi/registration in this turn (the folder is in the way or the repository is unreachable). The next turn tries again.",
    );
    // The clone may have failed before it wrote the credentials.
    expect(order).toEqual(["stop renewal", "clone", "renew now"]);
  });

  test("leaves other tools and refusals alone", async () => {
    const { call, minted } = setup({ sandbox: "live" });
    const refusal = "Attaching a repository needs a person's approval in this chat.";
    expect(await call(refusal)).toBe(refusal);
    const other = mcpText(apiResult);
    expect(await call(other, "opengeni__github_repositories_list")).toBe(other);
    expect(minted).toEqual([]);
  });
});

// Regression (round-2 cache review): the attached repository joined the
// attempt's credential list before its mint, so a failed mint left it there
// and every later renewal asked for it too, failing for the turn's own
// repositories when the app doesn't cover it.
describe("the attempt's Git credential repositories", () => {
  const own = {
    kind: "repository",
    uri: "https://github.com/acme/own.git",
    ref: "main",
  } as const;
  const approved = {
    kind: "repository",
    uri: "https://github.com/acme/approved.git",
    ref: "main",
  } as const;
  const uris = (resources: readonly { uri?: string }[]) => resources.map((r) => r.uri);

  test("a failed mint leaves renewals covering only the turn's own repositories", async () => {
    const targets = turnGitCredentialResources([own]);
    const asked: string[][] = [];
    await expect(
      targets.mintWith(approved, async (resources) => {
        asked.push(uris(resources) as string[]);
        throw new Error("the app does not cover acme/approved");
      }),
    ).rejects.toThrow("does not cover");
    expect(await targets.mintWith(approved, async () => undefined)).toBeUndefined();
    expect(asked).toEqual([[own.uri, approved.uri]]);
    // What the next renewal mints for.
    expect(uris(targets.current())).toEqual([own.uri]);
  });

  test("a successful mint keeps the repository for later renewals, once", async () => {
    const targets = turnGitCredentialResources([own]);
    expect(await targets.mintWith(approved, async () => "minted")).toBe("minted");
    expect(await targets.mintWith(approved, async () => "again")).toBe("again");
    expect(uris(targets.current())).toEqual([own.uri, approved.uri]);
  });
});
