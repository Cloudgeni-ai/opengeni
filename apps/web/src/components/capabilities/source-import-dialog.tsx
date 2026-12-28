import {
  AlertTriangleIcon,
  ArrowLeftIcon,
  CheckCircle2Icon,
  Loader2Icon,
  PackageCheckIcon,
  PuzzleIcon,
  RefreshCwIcon,
  SearchIcon,
  SparklesIcon,
} from "lucide-react";
import { useEffect, useRef, type FormEvent, type ReactNode } from "react";

import { Markdown } from "@opengeni/react";
import {
  CapabilitySlotPage,
  useCapabilityPageSlot,
} from "@/components/capabilities/capability-page-slot";
import { customApiConnectionLabel } from "@/components/capabilities/custom-api-flow";
import { ORGANIZATION_SKILL_UPDATE_NOTICE } from "@opengeni/react/app/lib/organization-skill-updates";
import { SkillSourcePage } from "@/components/capabilities/skill-source-page";
import {
  pluginComponentConnections,
  sourceImportValidationError,
  type SourceImportState,
} from "@/components/capabilities/source-import-flow";
import { Badge } from "@opengeni/react/ui/badge";
import { Button } from "@opengeni/react/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@opengeni/react/ui/dialog";
import { Input } from "@opengeni/react/ui/input";
import { Label } from "@opengeni/react/ui/label";
import { cn } from "@opengeni/react/app/lib/utils";
import type { ConnectionMetadata, PluginComponentPreview } from "@opengeni/react/app/types";

