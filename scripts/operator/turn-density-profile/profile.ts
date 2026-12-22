import { dbSearchPath, getSettings } from "@opengeni/config";
import { errorMessage } from "@opengeni/contracts/values";
import { bootstrapWorkspace, createDb } from "@opengeni/db";
import { MemoryEventBus } from "@opengeni/testing/fakes";
import { densityProfileSettings, profileConfigFromEnv } from "./config";
import { DENSITY_SEED_MANIFEST_ENV } from "./constants";
import { buildProfileResult, writeArtifact } from "./result";
import { deleteDensityProfileAccount, runDensitySeedChild } from "./seed";
import type { DensityMeasurement, WaveMeasurement } from "./types";
import { cleanupDensityWorkspace, runWave } from "./wave";

export async function runDensityProfileMain(densityMcpUrl: string): Promise<void> {
  const seedManifestPath = process.env[DENSITY_SEED_MANIFEST_ENV];
  if (seedManifestPath) {
    await runDensitySeedChild(seedManifestPath, densityMcpUrl);
    return;
  }

  const config = profileConfigFromEnv();
  const runId = crypto.randomUUID();
  const profileSubjectId = `operator:turn-density-profile:${runId}`;
  const profileInitiator = {
    kind: "service" as const,
    subjectId: profileSubjectId,
    label: "Turn density profile",
  };
  const productionSettings = getSettings();
  const settings = densityProfileSettings(productionSettings, densityMcpUrl);
  const searchPath = dbSearchPath(settings);
  const dbClient = createDb(settings.databaseUrl, {
    ...(searchPath ? { searchPath } : {}),
    rlsStrategy: settings.rlsStrategy,
  });
  const bus = new MemoryEventBus();
  let workspaceId: string | null = null;
  let accountId: string | null = null;
  let sessionsCreated = 0;

  try {
    const access = await bootstrapWorkspace(dbClient.db, {
      accountExternalSource: "operator:turn-density-profile",
      accountExternalId: runId,
      accountName: `Turn density profile ${runId}`,
      workspaceExternalSource: "operator:turn-density-profile",
      workspaceExternalId: runId,
      workspaceName: `Turn density profile ${runId}`,
      subjectId: profileSubjectId,
      subjectLabel: "Turn density profile",
    });
    const grant = access.workspaceGrants[0];
    if (!grant?.workspaceId)
      throw new Error("Density profile workspace bootstrap returned no grant");
    accountId = grant.accountId;
    workspaceId = grant.workspaceId;

    const densityMeasurements: DensityMeasurement[] = [];
    for (const density of config.densities) {
      const waves: WaveMeasurement[] = [];
      for (let wave = 0; wave < config.waves; wave += 1) {
        waves.push(
          await runWave({
            config,
            density,
            wave,
            runId,
            accountId: grant.accountId,
            workspaceId,
            db: dbClient.db,
            bus,
            settings,
            initiator: profileInitiator,
          }),
        );
        sessionsCreated += density;
      }
      densityMeasurements.push({ density, waves });
    }

    await cleanupDensityWorkspace(
      () => deleteDensityProfileAccount(dbClient.db, accountId!, workspaceId!),
      config.timeoutMs,
    );
    accountId = null;
    workspaceId = null;
    const result = buildProfileResult({
      config,
      runId,
      productionRevision: productionSettings.deploymentRevision,
      densityMeasurements,
      cleanup: {
        workspacesCreated: 1,
        workspacesDeleted: 1,
        sessionsCreated,
      },
    });
    await writeArtifact(config.artifactPath, result);
    console.log(`OPENGENI_DENSITY_RESULT=${JSON.stringify(result)}`);
    if (!result.thresholds.hardLimitMet) process.exitCode = 2;
  } finally {
    if (accountId) {
      await cleanupDensityWorkspace(
        () => deleteDensityProfileAccount(dbClient.db, accountId!, workspaceId!),
        config.timeoutMs,
      ).catch((error) => {
        console.error(`Density account cleanup failed: ${errorMessage(error)}`);
        process.exitCode = 1;
      });
    } else if (workspaceId) {
      console.error("Density profile cannot clean a workspace without its managed account");
      process.exitCode = 1;
    }
    await dbClient.close();
  }
}
