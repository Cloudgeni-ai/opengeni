/**
 * The Apps page (the rail's Apps): the apps here, each with its version and
 * "Customized" or "Update available", and the ready-made apps available to add.
 * Installing, updating and going back follow docs/app-packages.md.
 */
import type { AppPackageStatus, ArtifactCatalogItem } from "@opengeni/sdk";
import { ArchiveIcon, ArrowUpCircleIcon, LayoutGridIcon, PlusIcon, UndoIcon } from "lucide-react";
import { Suspense, useState, type ComponentType } from "react";

import {
  InstallAppMenu,
  useAppPackageActions,
  useInstallAppFromFile,
} from "../components/artifacts/app-package";
import { ArtifactLibrary, type ArtifactItemExtras } from "../components/artifacts/artifact-library";
import { AvailableApps } from "../components/artifacts/available-apps";
import { ArtifactSessionPage } from "../components/session/artifact-session-page";
import { useAppContext } from "../app-context";
import { updatePin, useAppPinChanges } from "../lib/app-pins";
import { artifactLibraryFilters, artifactLibrarySearch } from "../lib/artifact-library-navigation";
import type { ArtifactCatalogFilters } from "../lib/artifact-catalog";
import { listSearchKey, useListScrollPosition, useListSearch } from "../lib/list-search";
import { useNavigate } from "../lib/navigation";
import { hasWorkspacePermission } from "../lib/permissions";
import { readyNewChat } from "../lib/ready-new-chat";
import { artifactReturnSearch } from "../lib/routes";
import { newArtifactPrompt } from "../lib/site-edit-prompt";
import { toast } from "../lib/toast";
import { useAppPackageStatus } from "../lib/use-app-package-status";
import { invalidateArtifactCatalog, useArtifactCatalog } from "../lib/use-artifact-catalog";
import { useArtifactCatalogMutationInvalidation } from "../lib/use-artifact-catalog-mutation-invalidation";
import { userErrorText } from "../../ui/api-error";
import { Button } from "../../ui/button";
import { ContentPage } from "../../ui/content-layout";
import { DropdownMenuItem } from "../../ui/dropdown-menu";
import { EmptyStateLink } from "../../ui/empty-state";
import { PageHeader } from "../../ui/page-header";
import { StatusBadge } from "../../ui/status-badge";

/** A host's own apps on the Apps page (`AppsRoute`'s `builtInApps`). */
export type BuiltInAppsComponent = ComponentType<{ workspaceId: string; query: string }>;

export function AppsRoute({
  workspaceId,
  fromSession,
  onChooseReadyMade,
  builtInApps,
}: {
  workspaceId: string;
  fromSession?: string | undefined;
  /** Opens a ready-made app's Enable page; without it, Ready-made opens the install dialog. */
  onChooseReadyMade?: ((templateKey: string) => void) | undefined;
  /**
   * The host's own apps (the web app's Meetings), first on the page, given
   * the list's search text. It draws nothing when none match.
   */
  builtInApps?: BuiltInAppsComponent | undefined;
}) {
  return (
    <ArtifactSessionPage workspaceId={workspaceId} fromSession={fromSession}>
      <AppsPage
        key={workspaceId}
        workspaceId={workspaceId}
        fromSession={fromSession}
        onChooseReadyMade={onChooseReadyMade}
        builtInApps={builtInApps}
      />
    </ArtifactSessionPage>
  );
}

/** An installed app's badges and menu entries: version, Customized, Update, Restore. */
const CUSTOMIZED_HINT = "Customized apps don't get updates.";

/** The Apps list's search and filters in its address. */
const APPS_LIST_PARAMS = ["q", "sort", "status"] as const;

