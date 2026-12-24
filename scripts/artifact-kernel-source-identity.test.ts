import { blake3 } from "@noble/hashes/blake3";
import { afterEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import {
  artifactKernelSourceIdentity,
  assertKernelSourceIdentity,
} from "./artifact-kernel-source-identity";

const repositoryRoot = resolve(import.meta.dir, "..");
const roots: string[] = [];

afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

test("a module file sorts after the folder of the same name, as in build.rs", async () => {
  const root = await mkdtemp(join(tmpdir(), "kernel-source-identity-"));
  roots.push(root);
  // The order Rust gives these paths. As plain strings, `src/x.rs` would come before `src/x/a.rs`.
  const ordered = [
    "Cargo.lock",
    "Cargo.toml",
    "bindings/protocol/Cargo.lock",
    "bindings/protocol/Cargo.toml",
    "bindings/protocol/build.rs",
    "bindings/protocol/src/lib.rs",
    "src/x/a.rs",
    "src/x/b/c.rs",
    "src/x/b.rs",
    "src/x.rs",
    "src/x_y.rs",
  ];
  const expected = blake3.create({});
  for (const path of ordered) {
    const file = join(root, "packages/artifact-tool/kernel", path);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, `// ${path}\n`);
    expected.update(new TextEncoder().encode(`${path}\0// ${path}\n`));
    expected.update(new Uint8Array([255]));
  }
  expect(await artifactKernelSourceIdentity(root)).toBe(
    Buffer.from(expected.digest()).toString("hex"),
  );
});

// build.rs wrote the hash in these packages, so this also compares the two implementations on
// the real kernel. The full byte rebuild needs Docker and runs in Batch CI only.
for (const modality of ["document", "presentation", "spreadsheet"]) {
  test(`the committed ${modality} WASM package is built from this kernel source`, async () => {
    const receipt = JSON.parse(
      await readFile(
        join(
          repositoryRoot,
          `packages/artifact-kernel-wasm-${modality}/dist/artifact-kernel-runtime.json`,
        ),
        "utf8",
      ),
    ) as { runtimeIdentity: { buildIdentity: string } };
    const source = await artifactKernelSourceIdentity(repositoryRoot);
    // On failure: bun scripts/rebuild-artifact-kernel-wasm-packages.ts --write
    expect(receipt.runtimeIdentity.buildIdentity).toContain(`;source=${source};toolchain=`);
    assertKernelSourceIdentity(receipt.runtimeIdentity.buildIdentity, source);
  });
}
