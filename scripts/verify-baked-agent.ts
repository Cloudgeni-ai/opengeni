// Decides whether an earlier signed agent bake may stand in for compiling one
// (scripts/bake-agent.sh, OGE_BAKE_REUSE_DIR):
//
//   bun scripts/verify-baked-agent.ts <dir> <asset> <input-digest> [<public-key-file>]
//
// <dir> holds <asset>, <asset>.sha256 and <asset>.minisig. It exits 0 only when
// all three are regular files, the checksum names the asset and matches it,
// the release key (agent/install/opengeni-agent-minisign.pub by default) signed
// exactly this file under this name, and the binary carries <input-digest>,
// the OPENGENI_RUNTIME_BUILD_ID it was compiled with. Only a bake of the same
// inputs carries that digest, and only the protected signing step can produce
// the signature, so neither a stale nor a substituted binary passes.
import { createHash } from "node:crypto";
import { lstat, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";

import { signedHash, verifyAgentSignature } from "../packages/agent-host/src/agent-download";

const PINNED_KEY = resolve(import.meta.dir, "../agent/install/opengeni-agent-minisign.pub");

/** The pinned public key line: the last non-comment line of a minisign `.pub` file. */
export function publicKeyLine(text: string): string {
  const line = text
    .split(/\r?\n/u)
    .map((entry) => entry.trim())
    .filter((entry) => entry !== "" && !entry.startsWith("untrusted comment:"))
    .at(-1);
  if (!line) throw new Error("the public key file holds no key");
  return line;
}

/** Throws with the reason the offered bake cannot be reused. */
export async function verifyBakedAgent(
  directory: string,
  asset: string,
  inputDigest: string,
  publicKeyFile = PINNED_KEY,
): Promise<void> {
  if (!/^[0-9a-f]{64}$/u.test(inputDigest)) throw new Error("the input digest is malformed");
  if (!/^opengeni-agent-[a-z0-9_]+-[a-z0-9_-]+$/u.test(asset)) {
    throw new Error(`${asset} is not an agent asset name`);
  }
  for (const name of [asset, `${asset}.sha256`, `${asset}.minisig`]) {
    const entry = await lstat(join(directory, name)).catch(() => null);
    if (!entry?.isFile()) throw new Error(`${name} is missing or not a regular file`);
  }
  const bytes = await readFile(join(directory, asset));
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const checksum = await readFile(join(directory, `${asset}.sha256`), "utf8");
  if (checksum !== `${sha256}  ${asset}\n`) {
    throw new Error(`${asset}.sha256 does not match ${asset}`);
  }
  const hash = signedHash();
  hash.update(bytes);
  verifyAgentSignature(
    publicKeyLine(await readFile(publicKeyFile, "utf8")),
    await readFile(join(directory, `${asset}.minisig`), "utf8"),
    hash.digest(),
    asset,
  );
  if (!bytes.includes(Buffer.from(inputDigest, "latin1"))) {
    throw new Error(`${asset} was not built from inputs ${inputDigest}`);
  }
}

if (import.meta.main) {
  const [directory, asset, inputDigest, publicKeyFile] = process.argv.slice(2);
  if (!directory || !asset || !inputDigest) {
    console.error(
      "usage: bun scripts/verify-baked-agent.ts <dir> <asset> <input-digest> [<public-key-file>]",
    );
    process.exit(2);
  }
  try {
    await verifyBakedAgent(directory, asset, inputDigest, publicKeyFile);
  } catch (error) {
    console.error(`verify-baked-agent: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
}
