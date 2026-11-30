// Pieces every artifact page shares: the type glyph and tile, the detail
// frame and the back link to the library. Kept apart from the library and the
// Site route so a file page does not load either.
import { useNavigate, useSearch, useStringifySearch } from "../../lib/navigation";
import {
  FileIcon,
  FileTextIcon,
  Globe2Icon,
  ImageIcon,
  PresentationIcon,
  Table2Icon,
  type LucideIcon,
} from "lucide-react";
import type { MouseEvent } from "react";

import type { DetailBackLink } from "../../../ui/detail-page";
import { LogoTile, logoTileHue } from "../../../ui/logo-tile";
import { artifactKindLabel, type ArtifactKind } from "../../lib/artifact-catalog";
import {
  artifactLibraryFilters,
  artifactLibrarySearch,
} from "../../lib/artifact-library-navigation";
import { listReturnSearchAt } from "../../lib/list-search-memory";
import { artifactReturnSearch, type ArtifactReturnSearch } from "../../lib/routes";

type LibraryQuery = Pick<ArtifactReturnSearch, "q" | "kind" | "sort" | "status">;

/**
 * The list to go back to: the one the page was opened from, or, opened some
 * other way (the sidebar, a chat), the list as it was last left in this tab.
 * An app's page always names its kind, so only a search counts as "from".
 */
function libraryQuery(workspaceId: string, given: LibraryQuery): LibraryQuery {
  if (given.q || given.sort || given.status) return given;
  const workspace = `/workspaces/${workspaceId}`;
  if (given.kind === "site") {
    return { ...artifactReturnSearch(listReturnSearchAt(`${workspace}/apps`)), kind: "site" };
  }
  if (given.kind) return given;
  return artifactReturnSearch(listReturnSearchAt(`${workspace}/artifacts`));
}

// Resolved at render, not in a module-level table: these icons can live in a
// chunk that loads after this one, and a table built while this module loads
// would hold undefined (the Artifacts list then fails to render).
function artifactTypeGlyph(kind: ArtifactKind): LucideIcon {
  switch (kind) {
    case "site":
      return Globe2Icon;
    case "image":
      return ImageIcon;
    case "document":
      return FileTextIcon;
    case "spreadsheet":
      return Table2Icon;
    case "presentation":
      return PresentationIcon;
    default:
      return FileIcon;
  }
}

export function ArtifactTypeIcon({
  kind,
  className,
}: {
  kind: ArtifactKind;
  className?: string | undefined;
}) {
  const Icon = artifactTypeGlyph(kind);
  return <Icon className={className ?? "size-4"} aria-hidden />;
}

/** The artifact's leading tile on its own page: its type glyph on the neutral tile. */
/** Each kind's tile hue; an app (site) with a `seed` gets its own, like agents. */
const ARTIFACT_KIND_HUE: Record<ArtifactKind, number> = {
  document: 255,
  spreadsheet: 150,
  presentation: 45,
  site: 190,
  image: 330,
  file: 280,
};

export function ArtifactKindTile({
  kind,
  seed,
}: {
  kind: ArtifactKind;
  /** An app's id or template key: gives each app its own hue. */
  seed?: string | undefined;
}) {
  return (
    <LogoTile
      icon={<ArtifactTypeIcon kind={kind} />}
      name={artifactKindLabel[kind]}
      hue={kind === "site" && seed ? logoTileHue(seed) : ARTIFACT_KIND_HUE[kind]}
    />
  );
}

/** Detail pages fill the content column; `DetailPage` draws the 960px frame. */
export const ARTIFACT_DETAIL_FRAME = "max-w-none px-0 py-0 pb-0 sm:px-0 lg:px-0";

/**
 * Whether the artifact page shows the artifact itself, full screen. Links from
 * outside the Artifacts list (chats, notifications, copied or pasted URLs)
 * do; the list marks its links with `browse` to land on the detail page.
 * Switching replaces the history entry, so the browser's back button still
 * returns to wherever the person came from.
 */
export function useArtifactFullView(): [boolean, (fullView: boolean) => void] {
  const navigate = useNavigate();
  const search: ArtifactReturnSearch = useSearch({ strict: false });
  // A link to one of a Site's tabs (Settings, Versions…) lands on its page.
  const fullView = search.browse !== true && search.view === undefined && search.tab === undefined;
  const setFullView = (next: boolean) =>
    void navigate({
      to: ".",
      search: { ...search, browse: next ? undefined : true },
      replace: true,
    });
  return [fullView, setFullView];
}

/**
 * "← Artifacts", keeping the way back to the session it was opened from.
 * The page's query comes from the current address, or from `from` when the
 * caller holds it (the Site view, whose own address is the Site's).
 */
export function useArtifactsBackLink(
  workspaceId: string,
  fromSession?: string,
  from?: Pick<ArtifactReturnSearch, "q" | "kind" | "sort" | "status">,
): DetailBackLink {
  const navigate = useNavigate();
  const current: ArtifactReturnSearch = useSearch({ strict: false });
  const given = from ?? current;
  const filters = artifactLibraryFilters(libraryQuery(workspaceId, given));
  // Apps have their own page; the rest of the artifacts are on Artifacts.
  const apps = filters.kind === "site";
  const { kind: _kind, ...appsSearch } = artifactLibrarySearch(filters, fromSession);
  const search = apps ? appsSearch : artifactLibrarySearch(filters, fromSession);
  const query = useStringifySearch()(search);
  const to = apps ? "/workspaces/$workspaceId/apps" : "/workspaces/$workspaceId/artifacts";
  return {
    label: apps ? "Apps" : "Artifacts",
    href: `/workspaces/${encodeURIComponent(workspaceId)}/${apps ? "apps" : "artifacts"}${query}`,
    // The link keeps a real href (new tab, copy); a plain click stays in the router.
    onClick: (event?: MouseEvent) => {
      if (
        event &&
        (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey)
      )
        return;
      event?.preventDefault();
      void navigate({ to, params: { workspaceId }, search });
    },
  };
}
