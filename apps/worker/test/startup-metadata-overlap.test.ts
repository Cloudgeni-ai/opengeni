import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";

import {
  TurnOperationCancelledError,
  waitForTurnOperation,
} from "../src/activities/agent-turn/sandbox-provision";

// Execute the production declarations with held I/O, not a second concurrency
// implementation. The placement check pins the authority and history boundaries.
const source = readFileSync(
  new URL("../src/activities/agent-turn/tool-environment.ts", import.meta.url),
  "utf8",
);
const start = source.indexOf("const canUseAgentsRead =");
const end = source.indexOf("const selectedFirstPartyMcpTools", start);
if (start < 0 || end < 0) throw new Error("Missing startup metadata stage");
// The stage reads the personal Skill index under this module-level bound.
const personalSkillBound = /^const PERSONAL_SKILL_MARKDOWN_MAX_BYTES = [^;\n]+;$/mu.exec(
  source,
)?.[0];
if (!personalSkillBound) throw new Error("Missing personal Skill index bound");

type StageOptions = {
  skills: false | "read";
  video: boolean;
  scheduled: boolean;
  /** The chat runs an agent of its own. */
  agentId?: string;
  /** The chat was started by another chat. */
  child?: boolean;
  /** The chat belongs to a Slack agent. */
  slackAgent?: boolean;
  /** The chat carries an agent configuration. */
  agent?: boolean;
};
type StageResult = {
  metadata: unknown[];
  canUseAgentsRead: Promise<unknown>;
  toolRouterHistoryRead: Promise<unknown>;
  initiatingHumanRead: Promise<unknown>;
};
const stage = new Function(
  "ports",
  "options",
  `
  const { requireWorkspace, getWorkspaceVideoGenerationPolicy, listSkillDescriptors,
    getSessionAgentChain, sessionHasToolRouterHistory, resolveInitiatingHuman } = ports;
  ${personalSkillBound}
  const db = {};
  const input = { accountId: "account", workspaceId: "workspace", sessionId: "session" };
  const turn = { id: "turn", initiatingHumanSubjectId: "human" };
  const deps = {
    fileAuthoritySubjectId: "human",
    connectionScope: { accountId: "account", workspaceId: "workspace" },
  };
  const session = {
    id: "session",
    rootSessionId: options.child ? "root" : "session",
    agentId: options.agentId ?? null,
    agent: options.agent ? {} : undefined,
    metadata: {},
  };
  const sessionSlackAgent = () => (options.slackAgent ? {} : null);
  const toolFamilies = { skills: options.skills };
  const videoSkillSelected = options.video;
  const scheduledTurnMcpServerIds = () => options.scheduled ? [] : null;
  return (async () => {
    ${source.slice(start, end)}
    return {
      metadata: [workspaceResult.value, skillConfiguration, sharedSkillDescriptors],
      canUseAgentsRead,
      toolRouterHistoryRead,
      initiatingHumanRead,
    };
  })();
`,
) as (
  ports: Record<string, (...args: unknown[]) => Promise<unknown>>,
  options: StageOptions,
) => Promise<StageResult>;

function deferred() {
  let resolve!: (value: unknown) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<unknown>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  void promise.catch(() => undefined);
  return { promise, resolve, reject };
}
const metadataReaders = [
  "requireWorkspace",
  "getWorkspaceVideoGenerationPolicy",
  "listSkillDescriptors",
];
// Read once per attempt further down; started here because nothing between
// this stage and their use writes what they read.
const earlyReaders = [
  "getSessionAgentChain",
  "sessionHasToolRouterHistory",
  "resolveInitiatingHuman",
];
const readers = [...metadataReaders, ...earlyReaders];
// The initiating human is awaited under the turn's cancellation wait instead,
// so the join, which cannot be cancelled, does not wait for it.
const joinedReaders = readers.filter((name) => name !== "resolveInitiatingHuman");
const everyBranch: StageOptions = {
  skills: "read",
  video: true,
  scheduled: false,
  agentId: "agent",
  agent: true,
};
const flush = async () => {
  for (let i = 0; i < 10; i++) await Promise.resolve();
};

