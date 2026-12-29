// What a card says: who asks, what was answered before, the question, its
// pictures and choices, and what the agent suggests.
import type { DecisionCard, DecisionCardChoice, DecisionCardPicture } from "@opengeni/sdk";
import {
  CheckIcon,
  ChevronRightIcon,
  ExternalLinkIcon,
  LoaderCircleIcon,
  PencilIcon,
  RotateCcwIcon,
} from "lucide-react";
import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";

import { Markdown } from "../../../components/markdown";
import { EditNotes, EmailEditor } from "../../../components/tool-review-edit";
import {
  decisionCardAdvice,
  decisionCardSuggestion,
  decisionCardWithoutAnswer,
  decisionCardEarlierWords,
  useDecisionCardDraft,
  type DecisionCardFill,
  type DecisionCardFilled,
} from "../../../decision-cards-model";
import { useOpenGeniText } from "../../../messages";
import { readStoredFilePreviewUrl, useStoredFilePreview } from "../../../stored-file-preview";
import {
  useLightbox,
  useLightboxGalleryItem,
  type LightboxImageLink,
} from "../../../timeline/screenshot-lightbox";
import { Button } from "../../../ui/button";
import { useDelayedFlag } from "../../../ui/content-swap";
import { useAppContext } from "../../app-context";
import { Link, useNavigate } from "../../lib/navigation";
import { useWorkspaceAppLinkResolver } from "../../lib/session-artifact-navigation";
import { cn } from "../../lib/utils";
import { EXTRA_ROOM } from "./grown-room";
import { LINE_ROOM } from "./more-below";
import {
  DecisionCardAvatar,
  decisionCardChat,
  useDecisionCardAsker,
  useDecisionDeckHost,
} from "./host";

type OwnHtmlProps = {
  card: DecisionCard;
  fill: DecisionCardFill | null;
  /** Null when it can't be drawn. */
  onFill: (filled: DecisionCardFilled | null) => void;
  /** Its height is known: what comes below it can take its place. */
  onDrawn: () => void;
};

/** Until it has told what its controls say; then the card says it in words. */
const TELLS_WITHIN_MS = 8_000;
/** What draws an agent's HTML: only a stack that has some loads it. */
let drawer: ((props: OwnHtmlProps & { onHere: () => void }) => ReactNode) | null = null;

/** The agent's own HTML, or a sign that it is on its way. One for each version of a card. */
function OwnHtml(props: OwnHtmlProps) {
  const latest = useRef(props);
  latest.current = props;
  const [Drawer, setDrawer] = useState(() => drawer);
  const [told, setTold] = useState(false);
  const [here, setHere] = useState(false);
  const slow = useDelayedFlag(!here);
  useEffect(() => {
    if (Drawer) return;
    let wanted = true;
    const load = async () => {
      try {
        drawer = (await import("./html")).default;
        if (wanted) setDrawer(() => drawer);
      } catch {
        // The words show; the next card asks for it again.
        if (wanted) latest.current.onFill(null);
      }
    };
    void load();
    return () => {
      wanted = false;
    };
  }, [Drawer]);
  useEffect(() => {
    if (told) return;
    const timer = setTimeout(() => latest.current.onFill(null), TELLS_WITHIN_MS);
    return () => clearTimeout(timer);
  }, [told]);
  return (
    <div aria-busy={here ? undefined : "true"}>
      {slow ? (
        <LoaderCircleIcon
          aria-hidden="true"
          className="absolute size-[18px] text-og-fg-muted motion-safe:animate-og-tw-spin"
        />
      ) : null}
      {Drawer ? (
        <Drawer
          {...props}
          onFill={(filled) => {
            setTold(true);
            props.onFill(filled);
          }}
          onHere={() => setHere(true)}
        />
      ) : null}
    </div>
  );
}

/** How the card's question looks, also when its chat's own form asks it. */
export const CARD_TITLE =
  "text-[20px] leading-[26px] font-semibold tracking-[-0.012em] text-pretty break-words text-og-fg";

