import { describe, expect, mock, test } from "bun:test";
import type { SessionLinkWithStatus, SessionPullRequestDetail } from "@opengeni/sdk";
import { flush, registerDom, renderComponent } from "./render-hook";
import { dropdownMenuStub } from "./dropdown-menu-stub";

registerDom();
mock.module("../src/ui/dropdown-menu", dropdownMenuStub);

const { act } = await import("react");
const { PullRequestView, pullRequestLinkFromLinks, safeHref } =
  await import("../src/app/components/session/pull-request-panel");
const { configureContentHosting, setImageProxyAvailable } =
  await import("../src/lib/content-hosting");

const LINK = {
  id: "pr-1",
  url: "https://github.com/acme/api/pull/7",
  provider: "github",
  kind: "pull_request",
  ref: "acme/api#7",
  title: "Faster diffs",
  status: null,
} as unknown as SessionLinkWithStatus;

function detail(state: SessionPullRequestDetail["state"]): SessionPullRequestDetail {
  return {
    url: LINK.url,
    owner: "acme",
    repo: "api",
    number: 7,
    title: "Faster diffs",
    state,
    author: { login: "ada", avatarUrl: null },
    base: "main",
    head: "fast",
    createdAt: null,
    mergedAt: null,
    body: "Why",
    additions: 1,
    deletions: 1,
    changedFiles: 1,
    commitCount: 1,
    commentCount: 0,
    mergeable: true,
    checks: "passing",
    review: null,
    files: [],
    filesTruncated: false,
    commits: [],
    comments: [],
    checkRuns: [],
  } as SessionPullRequestDetail;
}

async function click(element: Element | null) {
  expect(element).not.toBeNull();
  await act(async () => {
    element!.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
  });
  await flush();
}

