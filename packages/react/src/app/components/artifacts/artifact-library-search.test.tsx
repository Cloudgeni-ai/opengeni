import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";

import { ArtifactLibrary } from "./artifact-library";

function render(props: { lead?: boolean; listTitle?: string }) {
  return renderToStaticMarkup(
    <ArtifactLibrary
      workspaceId="w"
      baseKind="site"
      items={[]}
      filters={{ q: "Meetings", kind: "site", status: "active", sort: "updated" }}
      onFiltersChange={() => undefined}
      loading={false}
      error={null}
      onRetry={() => undefined}
      nextCursor={null}
      onLoadMore={() => undefined}
      lead={props.lead ? <div>Meetings</div> : undefined}
      listTitle={props.listTitle}
    />,
  );
}

describe("a search that finds nothing in the list", () => {
  test("under a lead that may match, speaks only of the list", () => {
    const html = render({ lead: true, listTitle: "Your apps" });
    expect(html).toContain("None of your apps match &quot;Meetings&quot;.");
    expect(html).not.toContain("No apps match");
  });

  test("on its own, says nothing matches", () => {
    expect(render({})).toContain("No apps match &quot;Meetings&quot;.");
  });
});
