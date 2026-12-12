import { useEffect, useState, type ReactNode } from "react";
import { createDiscoveryCache } from "./discovery-cache";
import { BookOpenIcon } from "lucide-react";
import { CapabilityCatalogRow, type CapabilityCatalogStatus } from "./capability-catalog-row";
import { useOpenGeniText } from "./messages/runtime";

export type SkillDiscoveryItem = {
  id: string;
  name: string;
  source: string;
  installs: number;
  url: string;
};
export type SkillDiscoveryPage = { items: SkillDiscoveryItem[]; nextCursor: null };
const discoveryCache = createDiscoveryCache<SkillDiscoveryPage>();

export type SkillDiscoveryClient = {
  searchPublicSkills(workspaceId: string, query: string): Promise<SkillDiscoveryPage>;
};
export type SkillDiscoveryProps = {
  installedSkills?: readonly { name: string; repositoryUrl: string; sourceUrl: string }[];
  client: SkillDiscoveryClient;
  workspaceId: string;
  query: string;
  onImport: (url: string) => void;
  canManage: boolean;
  /**
   * False where the deployment turned public Skill search off
   * (`ClientConfig.publicSkillSources === false`): only `localSkills` are
   * listed, nothing is searched and skills.sh is not offered. Defaults to true.
   */
  publicSearch?: boolean;
  localSkills?: readonly {
    id: string;
    name: string;
    description?: string;
    status?: CapabilityCatalogStatus;
    statusLabel?: string;
    onOpen: () => void;
  }[];
  resultLimit?: number;
  onShowMore?: () => void;
  onSearch?: (() => void) | undefined;
  /** Display name for a registry slug ("agent-browser" -> "Agent browser"). Defaults to the slug. */
  formatName?: (name: string) => string;
  /** The line under a remote skill ("From vercel-labs on skills.sh"). Defaults to the source. */
  formatSource?: (source: string) => string;
  /** The row tile. Defaults to a bare book glyph. */
  icon?: ReactNode;
};

/** Host-owned query and import flow; browse presentation is reusable independently. */
export function SkillDiscovery(props: SkillDiscoveryProps) {
  const t = useOpenGeniText();
  const query = props.query.trim();
  const discoveryQuery = query || "agent";
  const publicSearch = props.publicSearch !== false;
  return (
    <section className="og-skill-discovery" aria-label={t("skillDiscovery.discoverSkills")}>
      <header>
        <h3>
          {props.resultLimit
            ? t("skillDiscovery.skills")
            : query
              ? t("skillDiscovery.searchSkills")
              : t("skillDiscovery.browseSkills")}
        </h3>
        {!props.resultLimit && publicSearch ? (
          <a
            href="https://skills.sh/"
            target="_blank"
            rel="noopener noreferrer"
            className="og-skill-discovery-browse"
          >
            {t("skillDiscovery.browseSkillsSh")}
          </a>
        ) : null}
      </header>
      {!publicSearch ? null : !query ? (
        <p>{t("skillDiscovery.popularOnSkillsSh")}</p>
      ) : query.length < 2 ? (
        <p>{t("skillDiscovery.enterAtLeastTwoCharacters")}</p>
      ) : null}
      <DiscoveryResults
        key={`${props.workspaceId}:${discoveryQuery}`}
        {...props}
        query={discoveryQuery}
      />
    </section>
  );
}

const keepText = (value: string) => value;
const DEFAULT_ICON = <BookOpenIcon aria-hidden="true" />;
const EMPTY_LOCAL_SKILLS: NonNullable<SkillDiscoveryProps["localSkills"]> = [];
const EMPTY_INSTALLED_SKILLS: NonNullable<SkillDiscoveryProps["installedSkills"]> = [];
const NO_PUBLIC_SKILLS: SkillDiscoveryPage = { items: [], nextCursor: null };

