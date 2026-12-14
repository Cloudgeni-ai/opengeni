import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";

import { IconButton } from "./icon-button";

describe("IconButton", () => {
  test("a ghost icon reaches the row's edge only as the row's last control", () => {
    const html = renderToStaticMarkup(
      <div>
        <IconButton label="Edit">e</IconButton>
        <IconButton label="Remove">r</IconButton>
      </div>,
    );
    // Only the `last:` variant pulls it to the edge, so a following control
    // never sits over its target.
    expect(html).toContain("last:-mr-2");
    expect(html).not.toMatch(/[\s"]-mr-2[\s"]/);
  });

  test("a disabled icon puts the edge on its focusable wrapper, not inside it", () => {
    const html = renderToStaticMarkup(
      <IconButton label="Remove" disabled>
        r
      </IconButton>,
    );
    const wrapper = html.match(/<span[^>]*data-slot="icon-button-disabled"[^>]*>/)?.[0] ?? "";
    expect(wrapper).toContain("last:-mr-2");
    const button = html.match(/<button[^>]*>/)?.[0] ?? "";
    expect(button).not.toContain("-mr-2");
  });
});
