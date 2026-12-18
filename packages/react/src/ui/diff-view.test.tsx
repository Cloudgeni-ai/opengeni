import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";

import {
  DiffView,
  buildDiffRows,
  diffLines,
  diffStats,
  diffWords,
  failedLoadParts,
} from "./diff-view";
import { RevisionHistory, previousContent, type Revision } from "./revision-history";

const BEFORE =
  "## How we work\n\n- Production changes need a second reviewer.\n- Prefer small PRs.";
const AFTER = `${BEFORE}\n- Always open pull requests as drafts.`;

describe("diffLines", () => {
  test("marks an appended rule as the only added line", () => {
    const lines = diffLines(BEFORE, AFTER);
    expect(lines.filter((line) => line.kind !== "context")).toEqual([
      { kind: "added", text: "- Always open pull requests as drafts." },
    ]);
    expect(diffStats(lines)).toEqual({ added: 1, removed: 0 });
  });

  test("puts removed lines before added ones in a changed block", () => {
    const lines = diffLines("a\nold one\nold two\nz", "a\nnew one\nz");
    expect(lines).toEqual([
      { kind: "context", text: "a" },
      { kind: "removed", text: "old one" },
      { kind: "removed", text: "old two" },
      { kind: "added", text: "new one" },
      { kind: "context", text: "z" },
    ]);
  });

  test("everything is added when there was nothing before", () => {
    expect(diffLines("", "one\ntwo")).toEqual([
      { kind: "added", text: "one" },
      { kind: "added", text: "two" },
    ]);
  });
});

describe("diffWords", () => {
  test("reconstructs both sides and groups a multi-word change", () => {
    const before = "Backups replicate to eu-west-1.";
    const after = "Backups replicate to eu-central-1 since the 1 Sep storage migration.";
    const segments = diffWords(before, after);
    const side = (drop: "added" | "removed") =>
      segments
        .filter((segment) => segment.kind !== drop)
        .map((segment) => segment.text)
        .join("");
    expect(side("added")).toBe(before);
    expect(side("removed")).toBe(after);
    expect(segments.find((segment) => segment.kind === "added")?.text).toBe(
      "eu-central-1 since the 1 Sep storage migration",
    );
    expect(segments.find((segment) => segment.kind === "removed")?.text).toBe("eu-west-1");
  });
});

describe("buildDiffRows", () => {
  const long = Array.from({ length: 20 }, (_, index) => `line ${index + 1}`);
  const changed = long.map((line, index) => (index === 10 ? "line eleven" : line));

  test("keeps three lines around a change and collapses the rest", () => {
    const rows = buildDiffRows(diffLines(long.join("\n"), changed.join("\n")));
    const collapsed = rows.filter((row) => row.type === "collapsed");
    expect(collapsed).toHaveLength(2);
    expect(collapsed[0]?.type === "collapsed" && collapsed[0].lines).toHaveLength(7);
    expect(collapsed[1]?.type === "collapsed" && collapsed[1].lines).toHaveLength(6);
    const shown = rows.filter((row) => row.type === "line");
    // 3 before + removed + added + 3 after.
    expect(shown).toHaveLength(8);
  });

  test("shows everything with an infinite context", () => {
    const rows = buildDiffRows(diffLines(long.join("\n"), changed.join("\n")), Infinity);
    expect(rows.every((row) => row.type === "line")).toBe(true);
  });

  test("pairs one removed and one added line with word highlights", () => {
    const rows = buildDiffRows(diffLines("keep\nwait 30 minutes", "keep\nwait 60 minutes"));
    const removed = rows.find((row) => row.type === "line" && row.line.kind === "removed");
    expect(removed?.type === "line" && removed.words).toEqual([
      { kind: "same", text: "wait " },
      { kind: "removed", text: "30" },
      { kind: "same", text: " minutes" },
    ]);
  });
});

