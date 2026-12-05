import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const root = resolve(import.meta.dir, "../../..");

describe("self-hosted app runtime image", () => {
  test("ships the workerd the gateway's tests run, by its bun.lock integrity", () => {
    const dockerfile = readFileSync(resolve(root, "docker/app-runtime.Dockerfile"), "utf8");
    const lock = readFileSync(resolve(root, "bun.lock"), "utf8");
    const arg = (name: string) => new RegExp(`^ARG ${name}=(\\S+)$`, "mu").exec(dockerfile)?.[1];
    const locked = (pkg: string) =>
      new RegExp(
        `"@cloudflare/${pkg}": \\["@cloudflare/${pkg}@([^"]+)", "", \\{[^}]*\\}, "sha512-([^"]+)"\\]`,
        "u",
      ).exec(lock);
    const amd64 = locked("workerd-linux-64");
    const arm64 = locked("workerd-linux-arm64");
    expect(amd64).toBeTruthy();
    expect(arm64).toBeTruthy();
    expect(arg("WORKERD_VERSION")).toBe(amd64![1]);
    expect(arm64![1]).toBe(amd64![1]);
    expect(arg("WORKERD_SHA512_AMD64")).toBe(amd64![2]);
    expect(arg("WORKERD_SHA512_ARM64")).toBe(arm64![2]);
  });
});
