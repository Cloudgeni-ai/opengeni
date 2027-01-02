import { recentSessionModelPresentation, sessionRepoLabel } from "../../../session-list-model";
import { ModelPlanMark } from "../../components/model-plan-mark";
import type { PickerModelRow } from "../../lib/model-policy";
import { sessionDisplayTitle } from "../../lib/session-rename";
import type { Session } from "../../types";

/** A recent chat's title over its model, number of runs (an automation's row) and repository. */
export function RecentRowText({
  session,
  catalogRows,
  runsLabel,
}: {
  session: Session;
  catalogRows: readonly PickerModelRow[];
  runsLabel?: string | undefined;
}) {
  const model = recentSessionModelPresentation(session.model, catalogRows);
  const repo = sessionRepoLabel(session);
  return (
    <span className="min-w-0 flex-1">
      <span className="block truncate text-sm text-og-fg group-hover:text-og-fg">
        {sessionDisplayTitle(session)}
      </span>
      {model.label || runsLabel || repo ? (
        <span className="mt-0.5 flex min-w-0 items-center gap-1.5 text-og-2xs text-og-fg-subtle">
          <ModelPlanMark
            modelId={session.model}
            billingClass={model.billingClass}
            logoUrl={model.logoUrl}
            className="size-3 text-og-fg-muted"
          />
          {runsLabel ? (
            // The count never gives way to a long model or repository name.
            <span className="flex min-w-0">
              {model.label ? <span className="truncate">{model.label}</span> : null}
              <span className="shrink-0 whitespace-pre">
                {model.label ? " · " : ""}
                {runsLabel}
              </span>
              {repo ? <span className="truncate">{`\u00a0· ${repo}`}</span> : null}
            </span>
          ) : (
            <span className="truncate">{[model.label, repo].filter(Boolean).join(" · ")}</span>
          )}
        </span>
      ) : null}
    </span>
  );
}
