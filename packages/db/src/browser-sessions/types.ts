import type {
  BrowserRevisionMaterialization as BrowserRevisionMaterializationValue,
  BrowserSession,
  BrowserSessionCapabilities as BrowserSessionCapabilitiesValue,
  InteractionLifecycleOperationKind,
  InteractionPlacement,
  NetworkRouteConfiguration as NetworkRouteConfigurationValue,
  NetworkRouteConsistency as NetworkRouteConsistencyValue,
} from "@opengeni/contracts";
import type { BrowserSessionRow, InteractionOperationRow } from "./rows";

export type PrepareBrowserSessionCreateInput = {
  accountId: string;
  workspaceId: string;
  operationId: string;
  associatedSessionId: string;
  actorSubjectId: string;
  name: string;
  initialUrl: string | null;
  placement: InteractionPlacement;
  driverId: string;
  engine: BrowserSessionRow["engine"];
  headless: boolean;
  identityId: string | null;
  baseRevisionId: string | null;
  networkRouteId?: string | null;
  linkedComputerSessionId?: string | null;
  resolveDefaultRevision?: boolean;
  capabilities?: BrowserSessionCapabilitiesValue;
  /** Workspace storing an attached-device placement's Chrome profile, where
   *  its machine is enrolled. Defaults to this workspace. */
  attachedDeviceWorkspaceId?: string | null;
};

export type PrepareBrowserSessionEndInput = {
  accountId: string;
  workspaceId: string;
  browserSessionId: string;
  operationId: string;
  actorSubjectId: string;
  expectedLifecycle?: BrowserSessionRow["lifecycle"];
  expectedControllerGeneration?: string | null;
  expectedFailureCode?: string | null;
};

export type PrepareBrowserSessionLifecycleInput = Omit<
  PrepareBrowserSessionEndInput,
  "expectedLifecycle" | "expectedControllerGeneration" | "expectedFailureCode"
>;

/**
 * What a capacity save claims: the browser it picked as idle, exactly as it
 * was picked. Under the browser's row lock the save goes ahead only while the
 * browser is still active on that controller, still unused since the cutoff,
 * and has no operation in flight.
 */
export type BrowserCapacitySuspendClaim = {
  idleBefore: Date;
  placementInstanceId: string;
  controllerGeneration: string;
};

export type BrowserPrivateCheckpointAuthority = {
  artifactId: string;
  sourceBrowserSessionId: string;
  objectKey: string;
  encryptedDataKey: string;
  format: string;
  artifactDigest: string;
  contentDigest: string;
  manifestDigest: string;
  sizeBytes: number;
  materialization: BrowserRevisionMaterializationValue;
  /** When this checkpoint was taken. */
  createdAt: string;
};

/** Internal executor view of one BrowserSession. Plaintext controller
 * credentials are deliberately absent; callers derive them from this fenced
 * durable state. */
export type BrowserSessionControlRecord = {
  session: BrowserSession;
  tokenGeneration: number;
  sourceSessionId: string;
  /** Workspace storing an attached-device placement's Chrome profile, which
   *  can be another workspace than the session's; null otherwise. */
  deviceWorkspaceId: string | null;
  /** Placement hosting browserd. It equals the logical sandbox placement for
   * managed browsers and remains the source home sandbox for remote browsers. */
  controllerHostSandboxGroupId: string | null;
  createOperationId: string;
  networkRouteAuthority: BrowserSessionNetworkRouteAuthority | null;
  operation: null | {
    operationId: string;
    kind: InteractionLifecycleOperationKind;
    state: InteractionOperationRow["state"];
    controllerGeneration: string | null;
    actorSubjectId: string;
  };
};

export type BrowserSessionNetworkRouteAuthority = {
  routeId: string;
  routeVersion: number;
  credentialVersion: number | null;
  authorityDigest: string | null;
  configuration: NetworkRouteConfigurationValue;
  consistency: NetworkRouteConsistencyValue;
};

export function iso(value: Date): string {
  return value.toISOString();
}
