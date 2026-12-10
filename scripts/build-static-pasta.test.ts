import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";

const root = resolve(import.meta.dir, "..");
const vendor = join(root, "agent/vendor/pasta");

describe("the pasta the Linux agent ships", () => {
  test("is the pinned static musl build the build script and the agent name", async () => {
    const script = await readFile(join(root, "scripts/build-static-pasta.sh"), "utf8");
    const version = /^PASST_VERSION=(\S+)$/mu.exec(script)?.[1];
    expect(version).toBe("2026_12_04.a39d958");
    // The inputs that decide the bytes: passt's release archive and the zig
    // toolchain, pinned as in ziglang.org's index (as for jq).
    expect(script).toContain(
      "PASST_SOURCE_SHA256=664e4c8dc7fddf7acc250685eeb39ab0fc4c9d4e3ea2ab135ec226f5d0864a50",
    );
    expect(script).toContain("ZIG_VERSION=0.16.0\n");
    expect(script).toContain(
      "ZIG_SHA256=70e49664a74374b48b51e6f3fdfbf437f6395d42509050588bd49abe52ba3d00",
    );
    // The agent embeds exactly the files the script writes.
    const build = await readFile(join(root, "agent/crates/opengeni-agent/build.rs"), "utf8");
    expect(build).toContain(`const PASTA_VERSION: &str = "${version}";`);

    const sums = (await readFile(join(vendor, "SHA256SUMS"), "utf8"))
      .trim()
      .split("\n")
      .map((line) => line.split(/\s+/u) as [string, string]);
    const machines = { x86_64: 62, aarch64: 183 } as const;
    expect(sums.map(([, name]) => name).sort()).toEqual(
      Object.keys(machines)
        .map((arch) => `pasta-${version}-${arch}-linux-musl`)
        .sort(),
    );
    for (const [arch, machine] of Object.entries(machines)) {
      const name = `pasta-${version}-${arch}-linux-musl`;
      const bytes = new Uint8Array(await readFile(join(vendor, name)));
      expect(createHash("sha256").update(bytes).digest("hex")).toBe(
        sums.find(([, file]) => file === name)![0],
      );
      const elf = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      expect(elf.getUint32(0, false)).toBe(0x7f454c46);
      expect(elf.getUint16(18, true)).toBe(machine);
      // Static: no program interpreter, so it runs on any distribution.
      const programHeaders = Number(elf.getBigUint64(32, true));
      const entrySize = elf.getUint16(54, true);
      const types = Array.from({ length: elf.getUint16(56, true) }, (_, index) =>
        elf.getUint32(programHeaders + index * entrySize, true),
      );
      expect(types.length).toBeGreaterThan(0);
      expect(types).not.toContain(3); // PT_INTERP
      const text = new TextDecoder("latin1").decode(bytes);
      expect(text.includes("GLIBC")).toBe(false);
      expect(text.includes(`${version}: %s`)).toBe(true);
    }
  });

  test("carries its license and the patches it is built with", async () => {
    const notice = await readFile(join(vendor, "NOTICE"), "utf8");
    expect(notice).toContain("GNU GENERAL PUBLIC LICENSE");
    expect(notice).toContain("Version 2, June 1991");
    expect(notice).toContain("Redistribution and use in source and binary forms");
    const patches = (await readdir(join(vendor, "patches"))).sort();
    expect(patches).toHaveLength(3);
    const readme = await readFile(join(vendor, "README.md"), "utf8");
    for (const patch of patches) expect(readme).toContain(`\`${patch.slice(0, 4)}\``);
  });
});
