import { afterAll, beforeAll, beforeEach, describe, expect, mock, test } from "bun:test";
import type { WorkspaceUsageResponse } from "@opengeni/sdk/usage-allowances";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";

const workspaces = [
  { id: "personal-limited", accountId: "account", kind: "personal" },
  { id: "personal-unlimited", accountId: "account", kind: "personal" },
  { id: "personal-unlimited-twice", accountId: "account", kind: "personal" },
  { id: "shared", accountId: "account", kind: "shared" },
];
const context = { workspaces, managedSelfContext: null, client: {} };
mock.module("../../app-context", () => ({ useAppContext: () => context }));

const reads: string[] = [];
const signals: AbortSignal[] = [];
const answers = new Map<string, WorkspaceUsageResponse>();
/** Holds a read back until the promise for its position settles. */
const held = new Map<number, Promise<void>>();
mock.module("@opengeni/sdk/usage-allowances", () => ({
  getMyUsage: async (
    _client: unknown,
    workspaceId: string,
    _query: unknown,
    options: { signal: AbortSignal },
  ) => {
    signals.push(options.signal);
    await held.get(reads.push(workspaceId) - 1);
    return answers.get(workspaceId)!;
  },
}));

const { ComposerUsageNotice } = await import("./usage-entry");

function usage(used: number, limit: number | null): WorkspaceUsageResponse {
  const fraction = limit === null ? null : used / limit;
  return {
    unit: "usd_micros",
    period: { start: "2026-12-01T00:00:00.000Z", end: "2027-01-01T00:00:00.000Z" },
    workspace: {
      limit,
      used,
      remaining: limit === null ? null : Math.max(0, limit - used),
      fraction,
      status: fraction === null ? "ok" : fraction >= 1 ? "exhausted" : "ok",
      resetsAt: limit === null ? null : "2027-01-01T00:00:00.000Z",
      includedCredits: limit ?? 0,
      grantsRemaining: 0,
    },
    members: [],
    nextCursor: null,
    unbilledUsage: "list_price",
  };
}

let container: HTMLDivElement;
let root: Root;

beforeAll(() => {
  GlobalRegistrator.register();
  (
    globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;
});

afterAll(() => {
  mock.restore();
  GlobalRegistrator.unregister();
});

beforeEach(() => {
  reads.length = 0;
  signals.length = 0;
  held.clear();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

async function render(workspaceId: string, refreshKey: unknown) {
  await act(async () => {
    root.render(<ComposerUsageNotice workspaceId={workspaceId} refreshKey={refreshKey} />);
  });
  await act(async () => {});
}

describe("ComposerUsageNotice", () => {
  test("shows the organization's per-person limit in a Personal workspace", async () => {
    answers.set("personal-limited", usage(13_500_000, 10_000_000));
    await render("personal-limited", "idle");
    expect(container.textContent).toContain("You've reached your usage limit.");
    expect(container.textContent).toContain("An organization owner or admin can raise this limit.");
    expect(container.textContent).not.toContain("workspace budget");
    await render("personal-limited", "running");
    expect(reads).toEqual(["personal-limited", "personal-limited"]);
    act(() => root.unmount());
  });

  test("reads an unlimited Personal workspace once per page load", async () => {
    answers.set("personal-unlimited", usage(0, null));
    await render("personal-unlimited", "idle");
    await render("personal-unlimited", "running");
    await render("personal-unlimited", "idle-again");
    expect(reads).toEqual(["personal-unlimited"]);
    expect(container.textContent).toBe("");
    act(() => root.unmount());
  });

  // The account menu and the composer both read usage. Once the first answer
  // says "unlimited", later reads are skipped, but one already under way must
  // run to its end instead of being cancelled halfway.
  test("lets a read under way finish when another one finds the workspace unlimited", async () => {
    answers.set("personal-unlimited-twice", usage(0, null));
    const second = Promise.withResolvers<void>();
    held.set(1, second.promise);
    const both = (refreshKey: string) => (
      <>
        <ComposerUsageNotice workspaceId="personal-unlimited-twice" refreshKey={refreshKey} />
        <ComposerUsageNotice workspaceId="personal-unlimited-twice" />
      </>
    );
    await act(async () => root.render(both("idle")));
    expect(reads).toHaveLength(2);
    await act(async () => root.render(both("idle")));
    expect(signals.map((signal) => signal.aborted)).toEqual([false, false]);
    second.resolve();
    await act(async () => {});
    await act(async () => root.render(both("running")));
    expect(reads).toHaveLength(2);
    expect(container.textContent).toBe("");
    act(() => root.unmount());
  });

  test("keeps the workspace budget wording in a shared workspace", async () => {
    answers.set("shared", usage(13_500_000, 10_000_000));
    await render("shared", "idle");
    expect(container.textContent).toContain("This workspace has reached its usage limit.");
    expect(container.textContent).toContain(
      "An organization owner can raise the workspace budget.",
    );
    act(() => root.unmount());
  });
});
