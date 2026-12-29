import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { decodeError } from "../src/api";
import { CLI_EXIT, runCli } from "../src/index";
import { fakeApi } from "./fake-api";

const fixtures = join(import.meta.dir, "fixtures");
const ORG = "1f0e2d3c-4b5a-4968-8776-655443322110";
const TEAM = "6a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d";
const OTHER = "7b2c3d4e-5f6a-4b7c-9d8e-0f1a2b3c4d5e";
const CONSOLE = "8c3d4e5f-6a7b-4c8d-ae9f-1a2b3c4d5e6f";
/** Reads and writes one change tries before giving up on concurrent edits. */
const AVAILABILITY_MAX_ATTEMPTS = 5;
const UNKNOWN = "9d4e5f6a-7b8c-4d9e-bfa0-2b3c4d5e6f70";

async function cli(argv: string[], api: ReturnType<typeof fakeApi>) {
  let stdout = "";
  let stderr = "";
  const sleeps: number[] = [];
  const exitCode = await runCli(argv, {
    stdout: (text) => {
      stdout += text;
    },
    stderr: (text) => {
      stderr += text;
    },
    env: {
      OPENGENI_API_KEY: "og_test_key",
      OPENGENI_ORGANIZATION_ID: ORG,
      OPENGENI_BASE_URL: "https://opengeni.test/",
    },
    cwd: fixtures,
    fetch: api.fetch,
    sleep: async (ms) => {
      sleeps.push(ms);
    },
  });
  return { exitCode, stdout, stderr, sleeps };
}

/** An API with the fixture agents deployed and `support` available in `CONSOLE` (set in Console). */
async function deployed(options: Parameters<typeof fakeApi>[0] = {}) {
  const api = fakeApi({ workspaces: [TEAM, OTHER, CONSOLE], ...options });
  const deploy = await cli(["agents", "deploy", "agents"], api);
  expect(deploy.exitCode).toBe(CLI_EXIT.ok);
  api.agents.get("support")!.workspaceIds.push(CONSOLE);
  api.requests.length = 0;
  return api;
}

const patches = (api: ReturnType<typeof fakeApi>) =>
  api.requests.filter((request) => request.method === "PATCH");

