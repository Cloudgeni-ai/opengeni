/** How long the confirmation is on screen before it can be answered. */
export const CONFIRM_ARM_MS = 500;

/**
 * An App may ask while the person is typing or clicking elsewhere, so what they
 * were already doing must not answer the confirmation: it can't be confirmed
 * until it has been on screen briefly, and a key still held down does nothing.
 */
export function guardConfirm(input: {
  overlay: Pick<HTMLElement, "addEventListener">;
  confirm: Pick<HTMLButtonElement, "disabled">;
  /** The confirmation can't be given at all; only cancelling is possible. */
  blocked: boolean;
}): void {
  input.confirm.disabled = true;
  if (!input.blocked) setTimeout(() => (input.confirm.disabled = false), CONFIRM_ARM_MS);
  input.overlay.addEventListener("keydown", (event) => {
    const { key, repeat } = event as KeyboardEvent;
    if (repeat && (key === "Enter" || key === " ")) event.preventDefault();
  });
}
