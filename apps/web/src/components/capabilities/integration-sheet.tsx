import { FolderIcon, Loader2Icon } from "lucide-react";
import type { ReactNode, RefObject } from "react";

import {
  IntegrationChipView,
  IntegrationMarkView,
} from "@/components/capabilities/integration-row";
import {
  INTEGRATION_LOCKED_SENTENCE,
  type IntegrationAccess,
  type IntegrationFact,
  type IntegrationFooter,
  type IntegrationOption,
  type IntegrationToolsBlock,
  type IntegrationViewModel,
} from "@opengeni/react/app/components/capabilities/integration-view-model";
import { Button } from "@opengeni/react/ui/button";
import { CapabilityDialogContent } from "@opengeni/react/app/components/capabilities/detail-dialog";
import { Notice } from "@opengeni/react/ui/notice";
import { Select } from "@opengeni/react/ui/select";
import {
  Dialog as Sheet,
  DialogDescription as SheetDescription,
  DialogHeader as SheetHeader,
  DialogTitle as SheetTitle,
} from "@opengeni/react/ui/dialog";
import { cn } from "@opengeni/react/app/lib/utils";

/** Stable element id for a disclosure so affordances can aria-describedby it. */
export function integrationDisclosureElementId(disclosureId: string): string {
  return `integration-disclosure-${disclosureId}`;
}

export function describedBy(disclosureId: string | undefined): string | undefined {
  return disclosureId ? integrationDisclosureElementId(disclosureId) : undefined;
}

/**
 * The one detail sheet for every integration. Four blocks in a fixed order
 * (Connection, Access, Options, Action); empty blocks are omitted and there is
 * no provider-specific branch here. Deep provider dialogs live behind the
 * Access block's single edit affordance or an option's action link.
 */
export function IntegrationSheet({
  model,
  open,
  onOpenChange,
  restoreFocusRef,
}: {
  model: IntegrationViewModel | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /**
   * The element that opened this sheet, captured synchronously by the route.
   * The sheet is controlled and has no Radix trigger, so without this the
   * closing focus scope has nothing to return to and focus falls to the body.
   */
  restoreFocusRef?: RefObject<HTMLElement | null>;
}) {
  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <CapabilityDialogContent
        aria-labelledby={model ? `integration-sheet-title-${model.id}` : undefined}
        onCloseAutoFocus={(event) => {
          const opener = restoreFocusRef?.current ?? null;
          if (restoreFocusRef) restoreFocusRef.current = null;
          if (!opener?.isConnected) return;
          event.preventDefault();
          opener.focus();
        }}
      >
        {model ? <IntegrationSheetBody model={model} /> : null}
      </CapabilityDialogContent>
    </Sheet>
  );
}