describe("opengeni agents enable", () => {
  test("adds the workspace with the version it read and keeps workspaces set in Console", async () => {
    const api = await deployed();
    const support = api.agents.get("support")!;
    const versionBefore = support.rowVersion;
    const result = await cli(["agents", "enable", "support", "--workspace", TEAM], api);
    expect(result).toMatchObject({ exitCode: CLI_EXIT.ok, stderr: "" });
    expect(result.stdout).toBe(`support\tadded to\t${TEAM}\n`);
    expect(patches(api)).toHaveLength(1);
    expect(patches(api)[0]!.url).toBe(
      `https://opengeni.test/v1/organizations/${ORG}/agents/${support.id}`,
    );
    expect(patches(api)[0]!.body).toEqual({
      expectedVersion: versionBefore,
      workspaceIds: [CONSOLE, TEAM],
    });
    expect(support.workspaceIds).toEqual([CONSOLE, TEAM]);
  });

  test("running it again changes nothing and writes nothing", async () => {
    const api = await deployed();
    await cli(["agents", "enable", "support", "--workspace", TEAM], api);
    const version = api.agents.get("support")!.rowVersion;
    api.requests.length = 0;
    const again = await cli(
      ["agents", "enable", "support", "--workspace", TEAM, "--workspace", CONSOLE],
      api,
    );
    expect(again).toMatchObject({ exitCode: CLI_EXIT.ok, stderr: "" });
    expect(again.stdout).toBe(`support\talready in\t${TEAM},${CONSOLE}\n`);
    expect(patches(api)).toHaveLength(0);
    expect(api.agents.get("support")!.rowVersion).toBe(version);
  });

  test("adds several workspaces to several agents, from repeated and comma-separated values", async () => {
    const api = await deployed();
    const result = await cli(
      [
        "agents",
        "enable",
        "support",
        "triage",
        `--workspace=${TEAM},${OTHER.toUpperCase()}`,
        "--workspace",
        TEAM,
      ],
      api,
    );
    expect(result.exitCode).toBe(CLI_EXIT.ok);
    expect(result.stdout).toBe(
      `support\tadded to\t${TEAM},${OTHER}\ntriage\tadded to\t${TEAM},${OTHER}\n`,
    );
    expect(api.agents.get("support")!.workspaceIds).toEqual([CONSOLE, TEAM, OTHER]);
    expect(api.agents.get("triage")!.workspaceIds).toEqual([TEAM, OTHER]);
  });

  test("a concurrent edit is read again and kept, then the write retries", async () => {
    const api = await deployed({ concurrentEdits: 2 });
    const result = await cli(["agents", "enable", "support", "--workspace", TEAM], api);
    expect(result).toMatchObject({ exitCode: CLI_EXIT.ok, stderr: "" });
    expect(patches(api)).toHaveLength(3);
    expect(result.sleeps).toHaveLength(2);
    // Nothing added elsewhere is lost.
    expect(api.agents.get("support")!.workspaceIds).toEqual([CONSOLE, ...api.consoleEdits, TEAM]);
    expect(api.consoleEdits).toHaveLength(2);
  });

  test("gives up after a bounded number of conflicts and says to run it again", async () => {
    const api = await deployed({ concurrentEdits: 100 });
    const result = await cli(["agents", "enable", "support", "--workspace", TEAM], api);
    expect(result.exitCode).toBe(CLI_EXIT.failed);
    expect(patches(api)).toHaveLength(AVAILABILITY_MAX_ATTEMPTS);
    expect(result.stdout).toBe(
      `support\tfailed\t'support' kept changing while this ran (agent_version_conflict ${AVAILABILITY_MAX_ATTEMPTS} times); run the command again.\n`,
    );
    expect(result.stderr).toBe("1 of 1 agent failed.\n");
    expect(api.agents.get("support")!.workspaceIds).not.toContain(TEAM);
  });

  test("names the missing permission for the read and for the write", async () => {
    const readOnly = await deployed({ permissions: ["agents:read", "agents:manage"] });
    const manageOnly = fakeApi({ workspaces: [TEAM], permissions: ["agents:manage"] });
    const readOnlyKey = fakeApi({ workspaces: [TEAM], permissions: ["agents:read"] });
    for (const api of [manageOnly, readOnlyKey]) {
      // Same agents as the deployed fake, without the key's limits.
      for (const [key, record] of readOnly.agents) api.agents.set(key, structuredClone(record));
    }
    const noRead = await cli(["agents", "enable", "support", "--workspace", TEAM], manageOnly);
    expect(noRead.exitCode).toBe(CLI_EXIT.failed);
    expect(noRead.stdout).toBe(
      "support\tfailed\tthe API key lacks the agents:read permission it needs to read where the agent is available (403 missing_permission)\n",
    );
    const noManage = await cli(["agents", "enable", "support", "--workspace", TEAM], readOnlyKey);
    expect(noManage.exitCode).toBe(CLI_EXIT.failed);
    expect(noManage.stdout).toBe(
      "support\tfailed\tthe API key lacks the agents:manage permission it needs to add workspaces to the agent's Available in (403 missing_permission)\n",
    );
    const noManageDisable = await cli(
      ["agents", "disable", "support", "--workspace", CONSOLE],
      readOnlyKey,
    );
    expect(noManageDisable.stdout).toContain(
      "lacks the agents:manage permission it needs to remove workspaces from the agent's Available in",
    );
  });

  test("an unknown agent and an unknown workspace fail with what to do", async () => {
    const api = await deployed();
    const unknownAgent = await cli(["agents", "enable", "nobody", "--workspace", TEAM], api);
    expect(unknownAgent.exitCode).toBe(CLI_EXIT.failed);
    expect(unknownAgent.stdout).toBe(
      "nobody\tfailed\tagent 'nobody' was not found in this organization. Deploy it first with opengeni agents deploy.\n",
    );
    const unknownWorkspace = await cli(
      ["agents", "enable", "support", "--workspace", TEAM, "--workspace", UNKNOWN],
      api,
    );
    expect(unknownWorkspace.exitCode).toBe(CLI_EXIT.failed);
    expect(unknownWorkspace.stdout).toBe(
      `support\tfailed\tworkspace ${UNKNOWN} is not a shared workspace of this organization. Check the id: Personal workspaces and other organizations' workspaces can't be added (workspace_not_found).\n`,
    );
    expect(api.agents.get("support")!.workspaceIds).toEqual([CONSOLE]);
  });

  test("a workspace outside a workspace-limited key is named, with what to do", async () => {
    const api = await deployed({ outOfScope: [OTHER] });
    const result = await cli(["agents", "enable", "support", "--workspace", OTHER], api);
    expect(result.exitCode).toBe(CLI_EXIT.failed);
    expect(result.stdout).toBe(
      `support\tfailed\tthis key is limited to some workspaces and workspace ${OTHER} is outside them; use a key that covers it.\n`,
    );
    expect(api.agents.get("support")!.workspaceIds).toEqual([CONSOLE]);
  });

  test("one failing agent doesn't stop the others", async () => {
    const api = await deployed();
    const result = await cli(["agents", "enable", "nobody", "triage", "--workspace", TEAM], api);
    expect(result.exitCode).toBe(CLI_EXIT.failed);
    expect(result.stdout).toContain(`triage\tadded to\t${TEAM}\n`);
    expect(result.stderr).toBe("1 of 2 agents failed.\n");
  });

  test("--dry-run reads and reports without writing", async () => {
    const api = await deployed();
    const result = await cli(
      ["agents", "enable", "support", "--workspace", TEAM, "--dry-run"],
      api,
    );
    expect(result).toMatchObject({
      exitCode: CLI_EXIT.ok,
      stdout: `support\twould add to\t${TEAM}\n`,
    });
    expect(patches(api)).toHaveLength(0);
  });

  test("--json prints each agent's outcome and its Available in", async () => {
    const api = await deployed();
    const result = await cli(
      ["agents", "enable", "support", "nobody", "--workspace", TEAM, "--json"],
      api,
    );
    expect(result.exitCode).toBe(CLI_EXIT.failed);
    expect(JSON.parse(result.stdout)).toEqual({
      dryRun: false,
      agents: [
        { key: "support", outcome: "added", workspaces: [TEAM], workspaceIds: [CONSOLE, TEAM] },
        {
          key: "nobody",
          error:
            "agent 'nobody' was not found in this organization. Deploy it first with opengeni agents deploy.",
          code: "agent_not_found",
          status: 404,
        },
      ],
    });
  });

  test("a server without the organization agents API says so, not 'deploy it first'", async () => {
    const api = await deployed();
    const fetch = async () => new Response("404 Not Found", { status: 404 });
    const result = await cli(["agents", "enable", "support", "--workspace", TEAM], {
      ...api,
      fetch,
    });
    expect(result.exitCode).toBe(CLI_EXIT.failed);
    expect(result.stdout).toBe(
      "support\tfailed\tthis server has no organization agents API (HTTP 404). Check --base-url, or update the Opengeni server.\n",
    );
  });

  test("never writes a list it didn't read", async () => {
    const api = await deployed();
    const fetch = async (input: string, init?: RequestInit) => {
      const response = await api.fetch(input, init);
      if ((init?.method ?? "GET") !== "GET") return response;
      const body = (await response.json()) as { agent: Record<string, unknown> };
      delete body.agent.workspaceIds;
      return Response.json(body, { status: response.status });
    };
    const result = await cli(["agents", "enable", "support", "--workspace", TEAM], {
      ...api,
      fetch,
    });
    expect(result.exitCode).toBe(CLI_EXIT.failed);
    expect(result.stdout).toBe(
      "support\tfailed\tthe API didn't return where the agent is available, so nothing was changed. Update the server, or use Console.\n",
    );
    expect(patches(api)).toHaveLength(0);
    expect(api.agents.get("support")!.workspaceIds).toEqual([CONSOLE]);
  });
});