describe("DiffView", () => {
  test("labels changes for screen readers, not only with colour", () => {
    const html = renderToStaticMarkup(
      <DiffView before={BEFORE} after={AFTER} title="Instructions" />,
    );
    expect(html).toContain("Added: ");
    expect(html).toContain("Always open pull requests as drafts.");
    // Markdown reads as text: no "##" or "- " markers.
    expect(html).not.toContain("## How we work");
    expect(html).toContain("How we work");
  });

  test("says so when nothing changed", () => {
    const html = renderToStaticMarkup(<DiffView before={BEFORE} after={BEFORE} />);
    expect(html).toContain("No changes. This version matches the one before it.");
  });

  test("a failed load says what to do, with the reference behind Technical details", () => {
    const cause = Object.assign(
      new Error("Opengeni API 500: internal error Reference: req_diff_1."),
      { status: 500 },
    );
    const html = renderToStaticMarkup(
      <DiffView error={{ message: "Couldn't load the changes.", cause }} />,
    );
    expect(html).toContain("Couldn&#x27;t load the changes.");
    expect(html).toContain("Opengeni couldn&#x27;t finish the request. Try again in a moment.");
    expect(html).toContain("Technical details");
    expect(html).toContain("req_diff_1");
    expect(html).not.toContain("Opengeni API 500");
    const neutral = renderToStaticMarkup(
      <DiffView
        error={{
          message: "Couldn't load the changes.",
          cause: Object.assign(new Error("API 500: internal error Reference: req_diff_2."), {
            status: 500,
          }),
        }}
      />,
    );
    expect(neutral).toContain("Technical details");
    expect(neutral).toContain("req_diff_2");
    expect(neutral).not.toContain("API 500: internal error");
  });
});

