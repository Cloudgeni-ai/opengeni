import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parse } from "yaml";

// compute/ is linted with pedantic clippy as errors, so an unpinned compiler
// fails every compute pull request on the day Rust releases. One file pins it
// for local builds, CI and releases; Dependabot moves it.
const repoRoot = join(import.meta.dir, "..");
const read = (path: string) => readFileSync(join(repoRoot, path), "utf8");

type Step = { uses?: string; run?: string; "working-directory"?: string };
type Workflow = {
  defaults?: { run?: { "working-directory"?: string } };
  jobs: Record<string, { steps?: Step[] }>;
};

function toolchainInstalls(path: string): string[] {
  const workflow = parse(read(path)) as Workflow;
  return Object.entries(workflow.jobs).flatMap(([job, { steps }]) =>
    (steps ?? [])
      .filter((step) => step.run?.trim() === "rustup toolchain install")
      .map((step) => {
        const directory =
          step["working-directory"] ?? workflow.defaults?.run?.["working-directory"] ?? ".";
        return `${job} in ${directory}`;
      }),
  );
}

describe("the Rust version of compute/", () => {
  test("is one exact release", () => {
    const { toolchain } = Bun.TOML.parse(read("compute/rust-toolchain.toml")) as {
      toolchain: { channel: string };
    };
    expect(toolchain.channel).toMatch(/^\d+\.\d+\.\d+$/);
  });

  test("comes from rust-toolchain.toml in every CI and release job", () => {
    expect(toolchainInstalls(".github/workflows/compute-ci.yml")).toEqual([
      "lint in compute",
      "test in compute",
      "kvm in compute",
    ]);
    expect(toolchainInstalls(".github/workflows/compute-release.yml")).toEqual([
      "host-bundle in compute",
    ]);
    for (const path of [
      ".github/workflows/compute-ci.yml",
      ".github/workflows/compute-release.yml",
      "compute/docker/control.Dockerfile",
      "compute/deploy/host/bundle.sh",
      "compute/guest/build.sh",
    ]) {
      expect(read(path)).not.toMatch(
        /RUST_VERSION|RUSTUP_TOOLCHAIN|rust-toolchain@|rust:\d+\.|(cargo|rustc) \+|rustup (default|override|run)/,
      );
    }
  });

  test("is installed from rust-toolchain.toml in the control image", () => {
    const dockerfile = read("compute/docker/control.Dockerfile");
    expect(dockerfile).toContain(
      "COPY rust-toolchain.toml .\nRUN rustup toolchain install --no-self-update\n",
    );
  });

  test("is kept current by Dependabot", () => {
    const { updates } = parse(read(".github/dependabot.yml")) as {
      updates: { "package-ecosystem": string; directory?: string }[];
    };
    expect(
      updates
        .filter((update) => update["package-ecosystem"] === "rust-toolchain")
        .map((update) => update.directory),
    ).toContain("/compute");
  });
});
