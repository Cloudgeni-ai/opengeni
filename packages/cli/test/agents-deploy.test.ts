import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ApplyOrgAgentRequest,
  type ApplyOrgAgentResponse,
  canonicalOrgAgentDefinitionJson,
} from "@opengeni/contracts/organization-agents";
import { loadAgentDirectory, loadAgentFile } from "../src/agent-files";
import { decodeError } from "../src/api";
import { CLI_EXIT, runCli } from "../src/index";
import { apiError, FAKE_API_ROUTES, fakeApi, ORG_AGENTS_BASE } from "./fake-api";

const fixtures = join(import.meta.dir, "fixtures");
const ORG = "1f0e2d3c-4b5a-4968-8776-655443322110";

async function cli(argv: string[], api: ReturnType<typeof fakeApi>, cwd = fixtures) {
  let stdout = "";
  let stderr = "";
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
    cwd,
    fetch: api.fetch,
  });
  return { exitCode, stdout, stderr };
}

describe("agent files", () => {
  test("reads Markdown instructions next to the file and converts to a definition", () => {
    const { agent, errors, warnings } = loadAgentFile(join(fixtures, "agents", "support.yaml"), {
      cwd: fixtures,
    });
    expect(errors).toEqual([]);
    expect(warnings).toEqual([]);
    expect(agent?.path).toBe(join("agents", "support.yaml"));
    expect(agent?.key).toBe("support");
    expect(agent?.definition.instructions).toBe(
      readFileSync(join(fixtures, "agents", "support.md"), "utf8").trim(),
    );
    expect(agent?.definition.config.model).toBe("gpt-5.5");
    expect(agent?.definition.config.toolServers.map((server) => server.server)).toEqual([
      "helpdesk",
      "billing",
    ]);
    expect(agent?.definition.config.workers).toEqual({ shareInstructions: true });
    expect(agent?.configHash).toBe(
      `sha256:${createHash("sha256").update(canonicalOrgAgentDefinitionJson(agent!.definition)).digest("hex")}`,
    );
  });

  test("reports every problem in every file with its path", () => {
    const result = loadAgentDirectory("invalid-agents", { cwd: fixtures });
    expect(result.agents).toEqual([]);
    const errors = result.errors.join("\n");
    expect(errors).toContain(
      `${join("invalid-agents", "broken.yaml")}:3:1: Flow sequence in block collection must be sufficiently indented and end with a ]\n`,
    );
    expect(errors).toContain(
      `${join("invalid-agents", "duplicate.yaml")}: toolServers[1].server: Tool server 'helpdesk' is listed twice.`,
    );
    expect(errors).toContain(`${join("invalid-agents", "fields.yaml")}: name:`);
    expect(errors).toContain("temperature");
    expect(errors).toContain(`${join("invalid-agents", "fields.yaml")}: toolServers[0].tools`);
    expect(errors).toContain(
      `${join("invalid-agents", "renamed.yaml")}: key: 'support' does not match the file name`,
    );
    expect(errors).toContain(
      `${join("invalid-agents", "duplicate.yaml")}: instructions: './missing.md' is not a file next to this agent file.`,
    );
  });

  test("a missing directory or one without agent files is an error", () => {
    expect(loadAgentDirectory("nope", { cwd: fixtures }).errors).toEqual([
      "nope: not a directory.",
    ]);
    const empty = mkdtempSync(join(tmpdir(), "opengeni-agents-empty-"));
    try {
      expect(loadAgentDirectory(empty).errors[0]).toContain("no agent files");
    } finally {
      rmSync(empty, { recursive: true, force: true });
    }
  });
});

