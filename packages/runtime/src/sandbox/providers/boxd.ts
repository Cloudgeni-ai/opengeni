import { CAPABILITY_DESCRIPTORS } from "../capabilities";
import { SandboxConfigError } from "../errors";
import { BoxdSandboxClient } from "./boxd-adapter";
import { REPEATABLE_PORTABLE_TAR_WORKSPACE_CAPTURE, type ProviderRegistration } from "./types";

export const boxdProvider: ProviderRegistration = {
  backend: "boxd",
  exactResumeMode: "custom",
  instanceIdFields: ["machineId"],
  // The machine's disk persists, but Opengeni keeps its own recovery point:
  // a read-only tar of /workspace that never replaces the live machine.
  workspaceCapturePolicy: () => REPEATABLE_PORTABLE_TAR_WORKSPACE_CAPTURE,
  descriptor: CAPABILITY_DESCRIPTORS.boxd,
  sessionSupportsPty: false,
  validateCredentials(settings) {
    if (!settings.boxdApiKey) {
      throw new SandboxConfigError("boxd", "OPENGENI_BOXD_API_KEY is required");
    }
  },
  build({ settings, environment, exposedPorts }) {
    return new BoxdSandboxClient({
      apiKey: settings.boxdApiKey!,
      ...(settings.boxdOrg ? { org: settings.boxdOrg } : {}),
      ...(settings.boxdRegion ? { region: settings.boxdRegion } : {}),
      ...(settings.boxdSnapshot ? { fromSnapshot: settings.boxdSnapshot } : {}),
      ...(settings.boxdVcpu !== undefined ? { vcpu: settings.boxdVcpu } : {}),
      ...(settings.boxdNamePrefix ? { namePrefix: settings.boxdNamePrefix } : {}),
      readyTimeoutMs: settings.sandboxWarmingTimeoutMs,
      environment,
      exposedPorts,
    });
  },
};
