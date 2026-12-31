import type {
  AttachedBrowserBridge,
  AttachedBrowserDevice,
  BrowserIdentity,
} from "@opengeni/sdk/interaction";
import {
  ArchiveIcon,
  ChevronDownIcon,
  Globe2Icon,
  LoaderCircleIcon,
  MonitorIcon,
  PlusIcon,
  RotateCcwIcon,
  UserRoundIcon,
} from "lucide-react";
import { cn } from "../../lib/cn";
import { useOpenGeniText } from "../../messages/runtime";
import { useViewerMenuDismiss } from "../use-viewer-menu-dismiss";
import type { BrowserLaunchChoice } from "./types";
import { StableLabel } from "../../lib/stable-label";

export function BrowserLaunchMenu(props: {
  attachedBridges: AttachedBrowserBridge[];
  attachedDevices: AttachedBrowserDevice[];
  identities: BrowserIdentity[];
  creating: boolean;
  mutatingProfile: boolean;
  onCreate: (choice?: BrowserLaunchChoice) => void;
  onRestore: (identity: BrowserIdentity) => Promise<boolean>;
  setupUrl?: string | undefined;
  extensionName?: string | undefined;
  prominent?: boolean;
}) {
  const t = useOpenGeniText();
  const detailsRef = useViewerMenuDismiss();
  const choose = (choice?: BrowserLaunchChoice) => {
    detailsRef.current?.removeAttribute("open");
    props.onCreate(choice);
  };
  const restore = async (identity: BrowserIdentity) => {
    if (await props.onRestore(identity)) detailsRef.current?.removeAttribute("open");
  };
  const busy = props.creating || props.mutatingProfile;
  const activeIdentities = props.identities.filter((identity) => identity.status === "active");
  const archivedIdentities = props.identities.filter((identity) => identity.status === "archived");
  return (
    <details ref={detailsRef} className={cn(props.prominent && "mt-4 inline-block")}>
      <summary
        onClick={(event) => {
          if (busy) event.preventDefault();
        }}
        className={cn(
          "cursor-pointer list-none items-center justify-center gap-1.5 text-og-fg-muted transition hover:bg-og-surface-2 hover:text-og-fg [&::-webkit-details-marker]:hidden",
          props.prominent
            ? "inline-flex h-8 rounded-og-sm border border-og-border bg-og-surface-1 px-3 text-og-control font-medium text-og-fg"
            : "grid size-7 place-items-center rounded-og-sm",
          busy && "pointer-events-none opacity-50",
        )}
        aria-label={t("browserViewer.newBrowser")}
      >
        {busy ? (
          <LoaderCircleIcon className="size-3.5 animate-og-tw-spin" />
        ) : (
          <PlusIcon className="size-3.5" />
        )}
        {props.prominent ? <StableLabel>{t("browserViewer.newBrowser")}</StableLabel> : null}
        {props.prominent ? <ChevronDownIcon className="size-3" /> : null}
      </summary>
      <div
        className={cn(
          "absolute z-40 max-h-[calc(100%-3rem)] w-72 max-w-[calc(100%-1rem)] overflow-y-auto rounded-og-md border border-og-border bg-og-surface-1 p-1 text-left shadow-og-tw-xl",
          props.prominent ? "left-1/2 top-2 -translate-x-1/2" : "right-2 top-10",
        )}
      >
        {props.attachedDevices.length > 0 || props.attachedBridges.length > 0 ? (
          <div className="pb-1">
            <p className="px-2 pb-1 pt-1 text-[10px] font-medium uppercase tracking-[0.12em] text-og-fg-subtle">
              {t("browserViewer.connectedChrome")}
            </p>
            {props.attachedDevices.map((device) => (
              <button
                key={`${device.workspaceId}:${device.id}`}
                type="button"
                onClick={() => choose({ kind: "attached", device })}
                className="flex w-full items-center gap-2 rounded-og-sm px-2 py-2 text-left transition hover:bg-og-surface-2"
              >
                <MonitorIcon className="size-3.5 shrink-0 text-og-fg-muted" />
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-og-control text-og-fg">
                    {device.profileLabel ?? device.name}
                  </span>
                  <span className="block truncate text-og-xs text-og-fg-subtle">
                    {t("browserViewer.openTabs", {
                      browserName: device.browserName,
                      count: device.tabCount,
                    })}
                  </span>
                </span>
                <span className="size-1.5 shrink-0 rounded-full bg-og-status-running" />
              </button>
            ))}
            {props.attachedBridges.length > 0 ? (
              props.setupUrl ? (
                <a
                  href={props.setupUrl}
                  target="_blank"
                  rel="noreferrer"
                  onClick={() => detailsRef.current?.removeAttribute("open")}
                  className="flex w-full items-center gap-2 rounded-og-sm px-2 py-2 text-left transition hover:bg-og-surface-2"
                >
                  <PlusIcon className="size-3.5 shrink-0 text-og-fg-muted" />
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-og-control text-og-fg">
                      {props.attachedDevices.length > 0
                        ? t("browserViewer.connectAnotherChromeProfile")
                        : t("browserViewer.connectThisChromeProfile")}
                    </span>
                    <span className="block truncate text-og-xs text-og-fg-subtle">
                      {t("browserViewer.machineConnectedChromeExtensionMissing")}
                    </span>
                  </span>
                </a>
              ) : (
                <div className="flex w-full items-center gap-2 px-2 py-2 text-left">
                  <MonitorIcon className="size-3.5 shrink-0 text-og-fg-muted" />
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-og-control text-og-fg">
                      {t("browserViewer.chromeConnectionReady")}
                    </span>
                    <span className="block text-og-xs leading-4 text-og-fg-subtle">
                      {t("browserViewer.installTheOpengeniBrowserExtension", {
                        extensionName: props.extensionName ?? "Opengeni Browser",
                      })}
                    </span>
                  </span>
                </div>
              )
            ) : null}
          </div>
        ) : null}
        <p
          className={cn(
            "px-2 pb-1 pt-1 text-[10px] font-medium uppercase tracking-[0.12em] text-og-fg-subtle",
            (props.attachedDevices.length > 0 || props.attachedBridges.length > 0) &&
              "border-t border-og-border",
          )}
        >
          {t("browserViewer.openIsolatedBrowser")}
        </p>
        <button
          type="button"
          onClick={() => choose({ kind: "clean" })}
          className="flex w-full items-center gap-2 rounded-og-sm px-2 py-2 text-left transition hover:bg-og-surface-2"
        >
          <Globe2Icon className="size-3.5 text-og-fg-muted" />
          <span>
            <span className="block text-og-control text-og-fg">
              {t("browserViewer.freshBrowser")}
            </span>
            <span className="block text-og-xs text-og-fg-subtle">
              {t("browserViewer.visualBrowserNoSavedState")}
            </span>
          </span>
        </button>
        {activeIdentities.length > 0 ? (
          <div className="mt-1 border-t border-og-border pt-1">
            {activeIdentities.map((identity) => (
              <button
                key={identity.id}
                type="button"
                onClick={() => choose({ kind: "profile", identityId: identity.id })}
                className="flex w-full items-center gap-2 rounded-og-sm px-2 py-2 text-left transition hover:bg-og-surface-2"
              >
                <UserRoundIcon className="size-3.5 text-og-fg-muted" />
                <span className="min-w-0">
                  <span className="block truncate text-og-control text-og-fg">{identity.name}</span>
                  <span className="block text-og-xs text-og-fg-subtle">
                    {identity.defaultRevisionId
                      ? t("browserViewer.savedVersions", { count: identity.revisionCount })
                      : t("browserViewer.readyForFirstSignIn")}
                  </span>
                </span>
              </button>
            ))}
          </div>
        ) : null}
        {archivedIdentities.length > 0 ? (
          <details className="mt-1 border-t border-og-border pt-1">
            <summary className="flex cursor-pointer list-none items-center gap-1.5 rounded-og-sm px-2 py-1.5 text-og-xs text-og-fg-subtle transition hover:bg-og-surface-2 hover:text-og-fg [&::-webkit-details-marker]:hidden">
              <ArchiveIcon className="size-3" />{" "}
              {t("browserViewer.hiddenProfilesLength", { length: archivedIdentities.length })}
              <ChevronDownIcon className="ml-auto size-3" />
            </summary>
            {archivedIdentities.map((identity) => (
              <button
                key={identity.id}
                type="button"
                disabled={busy}
                onClick={() => void restore(identity)}
                className="flex w-full items-center gap-2 rounded-og-sm px-2 py-2 text-left transition hover:bg-og-surface-2 disabled:opacity-50"
              >
                <RotateCcwIcon className="size-3.5 text-og-fg-muted" />
                <span className="min-w-0 flex-1 truncate text-og-control text-og-fg">
                  {t("browserViewer.restoreName", { name: identity.name })}
                </span>
              </button>
            ))}
          </details>
        ) : null}
      </div>
    </details>
  );
}