describe("opengeni agents deploy", () => {
  test("applies each agent and prints one line per agent", async () => {
    const api = fakeApi();
    const result = await cli(["agents", "deploy", "agents", "--publish"], api);
    expect(result.stderr).toBe("");
    expect(result.exitCode).toBe(CLI_EXIT.ok);
    const lines = result.stdout.trim().split("\n");
    expect(lines).toHaveLength(2);
    expect(lines[0]).toMatch(/^support\tcreated\tv1\tpublished\tsha256:[0-9a-f]{12}$/u);
    expect(lines[1]).toMatch(/^triage\tcreated\tv1\tpublished\tsha256:[0-9a-f]{12}$/u);

    expect(api.requests.map((request) => `${request.method} ${request.url}`)).toEqual([
      `PUT https://opengeni.test/v1/organizations/${ORG}/agents/by-key/support/apply`,
      `PUT https://opengeni.test/v1/organizations/${ORG}/agents/by-key/triage/apply`,
    ]);
    const [first] = api.requests;
    expect(first!.headers.authorization).toBe("Bearer og_test_key");
    expect(first!.headers["content-type"]).toBe("application/json");
    expect(first!.headers["user-agent"]).toStartWith("opengeni-cli/");
    expect(first!.body).toMatchObject({
      publish: true,
      moveRunningChats: false,
      dryRun: false,
      name: "Customer support",
    });
    expect(ApplyOrgAgentRequest.safeParse(first!.body).success).toBe(true);

    // Deploying the same files again is a no-op.
    const again = await cli(["agents", "deploy", "agents"], api);
    expect(again.exitCode).toBe(CLI_EXIT.ok);
    expect(again.stdout).toContain("support\tunchanged\tv1\tpublished");
    const dry = await cli(["agents", "deploy", "agents", "--dry-run"], api);
    expect(dry.exitCode).toBe(CLI_EXIT.ok);
    expect(dry.stdout).toContain("support\tunchanged v1\t");
  });

  test("--dry-run and --move-running-chats are sent, and nothing is saved on a dry run", async () => {
    const api = fakeApi();
    const result = await cli(
      ["agents", "deploy", "agents", "--dry-run", "--publish", "--move-running-chats"],
      api,
    );
    expect(result.exitCode).toBe(CLI_EXIT.ok);
    expect(result.stdout).toContain("support\twould create v1\twould publish");
    // A new agent diffs against nothing.
    expect(result.stdout).toContain(
      "--- support (new agent)\n+++ agents/support.yaml\n+ key: support\n",
    );
    expect(api.requests[0]!.body).toMatchObject({
      dryRun: true,
      publish: true,
      moveRunningChats: true,
    });
    expect(api.agents.size).toBe(0);
  });

  test("--dry-run prints the change against the published version", async () => {
    const api = fakeApi();
    expect((await cli(["agents", "deploy", "agents", "--publish"], api)).exitCode).toBe(0);
    // Unchanged files: no diff.
    const same = await cli(["agents", "deploy", "agents", "--dry-run"], api);
    expect(same.stdout).not.toContain("---");
    const changed = mkdtempSync(join(tmpdir(), "opengeni-agents-diff-"));
    try {
      const support = readFileSync(join(fixtures, "agents", "support.yaml"), "utf8");
      writeFileSync(
        join(changed, "support.yaml"),
        support.replace("name: Customer support", "name: Support desk"),
      );
      writeFileSync(
        join(changed, "support.md"),
        readFileSync(join(fixtures, "agents", "support.md"), "utf8"),
      );
      const result = await cli(["agents", "deploy", changed, "--dry-run"], api);
      expect(result.exitCode).toBe(CLI_EXIT.ok);
      expect(result.stdout).toContain("--- support (published v1)\n");
      expect(result.stdout).toContain("- name: Customer support\n+ name: Support desk\n");
      const json = await cli(["agents", "deploy", changed, "--dry-run", "--json"], api);
      const parsed = JSON.parse(json.stdout) as { agents: { diff?: string }[] };
      expect(parsed.agents[0]!.diff).toContain("+ name: Support desk");
    } finally {
      rmSync(changed, { recursive: true, force: true });
    }
  });

  test("--json prints machine-readable results", async () => {
    const api = fakeApi();
    const result = await cli(["agents", "deploy", "agents", "--json"], api);
    expect(result.exitCode).toBe(CLI_EXIT.ok);
    const parsed = JSON.parse(result.stdout) as {
      dryRun: boolean;
      agents: { key: string; outcome: string; configHash: string }[];
    };
    expect(parsed.dryRun).toBe(false);
    expect(parsed.agents.map((agent) => [agent.key, agent.outcome])).toEqual([
      ["support", "created"],
      ["triage", "created"],
    ]);
  });

  test("an agent managed in Console fails with a clear message and a non-zero exit", async () => {
    const api = fakeApi({ managedInConsole: ["support"] });
    const result = await cli(["agents", "deploy", "agents"], api);
    expect(result.exitCode).toBe(CLI_EXIT.failed);
    expect(result.stdout).toContain("support\tfailed\t'support' is managed in Console");
    expect(result.stdout).toContain("triage\tcreated");
    expect(result.stderr).toContain("1 of 2 agents failed.");

    // --json reports the specific code from the envelope's details, not `conflict`.
    const json = await cli(["agents", "deploy", "agents", "--json"], api);
    expect(json.exitCode).toBe(CLI_EXIT.failed);
    const parsed = JSON.parse(json.stdout) as {
      agents: { key: string; ok?: boolean; code?: string; status?: number; error?: string }[];
    };
    const support = parsed.agents.find((agent) => agent.key === "support");
    expect(support).toMatchObject({ code: "agent_managed_in_console", status: 409 });
    expect(support?.error).toContain("is managed in Console");
  });

  test("invalid files are all reported and nothing is sent", async () => {
    const api = fakeApi();
    const result = await cli(["agents", "deploy", "invalid-agents"], api);
    expect(result.exitCode).toBe(CLI_EXIT.failed);
    expect(api.requests).toEqual([]);
    expect(result.stderr).toContain("broken.yaml");
    expect(result.stderr).toContain("fields.yaml");
    expect(result.stderr).toContain("renamed.yaml");
    expect(result.stderr).toContain("nothing was deployed");
  });

  test("an unreachable API fails each agent without throwing", async () => {
    const api = {
      ...fakeApi(),
      fetch: async () => {
        throw new Error("connect ECONNREFUSED");
      },
    };
    const result = await cli(["agents", "deploy", "agents"], api);
    expect(result.exitCode).toBe(CLI_EXIT.failed);
    expect(result.stdout).toContain("cannot reach https://opengeni.test/");
  });

  test("a dry run with a key lacking agents:read names agents:read for the diff", async () => {
    const api = fakeApi({ permissions: ["workspace:read", "agents:manage"] });
    const result = await cli(["agents", "deploy", "agents", "--dry-run"], api);
    // The dry run itself works; only the comparison with the published version is missing.
    expect(result.exitCode).toBe(CLI_EXIT.ok);
    expect(result.stdout).toContain("support\twould create v1\tnot published\t");
    expect(result.stdout).toContain(
      "  (couldn't read the published version: the API key lacks the agents:read permission it needs for this diff (403 missing_permission))\n",
    );
    expect(result.stdout).not.toContain("agents:manage");

    const withRead = fakeApi({ permissions: ["workspace:read", "agents:manage", "agents:read"] });
    const full = await cli(["agents", "deploy", "agents", "--dry-run"], withRead);
    expect(full.exitCode).toBe(CLI_EXIT.ok);
    expect(full.stdout).toContain("--- support (new agent)\n");
    expect(full.stdout).not.toContain("couldn't read");
  });

  test("a deploy with a key lacking agents:manage names agents:manage", async () => {
    const api = fakeApi({ permissions: ["agents:read"] });
    const result = await cli(["agents", "deploy", "agents", "--json"], api);
    expect(result.exitCode).toBe(CLI_EXIT.failed);
    const parsed = JSON.parse(result.stdout) as {
      agents: { key: string; error?: string; code?: string; status?: number }[];
    };
    expect(parsed.agents[0]).toMatchObject({
      key: "support",
      error:
        "the API key lacks the agents:manage permission it needs to deploy (403 missing_permission)",
      code: "missing_permission",
      status: 403,
    });
    const dryRun = await cli(["agents", "deploy", "agents", "--dry-run"], api);
    expect(dryRun.stdout).toContain(
      "support\tfailed\tthe API key lacks the agents:manage permission it needs for a dry run (403 missing_permission)\n",
    );
  });

  test("a 403 that names no permission shows the server's message, not a guess", async () => {
    const api = {
      ...fakeApi(),
      fetch: async () =>
        apiError(
          403,
          "organization_key_workspace_limited",
          "Moving running chats reaches every workspace of the organization. Use an organization key for all workspaces.",
        ),
    };
    const result = await cli(
      ["agents", "deploy", "agents", "--publish", "--move-running-chats"],
      api,
    );
    expect(result.exitCode).toBe(CLI_EXIT.failed);
    expect(result.stdout).toContain(
      "support\tfailed\tMoving running chats reaches every workspace of the organization. Use an organization key for all workspaces. (403 organization_key_workspace_limited)\n",
    );
    expect(result.stdout).not.toContain("agents:manage");
  });

  test("a key that isn't this organization's is told to use an organization key", async () => {
    // A workspace key has no Console role, so the API answers with the role refusal.
    const api = {
      ...fakeApi(),
      fetch: async () =>
        apiError(
          403,
          "console_role_required",
          "Opengeni Console is for organization owners, admins and members with a Console role",
        ),
    };
    const result = await cli(["agents", "deploy", "agents"], api);
    expect(result.stdout).toContain(
      "support\tfailed\tOpengeni Console is for organization owners, admins and members with a Console role; use an organization API key for this organization (403 console_role_required)\n",
    );
  });

  test("server text is kept to one safe line", async () => {
    const page =
      "<html>\n<body>\u001b]8;;https://evil.test\u0007Forbidden\u001b]8;;\u0007\n::error::x</body></html>";
    const api = { ...fakeApi(), fetch: async () => new Response(page, { status: 403 }) };
    const result = await cli(["agents", "deploy", "agents"], api);
    const line = result.stdout.split("\n").find((entry) => entry.startsWith("support\t"))!;
    expect(line).toBe(
      "support\tfailed\t<html> <body> ]8;;https://evil.test Forbidden ]8;; ::error::x</body></html> (403)",
    );
    expect(result.stdout).not.toMatch(/[\u0000-\u0008\u000b-\u001f\u007f]/u);
    expect(result.stdout).not.toContain("\n::error::");

    const empty = { ...fakeApi(), fetch: async () => new Response("", { status: 403 }) };
    expect((await cli(["agents", "deploy", "agents"], empty)).stdout).toContain(
      "support\tfailed\tthe request was refused (403)\n",
    );
    const emptyMessage = {
      ...fakeApi(),
      fetch: async () =>
        Response.json({ error: { code: "forbidden", message: "" } }, { status: 403 }),
    };
    expect((await cli(["agents", "deploy", "agents"], emptyMessage)).stdout).toContain(
      "support\tfailed\tthe request was refused (403 forbidden)\n",
    );
    const long = decodeError(403, `${"a".repeat(299)}\u{1F600}tail`);
    expect(long.message).toBe(`${"a".repeat(299)}\u{1F600}`);
  });
});

