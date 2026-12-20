/**
 * The BEIR datasets this eval uses: where they come from, their licenses, and
 * how their files are read. Data is downloaded at run time into the cache
 * directory, checked against BEIR's published MD5 and never committed.
 */
import { createHash } from "node:crypto";
import { createReadStream, existsSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import type { Qrels } from "./beir-metrics";

export type DatasetName = "fiqa" | "nq";

export type DatasetInfo = {
  name: DatasetName;
  title: string;
  url: string;
  md5: string;
  /** As BEIR's distribution states it, and the original where known. */
  license: string;
  split: "test";
};

export const DATASETS: Record<DatasetName, DatasetInfo> = {
  fiqa: {
    name: "fiqa",
    title: "FiQA-2018 (financial opinion question answering)",
    url: "https://public.ukp.informatik.tu-darmstadt.de/thakur/BEIR/datasets/fiqa.zip",
    md5: "17918ed23cd04fb15047f73e6c3bd9d9",
    license:
      "CC BY-SA 4.0 as distributed by BEIR (Hugging Face card BeIR/fiqa); the original FiQA 2018 challenge data states no license.",
    split: "test",
  },
  nq: {
    name: "nq",
    title: "Natural Questions (Wikipedia passages)",
    url: "https://public.ukp.informatik.tu-darmstadt.de/thakur/BEIR/datasets/nq.zip",
    md5: "d4d3d2e48787a744b6f6e691ff534307",
    license:
      "CC BY-SA 4.0 as distributed by BEIR (Hugging Face card BeIR/nq); Google released Natural Questions under CC BY-SA 3.0.",
    split: "test",
  },
};

export type Passage = { id: string; title: string; text: string };

/** One line of a BEIR corpus.jsonl. */
export function parseCorpusLine(line: string): Passage {
  const value = JSON.parse(line) as { _id?: unknown; title?: unknown; text?: unknown };
  if (typeof value._id !== "string" || typeof value.text !== "string")
    throw new Error("a corpus line needs a string _id and text");
  return {
    id: value._id,
    title: typeof value.title === "string" ? value.title : "",
    text: value.text,
  };
}

/** One line of a BEIR queries.jsonl. */
export function parseQueryLine(line: string): { id: string; text: string } {
  const value = JSON.parse(line) as { _id?: unknown; text?: unknown };
  if (typeof value._id !== "string" || typeof value.text !== "string")
    throw new Error("a query line needs a string _id and text");
  return { id: value._id, text: value.text };
}

/** A BEIR qrels TSV: a header, then query-id, corpus-id, score. */
export function parseQrels(text: string): Qrels {
  const qrels: Qrels = new Map();
  const lines = text.split(/\r?\n/).filter((line) => line.trim());
  for (const [index, line] of lines.entries()) {
    const [query, document, score] = line.split("\t");
    if (index === 0 && query === "query-id") continue;
    const grade = Number(score);
    if (!query || !document || !Number.isFinite(grade))
      throw new Error(`qrels line ${index + 1} is not query-id, corpus-id, score`);
    const judged = qrels.get(query) ?? new Map<string, number>();
    judged.set(document, grade);
    qrels.set(query, judged);
  }
  return qrels;
}

export async function* readLines(path: string): AsyncGenerator<string> {
  const lines = createInterface({ input: createReadStream(path), crlfDelay: Infinity });
  for await (const line of lines) if (line.trim()) yield line;
}

async function md5Of(path: string): Promise<string> {
  const hash = createHash("md5");
  for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer);
  return hash.digest("hex");
}

/**
 * The dataset's extracted directory under `<cache>/datasets/<name>/<name>`,
 * downloading and checking it first when it is not there. The zip is removed
 * after extraction to save disk.
 */
export async function ensureDataset(cacheDir: string, name: DatasetName): Promise<string> {
  const info = DATASETS[name];
  const parent = join(cacheDir, "datasets", name);
  const directory = join(parent, name);
  if (existsSync(join(directory, "corpus.jsonl"))) return directory;
  mkdirSync(parent, { recursive: true });
  const zip = join(parent, `${name}.zip`);
  console.error(`Downloading ${info.title} from ${info.url}`);
  const download = Bun.spawnSync(
    ["curl", "-fL", "--retry", "5", "-C", "-", "-sS", "-o", zip, info.url],
    { stdout: "inherit", stderr: "inherit" },
  );
  if (download.exitCode !== 0) throw new Error(`downloading ${info.url} failed`);
  const md5 = await md5Of(zip);
  if (md5 !== info.md5) {
    rmSync(zip, { force: true });
    throw new Error(`${name}.zip has MD5 ${md5}, not BEIR's ${info.md5}; removed it`);
  }
  const unzip = Bun.spawnSync(["unzip", "-q", "-o", zip, "-d", parent], {
    stdout: "inherit",
    stderr: "inherit",
  });
  if (unzip.exitCode !== 0 || !existsSync(join(directory, "corpus.jsonl")))
    throw new Error(`extracting ${zip} failed`);
  rmSync(zip, { force: true });
  return directory;
}
