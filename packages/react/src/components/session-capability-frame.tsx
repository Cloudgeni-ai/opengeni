import { useImageLoadRecovery } from "../lib/image-load-recovery";
import {
  CalendarIcon,
  CheckIcon,
  CloudIcon,
  ContactIcon,
  FilesIcon,
  InfoIcon,
  MailIcon,
  ShieldCheckIcon,
  XIcon,
  type LucideIcon,
} from "lucide-react";
import { Dialog } from "radix-ui";
import { ModalLayer } from "../lib/modal-layer";
import type { IntegrationExperienceIcon } from "../integration-presentation";
import { containedPortal } from "../ui/portal-container";
import { useRef, type ReactNode, type RefObject } from "react";
import { usePortalTokenStyle } from "../lib/use-portal-token-style";
import { useOpenGeniText } from "../messages/runtime";
import { displayImageSrc } from "../lib/content-hosting";
import { useLogoInk } from "../use-logo-ink";

const DialogContainedPortal = containedPortal(Dialog.Portal);

export type SessionCapabilityFrameProps = {
  name: string;
  subtitle: string;
  logo: string | null;
  /**
   * The service's kind of content, drawn when it has no logo, so a reviewed
   * service never reads as two letters of its name.
   */
  icon?: IntegrationExperienceIcon | undefined;
  /** A short kind label for the setup dialog's subtitle; the card itself shows none. */
  typeLabel: string;
  /**
   * A quiet kind label in the line under the name ("MCP server"), only where
   * it tells a person what they are trusting (a server someone added by
   * hand) before they connect it. Reviewed services show none, and a
   * connected card drops it: its status is the one thing it says.
   */
  badge?: string | undefined;
  description: string;
  /**
   * The description is the agent's reason for asking: keep it to two lines so
   * a long rationale never pushes the action down. State and guidance copy
   * stays whole.
   */
  clampDescription?: boolean | undefined;
  skill: boolean;
  expanded: boolean;
  complete: boolean;
  /** Completion copy must reflect the provider's actual scope of access. */
  completeLabel?: string | undefined;
  /**
   * The host already says the completed status beside the card (a summary
   * line above it), so the card doesn't say it a second time.
   */
  statusShownOutside?: boolean | undefined;
  actionLabel: string;
  /**
   * The action's full name when its label is only the verb ("Connect"),
   * because the card's title already names what it connects.
   */
  actionAriaLabel?: string | undefined;
  /** Direct navigation actions should not announce a dialog on the card. */
  opensDialog?: boolean;
  note: string;
  onOpen(): void;
  onClose(): void;
  busy?: boolean;
  opener?: RefObject<HTMLButtonElement | null>;
  cardRef?: RefObject<HTMLElement | null>;
  children?: ReactNode;
  /** A catalogue row can own the opener while reusing the same details dialog. */
  dialogOnly?: boolean;
  /**
   * Replaces the action when the viewer cannot start setup here (the provider
   * is not configured, or someone else must connect it). Say why and who can.
   */
  actionUnavailable?: ReactNode;
  /** Host-owned content inside the card, under its status or actions. */
  details?: ReactNode;
  /** Protected setup can stay in the conversation instead of opening a dialog. */
  inlineSetup?: ReactNode;
  /**
   * Still finding out whether setup is needed: show the description only, with
   * no action, so the card never offers a step it may not need.
   */
  pending?: boolean | undefined;
  /**
   * The card couldn't check its state: the description is the announced
   * problem and the action only retries, so there is nothing to authorize.
   */
  problem?: boolean | undefined;
};

const MARK_ICONS: Readonly<Record<IntegrationExperienceIcon, LucideIcon>> = {
  calendar: CalendarIcon,
  cloud: CloudIcon,
  contacts: ContactIcon,
  files: FilesIcon,
  mail: MailIcon,
};

/** "Google Calendar" reads as GC, a one-word name keeps its first two letters. */
export function capabilityMarkInitials(name: string): string {
  const words = name.trim().split(/\s+/).filter(Boolean);
  const initials =
    words.length > 1 ? words.map((word) => [...word][0]).join("") : [...(words[0] ?? "")].join("");
  return [...initials].slice(0, 2).join("").toUpperCase();
}

function Mark({
  src,
  name,
  icon,
  blank = false,
}: {
  src: string | null;
  name: string;
  icon?: IntegrationExperienceIcon | undefined;
  /** Still checking: an empty tile, so initials never swap for the logo. */
  blank?: boolean;
}) {
  const image = useImageLoadRecovery(src ? displayImageSrc(src) : null, {
    referrerPolicy: "no-referrer",
  });
  const Icon = icon ? MARK_ICONS[icon] : null;
  const { ink, measure } = useLogoInk(src);
  return (
    <span
      className="og-session-capability-logo"
      data-mark={src && !image.failed ? "image" : Icon ? "icon" : blank ? "blank" : "initials"}
      aria-hidden
    >
      {src && !image.failed ? (
        <img
          ref={measure}
          src={displayImageSrc(src)}
          alt=""
          loading="lazy"
          decoding="async"
          referrerPolicy="no-referrer"
          data-og-logo-ink={ink}
          onLoad={(event) => measure(event.currentTarget)}
          onError={image.onError}
        />
      ) : Icon ? (
        <Icon size={18} strokeWidth={1.75} />
      ) : blank ? null : (
        capabilityMarkInitials(name)
      )}
    </span>
  );
}

/** The same conversation card in the console and embedded clients. Setup
 * content owns the provider flow; this frame owns identity and protected focus. */
