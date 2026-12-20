import { describe, expect, test } from "bun:test";
import { DATASETS, parseCorpusLine, parseQrels, parseQueryLine } from "./beir-datasets";

describe("BEIR files", () => {
  test("corpus lines", () => {
    expect(parseCorpusLine('{"_id": "3", "title": "", "text": "Some text"}')).toEqual({
      id: "3",
      title: "",
      text: "Some text",
    });
    expect(parseCorpusLine('{"_id": "doc0", "text": "No title"}').title).toBe("");
    expect(() => parseCorpusLine('{"_id": 3, "text": "x"}')).toThrow();
  });
  test("query lines", () => {
    expect(parseQueryLine('{"_id": "8", "text": "How do I?", "metadata": {}}')).toEqual({
      id: "8",
      text: "How do I?",
    });
    expect(() => parseQueryLine('{"_id": "8"}')).toThrow();
  });
  test("qrels with a header, grades and several documents per query", () => {
    const qrels = parseQrels(
      "query-id\tcorpus-id\tscore\n8\t566392\t1\n8\t65404\t1\n15\t325273\t2\n",
    );
    expect(qrels.get("8")).toEqual(
      new Map([
        ["566392", 1],
        ["65404", 1],
      ]),
    );
    expect(qrels.get("15")?.get("325273")).toBe(2);
    expect(() => parseQrels("query-id\tcorpus-id\tscore\n8\t1\n")).toThrow();
  });
  test("every dataset names its source, checksum and license", () => {
    for (const info of Object.values(DATASETS)) {
      expect(info.url).toStartWith("https://");
      expect(info.md5).toMatch(/^[0-9a-f]{32}$/);
      expect(info.license.length).toBeGreaterThan(10);
    }
  });
});
