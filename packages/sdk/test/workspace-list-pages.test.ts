import { describe, expect, test } from "bun:test";
import { OpenGeniClient } from "../src";

type Reply = unknown;

/** A client whose API answers `GET /v1/workspaces` with `reply(query)`. */
function api(reply: (query: URLSearchParams) => Reply) {
  const queries: string[] = [];
  const client = new OpenGeniClient({
    baseUrl: "https://test.invalid",
    fetch: async (url) => {
      const { pathname, searchParams } = new URL(String(url));
      expect(pathname).toBe("/v1/workspaces");
      queries.push(searchParams.toString());
      return Response.json(reply(searchParams));
    },
  });
  const ids = async () => (await client.listWorkspaces()).map((workspace) => workspace.id);
  return { ids, queries };
}

const rows = (...ids: string[]) => ids.map((id) => ({ id }));

describe("listWorkspaces", () => {
  test("follows the pages to the end and keeps a workspace once", async () => {
    const { ids, queries } = api((query) =>
      query.get("cursor") === null
        ? { workspaces: rows("e", "d"), nextCursor: "after-d" }
        : query.get("cursor") === "after-d"
          ? { workspaces: rows("d", "c", "b"), nextCursor: "after-b" }
          : { workspaces: rows("a"), nextCursor: null },
    );
    expect(await ids()).toEqual(["e", "d", "c", "b", "a"]);
    expect(queries).toEqual([
      "view=page&limit=200",
      "view=page&limit=200&cursor=after-d",
      "view=page&limit=200&cursor=after-b",
    ]);
  });

  test("an older API's array is the whole list, on the first request or part way", async () => {
    const old = api(() => rows("c", "b", "a"));
    expect(await old.ids()).toEqual(["c", "b", "a"]);
    expect(old.queries).toHaveLength(1);
    // A rolling update: a new replica answers first, an old one the next page.
    const mixed = api((query) =>
      query.has("cursor") ? rows("c", "b", "a") : { workspaces: rows("c"), nextCursor: "after-c" },
    );
    expect(await mixed.ids()).toEqual(["c", "b", "a"]);
    expect(mixed.queries).toHaveLength(2);
  });

  test("an empty list, and an answer that is no list", async () => {
    expect(await api(() => ({ workspaces: [], nextCursor: null })).ids()).toEqual([]);
    await expect(api(() => ({})).ids()).rejects.toThrow("no workspaces");
  });
});
