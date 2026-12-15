// Refuses an install or upgrade while an enabled workload would still start
// with the removed OpenSandbox backend. The chart passes each workload's value
// as its pods get it (templates/_retired-sandbox-backend.tpl): the workload's
// own value wins over the runtime Secret, which wins over the ConfigMap. It is
// the rule and normalization of assertUpgradeWorkloadsSandboxBackendNotRetired
// in @opengeni/config, and the chart tests hold the two to the same answers.
// It runs with the image's own Bun, which can't load that package here.
// Kubernetes expands a dollar sign followed by an opening parenthesis in
// container commands, so this file never contains one.
const env = process.env;
const expansion = "\u0024(";
const base =
  env.OPENGENI_UPGRADE_CHECK_SANDBOX_BACKEND_SECRET ??
  env.OPENGENI_UPGRADE_CHECK_SANDBOX_BACKEND_CONFIG;
const workloads = (env.OPENGENI_UPGRADE_CHECK_WORKLOADS ?? "")
  .split(",")
  .map((workload) => workload.trim())
  .filter(Boolean);
for (const workload of workloads) {
  // The catalog import Job has no override of its own, and the migration Job
  // only its separate migration Secret; otherwise they get `base`.
  const value = env[`OPENGENI_UPGRADE_CHECK_SANDBOX_BACKEND_${workload.toUpperCase()}`] ?? base;
  const label =
    workload === "catalog-import"
      ? "catalog import Job"
      : workload === "migrations"
        ? "migration Job"
        : workload;
  if (value?.includes(expansion)) {
    console.error(
      `The ${label} sets OPENGENI_SANDBOX_BACKEND through Kubernetes variable expansion, which this check cannot resolve, so this release was not changed. Set it to a literal value, or read it with valueFrom from a ConfigMap or Secret key, then upgrade again.`,
    );
    process.exit(1);
  }
  if (value?.trim().toLowerCase() === "opensandbox") {
    console.error(
      `The ${label} would start with OPENGENI_SANDBOX_BACKEND=opensandbox: OpenSandbox was removed in this version of Opengeni, so this release was not changed and keeps running as it is. Set OPENGENI_SANDBOX_BACKEND=compute (Opengeni compute; its hosts need /dev/kvm), or OPENGENI_SANDBOX_BACKEND=selfhosted to use Connected Machines, then upgrade again. See the release notes for the switch and for removing the leftover OpenSandbox components.`,
    );
    process.exit(1);
  }
}
console.log("No enabled workload selects the removed OpenSandbox backend.");
