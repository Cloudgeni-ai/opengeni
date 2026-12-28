import { describe, expect, test } from "bun:test";

import { spokenLinkText } from "../src/spoken-text";

const ID = "0f8fad5b-d9cb-469f-a165-70867728950e";

describe("text for a realtime voice", () => {
  test.each([
    ["[Final report](https://example.com/a/b?c=1&d=2) is ready.", "Final report (link) is ready."],
    [`Open [the plan](artifact:${ID}).`, "Open the plan (file)."],
    [`Ask in [Roof repair](session:${ID}).`, "Ask in Roof repair (chat)."],
    ["See [app.py](sandbox:/workspace/app.py:12).", "See app.py (file)."],
    ["See [My file](<sandbox:/workspace/My file.ts:3>).", "See My file (file)."],
    ['[Guide](https://example.com/guide "The guide")', "Guide (link)"],
    ["[Wiki](https://example.com/wiki/Roof_(building)) says", "Wiki (link) says"],
    ["[a [nested] label](/docs/page)", "a [nested] label (link)"],
    ["| [Offer 12](https://example.com/12) | 4,500 |", "| Offer 12 (link) | 4,500 |"],
    ["[one](https://a.example/1), [two](https://a.example/2)", "one (link), two (link)"],
  ])("a link becomes its label and a word that says it is there: %s", (text, spoken) => {
    expect(spokenLinkText(text)).toBe(spoken);
  });

  test.each([
    ["Preview: https://example.com/a/b?c=1. Look at it.", "Preview: (link). Look at it."],
    ["(see https://example.com/a/b)", "(see (link))"],
    ["https://example.com/wiki/Roof_(building)", "(link)"],
    ["**https://example.com/a/b**", "**(link)**"],
    ["<https://example.com/a/b>", "(link)"],
    ["www.example.com/a/b, then", "(link), then"],
    ["http://127.0.0.1:3000/x", "(link)"],
    [`artifact:${ID}`, "(file)"],
    [`session:${ID}`, "(chat)"],
    ["sandbox:/workspace/out.pdf", "(file)"],
    ["file:///home/me/out.pdf", "(file)"],
    ["[https://example.com/a/b](https://example.com/a/b)", "(link)"],
    ["[example.com/a/b](https://example.com/a/b)", "(link)"],
    ["[](https://example.com/a/b)", "(link)"],
    [`See example:project/${ID}/deviations.`, "See (link)."],
    ["«https://example.com/a/b»", "«(link)»"],
    ["mailto:kari@example.com?subject=Roof", "kari@example.com"],
    ["[Kari](mailto:kari@example.com)", "Kari"],
    ["[https://example.com](https://example.com/a/b)", "example.com (link)"],
  ])("an address without a label becomes a short word: %s", (text, spoken) => {
    expect(spokenLinkText(text)).toBe(spoken);
  });

  test.each([
    ["https://www.example.com", "example.com (link)"],
    ["[https://www.example.com](https://www.example.com)", "example.com (link)"],
    ["[See https://www.example.com](https://www.example.com)", "See example.com (link)"],
    ["Order at https://example.com/.", "Order at example.com (link)."],
  ])("a site's front page keeps its name: %s", (text, spoken) => {
    expect(spokenLinkText(text)).toBe(spoken);
  });

  test.each([
    ["![The roof](https://example.com/roof.png)", "The roof (image)"],
    ["![](https://example.com/roof.png)", "(image)"],
    [`![Quarterly report](artifact:${ID})`, "Quarterly report (file)"],
    [`![](artifact:${ID})`, "(file)"],
    ["[![The roof](https://example.com/s.png)](https://example.com/roof)", "The roof (link)"],
    ["data:image/png;base64,iVBORw0KGgo=", "(image)"],
  ])("an image becomes its description: %s", (text, spoken) => {
    expect(spokenLinkText(text)).toBe(spoken);
  });

  test("text escaped for XML or quoted as JSON keeps its structure", () => {
    expect(
      spokenLinkText(
        "<text>[Offer](https://example.com/a?b=1&amp;c=2) or &lt;https://example.com/a&gt;</text>",
      ),
    ).toBe("<text>Offer (link) or (link)</text>");
    expect(spokenLinkText("<text>https://example.com/a/b</text>")).toBe("<text>(link)</text>");
    expect(spokenLinkText("[My file](&lt;sandbox:/a b.ts&gt;)")).toBe("My file (file)");
    const reason = "Look at https://example.com/a/b\nthen call";
    expect(JSON.parse(spokenLinkText(JSON.stringify(reason)))).toBe("Look at (link)\nthen call");
    expect(spokenLinkText(String.raw`"See:\nhttps://example.com/a/b"`)).toBe(
      String.raw`"See:\n(link)"`,
    );
    expect(spokenLinkText(String.raw`"See \u003chttps://example.com/a/b\u003e"`)).toBe(
      String.raw`"See \u003c(link)\u003e"`,
    );
  });

  test("a link that was cut off is not read aloud either", () => {
    expect(spokenLinkText("[Final report](https://example.com/a/b/c")).toBe(
      "[Final report]((link)",
    );
  });

  test.each([
    "The meeting is at 10:30, room 4.2 (second floor).",
    "Take items[0](first) and call f[x](y).",
    "- [x] Done\n- [ ] Not done",
    "data: 5, file: none, session: open, http: off",
    "Write to kari@example.com or read example.com.",
    "<session_tool_approval_request>\n  <id>call_1</id>\n</session_tool_approval_request>",
    "| Name | Price |\n| --- | ---: |\n| Roof | 4,500 |",
    "",
  ])("other text is left as it is: %s", (text) => {
    expect(spokenLinkText(text)).toBe(text);
  });

  test("applying it twice changes nothing more", () => {
    const once = spokenLinkText(
      `[a](https://example.com/1) https://example.com/2 artifact:${ID} https://example.com [plan](artifact:${ID}) [![roof](https://example.com/r.png)](https://example.com/3) [![](https://example.com/r.png)](https://example.com/4)`,
    );
    expect(spokenLinkText(once)).toBe(once);
  });

  test.each([
    ["", "["],
    ["", "!["],
    ["", "[a]("],
    ["", "[a](<"],
    ["", "[[a]"],
    ["", "https://"],
    ["", "("],
    ["", "[a](x("],
    ["", "[a](&lt;"],
    ["", "<https:"],
    ["", "mailto:"],
    ["", "ab:/"],
    ["https://x", ")"],
    ["https://x", "."],
    ["ab:", "a/"],
  ])("a long run is handled quickly: %s%s", (start, piece) => {
    const text = start + piece.repeat(Math.floor(131_072 / piece.length));
    const started = performance.now();
    spokenLinkText(text);
    expect(performance.now() - started).toBeLessThan(2_000);
  });
});
