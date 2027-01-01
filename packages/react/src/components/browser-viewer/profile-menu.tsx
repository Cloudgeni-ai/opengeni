import type {
  BrowserIdentity,
  BrowserRevision,
  BrowserSession,
  SiteAuthConnection,
} from "@opengeni/sdk/interaction";
import {
  ArchiveIcon,
  CheckIcon,
  ChevronDownIcon,
  LoaderCircleIcon,
  MonitorIcon,
  RotateCcwIcon,
  SaveIcon,
  UserRoundIcon,
} from "lucide-react";
import { useId, useState } from "react";
import { cn } from "../../lib/cn";
import { type OpenGeniText, useOpenGeniText } from "../../messages/runtime";
import { useViewerMenuDismiss } from "../use-viewer-menu-dismiss";
import { StableLabel } from "../../lib/stable-label";

export function BrowserProfileMenu(props: {
  session: BrowserSession | null;
  identity: BrowserIdentity | null;
  baseRevisionOrdinal: number | null;
  history: { identityId: string; loading: boolean; revisions: BrowserRevision[] } | null;
  authConnections: SiteAuthConnection[];
  saving: boolean;
  onSave: (newProfileName?: string) => Promise<boolean>;
  onUpdate: (
    identity: BrowserIdentity,
    update: { name?: string; status?: "active" | "archived"; defaultRevisionId?: string },
  ) => Promise<boolean>;
  onOpenVersion: (identityId: string, baseRevisionId: string) => void;
}) {
  const t = useOpenGeniText();
  const detailsRef = useViewerMenuDismiss();
  const nameInputId = useId();
  const [name, setName] = useState("");
  const attached = props.session?.placement.kind === "attached_device";
  const canSave =
    (props.session?.capabilities.identityPublication ?? false) &&
    props.identity?.status !== "archived";
  const revisions =
    props.identity && props.history?.identityId === props.identity.id
      ? [...props.history.revisions].sort((left, right) => right.ordinal - left.ordinal)
      : [];
  const save = async (newProfileName?: string) => {
    if (await props.onSave(newProfileName)) {
      setName("");
      detailsRef.current?.removeAttribute("open");
    }
  };
  const openVersion = (identityId: string, baseRevisionId: string) => {
    detailsRef.current?.removeAttribute("open");
    props.onOpenVersion(identityId, baseRevisionId);
  };
  const versionLabel = attached
    ? "live"
    : props.identity
      ? props.baseRevisionOrdinal
        ? `v${props.baseRevisionOrdinal}`
        : props.session?.baseRevisionId
          ? "saved"
          : "unsaved"
      : "temporary";
  return (
    <details ref={detailsRef} className="min-w-0">
      <summary className="flex h-7 max-w-40 cursor-pointer list-none items-center gap-1.5 rounded-og-sm px-2 text-og-xs text-og-fg-muted transition hover:bg-og-surface-2 hover:text-og-fg [&::-webkit-details-marker]:hidden">
        {props.saving ? (
          <LoaderCircleIcon className="size-3 animate-og-tw-spin" />
        ) : attached ? (
          <MonitorIcon className="size-3" />
        ) : (
          <UserRoundIcon className="size-3" />
        )}
        <span className="truncate">
          {attached ? props.session?.name : (props.identity?.name ?? t("browserViewer.temporary"))}
        </span>
        {attached || props.identity ? (
          <span className="shrink-0 text-og-fg-subtle">· {versionLabel}</span>
        ) : null}
        <ChevronDownIcon className="size-3 shrink-0 text-og-fg-subtle" />
      </summary>
      <div className="absolute right-2 top-10 z-40 max-h-[calc(100%-3rem)] w-72 max-w-[calc(100%-1rem)] overflow-y-auto rounded-og-md border border-og-border bg-og-surface-1 p-3 shadow-og-tw-xl">
        <div className="flex items-start gap-2">
          <span className="grid size-7 shrink-0 place-items-center rounded-og-sm bg-og-surface-2 text-og-fg-muted">
            {attached ? (
              <MonitorIcon className="size-3.5" />
            ) : (
              <UserRoundIcon className="size-3.5" />
            )}
          </span>
          <div className="min-w-0">
            <p className="truncate text-og-control font-medium text-og-fg">
              {attached
                ? props.session?.name
                : (props.identity?.name ?? t("browserViewer.temporaryBrowser"))}
            </p>
            <p className="mt-0.5 text-og-xs leading-4 text-og-fg-subtle">
              {attached
                ? t("browserViewer.thisSessionDrivesTheExisting")
                : props.identity?.status === "archived"
                  ? t("browserViewer.hiddenFromNewBrowsersThis")
                  : props.identity
                    ? props.baseRevisionOrdinal
                      ? t("browserViewer.startedFromVersionBaserevisionordinal", {
                          baseRevisionOrdinal: props.baseRevisionOrdinal,
                        })
                      : t("browserViewer.notSavedYet")
                    : t("browserViewer.thisBrowserIsNotReusable")}
            </p>
          </div>
        </div>
        {props.identity && revisions.length > 0 ? (
          <div className="mt-3 border-t border-og-border pt-2">
            <p className="px-1 text-[10px] font-medium uppercase tracking-[0.12em] text-og-fg-subtle">
              {t("browserViewer.savedVersions2")}
            </p>
            <div className="mt-1 max-h-40 overflow-y-auto">
              {revisions.map((revision) => {
                const isDefault = revision.id === props.identity?.defaultRevisionId;
                const isCurrent = revision.ordinal === props.baseRevisionOrdinal;
                const materialization = revisionMaterializationSummary(t, revision);
                return (
                  <div
                    key={revision.id}
                    className="flex w-full items-center gap-1 rounded-og-sm transition hover:bg-og-surface-2"
                  >
                    <button
                      type="button"
                      disabled={props.saving || props.identity?.status === "archived"}
                      aria-label={t("browserViewer.openNameVersionOrdinal", {
                        name: props.identity!.name,
                        ordinal: revision.ordinal,
                      })}
                      onClick={() => openVersion(props.identity!.id, revision.id)}
                      className="flex min-w-0 flex-1 items-center gap-2 px-2 py-1.5 text-left disabled:opacity-50"
                    >
                      <span className="grid size-4 place-items-center text-og-fg-muted">
                        {isCurrent ? <CheckIcon className="size-3.5 text-og-accent" /> : null}
                      </span>
                      <span className="min-w-0 flex-1">
                        <span className="block text-og-control text-og-fg">
                          {t("browserViewer.versionOrdinal", { ordinal: revision.ordinal })}
                        </span>
                        <span className="block truncate text-[10px] text-og-fg-subtle">
                          {materialization.label}
                        </span>
                      </span>
                      {isCurrent ? (
                        <span className="text-[10px] text-og-fg-subtle">
                          {t("browserViewer.current")}
                        </span>
                      ) : null}
                    </button>
                    <button
                      type="button"
                      disabled={isDefault || props.saving || props.identity?.status === "archived"}
                      aria-label={
                        isDefault
                          ? t("browserViewer.nameVersionOrdinalIsThe", {
                              name: props.identity!.name,
                              ordinal: revision.ordinal,
                            })
                          : t("browserViewer.useNameVersionOrdinalBy", {
                              name: props.identity!.name,
                              ordinal: revision.ordinal,
                            })
                      }
                      title={
                        isDefault
                          ? t("browserViewer.defaultVersion")
                          : t("browserViewer.useByDefault")
                      }
                      onClick={() =>
                        void props.onUpdate(props.identity!, { defaultRevisionId: revision.id })
                      }
                      className="mr-1 shrink-0 rounded-og-sm px-2 py-1 text-[10px] text-og-fg-subtle transition hover:bg-og-surface-3 hover:text-og-fg disabled:cursor-default disabled:opacity-70"
                    >
                      {isDefault ? t("browserViewer.default") : t("browserViewer.makeDefault")}
                    </button>
                  </div>
                );
              })}
            </div>
            <p className="mt-1 px-2 text-[10px] leading-4 text-og-fg-subtle">
              {t("browserViewer.changingTheDefaultAffectsOnly")}
            </p>
          </div>
        ) : props.identity &&
          props.history?.identityId === props.identity.id &&
          props.history.loading ? (
          <p className="mt-3 flex items-center gap-1.5 border-t border-og-border px-2 pt-2 text-og-xs text-og-fg-subtle">
            <LoaderCircleIcon className="size-3 animate-og-tw-spin" />{" "}
            {t("browserViewer.loadingSavedVersions")}
          </p>
        ) : null}
        {props.identity && props.authConnections.length > 0 ? (
          <div className="mt-3 border-t border-og-border pt-2">
            <p className="px-1 text-[10px] font-medium uppercase tracking-[0.12em] text-og-fg-subtle">
              {t("browserViewer.loginHealth")}
            </p>
            <div className="mt-1 space-y-1">
              {props.authConnections.map((connection) => {
                const health = siteAuthHealth(t, connection);
                return (
                  <div
                    key={connection.id}
                    className="flex items-start gap-2 rounded-og-sm px-2 py-1.5"
                  >
                    <span className={cn("mt-1 size-1.5 shrink-0 rounded-full", health.dotClass)} />
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-og-control text-og-fg">
                        {connection.name}
                      </span>
                      <span className="block truncate text-[10px] text-og-fg-subtle">
                        {connection.accountLabel} · {health.label}
                      </span>
                    </span>
                  </div>
                );
              })}
            </div>
          </div>
        ) : null}
        {canSave ? (
          props.identity ? (
            <button
              type="button"
              onClick={() => void save()}
              disabled={props.saving}
              className="mt-3 flex h-8 w-full items-center justify-center gap-1.5 rounded-og-sm border border-og-border bg-og-surface-2 px-3 text-og-control font-medium text-og-fg transition hover:bg-og-surface-3 disabled:opacity-50"
            >
              {props.saving ? (
                <LoaderCircleIcon className="size-3.5 animate-og-tw-spin" />
              ) : (
                <SaveIcon className="size-3.5" />
              )}
              <StableLabel>
                {props.saving
                  ? t("browserViewer.savingBrowserVersion")
                  : t("browserViewer.saveNewVersion")}
              </StableLabel>
            </button>
          ) : (
            <form
              className="mt-3"
              onSubmit={(event) => {
                event.preventDefault();
                if (name.trim()) void save(name);
              }}
            >
              <label className="text-og-xs font-medium text-og-fg-muted" htmlFor={nameInputId}>
                {t("browserViewer.profileName")}
              </label>
              <div className="mt-1 flex gap-1.5">
                <input
                  id={nameInputId}
                  value={name}
                  onInput={(event) => setName(event.currentTarget.value)}
                  maxLength={200}
                  placeholder={t("browserViewer.work")}
                  className="h-8 min-w-0 flex-1 rounded-og-sm border border-og-border bg-og-bg px-2 text-og-control text-og-fg placeholder:text-og-fg-subtle focus:border-og-accent focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-og-accent"
                />
                <button
                  type="submit"
                  disabled={!name.trim() || props.saving}
                  className="inline-flex h-8 items-center gap-1 rounded-og-sm border border-og-primary-border bg-og-primary text-og-primary-fg px-2.5 text-og-control font-medium transition hover:bg-og-primary-hover disabled:opacity-50"
                >
                  {props.saving ? (
                    <LoaderCircleIcon className="size-3.5 animate-og-tw-spin" />
                  ) : (
                    <SaveIcon className="size-3.5" />
                  )}
                  <StableLabel>{t("browserViewer.save")}</StableLabel>
                </button>
              </div>
            </form>
          )
        ) : (
          <p className="mt-3 rounded-og-sm bg-og-surface-2 px-2.5 py-2 text-og-xs text-og-fg-subtle">
            {attached
              ? t("browserViewer.chromeKeepsThisProfileS")
              : props.identity?.status === "archived"
                ? t("browserViewer.restoreThisProfileBeforeSaving")
                : t("browserViewer.thisBrowserCannotSaveReusable")}
          </p>
        )}
        {!attached && props.identity ? (
          <button
            type="button"
            disabled={props.saving}
            onClick={() =>
              void props.onUpdate(props.identity!, {
                status: props.identity!.status === "active" ? "archived" : "active",
              })
            }
            className="mt-2 flex h-8 w-full items-center justify-center gap-1.5 rounded-og-sm px-3 text-og-control text-og-fg-muted transition hover:bg-og-surface-2 hover:text-og-fg disabled:opacity-50"
          >
            {props.identity.status === "active" ? (
              <ArchiveIcon className="size-3.5" />
            ) : (
              <RotateCcwIcon className="size-3.5" />
            )}
            <StableLabel>
              {props.identity.status === "active"
                ? t("browserViewer.hideFromNewBrowsers")
                : t("browserViewer.restoreProfile")}
            </StableLabel>
          </button>
        ) : null}
        {canSave ? (
          <p className="mt-2 text-[10px] leading-4 text-og-fg-subtle">
            {t("browserViewer.savingRestartsThisBrowserSave")}
          </p>
        ) : null}
      </div>
    </details>
  );
}

