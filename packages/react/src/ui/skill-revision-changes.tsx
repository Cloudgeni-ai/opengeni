import { useMemo } from "react";
import {
  skillFilesInReviewOrder,
  skillRevisionChanges,
  type SkillRevisionContent,
} from "@opengeni/contracts/skill-revision-changes";
import { cn } from "../lib/cn";
import { useOpenGeniText } from "../messages/runtime";
import { ReviewChanges } from "./review-changes";

export type { SkillRevisionContent };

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
              : undefined,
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
