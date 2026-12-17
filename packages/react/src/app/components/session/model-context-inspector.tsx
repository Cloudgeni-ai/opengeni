import { ContextTextReader } from "./context-text-reader";
import { AGENT_PROMPT_MODULE_TITLES } from "@opengeni/contracts";
import type { ModelContextInstructionLayer, SessionModelContextResponse } from "@opengeni/sdk";
import { modelDisplayName } from "@opengeni/sdk/model-display";
import { ArrowLeftIcon, ChevronRightIcon, RefreshCwIcon } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { Button } from "../../../ui/button";
import { Input } from "../../../ui/input";
import { ScrollArea } from "../../../ui/scroll-area";
import { useAppContext } from "../../app-context";
import { userErrorText } from "../../../ui/api-error";
import { ErrorText } from "../../../ui/error-text";
import type { SessionEvent } from "../../types";

const PAGE_SIZE = 30;
const json = (value: unknown): string => JSON.stringify(value, null, 2) ?? "";
function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}
function readable(value: unknown): string {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return value.map(readable).join("\n\n");
  const data = record(value);
  if (typeof data.text === "string") return data.text;
  if (["input_image", "image_url"].includes(String(data.type))) return "Image attachment";
  if (data.encrypted_content)
    return (
      "Encrypted content. Token count unavailable." +
      (data.summary ? "\n" + readable(data.summary) : "")
    );
  return readableField(data) ?? json(value);
}
function readableField(data: Record<string, unknown>): string | undefined {
  const value = data.content ?? data.output ?? data.arguments;
  return value == null ? undefined : readable(value);
}
function labelFor(value: unknown): string {
  const data = record(value);
  if (data.role)
    return (
      (
        {
          user: "You",
          assistant: "Assistant",
          developer: "Developer",
          system: "System",
          tool: "Tool result",
        } as Record<string, string>
      )[String(data.role)] ?? String(data.role)
    );
  if (data.type === "function_call") return "Tool call · " + String(data.name ?? "");
  if (data.type === "function_call_output") return "Tool result";
  if (data.type === "reasoning") return "Reasoning";
  if (data.type === "compaction") return "Compacted history";
  return typeof value === "string" ? "Input" : String(data.type ?? "Message");
}
function tokenLabel(value: number | null | undefined) {
  return value == null ? "Unknown tokens" : "~" + value.toLocaleString() + " tokens";
}

/** One titled part of the sent instructions: a layer, or a prompt module inside one. */
export type InstructionSection = {
  key: string;
  title: string;
  text: string;
  tokens: number | null;
  /** 1 = a prompt module inside the operational contract. */
  depth: 0 | 1;
};

/**
 * The captured instruction layers as titled sections. A layer that reports
 * its prompt modules (sessions with agent settings) is followed by one
 * section per module, sliced from the layer by the reported lengths; when
 * the lengths don't add up, the layer stays whole.
 */
