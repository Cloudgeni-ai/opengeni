import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";

import type { InboxItem, InboxNotice, ListInboxResponse } from "@opengeni/sdk";

import { AccountStore } from "../src/main/accounts";
import { autostartDesktopEntry } from "../src/main/linux-integration";
import {
  bannerText,
  diffInbox,
  inboxItemPath,
  notificationPlan,
  plainText,
} from "../src/main/inbox-model";
import { localFile, localPageUrl } from "../src/main/local-pages";
import { nativeSignInUrl, parseSignInCallback, pkcePair } from "../src/main/pkce";
import { newestReleaseTag, resolveUpdateFeedUrl } from "../src/main/update-feed";
import { createHash } from "node:crypto";

const cipher = {
  available: () => true,
  encrypt: (plain: string) => Buffer.from(`sealed:${plain}`),
  decrypt: (sealed: Buffer) => sealed.toString().replace(/^sealed:/u, ""),
};

describe("account store", () => {
  test("keeps several accounts, one credential each, and reads them back", () => {
    const directory = mkdtempSync(join(tmpdir(), "og-desktop-"));
    const store = new AccountStore(directory, cipher);
    const first = store.upsert(
      { baseUrl: "https://App.Example.com/", subjectId: "u1", email: "a@x.io", workspaceId: "w1" },
      "ogapp_one",
    );
    const second = store.upsert(
      { baseUrl: "https://other.example", subjectId: "u2", email: "b@x.io", workspaceId: null },
      "ogapp_two",
    );
    expect(first.baseUrl).toBe("https://app.example.com");
    expect(store.active()?.id).toBe(second.id);
    expect(store.token(first.id)).toBe("ogapp_one");
    expect(readFileSync(join(directory, "accounts.json"), "utf8")).not.toContain("ogapp_");

    const reopened = new AccountStore(directory, cipher);
    expect(reopened.snapshot().accounts.map((account) => account.email)).toEqual([
      "a@x.io",
      "b@x.io",
    ]);
    expect(reopened.token(second.id)).toBe("ogapp_two");
  });

  test("the same person on the same server signs in again as the same account", () => {
    const store = new AccountStore(mkdtempSync(join(tmpdir(), "og-desktop-")), cipher);
    const first = store.upsert(
      { baseUrl: "https://app.example.com", subjectId: "u1", email: "a@x.io", workspaceId: "w1" },
      "old",
    );
    store.update(first.id, { signedOut: true, lastPath: "/workspaces/w1/sessions/s1" });
    const again = store.upsert(
      { baseUrl: "https://app.example.com", subjectId: "u1", email: "a@x.io", workspaceId: null },
      "new",
    );
    expect(again.id).toBe(first.id);
    expect(again.signedOut).toBeUndefined();
    expect(again.workspaceId).toBe("w1");
    expect(again.lastPath).toBe("/workspaces/w1/sessions/s1");
    expect(store.token(first.id)).toBe("new");
    expect(store.snapshot().accounts).toHaveLength(1);
  });

  test("removing the active account moves to the next and forgets its credential", () => {
    const store = new AccountStore(mkdtempSync(join(tmpdir(), "og-desktop-")), cipher);
    const first = store.upsert(
      { baseUrl: "https://a.example", subjectId: "u1", email: "a@x.io", workspaceId: null },
      "one",
    );
    const second = store.upsert(
      { baseUrl: "https://b.example", subjectId: "u2", email: "b@x.io", workspaceId: null },
      "two",
    );
    store.remove(second.id);
    expect(store.active()?.id).toBe(first.id);
    expect(store.token(second.id)).toBeNull();
  });

  test("refuses to keep a credential without secure storage", () => {
    const store = new AccountStore(mkdtempSync(join(tmpdir(), "og-desktop-")), {
      ...cipher,
      available: () => false,
    });
    expect(() =>
      store.upsert(
        { baseUrl: "https://a.example", subjectId: "u", email: "e", workspaceId: null },
        "t",
      ),
    ).toThrow(/secure storage/u);
  });
});

describe("native sign-in", () => {
  test("PKCE challenge is the S256 of the verifier", () => {
    const { verifier, challenge } = pkcePair();
    expect(verifier.length).toBeGreaterThanOrEqual(43);
    expect(challenge).toBe(createHash("sha256").update(verifier).digest("base64url"));
  });

  test("builds the server's sign-in page address", () => {
    const url = new URL(
      nativeSignInUrl({
        baseUrl: "https://app.example.com",
        redirectUri: "opengeni://auth/callback",
        challenge: "c",
        state: "s",
        platform: "macos",
        deviceName: "  Studio  ",
      }),
    );
    expect(url.pathname).toBe("/native-sign-in");
    expect(Object.fromEntries(url.searchParams)).toEqual({
      redirect_uri: "opengeni://auth/callback",
      code_challenge: "c",
      state: "s",
      platform: "macos",
      device_name: "Studio",
    });
  });

  test("reads the callback, and ignores other app links", () => {
    const redirect = "opengeni://auth/callback";
    expect(parseSignInCallback("opengeni://auth/callback?code=abc&state=s1", redirect)).toEqual({
      kind: "code",
      code: "abc",
      state: "s1",
    });
    expect(
      parseSignInCallback("opengeni://auth/callback?error=access_denied&state=s1", redirect),
    ).toEqual({
      kind: "error",
      state: "s1",
      error: "access_denied",
    });
    expect(parseSignInCallback("opengeni://open?url=https%3A%2F%2Fa.example", redirect)).toBeNull();
  });
});

