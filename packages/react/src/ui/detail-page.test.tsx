import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";

import { DetailSection } from "./detail-sheet";
import {
  DetailAside,
  DetailAsideItem,
  DetailMeta,
  DetailPage,
  DetailPageBody,
  DetailPageHeader,
} from "./detail-page";

describe("DetailPage anatomy", () => {
  test("renders the back link, a focusable h1, chips, the joined meta line and tabs", () => {
    const html = renderToStaticMarkup(
      <DetailPage back={{ label: "Variable sets", onClick: () => {} }}>
        <DetailPageHeader
          title="AWS production"
          chips={<span data-chip="">Organization</span>}
          meta={["4 variables", null, "updated 3 days ago"]}
          actions={<button type="button">Add variable</button>}
          tabs={<nav data-tabs="" />}
        />
      </DetailPage>,
    );
    expect(html).toContain("Variable sets");
    expect(html).toMatch(/<h1 tabindex="-1"[^>]*>AWS production<\/h1>/);
    expect(html).toContain("data-chip");
    expect(html).toContain("data-tabs");
    // Two parts survive (null is dropped), so exactly one separator.
    expect(html.match(/·/g)?.length).toBe(1);
  });

  test("DetailMeta skips empty parts", () => {
    const html = renderToStaticMarkup(
      <DetailMeta>{["by Maja", "", false, "in Design"]}</DetailMeta>,
    );
    expect(html).toContain("by Maja");
    expect(html).toContain("in Design");
    expect(html.match(/·/g)?.length).toBe(1);
  });

  test("sections inside the body render as page sections, and the aside is labelled", () => {
    const html = renderToStaticMarkup(
      <DetailPage>
        <DetailPageBody
          aside={
            <DetailAside label="About AWS production">
              <DetailAsideItem label="Created by">Maja Berg</DetailAsideItem>
            </DetailAside>
          }
        >
          <DetailSection title="Variables">rows</DetailSection>
        </DetailPageBody>
      </DetailPage>,
    );
    expect(html).toContain("<h2 id=");
    expect(html).toContain('aria-label="About AWS production"');
    expect(html).toContain("Created by");
  });

  test("small icon actions can stay on the title's line at every width", () => {
    const header = (inlineActions: boolean) =>
      renderToStaticMarkup(
        <DetailPageHeader
          title="Settings"
          inlineActions={inlineActions}
          actions={<button type="button">Export</button>}
        />,
      );
    // By default the actions wrap under a narrow title; inline, they never do.
    const row = (html: string) => html.match(/<header[^>]*><div class="([^"]*)"/)?.[1] ?? "";
    expect(row(header(false))).toContain("flex-wrap");
    expect(row(header(true))).not.toContain("flex-wrap");
    expect(header(true)).not.toContain("basis-72");
  });

  test("with inline actions, the meta line runs under the title and the actions", () => {
    const html = renderToStaticMarkup(
      <DetailPageHeader
        inlineActions
        leading={<span>CS</span>}
        title="CVE scanner"
        meta={["Checks dependencies for known vulnerabilities."]}
        actions={<button type="button">Chat</button>}
      />,
    );
    expect(html).toContain("grid-cols-[auto_minmax(0,1fr)_auto]");
    expect(html).toContain("row-span-2");
    const meta = html.slice(html.indexOf('class="col-span-2'));
    expect(meta).toContain("Checks dependencies");
    expect(meta).not.toContain("Chat");
  });

  test("a section's icon action keeps the title's line, with the description under the title", () => {
    const html = renderToStaticMarkup(
      <DetailSection
        title="Can use"
        description="Choose which connections ask first."
        actionWidth="icon"
        action={<button type="button">Add</button>}
      />,
    );
    expect(html).toContain("grid-cols-[minmax(0,1fr)_auto]");
    expect(html).not.toContain("flex-wrap");
  });
});