export function SessionCapabilityFrame({
  name,
  subtitle,
  logo,
  icon,
  typeLabel,
  badge,
  description,
  clampDescription = false,
  skill,
  expanded,
  complete,
  completeLabel,
  statusShownOutside = false,
  actionLabel,
  actionAriaLabel,
  opensDialog = true,
  note,
  onOpen,
  onClose,
  busy = false,
  opener,
  cardRef,
  children,
  dialogOnly = false,
  actionUnavailable,
  details,
  inlineSetup,
  pending = false,
  problem = false,
}: SessionCapabilityFrameProps) {
  const t = useOpenGeniText();
  const localOpener = useRef<HTMLButtonElement>(null);
  const localCard = useRef<HTMLElement>(null);
  const buttonRef = opener ?? localOpener;
  const sectionRef = cardRef ?? localCard;
  const portalStyle = usePortalTokenStyle(sectionRef.current);
  // A row without a better name is titled by its domain; never say it twice.
  const shownSubtitle = subtitle.trim().toLowerCase() === name.trim().toLowerCase() ? "" : subtitle;
  // One quiet line under the name; the kind label only before connecting.
  const meta = [complete ? "" : badge, shownSubtitle].filter(Boolean).join(" · ");
  const identity = (
    <>
      <Mark src={logo} name={name} icon={icon} blank={pending} />
      <div className="og-session-capability-identity">
        <h3>{name}</h3>
        {meta ? <span>{meta}</span> : null}
      </div>
    </>
  );
  return (
    <div className="og-session-capability">
      <section
        hidden={dialogOnly}
        style={dialogOnly ? { display: "none" } : undefined}
        ref={sectionRef}
        tabIndex={-1}
        aria-label={t("sessionCapabilityFrame.nameSetup", { name })}
        data-state={complete ? "complete" : pending ? "pending" : expanded ? "setup" : "suggested"}
        className="og-session-capability-shell"
      >
        <div className="og-session-capability-header">{identity}</div>
        {complete ? (
          statusShownOutside ? null : (
            // One status, its check beside it. Focusable so a card that just
            // finished can keep keyboard focus.
            <p
              role="status"
              tabIndex={-1}
              className="og-session-capability-copy og-session-capability-status"
            >
              <CheckIcon size={14} aria-hidden />
              {completeLabel ??
                (skill
                  ? t("sessionCapabilityFrame.installed")
                  : t("sessionCapabilityFrame.connected"))}
            </p>
          )
        ) : (
          <>
            <p
              role={problem ? "status" : undefined}
              className="og-session-capability-copy"
              data-clamp={clampDescription ? "" : undefined}
              title={clampDescription ? description : undefined}
            >
              {description}
            </p>
            {pending ? null : inlineSetup ? (
              <div className="og-session-capability-setup">{inlineSetup}</div>
            ) : actionUnavailable ? (
              <div className="og-session-capability-actions" data-unavailable="">
                <span role="note">
                  <InfoIcon size={13} aria-hidden />
                  {actionUnavailable}
                </span>
              </div>
            ) : (
              <div className="og-session-capability-actions">
                {problem ? null : (
                  <span>
                    <ShieldCheckIcon size={13} aria-hidden />
                    {skill
                      ? t("sessionCapabilityFrame.guidanceOnlyNoAccountAccess")
                      : t("sessionCapabilityFrame.youChooseWhatToAuthorize")}
                  </span>
                )}
                <button
                  ref={buttonRef}
                  type="button"
                  onClick={onOpen}
                  disabled={busy}
                  aria-label={actionAriaLabel}
                  aria-haspopup={opensDialog ? "dialog" : undefined}
                  aria-expanded={opensDialog ? expanded : undefined}
                >
                  {actionLabel}
                </button>
              </div>
            )}
          </>
        )}
        {details}
      </section>
      {!complete && !pending && !dialogOnly && note ? (
        <p className="og-session-capability-note">{note}</p>
      ) : null}
      <Dialog.Root
        open={expanded && !complete && !pending}
        onOpenChange={(open) => {
          if (!open && !busy) onClose();
        }}
      >
        <DialogContainedPortal>
          <ModalLayer className="og-root og-session-capability-overlay" style={portalStyle}>
            <Dialog.Content
              className="og-root og-session-capability-dialog"
              style={portalStyle}
              onEscapeKeyDown={(event) => {
                if (busy) event.preventDefault();
              }}
              onInteractOutside={(event) => {
                if (busy) event.preventDefault();
              }}
              onCloseAutoFocus={(event) => {
                event.preventDefault();
                const target = buttonRef.current?.isConnected
                  ? buttonRef.current
                  : sectionRef.current;
                // Keep the view where the conversation is; focus alone must not scroll.
                if (target?.isConnected) target.focus({ preventScroll: true });
              }}
            >
              <div className="og-session-capability-dialog-header">
                <Mark src={logo} name={name} icon={icon} />
                <div>
                  <Dialog.Title>{name}</Dialog.Title>
                  <Dialog.Description>
                    {[typeLabel, shownSubtitle].filter(Boolean).join(" · ")}
                  </Dialog.Description>
                </div>
                {!busy ? (
                  <Dialog.Close aria-label={t("sessionCapabilityFrame.closeConnectionSetup")}>
                    <XIcon size={18} />
                  </Dialog.Close>
                ) : null}
              </div>
              <div className="og-session-capability-dialog-body">{children}</div>
            </Dialog.Content>
          </ModalLayer>
        </DialogContainedPortal>
      </Dialog.Root>
    </div>
  );
}
