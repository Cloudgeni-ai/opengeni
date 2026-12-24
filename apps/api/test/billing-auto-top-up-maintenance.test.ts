import { expect, spyOn, test } from "bun:test";
import { readFileSync } from "node:fs";
import { parseSync } from "oxc-parser";
import type { ApiRouteDeps } from "@opengeni/core";
import { testSettings } from "@opengeni/testing/settings";
import { createApp, createAppComposition } from "../src/app";
import {
  billingAutoTopUpMaintenance,
  startBillingAutoTopUpMaintenance,
} from "../src/billing-auto-top-up-maintenance";

test("keyset maintenance advances one bounded page and resets after the final page", async () => {
  const page = Array.from({ length: 50 }, (_, i) => String(i));
  const cursors: (string | null)[] = [],
    processed: string[] = [];
  const runner = billingAutoTopUpMaintenance({
    discover: async (after, limit) => {
      expect(limit).toBe(50);
      cursors.push(after);
      return after === null ? page : ["last"];
    },
    process: async (accountId) => {
      processed.push(accountId);
    },
    onError: () => {
      throw new Error("Unexpected error");
    },
  });
  await runner.run();
  expect(processed).toEqual(page);
  await runner.run();
  await runner.run();
  expect(cursors).toEqual([null, "49", null]);
  expect(processed).toHaveLength(101);
});

test("account and logger failures do not starve subsequent organizations", async () => {
  const processed: string[] = [],
    failed: (string | undefined)[] = [];
  const runner = billingAutoTopUpMaintenance({
    discover: async () => ["broken", "healthy"],
    process: async (id) => {
      processed.push(id);
      if (id === "broken") throw new Error("retry");
    },
    onError: (_error, id) => {
      failed.push(id);
      throw new Error("logger unavailable");
    },
  });
  await runner.run();
  await runner.run();
  expect(processed).toEqual(["broken", "healthy", "broken", "healthy"]);
  expect(failed).toEqual(["broken", "broken"]);
});

test("discovery failure retains the cursor for the next pass", async () => {
  let fail = true;
  const cursors: (string | null)[] = [],
    errors: unknown[] = [];
  const runner = billingAutoTopUpMaintenance({
    discover: async (after) => {
      cursors.push(after);
      if (after && fail) {
        fail = false;
        throw new Error("database unavailable");
      }
      return after ? [] : Array.from({ length: 50 }, (_, i) => String(i));
    },
    process: async () => {},
    onError: (error) => {
      errors.push(error);
    },
  });
  await runner.run();
  await runner.run();
  await runner.run();
  expect(cursors).toEqual([null, "49", "49"]);
  expect(errors).toHaveLength(1);
});

test("overlapping ticks share no concurrent pass and stop prevents subsequent accounts", async () => {
  const entered = Promise.withResolvers<void>(),
    release = Promise.withResolvers<void>();
  let discoveries = 0;
  const processed: string[] = [];
  const runner = billingAutoTopUpMaintenance({
    discover: async () => {
      discoveries++;
      return ["first", "second"];
    },
    process: async (id) => {
      processed.push(id);
      entered.resolve();
      await release.promise;
    },
    onError: () => {},
  });
  const running = runner.run();
  await entered.promise;
  await runner.run();
  expect(discoveries).toBe(1);
  let drained = false;
  const stopping = runner.stop().then(() => {
    drained = true;
  });
  await Promise.resolve();
  expect(drained).toBe(false);
  release.resolve();
  await running;
  await stopping;
  expect(drained).toBe(true);
  await runner.run();
  expect(processed).toEqual(["first"]);
  expect(discoveries).toBe(1);
});

function deps(overrides: Parameters<typeof testSettings>[0] = {}): ApiRouteDeps {
  return { db: {}, settings: testSettings(overrides) } as ApiRouteDeps;
}

/** Ids that sort like the database's. */
const ids = (count: number, prefix = "") =>
  Array.from({ length: count }, (_, i) => `${prefix}${String(i).padStart(6, "0")}`);
/** A database list: sorted, after the cursor, at most `limit`. */
const listed = (current: () => Iterable<string>) => async (after: string | null, limit: number) =>
  [...current()]
    .sort()
    .filter((id) => after === null || id > after)
    .slice(0, limit);
const noDiscovery = async (): Promise<string[]> => {
  throw new Error("The plain walk must not run");
};
const noErrors = (error: unknown) => {
  throw error;
};