describe("opengeni agents export", () => {
  let outDirectory: string | undefined;
  afterEach(() => {
    if (outDirectory) rmSync(outDirectory, { recursive: true, force: true });
    outDirectory = undefined;
  });

  test("an exported agent deploys back to the same config hash", async () => {
    const api = fakeApi();
    expect((await cli(["agents", "deploy", "agents", "--publish"], api)).exitCode).toBe(0);
    const deployedHash = api.agents.get("support")!.versions[0]!.hash;

    outDirectory = mkdtempSync(join(tmpdir(), "opengeni-agents-export-"));
    const exported = await cli(["agents", "export", "support", "--out", outDirectory], api);
    expect(exported.exitCode).toBe(0);
    expect(exported.stdout).toContain("support\texported v1");
    const yaml = readFileSync(join(outDirectory, "support.yaml"), "utf8");
    expect(yaml).toStartWith(
      "# yaml-language-server: $schema=https://cdn.jsdelivr.net/npm/opengeni/schemas/agent.schema.json\n",
    );
    expect(yaml).toContain("instructions: ./support.md");
    expect(readFileSync(join(outDirectory, "support.md"), "utf8")).toContain(
      "Search the help center",
    );

    const reloaded = loadAgentFile(join(outDirectory, "support.yaml"));
    expect(reloaded.errors).toEqual([]);
    expect(reloaded.agent?.configHash).toBe(deployedHash);

    const redeploy = await cli(["agents", "deploy", outDirectory], api);
    expect(redeploy.stdout).toContain("support\tunchanged\tv1");
  });

  test("export with a key lacking agents:read names agents:read", async () => {
    const missingRead = await cli(
      ["agents", "export", "support"],
      fakeApi({ permissions: ["agents:manage"] }),
    );
    expect(missingRead.exitCode).toBe(CLI_EXIT.failed);
    expect(missingRead.stderr).toBe(
      "error: the API key lacks the agents:read permission it needs to export (403 missing_permission)\n",
    );
  });

  test("prints YAML to stdout without --out, and reports an unknown agent", async () => {
    const api = fakeApi();
    await cli(["agents", "deploy", "agents"], api);
    const printed = await cli(["agents", "export", "triage"], api);
    expect(printed.exitCode).toBe(0);
    expect(printed.stdout).toContain(
      "key: triage\nname: Triage\ninstructions: Sort incoming requests by urgency.\n",
    );
    const missing = await cli(["agents", "export", "nobody"], api);
    expect(missing.exitCode).toBe(1);
    expect(missing.stderr).toContain("agent 'nobody' was not found");
  });

  test("reads the agent by key from GET .../agents/by-key/<key>", async () => {
    const api = fakeApi();
    await cli(["agents", "deploy", "agents", "--publish"], api);
    const before = api.requests.length;
    const exported = await cli(["agents", "export", "support"], api);
    expect(exported.exitCode).toBe(0);
    expect(api.requests.slice(before).map((request) => `${request.method} ${request.url}`)).toEqual(
      [`GET https://opengeni.test/v1/organizations/${ORG}/agents/by-key/support`],
    );

    // The id route refuses a key, as the API does; the CLI must never use it for one.
    const byId = await api.fetch(`https://opengeni.test/v1/organizations/${ORG}/agents/support`);
    expect(byId.status).toBe(422);
  });
});

