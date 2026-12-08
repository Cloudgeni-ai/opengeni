import { describe, expect, test } from "bun:test";
import {
  type DeploymentProfileId,
  contractForProfile,
  deploymentEnvWithTerraformOrchestrator,
  deploymentProfiles,
  generateRuntimeArtifacts,
  parseDeploymentContract,
  preflightChecksFor,
  requiredRuntimeEnvVars,
  stackPlanFor,
} from "../src/index";

const imageDigests = {
  OPENGENI_API_IMAGE_DIGEST: `sha256:${"1".repeat(64)}`,
  OPENGENI_WORKER_IMAGE_DIGEST: `sha256:${"2".repeat(64)}`,
  OPENGENI_WEB_IMAGE_DIGEST: `sha256:${"3".repeat(64)}`,
  OPENGENI_MIGRATIONS_IMAGE_DIGEST: `sha256:${"4".repeat(64)}`,
};
const runtimeEnv = {
  OPENGENI_ACCESS_KEY: "test-access-key",
  OPENGENI_DELEGATION_SECRET: "test-delegation-secret",
  OPENGENI_DATABASE_URL: "postgres://opengeni:secret@postgres/opengeni",
  OPENGENI_OPENAI_API_KEY: "openai",
  ...imageDigests,
};
const profiles = Object.keys(deploymentProfiles) as DeploymentProfileId[];

function azureTerraformOutputs(options: { postgresOnly: boolean }) {
  return {
    ...(options.postgresOnly
      ? { temporal_host: { value: null }, temporal_namespace: { value: null } }
      : {
          temporal_host: {
            value: "opengeni-temporal-frontend.opengeni-platform.svc.cluster.local:7233",
          },
          temporal_namespace: { value: "default" },
          temporal_task_queue: { value: "opengeni-runs-ts" },
        }),
    object_storage_bucket: { value: "opengeni-files" },
    object_storage_azure_connection_string: {
      value: "DefaultEndpointsProtocol=https;AccountName=files;AccountKey=secret",
      sensitive: true,
    },
    helm_set_values: {
      value: {
        "global.imageRegistry": "opengeni.azurecr.io",
        "config.OPENGENI_OBJECT_STORAGE_BACKEND": "azure-blob",
        ...(options.postgresOnly
          ? { "orchestrator.backend": "postgres" }
          : {
              "config.OPENGENI_TEMPORAL_HOST":
                "opengeni-temporal-frontend.opengeni-platform.svc.cluster.local:7233",
              "config.OPENGENI_TEMPORAL_NAMESPACE": "default",
              "config.OPENGENI_TEMPORAL_TASK_QUEUE": "opengeni-runs-ts",
            }),
      },
    },
  };
}