test("a pass starts at most 50 charges, and the next passes reach everyone else once", async () => {
  const waiting = new Set(ids(120));
  const passes: number[] = [];
  let processed: string[] = [];
  const runner = billingAutoTopUpMaintenance({
    discover: noDiscovery,
    due: async () => ({ unfinished: async () => [], fresh: listed(() => waiting) }),
    process: async (id) => {
      processed.push(id);
      waiting.delete(id);
      return "worked";
    },
    onError: noErrors,
  });
  const all: string[] = [];
  for (let pass = 0; pass < 4; pass++) {
    processed = [];
    await runner.run();
    passes.push(processed.length);
    all.push(...processed);
  }
  expect(passes).toEqual([50, 50, 20, 0]);
  expect(all.sort()).toEqual(ids(120));
});

test("listed organizations with nothing to do cost no budget, so one pass gets past all of them", async () => {
  const idle = new Set(ids(230));
  const last = "zz-needs-credit";
  const processed: string[] = [];
  const runner = billingAutoTopUpMaintenance({
    discover: noDiscovery,
    due: async () => ({ unfinished: async () => [], fresh: listed(() => [...idle, last]) }),
    process: async (id) => {
      processed.push(id);
      return id === last ? "worked" : "idle";
    },
    onError: noErrors,
  });
  await runner.run();
  // Once around, wherever the walk began: each organization exactly once.
  expect(processed.sort()).toEqual([...ids(230), last]);
});

test("a pass checks at most 1,000 listed organizations, and the next passes continue from there", async () => {
  const idle = ids(2_300);
  const passes: string[][] = [];
  const runner = billingAutoTopUpMaintenance({
    discover: noDiscovery,
    due: async () => ({ unfinished: async () => [], fresh: listed(() => idle) }),
    process: async (id) => {
      passes.at(-1)!.push(id);
      return "idle";
    },
    onError: noErrors,
  });
  for (let pass = 0; pass < 3; pass++) {
    passes.push([]);
    await runner.run();
  }
  expect(passes.map((pass) => pass.length)).toEqual([1_000, 1_000, 1_000]);
  expect(new Set(passes.slice(0, 2).flat()).size).toBe(2_000);
  expect([...new Set(passes.flat())].sort()).toEqual(idle);
});

test("organizations whose charge keeps failing cannot keep others waiting", async () => {
  const broken = new Set(ids(60, "a"));
  const waiting = new Set([...broken, ...ids(40, "b")]);
  const charged: string[] = [];
  let attempts = 0;
  const runner = billingAutoTopUpMaintenance({
    discover: noDiscovery,
    due: async () => ({ unfinished: async () => [], fresh: listed(() => waiting) }),
    process: async (id) => {
      attempts++;
      if (broken.has(id)) throw new Error("Stripe is unavailable");
      waiting.delete(id);
      charged.push(id);
      return "worked";
    },
    onError: () => {},
  });
  await runner.run();
  expect(attempts).toBe(50);
  await runner.run();
  expect(attempts).toBe(100);
  expect(charged.sort()).toEqual(ids(40, "b"));
});

test("unfinished payments go first, rotate, and leave half the budget for new charges", async () => {
  const stuck = ids(60, "s");
  const fresh = ids(200, "f");
  let pass: string[] = [];
  const runner = billingAutoTopUpMaintenance({
    discover: noDiscovery,
    due: async () => ({ unfinished: listed(() => stuck), fresh: listed(() => fresh) }),
    process: async (id) => {
      pass.push(id);
      return "worked";
    },
    onError: noErrors,
  });
  const seen: string[] = [];
  for (const expected of [25, 25, 10, 25]) {
    pass = [];
    await runner.run();
    expect(pass).toHaveLength(50);
    expect(pass.slice(0, expected).every((id) => id.startsWith("s"))).toBe(true);
    expect(pass.slice(expected).every((id) => id.startsWith("f"))).toBe(true);
    seen.push(...pass.slice(0, expected));
  }
  expect(seen).toEqual([...stuck, ...stuck.slice(0, 25)]);
});

test("an organization gets one turn per pass, so a finished payment is not followed at once by a new charge", async () => {
  let pending = true;
  const processed: string[] = [];
  const runner = billingAutoTopUpMaintenance({
    discover: noDiscovery,
    due: async () => ({
      unfinished: async () => (pending ? ["org"] : []),
      fresh: listed(() => (pending ? [] : ["org"])),
    }),
    process: async (id) => {
      processed.push(id);
      pending = false;
      return "worked";
    },
    onError: noErrors,
  });
  await runner.run();
  expect(processed).toEqual(["org"]);
  await runner.run();
  expect(processed).toEqual(["org", "org"]);
});

