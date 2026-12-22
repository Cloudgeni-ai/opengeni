import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";
import { parseSync, type Program } from "oxc-parser";

const sourceDirectory = fileURLToPath(new URL("../src/", import.meta.url));
const programs = new Map<string, Program>(
  readdirSync(sourceDirectory, { recursive: true, encoding: "utf8" })
    .filter((name) => name.endsWith(".ts"))
    .map((name) => [
      name.replaceAll("\\", "/"),
      parseSync(name, readFileSync(join(sourceDirectory, name), "utf8")).program,
    ]),
);
const domainModules = [...programs.keys()].filter(
  (name) => name.includes("/") && !name.startsWith("subscription-core/"),
);

test("the package entry point and the domain indexes only export", () => {
  const offenders = [...programs]
    .filter(([name]) => name === "index.ts" || /^(?!subscription-core\/).*\/index\.ts$/.test(name))
    .flatMap(([name, program]) =>
      program.body
        .filter(
          (node) =>
            node.type !== "ExportAllDeclaration" &&
            !(node.type === "ExportNamedDeclaration" && node.source !== null),
        )
        .map((node) => `${name}: ${node.type}`),
    );
  expect(offenders).toEqual([]);
});

test("a domain index names every export, so sharing a helper does not publish it", () => {
  const offenders = domainModules.filter(
    (name) =>
      name.endsWith("/index.ts") &&
      programs.get(name)!.body.some((node) => node.type === "ExportAllDeclaration"),
  );
  expect(offenders).toEqual([]);
});

test("domain modules have no import cycles, type imports included", () => {
  const imports = new Map(
    domainModules
      .filter((name) => !name.endsWith("/index.ts"))
      .map((name) => [
        name,
        programs
          .get(name)!
          .body.flatMap((node) =>
            "source" in node && node.source?.value.startsWith(".")
              ? [`${normalize(join(dirname(name), node.source.value))}.ts`]
              : [],
          ),
      ]),
  );
  const cycles: string[] = [];
  const state = new Map<string, "open" | "done">();
  const visit = (name: string, path: string[]): void => {
    if (state.get(name) === "done" || !imports.has(name)) return;
    if (state.get(name) === "open") {
      cycles.push([...path.slice(path.indexOf(name)), name].join(" -> "));
      return;
    }
    state.set(name, "open");
    for (const target of imports.get(name)!) visit(target, [...path, name]);
    state.set(name, "done");
  };
  for (const name of imports.keys()) visit(name, []);
  expect(imports.size).toBeGreaterThan(200);
  expect(cycles).toEqual([]);
});
