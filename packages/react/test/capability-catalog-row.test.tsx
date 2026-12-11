import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { renderToStaticMarkup } from "react-dom/server";
import { BookOpenIcon } from "lucide-react";
import { CapabilityCatalogRow } from "../src/capability-catalog-row";
import { ConnectionInstalled } from "../src/connection-installed";

test("catalog rows have one action and an accessible decorative state", () => {
  for (const status of ["available", "added", "loading"] as const) {
    const html = renderToStaticMarkup(
      <CapabilityCatalogRow
        name="Research"
        description="Find and summarize project knowledge."
        icon={<BookOpenIcon aria-hidden="true" />}
        status={status}
        onOpen={() => {}}
      />,
    );
    expect(html.match(/<button/g)).toHaveLength(1);
    expect(html).toContain(`data-status="${status}"`);
    expect(html).toContain('class="og-capability-catalog-sr-only"');
    expect(html).not.toContain("og-capability-catalog-notice");
    expect(html).toContain("Find and summarize project knowledge.");
  }
});

test("exception states stay visible and do not imply an available connection", () => {
  for (const status of ["attention", "unavailable"] as const) {
    const html = renderToStaticMarkup(
      <CapabilityCatalogRow
        name="Notion"
        status={status}
        statusLabel="Reconnect required"
        onOpen={() => {}}
      />,
    );
    expect(html).toContain('class="og-capability-catalog-notice"');
    expect(html).toContain("Reconnect required");
    expect(html).not.toContain("lucide-plus");
    expect(html).not.toContain("lucide-check");
  }
});

test("a long account is cut short on its own so the status after it always shows", () => {
  const html = renderToStaticMarkup(
    <ConnectionInstalled
      items={[
        {
          id: "dynamics-1",
          name: "Microsoft Dynamics",
          status: "Signed out",
          needsAttention: true,
          detail: "a-very-long-account-name@a-very-long-organization.example.com · Sales team",
          action: <button type="button">Reconnect</button>,
          onOpen: () => {},
        },
      ]}
    />,
  );
  expect(html).toContain(
    '<span class="og-capability-catalog-status-detail">a-very-long-account-name@a-very-long-organization.example.com · Sales team</span>',
  );
  expect(html).toContain('<span class="og-capability-catalog-status-text">Signed out</span>');
  // The full line stays available on hover.
  expect(html).toContain(
    'title="a-very-long-account-name@a-very-long-organization.example.com · Sales team · Signed out"',
  );
  const css = readFileSync(new URL("../styles/connect.css", import.meta.url), "utf8");
  expect(css).toMatch(/\.og-capability-catalog-status-text \{ flex-shrink:0; \}/);
  expect(css).toMatch(/\.og-capability-catalog-status-detail \{[^}]*text-overflow:ellipsis/);
});

test("rows without descriptions do not invent metadata and preserve host accessibility", () => {
  const html = renderToStaticMarkup(
    <CapabilityCatalogRow
      name="Research"
      aria-label="Review Research"
      disabled
      onOpen={() => {}}
    />,
  );
  expect(html).toContain('aria-label="Review Research"');
  expect(html).toContain('disabled=""');
  expect(html).toContain("<strong>Research</strong></span>");
  expect(html).not.toContain("skills");
});
