import type { SkillReviewReference } from "@opengeni/contracts";
import {
  readSkillBase,
  skillFilesInReviewOrder,
  skillRevisionChanges,
} from "@opengeni/contracts/skill-revision-changes";
import { useOpenGeniText } from "@opengeni/react/messages";
import type { SkillRecord } from "@opengeni/sdk";
import { useEffect, useMemo, useState } from "react";
import { ScrollView, Text, useWindowDimensions, View, type TextStyle } from "react-native";
import { DecisionLink } from "./decision-card";
import { useDecisionFrame } from "./decision-frame";
import { NativeReviewChanges } from "./review-changes";
import { fontStyle, useNativeTimelineTheme } from "./theme";

/** Reads one exact Skill revision, as the web form's `loadSkillReview`. */
export type NativeSkillReviewLoader = (reference: SkillReviewReference) => Promise<SkillRecord>;

type Loaded =
  | { status: "loading" }
  | { status: "failed" }
  | { status: "ready"; proposal: SkillRecord; base: SkillRecord | "failed" | null };

/**
 * What a "Save this Skill?" question saves, as the web form shows it: an
 * update's changes against the revision it was proposed against, a new
 * Skill's files. Only that exact revision is shown; anything else fails,
 * and `onVerified` tells the form whether Save may go ahead.
 */
export function NativeSkillReview({
  reference,
  load,
  onVerified,
}: {
  reference: SkillReviewReference;
  load: NativeSkillReviewLoader;
  onVerified?: ((verified: boolean) => void) | undefined;
}) {
  const theme = useNativeTimelineTheme();
  const c = theme.colors;
  const t = useOpenGeniText();
  // In-chat cards stay compact: what it saves takes under a third of the screen.
  const { height: windowHeight } = useWindowDimensions();
  const framed = useDecisionFrame() !== null;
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
        (proposal.removalOperationId ?? undefined) !==
          (reference.removalOperationId ?? undefined) ||
        !proposal.files.some((file) => file.path === "SKILL.md")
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
  // Save goes ahead only once the exact proposal has been read and checked.
  const verified = loaded.status === "ready";
  useEffect(() => {
    onVerified?.(verified);
  }, [onVerified, verified]);
  const base = loaded.status === "ready" ? loaded.base : null;
  const compared = base !== null && base !== "failed";
  const changes = useMemo(() => {
    if (loaded.status !== "ready" || base === null || base === "failed") return [];
    return skillRevisionChanges(base, loaded.proposal).map((change) => ({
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
    }));
  }, [loaded, base, t]);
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
      {loaded.proposal.scope === "organization" ? (
        <Text style={{ ...small, color: c["fg-muted"] }}>
          {t("humanInputForm.savingChangesTheOrganization")}
        </Text>
      ) : null}
      {base === "failed" ? (
        <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 6 }}>
          <Text style={{ ...small, color: c["fg-muted"] }}>
            {t("skillReview.compareUnavailable")}
          </Text>
          <DecisionLink label={t("skillReview.retry")} onPress={retry} />
        </View>
      ) : null}
      <ScrollView
        nestedScrollEnabled
        // On a card in the stack all of it stands there, and the card scrolls.
        scrollEnabled={!framed}
        style={framed ? undefined : { maxHeight: Math.round(windowHeight * 0.3) }}
      >
        {!compared ? (
          // A new Skill, or one that couldn't be compared: its files as they are.
          <View style={{ gap: 10 }}>
            {skillFilesInReviewOrder(loaded.proposal.files).map((file) => (
              <View key={file.path} style={{ gap: 4 }}>
                <Text style={{ ...small, color: c["fg-muted"] }}>{file.path}</Text>
                <Text
                  selectable
                  style={{
                    ...small,
                    ...fontStyle(theme, 400, "mono"),
                    fontSize: theme.size.xs,
                    color: c.fg,
                    padding: 8,
                    borderRadius: theme.radius.md,
                    borderWidth: 1,
                    borderColor: c.border,
                  }}
                >
                  {file.content}
                </Text>
              </View>
            ))}
          </View>
        ) : changes.length > 0 ? (
          <NativeReviewChanges changes={changes} />
        ) : (
          <Text style={{ ...small, color: c["fg-muted"] }}>{t("skillReview.noChanges")}</Text>
        )}
      </ScrollView>
    </View>
  );
}
