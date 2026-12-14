/**
 * An event run whose reused chat already holds a repository under another
 * GitHub App installation (the App was reinstalled) moves that binding to the
 * allowlisted installation instead of attaching it twice. The database and
 * the core attach/rebind are scripted; the loop under test is the real one.
 */
import { beforeEach, expect, mock, test } from "bun:test";
import * as realCore from "@opengeni/core";
import * as realDb from "@opengeni/db";
import type { RepositoryResourceRef } from "@opengeni/contracts";

const WORKSPACE = "22222222-2222-4222-8222-222222222222";
const SESSION = "33333333-3333-4333-8333-333333333333";

const held = (installationId: number): RepositoryResourceRef => ({
  kind: "repository",
  uri: "https://github.com/acme/api.git",
  ref: "main",
  provider: "github",
  mountPath: "repos/github.com/acme/api",
  githubRepositoryId: 42,
  githubInstallationId: installationId,
  optional: true,
});

let sessionResources: RepositoryResourceRef[];
let rebinds: Array<{ githubRepositoryId: number; githubInstallationId: number }>;
let attaches: RepositoryResourceRef[];
let rebind: () => Promise<{ session: unknown; events: unknown[] }>;

mock.module("@opengeni/db", () => ({
  ...realDb,
  requireSession: async () => ({ id: SESSION, resources: sessionResources }),
}));
mock.module("@opengeni/core", () => ({
  ...realCore,
  rebindSessionGitHubRepositoryInstallation: async (
    _deps: unknown,
    input: { githubRepositoryId: number; githubInstallationId: number },
  ) => {
    rebinds.push({
      githubRepositoryId: input.githubRepositoryId,
      githubInstallationId: input.githubInstallationId,
    });
    return await rebind();
  },
  attachSessionRepositoryResource: async (
    _deps: unknown,
    input: { resource: RepositoryResourceRef },
  ) => {
    attaches.push(input.resource);
    const resources = [...sessionResources, input.resource];
    return { session: { id: SESSION, resources }, events: [{ type: "attached" }] };
  },
}));

const { attachScheduledEventRepositories } = await import("../src/scheduled-event-repositories");

const deps = { db: {} as realDb.Database, bus: {} as never };
const run = (resources: RepositoryResourceRef[]) =>
  attachScheduledEventRepositories(deps, {
    workspaceId: WORKSPACE,
    runId: "run-1",
    sessionId: SESSION,
    deferPublication: true,
    resources,
  });

const statusError = (status: number) => Object.assign(new Error(`status ${status}`), { status });

beforeEach(() => {
  sessionResources = [held(1)];
  rebinds = [];
  attaches = [];
  rebind = async () => ({ session: null, events: [] });
});

test("a repository held under another installation is rebound, not attached again", async () => {
  const reboundSession = { id: SESSION, resources: [held(2)] };
  rebind = async () => ({ session: reboundSession, events: [{ type: "rebound" }] });
  const result = await run([held(2)]);
  expect(rebinds).toEqual([{ githubRepositoryId: 42, githubInstallationId: 2 }]);
  expect(attaches).toEqual([]);
  expect(result.session).toBe(reboundSession as never);
  expect(result.events).toEqual([{ type: "rebound" }] as never);
});

test("a rebind with nothing to change leaves the chat as it is", async () => {
  const result = await run([held(1)]);
  expect(rebinds).toEqual([{ githubRepositoryId: 42, githubInstallationId: 1 }]);
  expect(attaches).toEqual([]);
  expect(result).toEqual({ session: null, events: [] });
});

test("a refused rebind (422) is logged and the run goes on with the next repository", async () => {
  rebind = async () => {
    throw statusError(422);
  };
  const other = { ...held(2), uri: "https://github.com/acme/web.git", githubRepositoryId: 7 };
  const warn = mock(() => {});
  const originalWarn = console.warn;
  console.warn = warn;
  try {
    const result = await run([held(2), other]);
    expect(rebinds).toHaveLength(1);
    expect(attaches).toEqual([other]);
    expect(result.events).toEqual([{ type: "attached" }] as never);
    expect(warn).toHaveBeenCalledTimes(1);
  } finally {
    console.warn = originalWarn;
  }
});

test("any other rebind failure fails the run", async () => {
  rebind = async () => {
    throw statusError(500);
  };
  await expect(run([held(2)])).rejects.toThrow("status 500");
});
