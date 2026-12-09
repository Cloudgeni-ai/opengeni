import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { renderToStaticMarkup } from "react-dom/server";
import type { ScheduledTask } from "@opengeni/react/app/types";

import { ownerName, scheduleSetUpBy } from "./schedule-model";
import { OwnerValue } from "./schedule-parts";

beforeAll(() => {
  GlobalRegistrator.register();
});

afterAll(() => {
  GlobalRegistrator.unregister();
});

const KEY = "api_key:7dbccefa-3591-437a-81d2-6319352f124d";

function task(ownerSubjectId: string, label?: string): ScheduledTask {
  return {
    id: "schedule",
    ownerSubjectId,
    createdBy: { kind: "service", subjectId: ownerSubjectId, ...(label ? { label } : {}) },
  } as unknown as ScheduledTask;
}

describe("schedule owner", () => {
  test("an API key owner shows its name and a bot icon, never initials or its id", () => {
    const named = renderToStaticMarkup(
      <OwnerValue task={task(KEY, "Codex operator 2026-09-11")} viewerSubjectId="user:me" />,
    );
    expect(named).toContain("Codex operator 2026-09-11");
    expect(named).toContain("data-owner-api-key");
    expect(named).not.toContain(">CO<");

    expect(ownerName(task(KEY))).toBe("API key");
    const unnamed = renderToStaticMarkup(<OwnerValue task={task(KEY)} viewerSubjectId="user:me" />);
    expect(unnamed).not.toContain("7dbccefa");
    expect(unnamed).not.toContain(">?<");
  });

  test("a person owner keeps their initials", () => {
    const person = renderToStaticMarkup(
      <OwnerValue task={task("user:ada", "Ada Lovelace")} viewerSubjectId="user:me" />,
    );
    expect(person).toContain(">AL<");
    expect(person).not.toContain("data-owner-api-key");
  });

  test("a schedule nobody owns runs as the workspace, for any viewer", () => {
    // One an API key made before Runs as existed: no owner, the key as creator.
    const fromKey = {
      id: "schedule",
      ownerSubjectId: null,
      createdBy: { kind: "service", subjectId: KEY, label: "Deploy bot" },
    } as unknown as ScheduledTask;
    for (const viewer of ["user:me", KEY]) {
      const shown = renderToStaticMarkup(<OwnerValue task={fromKey} viewerSubjectId={viewer} />);
      expect(shown).toContain("The workspace");
      expect(shown).not.toContain(">You<");
      expect(shown).not.toContain("Someone else");
    }
    expect(ownerName(fromKey)).toBe("The workspace");
    expect(scheduleSetUpBy(fromKey)).toBe("Deploy bot");
    expect(scheduleSetUpBy({ createdBy: { kind: "service", subjectId: KEY } })).toBe("API key");
    // One a person set up to run as the workspace keeps their name as who set it up.
    const fromPerson = {
      id: "schedule",
      ownerSubjectId: null,
      createdBy: { kind: "service", subjectId: "scheduled-task:schedule", label: "Ada Lovelace" },
    } as unknown as ScheduledTask;
    expect(
      renderToStaticMarkup(<OwnerValue task={fromPerson} viewerSubjectId="user:me" />),
    ).toContain("The workspace");
    expect(scheduleSetUpBy(fromPerson)).toBe("Ada Lovelace");
  });
});