/** The agent's line on top of the card; it opens the chat. */
export function DecisionCardWho({ card }: { card: DecisionCard }) {
  const t = useOpenGeniText();
  const asker = useDecisionCardAsker(card);
  const workspace = useDecisionDeckHost().fromWorkspace(card);
  return (
    <Link
      {...decisionCardChat(card)}
      aria-label={[t("decisionCards.openChat"), asker.name, asker.chat, workspace]
        .filter(Boolean)
        .join(", ")}
      draggable={false}
      className={cn(
        "group relative -ml-1.5 flex min-h-9 min-w-0 items-center gap-2 rounded-full bg-og-surface-2 pr-2.5 pl-2 text-[13px] leading-6 no-underline",
        "transition-colors duration-[120ms] hover:bg-og-surface-3",
        // As tall as a finger, without looking it.
        "after:absolute after:inset-x-0 after:-inset-y-1",
      )}
    >
      <DecisionCardAvatar card={card} asker={asker} />
      {asker.name ? <span className="shrink-0 font-medium text-og-fg">{asker.name}</span> : null}
      {asker.chat ? (
        <span
          className={cn("truncate", asker.name ? "text-og-fg-muted" : "font-medium text-og-fg")}
        >
          {asker.chat}
        </span>
      ) : null}
      {workspace ? (
        <span className="-ml-1 max-w-[40%] shrink-0 truncate text-og-fg-muted max-[359px]:hidden">
          · {workspace}
        </span>
      ) : null}
      <ChevronRightIcon
        aria-hidden="true"
        className="-ml-1 size-4 shrink-0 text-og-fg-subtle transition-transform duration-[120ms] group-hover:translate-x-0.5"
      />
    </Link>
  );
}

/** The card's own words; its links open as they would in its chat. */
export function CardText({ card }: { card: DecisionCard }) {
  const navigate = useNavigate();
  const openSession = useCallback(
    (workspaceId: string, sessionId: string) =>
      void navigate({
        to: "/workspaces/$workspaceId/sessions/$sessionId",
        params: { workspaceId, sessionId },
      }),
    [navigate],
  );
  const resolveLink = useWorkspaceAppLinkResolver(card.workspaceId, openSession);
  return (
    <Markdown
      resolveLink={resolveLink}
      suppressImages
      className={cn(
        "markdown-stream text-[15px] text-og-fg-label",
        "[&_:is(p,li)]:leading-[22px] [&_:is(p,ul,ol)]:my-2 [&_strong]:text-og-fg",
      )}
    >
      {card.body}
    </Markdown>
  );
}

/** What was answered last time, and what is different since. */
function Again({ card }: { card: DecisionCard }) {
  const t = useOpenGeniText();
  const { subjectId } = useDecisionDeckHost();
  if (card.state === "assumed" && card.assumed) {
    const { pick, because } = card.assumed;
    return (
      <div className="flex flex-col gap-1 rounded-[12px] bg-og-surface-2 px-3.5 py-3 text-[15px] leading-[21px] break-words text-og-fg">
        <p>{t("decisionCards.assumedForYou", { pick })}</p>
        {because ? (
          <p className="text-og-fg-muted">{t("decisionCards.assumedBecause", { because })}</p>
        ) : null}
      </div>
    );
  }
  const said = decisionCardEarlierWords(card, subjectId, t);
  if (!said && !card.changed) return null;
  return (
    <div className="flex flex-col gap-1 rounded-[12px] bg-og-surface-2 px-3.5 py-3">
      {said ? (
        <p className="flex gap-[7px] text-[13px] leading-5 text-og-fg-muted">
          <RotateCcwIcon aria-hidden="true" className="mt-[3px] size-3.5 shrink-0" />
          <span className="line-clamp-4 min-w-0 break-words">{said}</span>
        </p>
      ) : null}
      {card.changed ? (
        <p className="text-[15px] leading-[21px] break-words text-og-fg">{card.changed}</p>
      ) : null}
    </div>
  );
}

/** Labels in one column, what they say beside them (or below, in a narrow column). */
function Rows(props: {
  rows: readonly { label: string; value: string }[];
  stacked?: boolean | undefined;
  className?: string | undefined;
}) {
  if (props.rows.length === 0) return null;
  return (
    <dl className={cn("grid content-start", props.stacked ? "gap-4" : "gap-2", props.className)}>
      {props.rows.map(({ label, value }) => (
        <div
          key={label}
          className={cn(
            "grid leading-[21px]",
            props.stacked ? "gap-0.5" : "grid-cols-[82px_minmax(0,1fr)] gap-3",
          )}
        >
          <dt className="text-[13px] text-og-fg-muted">{label}</dt>
          <dd className="m-0 text-[15px] break-words text-og-fg">{value}</dd>
        </div>
      ))}
    </dl>
  );
}