/** The sheet's content: header, the four blocks in fixed order, and the footer. */
export function IntegrationSheetBody({ model }: { model: IntegrationViewModel }) {
  return (
    <div
      className="flex min-h-0 flex-1 flex-col"
      data-integration-sheet={model.id}
      role="region"
      aria-label={`${model.name} settings`}
    >
      <SheetHeader className="grid grid-cols-[auto_minmax(0,1fr)] items-start gap-x-4 gap-y-3 border-b border-border p-6 pr-12 text-left sm:flex sm:flex-row sm:items-center sm:p-8 sm:pr-14">
        <IntegrationMarkView mark={model.mark} name={model.name} />
        <div className="min-w-0 flex-1">
          <SheetTitle
            id={`integration-sheet-title-${model.id}`}
            className="text-xl font-semibold tracking-tight text-fg"
          >
            {model.name}
          </SheetTitle>
          <SheetDescription className="mt-1 text-sm leading-6 text-fg-muted">
            {model.description}
          </SheetDescription>
        </div>
        <div className="col-start-2 sm:shrink-0">
          <IntegrationChipView chip={model.chip} />
        </div>
      </SheetHeader>

      <div className="min-h-0 flex-1 space-y-6 overflow-y-auto p-6 sm:p-8">
        {model.notice ? (
          <div className="space-y-2">
            <Notice
              tone={model.notice.tone}
              title={model.notice.title}
              action={
                model.notice.action ? (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={model.notice.action.onClick}
                    disabled={model.notice.action.disabled}
                  >
                    {model.notice.action.label}
                  </Button>
                ) : undefined
              }
            >
              {model.notice.description}
            </Notice>
            {model.notice.onDismiss ? (
              <Button type="button" variant="ghost" size="sm" onClick={model.notice.onDismiss}>
                Dismiss setup message
              </Button>
            ) : null}
          </div>
        ) : null}
        {model.presentation ? (
          <div className="space-y-2">
            <p className="text-sm font-medium text-fg">{model.presentation.summary.title}</p>
            <p className="text-sm leading-6 text-fg-muted">
              {model.presentation.summary.description}
            </p>
          </div>
        ) : null}
        {model.presentation?.routing ? (
          <DetailDisclosure title="Where work starts">
            <p className="text-sm leading-6 text-fg-muted">
              {model.presentation.routing.description}
            </p>
            {model.presentation.routing.action ? (
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={model.presentation.routing.action.disabled}
                onClick={model.presentation.routing.action.onClick}
              >
                {model.presentation.routing.action.label}
              </Button>
            ) : null}
          </DetailDisclosure>
        ) : null}
        {model.presentation &&
        (model.access ||
          model.options.length > 0 ||
          model.presentation.diagnostics?.length ||
          model.footer.kind === "connected" ||
          model.footer.kind === "repair") ? (
          <DetailDisclosure title="More options">
            {model.access ? <AccessBlock access={model.access} /> : null}
            {model.options.length > 0 ? (
              <div className="space-y-2">
                {model.options.map((option) => (
                  <OptionRow key={option.id} option={option} />
                ))}
              </div>
            ) : null}
            {model.footer.kind === "connected" || model.footer.kind === "repair" ? (
              <IntegrationFooterView footer={model.footer} inline />
            ) : null}
            {model.presentation.diagnostics?.length ? (
              <DetailDisclosure title="Connection details">
                <ConnectionFacts facts={model.presentation.diagnostics} />
              </DetailDisclosure>
            ) : null}
          </DetailDisclosure>
        ) : null}
        {model.sections?.map((section) => (
          <Block
            key={section.id}
            title={section.title}
            action={
              section.action ? (
                <Button
                  type="button"
                  size="sm"
                  variant={section.action.primary ? "default" : "outline"}
                  data-integration-section-action={section.id}
                  disabled={section.action.disabled || section.action.busy}
                  onClick={section.action.onClick}
                >
                  {section.action.busy ? <Loader2Icon className="animate-spin" /> : null}
                  {section.action.label}
                </Button>
              ) : undefined
            }
          >
            <p className="text-xs leading-5 text-fg-muted">{section.description}</p>
            {section.status ? <p className="text-sm leading-6 text-fg">{section.status}</p> : null}
            {section.note ? (
              <p className="text-xs leading-5 text-fg-muted">{section.note}</p>
            ) : null}
          </Block>
        ))}
        {!model.presentation && model.connection.length > 0 ? (
          <Block title="Connection">
            <ConnectionFacts facts={model.connection} />
          </Block>
        ) : null}
        {!model.presentation && model.access ? <AccessBlock access={model.access} /> : null}
        {!model.presentation && model.options.length > 0 ? (
          <Block title="Options">
            <div className="space-y-2">
              {model.options.map((option) => (
                <OptionRow key={option.id} option={option} />
              ))}
            </div>
          </Block>
        ) : null}
        {model.tools && model.tools.tools.length > 0 ? <ToolsBlock tools={model.tools} /> : null}
        {model.disclosures && model.disclosures.length > 0 ? (
          <div className="space-y-2 border-t border-border pt-4">
            {model.disclosures.map((disclosure) => (
              <p
                key={disclosure.id}
                id={integrationDisclosureElementId(disclosure.id)}
                className="text-xs leading-5 text-fg-muted"
              >
                {disclosure.text}
              </p>
            ))}
          </div>
        ) : null}
      </div>

      {!(
        model.presentation &&
        (model.footer.kind === "connected" || model.footer.kind === "repair")
      ) ? (
        <IntegrationFooterView footer={model.footer} />
      ) : null}
    </div>
  );
}

