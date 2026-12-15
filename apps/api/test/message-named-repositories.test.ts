import { describe, expect, test } from "bun:test";
import {
  githubRepositoryReferencesInText,
  type AccessGrant,
  type GitHubRepository,
  type ResourceRef,
} from "@opengeni/contracts";
import type { ApiRouteDeps } from "@opengeni/core";
import {
  createMessageNamedRepositoryResolver,
  selectMessageNamedRepositories,
} from "../src/message-named-repositories";

function repository(
  id: number,
  fullName: string,
  extra: Partial<GitHubRepository> = {},
): GitHubRepository {
  const [owner, name] = fullName.split("/") as [string, string];
  return {
    id,
    installationId: 71,
    fullName,
    name,
    private: false,
    htmlUrl: `https://github.com/${fullName}`,
    cloneUrl: `https://github.com/${fullName}.git`,
    defaultBranch: "main",
    accountLogin: owner,
    accountType: "Organization",
    ...extra,
  };
}

const catalog = [
  repository(1, "codefreezefi/registration"),
  repository(2, "codefreezefi/codefreeze.fi", { defaultBranch: "saga" }),
  repository(3, "codefreezefi/old-site", { archived: true }),
  // The same repository through a second installation: the lowest one is used.
  repository(1, "codefreezefi/registration", { installationId: 70 }),
  repository(4, "other/registration"),
];

/** The longest candidate that is one of `branches`, as GitHub's exact lookup answers. */
function longestBranch(branches: readonly string[], candidates: readonly string[]) {
  return (
    candidates.filter((name) => branches.includes(name)).sort((a, b) => b.length - a.length)[0] ??
    null
  );
}

function deps(branches: string[] = ["main", "feature/signup"]): ApiRouteDeps {
  return {
    githubAppApi: {
      findRepositoryBranch: async (input: { candidates: readonly string[] }) =>
        longestBranch(branches, input.candidates),
    },
  } as unknown as ApiRouteDeps;
}

const select = (text: string, attached: ResourceRef[] = [], routeDeps = deps()) =>
  selectMessageNamedRepositories(
    routeDeps,
    catalog,
    githubRepositoryReferencesInText(text, 20),
    attached,
  );