describe("the fake API matches the real one", () => {
  test("every route the fake serves is registered by the API", () => {
    const source = readFileSync(
      join(
        import.meta.dir,
        "..",
        "..",
        "..",
        "apps",
        "api",
        "src",
        "routes",
        "organization-agents.ts",
      ),
      "utf8",
    );
    expect(source).toContain(`const base = "${ORG_AGENTS_BASE}";`);
    for (const route of FAKE_API_ROUTES) {
      // Registered, and an organization key needs exactly this permission.
      const start = source.indexOf(
        `app.${route.method.toLowerCase()}(\`\${base}${route.suffix}\`, async (c) => {`,
      );
      expect(start).toBeGreaterThanOrEqual(0);
      const handler = source.slice(start, source.indexOf("\n  });", start));
      expect(handler).toMatch(
        new RegExp(`orgCaller\\(\\s*c,\\s*deps,\\s*\\[\\s*"${route.permission}"\\s*\\]`, "u"),
      );
    }
  });

  test("a missing permission is read from details.permission", () => {
    const refusal = (details: Record<string, unknown>) =>
      decodeError(
        403,
        JSON.stringify({
          error: {
            status: 403,
            code: "forbidden",
            message: "You don't have permission to view Console agents.",
            retryable: false,
            details,
          },
        }),
      );
    const real = refusal({ code: "missing_permission", permission: "agents:read" });
    expect([real.code, real.permission]).toEqual(["missing_permission", "agents:read"]);
    // Only a missing permission's own field, and only a permission name, is trusted.
    expect(refusal({ code: "other", permission: "agents:read" }).permission).toBeUndefined();
    expect(
      refusal({ code: "missing_permission", permission: "agents:read\u001b[2J" }).permission,
    ).toBeUndefined();
    expect(refusal({ code: "missing_permission" }).permission).toBeUndefined();
    expect(decodeError(403, "Forbidden").permission).toBeUndefined();
  });

  test("errors are read from the real envelope, preferring details.code", () => {
    const real = decodeError(
      409,
      JSON.stringify({
        error: {
          status: 409,
          code: "conflict",
          message: "This agent is managed in Console.",
          retryable: false,
          requestId: "req_1",
          details: { code: "agent_managed_in_console" },
        },
      }),
    );
    expect([real.code, real.envelopeCode, real.message]).toEqual([
      "agent_managed_in_console",
      "conflict",
      "This agent is managed in Console.",
    ]);
    const withoutDetails = decodeError(
      404,
      JSON.stringify({ error: { code: "not_found", message: "x" } }),
    );
    expect([withoutDetails.code, withoutDetails.envelopeCode]).toEqual(["not_found", "not_found"]);
    expect(decodeError(502, "Bad gateway").code).toBeUndefined();
    expect(decodeError(502, "Bad gateway").message).toBe("Bad gateway");
  });
});

