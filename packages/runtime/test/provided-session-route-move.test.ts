// A live provided session keeps its own environment across a mid-attempt route
// move. The real failure: a lazy turn box resumed with the environment it was
// created with (setup pins the agent's manifest to it), the model swapped the
// chat to a Connected Machine whose session carries the turn's declared
// environment, and context compaction then started a second SDK run in the same
// attempt with the same agent. The Agents SDK compared the moved route's
// environment with the agent's pinned one at run start and refused the run
// ("Live sandbox sessions cannot change manifest environment variables"), which
// failed the whole turn. The SDK never applies an environment delta to a
// provided session, so the live session's environment wins and the run goes on.

import { afterEach, describe, expect, test } from "bun:test";
import type { Model, ModelRequest, ModelResponse, StreamEvent } from "@openai/agents";
import { dir, file, Manifest } from "@openai/agents/sandbox";
import { ScriptedModel, assistantMessage, functionCall } from "@opengeni/testing/scripted-model";
import { testSettings } from "@opengeni/testing/settings";
import {
  buildManifest,
  buildOpenGeniAgent,
  createSandboxClientForBackend,
  pinProvidedSessionManifestEnvironment,
  runAgentStream,
} from "../src/index";
import {
  MockAgentResponder,
  RoutingSandboxSession,
  createMockSelfhostedOpStream,
  makeActiveBackendResolver,
  type ActivePointer,
  type RoutableBackendSession,
} from "../src/sandbox";

const agentsCoreEntry = import.meta.resolve("@openai/agents-core");
const { applyManifestToProvidedSession } = (await import(
  new URL("./sandbox/runtime/providedSessionManifest.mjs", agentsCoreEntry).href
)) as {
  applyManifestToProvidedSession: (session: unknown, manifest: unknown) => Promise<void>;
};

const WS = "11111111-1111-1111-1111-111111111111";
const connectionInstanceId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const settings = testSettings({ sandboxBackend: "local", webSearchEnabled: false });

/** The box's environment from the deploy that created it, and this turn's. */
const BOX_ENVIRONMENT = { HOME: "/workspace", OPENGENI_DEPLOY_REVISION: "created-by-old-deploy" };
const TURN_ENVIRONMENT = { HOME: "/workspace", OPENGENI_DEPLOY_REVISION: "current-deploy" };

type LocalBox = RoutableBackendSession & {
  state: { manifest: Manifest; workspaceRootPath: string };
  close(): Promise<void>;
};
const boxes: LocalBox[] = [];
afterEach(async () => {
  for (const box of boxes.splice(0)) await box.close().catch(() => undefined);
});

async function environmentOf(manifest: Manifest): Promise<Record<string, string>> {
  return await manifest.resolveEnvironment();
}

/** Runs `before` ahead of the wrapped model's next request, like the worker's
 * provider-dispatch checkpoint between tool batches. */
class CheckpointedModel implements Model {
  constructor(
    private readonly inner: ScriptedModel,
    private readonly before: (call: number) => Promise<void>,
  ) {}
  async getResponse(request: ModelRequest): Promise<ModelResponse> {
    await this.before(this.inner.calls);
    return await this.inner.getResponse(request);
  }
  async *getStreamedResponse(request: ModelRequest): AsyncIterable<StreamEvent> {
    await this.before(this.inner.calls);
    yield* this.inner.getStreamedResponse(request);
  }
}