export function SourceImportDialog({
  state,
  connections,
  canManage,
  canUpdateOrganizationSkills,
  publicSkillSources = true,
  onOpenChange,
  onKindChange,
  onUrlChange,
  onPreview,
  onBindingChange,
  onInstall,
  onBack,
}: {
  state: SourceImportState;
  connections: ConnectionMetadata[] | null;
  canManage: boolean;
  canUpdateOrganizationSkills: boolean;
  /** False where the deployment turned public Skill import off: only a Plugin is offered. */
  publicSkillSources?: boolean;
  onOpenChange: (open: boolean) => void;
  onKindChange: (kind: SourceImportState["kind"]) => void;
  onUrlChange: (url: string) => void;
  onPreview: () => void;
  onBindingChange: (componentKey: string, connectionId: string) => void;
  onInstall: () => void;
  onBack: () => void;
}) {
  const busy = state.phase === "previewing" || state.phase === "installing";
  const review = state.skillPreview || state.pluginPreview;
  const validationError = sourceImportValidationError(state);
  const updateLocked =
    state.skillPreview?.belongsToOrganization === true && !canUpdateOrganizationSkills;

  // Opening a skill from the catalog is a page (`?open=skill-source:<url>`),
  // not a dialog. The URL-paste import stays a short dialog.
  const slot = useCapabilityPageSlot();
  const asPage = slot !== null && state.directPreview === true && state.kind === "skill";
  const pageKey = `skill-source:${state.url.trim()}`;
  const pageOpened = useRef(false);
  const slotKey = slot?.openKey ?? null;
  useEffect(() => {
    if (!slot) return;
    if (state.open && asPage && state.url.trim()) {
      if (slotKey === pageKey) {
        pageOpened.current = true;
      } else if (!pageOpened.current) {
        pageOpened.current = true;
        slot.open(pageKey);
      } else {
        // Back or another page: the preview ends with its page.
        pageOpened.current = false;
        onOpenChange(false);
      }
      return;
    }
    if (pageOpened.current && slotKey === pageKey) slot.close({ replace: true });
    else if (!state.open && slotKey?.startsWith("skill-source:")) slot.close({ replace: true });
    pageOpened.current = false;
    // oxlint-disable-next-line react-hooks/exhaustive-deps -- follows the URL and the draft only
  }, [slotKey, state.open, asPage, pageKey]);

  if (asPage) {
    return (
      <CapabilitySlotPage pageKey={pageKey}>
        <SkillSourcePage
          url={state.url}
          preview={state.skillPreview}
          loading={state.phase === "previewing"}
          installing={state.phase === "installing"}
          error={state.error}
          validationError={state.skillPreview ? validationError : null}
          canManage={canManage}
          updateLocked={updateLocked}
          onInstall={onInstall}
          onRetry={onPreview}
          onBack={() => {
            pageOpened.current = false;
            onOpenChange(false);
            slot.close();
          }}
        />
      </CapabilitySlotPage>
    );
  }

  function submitSource(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!busy) onPreview();
  }

  return (
    <Dialog open={state.open} onOpenChange={onOpenChange}>
      <DialogContent
        className="max-h-[90dvh] overflow-y-auto"
        style={{ maxWidth: state.skillPreview ? "800px" : "var(--container-2xl)" }}
      >
        <DialogHeader>
          <DialogTitle>
            {state.skillPreview
              ? state.skillPreview.name
              : state.directPreview
                ? "Skill preview"
                : state.intent === "update"
                  ? `Review ${state.kind === "skill" ? "skill" : "plugin"} update`
                  : "Import from a URL"}
          </DialogTitle>
          <DialogDescription>
            {state.skillPreview
              ? `${state.skillPreview.owner}/${state.skillPreview.repository}`
              : state.directPreview
                ? ""
                : "Paste a link to a skill or plugin."}
          </DialogDescription>
        </DialogHeader>

        {state.error ? (
          <div
            role="alert"
            className="rounded-lg border border-status-waiting/40 bg-status-waiting/10 p-3 text-xs leading-5 text-fg-muted"
          >
            <div className="flex items-start gap-2">
              <AlertTriangleIcon className="mt-0.5 size-4 shrink-0 text-status-waiting" />
              <span>{state.error}</span>
            </div>
          </div>
        ) : null}

        {!state.directPreview && (state.phase === "source" || state.phase === "previewing") ? (
          <form className="grid gap-5" onSubmit={submitSource}>
            {state.intent === "create" && publicSkillSources ? (
              <fieldset className="grid gap-2">
                <legend className="text-xs font-medium text-fg">What are you importing?</legend>
                <div className="grid gap-2 sm:grid-cols-2">
                  <KindChoice
                    selected={state.kind === "skill"}
                    icon={<SparklesIcon className="size-4" />}
                    title="Skill"
                    description="GitHub folder, SKILL.md, repository, or skills.sh URL"
                    onClick={() => onKindChange("skill")}
                  />
                  <KindChoice
                    selected={state.kind === "plugin"}
                    icon={<PuzzleIcon className="size-4" />}
                    title="Plugin"
                    description="A plugin manifest: a bundle of skills and connections"
                    onClick={() => onKindChange("plugin")}
                  />
                </div>
              </fieldset>
            ) : null}

            <div className="grid gap-1.5">
              <Label htmlFor="source-import-url">
                {state.kind === "skill" ? "GitHub or skills.sh URL" : "Plugin manifest URL"}
              </Label>
              <Input
                id="source-import-url"
                value={state.url}
                onChange={(event) => onUrlChange(event.target.value)}
                placeholder={
                  state.kind === "skill"
                    ? "https://github.com/acme/skills/tree/main/release-operator"
                    : "https://plugins.example.com/research.json"
                }
                inputMode="url"
                autoComplete="url"
                autoFocus
                disabled={state.intent === "update"}
                aria-describedby="source-import-help"
              />
              <p id="source-import-help" className="text-2xs leading-4 text-fg-subtle">
                Paste a source URL to review its contents.
              </p>
            </div>

            <DialogFooter>
              <Button type="button" variant="ghost" onClick={() => onOpenChange(false)}>
                Cancel
              </Button>
              <Button type="submit" disabled={!canManage || busy || !state.url.trim()}>
                {state.phase === "previewing" ? (
                  <Loader2Icon className="animate-spin" />
                ) : (
                  <SearchIcon />
                )}
                Preview
              </Button>
            </DialogFooter>
          </form>
        ) : null}

        {state.directPreview && !review ? (
          <div className="py-8">
            {busy ? (
              <p role="status" className="flex items-center gap-2 text-sm text-fg-muted">
                <Loader2Icon className="size-4 animate-spin" />
                Loading skill…
              </p>
            ) : (
              <div className="flex items-center gap-4">
                <Button variant="outline" onClick={onPreview}>
                  Retry
                </Button>
                <a
                  href={state.url}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="text-sm text-fg-muted underline underline-offset-4"
                >
                  View source ↗
                </a>
              </div>
            )}
          </div>
        ) : null}

        {review && state.skillPreview ? (
          <SkillReview
            state={state}
            canManage={canManage}
            updateLocked={updateLocked}
            busy={busy}
            validationError={validationError}
            onInstall={onInstall}
            onBack={onBack}
          />
        ) : null}

        {review && state.pluginPreview ? (
          <PluginReview
            state={state}
            connections={connections}
            canManage={canManage}
            busy={busy}
            validationError={validationError}
            onBindingChange={onBindingChange}
            onPreview={onPreview}
            onInstall={onInstall}
            onBack={onBack}
          />
        ) : null}
      </DialogContent>
    </Dialog>
  );
}

