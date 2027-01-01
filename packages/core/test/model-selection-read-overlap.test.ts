import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { parseSync } from "oxc-parser";
import { CLAUDE_CONNECTION_KINDS } from "@opengeni/config";

const source = readFileSync(new URL("../src/default-session-model.ts", import.meta.url), "utf8");
const parsed = parseSync("default-session-model.ts", source);
expect(parsed.errors).toEqual([]);
const declaration = parsed.program.body
  .map((node) => (node.type === "ExportNamedDeclaration" ? node.declaration : node))
  .find(
    (node) =>
      node?.type === "FunctionDeclaration" && node.id?.name === "loadWorkspaceModelSelectionInput",
  );
if (declaration?.type !== "FunctionDeclaration") throw new Error("Missing production loader");

const dependencies = [
  "loadAntigravityModelIds",
  "loadCursorModelIds",
  "loadCoreRoutedClaudeCatalogReadiness",
  "connectionRestrictionsAndXaiReadiness",
  "loadWorkspaceClaudeSubscriptionReadiness",
  "claudeCodeEnabledFor",
  "getWorkspaceModelPolicy",
  "loadWorkspaceCodexCatalogReadiness",
  "loadWorkspaceModelCatalogInputs",
  "workspaceProviderApiKeyConnectionMetadataFromConnections",
];
// Execute the complete current production declaration, not a copied parallel
// recipe. The real helpers are replaced only at their existing read boundaries.
const productionLoader = new Function(
  "ports",
  new Bun.Transpiler({ loader: "ts" }).transformSync(`
    const { CLAUDE_CONNECTION_KINDS, ${dependencies.join(", ")} } = ports;
    const loader = ${source.slice(declaration.start, declaration.end)};
    return loader;
  `),
);

function deferred() {
  let resolve!: (value: unknown) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<unknown>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  void promise.catch(() => undefined);
  return { promise, resolve, reject };
}
const flush = async () => {
  for (let i = 0; i < 24; i++) await Promise.resolve();
};