export function appPackageExtras(
  status: AppPackageStatus | undefined,
  actions: {
    update: (status: AppPackageStatus) => void;
    restore: (status: AppPackageStatus) => void;
  } | null,
): ArtifactItemExtras | undefined {
  if (!status) return undefined;
  const badges = (
    <>
      {status.packageVersion ? (
        <span className="text-xs text-og-fg-subtle tabular-nums" data-app-version="">
          v{status.packageVersion}
        </span>
      ) : null}
      {status.customized ? (
        <span data-app-customized="">
          <StatusBadge tone="neutral" reason={CUSTOMIZED_HINT}>
            Customized
          </StatusBadge>
        </span>
      ) : null}
      {status.update && actions ? (
        <button
          type="button"
          className="cursor-pointer rounded-full"
          data-app-update=""
          onClick={() => actions.update(status)}
        >
          <StatusBadge tone="attention">Update available</StatusBadge>
        </button>
      ) : null}
    </>
  );
  const menu = actions ? (
    <>
      {status.update ? (
        <DropdownMenuItem onSelect={() => actions.update(status)}>
          <ArrowUpCircleIcon />
          Update to {status.update.packageVersion}
        </DropdownMenuItem>
      ) : null}
      {status.previous ? (
        <DropdownMenuItem onSelect={() => actions.restore(status)}>
          <UndoIcon />
          Restore previous version
        </DropdownMenuItem>
      ) : null}
    </>
  ) : null;
  return status.packageId ? { badges, menu, seed: status.packageId } : { badges, menu };
}

