import { describe, expect, test } from "bun:test";

import type { Workspace } from "../types";
import { createWorkspaceChangeLog, upsertWorkspace } from "./workspaces";

const ws = (id: string, name: string) => ({ id, name }) as unknown as Workspace;

describe("createWorkspaceChangeLog", () => {
  test("a list read before a rename or deletion gets them replayed", () => {
    const changes = createWorkspaceChangeLog();
    changes.record((all) => upsertWorkspace(all, ws("a", "Before the read")));
    const since = changes.mark();
    changes.record((all) => upsertWorkspace(all, ws("a", "Renamed")));
    changes.record((all) => all.filter((workspace) => workspace.id !== "b"));
    changes.record((all) => upsertWorkspace(all, ws("c", "Created")));
    const listed = [ws("a", "Old name"), ws("b", "Deleted meanwhile")];
    expect(changes.replay(listed, since).map((workspace) => workspace.name)).toEqual([
      "Renamed",
      "Created",
    ]);
  });

  test("changes made before the read are already in the list", () => {
    const changes = createWorkspaceChangeLog();
    changes.record((all) => all.filter((workspace) => workspace.id !== "a"));
    const listed = [ws("a", "Re-added since")];
    expect(changes.replay(listed, changes.mark())).toEqual(listed);
  });

  test("keeps only the newest changes", () => {
    const changes = createWorkspaceChangeLog(2);
    for (const name of ["1", "2", "3"]) {
      changes.record((all) => [...all, ws(name, name)]);
    }
    expect(changes.replay([], 0).map((workspace) => workspace.id)).toEqual(["2", "3"]);
  });
});
