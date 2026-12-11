import { ProviderRecoveryNotice } from "../../../components/provider-recovery-notice";
import type { ModelRecovery } from "../../lib/model-recovery";

/** Live automatic-retry status above the composer; shared with embeds via `@opengeni/react`. */
export function ModelRecoveryNotice({
  recovery,
  inRow = false,
}: {
  recovery: ModelRecovery;
  /** Inside the already padded status row (phones), not above it. */
  inRow?: boolean;
}) {
  return (
    <div className={inRow ? "pb-2" : "shrink-0 px-4 py-2 sm:px-6"} data-model-recovery-notice="">
      <ProviderRecoveryNotice className="mx-auto w-full max-w-3xl" recovery={recovery} />
    </div>
  );
}