for (const first of readers.keys()) {
  test(`every read starts before any settles; completion order ${first}`, async () => {
    const reads = readers.map(deferred);
    const calls: Array<{ name: string; args: unknown[] }> = [];
    const running = stage(
      Object.fromEntries(
        readers.map((name, i) => [
          name,
          (...args: unknown[]) => {
            calls.push({ name, args });
            return reads[i]!.promise;
          },
        ]),
      ),
      everyBranch,
    );
    let settled = false;
    void running.finally(() => {
      settled = true;
    });
    expect(calls.map((call) => call.name).sort()).toEqual([...readers].sort());
    // The metadata reads keep their order among themselves.
    expect(calls.map((call) => call.name).filter((name) => metadataReaders.includes(name))).toEqual(
      metadataReaders,
    );
    reads[first]!.resolve(first);
    await flush();
    expect(settled).toBe(false);
    for (const [i, read] of reads.entries()) read.resolve(i);
    const result = await running;
    expect(result.metadata).toEqual([0, 1, 2]);
    expect(await result.canUseAgentsRead).toBe(3);
    expect(await result.toolRouterHistoryRead).toBe(4);
    expect(await result.initiatingHumanRead).toBe(5);
    const argsOf = (name: string) => calls.find((call) => call.name === name)!.args;
    expect(argsOf("requireWorkspace")[1]).toBe("workspace");
    expect(argsOf("getWorkspaceVideoGenerationPolicy")[1]).toBe("workspace");
    expect(argsOf("listSkillDescriptors")[1]).toEqual({
      accountId: "account",
      workspaceId: "workspace",
      subjectId: "human",
    });
    expect(argsOf("listSkillDescriptors")[2]).toEqual({ personalSkillMarkdownMaxBytes: 8 * 1024 });
    expect(argsOf("getSessionAgentChain")[1]).toEqual({
      workspaceId: "workspace",
      sessionId: "session",
    });
    expect(argsOf("sessionHasToolRouterHistory")[1]).toEqual({
      accountId: "account",
      workspaceId: "workspace",
      sessionId: "session",
    });
    expect(argsOf("resolveInitiatingHuman").slice(1)).toEqual([
      { accountId: "account", workspaceId: "workspace" },
      "human",
      "turn",
    ]);
  });
}

for (const failed of metadataReaders.keys()) {
  test(`metadata failure ${failed} waits for every scope before propagating`, async () => {
    const reads = readers.map(deferred);
    const failure = new Error(`read ${failed} failed`);
    const running = stage(
      Object.fromEntries(readers.map((name, i) => [name, () => reads[i]!.promise])),
      everyBranch,
    );
    let settled = false;
    const observed = running.catch((error) => {
      settled = true;
      return error;
    });
    reads[failed]!.reject(failure);
    await flush();
    expect(settled).toBe(false);
    // Each of the other joined scopes holds the failure back until it settles.
    for (const [i, read] of reads.entries()) {
      if (i === failed || !joinedReaders.includes(readers[i]!)) continue;
      expect(settled).toBe(false);
      read.resolve(null);
      await flush();
    }
    // The initiating human read is still held: the join does not wait for it.
    expect(await observed).toBe(failure);
  });
}

for (const failed of earlyReaders.keys()) {
  const name = earlyReaders[failed]!;
  test(`${name} failure is raised where the read is used, not at the join`, async () => {
    const reads = readers.map(deferred);
    const failure = new Error(`${name} failed`);
    const running = stage(
      Object.fromEntries(readers.map((reader, i) => [reader, () => reads[i]!.promise])),
      everyBranch,
    );
    let settled = false;
    void running.finally(() => {
      settled = true;
    });
    reads[metadataReaders.length + failed]!.reject(failure);
    await flush();
    // The join still waits for every other scope.
    expect(settled).toBe(false);
    for (const read of reads) read.resolve("value");
    // The stage itself succeeds: an earlier step's failure would still win.
    const result = await running;
    expect(result.metadata).toEqual(["value", "value", "value"]);
    const early = [
      result.canUseAgentsRead,
      result.toolRouterHistoryRead,
      result.initiatingHumanRead,
    ];
    for (const [i, read] of early.entries()) {
      if (i === failed) await expect(read).rejects.toBe(failure);
      else expect(await read).toBe("value");
    }
  });
}

test("a held initiating-human read holds neither the join nor Stop", async () => {
  const reads = readers.map(deferred);
  const running = stage(
    Object.fromEntries(readers.map((name, i) => [name, () => reads[i]!.promise])),
    everyBranch,
  );
  for (const [i, read] of reads.entries()) {
    if (joinedReaders.includes(readers[i]!)) read.resolve(i);
  }
  // The stage finishes, so the tools phase receipt that follows is not held.
  const result = await running;
  expect(result.metadata).toEqual([0, 1, 2]);
  // The read is consumed only here, as before, where Stop can end the wait.
  const stop = new AbortController();
  let ended = false;
  const waited = waitForTurnOperation(result.initiatingHumanRead, stop.signal, undefined).catch(
    (error: unknown) => {
      ended = true;
      return error;
    },
  );
  await flush();
  expect(ended).toBe(false);
  stop.abort(new Error("stopped"));
  expect(await waited).toBeInstanceOf(TurnOperationCancelledError);
  // The read answering after the stop changes nothing.
  reads[readers.indexOf("resolveInitiatingHuman")]!.resolve("late");
  await flush();
});

test("a metadata failure wins over a failed early read", async () => {
  const failures = readers.map((name) => new Error(name));
  await expect(
    stage(
      Object.fromEntries(
        readers.map((name, i) => [
          name,
          async () => {
            throw failures[i];
          },
        ]),
      ),
      everyBranch,
    ),
  ).rejects.toBe(failures[0]);
});

