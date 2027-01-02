import { describe, expect, test } from "bun:test";
import {
  EVENT_TYPE_NAMES,
  eventTypeFamily,
  eventTypeName,
  eventTypePrefixName,
  type EventTypeFamily,
} from "@opengeni/contracts/event-triggers";
import {
  DOCUMENTED_WEBHOOK_PRESETS,
  githubEventTypeCatalog,
  gmailEventTypeCatalog,
  slackEventTypeCatalog,
  slackPersonalEventTypeCatalog,
  webhookEventTypeCatalog,
  workspaceEventTypeCatalog,
} from "../src/domain/event-triggers";

const CATALOGS: Record<EventTypeFamily, string[]> = {
  workspace: workspaceEventTypeCatalog().map((entry) => entry.type),
  github: githubEventTypeCatalog([], null).map((entry) => entry.type),
  slack: slackEventTypeCatalog().map((entry) => entry.type),
  slack_personal: slackPersonalEventTypeCatalog().map((entry) => entry.type),
  gmail: gmailEventTypeCatalog().map((entry) => entry.type),
  linear: webhookEventTypeCatalog({ adapter: "linear", format: null }, []).map((e) => e.type),
  sentry: webhookEventTypeCatalog({ adapter: "sentry", format: null }, []).map((e) => e.type),
  tailscale: webhookEventTypeCatalog(
    { adapter: "custom", format: { preset: "tailscale" } },
    [],
  ).map((entry) => entry.type),
  "azure-monitor": webhookEventTypeCatalog(
    { adapter: "custom", format: { preset: "azure-monitor" } },
    [],
  ).map((entry) => entry.type),
};

describe("event type names", () => {
  test("every documented webhook preset has a family of names", () => {
    for (const preset of DOCUMENTED_WEBHOOK_PRESETS) {
      expect(eventTypeFamily({ kind: "webhook", adapter: "custom", format: { preset } })).toBe(
        preset as EventTypeFamily,
      );
    }
    // A template's wanted source names its preset beside an adapter.
    expect(eventTypeFamily({ kind: "webhook", adapter: "custom", preset: "linear" })).toBe(
      "linear",
    );
    // A standard webhook's leftover preset names nothing, as in the catalog.
    expect(
      eventTypeFamily({ kind: "webhook", adapter: "standard", format: { preset: "tailscale" } }),
    ).toBeNull();
  });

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

  test("a wildcard names what its prefix is about", () => {
    expect(eventTypePrefixName("recording", { kind: "workspace" })).toBe("Meeting");
    expect(eventTypePrefixName("recording", { kind: "webhook", adapter: "standard" })).toBe(
      "Recording",
    );
    expect(eventTypePrefixName("pull_request", { kind: "github" })).toBe("Pull request");
  });
});
