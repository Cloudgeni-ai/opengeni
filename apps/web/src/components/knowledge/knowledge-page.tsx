import type { KnowledgeEntryScope, KnowledgeEntrySummary } from "@opengeni/sdk";
import { Navigate, useNavigate } from "@tanstack/react-router";
import {
  BookOpenIcon,
  BrainCircuitIcon,
  FolderPlusIcon,
  GraduationCapIcon,
  PlusIcon,
  UploadIcon,
} from "lucide-react";
import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { toast } from "sonner";

import { Button } from "@opengeni/react/ui/button";
import { ContentPage } from "@opengeni/react/ui/content-layout";
import { DropdownMenuItem, DropdownMenuSeparator } from "@opengeni/react/ui/dropdown-menu";
import {
  LineTabs,
  LineTabsContent,
  LineTabsList,
  LineTabsTrigger,
} from "@opengeni/react/ui/line-tabs";
import { MoreMenu } from "@opengeni/react/ui/page-actions";
import { PageHeader } from "@opengeni/react/ui/page-header";
import { useAppContext } from "@opengeni/react/app/app-context";
import { useAgent, useAgents } from "@opengeni/react/app/lib/agents";
import { isPersonalWorkspace } from "@opengeni/react/app/lib/managed-self-context";
import {
  canContributeWorkspaceContent,
  hasWorkspacePermission,
} from "@opengeni/react/app/lib/permissions";
import { canAdministerOrganization } from "@opengeni/react/app/lib/workspaces";
import { useListSearch } from "@opengeni/react/app/lib/list-search";
import { useLocation } from "@opengeni/react/app/lib/navigation";

import { agentForSetup } from "../enable/agent-for-setup";
import { errorText, useArchiveKnowledge } from "./knowledge-data";
import { AddKnowledgePage, EntryEditPage, EntryPage, NewCollectionDialog } from "./knowledge-entry";
import {
  InstructionsEditPage,
  InstructionsHistoryPage,
  InstructionsPage,
  InstructionsTab,
  useWorkspaceInstructions,
} from "./knowledge-instructions";
import {
  PersonalInstructionsEditPage,
  PersonalInstructionsHistoryPage,
  PersonalInstructionsTabBody,
  usePersonalInstructions,
} from "./personal-instructions-pages";
import { InstructionsScopeSwitch } from "./personal-instructions-panel";
import {
  AGENT_LEARNING_TITLE,
  learningSummary,
  reviewEmptyLine,
  useLearningDefaults,
} from "./knowledge-learning";
import {
  LIBRARY_SEARCH_PARAMS,
  libraryFilesView,
  librarySearchFromView,
  libraryViewFromSearch,
  LibraryTab,
  type EntryRowActions,
  type LibraryView,
} from "./knowledge-library";
import {
  entrySearch,
  keepAgentContext,
  knowledgeLibraryKey,
  parseKnowledgeSearch,
  showsLibraryList,
  useKnowledgeNavigation,
  type KnowledgeSearch,
  type KnowledgeTab,
} from "./knowledge-navigation";
import { ReviewItemPage, ReviewList, useReviewFlow, useReviewQueue } from "./knowledge-review";
import { UploadFilesDialog } from "./knowledge-upload";

/* ----------------------------------------------------------------------------
   Knowledge: one rail page with tabs Library, External knowledge, Instructions and Review (n),
   built like every resource page: a header with one primary action (Add
   knowledge) and a ⋯ menu, a toolbar, and flat lists of rows. Every entry,
   each change waiting for review, the instructions, Add knowledge, Edit and
   History open as their own pages in the content area with a back
   link. The URL says which one, so each page can be linked and the browser's
   back button works. Agent learning is a workspace settings page; the ⋯ menu
   opens it there.
   -------------------------------------------------------------------------- */

const ExternalKnowledge = lazy(async () => ({
  default: (await import("./external-knowledge")).ExternalKnowledge,
}));

const TAB_LABEL: Record<KnowledgeTab, string> = {
  library: "Library",
  external: "External knowledge",
  instructions: "Instructions",
  review: "Review",
};