describe("provided session route move within one attempt", () => {
  test("a second run after a swap to a Connected Machine keeps going (the live environment wins)", async () => {
    // The lazy home box, resumed with the environment it was created with.
    const client = createSandboxClientForBackend("local", settings) as unknown as {
      create(manifest?: unknown): Promise<LocalBox>;
    };
    const home = await client.create({});
    boxes.push(home);
    home.state.manifest = buildManifest(settings, [], BOX_ENVIRONMENT);

    // The chat's route: home first, then the Connected Machine the model swaps to.
    let pointer: ActivePointer = { activeSandboxId: null, activeEpoch: 0 };
    const responder = new MockAgentResponder({ hostname: "connected-machine" });
    const stream = createMockSelfhostedOpStream({
      responder,
      workspaceId: WS,
      agentId: "enroll-1",
      connectionInstanceId,
    });
    const resolveActiveBackend = makeActiveBackendResolver({
      workspaceId: WS,
      defaultBackend: home,
      defaultKind: "local",
      getSandbox: async (id) =>
        id === "sbx-machine"
          ? { id, kind: "selfhosted", name: "machine", enrollmentId: "enroll-1" }
          : null,
      resolveSelfhostedConnection: async () => ({
        connectionInstanceId,
        workspaceRoot: "/workspace",
        opStream: stream.opStream,
        operationResourcePolicy: {
          memoryMaxBytes: null,
          memoryHighBytes: null,
          cpuMaxMillicores: null,
          revision: 0,
        },
        operationResourcePolicySupported: true,
        operationCpuQuotaSupported: true,
      }),
      controlRpcFactory: () => stream.controlRpc,
      relay: { host: "relay.test", port: 443, tls: true },
      // The machine session carries the turn's declared environment.
      environment: TURN_ENVIRONMENT,
    });
    const proxy = new RoutingSandboxSession({
      readPointer: async () => ({ ...pointer }),
      resolveActiveBackend,
      defaultResolved: { session: home, sandboxId: null, kind: "local", activeEpoch: 0 },
    });

    const scripted = new ScriptedModel([
      { output: [functionCall("exec_command", { cmd: "echo on-home" })] },
      { output: [assistantMessage("swapped")] },
      { output: [assistantMessage("continued after compaction")] },
    ]);
    const model = new CheckpointedModel(scripted, async (call) => {
      if (call !== 1) return;
      // The model's swap committed a new pointer; the dispatch checkpoint before
      // the next request adopts the moved route, as the worker does.
      pointer = { activeSandboxId: "sbx-machine", activeEpoch: 1 };
      await proxy.assertActiveRouteContinuable();
    });
    // The turn's agent declares the turn's environment; the lazy provisioner's
    // setup then pins it to the resumed box's own environment.
    const agent = buildOpenGeniAgent(settings, [], {
      model,
      sandboxEnvironment: TURN_ENVIRONMENT,
    });
    await pinProvidedSessionManifestEnvironment(agent, home);
    const agentManifest = (agent as unknown as { defaultManifest: Manifest }).defaultManifest;
    expect(await environmentOf(agentManifest)).toEqual(BOX_ENVIRONMENT);

    const runOnce = async (input: string) => {
      const result = await runAgentStream(agent, input, settings, {
        ownedSandbox: { client, session: proxy, setupSession: home, deferredSetup: true },
        sandboxEnvironment: TURN_ENVIRONMENT,
      });
      for await (const _ of result.toStream()) void _;
      await result.completed;
    };

    // The attempt's first run: a command on home, then the swap.
    await runOnce("work, then move to the machine");
    const machineManifest = (proxy.state as { manifest: Manifest }).manifest;
    expect(machineManifest.root).toBe("/workspace");
    expect(await environmentOf(machineManifest)).toEqual(TURN_ENVIRONMENT);

    // Compaction re-enters the attempt: a new SDK run, same agent, same proxy.
    await runOnce("continue");

    expect(scripted.calls).toBe(3);
    // The live machine session kept its own environment; nothing was applied.
    expect(await environmentOf((proxy.state as { manifest: Manifest }).manifest)).toEqual(
      TURN_ENVIRONMENT,
    );
  });
});

describe("provided session manifest reconciliation (patched Agents SDK)", () => {
  const liveSession = (manifest: Manifest) => ({
    state: { manifest },
    materialized: [] as string[],
    async materializeEntry(args: { path: string }) {
      this.materialized.push(args.path);
    },
  });

  test("a different declared environment is not applied and does not refuse the run", async () => {
    const session = liveSession(
      new Manifest({ environment: BOX_ENVIRONMENT, entries: { "repos/a": dir() } }),
    );
    await applyManifestToProvidedSession(
      session,
      new Manifest({
        environment: TURN_ENVIRONMENT,
        entries: { "repos/a": dir(), "repos/b": dir() },
      }),
    );
    // Additive entries still materialize; the live environment stays.
    expect(session.materialized).toEqual(["repos/b"]);
    expect(await environmentOf(session.state.manifest)).toEqual(BOX_ENVIRONMENT);
  });

  test("the remaining refusals carry a structural code and keep their message", async () => {
    const refusals: Array<[Manifest, Manifest, RegExp]> = [
      [new Manifest({ root: "/workspace" }), new Manifest({ root: "/srv" }), /manifest\.root/],
      [
        new Manifest({ entries: { data: dir() } }),
        new Manifest({ entries: { data: file({ content: "x" }) } }),
        /cannot replace manifest entry types: data/,
      ],
      [
        new Manifest({ entries: { notes: file({ content: "one" }) } }),
        new Manifest({ entries: { notes: file({ content: "two" }) } }),
        /cannot change manifest entries: notes/,
      ],
    ];
    for (const [current, target, message] of refusals) {
      const error = await applyManifestToProvidedSession(liveSession(current), target).catch(
        (caught: unknown) => caught,
      );
      expect(error).toBeInstanceOf(Error);
      expect((error as Error).message).toMatch(message);
      expect((error as { code?: unknown }).code).toBe("provided_session_manifest_refused");
    }
  });
});
