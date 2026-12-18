import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";

import {
  ActiveWorkMark,
  RailTrailingMetadata,
  SessionRowContent,
} from "@opengeni/react/app/components/rail/session-row-content";

const neutral = { kind: "neutral", count: 1, total: 1, label: "Idle" } as const;
const active = { kind: "active", count: 1, total: 1, label: "Running" } as const;
const activeWork = {
  kind: "active_work",
  count: 1,
  total: 1,
  label: "1 actively working",
} as const;

describe("RailTrailingMetadata", () => {
  test.each(["1 Aug", "12 Aug", "now", "30m", "3h"])(
    "keeps %s on one stable metadata line",
    (relativeTime) => {
      const markup = renderToStaticMarkup(
        <RailTrailingMetadata summary={neutral} relativeTime={relativeTime} />,
      );

      expect(markup).toContain("data-session-row-metadata");
      expect(markup).toContain("min-w-9 shrink-0 whitespace-nowrap");
      expect(markup).toContain(`>${relativeTime}</span>`);
      expect(markup).not.toContain("w-[4.375rem]");
    },
  );

  test("renders only status, automation, and date metadata that actually exists", () => {
    const markup = renderToStaticMarkup(
      <RailTrailingMetadata summary={active} automationWait="schedule" relativeTime="12 Aug" />,
    );

    expect(markup).toContain("On a schedule");
    expect(markup).toContain("Running");
    expect(markup).toContain(">12 Aug</span>");
  });

  test("a chat an event can wake says it is waiting for one", () => {
    const markup = renderToStaticMarkup(
      <RailTrailingMetadata summary={neutral} automationWait="event" />,
    );

    expect(markup).toContain('aria-label="Waiting for an event"');
    expect(markup).toContain('data-automation-wait="event"');
    expect(markup).not.toContain("On a schedule");
  });

  test("a held ⌘ shows the row's jump key in place of its time", () => {
    const markup = renderToStaticMarkup(
      <RailTrailingMetadata summary={active} relativeTime="12 Aug" jumpKey="⌘3" />,
    );

    expect(markup).toContain("data-session-row-jump-key");
    expect(markup).toContain(">⌘3</kbd>");
    expect(markup).not.toContain("12 Aug");
    expect(markup).toContain("Running");
  });

  test("runs the working spinner at 75% of its prior speed", () => {
    const markup = renderToStaticMarkup(<RailTrailingMetadata summary={active} />);

    expect(markup).toContain('style="animation-duration:1.333333s"');
    expect(markup).toContain("motion-reduce:animate-none");
  });

  test("a session parked until it wakes shows a still hourglass, not the working spinner", () => {
    const markup = renderToStaticMarkup(
      <RailTrailingMetadata
        summary={{ kind: "waiting", count: 1, total: 1, label: "1 waiting to resume" }}
      />,
    );

    expect(markup).toContain("lucide-hourglass");
    expect(markup).toContain('title="1 waiting to resume"');
    expect(markup).not.toContain("animate-og-tw-spin");
  });

  test("uses the dedicated teal token for unread chats and following up", () => {
    const unread = renderToStaticMarkup(
      <RailTrailingMetadata summary={{ kind: "unread", count: 1, total: 1, label: "1 unread" }} />,
    );
    const followingUp = renderToStaticMarkup(<RailTrailingMetadata summary={activeWork} />);

    expect(unread).toContain("bg-og-session-update");
    expect(unread).not.toContain("bg-og-accent");
    expect(followingUp).toContain("text-og-session-update");
    expect(followingUp).not.toContain("text-og-accent");
  });

  test.each([
    ["active", "text-og-fg-subtle"],
    ["queued", "text-og-fg-subtle"],
    ["needs_attention", "bg-og-status-waiting"],
    ["failed", "bg-og-status-failed"],
    ["send_failed", "text-og-status-failed"],
  ] as const)("keeps the existing %s marker color", (kind, color) => {
    const markup = renderToStaticMarkup(
      <RailTrailingMetadata summary={{ kind, count: 1, total: 1, label: kind }} />,
    );
    expect(markup).toContain(color);
    expect(markup).not.toContain("session-update");
  });

  test("defines the approved teal shades separately from neutral brand colors", async () => {
    const styles = await Bun.file(
      new URL("../../../../../packages/react/styles/index.css", import.meta.url),
    ).text();
    expect(styles).toContain("--color-og-session-update: light-dark(#0f766e, #5ad4c5)");
    expect(styles).toContain("--color-og-accent: var(--og-color-accent)");
  });

  test("reserves no trailing rail width when a row has no metadata", () => {
    expect(renderToStaticMarkup(<RailTrailingMetadata summary={neutral} />)).toBe("");
  });

  test("renders the approved two-cut active-work marker", () => {
    const markup = renderToStaticMarkup(<RailTrailingMetadata summary={activeWork} />);

    expect(markup).toContain("<mask");
    expect(markup).toContain('stroke-width="21"');
    expect(markup).toContain('d="M-8 43 C35 40 71 29 116 16"');
    expect(markup).toContain('d="M-8 86 C35 83 71 72 116 59"');
    expect(markup).not.toContain("repeating-linear-gradient");
  });

  test("scales the same active-work marker for action menus", () => {
    const markup = renderToStaticMarkup(<ActiveWorkMark className="size-4" />);

    expect(markup).toContain("size-4");
    expect(markup).toContain("text-og-session-update");
    expect(markup).toContain('d="M-8 43 C35 40 71 29 116 16"');
    expect(markup).toContain('d="M-8 86 C35 83 71 72 116 59"');
  });

  test("uses the shared active-work marker in both session action menus", async () => {
    const source = await Bun.file(
      new URL(
        "../../../../../packages/react/src/app/components/rail/session-list.tsx",
        import.meta.url,
      ),
    ).text();

    expect(source.match(/<ActiveWorkMark className="size-4" \/>/g)).toHaveLength(2);
    expect(source).not.toContain("CircleDashedIcon");
  });
});

