import { expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";

/** The profile's entry point and its modules, as one text. */
async function profileSource(): Promise<string> {
  const paths = [
    "operator/turn-density-profile.ts",
    ...new Bun.Glob("operator/turn-density-profile/*.ts").scanSync(import.meta.dir),
  ];
  expect(paths.length).toBeGreaterThan(1);
  const texts = paths.sort().map((path) => readFile(resolve(import.meta.dir, path), "utf8"));
  return (await Promise.all(texts)).join("\n");
}

test("uses the granted workspace subject for synthetic turn execution", async () => {
  const source = await profileSource();

  expect(source).toContain("const profileSubjectId = `operator:turn-density-profile:${runId}`;");
  expect(source.match(/subjectId: profileSubjectId/g)).toHaveLength(2);
  expect(source).not.toContain('subjectId: "turn-density-profile"');
  expect(source.match(/export async function deleteDensityProfileAccount\(/g)).toHaveLength(1);
  expect(
    source.match(/deleteDensityProfileAccount\(dbClient\.db, accountId!, workspaceId!\)/g),
  ).toHaveLength(2);
  expect(source.match(/\.delete\(schema\.managedAccounts\)/g)).toHaveLength(1);
  expect(source).toMatch(
    /deleteDensityProfileAccount[\s\S]*?withWorkspaceRls\(db, workspaceId,[\s\S]*?\.delete\(schema\.managedAccounts\)/u,
  );
});

test("isolates first-party MCP setup from the deployment access mode", async () => {
  const source = await profileSource();

  expect(source).toContain("const densityMcp = startTestMcpServer();");
  expect(source).toContain("const densityMcpUrl = `${densityMcp.url}?workspace={workspaceId}`;");
  expect(source).toContain("opengeniMcpUrl: densityMcpUrl");
  expect(source).toContain('id: "opengeni"');
  expect(source).toContain("densityMcp.close();");
  expect(source).toContain("if (runFailure) throw runFailure;");
  expect(source).toContain("process.exit(process.exitCode ?? 0);");
});