describe("opengeni agents disable", () => {
  test("removes only the named workspaces", async () => {
    const api = await deployed();
    await cli(["agents", "enable", "support", "--workspace", TEAM], api);
    const result = await cli(["agents", "disable", "support", "--workspace", CONSOLE], api);
    expect(result).toMatchObject({
      exitCode: CLI_EXIT.ok,
      stdout: `support\tremoved from\t${CONSOLE}\n`,
    });
    expect(api.agents.get("support")!.workspaceIds).toEqual([TEAM]);
    api.requests.length = 0;
    const again = await cli(["agents", "disable", "support", "--workspace", CONSOLE], api);
    expect(again).toMatchObject({
      exitCode: CLI_EXIT.ok,
      stdout: `support\tnot in\t${CONSOLE}\n`,
      // A workspace-limited key doesn't see workspaces outside it, so "not in" may not be the whole story.
      stderr:
        "note: with a key limited to some workspaces, `not in` covers only the workspaces the key can see.\n",
    });
    expect(patches(api)).toHaveLength(0);
  });
});

describe("opengeni agents deploy --workspace", () => {
  test("deploys, then adds every agent to the workspaces; a second deploy changes nothing", async () => {
    const api = fakeApi({ workspaces: [TEAM, OTHER] });
    const first = await cli(["agents", "deploy", "agents", "--publish", "--workspace", TEAM], api);
    expect(first).toMatchObject({ exitCode: CLI_EXIT.ok, stderr: "" });
    expect(first.stdout).toMatch(
      new RegExp(
        `^support\\tcreated\\tv1\\tpublished\\tsha256:[0-9a-f]{12}\\nsupport\\tadded to\\t${TEAM}\\ntriage\\tcreated\\tv1\\tpublished\\tsha256:[0-9a-f]{12}\\ntriage\\tadded to\\t${TEAM}\\n$`,
        "u",
      ),
    );
    expect(api.agents.get("support")!.workspaceIds).toEqual([TEAM]);
    api.requests.length = 0;
    const second = await cli(["agents", "deploy", "agents", "--publish", "--workspace", TEAM], api);
    expect(second.exitCode).toBe(CLI_EXIT.ok);
    expect(second.stdout).toContain(`support\tunchanged\tv1\tpublished`);
    expect(second.stdout).toContain(`support\talready in\t${TEAM}\n`);
    expect(patches(api)).toHaveLength(0);
    // The apply's response says where the agent is available: no separate read.
    expect(api.requests.filter((request) => request.method === "GET")).toHaveLength(0);
  });

  test("a dry run of an archived agent, which a deploy brings back, checks its workspaces", async () => {
    const api = fakeApi({ workspaces: [TEAM, OTHER] });
    expect((await cli(["agents", "deploy", "agents", "--workspace", TEAM], api)).exitCode).toBe(
      CLI_EXIT.ok,
    );
    const archived = fakeApi({ workspaces: [TEAM, OTHER], archived: ["support", "triage"] });
    for (const [key, record] of api.agents) archived.agents.set(key, record);
    const result = await cli(
      ["agents", "deploy", "agents", "--dry-run", "--workspace", TEAM, "--workspace", OTHER],
      archived,
    );
    expect(result.exitCode).toBe(CLI_EXIT.ok);
    expect(result.stdout).toContain(`support\twould add to\t${OTHER}\n`);
    expect(patches(archived)).toHaveLength(0);
  });

  test("reads the agent when the apply response doesn't include it (older servers)", async () => {
    const api = fakeApi({ workspaces: [TEAM] });
    const fetch = async (input: string, init?: RequestInit) => {
      const response = await api.fetch(input, init);
      if (init?.method !== "PUT") return response;
      const body = (await response.json()) as Record<string, unknown>;
      return Response.json({ ...body, agent: null }, { status: response.status });
    };
    const result = await cli(["agents", "deploy", "agents", "--workspace", TEAM], {
      ...api,
      fetch,
    });
    expect(result.exitCode).toBe(CLI_EXIT.ok);
    expect(result.stdout).toContain(`support\tadded to\t${TEAM}\n`);
    expect(
      api.requests
        .filter((request) => request.url.includes("/by-key/support"))
        .map((request) => request.method),
    ).toEqual(["PUT", "GET"]);
    expect(api.agents.get("support")!.workspaceIds).toEqual([TEAM]);
  });

  test("a dry run of a new agent reports the workspaces without reading it", async () => {
    const api = fakeApi({ workspaces: [TEAM] });
    const result = await cli(
      ["agents", "deploy", "agents", "--dry-run", "--workspace", TEAM, "--json"],
      api,
    );
    expect(result.exitCode).toBe(CLI_EXIT.ok);
    const output = JSON.parse(result.stdout) as {
      agents: { key: string; availability: unknown }[];
    };
    expect(output.agents.map((agent) => agent.availability)).toEqual([
      { key: "support", outcome: "added", workspaces: [TEAM], workspaceIds: [TEAM] },
      { key: "triage", outcome: "added", workspaces: [TEAM], workspaceIds: [TEAM] },
    ]);
    // Only the diff's read of each agent (404, new); availability reads nothing more.
    expect(api.requests.filter((request) => request.method === "GET")).toHaveLength(2);
    expect(patches(api)).toHaveLength(0);
    expect(api.agents.size).toBe(0);
  });

  test("a failed workspace change fails the deploy", async () => {
    const api = fakeApi({ workspaces: [TEAM] });
    const result = await cli(["agents", "deploy", "agents", "--workspace", UNKNOWN], api);
    expect(result.exitCode).toBe(CLI_EXIT.failed);
    expect(result.stdout).toContain(
      `support\tworkspaces failed\tworkspace ${UNKNOWN} is not a shared workspace`,
    );
    // The agents deployed; only adding the workspace failed, and the summary says so.
    expect(result.stdout).toContain("support\tcreated\tv1");
    expect(result.stderr).toBe(
      "2 of 2 agents deployed, but couldn't be added to the workspaces.\n",
    );
    // The deploy itself still happened.
    expect(api.agents.size).toBe(2);
  });

  test("without --workspace a deploy never reads or writes Available in", async () => {
    const api = fakeApi({ workspaces: [TEAM] });
    const result = await cli(["agents", "deploy", "agents"], api);
    expect(result.exitCode).toBe(CLI_EXIT.ok);
    expect(api.requests.map((request) => request.method)).toEqual(["PUT", "PUT"]);
  });
});

