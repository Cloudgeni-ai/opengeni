import { t } from "../lib/console-text";
import { describe, expect, test } from "bun:test";
import { FILE_ONLY_MESSAGE_TEXT } from "../../hooks/use-composer/send-input";

import {
  newSessionCreateSnapshot,
  runNewSessionRouteSubmission,
  type CreatedSessionRouteAuthority,
} from "./sessions-index-submission";

test("file-only Send persists the same placeholder submitted to create without changing the editor", () => {
  const visible = {
    text: "",
    resources: [{ kind: "file" as const, fileId: "ready-file" }],
    tools: [],
    toolsProvided: false,
    model: "original-model",
    reasoningEffort: "medium" as const,
    latencyMode: "standard" as const,
    options: {},
  };
  const submitted = newSessionCreateSnapshot(visible, FILE_ONLY_MESSAGE_TEXT(t), {
    model: "selected-model",
    reasoningEffort: "high",
    latencyMode: "standard",
  });
  expect(submitted.text).toBe(FILE_ONLY_MESSAGE_TEXT(t));
  expect(submitted.resources).toEqual(visible.resources);
  expect(submitted.model).toBe("selected-model");
  expect(visible.text).toBe("");
});

describe("sessions-index post-create authority", () => {
  test("a sibling-tab draft conflict retries navigation without creating a second session", async () => {
    let authority: CreatedSessionRouteAuthority | null = null;
    let creates = 0;
    let conflictResolved = false;
    let settlementAttempts = 0;
    const navigations: string[] = [];

    const settleDraft = async () => {
      settlementAttempts += 1;
      return conflictResolved;
    };
    const create = async () => {
      creates += 1;
      return {
        sessionId: "created-once",
        // The sibling tab won the revision-zero draft reinsert. The route must
        // leave the conflict visible while retaining this created-session ID.
        settleDraft,
      };
    };
    const onAuthorityChange = (next: CreatedSessionRouteAuthority | null) => {
      authority = next;
    };
    const navigate = async (sessionId: string) => {
      navigations.push(sessionId);
    };

    expect(
      await runNewSessionRouteSubmission({ authority, create, navigate, onAuthorityChange }),
    ).toBe(false);
    expect(creates).toBe(1);
    expect(settlementAttempts).toBe(1);
    expect(navigations).toEqual([]);
    expect((authority as CreatedSessionRouteAuthority | null)?.sessionId).toBe("created-once");
    expect((authority as CreatedSessionRouteAuthority | null)?.settleDraft).toBe(settleDraft);

    // After the user resolves the draft conflict, the next route submission
    // retries settlement and cannot create another session/initial turn.
    conflictResolved = true;
    expect(
      await runNewSessionRouteSubmission({ authority, create, navigate, onAuthorityChange }),
    ).toBe(true);
    expect(creates).toBe(1);
    expect(settlementAttempts).toBe(2);
    expect(navigations).toEqual(["created-once"]);
    expect(authority).toBeNull();
  });

  test("a transient non-conflict preservation failure retains the newer draft and same session", async () => {
    let authority: CreatedSessionRouteAuthority | null = null;
    let creates = 0;
    let settlementAttempts = 0;
    const navigations: string[] = [];
    const newerDraft = { text: "edited during create", fileId: "newer-ready-file" };
    const durableDrafts: (typeof newerDraft)[] = [];

    const settleDraft = async () => {
      settlementAttempts += 1;
      if (settlementAttempts === 1) return false;
      durableDrafts.push({ ...newerDraft });
      return true;
    };
    const create = async () => {
      creates += 1;
      return { sessionId: "created-before-transient-failure", settleDraft };
    };
    const onAuthorityChange = (next: CreatedSessionRouteAuthority | null) => {
      authority = next;
    };
    const navigate = async (sessionId: string) => {
      navigations.push(sessionId);
    };

    expect(
      await runNewSessionRouteSubmission({ authority, create, navigate, onAuthorityChange }),
    ).toBe(false);
    expect(creates).toBe(1);
    expect(durableDrafts).toEqual([]);
    expect(navigations).toEqual([]);
    expect((authority as CreatedSessionRouteAuthority | null)?.sessionId).toBe(
      "created-before-transient-failure",
    );
    expect((authority as CreatedSessionRouteAuthority | null)?.settleDraft).toBe(settleDraft);

    expect(
      await runNewSessionRouteSubmission({ authority, create, navigate, onAuthorityChange }),
    ).toBe(true);
    expect(creates).toBe(1);
    expect(settlementAttempts).toBe(2);
    expect(durableDrafts).toEqual([newerDraft]);
    expect(navigations).toEqual(["created-before-transient-failure"]);
    expect(authority).toBeNull();
  });

  test("a failed navigation retains exact create authority for a safe retry", async () => {
    let authority: CreatedSessionRouteAuthority | null = null;
    let creates = 0;
    let settlements = 0;
    let navigationAttempts = 0;
    const create = async () => {
      creates += 1;
      return {
        sessionId: "created-before-navigation-failure",
        settleDraft: async () => {
          settlements += 1;
          return true;
        },
      };
    };
    const onAuthorityChange = (next: CreatedSessionRouteAuthority | null) => {
      authority = next;
    };
    const navigate = async () => {
      navigationAttempts += 1;
      if (navigationAttempts === 1) throw new Error("router unavailable");
    };

    await expect(
      runNewSessionRouteSubmission({ authority, create, navigate, onAuthorityChange }),
    ).rejects.toThrow("router unavailable");
    expect(authority as CreatedSessionRouteAuthority | null).toEqual({
      sessionId: "created-before-navigation-failure",
      settleDraft: null,
    });

    expect(
      await runNewSessionRouteSubmission({ authority, create, navigate, onAuthorityChange }),
    ).toBe(true);
    expect(creates).toBe(1);
    expect(settlements).toBe(1);
    expect(navigationAttempts).toBe(2);
    expect(authority).toBeNull();
  });

  test("with nothing changed since Send, the chat opens before the draft settles", async () => {
    let authority: CreatedSessionRouteAuthority | null = null;
    const order: string[] = [];
    let finishSettlement!: (settled: boolean) => void;
    const create = async () => {
      order.push("create");
      return {
        sessionId: "opened-first",
        settleDraft: () => {
          order.push("settle");
          return new Promise<boolean>((resolve) => (finishSettlement = resolve));
        },
        settlesAfterOpening: () => true,
      };
    };
    const navigate = async (sessionId: string) => {
      order.push(`navigate:${sessionId}`);
    };
    const onAuthorityChange = (next: CreatedSessionRouteAuthority | null) => {
      authority = next;
    };
    expect(
      await runNewSessionRouteSubmission({ authority, create, navigate, onAuthorityChange }),
    ).toBe(true);
    // Opening never waited on the settlement read.
    expect(order).toEqual(["create", "navigate:opened-first", "settle"]);
    expect(authority).toBeNull();
    finishSettlement(false);
  });

  test("a failed opening keeps the created chat for a retry that opens it, not another create", async () => {
    let authority: CreatedSessionRouteAuthority | null = null;
    let creates = 0;
    let navigations = 0;
    const create = async () => {
      creates += 1;
      return {
        sessionId: "created-once",
        settleDraft: async () => true,
        settlesAfterOpening: () => true,
      };
    };
    const navigate = async () => {
      navigations += 1;
      if (navigations === 1) throw new Error("router unavailable");
    };
    const onAuthorityChange = (next: CreatedSessionRouteAuthority | null) => {
      authority = next;
    };
    await expect(
      runNewSessionRouteSubmission({ authority, create, navigate, onAuthorityChange }),
    ).rejects.toThrow("router unavailable");
    expect((authority as CreatedSessionRouteAuthority | null)?.sessionId).toBe("created-once");
    expect(
      await runNewSessionRouteSubmission({ authority, create, navigate, onAuthorityChange }),
    ).toBe(true);
    expect(creates).toBe(1);
    expect(navigations).toBe(2);
    expect(authority).toBeNull();
  });
});