function SkillReview({
  state,
  canManage,
  updateLocked,
  busy,
  validationError,
  onInstall,
  onBack,
}: {
  state: SourceImportState;
  canManage: boolean;
  /** The Skill belongs to the organization, and this person can't update it. */
  updateLocked: boolean;
  busy: boolean;
  validationError: string | null;
  onInstall: () => void;
  onBack: () => void;
}) {
  const preview = state.skillPreview!;
  const markdown = preview.markdown
    ?.replace(/^\uFEFF?---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/, "")
    .trim();
  return (
    <div className="grid gap-5">
      <p className="text-sm leading-6 text-fg-muted">{preview.description}</p>
      {markdown ? (
        <div className="min-w-0 border-t border-border pt-5">
          <Markdown streaming={false}>{markdown}</Markdown>
        </div>
      ) : null}
      <details className="border-t border-border pt-3 text-xs text-fg-muted">
        <summary className="cursor-pointer py-1">Included files · {preview.files.length}</summary>
        <ul className="mt-2 space-y-1">
          {preview.files.map((file) => (
            <li key={file.path} className="break-all py-1 font-mono">
              {file.path}
            </li>
          ))}
        </ul>
      </details>
      {updateLocked ? (
        <p className="m-0 text-sm leading-6 text-fg-muted">{ORGANIZATION_SKILL_UPDATE_NOTICE}</p>
      ) : null}
      <DialogFooter className="sticky bottom-0 border-t border-border bg-bg py-3">
        <a
          href={preview.sourceUrl}
          target="_blank"
          rel="noopener noreferrer"
          className="mr-auto self-center text-sm text-fg-muted underline underline-offset-4"
        >
          View source ↗
        </a>
        {!state.directPreview ? (
          <Button type="button" variant="ghost" onClick={onBack} disabled={busy}>
            Back
          </Button>
        ) : null}
        {updateLocked ? null : (
          <Button
            type="button"
            onClick={onInstall}
            disabled={!canManage || busy || !!validationError}
          >
            {busy ? <Loader2Icon className="animate-spin" /> : null}
            {preview.installed ? "Update" : "Install"}
          </Button>
        )}
      </DialogFooter>
    </div>
  );
}

