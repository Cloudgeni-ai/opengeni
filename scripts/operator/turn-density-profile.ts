import { startTestMcpServer } from "@opengeni/testing/mcp";
import { runDensityProfileMain } from "./turn-density-profile/profile";

async function main(): Promise<void> {
  const densityMcp = startTestMcpServer();
  const densityMcpUrl = `${densityMcp.url}?workspace={workspaceId}`;
  let runFailure: unknown = null;
  try {
    await runDensityProfileMain(densityMcpUrl);
  } catch (error) {
    runFailure = error;
  } finally {
    densityMcp.close();
  }
  if (runFailure) throw runFailure;
}

if (import.meta.main) {
  await main();
  process.exit(process.exitCode ?? 0);
}
