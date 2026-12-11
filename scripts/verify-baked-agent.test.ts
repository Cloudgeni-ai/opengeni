import { describe, expect, test } from "bun:test";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";

import { publicKeyLine, verifyBakedAgent } from "./verify-baked-agent";

const root = resolve(import.meta.dir, "..");
const asset = "opengeni-agent-x86_64-unknown-linux-musl";
const digest = "ab".repeat(32);

/** A minisign key pair and signer, the way the release signs agent files. */
function signer() {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const raw = publicKey.export({ format: "der", type: "spki" }).subarray(12);
  const keyId = Buffer.from("0123456789abcdef", "hex");
  const publicLine = Buffer.concat([Buffer.from("Ed"), keyId, raw]).toString("base64");
  const signFile = (bytes: Buffer, comment: string) => {
    const hash = createHash("blake2b512").update(bytes).digest();
    const signature = sign(null, hash, privateKey);
    const global = sign(null, Buffer.concat([signature, Buffer.from(comment)]), privateKey);
    return [
      "untrusted comment: signature from rsign secret key",
      Buffer.concat([Buffer.from("ED"), keyId, signature]).toString("base64"),
      `trusted comment: ${comment}`,
      global.toString("base64"),
      "",
    ].join("\n");
  };
  return { publicLine, signFile };
}

async function offered(
  bytes: Buffer,
  options: { signer?: ReturnType<typeof signer>; name?: string } = {},
) {
  const release = signer();
  const directory = await mkdtemp(join(tmpdir(), "verify-baked-agent-"));
  const keyFile = join(directory, "release.pub");
  await writeFile(keyFile, `untrusted comment: minisign public key\n${release.publicLine}\n`);
  await writeFile(join(directory, asset), bytes);
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  await writeFile(join(directory, `${asset}.sha256`), `${sha256}  ${asset}\n`);
  await writeFile(
    join(directory, `${asset}.minisig`),
    (options.signer ?? release).signFile(
      bytes,
      `timestamp:1767225600\tfile:/home/runner/work/agent/install/baked/${options.name ?? asset}\thashed`,
    ),
  );
  return { directory, keyFile };
}

describe("reusing a signed agent bake", () => {
  const agent = Buffer.concat([Buffer.from("\x7fELF..."), Buffer.from(digest), Buffer.from("...")]);

  test("accepts the release key's signature of a binary built from these inputs", async () => {
    const { directory, keyFile } = await offered(agent);
    try {
      await verifyBakedAgent(directory, asset, digest, keyFile);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  test("refuses another key, another file, other inputs, a wrong checksum or a link", async () => {
    const cases: Array<[string, (directory: string) => Promise<unknown>, string, string?]> = [
      ["other key", async () => {}, "signature doesn't match"],
      ["other inputs", async () => {}, "was not built from inputs", "cd".repeat(32)],
      [
        "checksum",
        (directory) =>
          writeFile(join(directory, `${asset}.sha256`), `${"0".repeat(64)}  ${asset}\n`),
        "does not match",
      ],
      [
        "replaced binary",
        (directory) => writeFile(join(directory, asset), Buffer.concat([agent, Buffer.from("!")])),
        "does not match",
      ],
      [
        "link",
        async (directory) => {
          await rm(join(directory, `${asset}.minisig`));
          await symlink("/etc/hostname", join(directory, `${asset}.minisig`));
        },
        "not a regular file",
      ],
      ["missing signature", (directory) => rm(join(directory, `${asset}.minisig`)), "missing"],
    ];
    for (const [name, mutate, message, inputs] of cases) {
      const { directory, keyFile } = await offered(
        agent,
        name === "other key" ? { signer: signer() } : {},
      );
      try {
        await mutate(directory);
        await expect(
          verifyBakedAgent(directory, asset, inputs ?? digest, keyFile),
          name,
        ).rejects.toThrow(message);
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    }
    // A signature for the other architecture's file cannot stand in.
    const { directory, keyFile } = await offered(agent, {
      name: "opengeni-agent-aarch64-unknown-linux-musl",
    });
    try {
      await expect(verifyBakedAgent(directory, asset, digest, keyFile)).rejects.toThrow(
        "different file",
      );
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  test("uses the pinned release key by default", async () => {
    const pinned = await readFile(join(root, "agent/install/opengeni-agent-minisign.pub"), "utf8");
    expect(publicKeyLine(pinned)).toMatch(/^RW[A-Za-z0-9+/]{54}$/u);
    const { directory } = await offered(agent);
    try {
      await expect(verifyBakedAgent(directory, asset, digest)).rejects.toThrow("different key");
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});

describe("the agent's input digest", () => {
  test("covers every source file the bake compiles or runs", async () => {
    const listed = Bun.spawnSync(["bash", "scripts/bake-agent.sh", "inputs", "--paths"], {
      cwd: root,
    });
    expect(listed.exitCode).toBe(0);
    const paths = listed.stdout.toString().trim().split("\n");
    const covered = (file: string) =>
      paths.some((path) => file === path || file.startsWith(`${path}/`));
    const tracked = new Set(
      Bun.spawnSync(["git", "ls-files", "-z"], { cwd: root }).stdout.toString().split("\0"),
    );
    // Bun's own record of every file each bundle or script reads. Files from
    // node_modules are covered by bun.lock; everything else must be a tracked
    // file under an input path.
    const entrypoints = [
      "packages/browserd/src/main.ts",
      "scripts/fetch-shell-tools.ts",
      "docker/distrust-embedded-roots.ts",
    ];
    const missing: string[] = [];
    for (const entrypoint of entrypoints) {
      expect(covered(entrypoint)).toBe(true);
      const result = await Bun.build({
        entrypoints: [join(root, entrypoint)],
        target: "bun",
        metafile: true,
        throw: false,
      });
      expect(result.success, result.logs.join("\n")).toBe(true);
      for (const input of Object.keys(result.metafile!.inputs)) {
        const file = relative(root, resolve(root, input));
        if (file.split("/").includes("node_modules")) continue;
        if (!covered(file) || !tracked.has(file)) missing.push(`${entrypoint}: ${file}`);
      }
    }
    expect(missing).toEqual([]);
    // The repository files the agent's build scripts read.
    const buildScript = await readFile(join(root, "agent/crates/opengeni-agent/build.rs"), "utf8");
    const named = [...buildScript.matchAll(/"((?:packages|scripts|docker|apps)\/[^"]+)"/gu)].map(
      (match) => match[1]!,
    );
    expect(named.length).toBeGreaterThan(0);
    expect(named.filter((file) => !covered(file))).toEqual([]);
  });
});