export function KnowledgePage({
  workspaceId,
  search,
}: {
  workspaceId: string;
  search: KnowledgeSearch;
}) {
  const context = useAppContext();
  const workspace = context.workspaces.find((each) => each.id === workspaceId) ?? null;
  const personal = isPersonalWorkspace(workspace, context.managedSelfContext);
  const workspaceName = personal
    ? "your Personal workspace"
    : (workspace?.name ?? "this workspace");
  const canEdit = hasWorkspacePermission(context.accessContext, workspaceId, "documents:manage");
  const canWriteOrganization = canAdministerOrganization({
    accessContext: context.accessContext,
    clientConfig: context.clientConfig,
    accountId: workspace?.accountId,
  });
  const canEditInstructions = canContributeWorkspaceContent(
    context.accessContext,
    workspace,
    context.managedSelfContext,
  );
  const canUpload =
    context.clientConfig.fileUploads.enabled &&
    canEdit &&
    hasWorkspacePermission(context.accessContext, workspaceId, "files:upload");

  const nav = useKnowledgeNavigation(workspaceId);
  const navigate = useNavigate();
  // Memory opened from an agent's page reads "Agents › <agent> › Memory" and
  // goes back to that agent.
  const fromAgentId = search.entry ? (search.agent ?? null) : null;
  const fromAgent = useAgent(workspaceId, fromAgentId).agent ?? null;
  // The Library's search and filters are the address's, so Back (the
  // browser's or a back link) from an entry finds them again.
  // Whether the list shows is read from the same address the hook reads: the
  // router moves its location a render before the route's search follows, and
  // in that render an entry's address must not count as an empty Library.
  const location = useLocation();
  const librarySearch = useListSearch(knowledgeLibraryKey(workspaceId), LIBRARY_SEARCH_PARAMS, {
    active: showsLibraryList(parseKnowledgeSearch(location.search)),
  });
  const library = libraryViewFromSearch(librarySearch.values);
  const setLibraryValues = librarySearch.set;
  const setLibrary = useCallback(
    (next: LibraryView | ((current: LibraryView) => LibraryView)) =>
      setLibraryValues(librarySearchFromView(typeof next === "function" ? next(library) : next)),
    [library, setLibraryValues],
  );
  const [refresh, setRefresh] = useState(0);
  const changed = useCallback(() => setRefresh((value) => value + 1), []);
  const [uploadOpen, setUploadOpen] = useState(false);
  const [collectionOpen, setCollectionOpen] = useState(false);
  const [libraryEmpty, setLibraryEmpty] = useState(false);

  // Old links: Files is a Library filter now, the Review flag is a tab. A
  // scope link (Organization documents) is the Library's own scope filter.
  const legacyFiles = search.view === "files";
  const legacyReview = search.review === true && search.view !== "review";
  useEffect(() => {
    if (legacyFiles) {
      setLibrary(libraryFilesView);
      nav.replace(search.file ? { file: search.file } : {});
    } else if (legacyReview) {
      nav.replace({ view: "review" });
    }
    // setLibrary changes with the Library's values; this runs for the old link only.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [legacyFiles, legacyReview, nav, search.file]);

  const canBrowseSources = hasWorkspacePermission(
    context.accessContext,
    workspaceId,
    "connections:read",
  );
  const tab: KnowledgeTab =
    legacyReview || search.view === "review"
      ? "review"
      : search.view === "external" && canBrowseSources
        ? "external"
        : search.view === "instructions"
          ? "instructions"
          : "library";

  const queue = useReviewQueue(workspaceId, refresh);
  const review = useReviewFlow({
    queue,
    openKey: search.proposal ?? null,
    open: (key, { replace }) =>
      key ? nav.openProposal(key, { replace }) : nav.showTab("review", { replace }),
    onChanged: changed,
  });
  const shared = useLearningDefaults(workspaceId, "workspace");
  const instructions = useWorkspaceInstructions(workspaceId);
  // A Personal workspace is already the person's own: no Personal switch.
  const personalInstructions = usePersonalInstructions(workspaceId, !personal);
  const showPersonalInstructions = !personal && search.instructions === "personal";
  const backToPersonalInstructions = () => nav.showTab("instructions", { personal: true });
  const archive = useArchiveKnowledge(workspaceId, changed);

  const createScope: KnowledgeEntryScope =
    library.scope !== "all" && (library.scope !== "organization" || canWriteOrganization)
      ? library.scope
      : "workspace";

  const entryLink = useCallback(
    (id: string) => `/workspaces/${workspaceId}/state?entry=${encodeURIComponent(id)}`,
    [workspaceId],
  );
  const rowActions: EntryRowActions = useMemo(
    () => ({
      canEdit: (entry: KnowledgeEntrySummary) =>
        canEdit && (entry.scope !== "organization" || canWriteOrganization),
      onOpen: (entry: KnowledgeEntrySummary) => nav.openEntry(entry.id),
      onArchive: (entry: KnowledgeEntrySummary) =>
        void archive({
          id: entry.id,
          title: entry.revision.title,
          version: entry.version,
          publishedRevisionId: entry.revision.id,
          collection: entry.revision.kind === "group",
        }),
      onRestore: (entry: KnowledgeEntrySummary) => {
        void context.client
          .restoreKnowledgeEntry(workspaceId, {
            operationId: crypto.randomUUID(),
            entryId: entry.id,
            revisionId: entry.revision.id,
            expectedVersion: entry.version,
          })
          .then(() => {
            toast(`Restored ${entry.revision.title}. Agents use it again.`);
            changed();
          })
          .catch((reason: unknown) =>
            toast.error(`Couldn't restore ${entry.revision.title}`, {
              description: errorText(reason),
            }),
          );
      },
      linkFor: (entry: KnowledgeEntrySummary) => entryLink(entry.id),
    }),
    [archive, canEdit, canWriteOrganization, changed, context.client, entryLink, nav, workspaceId],
  );

  // Pages opened in place move focus to their title; the list gets its scroll back.
  const scroller = useRef<HTMLDivElement>(null);
  const listScroll = useRef(0);
  const pageKey = search.page
    ? `${search.page}:${search.entry ?? ""}`
    : search.entry
      ? `entry:${search.entry}:${search.revision ?? ""}`
      : search.proposal
        ? `proposal:${search.proposal}`
        : `tab:${tab}`;
  const firstRender = useRef(true);
  const previousKey = useRef(pageKey);
  useLayoutEffect(() => {
    const leaving = previousKey.current;
    previousKey.current = pageKey;
    if (firstRender.current) {
      firstRender.current = false;
      return;
    }
    if (leaving === pageKey) return;
    const root = scroller.current;
    if (!root) return;
    if (pageKey.startsWith("tab:")) {
      root.scrollTop = leaving.startsWith("tab:") ? root.scrollTop : listScroll.current;
    } else {
      root.scrollTop = 0;
      const heading = root.querySelector<HTMLElement>("h1");
      if (heading) {
        if (!heading.hasAttribute("tabindex")) heading.setAttribute("tabindex", "-1");
        heading.classList.add("outline-none");
        heading.focus({ preventScroll: true });
      }
    }
  }, [pageKey]);
  const rememberScroll = () => {
    if (pageKey.startsWith("tab:")) listScroll.current = scroller.current?.scrollTop ?? 0;
  };
  const withScroll =
    <A extends unknown[]>(fn: (...args: A) => void) =>
    (...args: A) => {
      rememberScroll();
      fn(...args);
    };

  if (search.view === "skills") {
    return (
      <Navigate
        to="/workspaces/$workspaceId/plugins"
        params={{ workspaceId }}
        search={{ section: "skills" }}
        replace
      />
    );
  }

  // Agent learning is a settings page now; old Knowledge links open it there.
  if (search.page === "learning") {
    return (
      <Navigate
        to="/workspaces/$workspaceId/settings"
        params={{ workspaceId }}
        search={{ section: "learning" }}
        replace
      />
    );
  }

  const backToTab = () => nav.showTab(tab);
  const agentContext = fromAgentId
    ? {
        backLabel: fromAgent?.name ?? "Agent",
        onBack: () =>
          void navigate({
            to: "/workspaces/$workspaceId/agents/$agentId",
            params: { workspaceId, agentId: fromAgentId },
          }),
        section: {
          label: "Agents",
          onClick: () =>
            void navigate({ to: "/workspaces/$workspaceId/agents", params: { workspaceId } }),
        },
        ...(fromAgent?.memory.collectionId === search.entry ? { title: "Memory" } : {}),
      }
    : null;
  const openEntry = (id: string, revision?: string) =>
    nav.openEntry(id, {
      ...(revision ? { revision } : {}),
      from: tab,
      ...keepAgentContext(search, id),
    });

  const subpage = (() => {
    if (search.page === "instructions") {
      return (
        <InstructionsPage
          workspaceId={workspaceId}
          workspaceName={workspaceName}
          personal={personal}
          canEdit={canEditInstructions}
          instructions={instructions}
          onBack={() => nav.showTab("instructions")}
          onEdit={() => nav.openPage("edit-instructions", { view: "instructions" })}
          onOpenHistory={() => nav.openPage("instructions-history", { view: "instructions" })}
        />
      );
    }
    if (search.page === "edit-instructions" && canEditInstructions) {
      return (
        <InstructionsEditPage
          workspaceName={workspace?.name ?? "this workspace"}
          personal={personal}
          instructions={instructions}
          onClose={() => nav.openPage("instructions", { view: "instructions" })}
        />
      );
    }
    if (search.page === "edit-personal-instructions" && !personal) {
      return (
        <PersonalInstructionsEditPage
          state={personalInstructions}
          onClose={backToPersonalInstructions}
        />
      );
    }
    if (search.page === "personal-instructions-history" && !personal) {
      return (
        <PersonalInstructionsHistoryPage
          workspaceId={workspaceId}
          state={personalInstructions}
          onClose={backToPersonalInstructions}
        />
      );
    }
    if (search.page === "instructions-history") {
      return (
        <InstructionsHistoryPage
          workspaceId={workspaceId}
          workspaceName={workspace?.name ?? "this workspace"}
          canEdit={canEditInstructions}
          instructions={instructions}
          onClose={() => nav.openPage("instructions", { view: "instructions" })}
        />
      );
    }
    if (search.proposal && tab === "review") {
      return (
        <ReviewItemPage
          workspaceId={workspaceId}
          flow={review}
          queue={queue}
          openKey={search.proposal}
          onBack={() => nav.showTab("review")}
          onOpenEntry={(id) => nav.openEntry(id, { from: "review" })}
        />
      );
    }
    if (search.page === "add" && canEdit) {
      return (
        <AddKnowledgePage
          workspaceId={workspaceId}
          workspaceName={workspace?.name ?? "this workspace"}
          canWriteOrganization={canWriteOrganization}
          defaultScope={createScope}
          {...(search.collection ? { collectionId: search.collection } : {})}
          onClose={() =>
            search.collection ? nav.openEntry(search.collection) : nav.showTab("library")
          }
          onCreated={(id) => {
            changed();
            nav.replace({ entry: id });
          }}
        />
      );
    }
    if (search.page === "edit" && search.entry && canEdit) {
      const entryId = search.entry;
      const editAgent = keepAgentContext(search, entryId);
      return (
        <EntryEditPage
          workspaceId={workspaceId}
          entryId={entryId}
          canEdit={canEdit}
          onClose={() => nav.openEntry(entryId, editAgent)}
          onSaved={() => {
            changed();
            nav.replace(entrySearch(entryId, editAgent));
          }}
        />
      );
    }
    if (search.entry) {
      return (
        <EntryPage
          workspaceId={workspaceId}
          entryId={search.entry}
          {...(search.revision ? { revisionId: search.revision } : {})}
          canEdit={canEdit}
          canWriteOrganization={canWriteOrganization}
          refresh={refresh}
          backLabel={agentContext?.backLabel ?? (tab === "library" ? "Knowledge" : TAB_LABEL[tab])}
          onBack={agentContext?.onBack ?? backToTab}
          {...(agentContext ? { section: agentContext.section } : {})}
          {...(agentContext?.title ? { title: agentContext.title } : {})}
          onOpenEntry={openEntry}
          onEdit={(id) => nav.openPage("edit", { entry: id, ...keepAgentContext(search, id) })}
          onAddInCollection={(collection) => nav.openPage("add", { collection })}
          onOpenReview={() => nav.showTab("review")}
          onChanged={changed}
          onArchive={async (record) => {
            await archive({
              id: record.id,
              title: record.revision.entry.title,
              version: record.version,
              publishedRevisionId: record.publishedRevisionId,
              collection: record.revision.entry.kind === "group",
            });
          }}
          entryLink={entryLink}
          rowActions={{ ...rowActions, onOpen: (entry) => openEntry(entry.id) }}
        />
      );
    }
    return null;
  })();

  if (subpage) {
    return (
      <ContentPage
        ref={scroller}
        width="standard"
        className="max-w-none px-0 py-0 pb-0 sm:px-0 lg:px-0"
      >
        {subpage}
      </ContentPage>
    );
  }

  const waiting = review.items.length;
  const showReview = waiting > 0 || tab === "review";
  const openLearning = () =>
    void navigate({
      to: "/workspaces/$workspaceId/settings",
      params: { workspaceId },
      search: { section: "learning" },
    });
  const showAdd = tab !== "external" && canEdit && !(tab === "library" && libraryEmpty);

  return (
    <ContentPage ref={scroller} width="standard" className="pt-6">
      <LineTabs
        value={tab}
        onValueChange={(value) => nav.showTab(value as KnowledgeTab)}
        className="min-w-0"
      >
        <PageHeader
          icon={<BrainCircuitIcon />}
          title="Knowledge"
          description="Save reference material in the Library or connect external sources for agents to search."
          actions={
            <>
              {showAdd ? (
                <Button
                  type="button"
                  onClick={withScroll(() => nav.openPage("add"))}
                  className="pointer-coarse:h-11"
                >
                  <PlusIcon aria-hidden="true" />
                  Add knowledge
                </Button>
              ) : null}
              <MoreMenu label="More knowledge actions">
                {canUpload && !(tab === "library" && libraryEmpty) ? (
                  <DropdownMenuItem onSelect={() => setUploadOpen(true)}>
                    <UploadIcon />
                    Upload files
                  </DropdownMenuItem>
                ) : null}
                {canEdit ? (
                  <DropdownMenuItem onSelect={() => setCollectionOpen(true)}>
                    <FolderPlusIcon />
                    New collection
                  </DropdownMenuItem>
                ) : null}
                {canEdit ? <DropdownMenuSeparator /> : null}
                {hasWorkspacePermission(context.accessContext, workspaceId, "sessions:create") ? (
                  <CuratorMenuItem workspaceId={workspaceId} />
                ) : null}
                <DropdownMenuItem onSelect={openLearning}>
                  <GraduationCapIcon />
                  {AGENT_LEARNING_TITLE}
                  {shared.loading ? null : (
                    <span className="ml-auto pl-6 text-xs text-fg-subtle">
                      {learningSummary(shared.modes)}
                    </span>
                  )}
                </DropdownMenuItem>
              </MoreMenu>
            </>
          }
          tabs={
            <LineTabsList aria-label="Knowledge">
              <LineTabsTrigger value="library">{TAB_LABEL.library}</LineTabsTrigger>
              {canBrowseSources ? (
                <LineTabsTrigger value="external">{TAB_LABEL.external}</LineTabsTrigger>
              ) : null}
              <LineTabsTrigger value="instructions">{TAB_LABEL.instructions}</LineTabsTrigger>
              {showReview ? (
                <LineTabsTrigger
                  value="review"
                  count={waiting ? `${waiting}${queue.partial ? "+" : ""}` : undefined}
                  countTone="attention"
                  countLabel={waiting ? `${waiting} waiting for review` : undefined}
                >
                  {TAB_LABEL.review}
                </LineTabsTrigger>
              ) : null}
            </LineTabsList>
          }
        />
        {tab === "external" ? (
          <LineTabsContent value="external">
            <Suspense fallback={<p role="status">Loading sources…</p>}>
              <ExternalKnowledge workspaceId={workspaceId} />
            </Suspense>
          </LineTabsContent>
        ) : null}
        <LineTabsContent value="library">
          <LibraryTab
            workspaceId={workspaceId}
            view={library}
            onViewChange={setLibrary}
            {...(search.file ? { fileId: search.file } : {})}
            onClearFile={() => nav.replace({})}
            refresh={refresh}
            actions={{
              ...rowActions,
              onOpen: withScroll((entry: KnowledgeEntrySummary) => nav.openEntry(entry.id)),
            }}
            canAdd={canEdit}
            canUpload={canUpload}
            onAdd={withScroll(() => nav.openPage("add"))}
            onUpload={() => setUploadOpen(true)}
            {...(canEdit ? { onNewCollection: () => setCollectionOpen(true) } : {})}
            onEmptyChange={setLibraryEmpty}
          />
        </LineTabsContent>
        <LineTabsContent value="instructions">
          {showPersonalInstructions ? (
            <div className="flex min-w-0 flex-col gap-4 pt-6">
              <InstructionsScopeSwitch
                value="personal"
                onValueChange={(scope) =>
                  nav.showTab("instructions", { replace: true, personal: scope === "personal" })
                }
              />
              <PersonalInstructionsTabBody
                state={personalInstructions}
                onEdit={withScroll(() =>
                  nav.openPage("edit-personal-instructions", { view: "instructions" }),
                )}
                onOpenHistory={withScroll(() =>
                  nav.openPage("personal-instructions-history", { view: "instructions" }),
                )}
              />
            </div>
          ) : (
            <InstructionsTab
              {...(personal
                ? {}
                : {
                    header: (
                      <InstructionsScopeSwitch
                        value="workspace"
                        onValueChange={(scope) =>
                          nav.showTab("instructions", {
                            replace: true,
                            personal: scope === "personal",
                          })
                        }
                      />
                    ),
                  })}
              workspaceId={workspaceId}
              workspaceName={workspaceName}
              personal={personal}
              instructions={instructions}
              onOpenInstructions={withScroll(() =>
                nav.openPage("instructions", { view: "instructions" }),
              )}
              onGoToLibrary={() => nav.showTab("library")}
            />
          )}
        </LineTabsContent>
        {showReview ? (
          <LineTabsContent value="review" className="pt-6">
            <ReviewList
              items={review.items}
              queue={queue}
              onOpen={withScroll((item: { key: string }) => nav.openProposal(item.key))}
              hrefFor={(item) =>
                `/workspaces/${workspaceId}/state?view=review&proposal=${encodeURIComponent(item.key)}`
              }
              emptyDescription={reviewEmptyLine(shared.modes)}
              onOpenLearning={openLearning}
            />
          </LineTabsContent>
        ) : null}
      </LineTabs>
      {canUpload ? (
        <UploadFilesDialog
          open={uploadOpen}
          onOpenChange={setUploadOpen}
          workspaceId={workspaceId}
          workspaceName={workspace?.name ?? "this workspace"}
          canWriteOrganization={canWriteOrganization}
          defaultScope={createScope}
          onUploaded={() => {
            setLibrary(libraryFilesView);
            changed();
          }}
        />
      ) : null}
      {canEdit ? (
        <NewCollectionDialog
          open={collectionOpen}
          onOpenChange={setCollectionOpen}
          workspaceId={workspaceId}
          scope={createScope}
          onCreated={(id) => {
            changed();
            nav.openEntry(id);
          }}
        />
      ) : null}
    </ContentPage>
  );
}

// The menu mounts on open. Recheck visible agents then, using Enable's choice
// when more than one copy of the template exists.
function CuratorMenuItem({ workspaceId }: { workspaceId: string }) {
  const navigate = useNavigate();
  const { agents, error, supported } = useAgents(workspaceId);
  const templateKey = "knowledge-curator";
  if (error || !supported || !agents) {
    return (
      <DropdownMenuItem disabled>
        <BookOpenIcon />
        {error || !supported ? "Knowledge curator unavailable" : "Checking for Knowledge curator…"}
      </DropdownMenuItem>
    );
  }
  const curator = agentForSetup(agents, { agentTemplateKey: templateKey });
  return (
    <DropdownMenuItem
      onSelect={() => {
        if (curator) {
          void navigate({
            to: "/workspaces/$workspaceId/agents/$agentId",
            params: { workspaceId, agentId: curator.id },
          });
        } else {
          void navigate({
            to: "/workspaces/$workspaceId/agents/ready-made/$templateKey",
            params: { workspaceId, templateKey },
          });
        }
      }}
    >
      <BookOpenIcon />
      {curator ? "Open Knowledge curator" : "Preview Knowledge curator"}
    </DropdownMenuItem>
  );
}