function DiscoveryResults({
  client,
  workspaceId,
  query,
  canManage,
  onImport,
  resultLimit,
  onShowMore,
  localSkills = EMPTY_LOCAL_SKILLS,
  installedSkills = EMPTY_INSTALLED_SKILLS,
  formatName = keepText,
  formatSource = keepText,
  icon = DEFAULT_ICON,
  publicSearch = true,
}: SkillDiscoveryProps) {
  const t = useOpenGeniText();
  const cacheKey = JSON.stringify([workspaceId, query]);
  const cached = publicSearch ? discoveryCache.peek(client, cacheKey) : undefined;
  const [result, setResult] = useState<SkillDiscoveryPage | null>(
    publicSearch ? (cached ?? null) : NO_PUBLIC_SKILLS,
  );
  const [loading, setLoading] = useState(publicSearch && query.length >= 2 && !cached);
  const [error, setError] = useState(false);
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    let active = true;
    setError(false);
    // Public search is off for this deployment: nothing is asked.
    if (!publicSearch) {
      setResult(NO_PUBLIC_SKILLS);
      setLoading(false);
      return;
    }
    if (query.length < 2) return;
    const existing = discoveryCache.peek(client, cacheKey);
    setLoading(!existing);
    let timer: ReturnType<typeof setTimeout>;
    const search = async (attempt: number) => {
      try {
        const data = await discoveryCache.read(client, cacheKey, () =>
          client.searchPublicSkills(workspaceId, query),
        );
        if (!active) return;
        setResult(data);
        setLoading(false);
      } catch (cause) {
        if (!active) return;
        const status =
          typeof cause === "object" && cause !== null && "status" in cause
            ? cause.status
            : undefined;
        const transient =
          cause instanceof TypeError ||
          (typeof status === "number" && status >= 500 && status <= 599);
        if (attempt === 0 && transient) {
          timer = setTimeout(() => void search(1), 750);
          return;
        }
        setError(true);
        setLoading(false);
      }
    };
    timer = setTimeout(() => void search(0), existing ? 0 : 300);
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [client, workspaceId, query, cacheKey, retry, publicSearch]);
  const remoteSkills =
    result?.items.filter(
      (skill) =>
        !localSkills.some((local) => local.name.toLowerCase() === skill.name.toLowerCase()),
    ) ?? [];
  return (
    <div aria-busy={loading}>
      <div className="og-skill-discovery-grid">
        {localSkills.slice(0, resultLimit).map((skill) => (
          <CapabilityCatalogRow
            key={skill.id}
            name={skill.name}
            description={skill.description}
            icon={icon}
            status={skill.status ?? "added"}
            statusLabel={skill.statusLabel}
            onOpen={skill.onOpen}
          />
        ))}
        {remoteSkills
          .slice(
            0,
            resultLimit === undefined ? undefined : Math.max(0, resultLimit - localSkills.length),
          )
          .map((skill) => {
            const installed = installedSkills.some(
              (entry) =>
                entry.sourceUrl.replace(/\/$/, "").toLowerCase() === skill.url.toLowerCase() ||
                (entry.repositoryUrl.replace(/\/$/, "").toLowerCase() ===
                  `https://github.com/${skill.source}`.toLowerCase() &&
                  entry.name.toLowerCase() === skill.name.toLowerCase()),
            );
            return (
              <CapabilityCatalogRow
                key={skill.id}
                disabled={!canManage}
                name={formatName(skill.name)}
                description={formatSource(skill.source)}
                icon={icon}
                status={!canManage ? "unavailable" : installed ? "added" : "available"}
                statusLabel={
                  !canManage
                    ? t("skillDiscovery.adminRequired")
                    : installed
                      ? t("skillDiscovery.installed")
                      : t("skillDiscovery.availableToAdd")
                }
                onOpen={() => onImport(skill.url)}
              />
            );
          })}
      </div>
      {resultLimit && remoteSkills.length + localSkills.length > resultLimit && !loading ? (
        <button className="og-catalog-more" type="button" onClick={onShowMore}>
          {t("skillDiscovery.viewAllSkills")}
        </button>
      ) : null}
      {loading ? <p role="status">{t("skillDiscovery.loadingSkills")}</p> : null}
      {error ? (
        <div role="alert" className="og-skill-discovery-error">
          {t("skillDiscovery.couldNotLoadSkills")}
          <button type="button" onClick={() => setRetry((value) => value + 1)}>
            {t("skillDiscovery.retry")}
          </button>
        </div>
      ) : null}
      {result && !remoteSkills.length && !localSkills.length && !loading && !error ? (
        <p role="status">{t("skillDiscovery.noMatchesForQuery", { query })}</p>
      ) : null}
    </div>
  );
}