/** The text a yes sends: the person can change it first, where the server takes their version. */
function Draft(props: { card: DecisionCard; draft: NonNullable<DecisionCard["draft"]> }) {
  const t = useOpenGeniText();
  const { subjectId } = useDecisionDeckHost();
  const own = useDecisionCardDraft(props.card, subjectId);
  const draft = own?.shown ?? props.draft;
  const editing = own?.edit.editing ?? false;
  const head = (label: string, value: string) => (
    <div className="flex gap-2">
      <dt className="min-w-[52px] shrink-0 text-og-fg-muted">{label}</dt>
      <dd className="m-0 min-w-0 break-words">{value}</dd>
    </div>
  );
  const heads = !editing && (draft.to || draft.subject) && (
    <dl className={cn(own ? "min-w-0 flex-1" : "border-b border-og-border px-3.5 py-2.5")}>
      {draft.to ? head(t("decisionCards.to"), draft.to) : null}
      {draft.subject ? head(t("decisionCards.subject"), draft.subject) : null}
    </dl>
  );
  return (
    <div className="rounded-[12px] border border-og-border text-[14px] leading-[21px] text-og-fg">
      {own ? (
        // It stays in sight, so a long text can be closed from anywhere in it. A pixel
        // higher than its place, or a scaled screen shows a line of text above it.
        <div className="sticky -top-px z-[1] flex items-start gap-3 rounded-t-[11px] border-b border-og-border bg-og-surface-1 py-2.5 pr-2 pl-3.5">
          {heads || (
            <span className="min-w-0 flex-1 text-og-fg-muted">
              {t(editing ? "decisionCards.draftEditing" : "toolActionReview.edit.body")}
            </span>
          )}
          <Button
            type="button"
            variant="ghost"
            size="sm"
            aria-expanded={editing}
            data-decision-draft-edit
            className="-my-1.5 shrink-0 pointer-coarse:-my-[11.5px] pointer-coarse:h-11"
            onClick={editing ? own.edit.finish : own.edit.start}
          >
            {editing ? <CheckIcon aria-hidden="true" /> : <PencilIcon aria-hidden="true" />}
            {t(editing ? "toolActionReview.edit.done" : "toolActionReview.edit")}
          </Button>
        </div>
      ) : (
        heads
      )}
      {own && (editing || own.edit.earlier || own.edit.changed.length > 0) ? (
        <div className={cn("px-3.5 pt-3", editing && "pb-3.5")}>
          <EditNotes edit={own.edit} disabled={false} choices={props.card.choices.length > 0} />
          {editing ? (
            <EmailEditor
              key={own.review.revision}
              review={own.review}
              edit={own.edit}
              disabled={false}
            />
          ) : null}
        </div>
      ) : null}
      {editing ? null : (
        <p
          className={cn(
            "px-3.5 py-3 break-words whitespace-pre-line",
            own && (own.edit.earlier || own.edit.changed.length > 0) && "pt-0",
          )}
        >
          {draft.text}
        </p>
      )}
    </div>
  );
}

/** Until the picture says how tall it is. */
const PICTURE_ASPECT = 4 / 3;
/**
 * How tall a choice's picture may be in the card's visible part (`cqh`), so
 * the names under the pictures show without scrolling: what is left when the
 * title, the text and the names have theirs. The large view shows the rest.
 * Room the card gets beyond the usual is for its text: the picture stays as it is.
 */
const CHOICE_PICTURE_MAX = {
  wide: `clamp(120px, 100cqh + var(${LINE_ROOM}, 0px) - var(${EXTRA_ROOM}, 0px) - 240px, 420px)`,
  narrow: `clamp(120px, 100cqh + var(${LINE_ROOM}, 0px) - 296px, 420px)`,
};