test("scheduled and disabled metadata branches remain absent", async () => {
  const calls: string[] = [];
  const ports = Object.fromEntries(
    readers.map((name) => [
      name,
      async () => {
        calls.push(name);
        return name;
      },
    ]),
  );
  const human = "resolveInitiatingHuman";
  expect((await stage(ports, { skills: false, video: false, scheduled: true })).metadata).toEqual([
    null,
    null,
    [],
  ]);
  expect(calls).toEqual([human]);
  calls.length = 0;
  expect((await stage(ports, { skills: "read", video: false, scheduled: false })).metadata).toEqual(
    [metadataReaders[0], null, metadataReaders[2]],
  );
  expect(calls.sort()).toEqual([human, metadataReaders[0]!, metadataReaders[2]!].sort());
});

test("a chat without an agent reads no agent chain and no router history", async () => {
  const calls: string[] = [];
  const ports = Object.fromEntries(
    readers.map((name) => [
      name,
      async () => {
        calls.push(name);
        return name;
      },
    ]),
  );
  const plain = await stage(ports, { skills: false, video: false, scheduled: true });
  expect(await plain.canUseAgentsRead).toEqual([]);
  expect(await plain.toolRouterHistoryRead).toBe(false);
  expect(await plain.initiatingHumanRead).toBe("resolveInitiatingHuman");
  expect(calls).toEqual(["resolveInitiatingHuman"]);
  for (const chained of [{ agentId: "agent" }, { child: true }, { slackAgent: true }]) {
    calls.length = 0;
    const result = await stage(ports, {
      skills: false,
      video: false,
      scheduled: true,
      ...chained,
    });
    expect(await result.canUseAgentsRead).toBe("getSessionAgentChain");
    expect(await result.toolRouterHistoryRead).toBe(false);
    expect(calls.sort()).toEqual(["getSessionAgentChain", "resolveInitiatingHuman"]);
  }
  calls.length = 0;
  const configured = await stage(ports, {
    skills: false,
    video: false,
    scheduled: true,
    agent: true,
  });
  expect(await configured.canUseAgentsRead).toEqual([]);
  expect(await configured.toolRouterHistoryRead).toBe("sessionHasToolRouterHistory");
  expect(calls.sort()).toEqual(["resolveInitiatingHuman", "sessionHasToolRouterHistory"]);
});

test("workspace error retains precedence and no independent read escapes the join", async () => {
  const failures = metadataReaders.map((name) => new Error(name));
  await expect(
    stage(
      Object.fromEntries([
        ...metadataReaders.map((name, i) => [
          name,
          async () => {
            throw failures[i];
          },
        ]),
        ...earlyReaders.map((name) => [name, async () => name]),
      ]),
      everyBranch,
    ),
  ).rejects.toBe(failures[0]);
});

test("each early read is made once and joined where it was read before", () => {
  for (const name of earlyReaders) {
    expect(source.match(new RegExp(`\\b${name}\\(`, "g"))).toHaveLength(1);
  }
  const at = (text: string, from = 0) => {
    const index = source.indexOf(text, from);
    if (index < 0) throw new Error(`Missing ${text}`);
    return index;
  };
  // The agent chain still follows the title operation read.
  const agentChainJoin = at("const canUseAgents = await canUseAgentsRead;");
  expect(at("await getSessionTitleOperation(")).toBeLessThan(agentChainJoin);
  // The router fact is still joined before the session's tools revision is recorded.
  const routerJoin = at("const toolRouterInHistory = await toolRouterHistoryRead;");
  expect(agentChainJoin).toBeLessThan(routerJoin);
  const revision = at("await settleSessionFirstRequestToolsRevision(");
  expect(routerJoin).toBeLessThan(revision);
  // The initiating human is still joined, cancellably, after the tools phase
  // starts and before any tool is prepared.
  const toolsPhase = at('payload: { phase: "tools" }', revision);
  const humanJoin = at(
    "const initiatingHuman = await waitForTurnOperation(\n    initiatingHumanRead,\n    cancellationSignal,",
  );
  expect(toolsPhase).toBeLessThan(humanJoin);
  expect(humanJoin).toBeLessThan(at("runtime.prepareTools("));
  // It is not part of the metadata join, which cannot be cancelled.
  const join = source.slice(at("await Promise.allSettled([", start), end);
  expect(join.slice(0, join.indexOf("]);"))).not.toContain("initiatingHumanRead");
});

test("linked authority precedes metadata; catalog history and live video checks stay ordered", () => {
  expect(source.indexOf('throw new Error("Native identity link was revoked")')).toBeLessThan(start);
  expect(end).toBeLessThan(source.indexOf("runtime.prepareTools("));
  const agent = readFileSync(
    new URL("../src/activities/agent-turn/agent-build.ts", import.meta.url),
    "utf8",
  );
  expect(agent.match(/await recoveryAwareSessionInstructions\(/g)).toHaveLength(1);
  expect(agent.match(/getWorkspaceVideoGenerationPolicy\(/g)).toHaveLength(1);
  expect(agent.indexOf("await recoveryAwareSessionInstructions(")).toBeLessThan(
    agent.indexOf("await ensureSessionTurnContextSnapshots("),
  );
  expect(agent.indexOf("await ensureSessionTurnContextSnapshots(")).toBeLessThan(
    agent.indexOf("await getExternalLinkTurnAuthorization("),
  );
});
