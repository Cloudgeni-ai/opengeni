import { useMemo } from "react";
import {
  skillFilesInReviewOrder,
  skillRevisionChanges,
  type SkillRevisionContent,
} from "@opengeni/contracts/skill-revision-changes";
import { cn } from "../lib/cn";
import { useOpenGeniText } from "../messages/runtime";
import { Button } from "./button";
import { ReviewChanges } from "./review-changes";

export { readSkillBase } from "@opengeni/contracts/skill-revision-changes";
export type { SkillRevisionContent };

/** The revision an update is compared with, while it loads or once it couldn't. */
export type SkillBaseState = SkillRevisionContent | "loading" | "failed";

/**
 * What a Skill update changes, wherever it is approved: the changes against
 * its base once loaded; when the base can't be read, a quiet note with Retry
 * and the proposed files, so the person still sees exactly what saves.
 */
export function SkillUpdateChanges({
  proposal,
  base,
  onRetry,
  className,
}: {
  proposal: SkillRevisionContent;
  base: SkillBaseState;
  onRetry?: (() => void) | undefined;
  className?: string | undefined;
}) {
  const t = useOpenGeniText();
  if (base === "loading")
    return (
      <p role="status" className={cn("m-0 text-og-sm text-og-fg-muted", className)}>
        {t("skillReview.loadingChanges")}
      </p>
    );
  if (base === "failed")
    return (
      <div className={cn("min-w-0 space-y-2", className)} data-skill-compare-unavailable="">
        <p className="m-0 text-og-sm text-og-fg-muted">
          {t("skillReview.compareUnavailable")}{" "}
          {onRetry ? (
            <Button
              type="button"
              variant="link"
              size="xs"
              className="h-auto p-0 align-baseline text-og-sm"
              onClick={onRetry}
            >
              {t("skillReview.retry")}
            </Button>
          ) : null}
        </p>
        <SkillRevisionFiles files={proposal.files} />
      </div>
    );
  return <SkillRevisionChanges proposal={proposal} base={base} className={className} />;
}

/**
 * What a proposed Skill revision changes against the one it replaces: the
 * name and description as old → new, then each added, removed or changed
 * file as a line diff with unchanged lines folded. The same view as every
 * other update approval.
 */
export function SkillRevisionChanges({
  proposal,
  base,
  className,
}: {
  proposal: SkillRevisionContent;
  /** The revision it replaces: the live one, which it was proposed against. */
  base: SkillRevisionContent;
  className?: string | undefined;
}) {
  const t = useOpenGeniText();
  const changes = useMemo(
    () =>
      skillRevisionChanges(base, proposal).map((change) => ({
        ...change,
        note:
          change.file === "added"
            ? t("skillReview.newFile")
            : change.file === "removed"
              ? t("skillReview.removedFile")
              : [
                  change.lineEndings
                    ? t("skillReview.lineEndingsChange", { endings: change.lineEndings })
                    : null,
                  change.markedLineEndings ? t("skillReview.markedLineEndings") : null,
                ]
                  .filter(Boolean)
                  .join(" · ") || undefined,
        empty: change.lineEndings ? t("skillReview.onlyLineEndingsChange") : undefined,
      })),
    [base, proposal, t],
  );
  return (
    <div className={cn("min-w-0", className)} data-skill-revision-changes="">
      {changes.length > 0 ? (
        <ReviewChanges changes={changes} />
      ) : (
        <p className="m-0 text-og-sm text-og-fg-muted">{t("skillReview.noChanges")}</p>
      )}
    </div>
  );
}

/** A new Skill's exact files, SKILL.md first and open. */
export function SkillRevisionFiles({
  files,
  className,
}: {
  files: SkillRevisionContent["files"];
  className?: string | undefined;
}) {
  return (
    <div className={cn("min-w-0 space-y-2", className)} data-skill-revision-files="">
      {skillFilesInReviewOrder(files).map((file, index) => (
        <details key={file.path} open={index === 0}>
          <summary className="cursor-pointer break-all text-og-sm text-og-fg-muted">
            {file.path}
          </summary>
          <pre className="mt-1 max-h-64 overflow-auto rounded-og-md bg-og-fg/[0.035] p-2 text-og-xs break-words whitespace-pre-wrap">
            {file.content}
          </pre>
        </details>
      ))}
    </div>
  );
}