function revisionMaterializationSummary(
  t: OpenGeniText,
  revision: BrowserRevision,
): { label: string } {
  const materializations = revision.components.map((component) => component.materialization);
  const placementBound = materializations.find(
    (materialization) => materialization.portability === "placement_bound",
  );
  if (placementBound) {
    return {
      label: placementBound.reason
        ? t("browserViewer.thisMachineOnlyReason", { reason: placementBound.reason })
        : t("browserViewer.thisMachineOnly"),
    };
  }
  const providerBound = materializations.find(
    (materialization) => materialization.portability === "provider_bound",
  );
  if (providerBound) {
    return {
      label: providerBound.reason
        ? t("browserViewer.providerBoundReason", { reason: providerBound.reason })
        : t("browserViewer.providerBound"),
    };
  }
  return { label: t("browserViewer.portableBrowserData") };
}

function siteAuthHealth(
  t: OpenGeniText,
  connection: SiteAuthConnection,
): {
  label: string;
  dotClass: string;
} {
  switch (connection.verificationState) {
    case "verified":
      return { label: t("browserViewer.verified"), dotClass: "bg-og-status-running" };
    case "needs_repair":
      return { label: t("browserViewer.signInNeedsAttention"), dotClass: "bg-og-status-waiting" };
    case "failed":
      return { label: t("browserViewer.verificationFailed"), dotClass: "bg-og-status-failed" };
    case "unknown":
      return { label: t("browserViewer.notCheckedYet"), dotClass: "bg-og-fg-subtle" };
  }
}
