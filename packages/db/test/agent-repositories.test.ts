import { describe, expect, test } from "bun:test";
import {
  boundSessionRemovedRepositories,
  type ResourceRef,
  type SessionRemovedRepository,
} from "@opengeni/contracts";
import {
  agentRepositoriesToAttach,
  agentRepositoryAllowKey,
  agentRepositoryResource,
  withAgentRepositoryResources,
} from "../src/agent-session-repositories";
import {
  agentTriggerRepositoriesOff,
  agentTriggerRepositoryIds,
  eventAboutRepositories,
  eventInRepositories,
} from "../src/agent-trigger-repositories";
import { admitRequestedRepositories } from "../src/session-resource-removal";

const api = {
  fullName: "acme/api",
  githubRepositoryId: 11,
  githubInstallationId: 7,
  defaultBranch: "main",
};
const web = { ...api, fullName: "acme/web", githubRepositoryId: 12, defaultBranch: "trunk" };
const allowed = new Set([agentRepositoryAllowKey(api), agentRepositoryAllowKey(web)]);

describe("an agent's repositories in its chats", () => {
  test("each binds like the repository picker: default branch and folder, best effort", () => {
    expect(agentRepositoryResource(web)).toEqual({
      kind: "repository",
      uri: "https://github.com/acme/web.git",
      ref: "trunk",
      provider: "github",
      mountPath: "repos/github.com/acme/web",
      githubRepositoryId: 12,
      githubInstallationId: 7,
      optional: true,
    });
  });

  test("stored entries this release can't read are skipped", () => {
    expect(agentRepositoriesToAttach([api, { fullName: "x" }, null, "acme/web", api, web])).toEqual(
      [api, web],
    );
  });

  test("one turned off stays on the agent but no chat or run opens it", () => {
    expect(agentRepositoriesToAttach([{ ...api, enabled: false }, web])).toEqual([web]);
    // Saved before the switch (no field) or switched back on: opened.
    expect(agentRepositoriesToAttach([{ ...api, enabled: true }, web])).toEqual([
      { ...api, enabled: true },
      web,
    ]);
    expect(agentRepositoriesToAttach([{ ...api, enabled: false }])).toEqual([]);
  });

  test("they come after the chat's own resources, all of them", () => {
    const file: ResourceRef = { kind: "file", fileId: "f-1" } as ResourceRef;
    expect(withAgentRepositoryResources([file], [api, web], allowed, [])).toEqual([
      file,
      agentRepositoryResource(api),
      agentRepositoryResource(web),
    ]);
  });

  test("one GitHub no longer shares, one the chat has, one removed and a taken folder are skipped", () => {
    const own = { ...agentRepositoryResource(web), ref: "feature" };
    const removed = [
      { resource: { uri: "https://github.com/acme/api.git" } },
    ] as unknown as SessionRemovedRepository[];
    expect(withAgentRepositoryResources([own], [api, web], allowed, removed)).toEqual([own]);
    expect(withAgentRepositoryResources([], [api, web], new Set(), [])).toEqual([]);
    // Another installation's grant is not this one's.
    expect(withAgentRepositoryResources([], [api], new Set(["8:11"]), [])).toEqual([]);
    const folder: ResourceRef = {
      ...agentRepositoryResource(web),
      uri: "https://github.com/other/web.git",
      mountPath: "repos/github.com/acme/web",
    } as ResourceRef;
    expect(withAgentRepositoryResources([folder], [web], allowed, [])).toEqual([folder]);
  });

  test("a repository the chat has under an older name is not added twice", () => {
    const renamed: ResourceRef = {
      ...agentRepositoryResource(api),
      uri: "https://github.com/acme/api-old.git",
      mountPath: "repos/github.com/acme/api-old",
    } as ResourceRef;
    expect(withAgentRepositoryResources([renamed], [api, web], allowed, [])).toEqual([
      renamed,
      agentRepositoryResource(web),
    ]);
  });

  test("a repository removed under an older name stays removed after a rename", () => {
    const removed = [
      {
        resource: {
          ...agentRepositoryResource(api),
          uri: "https://github.com/acme/api-old.git",
          mountPath: "repos/github.com/acme/api-old",
        },
      },
    ] as unknown as SessionRemovedRepository[];
    // A new chat that inherits the removal doesn't get it back...
    expect(withAgentRepositoryResources([], [api, web], allowed, removed)).toEqual([
      agentRepositoryResource(web),
    ]);
    // ...and neither does a continued chat, where the agent asks to attach it.
    expect(() =>
      admitRequestedRepositories({
        removedRepositories: removed,
        requested: [agentRepositoryResource(api)],
        requester: "agent",
      }),
    ).toThrow();
    // A person may add it back, which clears the older name's removal.
    expect(
      admitRequestedRepositories({
        removedRepositories: removed,
        requested: [agentRepositoryResource(api)],
        requester: "person",
      }),
    ).toEqual({ removedRepositories: [], changed: true });
    // Records under both names (removed, re-added under the new one, removed
    // again) are all cleared by a person's re-attach.
    const twice = [
      ...removed,
      { resource: agentRepositoryResource(api) },
    ] as unknown as SessionRemovedRepository[];
    expect(
      admitRequestedRepositories({
        removedRepositories: twice,
        requested: [agentRepositoryResource(api)],
        requester: "person",
      }),
    ).toEqual({ removedRepositories: [], changed: true });
  });

  test("a different repository that reuses a removed one's name is not blocked", () => {
    // acme/api (id 11) was removed, renamed away, and a new acme/api (id 99) made.
    const removed = [
      { resource: agentRepositoryResource(api) },
    ] as unknown as SessionRemovedRepository[];
    const reused = { ...api, githubRepositoryId: 99 };
    const allowedReused = new Set([agentRepositoryAllowKey(reused)]);
    expect(withAgentRepositoryResources([], [reused], allowedReused, removed)).toEqual([
      agentRepositoryResource(reused),
    ]);
    expect(
      admitRequestedRepositories({
        removedRepositories: removed,
        requested: [agentRepositoryResource(reused)],
        requester: "agent",
      }),
    ).toEqual({ removedRepositories: removed, changed: false });
    // A record without an id still matches by name.
    const byName = [
      { resource: { uri: "https://github.com/acme/api.git" } },
    ] as unknown as SessionRemovedRepository[];
    expect(withAgentRepositoryResources([], [reused], allowedReused, byName)).toEqual([]);
  });

  test("removing a repository that reuses a removed one's name keeps both records", () => {
    const record = (resource: ResourceRef, removedAt: string) =>
      ({
        id: removedAt,
        resource,
        removedAt,
        sandboxCleanupPending: false,
      }) as SessionRemovedRepository;
    const first = record(agentRepositoryResource(api), "2026-12-01T00:00:00.000Z");
    const reused = record(
      agentRepositoryResource({ ...api, githubRepositoryId: 99 }),
      "2026-12-02T00:00:00.000Z",
    );
    expect(boundSessionRemovedRepositories([first, reused])).toEqual([first, reused]);
    // The same repository removed again keeps only its newest record.
    const again = record(agentRepositoryResource(api), "2026-12-03T00:00:00.000Z");
    expect(boundSessionRemovedRepositories([first, reused, again])).toEqual([reused, again]);
    // Records without an id are kept per name, as before.
    const byName = (removedAt: string) =>
      record(
        { kind: "repository", uri: "https://github.com/acme/old.git" } as ResourceRef,
        removedAt,
      );
    expect(
      boundSessionRemovedRepositories([byName("2026-12-01T00:00:00.000Z"), byName("x")]),
    ).toHaveLength(1);
  });

  test("a repository attached through Your GitHub is matched by its GitHub id too", () => {
    // Your GitHub keeps GitHub's id in `repositoryId` (a string), the GitHub App in `githubRepositoryId`.
    const personal = (uri: string, repositoryId: string) =>
      ({
        kind: "repository",
        uri,
        ref: "main",
        provider: "github",
        connectionType: "github_personal",
        credentialBindingId: "binding-1",
        repositoryId,
        access: "write",
      }) as ResourceRef;
    // Removed under Your GitHub with its older name, before a rename.
    const removed = [
      { resource: personal("https://github.com/acme/api-old.git", "11") },
    ] as unknown as SessionRemovedRepository[];
    expect(withAgentRepositoryResources([], [api, web], allowed, removed)).toEqual([
      agentRepositoryResource(web),
    ]);
    expect(() =>
      admitRequestedRepositories({
        removedRepositories: removed,
        requested: [agentRepositoryResource(api)],
        requester: "agent",
      }),
    ).toThrow();
    // A person re-attaching it under the new name, through either connection, clears it.
    for (const requested of [
      agentRepositoryResource(api),
      personal("https://github.com/acme/api.git", "11"),
    ]) {
      expect(
        admitRequestedRepositories({
          removedRepositories: removed,
          requested: [requested],
          requester: "person",
        }),
      ).toEqual({ removedRepositories: [], changed: true });
    }
    // The chat holding it through Your GitHub under the older name: not added twice.
    const held = personal("https://github.com/acme/api-old.git", "11");
    expect(withAgentRepositoryResources([held], [api], allowed, [])).toEqual([held]);
    // Another provider's repository id is not a GitHub id.
    const gitlab = {
      resource: { ...personal("https://gitlab.com/acme/api.git", "11"), provider: "gitlab" },
    } as unknown as SessionRemovedRepository;
    expect(withAgentRepositoryResources([], [api], allowed, [gitlab])).toEqual([
      agentRepositoryResource(api),
    ]);
  });
});