function DetailDisclosure({ title, children }: { title: string; children: ReactNode }) {
  return (
    <details className="border-t border-border pt-4">
      <summary className="cursor-pointer rounded-sm text-sm font-medium text-fg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand">
        {title}
      </summary>
      <div className="space-y-4 pt-4">{children}</div>
    </details>
  );
}

function Block({
  title,
  action,
  children,
}: {
  title: string;
  action?: ReactNode;
  children: ReactNode;
}) {
  return (
    <section className="space-y-2" aria-label={title}>
      <div className="flex items-baseline justify-between gap-3">
        <h3 className="text-sm font-medium text-fg">{title}</h3>
        {action}
      </div>
      {children}
    </section>
  );
}

/**
 * Stable keys for lists whose entries have no id: the entry's own content,
 * with an ordinal suffix only for exact duplicates. Content-derived, so
 * reordering or removing unrelated entries never remounts a row.
 */
function contentKeys(contents: string[]): string[] {
  const seen = new Map<string, number>();
  return contents.map((content) => {
    const occurrence = seen.get(content) ?? 0;
    seen.set(content, occurrence + 1);
    return occurrence === 0 ? content : `${content}#${occurrence}`;
  });
}

function ConnectionFacts({ facts }: { facts: IntegrationFact[] }) {
  const keys = contentKeys(facts.map((fact) => `${fact.label}:${fact.value}`));
  return (
    <dl className="divide-y divide-border overflow-hidden rounded-lg border border-border bg-surface">
      {facts.map((fact, index) => (
        <div key={keys[index]} className="flex items-start justify-between gap-4 px-3 py-2 text-xs">
          <dt className="shrink-0 text-fg-muted">{fact.label}</dt>
          <dd className="min-w-0 break-words text-right font-medium text-fg">{fact.value}</dd>
        </div>
      ))}
    </dl>
  );
}

function AccessBlock({ access }: { access: IntegrationAccess }) {
  // Prefer the entry's own stable identity; only content-derived keys need the
  // duplicate suffix. Keying an account row on its instance key keeps it
  // mounted when its status text flips, so focus never jumps off its action.
  const itemKeys = contentKeys(
    access.items.map((item) => item.id ?? `${item.name}:${item.meta ?? ""}`),
  );
  return (
    <Block
      title={access.title}
      action={
        access.editLabel && access.onEdit ? (
          <button
            type="button"
            onClick={access.onEdit}
            disabled={access.editDisabled}
            aria-describedby={describedBy(access.editDisclosureId)}
            className="text-xs font-medium og-link focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand focus-visible:ring-offset-2 focus-visible:ring-offset-bg rounded-sm disabled:cursor-not-allowed disabled:opacity-50 disabled:no-underline"
          >
            {access.editLabel}
          </button>
        ) : null
      }
    >
      {access.items.length === 0 ? (
        <p className="rounded-lg border border-dashed border-border px-3 py-3 text-xs text-fg-muted">
          {access.emptyMessage ?? "Nothing selected yet."}
        </p>
      ) : (
        <ul className="space-y-1.5">
          {itemKeys.map((itemKey, index) => {
            const item = access.items[index]!;
            return (
              <li
                key={itemKey}
                data-integration-access-item={item.id ?? item.name}
                className="rounded-lg border border-border bg-surface px-3 py-2 text-xs"
              >
                <div className="flex items-center gap-2.5">
                  {item.status ? (
                    <span
                      aria-hidden="true"
                      className={cn(
                        "size-1.5 shrink-0 rounded-full",
                        item.status === "ok" ? "bg-status-idle" : "bg-status-waiting",
                      )}
                    />
                  ) : (
                    <FolderIcon className="size-3.5 shrink-0 text-fg-subtle" aria-hidden="true" />
                  )}
                  <span className="min-w-0 flex-1 truncate font-medium text-fg">{item.name}</span>
                  {item.meta ? (
                    <span className="min-w-0 text-right text-2xs text-fg-subtle">{item.meta}</span>
                  ) : null}
                  {(item.actions ?? []).map((itemAction) => (
                    <button
                      key={itemAction.label}
                      type="button"
                      onClick={itemAction.onClick}
                      disabled={itemAction.disabled}
                      aria-describedby={describedBy(itemAction.disclosureId)}
                      className={cn(
                        "shrink-0 rounded-sm text-2xs font-medium og-link focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand focus-visible:ring-offset-2 focus-visible:ring-offset-bg disabled:cursor-not-allowed disabled:opacity-50 disabled:no-underline",
                        itemAction.destructive && "text-fg-muted hover:text-status-failed",
                      )}
                    >
                      {itemAction.label}
                    </button>
                  ))}
                </div>
                {item.subItems && item.subItems.length === 0 && item.subItemsEmptyMessage ? (
                  <p className="mt-1.5 border-t border-border/60 pt-1.5 pl-4 text-2xs leading-4 text-fg-muted">
                    {item.subItemsEmptyMessage}
                  </p>
                ) : null}
                {item.subItems && item.subItems.length > 0 ? (
                  <ul className="mt-1.5 space-y-1 border-t border-border/60 pt-1.5">
                    {contentKeys(item.subItems.map((sub) => `${sub.name}:${sub.meta ?? ""}`)).map(
                      (subKey, subIndex) => {
                        const sub = item.subItems![subIndex]!;
                        return (
                          <li key={subKey} className="flex items-center gap-2 pl-4">
                            <FolderIcon
                              className="size-3 shrink-0 text-fg-subtle"
                              aria-hidden="true"
                            />
                            <span className="min-w-0 flex-1 truncate text-2xs text-fg-muted">
                              {sub.name}
                            </span>
                            {sub.meta ? (
                              <span className="shrink-0 text-2xs text-fg-subtle">{sub.meta}</span>
                            ) : null}
                          </li>
                        );
                      },
                    )}
                  </ul>
                ) : null}
                {item.detail ?? null}
              </li>
            );
          })}
        </ul>
      )}
    </Block>
  );
}

