import { expect, test } from "bun:test";
import type { McpPersonalConnectionDelegation, ResourceRef } from "@opengeni/contracts";
import {
  lacksPersonalGitHubForResources,
  narrowedPersonalGitHubOwner,
  ownPersonalGitHubDelegation,
  projectPersonalGitHubDelegationsOntoResources,
  withOwnPersonalGitHubDelegation,
} from "../src/personal-github-delegation-projection";

const BINDING = "bbc6992f-3363-4bc3-87a5-2d2daa074318";

function delegation(
  selection: Partial<
    NonNullable<McpPersonalConnectionDelegation["personalGitHubRepositorySelection"]>
  >,
): McpPersonalConnectionDelegation {
  return {
    serverId: "github_personal",
    connectionId: "00000000-0000-4000-8000-000000000001",
    originWorkspaceId: "00000000-0000-4000-8000-000000000002",
    ownerSubjectId: "user:bendik",
    providerDomain: "github.com",
    kind: "oauth2",
    connectionType: "github_personal",
    personalGitHubRepositorySelection: {
      credentialBindingId: BINDING,
      connectionAuthorityGeneration: 1,
      selectionGeneration: 3,
      repositories: [],
      ...selection,
    },
  } as McpPersonalConnectionDelegation;
}

function repository(name: string, id: string, access: "read" | "write", ref = "main"): ResourceRef {
  return {
    kind: "repository",
    provider: "github",
    connectionType: "github_personal",
    uri: `https://github.com/Cloudgeni-ai/${name}`,
    ref,
    access,
    repositoryId: id,
    credentialBindingId: BINDING,
  } as ResourceRef;
}

const held = {
  repositoryId: "1",
  fullName: "Cloudgeni-ai/opengeni",
  canonicalUrl: "https://github.com/Cloudgeni-ai/opengeni",
  ref: "feature",
  access: "write" as const,
  selectionGeneration: 3,
};

const second = {
  ...held,
  repositoryId: "2",
  fullName: "Cloudgeni-ai/cloudgeni",
  canonicalUrl: "https://github.com/Cloudgeni-ai/cloudgeni",
  ref: "main",
};

const names = (entry: McpPersonalConnectionDelegation | null | undefined) =>
  entry?.personalGitHubRepositorySelection?.repositories.map((r) => r.fullName);

test("a steer from a session with other repositories fits the receiver's (the a4ff9ccc failure)", () => {
  // The sender's accepted list names its own repositories; the receiver works
  // on opengeni@main. All my repositories (write) covers it.
  const sender = delegation({ allRepositoriesAccess: "write", repositories: [] });
  const [projected] = projectPersonalGitHubDelegationsOntoResources(
    [sender],
    [repository("opengeni", "1", "write")],
    false,
  );
  expect(projected?.personalGitHubRepositorySelection?.repositories).toEqual([
    { ...held, ref: "main" },
  ]);
});

test("a repository the sender held keeps its accepted entry, with the receiver's ref and access", () => {
  const [projected] = projectPersonalGitHubDelegationsOntoResources(
    [delegation({ repositories: [held] })],
    [repository("opengeni", "1", "read", "main")],
    false,
  );
  expect(projected?.personalGitHubRepositorySelection?.repositories).toEqual([
    { ...held, ref: "main", access: "read" },
  ]);
});

test("never beyond the sender's authority: the turn runs without Your GitHub instead", () => {
  const readOnly = { ...held, access: "read" as const };
  // Write on a repository the sender only read, with no All my repositories.
  expect(
    projectPersonalGitHubDelegationsOntoResources(
      [delegation({ repositories: [readOnly] })],
      [repository("opengeni", "1", "write")],
      false,
    ),
  ).toEqual([]);
  // A repository the sender never held.
  expect(
    projectPersonalGitHubDelegationsOntoResources(
      [delegation({ repositories: [held] })],
      [repository("cloudgeni", "2", "read")],
      false,
    ),
  ).toEqual([]);
  // All my repositories at read never grants write.
  expect(
    projectPersonalGitHubDelegationsOntoResources(
      [delegation({ allRepositoriesAccess: "read" })],
      [repository("cloudgeni", "2", "write")],
      false,
    ),
  ).toEqual([]);
});

test("a clone URL ending in .git fits with the worker's canonical name", () => {
  const [projected] = projectPersonalGitHubDelegationsOntoResources(
    [delegation({ allRepositoriesAccess: "write" })],
    [
      {
        ...repository("opengeni", "1", "write"),
        uri: "https://github.com/Cloudgeni-ai/opengeni.git",
      },
    ],
    false,
  );
  expect(projected?.personalGitHubRepositorySelection?.repositories[0]?.fullName).toBe(
    "Cloudgeni-ai/opengeni",
  );
});

test("a dropped sender delegation falls back to the chat's own Your GitHub for the same person", () => {
  const sender = [delegation({ repositories: [held] })];
  const resources = [repository("opengeni", "1", "write"), repository("cloudgeni", "2", "write")];
  const fitted = projectPersonalGitHubDelegationsOntoResources(sender, resources, false);
  expect(fitted).toEqual([]);
  expect(narrowedPersonalGitHubOwner(sender, fitted, resources)).toBe("user:bendik");
  const whole = [delegation({ repositories: [held, second] })];
  expect(narrowedPersonalGitHubOwner(whole, whole, resources)).toBeNull();

  const own = delegation({ allRepositoriesAccess: "write" });
  const other = { ...own, ownerSubjectId: "user:other" } as McpPersonalConnectionDelegation;
  // Newest first; another person's and non-fitting entries are skipped.
  const restored = ownPersonalGitHubDelegation(
    [[other], [delegation({ repositories: [held] })], [own]],
    "user:bendik",
    resources,
    false,
  );
  expect(restored?.personalGitHubRepositorySelection?.repositories.map((r) => r.fullName)).toEqual([
    "Cloudgeni-ai/opengeni",
    "Cloudgeni-ai/cloudgeni",
  ]);
  expect(ownPersonalGitHubDelegation([[other]], "user:bendik", resources, false)).toBeNull();
});

