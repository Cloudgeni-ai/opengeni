import { describe, expect, test } from "bun:test";
import {
  EVENT_TYPE_NAMES,
  eventTypeName,
  type EventTypeFamily,
} from "@opengeni/contracts/event-triggers";
import {
  githubEventTypeCatalog,
  gmailEventTypeCatalog,
  slackEventTypeCatalog,
  webhookEventTypeCatalog,
  workspaceEventTypeCatalog,
} from "../src/domain/event-triggers";

const CATALOGS: Record<EventTypeFamily, string[]> = {
  workspace: workspaceEventTypeCatalog().map((entry) => entry.type),
  github: githubEventTypeCatalog([], null).map((entry) => entry.type),
  slack: slackEventTypeCatalog().map((entry) => entry.type),
  gmail: gmailEventTypeCatalog().map((entry) => entry.type),
  linear: webhookEventTypeCatalog({ adapter: "linear", format: null }, []).map((e) => e.type),
  sentry: webhookEventTypeCatalog({ adapter: "sentry", format: null }, []).map((e) => e.type),
  tailscale: webhookEventTypeCatalog(
    { adapter: "custom", format: { preset: "tailscale" } } as never,
    [],
  ).map((entry) => entry.type),
};

describe("event type names", () => {
  test("every catalog type has a plain name, and no name is for a type that is gone", () => {
    for (const [family, types] of Object.entries(CATALOGS) as [EventTypeFamily, string[]][]) {
      expect(types.length).toBeGreaterThan(0);
      expect(Object.keys(EVENT_TYPE_NAMES[family]).sort()).toEqual([...types].sort());
    }
  });

  test("names read as words, never as the raw type", () => {
    for (const [family, names] of Object.entries(EVENT_TYPE_NAMES)) {
      for (const [type, name] of Object.entries(names)) {
        expect({ family, type, name }).toEqual({
          family,
          type,
          name: expect.stringMatching(/^[A-Z][a-z]+( [A-Za-z']+)*$/),
        });
      }
    }
  });

  test("a meeting's transcript reads as one", () => {
    expect(eventTypeName("recording.transcript.ready", { kind: "workspace" })).toBe(
      "Meeting transcript ready",
    );
    // A custom webhook's `push` is not GitHub's.
    expect(eventTypeName("push", { kind: "webhook", adapter: "standard" })).toBe("Push");
    expect(eventTypeName("push", { kind: "github_personal" })).toBe("Commits pushed");
  });
});