function fixture(
  input: {
    subscription?: boolean;
    observe?: boolean | "default";
    syncFailure?: string;
    transaction?: boolean;
  } = {},
) {
  const db = input.transaction ? { rollback: () => undefined } : {};
  const settings = {
    claudeSubscriptionEnabled: input.subscription !== false,
    antigravitySubscriptionEnabled: true,
    cursorSubscriptionEnabled: true,
  };
  const context = {
    accountId: "account",
    workspaceId: "workspace",
    subjectId: "user:caller",
    xaiAuthoritySnapshot: { frozen: "xai" },
    claudeAuthoritySnapshot: { frozen: "claude" },
  };
  const values: Record<string, unknown> = {
    antigravity: ["antigravity/gemini-3-pro"],
    cursor: ["cursor/composer-2.5"],
    // Claude's provider route, read once for both Claude readers (null: legacy).
    "claude-core": null,
    restrictions: { restrictions: { "supergrok/": ["allowed"] }, xaiSubscriptionActive: true },
    claude: { workspace: true, organization: false },
    policy: { allowedProviders: ["anthropic"], allowedModels: null },
    // Codex readiness and live availability come from one cutover-aware read.
    codex: { active: true, observations: {} },
    // Workspace API-key readiness is derived from one metadata read; the
    // fixture keys it by provider so the derivation port stays trivial.
    connections: {
      vercel_gateway: { connectionId: "gateway", version: 1 },
      anthropic: { connectionId: "metadata-only", version: 4 },
    },
    "workspace-models": {
      vercel_gateway: ["gateway-model"],
      openrouter: ["openrouter-model"],
      anthropic: ["workspace-anthropic"],
      claude_subscription: ["workspace-subscription"],
    },
    "org-catalog": {
      vercel_gateway: { active: true, models: ["org-gateway"] },
      openrouter: { active: false, models: ["org-openrouter"] },
      anthropic: { active: true, models: ["org-anthropic"] },
      claude_subscription: { active: false, models: ["org-subscription"] },
    },
  };
  values.catalog = {
    workspaceConnections: values.connections,
    workspaceCustomModels: values["workspace-models"],
    organizationProviders: values["org-catalog"],
  };
  delete values.connections;
  delete values["workspace-models"];
  delete values["org-catalog"];
  const holds = Object.fromEntries(Object.keys(values).map((name) => [name, deferred()]));
  const calls: { name: string; args: unknown[] }[] = [];
  const syncError = new Error("synchronous read failure");
  const read = (name: string, args: unknown[]) => {
    calls.push({ name, args });
    if (input.syncFailure === name) throw syncError;
    return holds[name]!.promise;
  };
  const ports = {
    CLAUDE_CONNECTION_KINDS,
    claudeCodeEnabledFor: () => false,
    loadAntigravityModelIds: (...args: unknown[]) => read("antigravity", args),
    loadCursorModelIds: (...args: unknown[]) => read("cursor", args),
    loadCoreRoutedClaudeCatalogReadiness: (...args: unknown[]) => read("claude-core", args),
    connectionRestrictionsAndXaiReadiness: (...args: unknown[]) => read("restrictions", args),
    loadWorkspaceClaudeSubscriptionReadiness: (...args: unknown[]) => read("claude", args),
    getWorkspaceModelPolicy: (...args: unknown[]) => read("policy", args),
    loadWorkspaceCodexCatalogReadiness: (...args: unknown[]) => read("codex", args),
    loadWorkspaceModelCatalogInputs: (...args: unknown[]) => read("catalog", args),
    workspaceProviderApiKeyConnectionMetadataFromConnections: (
      connections: Record<string, unknown>,
      kind: string,
    ) => connections[kind] ?? null,
  };
  const running = productionLoader(ports)(
    db,
    settings,
    context,
    input.observe === "default" ? undefined : { observeAvailability: input.observe === true },
  ) as Promise<any>;
  void running.catch(() => undefined);
  let settled = false;
  void running.then(
    () => {
      settled = true;
    },
    () => {
      settled = true;
    },
  );
  return {
    db,
    settings,
    context,
    values,
    holds,
    calls,
    running,
    syncError,
    names: () => calls.map((call) => call.name),
    settled: () => settled,
    release(names: string[]) {
      for (const name of names) holds[name]!.resolve(values[name]);
    },
    async cleanup() {
      for (const [name, hold] of Object.entries(holds)) hold.resolve(values[name]);
      await running.catch(() => undefined);
    },
  };
}

const catalogReads = ["catalog"];

test("the public catalog batch starts while the policy/readiness batch is held", async () => {
  const f = fixture();
  try {
    await flush();
    for (const name of catalogReads) expect(f.names()).toContain(name);
    expect(f.settled()).toBe(false);
    expect(f.names()).not.toContain("observations");
    f.release(catalogReads);
    await flush();
    expect(f.settled()).toBe(false);
  } finally {
    await f.cleanup();
  }
});

