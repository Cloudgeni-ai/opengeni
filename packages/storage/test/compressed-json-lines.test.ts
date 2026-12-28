import { describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import { createZstdCompress, createZstdDecompress } from "node:zlib";
import { readCompressedJsonLines, writeCompressedJsonLines } from "../src/compressed-json-lines";

describe("compressed JSON lines", () => {
  test("a file that fails while the producer is busy fails the write, removes both files and leaves nothing unhandled", async () => {
    const directory = await mkdtemp(join(tmpdir(), "compressed-json-lines-"));
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    try {
      // The outer file cannot be created, and it fails while the inner writer
      // is still working, as when the transcript fails during the bundle read.
      const outer = writeCompressedJsonLines(
        join(directory, "missing", "outer.zst"),
        (writeOuter) =>
          writeCompressedJsonLines(join(directory, "inner.zst"), async (writeInner) => {
            for (let i = 0; i < 20; i++) {
              await writeInner(`row ${i}`);
              await new Promise((resolve) => setTimeout(resolve, 10));
              await writeOuter(`line ${i}`);
            }
          }).then(() => undefined),
      );
      await expect(outer).rejects.toMatchObject({ code: "ENOENT" });
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(unhandled).toEqual([]);
      expect(await readdir(directory)).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
      await rm(directory, { recursive: true, force: true });
    }
  });

  test("lines written while another file is open come back as written", async () => {
    const directory = await mkdtemp(join(tmpdir(), "compressed-json-lines-"));
    try {
      const lines = Array.from({ length: 3000 }, (_, i) =>
        JSON.stringify({ i, text: "x".repeat(i % 97) }),
      );
      const outer = await writeCompressedJsonLines(
        join(directory, "outer.zst"),
        async (writeOuter) => {
          await writeCompressedJsonLines(join(directory, "inner.zst"), async (writeInner) => {
            for (const line of lines) {
              await writeInner(line);
              await writeOuter(line);
            }
          });
        },
      );
      const read: string[] = [];
      for await (const line of readCompressedJsonLines(outer.path)) read.push(line);
      expect(read).toEqual(lines);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  test("only a newline ends a line, whatever other separators the text holds", async () => {
    const directory = await mkdtemp(join(tmpdir(), "compressed-json-lines-"));
    try {
      const lines = [
        JSON.stringify({ text: "one\u2028two\u2029three\u0085four" }),
        JSON.stringify({ text: "\u2028" }),
        "",
        // Longer than one decompressed chunk, with characters of 3 and 4 bytes.
        JSON.stringify({ text: "a\u2028\u{1f600}é".repeat(60_000) }),
        JSON.stringify({ end: true }),
      ];
      const spool = await writeCompressedJsonLines(join(directory, "a.zst"), async (write) => {
        for (const line of lines) await write(line);
      });
      const read: string[] = [];
      for await (const line of readCompressedJsonLines(spool.path)) read.push(line);
      expect(read.length).toBe(lines.length);
      expect(read.every((line, index) => line === lines[index])).toBe(true);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  test("a file that cannot be read fails the read", async () => {
    const read = readCompressedJsonLines(join(tmpdir(), `missing-${crypto.randomUUID()}.zst`));
    await expect(read.next()).rejects.toMatchObject({ code: "ENOENT" });
  }, 5_000);

  test("content repeated far apart is stored about once, and a default decoder reads it back", async () => {
    const directory = await mkdtemp(join(tmpdir(), "compressed-json-lines-"));
    try {
      // About 8 MiB of incompressible lines, written twice: the second copy starts
      // further back than a level 9 default window reaches.
      const block = Array.from({ length: 3072 }, () =>
        JSON.stringify({ chunk: randomBytes(2048).toString("base64") }),
      );
      const lines = [...block, ...block];
      const spool = await writeCompressedJsonLines(join(directory, "far.zst"), async (write) => {
        for (const line of lines) await write(line);
      });
      const oneCopy = block.reduce((sum, line) => sum + line.length + 1, 0);
      expect(spool.byteSize).toBeLessThan(oneCopy * 1.1);

      const read: string[] = [];
      for await (const line of readCompressedJsonLines(spool.path)) read.push(line);
      expect(read).toEqual(lines);

      // A decoder with default settings (as any other reader would use) accepts it.
      const plain = join(directory, "far.jsonl");
      await pipeline(
        createReadStream(spool.path),
        createZstdDecompress(),
        createWriteStream(plain),
      );
      expect(await Bun.file(plain).text()).toBe(`${lines.join("\n")}\n`);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  test("files written with the previous settings still read back", async () => {
    const directory = await mkdtemp(join(tmpdir(), "compressed-json-lines-"));
    try {
      const lines = Array.from({ length: 500 }, (_, i) => JSON.stringify({ i }));
      const path = join(directory, "old.zst");
      const compress = createZstdCompress();
      const done = pipeline(compress, createWriteStream(path));
      compress.end(`${lines.join("\n")}\n`);
      await done;
      const read: string[] = [];
      for await (const line of readCompressedJsonLines(path)) read.push(line);
      expect(read).toEqual(lines);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});
