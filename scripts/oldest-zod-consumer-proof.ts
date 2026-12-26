/**
 * Prove that every published package accepting the oldest supported zod also
 * loads with it. The range alone doesn't show that: a package can accept a
 * version and still call something only newer versions support. Packages that
 * pin their own zod, such as the runtime, keep that copy, as in a real install.
 */
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  OLDEST_SUPPORTED_ZOD,
  PUBLISHED_DEP_FIELDS,
  publishableWorkspacePackages,
  workspaceDependencyNames,
} from "./publishable-workspaces";

export type OldestZodConsumerInput = {
  root: string;
  stage: (packageDirectory: string) => Promise<{ tarball: string }>;
  run: (command: string[], cwd: string) => Promise<unknown>;
};

const loadSource = `import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";

const [name, expectedZod, ...specifiers] = process.argv.slice(2);
const manifest = join(import.meta.dirname, "node_modules", name, "package.json");
const zodManifest = createRequire(manifest).resolve("zod/package.json");
const zod = JSON.parse(readFileSync(zodManifest, "utf8")).version;
if (zod !== expectedZod) throw new Error(\`\${name} resolved zod \${zod}, expected \${expectedZod}\`);
for (const specifier of specifiers) await import(specifier);
console.log(\`OLDEST_ZOD_LOAD_OK \${name} exports=\${specifiers.length} zod=\${zod}\`);
process.exit(0);
`;

export async function proveOldestZodConsumer(input: OldestZodConsumerInput): Promise<void> {
  const published = publishableWorkspacePackages();
  const byName = new Map(published.map((pkg) => [pkg.name, pkg]));
  const accepting = published.filter((pkg) =>
    PUBLISHED_DEP_FIELDS.some((field) => {
      const range = pkg.packageJson[field]?.zod;
      return range !== undefined && Bun.semver.satisfies(OLDEST_SUPPORTED_ZOD, range);
    }),
  );
  const files: Record<string, string> = {};
  // A Set visits names added while it is iterated, so this covers the closure.
  const names = new Set(accepting.map((pkg) => pkg.name));
  for (const name of names) {
    const pkg = byName.get(name);
    if (!pkg) throw new Error(`A published package depends on unpublished ${name}`);
    files[name] = `file:${(await input.stage(pkg.dir)).tarball}`;
    for (const dependency of workspaceDependencyNames(pkg)) names.add(dependency);
  }
  const manifest = {
    name: "opengeni-oldest-zod-proof",
    version: "0.0.0",
    private: true,
    type: "module",
    dependencies: {
      ...Object.fromEntries(accepting.map(({ name }) => [name, files[name]])),
      zod: OLDEST_SUPPORTED_ZOD,
    },
    overrides: files,
  };
  await mkdir(input.root, { recursive: true });
  await Promise.all([
    writeFile(join(input.root, "package.json"), `${JSON.stringify(manifest, null, 2)}\n`),
    writeFile(join(input.root, "load.mjs"), loadSource),
  ]);
  await input.run(["bun", "install"], input.root);
  for (const { name, packageJson } of accepting) {
    const specifiers = Object.keys(packageJson.exports ?? {}).map(
      (subpath) => `${name}${subpath.slice(1)}`,
    );
    await input.run(["bun", "load.mjs", name, OLDEST_SUPPORTED_ZOD, ...specifiers], input.root);
  }
}