test("a sender without Your GitHub still needs the chat's own for personal repositories", () => {
  const resources = [repository("opengeni", "1", "write")];
  expect(lacksPersonalGitHubForResources([], resources)).toBe(true);
  expect(lacksPersonalGitHubForResources([], [])).toBe(false);
  expect(
    lacksPersonalGitHubForResources([delegation({ allRepositoriesAccess: "write" })], resources),
  ).toBe(false);
});

test("other delegations pass through; no personal repositories keeps only All my repositories", () => {
  const social = { ...delegation({}), connectionType: "social" } as McpPersonalConnectionDelegation;
  expect(projectPersonalGitHubDelegationsOntoResources([social], [], false)).toEqual([social]);
  expect(
    projectPersonalGitHubDelegationsOntoResources(
      [delegation({ repositories: [held] })],
      [],
      false,
    ),
  ).toEqual([]);
  const all = delegation({ allRepositoriesAccess: "read", repositories: [held] });
  expect(
    projectPersonalGitHubDelegationsOntoResources([all], [], false)[0]
      ?.personalGitHubRepositorySelection?.repositories,
  ).toEqual([]);
});

test("partial access keeps the repositories the sender covers and leaves out the others", () => {
  const resources = [repository("opengeni", "1", "write"), repository("cloudgeni", "2", "write")];
  const partly = (selection: Parameters<typeof delegation>[0]) =>
    projectPersonalGitHubDelegationsOntoResources([delegation(selection)], resources, true).map(
      names,
    );
  expect(partly({ repositories: [held] })).toEqual([["Cloudgeni-ai/opengeni"]]);
  // Reading one of them never becomes writing it.
  expect(partly({ repositories: [held, { ...second, access: "read" }] })).toEqual([
    ["Cloudgeni-ai/opengeni"],
  ]);
  expect(partly({ repositories: [held], allRepositoriesAccess: "read" })).toEqual([
    ["Cloudgeni-ai/opengeni"],
  ]);
  // None covered: no Your GitHub, and another account's binding covers nothing.
  expect(partly({ repositories: [{ ...held, repositoryId: "3" }] })).toEqual([]);
  expect(partly({ repositories: [], allRepositoriesAccess: "read" })).toEqual([]);
  expect(
    partly({ repositories: [held, second], credentialBindingId: crypto.randomUUID() }),
  ).toEqual([]);
});

test("partial access prefers what covers the most of the chat's repositories", () => {
  const resources = [repository("opengeni", "1", "write"), repository("cloudgeni", "2", "write")];
  const sender = [delegation({ repositories: [held] })];
  const fitted = projectPersonalGitHubDelegationsOntoResources(sender, resources, true);
  expect(narrowedPersonalGitHubOwner(sender, fitted, resources)).toBe("user:bendik");

  const all = [delegation({ repositories: [held, second] })];
  const own = ownPersonalGitHubDelegation([sender, all], "user:bendik", resources, true);
  expect(names(own)).toEqual(["Cloudgeni-ai/opengeni", "Cloudgeni-ai/cloudgeni"]);
  expect(withOwnPersonalGitHubDelegation(fitted, own)).toEqual([own!]);

  // Nothing better: the newest partial one, and the sender's stays.
  const onlySecond = [delegation({ repositories: [second] })];
  const partial = ownPersonalGitHubDelegation([onlySecond, sender], "user:bendik", resources, true);
  expect(names(partial)).toEqual(["Cloudgeni-ai/cloudgeni"]);
  expect(withOwnPersonalGitHubDelegation(fitted, partial)).toEqual(fitted);
  expect(withOwnPersonalGitHubDelegation(fitted, null)).toEqual(fitted);
  expect(ownPersonalGitHubDelegation([all], "user:other", resources, true)).toBeNull();
});

test("a newer selection wins over an outdated one that lists more repositories", () => {
  const resources = [repository("opengeni", "1", "write"), repository("cloudgeni", "2", "write")];
  const first = { ...held, ref: "main" };
  // The person has since taken the second repository out of their selection:
  // the outdated selection would be refused for the first one too.
  const outdated = [delegation({ repositories: [first, second] })];
  const newer = [
    [delegation({ selectionGeneration: 4, repositories: [first] })],
    [
      delegation({
        connectionAuthorityGeneration: 2,
        selectionGeneration: 1,
        repositories: [first],
      }),
    ],
  ];
  for (const sender of newer) {
    const own = ownPersonalGitHubDelegation([outdated], "user:bendik", resources, true);
    expect(names(own)).toHaveLength(2);
    expect(withOwnPersonalGitHubDelegation(sender, own)).toEqual(sender);
    // And within the chat's own messages, and when the sender's is the outdated one.
    const newest = ownPersonalGitHubDelegation([sender, outdated], "user:bendik", resources, true);
    expect(newest).toEqual(sender[0]!);
    expect(withOwnPersonalGitHubDelegation(outdated, newest)).toEqual(sender);
  }
});
