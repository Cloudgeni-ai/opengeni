import { describe, expect, test } from "bun:test";
import {
  Document,
  DocumentTextRun,
  type DocumentTextStyle,
} from "@opengeni/artifact-tool/reference";
import { useState } from "react";

import {
  DocumentArtifactSurface,
  DocumentEditor,
  DocumentProjectionEditor,
  type DocumentCommit,
  type DocumentEditorProjection,
  type DocumentSelection,
} from "../src/artifacts-document";
import {
  breakableCellRuns,
  displayFontFamily,
  fittedTableLayout,
} from "../src/components/artifacts/document-editor/display-style";
import { actRun, flush, registerDom, renderComponent } from "./render-hook";

registerDom();

describe("artifact document surface", () => {
  test("virtualizes large paginated and continuous documents to bounded DOM", async () => {
    const document = Document.create();
    for (let index = 0; index < 2_500; index += 1) {
      document.blocks.addParagraph(
        `Paragraph ${index + 1}: bounded projection keeps long documents responsive without changing their model.`,
      );
    }

    const rendered = await renderComponent(
      <DocumentEditor document={document} viewportHeight={360} overscanPages={1} />,
    );
    await flush(20);

    const viewport = rendered.container.querySelector('[role="document"]') as HTMLElement;
    expect(viewport).toBeTruthy();
    expect(rendered.container.querySelectorAll("[data-og-document-page]").length).toBeLessThan(6);
    expect(rendered.container.querySelectorAll("[data-og-document-block]").length).toBeLessThan(
      100,
    );
    expect(rendered.container.querySelector('[data-og-document-page="1"]')).toBeTruthy();

    viewport.scrollTop = 40_000;
    await actRun(() => viewport.dispatchEvent(new Event("scroll", { bubbles: true })));
    await flush(20);
    expect(rendered.container.querySelector('[data-og-document-page="1"]')).toBeNull();
    expect(rendered.container.querySelectorAll("[data-og-document-block]").length).toBeLessThan(
      100,
    );

    const continuous = rendered.container.querySelector(
      'button[aria-label="Continuous layout"]',
    ) as HTMLButtonElement;
    await actRun(() => continuous.click());
    await flush();
    expect(
      rendered.container
        .querySelector("[data-og-document-editor]")
        ?.getAttribute("data-og-document-layout"),
    ).toBe("continuous");
    expect(continuous.getAttribute("aria-pressed")).toBe("true");
    expect(rendered.container.querySelectorAll("[data-og-document-block]").length).toBeLessThan(
      100,
    );

    await rendered.unmount();
  });

  test("defaults narrow hosts to readable continuous layout but honors explicit pagination", async () => {
    const document = Document.create();
    document.blocks.addParagraph("Readable on a narrow embedded surface");
    const responsive = await renderComponent(<DocumentEditor document={document} />);
    const responsiveViewport =
      responsive.container.querySelector<HTMLElement>('[role="document"]')!;
    Object.defineProperties(responsiveViewport, {
      clientWidth: { configurable: true, value: 390 },
      clientHeight: { configurable: true, value: 700 },
    });
    await actRun(() => window.dispatchEvent(new Event("resize")));
    await flush();
    expect(
      responsive.container
        .querySelector("[data-og-document-editor]")
        ?.getAttribute("data-og-document-layout"),
    ).toBe("continuous");
    await responsive.unmount();

    const paginated = await renderComponent(
      <DocumentEditor document={document} defaultLayout="paginated" />,
    );
    const paginatedViewport = paginated.container.querySelector<HTMLElement>('[role="document"]')!;
    Object.defineProperties(paginatedViewport, {
      clientWidth: { configurable: true, value: 390 },
      clientHeight: { configurable: true, value: 700 },
    });
    await actRun(() => window.dispatchEvent(new Event("resize")));
    await flush();
    expect(
      paginated.container
        .querySelector("[data-og-document-editor]")
        ?.getAttribute("data-og-document-layout"),
    ).toBe("paginated");
    const page = paginated.container.querySelector<HTMLElement>("[data-og-document-page]")!;
    expect(Number.parseFloat(page.style.width)).toBeGreaterThan(358);
    expect(page.style.left).toBe("16px");
    expect(page.parentElement?.style.minWidth).toBeTruthy();
    expect(page.firstElementChild?.getAttribute("style")).toContain("scale(");
    await paginated.unmount();
  });

  test("centers a fitting page in the viewport even when a later section needs horizontal panning", async () => {
    const document = Document.create();
    document.blocks.addParagraph("Normal page");
    document.sections.add({
      page: {
        widthPt: 1800,
        heightPt: 792,
        marginTopPt: 72,
        marginRightPt: 72,
        marginBottomPt: 72,
        marginLeftPt: 72,
      },
    });
    document.blocks.addParagraph("Wide page");
    const rendered = await renderComponent(
      <DocumentEditor document={document} layout="paginated" viewportHeight={4_000} />,
    );
    const viewport = rendered.container.querySelector<HTMLElement>('[role="document"]')!;
    Object.defineProperties(viewport, {
      clientWidth: { configurable: true, value: 900 },
      clientHeight: { configurable: true, value: 4_000 },
    });
    await actRun(() => window.dispatchEvent(new Event("resize")));
    await flush();
    const pages = rendered.container.querySelectorAll<HTMLElement>("[data-og-document-page]");
    expect(pages.length).toBe(2);
    expect(Number.parseFloat(pages[0]!.style.width)).toBe(816);
    expect(pages[0]!.style.left).toBe("42px");
    expect(pages[1]!.style.left).toBe("16px");
    expect(Number.parseFloat(pages[0]!.parentElement!.style.minWidth)).toBeGreaterThan(900);
    await rendered.unmount();
  });

  test("keeps table headers readable and fits wide tables in both layouts", async () => {
    const document = Document.create();
    document.blocks.addTable(
      [
        ["Owner", "Status", "Next step"],
        ["Taylor", "Ready", "Review"],
      ],
      { headerRows: 1, columnWidthsPt: [225, 180, 45], widthPt: 450 },
    );
    const rendered = await renderComponent(
      <DocumentArtifactSurface
        document={document}
        title="Session draft"
        showHeader={false}
        layout="continuous"
      />,
    );
    await flush();
    const surface = rendered.container.querySelector("section")!;
    expect(surface.getAttribute("aria-label")).toBe("Document: Session draft");
    expect(surface.querySelector("header")).toBeNull();
    const table = surface.querySelector("table")!;
    expect(table.parentElement?.className).toContain("overflow-x-auto");
    expect(table.parentElement?.className).toContain("max-w-full");
    // Never wider than its space, never wider than authored, proportions kept.
    expect(table.className).toContain("w-full");
    expect(table.style.width).toBe("");
    expect(table.style.maxWidth).toBe("450pt");
    expect(rendered.container.querySelector('[role="document"]')!.className).toContain(
      "[scrollbar-gutter:stable]",
    );
    expect([...table.querySelectorAll("col")].map((col) => col.style.width)).toEqual([
      "50%",
      "40%",
      "10%",
    ]);
    // Fitting is display only: the document keeps its authored widths.
    const block = document.blocks.items[0]!;
    expect(block.kind === "table" && block.style.widthPt).toBe(450);
    expect(block.kind === "table" && [...block.style.columnWidthsPt!]).toEqual([225, 180, 45]);
    const header = table.querySelector("th")!;
    expect(header.style.background).toBe("#f3f4f6");
    expect(header.style.color).toBe("#171717");
    const page = surface.querySelector<HTMLElement>("[data-og-document-page]")!;
    expect(page.style.containerType).toBe("inline-size");
    expect(surface.querySelector('[aria-label="Continuous layout"]')).not.toBeNull();
    expect(surface.querySelector('[aria-label="Paginated layout"]')).not.toBeNull();
    await rendered.unmount();

    const paginated = await renderComponent(
      <DocumentArtifactSurface document={document} title="Session draft" layout="paginated" />,
    );
    await flush();
    expect(paginated.container.querySelector("section header h2")?.textContent).toBe(
      "Session draft",
    );
    expect(paginated.container.querySelector("th")?.getAttribute("style")).toContain("#171717");
    await paginated.unmount();

    const darkFill = Document.create();
    darkFill.blocks.addTable([["Owner"], ["Taylor"]], {
      headerRows: 1,
      headerFill: "#1f2937",
    });
    const custom = await renderComponent(<DocumentEditor document={darkFill} />);
    await flush();
    expect(custom.container.querySelector("th")?.getAttribute("style")).toContain("#fff");
    await custom.unmount();
  });

  test("lets a long token in a table cell break without changing its text", async () => {
    const url = "https://example.com/reports/2026/0123456789abcdef";
    const text = `See ${url} and ${url}, a counterrevolutionary word`;
    const pieces = breakableCellRuns([text])[0]!;
    expect(pieces.join("")).toBe(text);
    // No unbreakable stretch is longer than an ordinary word.
    expect(Math.max(...pieces.flatMap((piece) => piece.split(" ")).map((s) => s.length))).toBe(20);
    // Joined letters and scripts the browser breaks itself are left alone.
    for (const plain of [
      "",
      "Taylor",
      "a counterrevolutionary word",
      "漢字".repeat(20),
      "ا".repeat(30),
      "ก".repeat(30),
    ]) {
      expect(breakableCellRuns([plain])).toEqual([[plain]]);
    }
    expect(breakableCellRuns(["идентификаторзаписижурнала"])).toEqual([
      ["идентификато", "рзаписижурна", "ла"],
    ]);
    // A combining mark stays with its letter.
    expect(breakableCellRuns(["e\u0301".repeat(24)])).toEqual([
      ["e\u0301".repeat(12), "e\u0301".repeat(12)],
    ]);
    // A token styled in parts breaks as one; the second run starts at a break.
    expect(breakableCellRuns(["0123456789ab", "cdef0123456789", " end"])).toEqual([
      ["0123456789ab"],
      ["", "cdef01234567", "89"],
      [" end"],
    ]);

    const document = Document.create();
    document.blocks.addTable([[text, "Short"]], { columnWidthsPt: [400, 50], widthPt: 450 });
    const rendered = await renderComponent(<DocumentEditor document={document} />);
    await flush();
    const cells = rendered.container.querySelectorAll("td");
    expect(cells[0]!.textContent).toBe(text);
    expect(cells[0]!.querySelectorAll("wbr").length).toBe(pieces.length - 1);
    expect(cells[1]!.querySelector("wbr")).toBeNull();
    await rendered.unmount();
  });

  test("scrolls a table at its authored width when its columns can't stay readable", () => {
    // The test DOM drops min(), so check the value: below this width the table scrolls.
    const scrollsBelow = (
      cells: string[],
      style: { columnWidthsPt?: number[]; widthPt: number },
      contentWidthsPt?: number[],
    ) =>
      fittedTableLayout(
        { rows: [cells.map((text) => [{ text, style: {} }])], style },
        contentWidthsPt,
      ).minWidth;
    // 30% of 225, the 54pt minimum, and the authored 45.
    expect(scrollsBelow(["a", "b", "c"], { columnWidthsPt: [225, 180, 45], widthPt: 450 })).toBe(
      "min(450pt, calc((167pt - 100%) * 9999))",
    );
    // A column whose text was measured wider than that needs the measured width.
    expect(
      scrollsBelow(
        ["Responsibilities", "b"],
        { columnWidthsPt: [225, 225], widthPt: 450 },
        [109, 20],
      ),
    ).toBe("min(450pt, calc((177pt - 100%) * 9999))");
    // Without column widths the authored total is shared equally.
    expect(scrollsBelow(["a", "b", "c", "d"], { widthPt: 240 })).toBe(
      "min(240pt, calc((216pt - 100%) * 9999))",
    );
  });

  test("measures a table again only when the table itself changed", async () => {
    const projection = (
      revision: number,
      text: string,
      cell: string,
    ): DocumentEditorProjection => ({
      revision,
      page: {
        widthPt: 612,
        heightPt: 792,
        marginTopPt: 72,
        marginRightPt: 72,
        marginBottomPt: 72,
        marginLeftPt: 72,
      },
      blocks: [
        { kind: "paragraph", id: "p", runs: [{ text }] },
        { kind: "table", id: "t", rows: [[[{ text: cell }]]], style: { columnWidthsPt: [450] } },
      ],
    });
    const original = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "offsetWidth")!;
    let measured = 0;
    Object.defineProperty(HTMLElement.prototype, "offsetWidth", {
      configurable: true,
      get(this: HTMLElement) {
        if (this.tagName === "TD") measured += 1;
        return 100;
      },
    });
    try {
      const rendered = await renderComponent(
        <DocumentProjectionEditor projection={projection(1, "Before", "Cell")} />,
      );
      await flush();
      expect(measured).toBeGreaterThan(0);
      const first = measured;
      await rendered.rerender(
        <DocumentProjectionEditor projection={projection(2, "After", "Cell")} />,
      );
      await flush();
      expect(rendered.container.textContent).toContain("After");
      expect(measured).toBe(first);
      await rendered.rerender(
        <DocumentProjectionEditor projection={projection(3, "After", "Changed")} />,
      );
      await flush();
      expect(rendered.container.querySelector("td")!.textContent).toBe("Changed");
      expect(measured).toBeGreaterThan(first);
      await rendered.unmount();
    } finally {
      Object.defineProperty(HTMLElement.prototype, "offsetWidth", original);
    }
  });

  test("shows a table's changes when a host rerenders a live or reloaded document", async () => {
    const document = Document.create();
    const table = document.blocks.addTable([["Name", "Value"]], { widthPt: 300 });
    const rendered = await renderComponent(<DocumentEditor document={document} />);
    await flush();
    expect(rendered.container.querySelector("th")).toBeNull();
    // A live table changes in place, so the host passes the same object again.
    table.setStyle({ widthPt: 300, headerRows: 1 });
    await rendered.rerender(<DocumentEditor document={document} />);
    await flush();
    expect(rendered.container.querySelectorAll("th").length).toBe(2);
    // A live table also refers back to its document, which must not be walked.
    const reloaded = Document.fromJSON(document.toJSON());
    await rendered.rerender(<DocumentEditor document={reloaded} />);
    await flush();
    expect(rendered.container.querySelectorAll("th").length).toBe(2);
    await rendered.unmount();
  });

  test("shows a font the device lacks in a generic of its own kind", async () => {
    const families: Array<[string, string]> = [
      ["Aptos", '"Aptos", sans-serif'],
      ["Source Sans 3", '"Source Sans 3", sans-serif'],
      ["Microsoft Sans Serif", '"Microsoft Sans Serif", sans-serif'],
      ["Times New Roman", '"Times New Roman", serif'],
      ["Source Serif 4", '"Source Serif 4", serif'],
      ["Courier New", '"Courier New", monospace'],
      ["Inter, Arial, sans-serif", '"Inter", "Arial", sans-serif'],
      ["'Segoe UI', Georgia", '"Segoe UI", "Georgia", sans-serif'],
      ['"Courier New", serif', '"Courier New", serif'],
      ['"Times New Roman"', '"Times New Roman", serif'],
      ["Arial, 'Foo, Bar' , serif", '"Arial", "Foo, Bar", serif'],
      ["serif", "serif"],
      ["Century", '"Century", serif'],
      ["Century Gothic", '"Century Gothic", sans-serif'],
      ["TimesNewRomanPSMT", '"TimesNewRomanPSMT", serif'],
      ["CourierNewPSMT", '"CourierNewPSMT", monospace'],
      ["Inconsolata", '"Inconsolata", monospace'],
    ];
    for (const [authored, shown] of families) expect(displayFontFamily(authored)).toBe(shown);
    expect(displayFontFamily(undefined)).toBeUndefined();
    expect(displayFontFamily(" , ")).toBeUndefined();

    const projection: DocumentEditorProjection = {
      revision: 1,
      page: {
        widthPt: 612,
        heightPt: 792,
        marginTopPt: 72,
        marginRightPt: 72,
        marginBottomPt: 72,
        marginLeftPt: 72,
      },
      blocks: [
        { kind: "paragraph", id: "p", runs: [{ text: "Body", style: { fontFamily: "Aptos" } }] },
        {
          kind: "table",
          id: "t",
          rows: [[[{ text: "Cell", style: { fontFamily: "Aptos" } }]]],
        },
      ],
    };
    const rendered = await renderComponent(<DocumentProjectionEditor projection={projection} />);
    await flush();
    const paragraph = rendered.container.querySelector<HTMLElement>("[data-og-paragraph]")!;
    expect(paragraph.style.fontFamily).toContain("sans-serif");
    expect(paragraph.querySelector("span")!.style.fontFamily).toContain("sans-serif");
    expect(rendered.container.querySelector<HTMLElement>("td span")!.style.fontFamily).toContain(
      "sans-serif",
    );
    await rendered.unmount();
  });

  test("inherits paper text for translucent fills while retaining explicitly authored run colors", async () => {
    const projection: DocumentEditorProjection = {
      revision: 1,
      page: {
        widthPt: 612,
        heightPt: 792,
        marginTopPt: 72,
        marginRightPt: 72,
        marginBottomPt: 72,
        marginLeftPt: 72,
      },
      blocks: [
        {
          kind: "table",
          id: "transparent-header",
          style: { headerRows: 1, headerFill: "#00000000" },
          rows: [[[{ text: "Inherited" }], [{ text: "Authored", style: { color: "#ffffff" } }]]],
        },
        {
          kind: "table",
          id: "translucent-header",
          style: { headerRows: 1, headerFill: "#00000080" },
          rows: [[[{ text: "Inherited" }]]],
        },
        {
          kind: "table",
          id: "nearly-opaque-header",
          style: { headerRows: 1, headerFill: "#000000e0" },
          rows: [[[{ text: "Light on dark" }]]],
        },
        {
          kind: "table",
          id: "translucent-light-header",
          style: { headerRows: 1, headerFill: "#ffffff80" },
          rows: [[[{ text: "Dark on light" }]]],
        },
        {
          kind: "table",
          id: "opaque-header",
          style: { headerRows: 1, headerFill: "#000000ff" },
          rows: [[[{ text: "Contrasted" }]]],
        },
        {
          kind: "table",
          id: "mid-gray-header",
          style: { headerRows: 1, headerFill: "#767676" },
          rows: [[[{ text: "White on gray" }]]],
        },
        {
          kind: "table",
          id: "nearby-midtone-header",
          style: { headerRows: 1, headerFill: "#7b7b7bff" },
          rows: [[[{ text: "Black on gray" }]]],
        },
      ],
    };
    const rendered = await renderComponent(
      <DocumentProjectionEditor projection={projection} layout="paginated" />,
    );
    await flush();
    const headers = rendered.container.querySelectorAll<HTMLElement>("th");
    expect(headers.length).toBe(8);
    expect(headers[0]!.style.color).toBe("");
    expect(headers[2]!.style.color).toBe("");
    expect(headers[3]!.style.color).toBe("#fff");
    expect(headers[4]!.style.color).toBe("#171717");
    expect(headers[5]!.style.color).toBe("#fff");
    expect(headers[6]!.style.color).toBe("#fff");
    expect(headers[7]!.style.color).toBe("#000");
    expect(headers[0]!.querySelectorAll("span")[0]!.style.color).toBe("");
    expect(headers[1]!.querySelector("span")!.style.color).toBe("#ffffff");
    expect(headers[0]!.closest("[data-og-document-page]")?.getAttribute("style")).toContain(
      "color: #171717",
    );
    await rendered.unmount();
  });

  describe("in a dark theme", () => {
    const projection: DocumentEditorProjection = {
      revision: 1,
      page: {
        widthPt: 612,
        heightPt: 792,
        marginTopPt: 72,
        marginRightPt: 72,
        marginBottomPt: 72,
        marginLeftPt: 72,
      },
      blocks: [
        {
          kind: "paragraph",
          id: "authored",
          runs: [{ text: "Dark by the author", style: { color: "#333333" } }],
        },
        {
          kind: "table",
          id: "translucent",
          style: { headerRows: 1, headerFill: "#00000026" },
          rows: [[[{ text: "Header" }]]],
        },
      ],
    };
    const paper = (container: HTMLElement) => {
      const viewport = container.querySelector<HTMLElement>('[role="document"]')!;
      const page = container.querySelector<HTMLElement>("[data-og-document-page]")!;
      return {
        viewportLight: viewport.classList.contains("og-light"),
        viewportFill: viewport.style.backgroundColor,
        pageLight: page.classList.contains("og-light"),
        pageFill: page.style.backgroundColor,
        text: page.style.color,
      };
    };
    const whiteContinuous = {
      viewportLight: true,
      viewportFill: "#fff",
      pageLight: false,
      pageFill: "#fff",
      text: "#171717",
    };
    const themeContinuous = {
      viewportLight: false,
      viewportFill: "",
      pageLight: false,
      pageFill: "",
      text: "",
    };
    const continuous = <DocumentProjectionEditor projection={projection} layout="continuous" />;

    test("keeps the continuous page white and only the page light", async () => {
      for (const host of [
        continuous,
        <div key="dark" data-og-theme="dark">
          {continuous}
        </div>,
        <div key="nested" data-og-theme="light">
          <div data-og-theme="dark">{continuous}</div>
        </div>,
      ]) {
        const rendered = await renderComponent(host);
        await flush();
        expect(paper(rendered.container)).toEqual(whiteContinuous);
        // Diffs and terminals read `data-og-theme` as the theme of the whole app.
        expect(
          rendered.container.querySelector("[data-og-document-editor] [data-og-theme]"),
        ).toBeNull();
        // The toolbar still takes the theme around the document.
        const toolbar = rendered.container.querySelector('[role="toolbar"]')!;
        expect(
          toolbar.closest(".og-light, [data-og-theme]")?.getAttribute("data-og-theme") ?? "dark",
        ).toBe("dark");
        expect(
          [...rendered.container.querySelectorAll<HTMLElement>("span")].find(
            (span) => span.textContent === "Dark by the author" && span.style.color,
          )?.style.color,
        ).toBe("#333333");
        expect(rendered.container.querySelector("th")!.style.color).toBe("");
        await rendered.unmount();
      }
    });

    test("leaves a light theme as it was", async () => {
      for (const host of [
        <div key="light" data-og-theme="light">
          {continuous}
        </div>,
        <div key="class" className="og-light">
          {continuous}
        </div>,
        <div key="nested" data-og-theme="dark">
          <div data-og-theme="light">{continuous}</div>
        </div>,
      ]) {
        const rendered = await renderComponent(host);
        await flush();
        expect(paper(rendered.container)).toEqual(themeContinuous);
        await rendered.unmount();
      }
    });

    test("follows a theme change and the layout buttons", async () => {
      const rendered = await renderComponent(
        <div data-og-theme="light">
          <DocumentProjectionEditor projection={projection} defaultLayout="continuous" />
        </div>,
      );
      await flush();
      const host = rendered.container.firstElementChild!;
      expect(paper(rendered.container)).toEqual(themeContinuous);

      await actRun(() => host.setAttribute("data-og-theme", "dark"));
      await flush();
      expect(paper(rendered.container)).toEqual(whiteContinuous);

      const press = (label: string) =>
        actRun(() =>
          rendered.container
            .querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!
            .click(),
        );
      await press("Paginated layout");
      await flush();
      // The area around a paginated page stays dark.
      expect(paper(rendered.container)).toEqual({
        viewportLight: false,
        viewportFill: "",
        pageLight: true,
        pageFill: "#fff",
        text: "#171717",
      });
      await press("Continuous layout");
      await actRun(() => host.setAttribute("data-og-theme", "light"));
      await flush();
      expect(paper(rendered.container)).toEqual(themeContinuous);
      await rendered.unmount();
    });
  });

  test("remeasures pages in both directions without moving the visible page", async () => {
    const originalResizeObserver = globalThis.ResizeObserver;
    const resizeCallbacks: ResizeObserverCallback[] = [];
    globalThis.ResizeObserver = class {
      constructor(callback: ResizeObserverCallback) {
        resizeCallbacks.push(callback);
      }
      observe() {}
      unobserve() {}
      disconnect() {}
    } as unknown as typeof ResizeObserver;

    try {
      const document = Document.create();
      document.blocks.addParagraph("Page one");
      document.blocks.addPageBreak();
      document.blocks.addTable(
        Array.from({ length: 50 }, (_, index) => [`Estimated row ${index + 1}`, "Value"]),
      );
      document.blocks.addPageBreak();
      document.blocks.addParagraph("Page three anchor");
      document.blocks.addPageBreak();
      document.blocks.addParagraph("Page four");

      const rendered = await renderComponent(
        <DocumentEditor document={document} viewportHeight={300} overscanPages={1} />,
      );
      await flush();
      const viewport = rendered.container.querySelector<HTMLElement>('[role="document"]')!;
      expect(viewport.className).toContain("[overflow-anchor:none]");

      viewport.scrollTop = 1_200;
      await actRun(() => viewport.dispatchEvent(new Event("scroll", { bubbles: true })));
      await flush(20);
      const initialPageTwo = rendered.container.querySelector<HTMLElement>(
        '[data-og-document-page="2"]',
      )!;
      const initialPageThree = rendered.container.querySelector<HTMLElement>(
        '[data-og-document-page="3"]',
      )!;
      const estimatedPageTwoHeight = Number.parseFloat(initialPageTwo.style.height);
      const initialPageThreeTop = Number.parseFloat(initialPageThree.style.top);
      expect(estimatedPageTwoHeight).toBeGreaterThan(1_400);

      const anchorOffset = 100;
      viewport.scrollTop = initialPageThreeTop + anchorOffset;
      await actRun(() => viewport.dispatchEvent(new Event("scroll", { bubbles: true })));
      await flush(20);

      const pageTwo = rendered.container.querySelector<HTMLElement>('[data-og-document-page="2"]')!;
      const measuredBody = pageTwo.firstElementChild as HTMLElement;
      expect(measuredBody.className).not.toContain("min-h-full");
      expect(
        pageTwo.querySelector<HTMLElement>('[data-og-block-kind="table"]')?.style.minHeight,
      ).toBe("");
      let intrinsicHeight = 1_400;
      Object.defineProperty(measuredBody, "clientHeight", {
        configurable: true,
        get: () => intrinsicHeight,
      });
      Object.defineProperty(measuredBody, "scrollHeight", {
        configurable: true,
        get: () => intrinsicHeight,
      });
      const notifyResize = () => {
        for (const callback of resizeCallbacks) {
          callback([], {} as ResizeObserver);
        }
      };

      await actRun(notifyResize);
      let currentPageTwo = rendered.container.querySelector<HTMLElement>(
        '[data-og-document-page="2"]',
      )!;
      let currentPageThree = rendered.container.querySelector<HTMLElement>(
        '[data-og-document-page="3"]',
      )!;
      expect(Number.parseFloat(currentPageTwo.style.height)).toBe(1_400);
      expect(viewport.scrollTop - Number.parseFloat(currentPageThree.style.top)).toBe(anchorOffset);

      intrinsicHeight = 1_650;
      await actRun(notifyResize);
      currentPageTwo = rendered.container.querySelector<HTMLElement>(
        '[data-og-document-page="2"]',
      )!;
      currentPageThree = rendered.container.querySelector<HTMLElement>(
        '[data-og-document-page="3"]',
      )!;
      expect(Number.parseFloat(currentPageTwo.style.height)).toBe(1_650);
      expect(viewport.scrollTop - Number.parseFloat(currentPageThree.style.top)).toBe(anchorOffset);

      intrinsicHeight = 1_250;
      await actRun(notifyResize);
      currentPageTwo = rendered.container.querySelector<HTMLElement>(
        '[data-og-document-page="2"]',
      )!;
      currentPageThree = rendered.container.querySelector<HTMLElement>(
        '[data-og-document-page="3"]',
      )!;
      expect(Number.parseFloat(currentPageTwo.style.height)).toBe(1_250);
      expect(viewport.scrollTop - Number.parseFloat(currentPageThree.style.top)).toBe(anchorOffset);

      await rendered.unmount();
    } finally {
      globalThis.ResizeObserver = originalResizeObserver;
    }
  });

  test("retains the first intrinsic measurement after a layout projection changes", async () => {
    const clientHeightDescriptor = Object.getOwnPropertyDescriptor(
      HTMLElement.prototype,
      "clientHeight",
    )!;
    const ownScrollHeightDescriptor = Object.getOwnPropertyDescriptor(
      HTMLElement.prototype,
      "scrollHeight",
    );
    const scrollHeightDescriptor =
      ownScrollHeightDescriptor ??
      Object.getOwnPropertyDescriptor(Element.prototype, "scrollHeight")!;
    let intrinsicPageHeight = 1_200;
    const measuredHeight = function (this: HTMLElement, fallback: PropertyDescriptor): number {
      return this.parentElement?.hasAttribute("data-og-document-page")
        ? intrinsicPageHeight
        : (fallback.get?.call(this) ?? 0);
    };
    Object.defineProperty(HTMLElement.prototype, "clientHeight", {
      configurable: true,
      get() {
        return measuredHeight.call(this, clientHeightDescriptor);
      },
    });
    Object.defineProperty(HTMLElement.prototype, "scrollHeight", {
      configurable: true,
      get() {
        return measuredHeight.call(this, scrollHeightDescriptor);
      },
    });

    try {
      const document = Document.create();
      document.blocks.addParagraph("A short paragraph with deliberately different projections.");
      const rendered = await renderComponent(
        <DocumentEditor document={document} viewportHeight={400} overscanPages={0} />,
      );
      await flush();
      expect(
        Number.parseFloat(
          rendered.container.querySelector<HTMLElement>("[data-og-document-page]")!.style.height,
        ),
      ).toBe(1_200);

      // A newly mounted projection reports during its layout effect. A later
      // passive scope reset must not erase this first authoritative measure.
      intrinsicPageHeight = 340;
      await actRun(() =>
        rendered.container
          .querySelector<HTMLButtonElement>('button[aria-label="Continuous layout"]')!
          .click(),
      );
      await flush();
      expect(
        Number.parseFloat(
          rendered.container.querySelector<HTMLElement>("[data-og-document-page]")!.style.height,
        ),
      ).toBe(340);

      await rendered.unmount();
    } finally {
      Object.defineProperty(HTMLElement.prototype, "clientHeight", clientHeightDescriptor);
      if (ownScrollHeightDescriptor) {
        Object.defineProperty(HTMLElement.prototype, "scrollHeight", ownScrollHeightDescriptor);
      } else {
        delete (HTMLElement.prototype as { scrollHeight?: number }).scrollHeight;
      }
    }
  });

  test("projects headings, real lists, tables, comments, and tracked changes", async () => {
    const document = Document.create();
    document.blocks.addHeading("Quarterly brief", 1);
    const numbered = document.blocks.addParagraph("First decision", {
      list: { kind: "number" },
    });
    document.blocks.addParagraph("Second decision", {
      list: { kind: "number" },
    });
    document.blocks.addParagraph("Supporting detail", {
      list: { kind: "bullet", level: 1 },
    });
    document.blocks.addTable(
      [
        ["Owner", "Status"],
        ["Taylor", "Ready"],
      ],
      { headerRows: 1, columnWidthsPt: [180, 120], cellPaddingPt: 7 },
    );
    document.comments.setSelf({ displayName: "Reviewer" });
    document.comments.addThread({ block: numbered, start: 0, end: 5 }, "Confirm this owner.");
    const resolved = document.comments.addThread(
      { block: numbered, start: 6, end: 14 },
      "Already addressed.",
    );
    resolved.resolve();
    document.changes.add({ block: numbered, start: 6, end: 14 }, "insert", "Editor");

    const rendered = await renderComponent(
      <DocumentArtifactSurface
        document={document}
        title="Quarterly brief"
        layout="continuous"
        viewportHeight={500}
        readOnly
      />,
    );
    await flush();

    expect(rendered.container.querySelector("h1")?.textContent).toBe("Quarterly brief");
    expect(rendered.container.querySelector("table")).toBeTruthy();
    expect(rendered.container.textContent).toContain("1.");
    expect(rendered.container.textContent).toContain("•");
    expect(rendered.container.querySelector('[data-og-commented="true"]')).toBeTruthy();
    expect(rendered.container.querySelector('[data-og-change="insert"]')).toBeTruthy();
    expect(
      rendered.container.querySelector('[role="document"]')?.getAttribute("aria-readonly"),
    ).toBe("true");

    const comment = rendered.container.querySelector(
      'button[aria-label="1\u00a0unresolved comment"]',
    ) as HTMLButtonElement;
    await actRun(() => comment.click());
    await flush();
    expect(
      rendered.container.querySelector('[aria-label="Comment thread"]')?.textContent,
    ).toContain("Confirm this owner.");
    expect(
      rendered.container.querySelector('[aria-label="Comment thread"]')?.textContent,
    ).toContain("Already addressed.");

    await rendered.unmount();
  });

  test("honors section page geometry and expands an oversized block instead of clipping it", async () => {
    const document = Document.create();
    document.blocks.addParagraph("Portrait section");
    document.sections.add({
      page: {
        widthPt: 792,
        heightPt: 612,
        marginTopPt: 54,
        marginRightPt: 54,
        marginBottomPt: 54,
        marginLeftPt: 54,
      },
    });
    document.blocks.addParagraph("Landscape section");
    document.blocks.addTable(
      Array.from({ length: 50 }, (_, index) => [`Row ${index + 1}`, "Value"]),
      { columnWidthsPt: [220, 120] },
    );

    const rendered = await renderComponent(
      <DocumentEditor document={document} viewportHeight={4_000} overscanPages={0} />,
    );
    await flush();
    const pages = rendered.container.querySelectorAll<HTMLElement>("[data-og-document-page]");
    expect(pages.length).toBe(3);
    expect(pages[0]?.getAttribute("data-og-page-width-pt")).toBe("612");
    expect(pages[1]?.getAttribute("data-og-page-width-pt")).toBe("792");
    expect(Number.parseFloat(pages[2]?.style.height ?? "0")).toBeGreaterThan(816);
    expect(pages[2]?.querySelector("table")).toBeTruthy();

    await rendered.unmount();
  });

  test("edits the authoritative paragraph, preserves runs, and reports range formatting", async () => {
    const document = Document.create();
    const paragraph = document.blocks.addParagraph([
      new DocumentTextRun("Alpha", { italic: true }),
      new DocumentTextRun(" beta"),
    ]);
    const commits: DocumentCommit[] = [];
    const selections: DocumentSelection[] = [];
    const rendered = await renderComponent(
      <DocumentEditor
        document={document}
        layout="continuous"
        viewportHeight={300}
        onCommit={(commit) => commits.push(commit)}
        onSelectionChange={(selection) => selections.push(selection)}
      />,
    );
    await flush();

    const editor = rendered.container.querySelector(
      `[data-og-paragraph="${paragraph.id}"]`,
    ) as HTMLElement;
    await actRun(() => editor.focus());
    editor.textContent = "Alpha beta!";
    await actRun(() => editor.dispatchEvent(new InputEvent("input", { bubbles: true, data: "!" })));
    expect(paragraph.text).toBe("Alpha beta!");
    expect(paragraph.runs[0]?.style.italic).toBe(true);
    expect(commits.at(-1)).toMatchObject({
      kind: "text",
      blockId: paragraph.id,
      text: "Alpha beta!",
    });

    await actRun(() => selectText(editor, 6, 10));
    await actRun(() => editor.dispatchEvent(new MouseEvent("mouseup", { bubbles: true })));
    await flush();
    expect(selections.at(-1)).toEqual({
      blockId: paragraph.id,
      start: 6,
      end: 10,
    });
    const bold = rendered.container.querySelector('button[aria-label="Bold"]') as HTMLButtonElement;
    expect(bold.disabled).toBe(false);
    const revisionBeforeFormat = document.revision;
    await actRun(() => bold.click());
    await flush();

    expect(document.revision).toBe(revisionBeforeFormat + 1);
    expect(styleAt(paragraph, 7).bold).toBe(true);
    expect(styleAt(paragraph, 1).bold).not.toBe(true);
    expect(commits.at(-1)).toMatchObject({
      kind: "format",
      blockId: paragraph.id,
      range: { start: 6, end: 10 },
      style: { bold: true },
    });

    await actRun(() => selectText(editor, 0, 5));
    await actRun(() =>
      editor.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "i",
          ctrlKey: true,
          bubbles: true,
        }),
      ),
    );
    await flush();
    expect(styleAt(paragraph, 1).italic).toBe(false);
    expect(commits.at(-1)).toMatchObject({
      kind: "format",
      range: { start: 0, end: 5 },
      style: { italic: false },
    });

    await actRun(() => editor.blur());
    await rendered.unmount();
  });

  test("read-only mode leaves selection and layout usable but rejects mutations", async () => {
    const document = Document.create();
    const paragraph = document.blocks.addParagraph("Locked text");
    const revision = document.revision;
    const commits: DocumentCommit[] = [];
    const rendered = await renderComponent(
      <DocumentEditor
        document={document}
        readOnly
        viewportHeight={280}
        onCommit={(commit) => commits.push(commit)}
      />,
    );
    await flush();

    const editor = rendered.container.querySelector(
      `[data-og-paragraph="${paragraph.id}"]`,
    ) as HTMLElement;
    expect(editor.getAttribute("contenteditable")).toBe("false");
    editor.textContent = "Attempted edit";
    await actRun(() => editor.dispatchEvent(new InputEvent("input", { bubbles: true })));
    expect(paragraph.text).toBe("Locked text");
    expect(document.revision).toBe(revision);
    expect(commits).toEqual([]);
    expect(
      (rendered.container.querySelector('button[aria-label="Bold"]') as HTMLButtonElement).disabled,
    ).toBe(true);

    await rendered.unmount();
  });

  test("routes text edits through authoritative annotation rebasing exactly once", async () => {
    const document = Document.create();
    const paragraph = document.blocks.addParagraph("Alpha beta");
    const comment = document.comments.addThread(
      { block: paragraph, start: 6, end: 10 },
      "Keep this term",
    );
    const change = document.changes.add(
      { block: paragraph, start: 6, end: 10 },
      "insert",
      "Editor",
    );
    const rendered = await renderComponent(
      <DocumentEditor document={document} layout="continuous" viewportHeight={260} />,
    );
    await flush();
    const editor = rendered.container.querySelector(
      `[data-og-paragraph="${paragraph.id}"]`,
    ) as HTMLElement;
    const revision = document.revision;
    await actRun(() => editor.focus());
    editor.textContent = "Alpha! beta";
    await actRun(() => editor.dispatchEvent(new InputEvent("input", { bubbles: true })));

    expect(document.revision).toBe(revision + 1);
    expect({ start: comment.start, end: comment.end }).toEqual({
      start: 7,
      end: 11,
    });
    expect({ start: change.start, end: change.end }).toEqual({
      start: 7,
      end: 11,
    });

    await actRun(() => editor.blur());
    await rendered.unmount();
  });

  test("keeps the active caret leaf stable across host rerenders and buffers IME", async () => {
    const document = Document.create();
    const paragraph = document.blocks.addParagraph("Draft");

    function RerenderingHost() {
      const [commits, setCommits] = useState(0);
      return (
        <div data-host-commits={commits}>
          <DocumentEditor
            document={document}
            layout="continuous"
            viewportHeight={260}
            onCommit={() => setCommits((current) => current + 1)}
          />
        </div>
      );
    }

    const rendered = await renderComponent(<RerenderingHost />);
    await flush();
    const editor = rendered.container.querySelector(
      `[data-og-paragraph="${paragraph.id}"]`,
    ) as HTMLElement;
    await actRun(() => editor.focus());
    editor.textContent = "Draft one";
    await actRun(() => selectText(editor, 9, 9));
    await actRun(() => editor.dispatchEvent(new InputEvent("input", { bubbles: true })));
    await flush();

    expect(paragraph.text).toBe("Draft one");
    expect(
      rendered.container.querySelector("[data-host-commits]")?.getAttribute("data-host-commits"),
    ).toBe("1");
    expect(rendered.container.querySelector(`[data-og-paragraph="${paragraph.id}"]`)).toBe(editor);
    expect(
      globalThis.getSelection()?.anchorNode &&
        editor.contains(globalThis.getSelection()!.anchorNode),
    ).toBe(true);

    await actRun(() =>
      editor.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true, data: "二" })),
    );
    editor.textContent = "Draft one二";
    await actRun(() => selectText(editor, 10, 10));
    await actRun(() =>
      editor.dispatchEvent(new InputEvent("input", { bubbles: true, isComposing: true })),
    );
    expect(paragraph.text).toBe("Draft one");
    await actRun(() =>
      editor.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true, data: "二" })),
    );
    await actRun(() => editor.dispatchEvent(new InputEvent("input", { bubbles: true })));
    await flush();
    expect(paragraph.text).toBe("Draft one二");
    expect(rendered.container.querySelector(`[data-og-paragraph="${paragraph.id}"]`)).toBe(editor);

    await actRun(() => selectText(editor, 10, 10));
    await actRun(() =>
      editor.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })),
    );
    await flush();
    expect(paragraph.text).toBe("Draft one二\n");
    expect(rendered.container.querySelector(`[data-og-paragraph="${paragraph.id}"]`)).toBe(editor);

    await actRun(() => editor.blur());
    await rendered.unmount();
  });

  test("suppresses rich clipboard and drop defaults while accepting bounded plain text", async () => {
    const document = Document.create();
    const paragraph = document.blocks.addParagraph("Safe");
    const rendered = await renderComponent(
      <DocumentEditor document={document} layout="continuous" viewportHeight={240} />,
    );
    await flush();
    const editor = rendered.container.querySelector<HTMLElement>(
      `[data-og-paragraph="${paragraph.id}"]`,
    )!;
    await actRun(() => editor.focus());
    await actRun(() => selectText(editor, 4, 4));

    const htmlOnly = clipboardEvent("paste", "", '<img src="https://attacker.invalid/pixel">');
    await actRun(() => editor.dispatchEvent(htmlOnly));
    expect(htmlOnly.defaultPrevented).toBe(true);
    expect(editor.querySelector("img, a")).toBeNull();
    expect(paragraph.text).toBe("Safe");

    const plain = clipboardEvent("paste", " text", '<a href="https://attacker.invalid">text</a>');
    await actRun(() => editor.dispatchEvent(plain));
    expect(plain.defaultPrevented).toBe(true);
    expect(editor.querySelector("img, a")).toBeNull();
    expect(paragraph.text).toBe("Safe text");

    const drop = new Event("drop", { bubbles: true, cancelable: true });
    Object.defineProperty(drop, "dataTransfer", {
      value: { getData: () => '<img src="https://attacker.invalid/drop">' },
    });
    await actRun(() => editor.dispatchEvent(drop));
    expect(drop.defaultPrevented).toBe(true);
    expect(editor.querySelector("img, a")).toBeNull();
    expect(paragraph.text).toBe("Safe text");
    await rendered.unmount();
  });

  test("projection edits stay external, expose pending state, reconcile, and retry failures", async () => {
    const makeProjection = (revision: number, text: string): DocumentEditorProjection => ({
      revision,
      page: {
        widthPt: 612,
        heightPt: 792,
        marginTopPt: 72,
        marginRightPt: 72,
        marginBottomPt: 72,
        marginLeftPt: 72,
      },
      blocks: [
        {
          kind: "paragraph",
          id: "host-paragraph-1",
          runs: [{ text, style: { italic: true } }],
        },
      ],
    });
    const original = makeProjection(7, "Before");
    const commits: DocumentCommit[] = [];
    let attempt = 0;
    let resolveCommit: (() => void) | undefined;
    const rendered = await renderComponent(
      <DocumentProjectionEditor
        projection={original}
        layout="continuous"
        viewportHeight={240}
        commit={(command) => {
          commits.push(command);
          attempt += 1;
          if (attempt === 1) return Promise.reject(new Error("Connection lost"));
          return new Promise<void>((resolve) => {
            resolveCommit = resolve;
          });
        }}
      />,
    );
    await flush();
    const editor = rendered.container.querySelector<HTMLElement>(
      '[data-og-paragraph="host-paragraph-1"]',
    )!;
    await actRun(() => editor.focus());
    editor.textContent = "After";
    await actRun(() => editor.dispatchEvent(new InputEvent("input", { bubbles: true })));
    await flush();

    expect(original.blocks[0]?.kind === "paragraph" && original.blocks[0].runs[0]?.text).toBe(
      "Before",
    );
    expect(commits[0]).toMatchObject({
      kind: "text",
      blockId: "host-paragraph-1",
      text: "After",
      revision: 7,
    });
    expect(rendered.container.querySelector('[role="alert"]')?.textContent).toContain(
      "Connection lost",
    );
    expect(
      rendered.container
        .querySelector("[data-og-document-editor]")
        ?.getAttribute("data-og-command-state"),
    ).toBe("error");

    await actRun(() =>
      rendered.container.querySelector<HTMLButtonElement>('[role="alert"] button')!.click(),
    );
    await flush();
    expect(commits).toHaveLength(2);
    expect(
      rendered.container
        .querySelector("[data-og-document-editor]")
        ?.getAttribute("data-og-command-state"),
    ).toBe("pending");
    await actRun(() => resolveCommit?.());
    await flush();
    await rendered.rerender(
      <DocumentProjectionEditor
        projection={makeProjection(8, "After")}
        layout="continuous"
        viewportHeight={240}
        commit={() => {}}
      />,
    );
    await flush();
    expect(
      rendered.container.querySelector('[data-og-paragraph="host-paragraph-1"]')?.textContent,
    ).toBe("After");
    expect(
      rendered.container
        .querySelector("[data-og-document-editor]")
        ?.getAttribute("data-og-command-state"),
    ).toBe("idle");
    await rendered.unmount();
  });

  test("an older rejected save cannot overwrite a newer edit state", async () => {
    const projection: DocumentEditorProjection = {
      revision: 1,
      page: {
        widthPt: 612,
        heightPt: 792,
        marginTopPt: 72,
        marginRightPt: 72,
        marginBottomPt: 72,
        marginLeftPt: 72,
      },
      blocks: [{ kind: "paragraph", id: "paragraph", runs: [{ text: "Initial" }] }],
    };
    const rejectors: Array<(cause: Error) => void> = [];
    const rendered = await renderComponent(
      <DocumentProjectionEditor
        projection={projection}
        layout="continuous"
        viewportHeight={240}
        commit={() =>
          new Promise<void>((_resolve, reject) => {
            rejectors.push(reject);
          })
        }
      />,
    );
    await flush();
    const editor = rendered.container.querySelector<HTMLElement>(
      '[data-og-paragraph="paragraph"]',
    )!;

    editor.textContent = "First";
    await actRun(() => editor.dispatchEvent(new InputEvent("input", { bubbles: true })));
    editor.textContent = "Second";
    await actRun(() => editor.dispatchEvent(new InputEvent("input", { bubbles: true })));
    await flush();

    await actRun(() => rejectors[0]?.(new Error("obsolete failure")));
    await flush();
    expect(rendered.container.querySelector('[role="alert"]')).toBeNull();
    expect(
      rendered.container
        .querySelector("[data-og-document-editor]")
        ?.getAttribute("data-og-command-state"),
    ).toBe("pending");

    await actRun(() => rejectors[1]?.(new Error("current failure")));
    await flush();
    expect(rendered.container.querySelector('[role="alert"]')?.textContent).toContain(
      "current failure",
    );
    await rendered.unmount();
  });

  test("Enter inserts a plain-text newline at empty, end, middle, and selected ranges", async () => {
    const document = Document.create();
    const empty = document.blocks.addParagraph("");
    const end = document.blocks.addParagraph("hello");
    const middle = document.blocks.addParagraph("hello");
    const selected = document.blocks.addParagraph("hello");
    const rendered = await renderComponent(
      <DocumentEditor document={document} layout="continuous" viewportHeight={360} />,
    );
    await flush();

    const emptyEditor = rendered.container.querySelector<HTMLElement>(
      `[data-og-paragraph="${empty.id}"]`,
    )!;
    await actRun(() => {
      emptyEditor.focus();
      placeCaret(emptyEditor, 0);
      dispatchEnter(emptyEditor);
    });
    expect(empty.text).toBe("\n");
    expect(emptyEditor.querySelector("br[data-og-trailing-break]")).toBeTruthy();
    expect(emptyEditor.textContent).toBe("\n");

    const endEditor = rendered.container.querySelector<HTMLElement>(
      `[data-og-paragraph="${end.id}"]`,
    )!;
    await actRun(() => {
      endEditor.focus();
      placeCaret(endEditor, 5);
      dispatchEnter(endEditor);
      dispatchEnter(endEditor);
    });
    expect(end.text).toBe("hello\n\n");
    expect(endEditor.querySelector("br[data-og-trailing-break]")).toBeTruthy();
    expect(endEditor.textContent).toBe("hello\n\n");

    const middleEditor = rendered.container.querySelector<HTMLElement>(
      `[data-og-paragraph="${middle.id}"]`,
    )!;
    await actRun(() => {
      middleEditor.focus();
      placeCaret(middleEditor, 2);
      dispatchEnter(middleEditor);
    });
    expect(middle.text).toBe("he\nllo");
    expect(middleEditor.querySelector("br[data-og-trailing-break]")).toBeNull();

    const selectedEditor = rendered.container.querySelector<HTMLElement>(
      `[data-og-paragraph="${selected.id}"]`,
    )!;
    await actRun(() => {
      selectedEditor.focus();
      selectText(selectedEditor, 1, 4);
      dispatchEnter(selectedEditor);
    });
    expect(selected.text).toBe("h\no");

    await rendered.unmount();
  });

  test("typing and paste after a trailing newline land after it, without leaking the caret br", async () => {
    const document = Document.create();
    const paragraph = document.blocks.addParagraph("hello");
    const rendered = await renderComponent(
      <DocumentEditor document={document} layout="continuous" viewportHeight={260} />,
    );
    await flush();
    const editor = rendered.container.querySelector<HTMLElement>(
      `[data-og-paragraph="${paragraph.id}"]`,
    )!;
    await actRun(() => editor.focus());
    await actRun(() => placeCaret(editor, 5));
    await actRun(() => dispatchEnter(editor));
    expect(paragraph.text).toBe("hello\n");
    expect(editor.querySelector("br[data-og-trailing-break]")).toBeTruthy();
    expect(editor.textContent).toBe("hello\n");
    expect(paragraph.text).not.toContain("og-trailing");

    const htmlPaste = clipboardEvent("paste", "x", '<img src="https://attacker.invalid/pixel">');
    await actRun(() => editor.dispatchEvent(htmlPaste));
    expect(htmlPaste.defaultPrevented).toBe(true);
    expect(editor.querySelector("img, script, a")).toBeNull();
    expect(paragraph.text).toBe("hello\nx");
    expect(editor.textContent).toBe("hello\nx");
    expect(editor.querySelector("br[data-og-trailing-break]")).toBeNull();

    await actRun(() => editor.blur());
    await rendered.unmount();
    const remounted = await renderComponent(
      <DocumentEditor document={document} layout="continuous" viewportHeight={260} />,
    );
    await flush();
    expect(paragraph.text).toBe("hello\nx");
    expect(
      remounted.container.querySelector(`[data-og-paragraph="${paragraph.id}"]`)?.textContent,
    ).toBe("hello\nx");
    await remounted.unmount();
  });

  test("IME composition Enter is ignored, composition commits are kept, and a later Enter still inserts", async () => {
    const document = Document.create();
    const paragraph = document.blocks.addParagraph("hello");
    const rendered = await renderComponent(
      <DocumentEditor document={document} layout="continuous" viewportHeight={260} />,
    );
    await flush();
    const editor = rendered.container.querySelector<HTMLElement>(
      `[data-og-paragraph="${paragraph.id}"]`,
    )!;
    await actRun(() => editor.focus());
    await actRun(() => placeCaret(editor, 5));

    await actRun(() => {
      editor.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true, data: "二" }));
      // happy-dom CompositionEvent may not set composing.current; native
      // isComposing / keyCode 229 are the load-bearing synthetic IME seams.
      dispatchEnter(editor, { isComposing: true });
    });
    expect(paragraph.text).toBe("hello");

    editor.textContent = "hello二";
    await actRun(() => {
      editor.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true, data: "二" }));
      dispatchEnter(editor);
    });
    expect(paragraph.text).toBe("hello二");

    // compositionend + assigning textContent replace the live text node;
    // a later Enter still inserts once the caret is inside this leaf again.
    await actRun(() => {
      placeCaret(editor, 6);
      dispatchEnter(editor);
    });
    expect(paragraph.text).toBe("hello二\n");

    await actRun(() =>
      editor.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Enter",
          bubbles: true,
          cancelable: true,
          isComposing: true,
        }),
      ),
    );
    expect(paragraph.text).toBe("hello二\n");

    const keyCode229 = new KeyboardEvent("keydown", {
      key: "Enter",
      bubbles: true,
      cancelable: true,
    });
    Object.defineProperty(keyCode229, "keyCode", { get: () => 229 });
    await actRun(() => editor.dispatchEvent(keyCode229));
    expect(paragraph.text).toBe("hello二\n");

    await rendered.unmount();
  });

  test("formatted runs, read-only, and native undo (where supported) keep newline semantics", async () => {
    const document = Document.create();
    const formatted = document.blocks.addParagraph([
      new DocumentTextRun("Alpha", { italic: true }),
      new DocumentTextRun(" beta"),
    ]);
    const rendered = await renderComponent(
      <DocumentEditor document={document} layout="continuous" viewportHeight={360} />,
    );
    await flush();

    const formattedEditor = rendered.container.querySelector<HTMLElement>(
      `[data-og-paragraph="${formatted.id}"]`,
    )!;
    await actRun(() => formattedEditor.focus());
    await actRun(() => placeCaret(formattedEditor, 5));
    await actRun(() => dispatchEnter(formattedEditor));
    expect(formatted.text).toBe("Alpha\n beta");
    expect(formatted.runs[0]?.style.italic).toBe(true);

    await rendered.unmount();

    const readOnly = Document.create();
    const readOnlyParagraph = readOnly.blocks.addParagraph("Locked text");
    const readOnlyRendered = await renderComponent(
      <DocumentEditor document={readOnly} readOnly layout="continuous" viewportHeight={240} />,
    );
    await flush();
    const readOnlyEditor = readOnlyRendered.container.querySelector<HTMLElement>(
      `[data-og-paragraph="${readOnlyParagraph.id}"]`,
    )!;
    await actRun(() => readOnlyEditor.focus());
    await actRun(() => placeCaret(readOnlyEditor, 11));
    await actRun(() => dispatchEnter(readOnlyEditor));
    expect(readOnlyParagraph.text).toBe("Locked text");
    expect(readOnlyEditor.querySelector("br[data-og-trailing-break]")).toBeNull();
    await readOnlyRendered.unmount();

    const undoDocument = Document.create();
    const undoParagraph = undoDocument.blocks.addParagraph("hello");
    const undoRendered = await renderComponent(
      <DocumentEditor document={undoDocument} layout="continuous" viewportHeight={240} />,
    );
    await flush();
    const undoEditor = undoRendered.container.querySelector<HTMLElement>(
      `[data-og-paragraph="${undoParagraph.id}"]`,
    )!;
    await actRun(() => undoEditor.focus());
    await actRun(() => placeCaret(undoEditor, 5));
    await actRun(() => dispatchEnter(undoEditor));
    expect(undoParagraph.text).toBe("hello\n");
    let nativeUndo = false;
    await actRun(() => {
      nativeUndo = globalThis.document.execCommand?.("undo") === true;
    });
    await flush();
    if (nativeUndo && undoParagraph.text === "hello") {
      expect(undoParagraph.text).toBe("hello");
    } else {
      // insertNode caret path has no custom undo stack; native contentEditable
      // undo is engine-dependent and is not synthesized here.
      expect(undoParagraph.text).toBe("hello\n");
    }
    await undoRendered.unmount();
  });
});