export function instructionSections(
  layers: readonly ModelContextInstructionLayer[],
): InstructionSection[] {
  const sections: InstructionSection[] = [];
  for (const layer of layers) {
    sections.push({
      key: layer.id,
      title: layer.title,
      text: layer.content,
      tokens: layer.estimatedTokens,
      depth: 0,
    });
    const modules = layer.modules ?? [];
    const separator = "\n\n";
    const total =
      modules.reduce((sum, module) => sum + module.chars, 0) +
      Math.max(0, modules.length - 1) * separator.length;
    if (modules.length === 0 || total !== layer.content.length) continue;
    let offset = 0;
    for (const module of modules) {
      const text = layer.content.slice(offset, offset + module.chars);
      offset += module.chars + separator.length;
      sections.push({
        key: `${layer.id}:${module.id}`,
        title: AGENT_PROMPT_MODULE_TITLES[module.id] ?? module.id,
        text,
        tokens: Math.max(1, Math.round(module.chars / 4)),
        depth: 1,
      });
    }
  }
  return sections;
}
export function ModelContextInspectorPane(props: {
  workspaceId: string;
  sessionId: string;
  events: SessionEvent[];
  isRunning?: boolean | undefined;
}) {
  const { client } = useAppContext();
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [response, setResponse] = useState<SessionModelContextResponse | null>(null);
  const [refresh, setRefresh] = useState(0);
  const [pending, setPending] = useState<SessionModelContextResponse | null>(null);
  const currentCapture = useRef<string | null>(null);
  const loadNext = useRef(false);
  useEffect(() => {
    setResponse(null);
    setPending(null);
    currentCapture.current = null;
  }, [client, props.workspaceId, props.sessionId]);
  // Fetch while mounted, including when a capture commits after a stream event.
  // One request at a time; obsolete responses cannot leak across sessions.
  useEffect(() => {
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout>;
    setLoading(true);
    setError(null);
    let followUp = false;
    const fetchSnapshot = async () => {
      try {
        const next = await client.getSessionModelContext(props.workspaceId, props.sessionId);
        if (!cancelled) {
          const key = next.snapshot
            ? `${next.attemptId}:${next.snapshot.requestIndex}:${next.snapshot.capturedAt}`
            : null;
          if (currentCapture.current === null || loadNext.current) {
            currentCapture.current = key;
            loadNext.current = false;
            setResponse(next);
            setPending(null);
          } else if (key !== currentCapture.current) {
            setPending(next);
          }
          setError(null);
        }
      } catch (caught) {
        if (!cancelled) setError(userErrorText(caught));
      } finally {
        if (!cancelled) {
          setLoading(false);
          if (props.isRunning || !followUp) {
            followUp = true;
            timer = setTimeout(fetchSnapshot, 5000);
          }
        }
      }
    };
    void fetchSnapshot();
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [client, props.workspaceId, props.sessionId, props.isRunning, refresh]);

  const snapshot = response?.snapshot;
  const wire = snapshot?.providerRequest;
  const payload = useMemo(() => (wire?.body ? record(JSON.parse(wire.body)) : null), [wire?.body]);
  const [section, setSection] = useState("conversation");
  const [query, setQuery] = useState("");
  const [largest, setLargest] = useState(false);
  const [page, setPage] = useState(0);
  const [selected, setSelected] = useState<number | null>(null);
  const [rawItem, setRawItem] = useState(false);
  const [instructionSection, setInstructionSection] = useState<string | null>(null);
  const sections = useMemo(() => instructionSections(snapshot?.layers ?? []), [snapshot?.layers]);
  const openSection = sections.find((candidate) => candidate.key === instructionSection) ?? null;
  useEffect(() => {
    setSection("conversation");
    setQuery("");
    setPage(0);
    setSelected(null);
  }, [props.workspaceId, props.sessionId]);
  const conversationKey = payload && "messages" in payload ? "messages" : "input";
  const partFor = (key: string) => wire?.parts.find((part) => part.key === key);
  const rows = useMemo(() => {
    const field = payload?.[section === "tools" ? "tools" : conversationKey];
    const values = Array.isArray(field) ? field : field == null ? [] : [field];
    const counts = wire?.parts.find(
      (part) => part.key === (section === "tools" ? "tools" : conversationKey),
    )?.itemEstimatedTokens;
    return values.map((value, index) => {
      const data = record(value);
      const definition = data.function ? record(data.function) : data;
      const label =
        section === "tools" ? String(definition.name ?? data.type ?? "Tool") : labelFor(value);
      const text = section === "tools" ? json(value) : readable(value);
      const preview =
        section === "tools"
          ? String(definition.description ?? data.type ?? "Tool definition")
          : text;
      return {
        index,
        value,
        label,
        text,
        preview: preview.slice(0, 180).replace(/\s+/g, " "),
        search: (label + " " + text).toLowerCase(),
        tokens: counts?.[index],
      };
    });
  }, [payload, section, conversationKey, wire?.parts]);
  const filtered = useMemo(() => {
    const result = rows.filter((row) => row.search.includes(query.toLowerCase()));
    return result.sort((a, b) =>
      largest
        ? (b.tokens ?? -1) - (a.tokens ?? -1) || a.index - b.index
        : section === "tools"
          ? a.index - b.index
          : b.index - a.index,
    );
  }, [rows, query, largest, section]);
  const pages = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE));
  const currentPage = Math.min(page, pages - 1);
  const selectedRow = selected == null ? null : rows[selected];
  const listSection = section === "conversation" || section === "tools";
  const navigate = (next: string) => {
    setSection(next);
    setSelected(null);
    setQuery("");
    setPage(0);
    setRawItem(false);
    setInstructionSection(null);
  };
  return (
    <div
      className="flex h-full min-h-0 min-w-0 flex-col overflow-hidden"
      data-testid="model-context-inspector"
    >
      <header className="shrink-0 space-y-3 border-b border-og-border p-3">
        <div className="flex items-start justify-between gap-2">
          <div className="min-w-0">
            <h3 className="text-sm font-medium">Captured model request</h3>
            <p
              className="mt-1 text-og-2xs text-og-fg-subtle break-words"
              title={typeof payload?.model === "string" ? payload.model : undefined}
            >
              {typeof payload?.model === "string" ? modelDisplayName(payload.model) + " · " : ""}
              {snapshot ? new Date(snapshot.capturedAt).toLocaleTimeString() : "No capture yet"}
            </p>
          </div>
          <Button
            variant="ghost"
            size="icon-xs"
            aria-label="Refresh model context"
            disabled={loading}
            onClick={() => {
              loadNext.current = true;
              setSelected(null);
              setRefresh((n) => n + 1);
            }}
          >
            <RefreshCwIcon className="size-3.5" />
          </Button>
        </div>
        {pending ? (
          <Button
            size="xs"
            variant="outline"
            className="h-auto whitespace-normal"
            onClick={() => {
              currentCapture.current = pending.snapshot
                ? `${pending.attemptId}:${pending.snapshot.requestIndex}:${pending.snapshot.capturedAt}`
                : null;
              setResponse(pending);
              setPending(null);
              setSelected(null);
              setPage(0);
            }}
          >
            New request available · Load latest
          </Button>
        ) : null}
        {payload ? (
          <>
            <div className="flex flex-wrap gap-1" aria-label="Context sections">
              {(
                [
                  ["conversation", "Conversation", conversationKey],
                  ["instructions", "Instructions", "instructions"],
                  ["tools", "Tools", "tools"],
                ] as const
              ).map(([id, label, key]) => (
                <Button
                  key={id}
                  size="xs"
                  variant={section === id ? "secondary" : "ghost"}
                  aria-pressed={section === id}
                  onClick={() => navigate(id)}
                >
                  {label}
                  <span className="text-og-fg-subtle">
                    {partFor(key)?.estimatedTokens == null
                      ? ""
                      : "~" + partFor(key)!.estimatedTokens!.toLocaleString() + " tokens"}
                  </span>
                </Button>
              ))}
            </div>
            {listSection && !selectedRow ? (
              <>
                <Input
                  aria-label="Search captured context"
                  placeholder={
                    section === "tools"
                      ? "Search tool definitions…"
                      : "Search all captured messages…"
                  }
                  value={query}
                  onChange={(event) => {
                    setQuery(event.target.value);
                    setPage(0);
                  }}
                />
                <div className="flex flex-wrap items-center justify-between gap-2 text-og-2xs text-og-fg-subtle">
                  <span>
                    {filtered.length.toLocaleString()} {section === "tools" ? "tools" : "items"}
                    {query ? " matching" : " in this request"}
                  </span>
                  <Button
                    size="xs"
                    variant="ghost"
                    onClick={() => {
                      setLargest(!largest);
                      setPage(0);
                    }}
                  >
                    {largest
                      ? "Sort: Largest"
                      : section === "tools"
                        ? "Sort: Request order"
                        : "Sort: Newest"}
                  </Button>
                </div>
              </>
            ) : null}
          </>
        ) : null}
      </header>
      <ScrollArea
        key={section + ":" + selected + ":" + currentPage}
        className="min-h-0 min-w-0 flex-1 [&_[data-slot=scroll-area-viewport]>div]:!block"
      >
        <div className="min-w-0 p-3">
          {error ? (
            <p role="alert" className="text-xs text-og-status-waiting">
              Could not refresh context. <ErrorText>{error}</ErrorText>
            </p>
          ) : null}
          {loading && !snapshot ? (
            <p className="text-xs text-og-fg-subtle">Loading context…</p>
          ) : null}
          {!loading && !snapshot ? (
            <p className="text-xs text-og-fg-subtle">No model request captured yet.</p>
          ) : null}
          {snapshot && !payload ? (
            <>
              <p className="text-xs text-og-fg-subtle">
                {wire?.unavailableReason ??
                  "This older capture contains only instructions. The full request was not recorded."}
              </p>
              <ContextTextReader text={snapshot.instructions} />
            </>
          ) : null}
          {payload && listSection ? (
            selectedRow ? (
              <div className="space-y-4">
                <Button size="xs" variant="ghost" onClick={() => setSelected(null)}>
                  <ArrowLeftIcon className="size-3" />
                  Back to results
                </Button>
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <h4 className="text-sm font-medium break-words">
                    #{selectedRow.index + 1} · {selectedRow.label}
                  </h4>
                  <span className="text-xs text-og-fg-subtle">
                    {tokenLabel(selectedRow.tokens)}
                  </span>
                </div>
                <Button size="xs" variant="outline" onClick={() => setRawItem(!rawItem)}>
                  {rawItem ? "Read content" : "View item JSON"}
                </Button>
                <ContextTextReader
                  key={String(selected) + rawItem}
                  code={rawItem || section === "tools"}
                  initialQuery={
                    selectedRow.text.toLowerCase().includes(query.toLowerCase()) ? query : ""
                  }
                  text={rawItem ? json(selectedRow.value) : selectedRow.text}
                />
              </div>
            ) : (
              <div>
                {filtered.length === 0 ? (
                  <p className="py-4 text-xs text-og-fg-subtle">
                    {query
                      ? "No matching items. Try a different search."
                      : "No items in this request."}
                  </p>
                ) : null}
                {filtered
                  .slice(currentPage * PAGE_SIZE, (currentPage + 1) * PAGE_SIZE)
                  .map((row) => (
                    <button
                      key={row.index}
                      type="button"
                      data-context-row
                      className="group flex w-full min-w-0 items-center gap-3 border-b border-og-border py-3 text-left hover:bg-og-surface-2 focus-visible:outline focus-visible:outline-2"
                      onClick={() => {
                        setSelected(row.index);
                        setRawItem(false);
                      }}
                    >
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-baseline justify-between gap-x-2 gap-y-1">
                          <span className="min-w-0 truncate text-xs font-medium">
                            #{row.index + 1} · {row.label}
                          </span>
                          <span className="shrink-0 text-og-2xs text-og-fg-subtle">
                            {tokenLabel(row.tokens)}
                          </span>
                        </div>
                        <p className="mt-1 truncate text-xs text-og-fg-muted">
                          {row.preview || "Empty content"}
                        </p>
                      </div>
                      <ChevronRightIcon className="size-3 shrink-0 text-og-fg-subtle" />
                    </button>
                  ))}
              </div>
            )
          ) : null}
          {payload &&
          section === "instructions" &&
          sections.length > 0 &&
          instructionSection === null ? (
            <div data-testid="instruction-sections">
              <p className="pb-2 text-xs text-og-fg-muted">
                The instructions sent with this request, in order. Open a section to read it.
              </p>
              {[
                {
                  key: "__all",
                  title: "Full text",
                  text: readable(payload.instructions),
                  tokens: partFor("instructions")?.estimatedTokens ?? null,
                  depth: 0 as const,
                },
                ...sections,
              ].map((row) => (
                <button
                  key={row.key}
                  type="button"
                  data-instruction-section={row.key}
                  className={
                    "group flex w-full min-w-0 items-center gap-3 border-b border-og-border py-3 text-left hover:bg-og-surface-2 focus-visible:outline focus-visible:outline-2 " +
                    (row.depth === 1 ? "pl-4" : "")
                  }
                  onClick={() => setInstructionSection(row.key)}
                >
                  <span
                    className={
                      "min-w-0 flex-1 truncate text-xs " +
                      (row.depth === 1 ? "text-og-fg-muted" : "font-medium")
                    }
                  >
                    {row.title}
                  </span>
                  <span className="shrink-0 text-og-2xs text-og-fg-subtle">
                    {tokenLabel(row.tokens)}
                  </span>
                  <ChevronRightIcon className="size-3 shrink-0 text-og-fg-subtle" />
                </button>
              ))}
            </div>
          ) : null}
          {payload &&
          section === "instructions" &&
          (sections.length === 0 || instructionSection !== null) ? (
            <div className="space-y-4">
              {sections.length > 0 ? (
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <Button size="xs" variant="ghost" onClick={() => setInstructionSection(null)}>
                    <ArrowLeftIcon className="size-3" />
                    All sections
                  </Button>
                  <h4 className="text-sm font-medium break-words">
                    {openSection?.title ?? "Full text"}
                  </h4>
                </div>
              ) : null}
              <ContextTextReader
                key={"instructions:" + snapshot?.capturedAt + ":" + (instructionSection ?? "")}
                text={
                  openSection
                    ? openSection.text
                    : payload.instructions == null
                      ? "No separate instructions field. System and developer messages appear in Conversation."
                      : readable(payload.instructions)
                }
              />
            </div>
          ) : null}
          {payload && section === "raw" ? (
            <ContextTextReader code key={"request:" + snapshot?.capturedAt} text={wire!.body!} />
          ) : null}
        </div>
      </ScrollArea>
      {payload ? (
        <footer className="shrink-0 space-y-2 border-t border-og-border p-2">
          {listSection && !selectedRow && pages > 1 ? (
            <div className="flex flex-wrap items-center justify-between gap-1">
              <Button
                size="xs"
                variant="ghost"
                disabled={currentPage === 0}
                onClick={() => setPage(currentPage - 1)}
              >
                Previous
              </Button>
              <span className="text-og-2xs text-og-fg-subtle">
                {currentPage * PAGE_SIZE + 1}–
                {Math.min((currentPage + 1) * PAGE_SIZE, filtered.length)} of{" "}
                {filtered.length.toLocaleString()}
              </span>
              <Button
                size="xs"
                variant="ghost"
                disabled={currentPage === pages - 1}
                onClick={() => setPage(currentPage + 1)}
              >
                Next
              </Button>
            </div>
          ) : null}
          <div className="flex flex-wrap items-center justify-between gap-1">
            <span className="text-og-2xs text-og-fg-subtle">
              Captured request · tokens estimated
            </span>
            <Button variant="ghost" size="xs" onClick={() => navigate("raw")}>
              Request JSON
            </Button>
          </div>
        </footer>
      ) : null}
    </div>
  );
}
