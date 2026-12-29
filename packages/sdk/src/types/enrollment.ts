// ── Self-hosted enrollment UX (design 11) ────────────────────────────────────
// Hand-written mirrors of the `@opengeni/contracts` enrollment-UX request/response
// shapes. They remain type-only so ordinary SDK entries do not reach the contracts
// runtime. The click-Grant approve-page lookup/deny + the headless enroll-token
// mint/exchange.

/** Mirror of `@opengeni/contracts` EnrollmentOs. */
export type EnrollmentOs = "linux" | "macos" | "windows";

export type ResourceAuthorityScope = "organization" | "workspace" | "user";

/** POST /v1/enrollments/device/lookup body. */
export type DeviceEnrollmentLookupRequest = {
  userCode: string;
};

/** The presentational machine details the consent screen renders. */
export type DeviceEnrollmentLookupMachine = {
  machineName: string | null;
  os: EnrollmentOs;
  arch: string;
  canOfferDisplay: boolean;
  requestsScreenControl: boolean;
};

/** POST /v1/enrollments/device/lookup response (no secrets, no device_code). */
export type DeviceEnrollmentLookupResponse = {
  workspaceId: string;
  userCode: string;
  machine: DeviceEnrollmentLookupMachine;
  expiresAt: string;
};

/** POST /v1/workspaces/:ws/enrollments/device/approve body. */
export type DeviceEnrollmentApproveRequest = {
  userCode: string;
  allowScreenControl?: boolean;
  scope?: ResourceAuthorityScope;
};

/** POST /v1/workspaces/:ws/enrollments/device/approve response. */
export type DeviceEnrollmentApproveResponse = {
  approved: boolean;
  enrollmentId: string;
  sandboxId: string;
  allowScreenControl: boolean;
};

/** POST /v1/workspaces/:ws/enrollments/device/deny body. */
export type DeviceEnrollmentDenyRequest = {
  userCode: string;
};

/** POST /v1/workspaces/:ws/enrollments/device/deny response. */
export type DeviceEnrollmentDenyResponse = {
  denied: boolean;
};

/** POST /v1/workspaces/:ws/enrollments/token body. */
export type MintEnrollTokenRequest = {
  allowScreenControl?: boolean;
  /**
   * Who can use the machine. `user` makes it the signed-in caller's own
   * machine (requires a verified person: someone signed in, or a credential
   * acting as them, such as a personal API key or an organization key acting
   * `asUser`; a key, service or agent acting as itself gets 422); `workspace`
   * shares it with this workspace's members. Omitted mints the original
   * workspace-shared token.
   */
  scope?: EnrollTokenScope;
};

/** Who can use a machine connected with an enroll token. */
export type EnrollTokenScope = "user" | "workspace";

/** POST /v1/workspaces/:ws/enrollments/token response. The `token` is SECRET. */
export type MintEnrollTokenResponse = {
  token: string;
  expiresAt: string;
  expiresInSeconds: number;
  /** What the token grants. Absent from servers that predate scoped tokens,
   *  which always mint workspace-shared tokens. */
  scope?: EnrollTokenScope;
  allowScreenControl?: boolean;
};

/** The credential payload the headless exchange returns (a subset of the agent's
 *  EnrollmentCredentials — IDENTICAL to the device-flow poll authorized branch). */
export type EnrollmentCredentials = {
  agentId: string;
  workspaceId: string;
  bearer: string;
  subjectPrefix: string;
  natsUrls: string[];
  relayUrl: string;
  relayToken: string;
  natsAccountCreds: string;
  updatePublicKey: string;
  consentedWholeMachine: boolean;
  consentedScreenControl: boolean;
};

/** POST /v1/enrollments/token/exchange body (the headless / fleet enroll path). */
export type EnrollTokenExchangeRequest = {
  token: string;
  publicKey: string;
  os?: EnrollmentOs;
  arch?: string;
  machineName?: string;
  exposure?: "whole-machine";
  canOfferDisplay?: boolean;
  requestsScreenControl?: boolean;
};

/** POST /v1/enrollments/token/exchange response (wraps the credential shape). */
export type EnrollTokenExchangeResponse = {
  credentials: EnrollmentCredentials;
};