describe("Postgres orchestrator deployment plans", () => {
  test("default and explicit temporal/auto environments leave every profile unchanged", () => {
    for (const profile of profiles) {
      const baseline = contractForProfile(profile, "none", {});
      expect(baseline.orchestrator).toBeUndefined();
      expect(
        contractForProfile(profile, "none", {
          OPENGENI_ORCHESTRATOR: "temporal",
          OPENGENI_ORCHESTRATOR_DRAIN: "auto",
        }),
      ).toEqual(baseline);
      expect(
        stackPlanFor(
          contractForProfile(profile, "none", { OPENGENI_ORCHESTRATOR: "" }),
          "none",
          {},
        ),
      ).toEqual(stackPlanFor(baseline, "none", {}));
    }
  });

  test("postgres without a Temporal host drops Temporal from every profile", () => {
    for (const profile of profiles) {
      const contract = contractForProfile(profile, "none", {
        OPENGENI_ORCHESTRATOR: "postgres",
      });
      expect(contract.orchestrator).toEqual({
        backend: "postgres",
        drain: "auto",
      });
      expect(contract.temporal.mode).toBe("disabled");
      const checks = preflightChecksFor(contract).map((check) => check.id);
      expect(checks).not.toContain("temporal-connectivity");
      expect(checks).not.toContain("temporal-worker-task-queue");
      expect(checks).toContain("postgres-migrations");
      const plan = stackPlanFor(contract, "none", {});
      expect(plan.platformDependencies.map((dependency) => dependency.id)).not.toContain(
        "temporal",
      );
      expect(JSON.stringify(plan.deployCommands)).not.toContain("temporal");
      expect(plan.creates.join("\n")).not.toContain("Temporal");
      expect(plan.externalDependencies.join("\n")).not.toContain("Temporal");
      expect(plan.requiredSecretKeys.some((key) => key.includes("TEMPORAL"))).toBe(false);
    }
  });

  test("Postgres-only Kubernetes plans layer the orchestrator values file", () => {
    const env = { OPENGENI_ORCHESTRATOR: "postgres" };
    const singleNode = stackPlanFor(
      contractForProfile("single-node-kubernetes", "none", env),
      "none",
      {},
    );
    expect(singleNode.deployCommands.at(-1)).toContain(
      "--values deploy/helm/opengeni/values.single-node.example.yaml --values deploy/helm/opengeni/values.postgres-orchestrator.single-node.example.yaml",
    );
    const azure = stackPlanFor(contractForProfile("azure-managed", "none", env), "none", {});
    const helmInstall = azure.deployCommands.filter((command) =>
      command.startsWith("helm upgrade --install opengeni deploy/helm/opengeni"),
    );
    expect(helmInstall.length).toBeGreaterThan(0);
    for (const command of helmInstall) {
      expect(command).toContain(
        "--values deploy/helm/opengeni/values.azure-managed.example.yaml --values deploy/helm/opengeni/values.postgres-orchestrator.multi-node.example.yaml --values .agent/generated/azure-managed/helm-values.generated.yaml",
      );
    }
    expect(
      stackPlanFor(contractForProfile("local-compose", "none", env), "none", {}).deployCommands,
    ).toEqual(["bun run dev"]);
  });

  test("postgres keeps Temporal while it still drains", () => {
    for (const env of [
      {
        OPENGENI_ORCHESTRATOR: "postgres",
        OPENGENI_ORCHESTRATOR_DRAIN: "true",
      },
      {
        OPENGENI_ORCHESTRATOR: "postgres",
        OPENGENI_TEMPORAL_HOST: "temporal.example.com:7233",
      },
    ]) {
      const contract = contractForProfile("azure-managed", "none", env);
      expect(contract.temporal).toEqual(deploymentProfiles["azure-managed"].temporal);
      expect(contract.orchestrator?.backend).toBe("postgres");
      expect(preflightChecksFor(contract).map((check) => check.id)).toContain(
        "temporal-connectivity",
      );
      expect(requiredRuntimeEnvVars(contract, runtimeEnv)).toContain("OPENGENI_TEMPORAL_NAMESPACE");
      const plan = stackPlanFor(contract, "none", {});
      expect(plan.platformDependencies.map((dependency) => dependency.id)).toContain("temporal");
      expect(JSON.stringify(plan.deployCommands)).not.toContain("postgres-orchestrator");
    }
    expect(
      contractForProfile("azure-managed", "none", {
        OPENGENI_ORCHESTRATOR: "postgres",
        OPENGENI_ORCHESTRATOR_DRAIN: "false",
        OPENGENI_TEMPORAL_HOST: "temporal.example.com:7233",
      }).temporal.mode,
    ).toBe("disabled");
  });

  test("Postgres-only runtime artifacts carry no Temporal settings", () => {
    const env = { ...runtimeEnv, OPENGENI_ORCHESTRATOR: "postgres" };
    const contract = contractForProfile("azure-managed", "none", env);
    expect(requiredRuntimeEnvVars(contract, env).filter((key) => key.includes("TEMPORAL"))).toEqual(
      [],
    );
    const artifacts = generateRuntimeArtifacts(
      contract,
      azureTerraformOutputs({ postgresOnly: true }),
      { ...env, OPENGENI_TEMPORAL_API_KEY: "ignored" },
    );
    expect(artifacts.missingEnvVars).toEqual([]);
    expect(artifacts.runtimeEnv).not.toContain("OPENGENI_TEMPORAL");
    expect(artifacts.helmValuesYaml).not.toContain("OPENGENI_TEMPORAL");
    expect(artifacts.helmValuesYaml).toContain('backend: "postgres"');
    expect(artifacts.helmValuesYaml).toContain('drain: "auto"');

    // An environment-selected Postgres-only plan also drops Terraform's
    // Temporal values when the stack still emits them.
    const fromTemporalStack = generateRuntimeArtifacts(
      contractForProfile("azure-managed", "none", {
        OPENGENI_ORCHESTRATOR: "postgres",
        OPENGENI_ORCHESTRATOR_DRAIN: "false",
      }),
      azureTerraformOutputs({ postgresOnly: false }),
      env,
    );
    expect(fromTemporalStack.runtimeEnv).not.toContain("OPENGENI_TEMPORAL");
    expect(fromTemporalStack.helmValuesYaml).not.toContain("OPENGENI_TEMPORAL");
  });

  test("default runtime artifacts keep the Temporal settings and no orchestrator values", () => {
    const artifacts = generateRuntimeArtifacts(
      contractForProfile("azure-managed", "none", runtimeEnv),
      azureTerraformOutputs({ postgresOnly: false }),
      runtimeEnv,
    );
    expect(artifacts.missingEnvVars).toEqual([]);
    expect(artifacts.runtimeEnv).toContain(
      "OPENGENI_TEMPORAL_HOST=opengeni-temporal-frontend.opengeni-platform.svc.cluster.local:7233",
    );
    expect(artifacts.helmValuesYaml).toContain('OPENGENI_TEMPORAL_TASK_QUEUE: "opengeni-runs-ts"');
    expect(artifacts.helmValuesYaml).not.toContain("orchestrator");
  });

  test("Terraform outputs select the orchestrator unless the environment overrides it", () => {
    const postgresOnly = azureTerraformOutputs({ postgresOnly: true });
    const env = deploymentEnvWithTerraformOrchestrator({}, postgresOnly);
    expect(env.OPENGENI_ORCHESTRATOR).toBe("postgres");
    expect(env.OPENGENI_TEMPORAL_HOST).toBeUndefined();
    expect(contractForProfile("azure-managed", "none", env).temporal.mode).toBe("disabled");

    const transitional = deploymentEnvWithTerraformOrchestrator(
      {},
      {
        ...azureTerraformOutputs({ postgresOnly: false }),
        helm_set_values: { value: { "orchestrator.backend": "postgres" } },
      },
    );
    expect(contractForProfile("azure-managed", "none", transitional).temporal.mode).not.toBe(
      "disabled",
    );

    expect(
      deploymentEnvWithTerraformOrchestrator({ OPENGENI_ORCHESTRATOR: "temporal" }, postgresOnly)
        .OPENGENI_ORCHESTRATOR,
    ).toBe("temporal");
    expect(
      deploymentEnvWithTerraformOrchestrator({}, azureTerraformOutputs({ postgresOnly: false })),
    ).not.toHaveProperty("OPENGENI_ORCHESTRATOR");
  });

  test("invalid settings fail clearly", () => {
    expect(() =>
      contractForProfile("azure-managed", "none", {
        OPENGENI_ORCHESTRATOR: "postgress",
      }),
    ).toThrow("OPENGENI_ORCHESTRATOR must be temporal or postgres");
    expect(() =>
      contractForProfile("azure-managed", "none", {
        OPENGENI_ORCHESTRATOR_DRAIN: "yes",
      }),
    ).toThrow("OPENGENI_ORCHESTRATOR_DRAIN must be auto, true or false");
    expect(() =>
      parseDeploymentContract({
        ...deploymentProfiles["azure-managed"],
        temporal: {
          mode: "disabled",
          namespace: "default",
          taskQueue: "opengeni-runs-ts",
        },
      }),
    ).toThrow("temporal.mode=disabled requires orchestrator.backend=postgres");
  });
});
