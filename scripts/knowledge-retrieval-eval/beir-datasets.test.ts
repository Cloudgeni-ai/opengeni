import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DATASETS,
  datasetReady,
  parseCorpusLine,
  parseQrels,
  parseQueryLine,
  publishExtractedDataset,
} from "./beir-datasets";

const directories: string[] = [];
afterAll(() => {
  for (const directory of directories) rmSync(directory, { recursive: true, force: true });
});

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

describe("extracting a dataset", () => {
  /** What unzip leaves: `<into>/<name>/` with the files listed. */
  function write(into: string, files: string[]) {
    for (const file of files) {
      const path = join(into, "fiqa", file);
      mkdirSync(join(path, ".."), { recursive: true });
      writeFileSync(path, "{}\n");
    }
  }
  const all = ["corpus.jsonl", "queries.jsonl", "qrels/test.tsv"];

  test("an interrupted extraction leaves nothing a later run would use", () => {
    const parent = mkdtempSync(join(tmpdir(), "beir-dataset-test-"));
    directories.push(parent);
    const directory = join(parent, "fiqa");
    expect(() =>
      publishExtractedDataset(parent, "fiqa", (into) => {
        write(into, ["corpus.jsonl"]);
        throw new Error("No space left on device");
      }),
    ).toThrow(/No space left/);
    expect(existsSync(directory)).toBe(false);
    expect(datasetReady(directory)).toBe(false);
    expect(readdirSync(parent)).toEqual([]);

    expect(publishExtractedDataset(parent, "fiqa", (into) => write(into, all))).toBe(directory);
    expect(datasetReady(directory)).toBe(true);
    expect(existsSync(join(directory, "qrels", "test.tsv"))).toBe(true);
    expect(readdirSync(parent)).toEqual(["fiqa"]);
  });

  test("an extraction missing a file the eval reads is not published", () => {
    const parent = mkdtempSync(join(tmpdir(), "beir-dataset-test-"));
    directories.push(parent);
    expect(() =>
      publishExtractedDataset(parent, "fiqa", (into) =>
        write(into, ["corpus.jsonl", "queries.jsonl"]),
      ),
    ).toThrow(/has no qrels\/test.tsv/);
    expect(datasetReady(join(parent, "fiqa"))).toBe(false);
  });

  test("a directory without the marker is not a cache hit, and is replaced", () => {
    const parent = mkdtempSync(join(tmpdir(), "beir-dataset-test-"));
    directories.push(parent);
    // What an older or interrupted run left: a corpus file and nothing else.
    write(parent, ["corpus.jsonl"]);
    expect(datasetReady(join(parent, "fiqa"))).toBe(false);
    publishExtractedDataset(parent, "fiqa", (into) => write(into, all));
    expect(datasetReady(join(parent, "fiqa"))).toBe(true);
  });
});
