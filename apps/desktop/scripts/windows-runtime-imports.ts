// Windows programs in the app must not need the Visual C++ Redistributable:
// a clean Windows installation doesn't have it, and a program that imports
// one of its DLLs (VCRUNTIME140.dll, MSVCP140.dll, ...) fails to start there.
// This reads the import tables of every .exe, .dll and .node file under the
// given folders, including delay-loaded imports, and fails if any of them
// names such a DLL. The Universal C Runtime (ucrtbase.dll, api-ms-win-crt-*)
// is part of Windows 10 and later, so it is allowed.
//
//   bun scripts/windows-runtime-imports.ts <folder or file>...

import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

/** DLLs that come only with the Visual C++ Redistributable. */
export const SEPARATE_RUNTIME_DLL = /^(?:vcruntime|msvcp|concrt|vccorlib|vcomp|vcamp|mfc)\d/i;

const PROGRAM = /\.(?:exe|dll|node)$/i;

/**
 * The DLL names a Windows program imports, normal and delay-loaded, or null
 * when the bytes aren't a PE image.
 */
export function peImportedLibraries(bytes: Uint8Array): string[] | null {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const fits = (offset: number, length: number) =>
    offset >= 0 && length >= 0 && offset + length <= bytes.byteLength;
  if (!fits(0, 0x40) || view.getUint16(0, true) !== 0x5a4d) return null;
  const pe = view.getUint32(0x3c, true);
  if (!fits(pe, 24) || view.getUint32(pe, true) !== 0x00004550) return null;
  const sectionCount = view.getUint16(pe + 6, true);
  const optionalSize = view.getUint16(pe + 20, true);
  const optional = pe + 24;
  if (!fits(optional, optionalSize) || optionalSize < 2) return null;
  const magic = view.getUint16(optional, true);
  const directories = magic === 0x20b ? optional + 112 : magic === 0x10b ? optional + 96 : -1;
  if (directories < 0) return null;
  const directoryCount = view.getUint32(directories - 4, true);
  const sections: { address: number; size: number; offset: number }[] = [];
  for (let index = 0; index < sectionCount; index += 1) {
    const header = optional + optionalSize + index * 40;
    if (!fits(header, 40)) return null;
    sections.push({
      address: view.getUint32(header + 12, true),
      size: Math.max(view.getUint32(header + 8, true), view.getUint32(header + 16, true)),
      offset: view.getUint32(header + 20, true),
    });
  }
  const fileOffset = (rva: number) => {
    const section = sections.find((s) => rva >= s.address && rva < s.address + s.size);
    return section ? rva - section.address + section.offset : -1;
  };
  const name = (rva: number) => {
    const start = fileOffset(rva);
    if (!fits(start, 1)) throw new Error(`import name outside the file (RVA ${rva})`);
    const end = bytes.indexOf(0, start);
    return new TextDecoder("latin1").decode(bytes.subarray(start, end < 0 ? undefined : end));
  };
  const directory = (index: number) =>
    index < directoryCount ? view.getUint32(directories + index * 8, true) : 0;
  const libraries: string[] = [];
  // The import table (directory 1): 20-byte descriptors, the name's RVA at
  // +12, ending with an all-zero descriptor.
  // The delay-load table (directory 13): 32-byte descriptors, the name's RVA
  // at +4, ending with a zero name.
  for (const [index, size, nameAt] of [
    [1, 20, 12],
    [13, 32, 4],
  ] as const) {
    const table = directory(index);
    if (table === 0) continue;
    for (let entry = fileOffset(table); ; entry += size) {
      if (!fits(entry, size)) throw new Error(`import table outside the file (directory ${index})`);
      const nameRva = view.getUint32(entry + nameAt, true);
      if (nameRva === 0) break;
      libraries.push(name(nameRva));
    }
  }
  return libraries;
}

function* programs(path: string): Generator<string> {
  if (statSync(path).isDirectory()) {
    for (const entry of readdirSync(path)) yield* programs(join(path, entry));
  } else if (PROGRAM.test(path)) {
    yield path;
  }
}

/** Every program under the paths that imports a Visual C++ Redistributable DLL. */
export function separateRuntimeImports(paths: string[]): {
  programs: number;
  findings: { file: string; library: string }[];
} {
  let count = 0;
  const findings: { file: string; library: string }[] = [];
  for (const path of paths) {
    for (const file of programs(path)) {
      const libraries = peImportedLibraries(readFileSync(file));
      if (libraries === null) continue;
      count += 1;
      for (const library of libraries) {
        if (SEPARATE_RUNTIME_DLL.test(library)) findings.push({ file, library });
      }
    }
  }
  return { programs: count, findings };
}

if (import.meta.main) {
  const paths = process.argv.slice(2);
  if (paths.length === 0) {
    console.error("usage: bun scripts/windows-runtime-imports.ts <folder or file>...");
    process.exit(2);
  }
  const result = separateRuntimeImports(paths);
  if (result.programs === 0) {
    console.error(`No Windows programs found in ${paths.join(", ")}.`);
    process.exit(1);
  }
  for (const { file, library } of result.findings) {
    console.error(`${file} needs ${library}, from the Visual C++ Redistributable.`);
  }
  if (result.findings.length > 0) process.exit(1);
  console.log(`${result.programs} Windows programs need no Visual C++ Redistributable.`);
}
