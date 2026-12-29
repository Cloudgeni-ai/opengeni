import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { YAML } from "bun";
import {
  SPEAKER_MODELS_MANIFEST_DIGEST,
  SPEAKER_MODELS_REPOSITORY,
} from "../apps/worker/src/speaker-models/artifact";
import { referenceOutputs, speakerModelsTag } from "./publish-speaker-models";

const root = resolve(import.meta.dir, "..");

type Step = {
  name?: string;
  id?: string;
  if?: string;
  run?: string;
  uses?: string;
  env?: Record<string, string>;
  with?: Record<string, string>;
};
type Job = {
  uses?: string;
  needs?: string | string[];
  if?: string;
  permissions?: Record<string, string>;
  "continue-on-error"?: boolean;
  with?: Record<string, string>;
  steps?: Step[];
  env?: Record<string, string>;
};
type Workflow = {
  on: Record<string, unknown>;
  permissions?: Record<string, string>;
  jobs: Record<string, Job>;
};

function workflow(name: string): Workflow {
  return YAML.parse(readFileSync(resolve(root, ".github/workflows", name), "utf8")) as Workflow;
}

const REUSABLE = "./.github/workflows/publish-speaker-models.yml";
const PUBLISH_PERMISSIONS = { contents: "read", packages: "write" };

describe("speaker models publish workflow", () => {
  const reusable = workflow("publish-speaker-models.yml");
  const job = reusable.jobs.publish!;
  const steps = job.steps ?? [];
  const step = (name: string) => {
    const found = steps.find((candidate) => candidate.name === name);
    if (!found) throw new Error(`missing step ${name}`);
    return found;
  };

  test("grants packages: write to the publish job only", () => {
    expect(Object.keys(reusable.on)).toEqual(["workflow_call"]);
    expect(reusable.permissions).toEqual({ contents: "read" });
    expect(Object.keys(reusable.jobs)).toEqual(["publish"]);
    expect(job.permissions).toEqual(PUBLISH_PERMISSIONS);
  });

  test("uses the workflow's own token, never a stored credential", () => {
    const text = readFileSync(
      resolve(root, ".github/workflows/publish-speaker-models.yml"),
      "utf8",
    );
    expect(text).not.toContain("secrets.");
    expect(step("Log in to GHCR").env).toEqual({ REGISTRY_TOKEN: "${{ github.token }}" });
    expect(step("Log in to GHCR").run).toContain("--password-stdin");
    expect(step("Log out of GHCR").if).toBe("${{ always() }}");
    // Only the login step sees the job token.
    expect(step("Set up Bun").with?.token).toBe("");
    const tokenSteps = steps.filter((candidate) =>
      JSON.stringify(candidate).includes("github.token"),
    );
    expect(tokenSteps.map((candidate) => candidate.name)).toEqual([
      "Check whether the digest is already published",
      "Log in to GHCR",
    ]);
  });

  test("installs a checksum-pinned oras", () => {
    expect(job.env?.ORAS_VERSION).toMatch(/^\d+\.\d+\.\d+$/);
    expect(job.env?.ORAS_SHA256).toMatch(/^[0-9a-f]{64}$/);
    expect(step("Install pinned oras").run).toContain("sha256sum -c -");
  });

  test("publishes the pinned digest, and only when it is missing", () => {
    expect(referenceOutputs()).toBe(
      `repository=${SPEAKER_MODELS_REPOSITORY}\ndigest=${SPEAKER_MODELS_MANIFEST_DIGEST}\ntag=${speakerModelsTag()}\n`,
    );
    expect(step("Resolve the pinned reference").run).toBe(
      'bun scripts/publish-speaker-models.ts reference >> "$GITHUB_OUTPUT"',
    );
    const existing = step("Check whether the digest is already published");
    expect(existing.run).toContain("bun scripts/publish-speaker-models.ts check-anonymous");
    const names = steps.map((candidate) => candidate.name);
    const order = [
      "Check whether the digest is already published",
      "Stage and verify the pinned files",
      "Log in to GHCR",
      "Push blobs and manifest by digest",
    ];
    expect(order.map((name) => names.indexOf(name))).toEqual(
      order.map((name) => names.indexOf(name)).toSorted((a, b) => a - b),
    );
    for (const name of order.slice(1)) {
      expect(step(name).if).toBe("${{ steps.existing.outputs.published != 'true' }}");
    }
    const push = step("Push blobs and manifest by digest");
    expect(push.env?.DIGEST).toBe("${{ steps.pin.outputs.digest }}");
    // A private package's existing digest is found with the token, which is
    // logged out again before staging downloads anything.
    expect(existing.run).toContain('oras manifest fetch --descriptor "${REPOSITORY}@${DIGEST}"');
    expect(existing.run!.indexOf("oras logout ghcr.io")).toBeGreaterThan(
      existing.run!.indexOf("oras manifest fetch"),
    );
    expect(push.run).toContain('oras blob push "${REPOSITORY}@sha256:');
    // The pushed manifest must resolve to the pinned digest, or the job fails.
    expect(push.run).toContain('[ "$pushed" = "$DIGEST" ]');
  });

  test("fails the release when workers could not pull the models", () => {
    // Worker images no longer bake them (docker/opengeni.Dockerfile).
    const dockerfile = readFileSync(resolve(root, "docker/opengeni.Dockerfile"), "utf8");
    expect(dockerfile).toContain("ARG OPENGENI_WORKER_SPEAKER_MODELS=fetched\n");
    expect(job["continue-on-error"]).toBeUndefined();
    const anonymous = step("Check a worker can pull it without credentials");
    expect(anonymous.if).toBeUndefined();
    expect(anonymous.run).toContain("bun scripts/publish-speaker-models.ts check-anonymous");
    expect(anonymous.run).toContain("exit 1");
    const full = step("Fetch every file without credentials, as a worker does");
    expect(full.if).toBe("${{ steps.existing.outputs.published != 'true' }}");
    expect(full.run).toContain("bun scripts/publish-speaker-models.ts check-fetch");
    expect(full.run).toContain("exit 1");
    const names = steps.map((candidate) => candidate.name);
    expect(names.indexOf(full.name!)).toBeGreaterThan(names.indexOf("Log out of GHCR"));
    expect(names.indexOf(full.name!)).toBeGreaterThan(names.indexOf(anonymous.name!));
  });

  for (const [file, caller, needs] of [
    ["ci.yml", "speaker-models", ["plan", "worker-image"]],
    ["publish-canary.yml", "speaker-models", "publish"],
    ["publish-stable.yml", "speaker-models", "publish"],
    ["release-candidate.yml", "speaker-models", "admission"],
  ] as const) {
    test(`${file} publishes it from one job with only that job's packages: write`, () => {
      const parsed = workflow(file);
      const callerJob = parsed.jobs[caller]!;
      expect(callerJob.uses).toBe(REUSABLE);
      expect(callerJob.permissions).toEqual(PUBLISH_PERMISSIONS);
      expect(callerJob.needs).toEqual(needs);
      expect(callerJob.with?.source_sha).toMatch(/^\$\{\{ (inputs\.source_sha|github\.sha) \}\}$/);
      expect(parsed.permissions?.packages).toBeUndefined();
      const callers = Object.values(parsed.jobs).filter((candidate) => candidate.uses === REUSABLE);
      expect(callers).toHaveLength(1);
    });
  }

  test("ci.yml publishes only from main pushes", () => {
    expect(workflow("ci.yml").jobs["speaker-models"]!.if).toContain(
      "github.event_name == 'push' && github.ref == 'refs/heads/main'",
    );
  });
});