for (const first of ["inputs", "catalog"] as const) {
  test(`${first} completion alone cannot return an incomplete model admission input`, async () => {
    const f = fixture();
    try {
      await flush();
      const inputs = Object.keys(f.values).filter((name) => !catalogReads.includes(name));
      f.release(first === "inputs" ? inputs : catalogReads);
      await flush();
      expect(f.settled()).toBe(false);
      f.release(first === "inputs" ? catalogReads : inputs);
      const result = await f.running;
      expect(result).toEqual({
        settings: f.settings,
        policy: f.values.policy,
        connectionModelRestrictions: { "supergrok/": ["allowed"] },
        xaiSubscriptionActive: true,
        codexSubscriptionActive: true,
        antigravityModelIds: f.values.antigravity,
        cursorModelIds: f.values.cursor,
        claudeCodeAvailable: false,
        observations: {},
        workspaceGatewayConnectionActive: true,
        workspaceGatewayCustomModels: ["gateway-model"],
        workspaceOpenRouterConnectionActive: false,
        workspaceOpenRouterCustomModels: ["openrouter-model"],
        organizationGatewayConnectionActive: true,
        organizationOpenRouterConnectionActive: false,
        organizationGatewayCustomModels: ["org-gateway"],
        organizationOpenRouterCustomModels: ["org-openrouter"],
        workspaceOpperConnectionActive: false,
        workspaceOpperCustomModels: [],
        organizationOpperConnectionActive: false,
        organizationOpperCustomModels: [],
        organizationDirect: {
          openai: { active: false, models: [] },
          azure_openai: { active: false, endpoint: null, models: [] },
        },
        claudeConnections: {
          anthropic: { active: true, models: ["org-anthropic"] },
          claude_subscription: { active: false, models: ["org-subscription"] },
        },
        workspaceClaudeConnections: {
          anthropic: { active: true, models: ["workspace-anthropic"] },
          claude_subscription: { active: true, models: ["workspace-subscription"] },
        },
      });
    } finally {
      await f.cleanup();
    }
  });
}

test("subscription activation waits for the same exact fresh/frozen-subject readiness read", async () => {
  const f = fixture();
  try {
    await flush();
    f.release(Object.keys(f.values).filter((name) => name !== "claude"));
    await flush();
    expect(f.settled()).toBe(false);
    const read = f.calls.filter((call) => call.name === "claude");
    expect(read).toEqual([{ name: "claude", args: [f.db, f.settings, f.context, null] }]);
    expect(f.calls.filter((call) => call.name === "claude-core")).toEqual([
      { name: "claude-core", args: [f.db, f.settings, f.context] },
    ]);
    f.holds.claude!.resolve({ workspace: false, organization: true });
    const result = await f.running;
    expect(result.claudeConnections.claude_subscription.active).toBe(true);
    expect(result.workspaceClaudeConnections.claude_subscription.active).toBe(false);
  } finally {
    await f.cleanup();
  }
});

test("disabled subscription skips only its catalog; every read keeps its exact scope and call count", async () => {
  for (const subscription of [true, false]) {
    const f = fixture({ subscription });
    try {
      await flush();
      const providerKinds = [
        "vercel_gateway",
        "openrouter",
        "opper",
        "anthropic",
        ...(subscription ? ["claude_subscription"] : []),
      ];
      expect(new Set(f.names()).size).toBe(f.names().length);
      for (const { name, args } of f.calls) {
        expect(args[0]).toBe(f.db);
        if (name === "catalog")
          expect(args[1]).toEqual({
            accountId: f.context.accountId,
            workspaceId: f.context.workspaceId,
            providerKinds,
            organizationProviderKinds: [...providerKinds, "openai", "azure_openai"],
          });
        else if (name === "restrictions" || name === "claude")
          expect(args.slice(1)).toEqual([f.settings, f.context, null]);
        else if (name === "claude-core" || name === "antigravity" || name === "cursor")
          expect(args.slice(1)).toEqual([f.settings, f.context]);
        else if (name === "codex")
          expect(args.slice(1)).toEqual([
            f.settings,
            {
              accountId: f.context.accountId,
              workspaceId: f.context.workspaceId,
              subjectId: f.context.subjectId,
            },
            { observeAvailability: false },
          ]);
        else expect(args.slice(1)).toEqual([f.context.workspaceId]);
      }
      f.release(Object.keys(f.values));
      const result = await f.running;
      if (subscription) {
        expect(result.claudeConnections).toHaveProperty("claude_subscription");
      } else {
        expect(result.claudeConnections).not.toHaveProperty("claude_subscription");
        expect(result.workspaceClaudeConnections).not.toHaveProperty("claude_subscription");
      }
    } finally {
      await f.cleanup();
    }
  }
});

