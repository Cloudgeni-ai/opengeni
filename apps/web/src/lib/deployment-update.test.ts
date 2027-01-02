import { describe, expect, test } from "bun:test";
import { decideDeploymentUpdate } from "./deployment-update";

const stale = { bundle: "old", server: "new" };
const idle = { alreadyReloaded: false, reloadBlocked: false, unfinishedWork: false };

describe("decideDeploymentUpdate", () => {
  test("does nothing on the current build or when a build is unknown", () => {
    const busy = { ...idle, reloadBlocked: true, unfinishedWork: true };
    expect(decideDeploymentUpdate({ bundle: "new", server: "new" }, busy)).toBe("none");
    expect(decideDeploymentUpdate({ bundle: "", server: "new" }, busy)).toBe("none");
    expect(decideDeploymentUpdate({ bundle: "old", server: "" }, busy)).toBe("none");
  });

  test("reloads an idle stale tab", () => {
    expect(decideDeploymentUpdate(stale, idle)).toBe("reload");
  });

  test("offers the reload while the person has unfinished work, then reloads", () => {
    const writing = { ...idle, reloadBlocked: true, unfinishedWork: true };
    expect(decideDeploymentUpdate(stale, writing)).toBe("prompt");
    expect(decideDeploymentUpdate(stale, idle)).toBe("reload");
  });

  test("waits quietly for a passing request", () => {
    expect(decideDeploymentUpdate(stale, { ...idle, reloadBlocked: true })).toBe("none");
  });

  test("never offers a reload that already brought back the old build", () => {
    expect(
      decideDeploymentUpdate(stale, {
        alreadyReloaded: true,
        reloadBlocked: true,
        unfinishedWork: true,
      }),
    ).toBe("none");
  });
});