describe("Linux autostart", () => {
  test("opens the app without a window at login", () => {
    expect(autostartDesktopEntry("Opengeni", "/opt/Opengeni/opengeni")).toContain(
      "Exec=/opt/Opengeni/opengeni --hidden",
    );
    expect(autostartDesktopEntry("Opengeni", "/home/user/My Apps/Opengeni.AppImage")).toContain(
      'Exec="/home/user/My Apps/Opengeni.AppImage" --hidden',
    );
  });
});

function item(overrides: Partial<InboxItem>): InboxItem {
  return {
    id: "i1",
    workspaceId: "w1",
    sessionId: "s1",
    sessionTitle: "Fix the build",
    kind: "question",
    sourceKey: "q1",
    title: "Which branch?",
    subtitle: "",
    body: "Pick **one**",
    facts: [],
    link: null,
    eventSequence: 42,
    choices: [],
    urgency: "normal",
    status: "open",
    unread: true,
    snoozedUntil: null,
    createdAt: "2026-10-14T10:00:00Z",
    updatedAt: "2026-10-14T10:00:00Z",
    resolvedAt: null,
    sender: null,
    sessionAvailable: true,
    ...overrides,
  };
}

function inbox(items: InboxItem[]): ListInboxResponse {
  return { items, needsYouCount: items.length, unreadCount: items.length };
}

describe("inbox notifications", () => {
  test("the first reading only records; later readings announce new and changed items", () => {
    const first = diffInbox(null, inbox([item({})]), Date.now());
    expect(first.announce).toEqual([]);
    const second = diffInbox(
      first.seen,
      inbox([item({}), item({ id: "i2", kind: "approval", title: "Run rm?" })]),
      Date.now(),
    );
    expect(second.announce.map((entry) => entry.id)).toEqual(["i2"]);
    const changed = diffInbox(
      second.seen,
      inbox([item({ updatedAt: "2026-10-14T11:00:00Z" })]),
      Date.now(),
    );
    expect(changed.announce.map((entry) => entry.id)).toEqual(["i1"]);
    expect(changed.retract).toEqual(["i2"]);
  });

  test("read, snoozed and closed items stay quiet", () => {
    const now = Date.parse("2026-10-14T10:30:00Z");
    const diff = diffInbox(
      new Map(),
      inbox([
        item({ id: "read", unread: false }),
        item({ id: "snoozed", snoozedUntil: "2026-10-14T12:00:00Z" }),
        item({ id: "done", status: "resolved" }),
      ]),
      now,
    );
    expect(diff.announce).toEqual([]);
    expect([...diff.seen.keys()]).toEqual(["read", "snoozed"]);
  });

  test("plans one-tap answers like the inbox", () => {
    const labels = (approval: Partial<InboxItem>, options?: { approvable: boolean }) =>
      notificationPlan(item({ kind: "approval", ...approval }), null, options).buttons.map(
        (button) => button.label,
      );
    expect(labels({}, { approvable: true })).toEqual(["Approve", "Deny"]);
    // Until it is known to reach nobody, an approval opens instead.
    expect(labels({})).toEqual(["Open session", "Deny"]);
    expect(labels({ serverQuestion: { kind: "form" } } as Partial<InboxItem>)).toEqual([
      "Approve",
      "Deny",
    ]);
    const choice = notificationPlan(
      item({ choices: [{ id: "main", label: "main" }] }),
      "a@x.io · app",
    );
    expect(choice.buttons).toEqual([
      { label: "main", action: { kind: "choose", choiceId: "main", label: "main" } },
    ]);
    expect(choice.subtitle).toBe("Fix the build · a@x.io · app");
    expect(notificationPlan(item({}), null).reply).toBe(true);
    expect(notificationPlan(item({ kind: "notification" }), null).buttons).toEqual([]);
  });

  test("keeps the banner's context where the platform has no subtitle", () => {
    const plan = notificationPlan(item({}), "a@x.io · app");
    expect(bannerText(plan, "darwin")).toEqual({ subtitle: plan.subtitle, body: plan.body });
    expect(bannerText(plan, "win32")).toEqual({ body: `${plan.subtitle}\n${plan.body}` });
    expect(bannerText({ ...plan, subtitle: "" }, "linux")).toEqual({ body: plan.body });
    expect(bannerText({ ...plan, body: "" }, "win32")).toEqual({ body: plan.subtitle });
  });

  test("opens the session at the item's moment", () => {
    expect(inboxItemPath(item({}))).toBe("/workspaces/w1/sessions/s1?at=42");
    expect(inboxItemPath(item({ sessionAvailable: false }))).toBe("/workspaces/w1/inbox");
    const paths = {
      home: (w: string) => `/app/${w}`,
      session: (w: string, s: string, at?: number | null) =>
        `/app/${w}/chat/${s}${at ? `?moment=${at}` : ""}`,
      inbox: (w: string) => `/app/${w}/notifications`,
      match: () => null,
    };
    expect(inboxItemPath(item({}), paths)).toBe("/app/w1/chat/s1?moment=42");
    expect(inboxItemPath(item({ sessionAvailable: false }), paths)).toBe("/app/w1/notifications");
  });

  test("announces a notice about something other than a chat and opens its page", () => {
    const notice: InboxNotice = {
      ...item({}),
      id: "n1",
      sessionId: null,
      sessionTitle: null,
      kind: "notification",
      title: "Sign in to Claude again",
      subtitle: "person@example.test",
      link: {
        url: "https://console.example.test/workspaces/w1/organization?section=models&view=connect-org:claude_subscription&account=org:claude:c1",
        label: "Sign in again",
      },
      eventSequence: null,
      sessionAvailable: false,
    };
    const first = diffInbox(null, { ...inbox([]), notices: [] }, Date.now());
    const second = diffInbox(first.seen, { ...inbox([]), notices: [notice] }, Date.now());
    expect(second.announce.map((entry) => entry.id)).toEqual(["n1"]);
    expect(notificationPlan(notice, null).subtitle).toBe("person@example.test");
    expect(inboxItemPath(notice)).toBe(
      "/workspaces/w1/organization?section=models&view=connect-org:claude_subscription&account=org:claude:c1",
    );
    expect(diffInbox(second.seen, inbox([]), Date.now()).retract).toEqual(["n1"]);
  });

  test("plain text for the banner", () => {
    expect(plainText("Use **this** [link](https://x) and `code`\n- one\n- two")).toBe(
      "Use this link and code\n• one\n• two",
    );
  });
});