test("opt-in live availability is still requested exactly once, never for stable create admission", async () => {
  const f = fixture({ observe: true });
  try {
    await flush();
    expect(f.calls.filter((call) => call.name === "codex")).toEqual([
      {
        name: "codex",
        args: [
          f.db,
          f.settings,
          {
            accountId: f.context.accountId,
            workspaceId: f.context.workspaceId,
            subjectId: f.context.subjectId,
          },
          { observeAvailability: true },
        ],
      },
    ]);
    const observations = { marker: "availability" };
    f.holds.codex!.resolve({ active: true, observations });
    f.release(Object.keys(f.values).filter((name) => name !== "codex"));
    expect((await f.running).observations).toBe(observations);
  } finally {
    await f.cleanup();
  }
});

test("the loader's existing omitted-options default still observes live availability once", async () => {
  const f = fixture({ observe: "default" });
  try {
    await flush();
    const codexCalls = f.calls.filter((call) => call.name === "codex");
    expect(codexCalls).toHaveLength(1);
    expect(codexCalls[0]!.args[3]).toEqual({ observeAvailability: true });
    const observations = { marker: "availability" };
    f.holds.codex!.resolve({ active: true, observations });
    f.release(Object.keys(f.values).filter((name) => name !== "codex"));
    expect((await f.running).observations).toBe(observations);
  } finally {
    await f.cleanup();
  }
});

test("transaction handles retain the serial catalog boundary, with no new concurrent savepoints", async () => {
  const f = fixture({ transaction: true });
  try {
    await flush();
    for (const name of catalogReads) expect(f.names()).not.toContain(name);
    f.release(Object.keys(f.values).filter((name) => !catalogReads.includes(name)));
    await flush();
    for (const name of catalogReads) expect(f.names()).toContain(name);
    expect(f.settled()).toBe(false);
    f.release(catalogReads);
    await f.running;
  } finally {
    await f.cleanup();
  }
});

test("a refused transaction input batch never starts catalog reads", async () => {
  const f = fixture({ transaction: true });
  const error = new Error("transaction input refusal");
  try {
    f.holds.policy!.reject(error);
    await expect(f.running).rejects.toBe(error);
    for (const name of catalogReads) expect(f.names()).not.toContain(name);
  } finally {
    await f.cleanup();
  }
});

for (const failure of ["policy", "catalog"] as const) {
  test(`${failure} failure waits for the other read wave and prevents downstream admission`, async () => {
    const f = fixture();
    const error = new Error(failure);
    let admitted = false;
    const admission = f.running.then(() => {
      admitted = true;
    });
    void admission.catch(() => undefined);
    try {
      await flush();
      f.holds[failure]!.reject(error);
      await flush();
      expect(f.settled()).toBe(false);
      expect(admitted).toBe(false);
      f.release(Object.keys(f.values));
      await expect(f.running).rejects.toBe(error);
      await admission.catch(() => undefined);
      expect(admitted).toBe(false);
    } finally {
      await f.cleanup();
    }
  });
}

for (const first of ["policy", "catalog"] as const) {
  test(`dual failure retains original input-wave priority when ${first} rejects first`, async () => {
    const f = fixture();
    const errors = { policy: new Error("policy"), catalog: new Error("catalog") };
    try {
      await flush();
      f.holds[first]!.reject(errors[first]);
      await flush();
      expect(f.settled()).toBe(false);
      const second = first === "policy" ? "catalog" : "policy";
      f.holds[second]!.reject(errors[second]);
      await expect(f.running).rejects.toBe(errors.policy);
    } finally {
      await f.cleanup();
    }
  });
}

for (const failure of ["policy", "catalog"] as const) {
  test(`synchronous ${failure} refusal cannot escape the other wave join`, async () => {
    const f = fixture({ syncFailure: failure });
    try {
      await flush();
      expect(f.settled()).toBe(false);
      f.release(Object.keys(f.values));
      await expect(f.running).rejects.toBe(f.syncError);
    } finally {
      await f.cleanup();
    }
  });
}
