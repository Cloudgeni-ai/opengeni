/**
 * `details.code` on a 422 `SESSION_CREATE_REJECTED` envelope when the new
 * chat's Connected Machine (chosen in the request, or the person's or the
 * workspace's default machine) is known but not connected right now.
 * `details.machineName` names it and `details.sandboxId` identifies it. The
 * same request is refused until the machine reconnects or the request names
 * another place to run. Additive to the create error envelope.
 */
export const SESSION_TARGET_MACHINE_OFFLINE_ERROR_CODE = "machine_offline" as const;

/** Typed cause for a new chat whose Connected Machine is offline. */
export class SessionTargetMachineOfflineError extends Error {
  readonly code = SESSION_TARGET_MACHINE_OFFLINE_ERROR_CODE;

  constructor(
    readonly sandboxId: string,
    readonly machineName: string,
  ) {
    super(`${machineName} is offline. Reconnect it or choose another machine.`);
    this.name = "SessionTargetMachineOfflineError";
  }
}