describe("usage", () => {
  test("enable and disable need a key and a workspace id, and reject deploy options", async () => {
    const api = fakeApi();
    const cases: [string[], string][] = [
      [
        ["agents", "enable", "--workspace", TEAM],
        "error: expected an agent key: opengeni agents enable <key> --workspace <id>.\n",
      ],
      [
        ["agents", "enable", "support"],
        "error: opengeni agents enable needs at least one --workspace <id>.\n",
      ],
      [["agents", "disable", "support", "--workspace"], "error: --workspace needs a value.\n"],
      [
        ["agents", "enable", "support", "--workspace", "team-a"],
        "error: --workspace takes workspace ids (UUIDs); 'team-a' is not one.\n",
      ],
      [
        ["agents", "enable", "Support", "--workspace", TEAM],
        "error: 'Support' is not an agent key (lowercase letters, digits, - and _).\n",
      ],
      [
        ["agents", "enable", "support", "--workspace", TEAM, "--publish"],
        "error: --publish is not an option of agents enable.\n",
      ],
      [
        ["agents", "export", "support", "--workspace", TEAM],
        "error: --workspace is not an option of agents export.\n",
      ],
      [
        ["agents", "deploy", "agents", "--workspace", "x"],
        "error: --workspace takes workspace ids (UUIDs); 'x' is not one.\n",
      ],
      [["connect", "--workspace", TEAM], "error: --workspace is not an option of connect.\n"],
    ];
    for (const [argv, error] of cases) {
      const result = await cli(argv, api);
      expect(result.exitCode).toBe(CLI_EXIT.usage);
      expect(result.stderr).toStartWith(error);
    }
    expect(api.requests).toEqual([]);
  });

  test("help lists enable and disable", async () => {
    const result = await cli(["agents", "enable", "--help"], fakeApi());
    expect(result.exitCode).toBe(CLI_EXIT.ok);
    expect(result.stdout).toContain("agents enable <key>...");
    expect(result.stdout).toContain("agents disable <key>...");
    expect(result.stdout).toContain("--workspace <id>");
  });

  test("decodeError reads the workspaces a workspace_not_found names", () => {
    const error = decodeError(
      422,
      JSON.stringify({
        error: {
          code: "validation_failed",
          message: "An agent can be made available only in this organization's shared workspaces.",
          details: {
            code: "workspace_not_found",
            missing: [UNKNOWN.toUpperCase(), "not-an-id", 5],
          },
        },
      }),
    );
    expect(error.code).toBe("workspace_not_found");
    expect(error.missing).toEqual([UNKNOWN]);
  });
});
