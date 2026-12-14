import { describe, expect, test } from "bun:test";

import type { Workspace } from "../types";
import {
  createWorkspaceChangeLog,
  workspaceCreated,
  workspaceInferenceChanged,
  workspaceRemoved,
  workspaceUpdated,
} from "./workspaces";

const ws = (id: string, name: string, updatedAt = "2026-12-14T15:00:00.000Z", revision = 1) =>
  ({
    id,
    name,
    updatedAt,
    inferenceControl: { state: "active", revision },
  }) as unknown as Workspace;
const names = (workspaces: Workspace[]) => workspaces.map((workspace) => workspace.name);

describe("createWorkspaceChangeLog", () => {
  test("a list read before a rename, deletion or creation gets them replayed", () => {
    const changes = createWorkspaceChangeLog();
    changes.record(workspaceUpdated(ws("a", "Before the read")));
    const since = changes.mark();
    changes.record(workspaceUpdated(ws("a", "Renamed", "2026-12-14T15:00:05.000Z")));
    changes.record(workspaceRemoved("b"));
    changes.record(workspaceCreated(ws("c", "Created")));
    const listed = [ws("a", "Old name"), ws("b", "Deleted meanwhile")];
    expect(names(changes.replay(listed, since))).toEqual(["Renamed", "Created"]);
  });

  test("changes made before the read are already in the list", () => {
    const changes = createWorkspaceChangeLog();
    changes.record(workspaceRemoved("a"));
    const listed = [ws("a", "Re-added since")];
    expect(changes.replay(listed, changes.mark())).toEqual(listed);
  });

  test("a replay never undoes someone else's newer change", () => {
    const changes = createWorkspaceChangeLog();
    const since = changes.mark();
    changes.record(workspaceUpdated(ws("a", "Mine", "2026-12-14T15:00:01.000Z")));
    changes.record(workspaceUpdated(ws("gone", "Deleted by someone else")));
    changes.record(
      workspaceInferenceChanged("b", {
        state: "paused",
        revision: 2,
        reason: null,
        changedBy: null,
        changedAt: null,
      }),
    );
    const listed = [
      ws("a", "Theirs, later", "2026-12-14T15:00:09.000Z"),
      ws("b", "B", undefined, 3),
    ];
    const replayed = changes.replay(listed, since);
    expect(names(replayed)).toEqual(["Theirs, later", "B"]);
    expect(replayed[1]!.inferenceControl.revision).toBe(3);
  });

  test("a replayed update keeps a newer pause state from the list", () => {
    const changes = createWorkspaceChangeLog();
    const since = changes.mark();
    changes.record(workspaceUpdated(ws("a", "Renamed", undefined, 5)));
    const replayed = changes.replay([ws("a", "Old name", undefined, 6)], since);
    expect(names(replayed)).toEqual(["Renamed"]);
    expect(replayed[0]!.inferenceControl.revision).toBe(6);
  });

  test("newer listed metadata still takes a newer replayed pause state", () => {
    const changes = createWorkspaceChangeLog();
    const since = changes.mark();
    changes.record(workspaceUpdated(ws("a", "Older name", "2026-12-14T15:00:00.000Z", 3)));
    const replayed = changes.replay([ws("a", "Newer name", "2026-12-14T15:00:09.000Z", 2)], since);
    expect(names(replayed)).toEqual(["Newer name"]);
    expect(replayed[0]!.inferenceControl.revision).toBe(3);
  });

  test("keeps only the newest changes", () => {
    const changes = createWorkspaceChangeLog(2);
    for (const name of ["1", "2", "3"]) {
      changes.record(workspaceCreated(ws(name, name)));
    }
    expect(names(changes.replay([], 0))).toEqual(["2", "3"]);
  });
});
