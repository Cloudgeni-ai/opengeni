import { describe, expect, test } from "bun:test";
import type { FileAsset } from "@opengeni/contracts";
import { LiteParseDocumentParser } from "../src/parsing";

const parse = async (bytes: Uint8Array, filename = "notes.txt", contentType = "text/plain") =>
  (await new LiteParseDocumentParser().parse(bytes, { filename, contentType } as FileAsset)).text;
const utf8 = (text: string) => new TextEncoder().encode(text);
const latin1 = (text: string) => new Uint8Array(Buffer.from(text, "latin1"));
const utf16le = (text: string) => new Uint8Array(Buffer.from(text, "utf16le"));
const utf16be = (text: string) => new Uint8Array(Buffer.from(text, "utf16le").swap16());

describe("text file encodings", () => {
  test("reads UTF-8 exactly and leaves out a byte order mark", async () => {
    expect(await parse(utf8("  blåbær 😀\r\n\u0000x "))).toBe("  blåbær 😀\r\n\u0000x ");
    expect(await parse(utf8("\ufeffnavn;pris"), "export.csv", "text/csv")).toBe("navn;pris");
  });

  test("reads UTF-16 marked by its byte order mark or its content type", async () => {
    expect(await parse(utf16le("\ufeffblåbær 😀"))).toBe("blåbær 😀");
    expect(await parse(utf16be("\ufeffblåbær 😀"))).toBe("blåbær 😀");
    expect(await parse(utf16le("blåbær"), "a.txt", "text/plain; charset=utf-16le")).toBe("blåbær");
  });

  test("reads UTF-16 without a byte order mark", async () => {
    expect(await parse(utf16le("blåbær på fjellet"))).toBe("blåbær på fjellet");
    expect(await parse(utf16be("blåbær på fjellet"))).toBe("blåbær på fjellet");
  });

  test("reads Windows-1252 and declared legacy encodings", async () => {
    expect(await parse(latin1("blåbær på fjellet"))).toBe("blåbær på fjellet");
    expect(await parse(new Uint8Array([0x80, 0x20, 0x35]))).toBe("€ 5");
    expect(
      await parse(new Uint8Array([0xf0, 0xd2, 0xc9]), "a.txt", 'text/plain; charset="koi8-r"'),
    ).toBe("При");
  });

  test("prefers valid UTF-8 over a wrong label and ignores an unknown one", async () => {
    expect(await parse(utf8("blåbær"), "a.txt", "text/plain; charset=iso-8859-1")).toBe("blåbær");
    expect(await parse(latin1("blåbær"), "a.txt", "text/plain; charset=nonsense")).toBe("blåbær");
  });

  test("one damaged byte does not change the rest of a UTF-8 file", async () => {
    expect(await parse(new Uint8Array([...utf8("blåbær på "), 0xe5]), "app.log")).toBe(
      "blåbær på \ufffd",
    );
  });
});

describe("text files without a known type", () => {
  test("reads source and configuration files as text", async () => {
    const sql = "select navn -- blåbær\nfrom kunder;";
    expect(await parse(utf8(sql), "report.sql", "application/octet-stream")).toBe(sql);
    expect(await parse(utf8("[a]\nb = 1\n"), "app.toml", "application/octet-stream")).toBe(
      "[a]\nb = 1\n",
    );
  });

  test("still refuses unknown binary files", async () => {
    await expect(
      parse(new Uint8Array([1, 0, 0x61, 0x62]), "a.bin", "application/octet-stream"),
    ).rejects.toThrow("unsupported file format");
  });
});