function ToolsBlock({ tools }: { tools: IntegrationToolsBlock }) {
  const keys = contentKeys(tools.tools);
  return (
    <Block title={tools.title ?? "Tools"}>
      <div className="flex flex-wrap gap-1.5">
        {keys.map((key, index) => (
          <span
            key={key}
            className="inline-flex items-center rounded-md border border-border bg-surface px-1.5 py-0.5 font-mono text-2xs text-fg-muted"
          >
            {tools.tools[index]}
          </span>
        ))}
      </div>
    </Block>
  );
}

function OptionRow({ option }: { option: IntegrationOption }) {
  const labelId = `integration-option-${option.id}`;
  return (
    <div className="flex items-center justify-between gap-4 rounded-lg border border-border bg-surface px-3 py-2.5">
      <div className="min-w-0 flex-1">
        <p id={labelId} className="text-xs font-medium text-fg">
          {option.label}
        </p>
        {option.description ? (
          <p className="mt-0.5 text-2xs leading-4 text-fg-subtle">{option.description}</p>
        ) : null}
        {option.action ? (
          <button
            type="button"
            onClick={option.action.onClick}
            disabled={option.disabled || (option.kind !== "link" && option.busy)}
            aria-label={option.kind === "link" ? option.action.ariaLabel : undefined}
            aria-describedby={describedBy(option.disclosureId)}
            className="mt-1 text-2xs font-medium og-link focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand focus-visible:ring-offset-2 focus-visible:ring-offset-bg rounded-sm disabled:cursor-not-allowed disabled:opacity-50 disabled:no-underline"
          >
            {option.action.label}
          </button>
        ) : null}
        {option.kind === "link" && option.secondaryAction ? (
          <button
            type="button"
            onClick={option.secondaryAction.onClick}
            disabled={option.disabled}
            aria-label={option.secondaryAction.ariaLabel}
            className={cn(
              "mt-1 ml-3 text-2xs font-medium og-link focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand focus-visible:ring-offset-2 focus-visible:ring-offset-bg rounded-sm disabled:cursor-not-allowed disabled:opacity-50 disabled:no-underline",
              option.secondaryAction.destructive && "text-fg-muted hover:text-status-failed",
            )}
          >
            {option.secondaryAction.label}
          </button>
        ) : null}
      </div>
      {option.kind !== "link" && option.busy ? (
        <Loader2Icon className="size-3.5 shrink-0 animate-spin text-fg-subtle" aria-hidden />
      ) : null}
      {option.kind === "toggle" ? (
        <button
          type="button"
          role="switch"
          aria-checked={option.checked}
          aria-labelledby={labelId}
          aria-describedby={describedBy(option.disclosureId)}
          disabled={option.disabled || option.busy}
          onClick={() => option.onChange(!option.checked)}
          className={cn(
            "relative inline-flex h-5 w-9 shrink-0 items-center rounded-full border transition-colors disabled:cursor-not-allowed disabled:opacity-50",
            "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand focus-visible:ring-offset-2 focus-visible:ring-offset-bg",
            option.checked
              ? "border-primary-border bg-primary"
              : "border-transparent bg-switch-track",
          )}
        >
          <span
            className={cn(
              "inline-block size-3.5 rounded-full shadow-sm transition-transform",
              option.checked
                ? "translate-x-4 bg-primary-foreground"
                : "translate-x-0.5 bg-switch-thumb",
            )}
          />
        </button>
      ) : option.kind === "choice" ? (
        <Select
          aria-labelledby={labelId}
          aria-describedby={describedBy(option.disclosureId)}
          value={option.value}
          disabled={option.disabled || option.busy}
          onChange={(event) => option.onChange(event.target.value)}
          className="h-8 w-auto max-w-[12rem] text-xs"
        >
          {option.choices.map((choice) => (
            <option key={choice.value} value={choice.value} disabled={choice.disabled}>
              {choice.label}
            </option>
          ))}
        </Select>
      ) : null}
    </div>
  );
}