/** One picture, whole and never cropped, at its own shape. Pressing it shows it large. */
function Picture(props: {
  card: DecisionCard;
  picture: DecisionCardPicture;
  /** Only the card on screen offers its pictures to the large view. */
  live: boolean;
  selected?: boolean | undefined;
  maxHeight?: string | undefined;
}) {
  const { card, picture } = props;
  const t = useOpenGeniText();
  const { client } = useAppContext();
  const lightbox = useLightbox();
  const button = useRef<HTMLButtonElement>(null);
  const [aspect, setAspect] = useState<number | null>(null);
  const shape = aspect ?? PICTURE_ASPECT;
  const maxHeight = props.maxHeight ?? "420px";
  const source = { client, workspaceId: card.workspaceId };
  const { failed, onError, url } = useStoredFilePreview(source, {
    id: picture.fileId,
    contentType: "image/*",
  });
  const link: LightboxImageLink = (options) =>
    readStoredFilePreviewUrl(source, picture.fileId, options);
  useLightboxGalleryItem(
    button,
    props.live && !failed
      ? {
          load: async () => ({
            src: url ?? (await link({ refresh: false })),
            caption: picture.shows,
            label: picture.shows,
            link,
          }),
        }
      : null,
  );
  return (
    <button
      ref={button}
      type="button"
      disabled={!url}
      aria-label={t("decisionCards.openPicture", { label: picture.shows })}
      onClick={() => {
        if (!url) return;
        lightbox.open(
          url,
          picture.shows,
          button.current,
          picture.shows,
          undefined,
          undefined,
          undefined,
          link,
        );
      }}
      // A tall picture stops at its height, and its frame stays close to it.
      style={{ aspectRatio: shape, maxHeight, maxWidth: `calc(${maxHeight} * ${shape})` }}
      className={cn(
        "relative grid w-full place-items-center overflow-hidden rounded-[12px] border border-og-border-strong bg-og-surface-2",
        "transition-shadow duration-[120ms] enabled:cursor-zoom-in",
        props.selected && "ring-2 ring-og-accent ring-offset-2 ring-offset-og-surface-1",
      )}
    >
      {url ? (
        <img
          src={url}
          alt=""
          draggable={false}
          onLoad={({ currentTarget: { naturalWidth, naturalHeight } }) =>
            setAspect(naturalHeight ? naturalWidth / naturalHeight : PICTURE_ASPECT)
          }
          onError={onError}
          className={cn(
            "absolute inset-0 size-full object-contain transition-opacity duration-200",
            aspect === null && "opacity-0",
          )}
        />
      ) : null}
      {failed ? (
        <span className="p-3 text-center text-[13px] leading-[18px] text-og-fg-muted">
          {t("decisionCards.couldnTOpenPicture")}
        </span>
      ) : aspect === null ? (
        <LoaderCircleIcon
          aria-hidden="true"
          className="size-4 text-og-fg-muted motion-safe:animate-og-tw-spin"
        />
      ) : null}
    </button>
  );
}

function ChoiceRow(props: {
  choice: DecisionCardChoice;
  /** It is what the agent suggests. */
  suggested: boolean;
  group: string;
  on: boolean;
  boxed: boolean;
  onPick: () => void;
}) {
  const { boxed, choice, on, suggested } = props;
  const t = useOpenGeniText();
  return (
    <label
      className={cn(
        "flex cursor-pointer gap-2.5 rounded-[12px]",
        "has-focus-visible:outline-2 has-focus-visible:outline-offset-2 has-focus-visible:outline-og-accent/70",
        boxed
          ? "min-h-12 items-center border border-og-border px-3.5 py-2.5 transition-colors duration-[120ms] hover:bg-og-hover"
          : // Side by side under their pictures, the names stay on one line.
            "min-h-11 items-start py-1",
        // A thicker edge without moving the text.
        boxed && on && "border-og-accent shadow-[inset_0_0_0_1px_var(--og-color-accent)]",
      )}
    >
      <input
        type="radio"
        name={props.group}
        checked={on}
        onChange={props.onPick}
        className={cn(
          "m-0 size-5 shrink-0 cursor-pointer appearance-none rounded-full bg-og-surface-1 outline-hidden!",
          on ? "border-[6px] border-og-accent" : "border-[1.5px] border-og-border-strong",
        )}
      />
      <span className="min-w-0 flex-1 break-words">
        <span
          data-decision-choice={choice.id}
          className="block text-[15px] leading-5 font-medium text-og-fg"
        >
          {choice.label}
        </span>
        {suggested || choice.note ? (
          <span className="block text-[13px] leading-[18px] text-og-fg-muted">
            {suggested ? (
              <span className="font-medium text-og-fg-label">{t("decisionCards.suggested")}</span>
            ) : null}
            {suggested && choice.note ? " · " : null}
            {choice.note}
          </span>
        ) : null}
      </span>
    </label>
  );
}

const columns = (count: number, children: ReactNode, className?: string) => (
  <div
    className={cn("grid content-start gap-x-3.5 gap-y-4", count > 1 && "grid-cols-2", className)}
  >
    {children}
  </div>
);