export function PluginReview({
  state,
  connections,
  canManage,
  busy,
  validationError,
  onBindingChange,
  onPreview,
  onInstall,
  onBack,
}: {
  state: SourceImportState;
  connections: ConnectionMetadata[] | null;
  canManage: boolean;
  busy: boolean;
  validationError: string | null;
  onBindingChange: (componentKey: string, connectionId: string) => void;
  onPreview: () => void;
  onInstall: () => void;
  onBack: () => void;
}) {
  const preview = state.pluginPreview!;
  const update = preview.installed;
  return (
    <div className="grid gap-5">
      <PreviewReady title="Plugin ready to review" />

      <div className="grid gap-4 rounded-xl border border-border bg-bg/50 p-4">
        <div>
          <div className="flex flex-wrap items-center gap-2">
            <PuzzleIcon className="size-4 text-brand" />
            <h3 className="text-sm font-semibold text-fg">{preview.manifest.name}</h3>
            <Badge variant="outline" className="text-2xs text-fg-subtle">
              v{preview.manifest.version}
            </Badge>
          </div>
          <p className="mt-1 text-xs leading-5 text-fg-muted">
            {preview.manifest.description || "No Plugin description provided."}
          </p>
        </div>
        <dl className="grid gap-3 text-xs sm:grid-cols-2">
          <ReviewFact label="Plugin identity" value={preview.manifest.pluginKey} mono />
          <ReviewFact label="Manifest digest" value={preview.manifestDigest} mono />
          <ReviewFact label="Components" value={String(preview.components.length)} />
          <ReviewFact
            label="Lifecycle"
            value={update ? `Update from ${preview.diff.fromVersion}` : "New installation"}
          />
        </dl>
      </div>

      {update ? <PluginDiff preview={preview} /> : null}

      <div className="grid gap-2">
        <h3 className="text-xs font-semibold text-fg">Included components</h3>
        {preview.components.map((component) => (
          <PluginComponentCard
            key={component.key}
            component={component}
            connections={connections}
            selectedConnectionId={state.pluginBindings[component.key] ?? ""}
            onBindingChange={(connectionId) => onBindingChange(component.key, connectionId)}
          />
        ))}
      </div>

      {validationError ? (
        <p className="rounded-lg border border-status-waiting/30 bg-status-waiting/10 p-3 text-xs leading-5 text-fg-muted">
          {validationError}
        </p>
      ) : null}

      <DialogFooter>
        <Button type="button" variant="ghost" onClick={onBack} disabled={busy}>
          <ArrowLeftIcon />
          Back
        </Button>
        {state.bindingsDirty ? (
          <Button type="button" onClick={onPreview} disabled={!canManage || busy}>
            {busy ? <Loader2Icon className="animate-spin" /> : <RefreshCwIcon />}
            Recheck selected accounts
          </Button>
        ) : (
          <Button
            type="button"
            onClick={onInstall}
            disabled={!canManage || busy || !!validationError}
          >
            {busy ? <Loader2Icon className="animate-spin" /> : <PackageCheckIcon />}
            {update ? "Update this Plugin" : "Install this Plugin"}
          </Button>
        )}
      </DialogFooter>
    </div>
  );
}

function PluginComponentCard({
  component,
  connections,
  selectedConnectionId,
  onBindingChange,
}: {
  component: PluginComponentPreview;
  connections: ConnectionMetadata[] | null;
  selectedConnectionId: string;
  onBindingChange: (connectionId: string) => void;
}) {
  const compatible = pluginComponentConnections(connections, component);
  return (
    <article className="rounded-xl border border-border bg-bg/50 p-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <div className="flex flex-wrap items-center gap-2">
            <Badge variant="outline" className="text-2xs uppercase text-fg-subtle">
              {component.kind}
            </Badge>
            <h4 className="text-xs font-semibold text-fg">{component.name}</h4>
          </div>
          <p className="mt-1 font-mono text-2xs text-fg-subtle">{component.key}</p>
        </div>
        <span className="font-mono text-2xs text-fg-subtle">{component.digest.slice(0, 12)}…</span>
      </div>
      <dl className="mt-3 grid gap-2 text-2xs sm:grid-cols-2">
        {Object.entries(component.facts).map(([label, value]) => (
          <ReviewFact key={label} label={humanize(label)} value={factValue(value)} />
        ))}
      </dl>
      {component.connectionRequired ? (
        <div className="mt-3 grid gap-1.5 border-t border-border/80 pt-3">
          <Label htmlFor={`plugin-connection-${component.key}`} className="text-xs">
            Exact Connection
          </Label>
          {connections === null ? (
            <p className="rounded-lg border border-status-waiting/30 bg-status-waiting/10 p-3 text-2xs leading-4 text-fg-muted">
              Connection data is unavailable. Refresh Plugins before choosing the exact account for
              this component.
            </p>
          ) : compatible.length > 0 ? (
            <select
              id={`plugin-connection-${component.key}`}
              value={selectedConnectionId}
              onChange={(event) => onBindingChange(event.target.value)}
              className="h-9 rounded-md border border-border bg-transparent px-3 text-sm text-fg outline-none focus-visible:ring-2 focus-visible:ring-ring dark:bg-input/30"
            >
              <option value="">Choose an account…</option>
              {compatible.map((connection) => (
                <option key={connection.id} value={connection.id}>
                  {customApiConnectionLabel(connection)} ·{" "}
                  {connection.subjectId ? "Personal" : "Workspace"}
                </option>
              ))}
            </select>
          ) : (
            <p className="rounded-lg border border-status-waiting/30 bg-status-waiting/10 p-3 text-2xs leading-4 text-fg-muted">
              No active exact-domain Connection exists. Connect that account from its connected tool
              row (or its Custom API) on Plugins first, then retry this preview.
            </p>
          )}
        </div>
      ) : null}
    </article>
  );
}