describe("which repositories an agent's GitHub trigger starts in", () => {
  const repositoryEvent = (id: unknown) => ({ repository: { id, full_name: "acme/x" } });

  test("an agent with repositories: only events about them, or about no repository", () => {
    const ids = agentTriggerRepositoryIds("github", [api, web], []);
    expect(ids && [...ids]).toEqual([11, 12]);
    expect(eventInRepositories(repositoryEvent(11), ids!)).toBe(true);
    expect(eventInRepositories(repositoryEvent(13), ids!)).toBe(false);
    expect(eventInRepositories({}, ids!)).toBe(true);
    expect(eventInRepositories({ repository: "acme/api" }, ids!)).toBe(true);
  });

  test("one turned off doesn't start it; with all off it starts for none, never for every one", () => {
    const some = agentTriggerRepositoryIds("github", [{ ...api, enabled: false }, web], []);
    expect(some && [...some]).toEqual([12]);
    expect(eventInRepositories(repositoryEvent(11), some!)).toBe(false);
    const none = agentTriggerRepositoryIds(
      "github",
      [
        { ...api, enabled: false },
        { ...web, enabled: false },
      ],
      [],
    );
    expect(none && [...none]).toEqual([]);
    expect(eventInRepositories(repositoryEvent(11), none!)).toBe(false);
    expect(eventInRepositories({}, none!)).toBe(true);
  });

  test("a trigger that names one of the agent's repositories doesn't start for it while it's off", () => {
    const named = [
      { field: "data.repository.full_name", op: "equals", value: "acme/api" },
    ] as const;
    // Named: not held to the agent's list, but the ones that are off still don't start it.
    expect(
      agentTriggerRepositoryIds("github", [{ ...api, enabled: false }, web], named),
    ).toBeNull();
    const off = agentTriggerRepositoriesOff("github", [{ ...api, enabled: false }, web]);
    expect([...off]).toEqual([11]);
    expect(eventAboutRepositories(repositoryEvent(11), off)).toBe(true);
    expect(eventAboutRepositories(repositoryEvent(12), off)).toBe(false);
    // A repository the agent doesn't have, or an event about none, isn't held back.
    expect(eventAboutRepositories(repositoryEvent(99), off)).toBe(false);
    expect(eventAboutRepositories({}, off)).toBe(false);
    // Turned back on, it starts again.
    expect([...agentTriggerRepositoriesOff("github", [api, web])]).toEqual([]);
    expect([...agentTriggerRepositoriesOff("slack", [{ ...api, enabled: false }])]).toEqual([]);
  });

  test("a trigger that names its own repositories keeps them; leaving some out still follows the agent", () => {
    for (const op of ["equals", "in", "contains"] as const) {
      expect(
        agentTriggerRepositoryIds(
          "github",
          [api],
          [{ field: "data.repository.full_name", op, value: "acme/web" }],
        ),
      ).toBeNull();
    }
    expect(
      agentTriggerRepositoryIds(
        "github",
        [api],
        [{ field: "data.repository.full_name", op: "not_in", value: ["acme/web"] }],
      ),
    ).not.toBeNull();
  });

  test("no repositories, another source or an agentless automation: unchanged", () => {
    expect(agentTriggerRepositoryIds("github", [], [])).toBeNull();
    expect(agentTriggerRepositoryIds("github", null, [])).toBeNull();
    expect(agentTriggerRepositoryIds("slack", [api], [])).toBeNull();
    expect(agentTriggerRepositoryIds("github", [{ fullName: "broken" }], [])).toBeNull();
  });
});
