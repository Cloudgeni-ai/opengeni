import type { SkillReviewReference } from "@opengeni/contracts";
import { readSkillBase, skillRevisionChanges } from "@opengeni/contracts/skill-revision-changes";
import { useOpenGeniText } from "@opengeni/react/messages";
import type { SkillRecord } from "@opengeni/sdk";
import { useEffect, useMemo, useState } from "react";
import { ScrollView, Text, View, type TextStyle } from "react-native";
import { DecisionLink } from "./decision-card";
import { NativeReviewChanges } from "./review-changes";
import { fontStyle, useNativeTimelineTheme } from "./theme";

/** Reads one exact Skill revision, as the web form's `loadSkillReview`. */
export type NativeSkillReviewLoader = (reference: SkillReviewReference) => Promise<SkillRecord>;

type Loaded =
  | { status: "loading" }
  | { status: "failed" }
  | { status: "ready"; proposal: SkillRecord; base: SkillRecord | "failed" | null };

const EMPTY = { title: null, description: null, files: [] };

/**
 * What a "Save this Skill?" question saves, as the web form shows it: an
 * update's changes against the revision it was proposed against, a new
 * Skill's files. Only that exact revision is shown; anything else fails.
 */
export function NativeSkillReview({
  reference,
  load,
}: {
  reference: SkillReviewReference;
  load: NativeSkillReviewLoader;
}) {
  const theme = useNativeTimelineTheme();
  const c = theme.colors;
  const t = useOpenGeniText();
  const small: TextStyle = { ...fontStyle(theme), fontSize: theme.size.sm, lineHeight: 18 };
  const [loaded, setLoaded] = useState<Loaded>({ status: "loading" });
  const [attempt, setAttempt] = useState(0);
  const update = !reference.removalOperationId && Boolean(reference.expectedRevisionId);
  useEffect(() => {
    let live = true;
    setLoaded({ status: "loading" });
    void (async (): Promise<Loaded> => {
      const proposal = await load(reference);
      if (
        proposal.id !== reference.skillId ||
        proposal.revisionId !== reference.revisionId ||
        (proposal.removalOperationId ?? undefined) !== (reference.removalOperationId ?? undefined)
      )
        return { status: "failed" };
      const base = update
        ? await readSkillBase(
            (revisionId) => load({ ...reference, revisionId }),
            reference.skillId,
            reference.expectedRevisionId,
          )
        : null;
      return { status: "ready", proposal, base };
    })().then(
      (value) => {
        if (live) setLoaded(value);
      },
      () => {
        if (live) setLoaded({ status: "failed" });
      },
    );
    return () => {
      live = false;
    };
    // oxlint-disable-next-line react-hooks/exhaustive-deps -- keyed on the reference's identity
  }, [
    load,
    reference.skillId,
    reference.revisionId,
    reference.expectedRevisionId,
    reference.removalOperationId,
    attempt,
  ]);
  const changes = useMemo(() => {
    if (loaded.status !== "ready" || reference.removalOperationId) return [];
    const base = loaded.base;
    return skillRevisionChanges(base && base !== "failed" ? base : EMPTY, loaded.proposal).map(
      (change) => ({
        ...change,
        note:
          base && base !== "failed" && change.file === "added"
            ? t("skillReview.newFile")
            : change.file === "removed"
              ? t("skillReview.removedFile")
              : undefined,
      }),
    );
  }, [loaded, reference.removalOperationId, t]);
  const retry = () => setAttempt((value) => value + 1);
  if (reference.removalOperationId && loaded.status !== "failed") return null;
  if (loaded.status === "loading")
    return (
      <Text accessibilityRole="text" style={{ ...small, color: c["fg-muted"] }}>
        {update ? t("skillReview.loadingChanges") : t("humanInputForm.loadingTheExactSkillFiles")}
      </Text>
    );
  if (loaded.status === "failed")
    return (
      <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 6 }}>
        <Text accessibilityRole="alert" style={{ ...small, color: c["fg-muted"] }}>
          {t("humanInputForm.theRequestedSkillRevisionCould")}
        </Text>
        <DecisionLink label={t("skillReview.retry")} onPress={retry} />
      </View>
    );
  return (
    <View style={{ gap: 8 }}>
      {loaded.base === "failed" ? (
        <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 6 }}>
          <Text style={{ ...small, color: c["fg-muted"] }}>
            {t("skillReview.compareUnavailable")}
          </Text>
          <DecisionLink label={t("skillReview.retry")} onPress={retry} />
        </View>
      ) : null}
      {/* The card stays compact: what changes scrolls in place. */}
      <ScrollView nestedScrollEnabled style={{ maxHeight: 360 }}>
        {changes.length > 0 ? (
          <NativeReviewChanges changes={changes} />
        ) : (
          <Text style={{ ...small, color: c["fg-muted"] }}>{t("skillReview.noChanges")}</Text>
        )}
      </ScrollView>
    </View>
  );
}