describe("the PR tab", () => {
  test("Merge shows only for an open pull request the viewer may ask about, and only asks", async () => {
    let asked = 0;
    const onMerge = async () => {
      asked += 1;
    };
    for (const state of ["draft", "merged", "closed"] as const) {
      const rendered = await renderComponent(
        <PullRequestView
          link={LINK}
          state={{ status: "ready", detail: detail(state) }}
          onMerge={onMerge}
        />,
      );
      expect(rendered.container.querySelector("[data-pr-merge]")).toBeNull();
      expect(rendered.container.querySelector("[data-pr-github]")).not.toBeNull();
      await rendered.unmount();
    }
    const noAsk = await renderComponent(
      <PullRequestView link={LINK} state={{ status: "ready", detail: detail("open") }} />,
    );
    expect(noAsk.container.querySelector("[data-pr-merge]")).toBeNull();
    await noAsk.unmount();

    const rendered = await renderComponent(
      <PullRequestView
        link={LINK}
        state={{ status: "ready", detail: detail("open") }}
        onMerge={onMerge}
      />,
    );
    await click(rendered.container.querySelector("[data-pr-merge]"));
    expect(asked).toBe(1);
    expect(rendered.container.querySelector("[data-pr-merge]")?.hasAttribute("disabled")).toBe(
      true,
    );
    await rendered.unmount();
  });

  test("views live in the one menu, with a way back to Changes", async () => {
    const rendered = await renderComponent(
      <PullRequestView link={LINK} state={{ status: "ready", detail: detail("open") }} />,
    );
    await click(rendered.container.querySelector('[data-pr-tab="description"]'));
    expect(rendered.container.textContent).toContain("Why");
    await click(rendered.container.querySelector("[data-pr-back]"));
    expect(rendered.container.querySelector("[data-pr-back]")).toBeNull();
    await rendered.unmount();
  });

  test("loading, error with retry, and unreadable", async () => {
    const loading = await renderComponent(
      <PullRequestView link={LINK} state={{ status: "loading", detail: null }} />,
    );
    expect(loading.container.textContent).toContain("Loading");
    await loading.unmount();
    let retries = 0;
    const failed = await renderComponent(
      <PullRequestView
        link={LINK}
        state={{ status: "error", detail: null }}
        onRetry={() => {
          retries += 1;
        }}
      />,
    );
    await click(failed.container.querySelector("[data-pr-retry]"));
    expect(retries).toBe(1);
    await failed.unmount();
    const unreadable = await renderComponent(
      <PullRequestView link={LINK} state={{ status: "ready", detail: null }} />,
    );
    expect(unreadable.container.textContent).toContain("Can't read this pull request here.");
    await unreadable.unmount();
  });

  test("only GitHub pull requests get the tab", () => {
    const gitlab = { ...LINK, id: "mr", provider: "other" } as SessionLinkWithStatus;
    expect(pullRequestLinkFromLinks([gitlab])).toBeNull();
    expect(pullRequestLinkFromLinks([gitlab, LINK])?.id).toBe("pr-1");
  });

  test("an unreadable pull request can still be unlinked; unread files are never 'none'", async () => {
    let removed = 0;
    const unreadable = await renderComponent(
      <PullRequestView
        link={LINK}
        state={{ status: "ready", detail: null }}
        onRemove={() => {
          removed += 1;
        }}
      />,
    );
    await click(unreadable.container.querySelector("[data-pr-remove]"));
    expect(removed).toBe(1);
    await unreadable.unmount();
    const unread = await renderComponent(
      <PullRequestView
        link={LINK}
        state={{ status: "ready", detail: { ...detail("open"), changedFiles: 4 } }}
      />,
    );
    expect(unread.container.textContent).toContain("Files couldn't be read here.");
    expect(unread.container.textContent).not.toContain("No file changes.");
    await unread.unmount();
  });

  test("participant avatars follow the page's image policy and fall back to the initial or name", async () => {
    const avatar = "https://avatars.githubusercontent.com/u/1?v=4";
    const withPeople: SessionPullRequestDetail = {
      ...detail("open"),
      author: { login: "ada", avatarUrl: avatar },
      comments: [
        {
          id: "c1",
          kind: "comment",
          author: { login: "grace", avatarUrl: avatar },
          body: "Looks good",
          reviewState: null,
          createdAt: null,
          url: null,
        },
      ],
    };
    const images = (container: Element) =>
      Array.from(container.querySelectorAll("img")).map((img) => img.getAttribute("src"));
    const showDiscussion = async (container: Element) => {
      await click(container.querySelector('[data-pr-tab="discussion"]'));
    };
    try {
      // Fetching on: the browser loads GitHub's avatars itself.
      const shown = await renderComponent(
        <PullRequestView link={LINK} state={{ status: "ready", detail: withPeople }} />,
      );
      // The header shows the author and the people in the discussion.
      expect(images(shown.container)).toEqual([avatar, avatar]);
      await showDiscussion(shown.container);
      expect(images(shown.container)).toEqual([avatar, avatar, avatar]);
      await shown.unmount();

      // Fetching off on a page without a proxy: nothing is requested from GitHub.
      setImageProxyAvailable(false);
      const blocked = await renderComponent(
        <PullRequestView link={LINK} state={{ status: "ready", detail: withPeople }} />,
      );
      expect(images(blocked.container)).toEqual([]);
      expect(blocked.container.textContent).toContain("ada");
      await showDiscussion(blocked.container);
      expect(images(blocked.container)).toEqual([]);
      expect(blocked.container.textContent).toContain("grace");
      await blocked.unmount();

      // Behind a proxy, avatars go through it.
      configureContentHosting({
        imageProxy: { url: "https://app.example.com/v1/image-proxy", directOrigins: [] },
      });
      const proxied = await renderComponent(
        <PullRequestView link={LINK} state={{ status: "ready", detail: withPeople }} />,
      );
      const viaProxy = `https://app.example.com/v1/image-proxy?url=${encodeURIComponent(avatar)}`;
      expect(images(proxied.container)).toEqual([viaProxy, viaProxy]);
      // An avatar that fails to load gives way to the initial.
      const img = proxied.container.querySelector("img")!;
      await act(async () => {
        img.dispatchEvent(new Event("error"));
      });
      expect(images(proxied.container)).toEqual([viaProxy]);
      await proxied.unmount();
    } finally {
      configureContentHosting({});
    }
  });

  test("only http(s) links leave the panel", () => {
    expect(safeHref("https://ci.example.com/run/1")).toBe("https://ci.example.com/run/1");
    expect(safeHref("http://ci.example.com/")).toBe("http://ci.example.com/");
    expect(safeHref("javascript:alert(1)")).toBeUndefined();
    expect(safeHref("data:text/html,hi")).toBeUndefined();
    expect(safeHref("not a url")).toBeUndefined();
    expect(safeHref(null)).toBeUndefined();
  });
});