describe("repositories a message names", () => {
  test("a link or owner/name the App covers attaches as a picker selection would", async () => {
    const [resource, ...rest] = await select(
      "Fix it in http://github.com/codefreezefi/registration/pull/3, please",
    );
    expect(rest).toEqual([]);
    expect(resource).toEqual({
      kind: "repository",
      uri: "https://github.com/codefreezefi/registration.git",
      ref: "main",
      provider: "github",
      mountPath: "repos/github.com/codefreezefi/registration",
      githubInstallationId: 70,
      githubRepositoryId: 1,
      optional: true,
    });
    expect((await select("look at CodeFreezeFi/Codefreeze.fi")).map((r) => r.ref)).toEqual([
      "saga",
    ]);
  });

  test("uncovered, archived and already attached repositories attach nothing", async () => {
    expect(await select("see codefreezefi/old-site and nobody/else, and/or src/app")).toEqual([]);
    const [attached] = await select("codefreezefi/registration");
    expect(await select("codefreezefi/registration again", [attached!])).toEqual([]);
  });

  test("a repository whose folder the chat already uses is skipped", async () => {
    const clashing: ResourceRef = {
      kind: "repository",
      uri: "https://example.test/mirror.git",
      ref: "main",
      mountPath: "repos/github.com/codefreezefi/registration",
    };
    expect(await select("codefreezefi/registration", [clashing])).toEqual([]);
  });

  test("a branch link uses that branch; a branch with a slash is found among the branches", async () => {
    expect(
      (
        await select("https://github.com/codefreezefi/registration/tree/dev", [], deps(["dev"]))
      ).map((r) => r.ref),
    ).toEqual(["dev"]);
    // Regression (round-4 review): a one-part ref was attached unchecked.
    // A typo, a deleted branch, a tag or a commit attaches nothing.
    expect(await select("https://github.com/codefreezefi/registration/tree/dve")).toEqual([]);
    // Regression (workspace review): a branch literally named `default` is
    // that branch, not the repository's default branch.
    expect(
      (
        await select(
          "https://github.com/codefreezefi/registration/tree/default",
          [],
          deps(["main", "default"]),
        )
      ).map((r) => r.ref),
    ).toEqual(["default"]);
    expect(
      (await select("https://github.com/codefreezefi/registration/tree/feature/signup/src")).map(
        (r) => r.ref,
      ),
    ).toEqual(["feature/signup"]);
    // A branch on any page is found: it is looked up by name.
    const many = Array.from({ length: 500 }, (_, index) => `topic/${index}`);
    expect(
      (
        await select(
          "https://github.com/codefreezefi/registration/tree/topic/499/src",
          [],
          deps(many),
        )
      ).map((r) => r.ref),
    ).toEqual(["topic/499"]);
    // Not a branch it can find: nothing is attached, not another branch.
    expect(
      await select("https://github.com/codefreezefi/registration/tree/nope/src", [], deps([])),
    ).toEqual([]);
    // Regression (workspace review): a branch that can't be decoded attaches
    // nothing, not the default branch.
    expect(await select("https://github.com/codefreezefi/registration/tree/%FF")).toEqual([]);
    // Regression (workspace review): a closed link keeps a branch's trailing `!`.
    expect(
      (
        await select(
          "[b](https://github.com/codefreezefi/registration/tree/release!)",
          [],
          deps(["release", "release!"]),
        )
      ).map((r) => r.ref),
    ).toEqual(["release!"]);
    // Regression (workspace review): a quoted link without a scheme keeps a
    // branch's parentheses.
    expect(
      (
        await select(
          'Inspect "github.com/codefreezefi/registration/tree/feature(foo)"',
          [],
          deps(["feature", "feature(foo)"]),
        )
      ).map((r) => r.ref),
    ).toEqual(["feature(foo)"]);
    // Regression (workspace review): a long destination doesn't hide the
    // link right after it.
    expect(
      (
        await select(
          `[compare](https://example.test/compare?state=${"x".repeat(2_050)}),https://github.com/codefreezefi/registration`,
        )
      ).map((r) => r.mountPath),
    ).toEqual(["repos/github.com/codefreezefi/registration"]);
    // Regression (workspace review): a link the length limit would cut
    // attaches nothing, not the shorter branch.
    const cut = "https://github.com/codefreezefi/registration/tree/release";
    expect(
      await select(
        `${" ".repeat(65_536 - cut.length)}${cut}-2026`,
        [],
        deps(["release", "release-2026"]),
      ),
    ).toEqual([]);
    // Regression (workspace review): a quoted link without a scheme keeps `!`.
    expect(
      (
        await select(
          'Inspect "github.com/codefreezefi/registration/tree/release!"',
          [],
          deps(["release", "release!"]),
        )
      ).map((r) => r.ref),
    ).toEqual(["release!"]);
    // Regression (workspace review): a foreign destination too long to find
    // its closer attaches nothing.
    expect(
      await select(
        `[compare](https://example.test/compare?state=${"x".repeat(2_050)}&urls=https://example.test/a,https://github.com/codefreezefi/registration)`,
      ),
    ).toEqual([]);
  });

  test("without github:use nothing is looked up", async () => {
    const resolve = createMessageNamedRepositoryResolver(() => {
      throw new Error("must not read the catalog");
    });
    expect(
      await resolve({
        grant: { permissions: ["sessions:create"] } as unknown as AccessGrant,
        workspaceId: "w",
        references: githubRepositoryReferencesInText("codefreezefi/registration"),
        attached: [],
      }),
    ).toEqual([]);
  });

  test("a word whose owner no bound installation has makes no GitHub call", async () => {
    const catalogReads: string[] = [];
    const resolve = createMessageNamedRepositoryResolver(() => deps(), {
      listInstallationAccess: (async () => [
        { accountLogin: "CodefreezeFi" },
        { accountLogin: null },
      ]) as never,
      listCatalog: async (_deps, workspaceId) => {
        catalogReads.push(workspaceId);
        return catalog;
      },
    });
    const grant = { permissions: ["github:use"] } as unknown as AccessGrant;
    const ask = (text: string) =>
      resolve({
        grant,
        workspaceId: "w",
        references: githubRepositoryReferencesInText(text, 20),
        attached: [],
      });
    expect(await ask("look at src/app and/or other/registration")).toEqual([]);
    expect(catalogReads).toEqual([]);
    const [named, ...rest] = await ask("and/or codefreezefi/registration");
    expect(rest).toEqual([]);
    expect(named?.uri).toBe("https://github.com/codefreezefi/registration.git");
    expect(catalogReads).toEqual(["w"]);
  });

  test("branch lookups run at once and stop being waited for when the send gives up", async () => {
    const text =
      "https://github.com/codefreezefi/registration/tree/feature/signup/src and " +
      "https://github.com/codefreezefi/codefreeze.fi/tree/feature/signup/docs";
    let inFlight = 0;
    let mostAtOnce = 0;
    let release: () => void = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    const slow = {
      githubAppApi: {
        findRepositoryBranch: async (input: { candidates: readonly string[] }) => {
          inFlight += 1;
          mostAtOnce = Math.max(mostAtOnce, inFlight);
          await held;
          inFlight -= 1;
          return longestBranch(["feature/signup"], input.candidates);
        },
      },
    } as unknown as ApiRouteDeps;

    const together = select(text, [], slow);
    await Bun.sleep(5);
    expect(mostAtOnce).toBe(2);
    release();
    expect((await together).map((r) => r.ref)).toEqual(["feature/signup", "feature/signup"]);

    // A lookup that never answers: the abort ends the wait, and an unresolved
    // branch link attaches nothing. The lookup gets the same signal, so its
    // GitHub requests stop too.
    const lookupSignals: Array<AbortSignal | undefined> = [];
    const never = {
      githubAppApi: {
        findRepositoryBranch: (input: { signal?: AbortSignal }) => {
          lookupSignals.push(input.signal);
          return new Promise(() => {});
        },
      },
    } as unknown as ApiRouteDeps;
    const abort = new AbortController();
    const pending = selectMessageNamedRepositories(
      never,
      catalog,
      githubRepositoryReferencesInText(text, 20),
      [],
      abort.signal,
    );
    abort.abort();
    expect(await pending).toEqual([]);
    expect(lookupSignals.length).toBeGreaterThan(0);
    expect(lookupSignals.every((signal) => signal?.aborted === true)).toBe(true);
  });
});