describe("end to end", () => {
  test("the executable dry-runs a directory against an HTTP API", async () => {
    const received: { path: string; body: { dryRun: boolean; name: string } }[] = [];
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(request) {
        // The dry run's diff reads the published version: none yet.
        if (request.method === "GET") {
          return Response.json(
            {
              error: {
                status: 404,
                code: "not_found",
                message: "Agent not found.",
                retryable: false,
                requestId: "r",
              },
            },
            { status: 404 },
          );
        }
        const body = (await request.json()) as { dryRun: boolean; name: string };
        received.push({ path: new URL(request.url).pathname, body });
        const parsed = ApplyOrgAgentRequest.parse(body);
        const {
          publish: _p,
          moveRunningChats: _m,
          dryRun,
          expectedVersion: _e,
          ...definition
        } = parsed;
        return Response.json({
          outcome: "updated",
          dryRun,
          configHash: `sha256:${createHash("sha256").update(canonicalOrgAgentDefinitionJson(definition)).digest("hex")}`,
          version: 2,
          published: false,
          agent: null,
          operation: null,
        } satisfies ApplyOrgAgentResponse);
      },
    });
    try {
      const child = Bun.spawn(
        [
          process.execPath,
          join(import.meta.dir, "..", "src", "bin.ts"),
          "agents",
          "deploy",
          "agents",
          "--dry-run",
        ],
        {
          cwd: fixtures,
          stdout: "pipe",
          stderr: "pipe",
          env: {
            PATH: process.env.PATH ?? "",
            OPENGENI_API_KEY: "og_test_key",
            OPENGENI_ORGANIZATION_ID: ORG,
            OPENGENI_BASE_URL: `http://127.0.0.1:${server.port}`,
          },
        },
      );
      const [stdout, stderr, exitCode] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ]);
      expect({ exitCode, stderr }).toEqual({ exitCode: 0, stderr: "" });
      expect(stdout).toMatch(
        /^support\twould create v2\tnot published\tsha256:[0-9a-f]{12}\n--- support \(new agent\)\n/u,
      );
      expect(stdout).toContain("\ntriage\t");
      expect(received.map((entry) => entry.path)).toEqual([
        `/v1/organizations/${ORG}/agents/by-key/support/apply`,
        `/v1/organizations/${ORG}/agents/by-key/triage/apply`,
      ]);
      expect(received.every((entry) => entry.body.dryRun)).toBe(true);
    } finally {
      server.stop(true);
    }
  });
});