describe("DiffView rows", () => {
  test("a large change draws one page of rows, with the rest behind Show more", () => {
    const after = Array.from({ length: 1000 }, (_, index) => `row ${index + 1}`).join("\n");
    const html = renderToStaticMarkup(<DiffView before="" after={after} format="code" bare />);
    expect(html.match(/Added: /g)?.length).toBe(400);
    expect(html).toContain("row 400");
    expect(html).not.toContain("row 401");
    // The counts still cover the whole change.
    expect(html).toContain("+1000");
    expect(html).toContain("Show more · 600\u00a0lines left");
    const oneLeft = renderToStaticMarkup(
      <DiffView before="" after={`${after}\nrow 1001`} format="code" bare />,
    );
    expect(oneLeft).toContain("Show more · 601\u00a0lines left");
    const single = renderToStaticMarkup(
      <DiffView before="" after={after.split("\n").slice(0, 401).join("\n")} format="code" bare />,
    );
    expect(single).toContain("Show more · 1 line left");
  });

  test("plain text drops unchanged blank lines but keeps and counts changed ones", () => {
    const html = renderToStaticMarkup(
      <DiffView
        before={"First line.\n\nSecond line."}
        after={"First line.\n\nSecond line.\n\nThird line."}
        format="text"
        bare
      />,
    );
    // The blank line between the unchanged lines isn't a row; the added one is.
    expect(html.match(/Added: /g)?.length).toBe(2);
    expect(html.match(/blank line/g)?.length).toBe(1);
    expect(html).toContain("+2");
  });

  test("a change that only adds or removes blank lines is shown, not 'No changes'", () => {
    const html = renderToStaticMarkup(
      <DiffView before={"One.\nTwo."} after={"One.\n\nTwo."} format="markdown" bare />,
    );
    expect(html).not.toContain("No changes");
    expect(html.match(/Added: /g)?.length).toBe(1);
    expect(html).toContain("blank line");
    const removed = renderToStaticMarkup(
      <DiffView before={"One.\n\nTwo."} after={"One.\nTwo."} format="markdown" bare />,
    );
    expect(removed).not.toContain("No changes");
    expect(removed.match(/Removed: /g)?.length).toBe(1);
  });

  test("flowing prose, which has no rows for blank lines, still says nothing changed", () => {
    const html = renderToStaticMarkup(
      <DiffView
        before={"One.\nTwo."}
        after={"One.\n\nTwo."}
        variant="prose"
        emptyMessage="The text doesn't change."
        bare
      />,
    );
    expect(html).toContain("The text doesn&#x27;t change.");
  });

  test("markdown shows lines inside a fence as written, indentation and markers included", () => {
    const before = [
      "Example:",
      "```yaml",
      "jobs:",
      "  - name: build",
      "    steps:",
      "      - name: verify",
      "```",
    ].join("\n");
    const after = [
      "Example:",
      "```yaml",
      "jobs:",
      "  - name: build",
      "    steps: []",
      "  - name: verify",
      "    timeout: 5",
      "```",
    ].join("\n");
    const html = renderToStaticMarkup(
      <DiffView before={before} after={after} format="markdown" context={Infinity} bare />,
    );
    // The removed and added `name: verify` lines keep their different indents and dashes.
    expect(html).toContain("      - name: verify");
    expect(html).toContain("  - name: verify");
    expect(html).toContain("```yaml");
    // Prose outside the fence still reads as text.
    expect(html).not.toContain('font-og-mono text-xs leading-5">Example:');
  });

  test("a change markdown would render the same, like a heading's level, shows as written", () => {
    const html = renderToStaticMarkup(
      <DiffView before={"## Rules\nKeep it short."} after={"### Rules\nKeep it short."} bare />,
    );
    expect(html).toContain("Removed: </span>## Rules");
    // The added line reads "### Rules", the extra # highlighted.
    expect(html).toMatch(/Added: <\/span>##<ins[^>]*>#<\/ins> Rules/u);
  });

  test("a nested bullet keeps its indent", () => {
    const html = renderToStaticMarkup(
      <DiffView before={"- One"} after={"- One\n  - Under one"} format="markdown" bare />,
    );
    expect(html).toContain("margin-left:2ch");
    expect(html).toContain("Under one");
  });

  test("a fence with a language inside an open block is content, not its end", () => {
    const before = ["````md", "```bash", "  - one", "```", "````"].join("\n");
    const after = ["````md", "```bash", "    - one", "```", "````"].join("\n");
    const html = renderToStaticMarkup(
      <DiffView before={before} after={after} format="markdown" context={Infinity} bare />,
    );
    // Still inside the four-backtick block: the bullets show as written, the indent highlighted.
    expect(html).toMatch(
      /font-og-mono[^"]*"><span class="sr-only">Removed: <\/span><del[^>]*> {2}<\/del>- one/u,
    );
    expect(html).toMatch(
      /font-og-mono[^"]*"><span class="sr-only">Added: <\/span><ins[^>]*> {4}<\/ins>- one/u,
    );
  });

  test("a block indented in a list item closes, and what follows reads as markdown", () => {
    const lines = (last: string) =>
      ["- Step one:", "    ```bash", "    ls", "    ```", "- Step two", "# Heading", last].join(
        "\n",
      );
    const html = renderToStaticMarkup(
      <DiffView
        before={lines("Old text")}
        after={lines("New text")}
        format="markdown"
        context={Infinity}
        bare
      />,
    );
    // The heading after the block renders as a heading, not as raw "# Heading".
    expect(html).not.toContain("# Heading");
    expect(html).toMatch(/font-semibold[^"]*">Heading/u);
    // The changed line is prose, not mono.
    expect(html).not.toMatch(
      /font-og-mono text-xs leading-5[^"]*"><span class="sr-only">Removed: /u,
    );
  });

  test("a fence marked with ␍ (a CRLF line in a mixed file) still closes its block", () => {
    const lines = (last: string) =>
      [
        "Intro\u240d\u240a",
        "```bash\u240d\u240a",
        "ls\u240d",
        "```\u240d\u240a",
        "# After\u240d\u240a",
        last,
      ].join("\n");
    const html = renderToStaticMarkup(
      <DiffView
        before={lines("Old")}
        after={lines("New")}
        format="markdown"
        context={Infinity}
        bare
      />,
    );
    expect(html).not.toContain("# After");
    expect(html).toMatch(/font-semibold[^"]*">After/u);
  });

  test("code keeps its blank lines", () => {
    const html = renderToStaticMarkup(
      <DiffView before="" after={"a = 1\n\nb = 2"} format="code" bare />,
    );
    expect(html.match(/Added: /g)?.length).toBe(3);
  });

  test("markdown keeps ** as written, in prose, inline code and fenced code", () => {
    const html = renderToStaticMarkup(
      <DiffView
        before={"Keep it short."}
        after={"Keep **it** short.\nUse `f(**kwargs)`.\n```\nrm -rf build/**\n```"}
        bare
      />,
    );
    expect(html).toContain("**it**");
    expect(html).toContain("f(**kwargs)");
    expect(html).toContain("build/**");
  });

  test("code keeps its ** as written", () => {
    const html = renderToStaticMarkup(
      <DiffView before="" after={"x = 2 ** 8"} format="code" bare />,
    );
    expect(html).toContain("2 ** 8");
  });
});

describe("failedLoadParts", () => {
  test("replaces a raw API error string passed as the detail", () => {
    const parts = failedLoadParts({
      detail: "Opengeni API 404: knowledge entry not found Reference: req_404.",
    });
    expect(parts.detail).toBe("It may have been removed. Reload the page and try again.");
    expect(parts.details).toContainEqual({ label: "Status", value: "HTTP 404" });
    expect(parts.details).toContainEqual({
      label: "Reference",
      value: "req_404",
      copyable: true,
    });
  });

  test("keeps a detail the caller wrote", () => {
    expect(failedLoadParts({ detail: "Check your connection and try again." })).toEqual({
      detail: "Check your connection and try again.",
      details: [],
    });
  });
});

describe("RevisionHistory", () => {
  const revisions: Revision[] = [
    {
      id: "2",
      author: "Bendik Hansen",
      createdLabel: "3 days ago",
      summary: "Added: Prefer small PRs.",
      content: BEFORE,
    },
    {
      id: "1",
      author: "Maria Chen",
      createdLabel: "18 Sep",
      summary: "Created the instructions",
      content: "## How we work",
    },
  ];

  test("each version is compared with the one saved before it", () => {
    expect(previousContent(revisions, 0)).toBe("## How we work");
    expect(previousContent(revisions, 1)).toBe("");
  });

  test("the newest is current; older versions offer Restore", () => {
    const html = renderToStaticMarkup(
      <RevisionHistory revisions={revisions} onRestore={() => undefined} />,
    );
    expect(html).toContain("Current");
    expect(html).toContain("Restore this version: Created the instructions");
    expect(html).not.toContain("Restore this version: Added: Prefer small PRs.");
  });

  test("the first version reads as its text, not every line marked as added", () => {
    const first: Revision[] = [
      {
        id: "1",
        author: "You",
        createdLabel: "6 days ago",
        summary: "Created",
        content: "Memory of the agent Meeting preparation.",
      },
    ];
    const html = renderToStaticMarkup(
      <RevisionHistory revisions={first} onRestore={() => undefined} format="text" />,
    );
    expect(html).toContain("Memory of the agent Meeting preparation.");
    expect(html).not.toContain("Added: ");
    expect(html).toContain('aria-label="Text of: Created"');
  });

  test("a later version still shows what changed", () => {
    const html = renderToStaticMarkup(
      <RevisionHistory revisions={revisions} onRestore={() => undefined} />,
    );
    expect(html).toContain("Added: ");
  });

  test("explains when restoring isn't allowed", () => {
    const html = renderToStaticMarkup(
      <RevisionHistory
        revisions={revisions}
        onRestore={() => undefined}
        restoreDisabledReason="Only workspace admins can restore instructions."
      />,
    );
    expect(html).toContain("Only workspace admins can restore instructions.");
    // Still focusable so the reason can be read: aria-disabled plus a described-by reason.
    expect(html).toMatch(
      /<button[^>]*aria-label="Restore this version[^"]*"[^>]*aria-disabled="true"[^>]*aria-describedby="[^"]+"/,
    );
    expect(html).not.toMatch(/<button[^>]*disabled=""[^>]*aria-label="Restore this version/);
  });
});
