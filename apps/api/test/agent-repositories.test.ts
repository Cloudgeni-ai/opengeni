import { describe, expect, test } from "bun:test";
import type { GitHubRepository } from "@opengeni/contracts";
import { agentRepositoriesForSave } from "../src/agent-repositories";
import { ApiHttpError } from "../src/http/api-error";

function shared(id: number, fullName: string, defaultBranch = "main"): GitHubRepository {
  return {
    id,
    installationId: 7,
    fullName,
    name: fullName.split("/")[1]!,
    private: true,
    htmlUrl: `https://github.com/${fullName}`,
    cloneUrl: `https://github.com/${fullName}.git`,
    defaultBranch,
    accountLogin: fullName.split("/")[0]!,
    accountType: "Organization",
  } as GitHubRepository;
}

const catalog = [shared(11, "acme/api"), shared(12, "acme/web", "trunk")];

describe("an agent's repositories as they are saved", () => {
  test("a new one is stored with GitHub's name, ids and default branch, never the client's", async () => {
    expect(
      await agentRepositoriesForSave(
        async () => catalog,
        [
          {
            githubRepositoryId: 12,
            githubInstallationId: 7,
            fullName: "evil/x",
            defaultBranch: "x",
          },
          { githubRepositoryId: 11, githubInstallationId: 7 },
          // A repeat is dropped.
          { githubRepositoryId: 12, githubInstallationId: 7 },
        ],
      ),
    ).toEqual([
      {
        fullName: "acme/web",
        githubRepositoryId: 12,
        githubInstallationId: 7,
        defaultBranch: "trunk",
      },
      {
        fullName: "acme/api",
        githubRepositoryId: 11,
        githubInstallationId: 7,
        defaultBranch: "main",
      },
    ]);
  });

  test("one the GitHub connection doesn't share is refused by name", async () => {
    const refused = await agentRepositoriesForSave(
      async () => catalog,
      [
        { githubRepositoryId: 11, githubInstallationId: 7 },
        { githubRepositoryId: 99, githubInstallationId: 7, fullName: "acme/secret" },
        // The right repository through another installation is not the same one.
        { githubRepositoryId: 12, githubInstallationId: 8 },
      ],
    ).catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(ApiHttpError);
    expect((refused as ApiHttpError).status).toBe(422);
    expect((refused as Error).message).toContain("acme/secret, #12 aren't");
  });

  test("one the agent already has is kept as stored, and the catalog isn't read for it", async () => {
    const stored = {
      fullName: "acme/old",
      githubRepositoryId: 40,
      githubInstallationId: 7,
      defaultBranch: "main",
    };
    let reads = 0;
    const counted = async () => {
      reads += 1;
      return catalog;
    };
    expect(
      await agentRepositoriesForSave(
        counted,
        [{ githubRepositoryId: 40, githubInstallationId: 7 }],
        [stored],
      ),
    ).toEqual([stored]);
    expect(reads).toBe(0);
    // Removing every repository needs no catalog either.
    expect(await agentRepositoriesForSave(counted, [], [stored])).toEqual([]);
    expect(reads).toBe(0);
  });

  test("when the catalog is read, kept repositories take GitHub's current name and branch", async () => {
    const renamed = {
      fullName: "acme/api-old",
      githubRepositoryId: 11,
      githubInstallationId: 7,
      defaultBranch: "master",
    };
    expect(
      await agentRepositoriesForSave(
        async () => catalog,
        [
          { githubRepositoryId: 11, githubInstallationId: 7 },
          { githubRepositoryId: 12, githubInstallationId: 7 },
        ],
        [renamed],
      ),
    ).toEqual([
      {
        fullName: "acme/api",
        githubRepositoryId: 11,
        githubInstallationId: 7,
        defaultBranch: "main",
      },
      {
        fullName: "acme/web",
        githubRepositoryId: 12,
        githubInstallationId: 7,
        defaultBranch: "trunk",
      },
    ]);
  });

  test("adding a repository needs GitHub access; keeping or removing doesn't", async () => {
    const stored = {
      fullName: "acme/api",
      githubRepositoryId: 11,
      githubInstallationId: 7,
      defaultBranch: "main",
    };
    const refused = await agentRepositoriesForSave(
      async () => catalog,
      [{ githubRepositoryId: 12, githubInstallationId: 7 }],
      [stored],
      false,
    ).catch((error: unknown) => error);
    expect((refused as ApiHttpError).status).toBe(403);
    expect(
      await agentRepositoriesForSave(
        async () => catalog,
        [{ githubRepositoryId: 11, githubInstallationId: 7 }],
        [stored],
        false,
      ),
    ).toEqual([stored]);
    expect(await agentRepositoriesForSave(async () => catalog, [], [stored], false)).toEqual([]);
  });

  test("each is on or off: off is stored, a save that doesn't say keeps it, on drops the field", async () => {
    const stored = {
      fullName: "acme/api",
      githubRepositoryId: 11,
      githubInstallationId: 7,
      defaultBranch: "main",
    };
    let reads = 0;
    const counted = async () => {
      reads += 1;
      return catalog;
    };
    const ref = { githubRepositoryId: 11, githubInstallationId: 7 };
    // Turning one off is not adding one: no GitHub access or catalog read needed.
    const off = await agentRepositoriesForSave(
      counted,
      [{ ...ref, enabled: false }],
      [stored],
      false,
    );
    expect(off).toEqual([{ ...stored, enabled: false }]);
    expect(reads).toBe(0);
    // An older client's save that doesn't say keeps it off.
    expect(await agentRepositoriesForSave(counted, [ref], off)).toEqual(off);
    // Back on, it is stored as before the switch.
    expect(await agentRepositoriesForSave(counted, [{ ...ref, enabled: true }], off)).toEqual([
      stored,
    ]);
    // A new one is on unless it says off; the catalog's facts keep its state.
    expect(
      await agentRepositoriesForSave(
        counted,
        [
          { ...ref, enabled: false },
          { githubRepositoryId: 12, githubInstallationId: 7, enabled: false },
          { githubRepositoryId: 12, githubInstallationId: 7 },
        ],
        off,
      ),
    ).toEqual([
      { ...stored, enabled: false },
      {
        fullName: "acme/web",
        githubRepositoryId: 12,
        githubInstallationId: 7,
        defaultBranch: "trunk",
        enabled: false,
      },
    ]);
  });
});
