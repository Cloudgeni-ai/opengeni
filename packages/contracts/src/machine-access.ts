/**
 * The code for a refusal because this chat isn't allowed to use a person's own
 * (Only me) Connected Machine right now: its approval is missing, or was used
 * up, revoked or expired. A turn fails with it, and an agent's move onto such a
 * machine is refused with it.
 */
export const MACHINE_ACCESS_REQUIRED_CODE = "machine_access_required";

/**
 * The sentence every surface shows for {@link MACHINE_ACCESS_REQUIRED_CODE}:
 * the failed-chat banner, the turn's recorded failure and an agent's refused
 * machine move. It names the machine when known.
 */
export function machineAccessNeededMessage(machineName?: string | null): string {
  const name = machineName?.trim();
  return name
    ? `Machine access needed: this chat isn’t allowed to use “${name}” right now.`
    : "Machine access needed: this chat isn’t allowed to use its machine right now.";
}

const MACHINE_TURNED_OFF_PREFIX = "Machine turned off here:";

/**
 * The same refusal when its cause is known: the machine is turned off in this
 * workspace, which also ended what single chats there were allowed. It doesn't
 * say who did it: usually its owner, but losing access to the workspace does
 * the same. An app from before a message could say `explicitAllow` can't allow
 * it with one, so the last sentence says what does work.
 */
export function machineTurnedOffMessage(machineName?: string | null): string {
  const name = machineName?.trim();
  return (
    `${MACHINE_TURNED_OFF_PREFIX} ${name ? `“${name}”` : "this chat’s machine"} is turned off in this workspace, so this chat can’t use it. ` +
    "Only its owner can turn it on again or allow it for this chat. " +
    "If allowing it changes nothing, they can update the app or turn the machine on."
  );
}

/** Whether a recorded refusal is {@link machineTurnedOffMessage}. */
export function isMachineTurnedOffMessage(message: string | null | undefined): boolean {
  return message?.startsWith(MACHINE_TURNED_OFF_PREFIX) === true;
}