test("without the list the plain walk continues; with it, the plain walk stops", async () => {
  let available = false;
  const discovered: (string | null)[] = [];
  const processed: string[] = [];
  const runner = billingAutoTopUpMaintenance({
    discover: async (after, limit) => {
      discovered.push(after);
      expect(limit).toBe(50);
      return ["every-organization"];
    },
    due: async () =>
      available ? { unfinished: async () => [], fresh: listed(() => ["due"]) } : null,
    process: async (id) => {
      processed.push(id);
      return "worked";
    },
    onError: noErrors,
  });
  await runner.run();
  available = true;
  await runner.run();
  expect(discovered).toEqual([null]);
  expect(processed).toEqual(["every-organization", "due"]);
});

test("a failing list falls back within the same budget and gives nobody a second turn", async () => {
  const limits: number[] = [];
  const processed: string[] = [];
  const errors: unknown[] = [];
  const runner = billingAutoTopUpMaintenance({
    discover: async (_after, limit) => {
      limits.push(limit);
      return ["both", "other"];
    },
    due: async () => ({
      unfinished: async () => ["both"],
      fresh: async () => {
        throw new Error("statement timeout");
      },
    }),
    process: async (id) => {
      processed.push(id);
      return "worked";
    },
    onError: (error) => {
      errors.push(error);
    },
  });
  await runner.run();
  expect(limits).toEqual([49]);
  expect(processed).toEqual(["both", "other"]);
  expect(errors).toHaveLength(1);
});

test("with new charges off only unfinished payments are looked at", async () => {
  const processed: string[] = [];
  const runner = billingAutoTopUpMaintenance({
    discover: noDiscovery,
    due: async () => ({ unfinished: async () => ["pending"], fresh: null }),
    process: async (id) => {
      processed.push(id);
      return "worked";
    },
    onError: noErrors,
  });
  await runner.run();
  expect(processed).toEqual(["pending"]);
});

test("stopping ends the list walk after the organization in progress", async () => {
  const processed: string[] = [];
  const runner = billingAutoTopUpMaintenance({
    discover: noDiscovery,
    due: async () => ({ unfinished: async () => [], fresh: listed(() => ids(10)) }),
    process: async (id) => {
      processed.push(id);
      void runner.stop();
      return "worked";
    },
    onError: noErrors,
  });
  await runner.run();
  expect(processed).toHaveLength(1);
});

test("startup requires Stripe configuration, not the fresh-charge activation flag", async () => {
  let starts = 0,
    runs = 0;
  const factory = () => {
    starts++;
    return {
      run: async () => {
        runs++;
      },
      stop: async () => {},
    };
  };
  expect(startBillingAutoTopUpMaintenance(deps(), factory)).toBeNull();
  expect(startBillingAutoTopUpMaintenance(deps({ billingMode: "stripe" }), factory)).toBeNull();
  expect(
    startBillingAutoTopUpMaintenance(deps({ stripeSecretKey: "sk_test_fixture" }), factory),
  ).toBeNull();
  const handle = startBillingAutoTopUpMaintenance(
    deps({
      billingMode: "stripe",
      stripeSecretKey: "sk_test_fixture",
      billingAutoTopUpEnabled: false,
    }),
    factory,
  );
  try {
    expect(handle).not.toBeNull();
    expect(starts).toBe(1);
    expect(runs).toBe(1);
  } finally {
    handle?.stop();
  }
});

test("a failing list is reported with its database code, never its text", async () => {
  const warnings: unknown[][] = [];
  const configured = {
    ...deps({ billingMode: "stripe", stripeSecretKey: "sk_test_fixture" }),
    db: {
      execute: async () => {
        throw new Error("Failed query", {
          cause: Object.assign(new Error("customer-123 timed out"), { code: "57014" }),
        });
      },
    },
    observability: { warn: (...args: unknown[]) => warnings.push(args) },
  } as unknown as ApiRouteDeps;
  await startBillingAutoTopUpMaintenance(configured)!.stop();
  expect(warnings.length).toBeGreaterThan(0);
  for (const warning of warnings)
    expect(warning).toEqual([
      "Automatic top-up could not list organizations",
      { sqlState: "57014" },
    ]);
});