function AppsPage({
  workspaceId,
  fromSession,
  onChooseReadyMade,
  builtInApps,
}: {
  workspaceId: string;
  fromSession?: string | undefined;
  onChooseReadyMade?: ((templateKey: string) => void) | undefined;
  builtInApps?: BuiltInAppsComponent | undefined;
}) {
  const context = useAppContext();
  const navigate = useNavigate();
  // The search and filters are the address's (?q=…), so Back from an app or
  // a ready-made app's Enable page finds them, the Ready-made row included.
  const listKey = listSearchKey("apps", workspaceId);
  const list = useListSearch(listKey, APPS_LIST_PARAMS);
  const filters: ArtifactCatalogFilters = {
    ...artifactLibraryFilters(artifactReturnSearch(list.values)),
    kind: "site",
  };
  const setFilters = (next: ArtifactCatalogFilters) => {
    const { q = "", sort = "", status = "" } = artifactLibrarySearch(next);
    list.set({ q, sort, status });
  };
  const catalog = useArtifactCatalog(
    context.client,
    workspaceId,
    filters,
    context.accessKeyVersion,
  );
  const scrollRef = useListScrollPosition(listKey, list.values, !catalog.loading);
  const status = useAppPackageStatus(context.client, workspaceId);
  const actions = useAppPackageActions(workspaceId);
  const invalidateAfterMutation = useArtifactCatalogMutationInvalidation(
    context.client,
    workspaceId,
    invalidateArtifactCatalog,
  );
  const canCreate = hasWorkspacePermission(context.accessContext, workspaceId, "sessions:create");
  useAppPinChanges(workspaceId, async (change) => {
    catalog.showAppPin(change.appId, change.pinned);
    invalidateAfterMutation();
    await catalog.refresh();
  });
  const canPublish = hasWorkspacePermission(
    context.accessContext,
    workspaceId,
    "artifacts:publish",
  );
  const [preparingNew, setPreparingNew] = useState(false);
  const newApp = async () => {
    if (preparingNew) return;
    setPreparingNew(true);
    try {
      await readyNewChat(context.client, workspaceId, newArtifactPrompt("site"));
      await navigate({ to: "/workspaces/$workspaceId/sessions", params: { workspaceId } });
    } catch (error) {
      toast.error("Couldn't open a new chat", { description: userErrorText(error) });
    } finally {
      setPreparingNew(false);
    }
  };
  const newAppButton = canCreate ? (
    <Button
      type="button"
      onClick={() => void newApp()}
      disabled={context.busy || preparingNew}
      className="pointer-coarse:h-11"
    >
      <PlusIcon aria-hidden="true" />
      New app
    </Button>
  ) : null;
  const packageActions = canPublish && actions ? actions : null;
  const extras = (item: ArtifactCatalogItem) =>
    appPackageExtras(status.apps.get(item.id), packageActions);
  // With no apps yet the first-run state holds the create actions. Until the
  // list first loads nothing is offered, so no action shows and then moves.
  // Install from file's dialog stays mounted here, wherever its ⋯ is, so a
  // catalog refresh that swaps the empty state never closes it mid-install.
  const [noApps, setNoApps] = useState(false);
  const [loadedOnce, setLoadedOnce] = useState(false);
  if (!loadedOnce && !catalog.loading) setLoadedOnce(true);
  // No active apps can still mean archived ones: the empty state keeps a way
  // to them, since its toolbar (and Archived filter) is hidden.
  const showArchived = () => setFilters({ ...filters, status: "archived" });
  const install = useInstallAppFromFile(workspaceId);
  const installMenu =
    canPublish && install ? (
      <InstallAppMenu onChoose={install.choose}>
        {noApps ? (
          <DropdownMenuItem onSelect={showArchived}>
            <ArchiveIcon />
            Archived apps
          </DropdownMenuItem>
        ) : null}
      </InstallAppMenu>
    ) : null;
  const createActions =
    newAppButton || installMenu ? (
      <>
        {newAppButton}
        {installMenu}
      </>
    ) : null;
  // Ready-made apps sit under the search bar (which filters them too), not
  // while showing archived ones.
  const showReadyMade = canPublish && filters.status === "active";
  // Built-in apps come first, while listing active apps.
  const BuiltIn = filters.status === "active" ? builtInApps : undefined;
  return (
    <ContentPage width="standard" className="pt-6">
      <PageHeader
        icon={<LayoutGridIcon />}
        title="Apps"
        description="Your team's apps, and ready-made ones to add"
        actions={loadedOnce && !noApps ? createActions : null}
      />
      <div ref={scrollRef} className="flex min-w-0 flex-col pt-6">
        <ArtifactLibrary
          workspaceId={workspaceId}
          sessionId={fromSession}
          baseKind="site"
          browseSearch={artifactLibrarySearch(filters, fromSession, true)}
          items={catalog.items}
          filters={filters}
          onFiltersChange={setFilters}
          loading={catalog.loading}
          error={catalog.error}
          onRetry={catalog.retry}
          nextCursor={catalog.nextCursor}
          onLoadMore={catalog.loadMore}
          // Ready-made first: a short list that stays in view however many apps are here.
          lead={
            BuiltIn || showReadyMade ? (
              <>
                {BuiltIn ? (
                  // A host may load its apps on demand: nothing shows until they do.
                  <Suspense fallback={null}>
                    <BuiltIn workspaceId={workspaceId} query={filters.q} />
                  </Suspense>
                ) : null}
                {showReadyMade ? (
                  <AvailableApps
                    workspaceId={workspaceId}
                    installed={status.loaded ? [...status.apps.values()] : null}
                    onChoose={onChooseReadyMade}
                    query={filters.q}
                  />
                ) : null}
              </>
            ) : undefined
          }
          listTitle="Your apps"
          empty={{
            title: "No apps yet",
            description: showReadyMade
              ? "Add a ready-made app, or ask an agent to make one."
              : "Ask an agent to make one.",
          }}
          emptyAction={
            installMenu ? (
              <div className="flex items-center gap-2">{createActions}</div>
            ) : (
              <div className="flex items-center gap-3">
                {newAppButton}
                <EmptyStateLink onClick={showArchived}>Archived apps</EmptyStateLink>
              </div>
            )
          }
          onEmptyChange={setNoApps}
          itemExtras={extras}
          onPin={
            canPublish
              ? (item, pinned) => updatePin(context.client, workspaceId, item, pinned)
              : undefined
          }
        />
      </div>
      {canPublish ? install?.element : null}
      {packageActions?.element}
    </ContentPage>
  );
}