function PluginDiff({ preview }: { preview: NonNullable<SourceImportState["pluginPreview"]> }) {
  return (
    <div className="rounded-xl border border-brand/30 bg-brand/5 p-4 text-xs">
      <h3 className="font-semibold text-fg">Update impact</h3>
      <p className="mt-1 leading-5 text-fg-muted">
        {preview.diff.added.length} added, {preview.diff.changed.length} changed,{" "}
        {preview.diff.removed.length} removed, and {preview.diff.unchanged.length} unchanged
        components.
      </p>
      {preview.diff.added.length > 0 ? (
        <p className="mt-2 break-words text-status-success">
          Added: {preview.diff.added.join(", ")}
        </p>
      ) : null}
      {preview.diff.changed.length > 0 ? (
        <p className="mt-1 break-words text-status-waiting">
          Changed: {preview.diff.changed.join(", ")}
        </p>
      ) : null}
      {preview.diff.removed.length > 0 ? (
        <p className="mt-1 break-words text-destructive">
          Removed: {preview.diff.removed.join(", ")}
        </p>
      ) : null}
    </div>
  );
}

function PreviewReady({ title }: { title: string }) {
  return (
    <div className="rounded-xl border border-brand/30 bg-brand/5 p-4">
      <div className="flex items-start gap-3">
        <CheckCircle2Icon className="mt-0.5 size-5 shrink-0 text-status-success" />
        <div>
          <h3 className="text-sm font-semibold text-fg">{title}</h3>
          <p className="mt-1 text-xs leading-5 text-fg-muted">
            Review the exact provenance and contents below. Nothing is installed until the final
            action.
          </p>
        </div>
      </div>
    </div>
  );
}

function KindChoice({
  selected,
  icon,
  title,
  description,
  onClick,
}: {
  selected: boolean;
  icon: ReactNode;
  title: string;
  description: string;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      role="radio"
      aria-checked={selected}
      onClick={onClick}
      className={cn(
        "rounded-xl border p-3 text-left",
        selected ? "border-brand bg-brand/5" : "border-border bg-bg/50 hover:border-border-strong",
      )}
    >
      <span className="flex items-center gap-2 text-xs font-semibold text-fg">
        {icon}
        {title}
      </span>
      <span className="mt-1 block text-2xs leading-4 text-fg-muted">{description}</span>
    </button>
  );
}

function ReviewFact({
  label,
  value,
  mono = false,
}: {
  label: string;
  value: string;
  mono?: boolean;
}) {
  return (
    <div className="min-w-0">
      <dt className="font-medium text-fg-subtle">{label}</dt>
      <dd
        className={
          mono
            ? "mt-1 break-all font-mono text-2xs text-fg-muted"
            : "mt-1 break-words text-fg-muted"
        }
      >
        {value}
      </dd>
    </div>
  );
}

function factValue(value: unknown): string {
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
    return String(value);
  }
  if (Array.isArray(value)) return value.map(String).join(", ");
  return "Included in this version";
}

function humanize(value: string): string {
  return value.replace(/([a-z])([A-Z])/g, "$1 $2").replaceAll("_", " ");
}