function IntegrationFooterView({
  footer,
  inline = false,
}: {
  footer: IntegrationFooter;
  inline?: boolean;
}) {
  return (
    <div
      className={cn(
        "flex flex-wrap items-center gap-2",
        !inline && "border-t border-border bg-surface px-6 py-4 sm:px-8",
      )}
    >
      {footer.kind === "locked" ? (
        <p className="text-xs leading-5 text-fg-muted">
          {footer.message ?? INTEGRATION_LOCKED_SENTENCE}
        </p>
      ) : footer.kind === "setup" ? (
        <Button
          type="button"
          className="flex-1"
          disabled={footer.disabled || footer.busy}
          aria-describedby={describedBy(footer.disclosureId)}
          onClick={footer.onSetup}
        >
          {footer.busy ? <Loader2Icon className="animate-spin" /> : null}
          Set up
        </Button>
      ) : footer.kind === "actions" ? (
        <>
          {footer.primary ? (
            <Button
              type="button"
              className="flex-1"
              disabled={footer.primary.disabled || footer.busy}
              title={footer.primary.unavailableReason}
              aria-describedby={describedBy(footer.disclosureId)}
              onClick={footer.primary.onClick}
            >
              {footer.busy ? <Loader2Icon className="animate-spin" /> : null}
              {footer.primary.label}
            </Button>
          ) : null}
          {footer.secondary ? (
            <Button
              type="button"
              variant="ghost"
              className={cn(
                !footer.primary && "flex-1",
                footer.secondary.destructive && "text-fg-muted hover:text-status-failed",
              )}
              disabled={footer.secondary.disabled || footer.busy}
              onClick={footer.secondary.onClick}
            >
              {footer.secondary.label}
            </Button>
          ) : null}
        </>
      ) : (
        <>
          <Button
            type="button"
            variant={footer.kind === "repair" ? "default" : "outline"}
            className="flex-1"
            disabled={footer.reconnectDisabled || footer.busy}
            aria-describedby={describedBy(footer.disclosureId)}
            onClick={footer.onReconnect}
          >
            {footer.busy ? <Loader2Icon className="animate-spin" /> : null}
            Reconnect
          </Button>
          <Button
            type="button"
            variant="ghost"
            className="text-fg-muted hover:text-status-failed"
            disabled={footer.disconnectDisabled || footer.busy}
            onClick={footer.onDisconnect}
          >
            Disconnect
          </Button>
        </>
      )}
    </div>
  );
}
