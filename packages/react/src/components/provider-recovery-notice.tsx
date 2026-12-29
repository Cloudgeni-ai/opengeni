import { Clock3Icon } from "lucide-react";

import { cn } from "../lib/cn";
import { providerRecoveryRetryingText, type ProviderRecoveryFacts } from "../lib/provider-recovery";
import { useOpenGeniText, type OpenGeniText } from "../messages/runtime";

export type ProviderRecoveryNoticeProps = {
  /** From `currentProviderRecovery(session, events)`; renders nothing when null. */
  recovery: ProviderRecoveryFacts | null | undefined;
  /** Replaces the secondary line; `null` hides it. */
  detail?: string | null | undefined;
  className?: string | undefined;
  /** Say when OpenAI blocked the answer. Off by default: the text then names no such block. */
  nameProviderBlocks?: boolean | undefined;
};

export const PROVIDER_RECOVERY_NOTICE_DETAIL = (t: OpenGeniText) =>
  t("providerRecoveryNotice.yourMessageIsSavedOpengeni");

export const SANDBOX_WAIT_NOTICE_DETAIL = (t: OpenGeniText) =>
  t("providerRecoveryNotice.theTurnContinuesAutomaticallyAs");

/**
 * The restarted machine or the unreachable file storage is named in the line
 * above, so this says "it". Neither wait has a time limit, so it never
 * promises "a few minutes".
 */
const DEPENDENCY_BACK_NOTICE_DETAIL = (t: OpenGeniText) =>
  t("providerRecoveryNotice.theTurnContinuesAutomaticallyOnceItsBack");

/**
 * One calm, live status line while the same turn waits for an automatic retry
 * after a transient provider failure. It replaces itself on every attempt
 * instead of adding timeline rows, and disappears once the turn runs again.
 */
export function ProviderRecoveryNotice({
  recovery,
  detail,
  className,
  nameProviderBlocks,
}: ProviderRecoveryNoticeProps) {
  const t = useOpenGeniText();
  if (!recovery) return null;
  const secondary =
    detail === undefined
      ? recovery.code === "sandbox_machine_restarting" ||
        recovery.code === "object_storage_unavailable"
        ? DEPENDENCY_BACK_NOTICE_DETAIL(t)
        : recovery.sandboxWait
          ? SANDBOX_WAIT_NOTICE_DETAIL(t)
          : PROVIDER_RECOVERY_NOTICE_DETAIL(t)
      : detail;
  return (
    <div
      className={cn("flex items-start gap-2 text-og-sm text-og-fg-muted", className)}
      data-og-provider-recovery=""
    >
      <Clock3Icon aria-hidden="true" className="mt-0.5 size-4 shrink-0" />
      <div className="min-w-0" role="status" aria-live="polite">
        <p className="font-medium text-og-fg">
          {providerRecoveryRetryingText(t, recovery, { nameProviderBlocks })}
        </p>
        {secondary ? <p className="mt-0.5 text-og-xs">{secondary}</p> : null}
      </div>
    </div>
  );
}