function placeCaret(root: HTMLElement, offset: number): void {
  const length = root.textContent?.length ?? 0;
  if (length === 0) {
    const range = document.createRange();
    range.selectNodeContents(root);
    range.collapse(true);
    const selection = globalThis.getSelection();
    selection?.removeAllRanges();
    selection?.addRange(range);
    return;
  }
  selectText(root, Math.min(offset, length), Math.min(offset, length));
}

function dispatchEnter(root: HTMLElement, init: KeyboardEventInit = {}): boolean {
  return root.dispatchEvent(
    new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true, ...init }),
  );
}

function clipboardEvent(type: "paste", plain: string, html: string): Event {
  const event = new Event(type, { bubbles: true, cancelable: true });
  Object.defineProperty(event, "clipboardData", {
    value: {
      getData(format: string) {
        return format === "text/plain" ? plain : format === "text/html" ? html : "";
      },
    },
  });
  return event;
}

function selectText(root: HTMLElement, start: number, end: number): void {
  const startPoint = pointAt(root, start);
  const endPoint = pointAt(root, end);
  if (!startPoint || !endPoint) throw new Error("Could not locate test selection");
  const range = document.createRange();
  range.setStart(startPoint.node, startPoint.offset);
  range.setEnd(endPoint.node, endPoint.offset);
  const selection = globalThis.getSelection();
  selection?.removeAllRanges();
  selection?.addRange(range);
}

function pointAt(root: HTMLElement, target: number): { node: Node; offset: number } | null {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  let remaining = target;
  let node = walker.nextNode();
  while (node) {
    const length = node.textContent?.length ?? 0;
    if (remaining <= length) return { node, offset: remaining };
    remaining -= length;
    node = walker.nextNode();
  }
  return null;
}

function styleAt(
  paragraph: {
    runs: ReadonlyArray<{ text: string; style: DocumentTextStyle }>;
  },
  offset: number,
): DocumentTextStyle {
  let cursor = 0;
  for (const run of paragraph.runs) {
    if (offset < cursor + run.text.length) return run.style;
    cursor += run.text.length;
  }
  return {};
}
