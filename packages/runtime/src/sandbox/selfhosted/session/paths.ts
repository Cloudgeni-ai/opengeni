import { SELFHOSTED_PLACEMENT_PRIVATE_PREFIX } from "./constants";

export function safeWireSize(value: string, label: string): number {
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    throw new Error(`${label} is outside the supported range`);
  }
  return parsed;
}

export function selfhostedPlacementPrivatePath(value: unknown): string {
  if (
    typeof value !== "string" ||
    value.length < `${SELFHOSTED_PLACEMENT_PRIVATE_PREFIX}x`.length ||
    value.length > 4_096 ||
    !value.startsWith(SELFHOSTED_PLACEMENT_PRIVATE_PREFIX) ||
    /[\u0000-\u001f\u007f]/u.test(value) ||
    value.split("/").some((segment) => segment === "." || segment === "..")
  ) {
    throw new TypeError("selfhosted placement-private path is invalid");
  }
  return value;
}

export function joinExecCommandOutput(stdout: string, stderr: string): string {
  return [stdout, stderr].filter((value) => value.trim().length > 0).join("\n");
}

export function channelKey(workspaceId: string, agentId: string, port: number): string {
  return `${workspaceId}:${agentId}:${port}`;
}