describe("RailTrailingMetadata waiting duration", () => {
  test("shows how long a needs-you row has waited next to the marker", () => {
    const tenHoursAgo = new Date(Date.now() - 10 * 3_600_000).toISOString();
    const markup = renderToStaticMarkup(
      <RailTrailingMetadata
        summary={{
          kind: "needs_attention",
          count: 2,
          total: 3,
          label: "2 need you · 10h",
          attentionSince: tenHoursAgo,
        }}
        relativeTime="3h"
      />,
    );
    expect(markup).toContain("data-session-row-waiting");
    expect(markup).toContain(">10h</span>");
    expect(markup).toContain('title="2 need you · 10h"');
  });

  test("renders no waiting duration without a server timestamp", () => {
    const markup = renderToStaticMarkup(
      <RailTrailingMetadata
        summary={{ kind: "needs_attention", count: 1, total: 1, label: "1 needs you" }}
      />,
    );
    expect(markup).not.toContain("data-session-row-waiting");
  });
});

describe("SessionRowContent for a pinned sub-agent chat", () => {
  const row = (parentTitle?: string) =>
    renderToStaticMarkup(
      <SessionRowContent
        title="Fix flaky test"
        parentTitle={parentTitle}
        stateLabel="Idle"
        mobile={false}
        summary={neutral}
        relativeTime="3h"
      />,
    );

  test("says quietly which chat it belongs to, after its title", () => {
    const markup = row("Release lead");
    expect(markup).toContain('<span class="min-w-0 truncate">Fix flaky test</span>');
    expect(markup).toMatch(
      /data-session-row-parent="true" class="[^"]*text-og-fg-muted[^"]*">in Release lead</,
    );
    // The line fades at the column's edge like any title.
    expect(markup).toMatch(/data-session-row-title="true" class="flex min-w-0/);
  });

  test("other rows keep their plain title", () => {
    const markup = row();
    expect(markup).not.toContain("data-session-row-parent");
    expect(markup).toContain(
      '<span data-session-row-title="true" class="block min-w-0 overflow-hidden whitespace-nowrap">Fix flaky test</span>',
    );
  });
});