describe("local pages", () => {
  test("serve only page files inside the pages directory", () => {
    // The host platform's paths, as the app uses them.
    const pages = join(sep, "app", "pages");
    expect(localFile(pages, localPageUrl("welcome.html"))).toBe(join(pages, "welcome.html"));
    expect(localFile(pages, "app://local/welcome.css?x=1")).toBe(join(pages, "welcome.css"));
    expect(localFile(pages, "app://local/../main.mjs")).toBeNull();
    expect(localFile(pages, "app://local/..%2Fsecrets.html")).toBeNull();
    expect(localFile(pages, "app://local/notes.txt")).toBeNull();
    expect(localFile(pages, "app://elsewhere/welcome.html")).toBeNull();
    expect(localFile(pages, "https://local/welcome.html")).toBeNull();
  });
});

describe("update feed", () => {
  test("picks the highest stable release tag with the prefix", () => {
    expect(
      newestReleaseTag(
        [
          "desktop-v0.9.0",
          "desktop-v0.10.0",
          "desktop-v1.0.0-beta.1",
          "agent-v9.0.0",
          "desktop-vx",
        ],
        "desktop-v",
      ),
    ).toBe("desktop-v0.10.0");
    expect(newestReleaseTag(["agent-v1.0.0"], "desktop-v")).toBeNull();
  });

  test("reads the newest release's files, or a fixed feed as is", async () => {
    const requested: string[] = [];
    const fakeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      requested.push(String(input));
      // Bounded: a lookup that never answers would stop every later check.
      expect(init?.signal).toBeInstanceOf(AbortSignal);
      return Response.json([
        { ref: "refs/tags/desktop-v0.1.0" },
        { ref: "refs/tags/desktop-v0.2.1" },
      ]);
    }) as typeof fetch;
    expect(
      await resolveUpdateFeedUrl(
        { githubRepository: "example/app", tagPrefix: "desktop-v" },
        fakeFetch,
      ),
    ).toBe("https://github.com/example/app/releases/download/desktop-v0.2.1");
    expect(requested).toEqual([
      "https://api.github.com/repos/example/app/git/matching-refs/tags/desktop-v",
    ]);
    expect(await resolveUpdateFeedUrl({ url: "https://updates.example.com/app" })).toBe(
      "https://updates.example.com/app",
    );
  });
});