export function DecisionCardBody(props: {
  card: DecisionCard;
  /** The agent's line, which the card fades while it is dragged. */
  who: ReactNode;
  live: boolean;
  choiceId: string | null;
  onPick: (choiceId: string) => void;
  /** What its own controls say; null until its HTML is drawn. */
  fill: DecisionCardFill | null;
  onFill: (filled: DecisionCardFilled | null) => void;
  /** Which version's own HTML has its room, so that what is below it stands where it will. */
  onRoom: (cardId: string, revision: number | null) => void;
}) {
  const { card, choiceId, fill, live, onRoom } = props;
  const t = useOpenGeniText();
  const { wide } = useDecisionDeckHost();
  const [drawn, setDrawn] = useState<number | null>(null);
  const html = card.html && !fill?.failed ? card.html : null;
  /** What stands below the HTML waits for its height, so nothing jumps. */
  const settling = html !== null && drawn !== card.revision;
  const own = Boolean(card.html);
  useLayoutEffect(() => {
    if (own) onRoom(card.id, settling ? null : card.revision);
  }, [card.id, card.revision, onRoom, own, settling]);
  const title = useId();
  const group = useId();
  const pictured = card.choices.some((choice) => choice.picture);
  // Room beside two pictures: the advice goes there instead of below the fold.
  const beside = wide && pictured && card.choices.length <= 2;
  const across = beside ? "col-span-full" : undefined;
  const choice = (each: DecisionCardChoice, boxed: boolean) => (
    <ChoiceRow
      key={each.id}
      choice={each}
      suggested={each.id === card.suggestedChoiceId}
      group={group}
      boxed={boxed}
      on={each.id === choiceId}
      onPick={() => props.onPick(each.id)}
    />
  );
  return (
    <div
      className={cn(
        wide ? "gap-4 px-7 py-6" : "gap-3.5 px-5 pt-[18px] pb-5",
        beside
          ? "grid grid-cols-[312px_minmax(0,1fr)] content-start gap-x-7 *:min-w-0"
          : "flex flex-col",
        settling && "[&>[data-decision-card-own]~*]:invisible",
      )}
    >
      <div className={cn("flex min-w-0 flex-col", across)}>{props.who}</div>
      <div className={cn("empty:hidden", across)}>
        <Again card={card} />
      </div>
      <h2 id={title} className={cn(CARD_TITLE, across)}>
        {card.title}
      </h2>
      {/* Before the text, or a long one keeps it from the person who decides. */}
      {wide ? null : <Rows rows={decisionCardSuggestion(card, t)} />}
      {html ? (
        <div data-decision-card-own className={across}>
          <OwnHtml
            key={card.revision}
            card={card}
            fill={fill}
            onFill={props.onFill}
            onDrawn={() => setDrawn(card.revision)}
          />
        </div>
      ) : card.body ? (
        <div className={cn("max-w-[62ch]", across)}>
          <CardText card={card} />
        </div>
      ) : null}
      {card.draft ? (
        <div className={across}>
          <Draft card={card} draft={card.draft} />
        </div>
      ) : null}
      {card.pictures.length > 0
        ? columns(
            card.pictures.length,
            card.pictures.map((picture) => (
              <figure key={picture.fileId} className="m-0 flex min-w-0 flex-col gap-2.5">
                <Picture card={card} picture={picture} live={live} />
                <figcaption className="text-[13px] leading-[18px] text-og-fg-muted">
                  {picture.shows}
                </figcaption>
              </figure>
            )),
            across,
          )
        : null}
      {card.choices.length > 0 ? (
        <div role="radiogroup" aria-labelledby={title}>
          {pictured ? (
            columns(
              card.choices.length,
              card.choices.map((each) => (
                <div key={each.id} className="flex min-w-0 flex-col gap-2">
                  {each.picture ? (
                    <Picture
                      card={card}
                      picture={each.picture}
                      live={live}
                      maxHeight={wide ? CHOICE_PICTURE_MAX.wide : CHOICE_PICTURE_MAX.narrow}
                      selected={each.id === choiceId}
                    />
                  ) : null}
                  {choice(each, false)}
                </div>
              )),
            )
          ) : (
            <div className="grid gap-2">{card.choices.map((each) => choice(each, true))}</div>
          )}
        </div>
      ) : null}
      {beside ? <Rows stacked rows={decisionCardAdvice(card, t)} /> : null}
      <Rows rows={card.facts} className={across} />
      {card.link ? (
        <a
          href={card.link.url}
          target="_blank"
          rel="noreferrer"
          className={cn(
            "og-link inline-flex min-h-8 items-center gap-1.5 self-start justify-self-start text-[15px] leading-[22px] font-medium pointer-coarse:min-h-11",
            across,
          )}
        >
          <span className="min-w-0 break-words">{card.link.label}</span>
          <ExternalLinkIcon aria-hidden="true" className="size-3.5 shrink-0" />
        </a>
      ) : null}
      {beside ? null : (
        <Rows
          rows={(wide ? decisionCardAdvice : decisionCardWithoutAnswer)(card, t)}
          className="border-t border-og-border pt-3.5"
        />
      )}
    </div>
  );
}
