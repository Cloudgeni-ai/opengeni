import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { YAML } from "bun";
import {
  assertTrustedPublishingNpm,
  exchangeNpmPublishToken,
  NPM_TRUSTED_PUBLISHERS,
  NpmTrustedPublishingSession,
  npmEscapedName,
  preflight,
  trustMatrix,
} from "./npm-trusted-publishing";
import { OPENGENI_CLI_PACKAGE_NAME, publishableWorkspacePackages } from "./publishable-workspaces";

const workflowDir = resolve(import.meta.dir, "../.github/workflows");
const workflows = new Map(
  readdirSync(workflowDir)
    .filter((name) => /\.ya?ml$/.test(name))
    .map((name) => [name, readFileSync(resolve(workflowDir, name), "utf8")] as const),
);

/** Jobs that write to npm: they run an npm-writing script or command. */
const NPM_WRITE =
  /release:publish|publish-stable\.ts|publish-cli-only\.ts publish|publish-canary\.mjs|npm publish|npm dist-tag (add|rm)/;

function npmWritingJobs(): { file: string; job: any; workflow: any }[] {
  const found: { file: string; job: any; workflow: any }[] = [];
  for (const [file, text] of workflows) {
    const workflow = YAML.parse(text);
    for (const job of Object.values(workflow.jobs ?? {}) as any[]) {
      if (
        (job.steps ?? []).some((step: any) =>
          NPM_WRITE.test(`${step.run ?? ""} ${step.with?.publish ?? ""}`),
        )
      )
        found.push({ file, job, workflow });
    }
  }
  return found;
}

