// The check that no Windows program in the app needs the Visual C++
// Redistributable (scripts/windows-runtime-imports.ts).

import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { peImportedLibraries, SEPARATE_RUNTIME_DLL } from "../scripts/windows-runtime-imports";

/** A minimal PE32+ image with one section holding its import tables. */
function pe(imports: string[], delayed: string[]): Uint8Array {
  const bytes = new Uint8Array(0x400);
  const view = new DataView(bytes.buffer);
  const text = new TextEncoder();
  view.setUint16(0, 0x5a4d, true);
  view.setUint32(0x3c, 0x40, true);
  view.setUint32(0x40, 0x00004550, true);
  view.setUint16(0x44, 0x8664, true);
  view.setUint16(0x46, 1, true);
  view.setUint16(0x54, 240, true);
  const optional = 0x58;
  view.setUint16(optional, 0x20b, true);
  view.setUint32(optional + 108, 16, true);
  const section = optional + 240;
  const address = 0x1000;
  const raw = 0x200;
  view.setUint32(section + 8, 0x200, true);
  view.setUint32(section + 12, address, true);
  view.setUint32(section + 16, 0x200, true);
  view.setUint32(section + 20, raw, true);
  let names = 0x100;
  const writeName = (name: string) => {
    bytes.set(text.encode(`${name}\0`), raw + names);
    const rva = address + names;
    names += name.length + 1;
    return rva;
  };
  view.setUint32(optional + 112 + 8, address, true);
  imports.forEach((name, index) => view.setUint32(raw + index * 20 + 12, writeName(name), true));
  const delayTable = 0x80;
  if (delayed.length > 0) view.setUint32(optional + 112 + 13 * 8, address + delayTable, true);
  delayed.forEach((name, index) =>
    view.setUint32(raw + delayTable + index * 32 + 4, writeName(name), true),
  );
  return bytes;
}

test("reads a program's imported and delay-loaded DLLs", () => {
  expect(peImportedLibraries(pe(["KERNEL32.dll", "VCRUNTIME140.dll"], ["MSVCP140.dll"]))).toEqual([
    "KERNEL32.dll",
    "VCRUNTIME140.dll",
    "MSVCP140.dll",
  ]);
  expect(peImportedLibraries(pe(["KERNEL32.dll"], []))).toEqual(["KERNEL32.dll"]);
});

test("files that aren't programs are skipped", () => {
  expect(peImportedLibraries(new TextEncoder().encode("not a program"))).toBeNull();
  expect(peImportedLibraries(new Uint8Array(0))).toBeNull();
});

test("only the Visual C++ Redistributable's DLLs are refused", () => {
  for (const name of ["VCRUNTIME140.dll", "vcruntime140_1.dll", "MSVCP140.dll", "concrt140.dll"]) {
    expect(name).toMatch(SEPARATE_RUNTIME_DLL);
  }
  for (const name of ["KERNEL32.dll", "ucrtbase.dll", "api-ms-win-crt-runtime-l1-1-0.dll"]) {
    expect(name).not.toMatch(SEPARATE_RUNTIME_DLL);
  }
});

test("the helper links the C runtime statically on Windows", () => {
  const config = Bun.TOML.parse(
    readFileSync(join(import.meta.dirname, "..", "audio-capture", ".cargo", "config.toml"), "utf8"),
  ) as { target: Record<string, { rustflags: string[] }> };
  for (const target of ["x86_64-pc-windows-msvc", "aarch64-pc-windows-msvc"]) {
    expect(config.target[target]?.rustflags.join(" ")).toContain("target-feature=+crt-static");
  }
});