test("duplicate application startup shares a handle; stopping allows a clean restart", () => {
  const configured = deps({ billingMode: "stripe", stripeSecretKey: "sk_test_fixture" });
  let starts = 0,
    stops = 0;
  const factory = () => {
    starts++;
    return {
      run: async () => {},
      stop: async () => {
        stops++;
      },
    };
  };
  const first = startBillingAutoTopUpMaintenance(configured, factory)!;
  expect(startBillingAutoTopUpMaintenance(configured, factory)).toBe(first);
  expect(starts).toBe(1);
  first.stop();
  const second = startBillingAutoTopUpMaintenance(configured, factory)!;
  try {
    expect(second).not.toBe(first);
    expect(starts).toBe(2);
    expect(stops).toBe(1);
  } finally {
    second.stop();
  }
});

test("actual API composition exposes a disposer that clears the timer and stops further discovery", async () => {
  let discoveries = 0;
  const ticks: (() => void)[] = [];
  const timers: object[] = [];
  const schedule = spyOn(globalThis, "setInterval").mockImplementation(((
    callback: () => void,
    ms: number,
  ) => {
    expect(ms).toBe(60_000);
    ticks.push(callback);
    const timer = { unref() {} };
    timers.push(timer);
    return timer;
  }) as typeof setInterval);
  const clear = spyOn(globalThis, "clearInterval").mockImplementation(() => {});
  const composition = createAppComposition(
    {
      settings: testSettings({ billingMode: "stripe", stripeSecretKey: "sk_test_fixture" }),
      db: {
        execute: async () => {
          discoveries++;
          return [];
        },
      } as never,
      bus: {} as never,
      workflowClient: {} as never,
      managedAuth: null,
    },
    { startBillingAutoTopUps: true },
  );
  try {
    expect(discoveries).toBe(1);
    expect(ticks).toHaveLength(1);
    await composition.stopBillingAutoTopUps();
    expect(clear).toHaveBeenCalledWith(timers[0]);
    ticks[0]!();
    await Promise.resolve();
    expect(discoveries).toBe(1);
  } finally {
    await composition.stopBillingAutoTopUps();
    schedule.mockRestore();
    clear.mockRestore();
  }
});

test("startApi close stops top-up admission before other drains and awaits it before closing database", () => {
  const text = readFileSync(new URL("../src/index.ts", import.meta.url), "utf8");
  const parsed = parseSync("index.ts", text);
  expect(parsed.errors).toEqual([]);
  const entry = parsed.program.body.find(
    (node: any) =>
      node.type === "ExportNamedDeclaration" && node.declaration?.id?.name === "startApi",
  ) as any;
  const composition = entry.declaration.body.body.find(
    (node: any) =>
      node.type === "VariableDeclaration" &&
      node.declarations[0]?.init?.callee?.name === "createAppComposition",
  );
  const lifecycle = composition.declarations[0].init.arguments[1].properties.find(
    (node: any) => node.key?.name === "startBillingAutoTopUps",
  );
  expect(lifecycle.value.value).toBe(true);
  const returned = entry.declaration.body.body.find((node: any) => node.type === "ReturnStatement");
  const close = returned.argument.properties.find((node: any) => node.key?.name === "close").value;
  const first = close.body.body[0];
  expect(first.type).toBe("VariableDeclaration");
  expect(first.declarations[0].init.callee.name).toBe("stopBillingAutoTopUps");
  expect(first.declarations[0].id.name).toBe("billingAutoTopUpsStopped");
  const drain = close.body.body.find(
    (node: any) =>
      node.type === "ExpressionStatement" &&
      node.expression.type === "AwaitExpression" &&
      node.expression.argument?.name === "billingAutoTopUpsStopped",
  );
  expect(drain).toBeDefined();
  const closeSource = text.slice(close.start, close.end);
  expect(drain.end - close.start).toBeLessThan(closeSource.indexOf("dbClient.close()"));
});

test("createApp and default composition never start an ownerless billing timer for an embedded router", async () => {
  const schedule = spyOn(globalThis, "setInterval");
  let discoveries = 0;
  const embedded = {
    settings: testSettings({
      billingMode: "stripe",
      stripeSecretKey: "sk_test_fixture",
      billingAutoTopUpEnabled: true,
    }),
    db: {
      execute: async () => {
        discoveries++;
        return [];
      },
    } as never,
    bus: {} as never,
    workflowClient: {} as never,
    managedAuth: null,
  };
  try {
    const router = createApp(embedded);
    expect(typeof router.fetch).toBe("function");
    const composition = createAppComposition(embedded);
    await composition.stopBillingAutoTopUps();
    expect(discoveries).toBe(0);
    expect(schedule).not.toHaveBeenCalled();
  } finally {
    schedule.mockRestore();
  }
});