describe("npm trusted publishing", () => {
  test("the trusted publisher list is exactly the workflows that write to npm", () => {
    const writers = npmWritingJobs();
    expect([...new Set(writers.map((entry) => entry.file))].sort()).toEqual(
      NPM_TRUSTED_PUBLISHERS.map((entry) => entry.workflow).sort(),
    );
    for (const { file, job, workflow } of writers) {
      const publisher = NPM_TRUSTED_PUBLISHERS.find((entry) => entry.workflow === file)!;
      const environment =
        typeof job.environment === "string" ? job.environment : job.environment?.name;
      expect(environment, `${file} environment`).toBe(publisher.environment);
      const idToken = job.permissions?.["id-token"] ?? workflow.permissions?.["id-token"];
      expect(idToken, `${file} needs id-token: write`).toBe("write");
    }
  });

  test("no workflow holds a long-lived npm token", () => {
    for (const [file, text] of workflows) {
      expect(text, file).not.toMatch(/secrets\.NPM_TOKEN|NODE_AUTH_TOKEN:/);
    }
  });

  test("every npm CLI publication checks trusted publishing first, with a capable npm", () => {
    for (const { file, job } of npmWritingJobs()) {
      if (file === "publish-canary.yml") continue; // libnpmpublish; the publisher verifies every package itself
      const steps: any[] = job.steps;
      const check = steps.findIndex((step) =>
        String(step.run ?? "").includes(`npm-trusted-publishing.ts preflight --workflow ${file} `),
      );
      const write = steps.findIndex((step) =>
        NPM_WRITE.test(`${step.run ?? ""} ${step.with?.publish ?? ""}`),
      );
      expect(check, `${file} preflight`).toBeGreaterThan(-1);
      expect(check, `${file} preflight precedes the first write`).toBeLessThan(write);
      expect(String(steps[check].run)).not.toContain("bun scripts/");
      const node = steps.find((step) => String(step.uses ?? "").startsWith("actions/setup-node@"));
      expect(String(node.with["node-version"]), file).toBe("24.24.0");
    }
  });

  test("the matrix covers every publishable package, and only stable moves dist-tags", () => {
    const names = publishableWorkspacePackages().map((pkg) => pkg.name);
    const rows = trustMatrix(names).map((row) => row.split("\t"));
    for (const name of names) {
      const files = rows.filter((row) => row[0] === name).map((row) => row[2]);
      expect(files, name).toContain("publish-stable.yml");
      expect(files, name).toContain("release.yml");
      expect(files.includes("publish-canary.yml"), name).toBe(name !== OPENGENI_CLI_PACKAGE_NAME);
      expect(files.includes("publish-cli.yml"), name).toBe(name === OPENGENI_CLI_PACKAGE_NAME);
    }
    expect(
      rows
        .filter((row) => row[4] === "publish+dist-tag")
        .every((row) => row[2] === "publish-stable.yml"),
    ).toBe(true);
  });

  test("npm CLI versions", () => {
    expect(() => assertTrustedPublishingNpm("11.5.1\n")).not.toThrow();
    expect(() => assertTrustedPublishingNpm("10.9.2")).toThrow("11.5.1 or later");
    expect(() => assertTrustedPublishingNpm("")).toThrow("(missing)");
    expect(() => assertTrustedPublishingNpm("11.21.3", true)).not.toThrow();
    expect(() => assertTrustedPublishingNpm("11.20.0", true)).toThrow("dist-tags");
    expect(() => assertTrustedPublishingNpm("12.1.0", true)).toThrow("dist-tags");
    expect(() => assertTrustedPublishingNpm("12.2.3", true)).not.toThrow();
  });

  const env = {
    ACTIONS_ID_TOKEN_REQUEST_URL: "https://oidc.example.test/token?api-version=2.0",
    ACTIONS_ID_TOKEN_REQUEST_TOKEN: "synthetic-request",
  };

  test("exchanges the GitHub OIDC identity for a per-package npm token", async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    const token = await exchangeNpmPublishToken("@opengeni/sdk", {
      env,
      request: async (url, init) => {
        calls.push({ url, init });
        return Response.json(
          calls.length === 1 ? { value: "synthetic-id" } : { token: "synthetic-npm" },
        );
      },
    });
    expect(token).toBe("synthetic-npm");
    expect(new URL(calls[0]!.url).searchParams.get("audience")).toBe("npm:registry.npmjs.org");
    expect(calls[1]!.url).toBe(
      "https://registry.npmjs.org/-/npm/v1/oidc/token/exchange/package/@opengeni%2Fsdk",
    );
    expect(calls[1]!.init.method).toBe("POST");
    expect((calls[1]!.init.headers as Record<string, string>).authorization).toBe(
      "Bearer synthetic-id",
    );
    expect(npmEscapedName("opengeni")).toBe("opengeni");
  });

  test("fails closed without OIDC or when npm refuses", async () => {
    await expect(exchangeNpmPublishToken("@opengeni/sdk", { env: {} })).rejects.toThrow(
      "id-token: write",
    );
    let call = 0;
    await expect(
      exchangeNpmPublishToken("@opengeni/new", {
        env,
        request: async () =>
          ++call === 1
            ? Response.json({ value: "synthetic-id" })
            : Response.json({ message: "no trusted publisher" }, { status: 404 }),
      }),
    ).rejects.toThrow(/@opengeni\/new \(HTTP 404: no trusted publisher\).*CONTRIBUTING\.md/);
  });

  test("a session verifies every package up front and reuses recent tokens", async () => {
    let now = 0;
    const exchanged: string[] = [];
    let id = 0;
    const session = new NpmTrustedPublishingSession({
      env,
      now: () => now,
      request: async (url) => {
        if (url.startsWith("https://oidc.")) return Response.json({ value: `id-${++id}` });
        const name = decodeURIComponent(url.split("/package/")[1]!);
        exchanged.push(name);
        if (name === "@opengeni/missing") return new Response("{}", { status: 404 });
        return Response.json({ token: `npm-${exchanged.length}` });
      },
    });
    await expect(session.verify(["@opengeni/a", "@opengeni/missing"])).rejects.toThrow(
      "not ready for 1 package(s); nothing was published",
    );
    expect(await session.token("@opengeni/a")).toBe("npm-1");
    now = 6 * 60_000;
    expect(await session.token("@opengeni/a")).toBe("npm-3");
  });

  test("preflight fails for release packages and only warns for the best-effort CLI", async () => {
    const names = ["@opengeni/sdk", OPENGENI_CLI_PACKAGE_NAME];
    const warnings: string[] = [];
    const deps = (refuse: string) => ({
      npmVersion: () => "11.21.3",
      exchange: async (name: string) => {
        if (name === refuse) throw new Error(`refused ${name}`);
        return "synthetic";
      },
      log: () => {},
      warn: (message: string) => warnings.push(message),
    });
    await preflight("publish-stable.yml", names, deps(OPENGENI_CLI_PACKAGE_NAME));
    expect(warnings).toEqual([`refused ${OPENGENI_CLI_PACKAGE_NAME}`]);
    await expect(preflight("publish-stable.yml", names, deps("@opengeni/sdk"))).rejects.toThrow(
      "refused @opengeni/sdk",
    );
    await expect(
      preflight("publish-cli.yml", names, deps(OPENGENI_CLI_PACKAGE_NAME)),
    ).rejects.toThrow(`refused ${OPENGENI_CLI_PACKAGE_NAME}`);
    await expect(
      preflight("publish-stable.yml", names, { ...deps(""), npmVersion: () => "11.6.0" }),
    ).rejects.toThrow("dist-tags");
    await expect(preflight("unknown.yml", names, deps(""))).rejects.toThrow(
      "not an npm trusted publisher",
    );
  });
});
