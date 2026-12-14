import { describe, expect, test } from "bun:test";

import type { Workspace } from "../types";
import { mergeListedWorkspaces } from "./workspaces";

const at = (id: string, name: string, updatedAt: string) =>
  ({ id, name, updatedAt }) as unknown as Workspace;

describe("mergeListedWorkspaces", () => {
  test("a rename saved while the list was in flight survives it", () => {
    const renamed = at("a", "New name", "2026-12-14T15:00:02.000Z");
    const listed = [
      at("a", "Old name", "2026-12-14T15:00:00.000Z"),
      at("b", "B", "2026-12-14T14:00:00.000Z"),
    ];
    expect(mergeListedWorkspaces([renamed], listed).map((w) => w.name)).toEqual(["New name", "B"]);
  });

  test("the list decides which workspaces there are, and newer listed copies win", () => {
    const held = [
      at("a", "Old", "2026-12-14T15:00:00.000Z"),
      at("gone", "Gone", "2026-12-14T15:00:00.000Z"),
    ];
    const listed = [at("a", "Newer", "2026-12-14T15:00:05.000Z")];
    expect(mergeListedWorkspaces(held, listed).map((w) => w.name)).toEqual(["Newer"]);
  });
});
