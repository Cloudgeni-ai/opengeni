// Access an approval's account still lacks. Its own file, so the review and the
// parts built on it can both use it.
import type { ToolActionReview } from "@opengeni/sdk";

/** Access an action's account lacks, which approving asks its provider for first. */
export type ApprovalAccessNeeded = NonNullable<ToolActionReview["accessNeeded"]>;

/**
 * Whether access a review asked for was since allowed on the same account. A
 * review is read once, so after the first consent the other waiting actions
 * on that account no longer ask the provider again.
 */
export function accessAlreadyAllowed(
  access: ApprovalAccessNeeded,
  allowed: Readonly<Record<string, readonly string[]>>,
): boolean {
  const scopes = allowed[access.connectionId];
  return scopes !== undefined && access.scopes.every((scope) => scopes.includes(scope));
}
