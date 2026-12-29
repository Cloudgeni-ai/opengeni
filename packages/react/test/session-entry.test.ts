import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { build } from "vite";

const packageRoot = join(import.meta.dir, "..");
const sessionEntry = join(packageRoot, "src/session.ts");
function importSpecifiersOf(source: string): string[] {
  const specifiers: string[] = [];
  const pattern =
    /(?:import|export)\b[^;]*?[\s}*]from\s*["']([^"']+)["']|(?:^|\n)\s*import\s*["']([^"']+)["']/g;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(source)) !== null) {
    const specifier = match[1] ?? match[2];
    if (specifier) specifiers.push(specifier);
  }
  return specifiers;
}

function resolveRelative(specifier: string, fromFile: string): string | null {
  if (!specifier.startsWith(".")) return null;
  const base = resolve(dirname(fromFile), specifier);
  for (const candidate of [base, `${base}.ts`, `${base}.tsx`, join(base, "index.ts")]) {
    try {
      readFileSync(candidate, "utf8");
      return candidate;
    } catch {
      // Try the next supported source form.
    }
  }
  return null;
}

describe("session-only entry", () => {
  test("reaches only session React, SDK, and local source", () => {
    const visited = new Set<string>();
    const thirdParty = new Set<string>();
    const queue = [sessionEntry];

    while (queue.length > 0) {
      const file = queue.pop();
      if (!file || visited.has(file)) continue;
      visited.add(file);
      for (const specifier of importSpecifiersOf(readFileSync(file, "utf8"))) {
        const local = resolveRelative(specifier, file);
        if (local) queue.push(local);
        else thirdParty.add(specifier);
      }
    }

    expect(visited.has(join(packageRoot, "src/timeline/index.ts"))).toBe(false);
    expect(visited.has(join(packageRoot, "src/provider.tsx"))).toBe(false);
    expect(visited.has(join(packageRoot, "src/session-context.ts"))).toBe(true);
    expect([...visited].some((file) => file.includes("/src/components/"))).toBe(false);
    expect([...visited].some((file) => file.includes("/src/commands/"))).toBe(false);
    // Refusal copy and the controller's model labels/order are explicit pure
    // SDK leaves, not permission to import contracts/server/workbench barrels.
    expect([...thirdParty].sort()).toEqual([
      // Source links shown without hosted-search tracking: a dependency-free leaf.
      "@opengeni/contracts/citation-urls",
      // Claude citation tags shown as their text: a dependency-free contracts leaf.
      "@opengeni/contracts/claude-cite-tags",
      "@opengeni/contracts/claude-subscription-model-ids",
      // Whether a notice is a connection card's, so an open chat re-reads its
      // wait: a leaf whose only contracts import is type-only.
      "@opengeni/contracts/connection-card-notice",
      // The shared "Machine access needed" sentence for a refused machine move:
      // a dependency-free contracts leaf shared with the worker and server.
      "@opengeni/contracts/machine-access",
      // The MCP server question on a pending approval: a zod-free model leaf.
      "@opengeni/contracts/mcp-elicitation-model",
      // A quiet automation run's NO_REPLY answer stays out of the chat: a dependency-free leaf.
      "@opengeni/contracts/no-reply",
      // Web-search citation handles that name no page stay out of the chat: a dependency-free leaf.
      "@opengeni/contracts/provider-citation-handles",
      // The archive's stop reason, so an archive never reads as cancelled: a
      // dependency-free contracts leaf shared with the server.
      "@opengeni/contracts/session-history",
      // The capacity-wait reasons and codes a server records, so each reads in
      // the host's words: a dependency-free contracts leaf.
      "@opengeni/contracts/subscription-capacity-wait",
      // isRecord and errorMessage: a dependency-free contracts leaf, not a barrel.
      "@opengeni/contracts/values",
      "@opengeni/sdk",
      "@opengeni/sdk/allowance-refusal",
      "@opengeni/sdk/learning-refusal",
      "@opengeni/sdk/model-display",
      "@opengeni/sdk/model-picker-order",
      // The new-conversation controller imports only the voice model type.
      "@opengeni/sdk/realtime",
      // Unsent answers drop Other on a secret approval card: an id-only leaf.
      "@opengeni/sdk/secret-use-approval",
      // The timeline's task usage-limit stop: a zod-free refusal leaf.
      "@opengeni/sdk/session-usage-limits",
      // Timeline ordering shared with server-side conversation snapshots.
      "@opengeni/sdk/timeline-order",
      "react",
    ]);
    expect(visited.size).toBeGreaterThan(5);
  });

  test("builds from the public package subpath without the workbench graph", async () => {
    const transformed = new Set<string>();
    const result = await build({
      configFile: false,
      root: packageRoot,
      logLevel: "silent",
      plugins: [
        {
          name: "session-entry-closure",
          transform(_code, id) {
            transformed.add(id.split("?")[0] ?? id);
            return null;
          },
        },
      ],
      build: {
        write: false,
        minify: true,
        rollupOptions: {
          input: join(import.meta.dir, "fixtures/session-consumer.ts"),
          external: [
            "react",
            "react/jsx-runtime",
            "@opengeni/sdk",
            "@opengeni/sdk/allowance-refusal",
            "@opengeni/sdk/learning-refusal",
            "@opengeni/sdk/timeline-order",
          ],
        },
      },
    });

    if (Array.isArray(result) || !("output" in result)) {
      throw new Error("Expected a single completed Vite build output");
    }

    const reactSources = [...transformed].filter((id) => id.includes("/packages/react/src/"));
    expect(reactSources.some((id) => id.endsWith("/src/session.ts"))).toBe(true);
    expect(reactSources.some((id) => id.endsWith("/src/timeline/index.ts"))).toBe(false);
    expect(reactSources.some((id) => id.endsWith("/src/provider.tsx"))).toBe(false);
    expect(reactSources.some((id) => id.endsWith("/src/session-context.ts"))).toBe(true);
    expect(reactSources.some((id) => id.endsWith("/src/older-history.ts"))).toBe(true);
    expect(reactSources.some((id) => id.includes("/src/components/"))).toBe(false);
    expect(reactSources.some((id) => id.includes("/src/commands/"))).toBe(false);
    expect(reactSources.some((id) => id.includes("/src/realtime/"))).toBe(false);
    // Keep the session-only closure explicit: adding a source requires reviewing
    // whether it belongs to this provider-neutral public subpath.
    expect(reactSources.some((id) => id.endsWith("/src/conversation-timeline.ts"))).toBe(true);
    // Image presentation belongs to the renderer, not the readable projection.
    expect(reactSources.some((id) => id.endsWith("/src/timeline/presented-image.ts"))).toBe(false);
    // Vite transforms the optional resolver even when this fixture tree-shakes
    // its invocation; production browser tests verify its on-click chunk load.
    expect(reactSources.some((id) => id.endsWith("/src/hooks/latest-question.ts"))).toBe(true);
    expect(reactSources.some((id) => id.endsWith("/src/lib/error-message.ts"))).toBe(true);
    // Pure provider-recovery copy used by failure presentation; no React graph.
    expect(reactSources.some((id) => id.endsWith("/src/lib/provider-recovery.ts"))).toBe(true);
    // Pure compaction failure copy shared by the projection; no React graph.
    expect(reactSources.some((id) => id.endsWith("/src/timeline/compaction-copy.ts"))).toBe(true);
    expect(reactSources.some((id) => id.endsWith("/src/hooks/use-session-conversation.ts"))).toBe(
      true,
    );
    expect(reactSources.some((id) => id.endsWith("/src/hooks/use-new-conversation.ts"))).toBe(true);
    // Host-localizable copy: the dependency-free text runtime and its English defaults.
    expect(reactSources.some((id) => id.endsWith("/src/messages/runtime.tsx"))).toBe(true);
    expect(reactSources.some((id) => id.endsWith("/src/messages/en.ts"))).toBe(true);
    // The provider's context on its own, so lazy parts can read it without the catalog.
    expect(reactSources.some((id) => id.endsWith("/src/messages/context.ts"))).toBe(true);
    // Pure single-Send wording overrides for embedders; types only from the runtime.
    expect(reactSources.some((id) => id.endsWith("/src/messages/single-send.ts"))).toBe(true);
    // Shared reads: the model catalog store and the deployment config read.
    expect(reactSources.some((id) => id.endsWith("/src/hooks/shared-query.ts"))).toBe(true);
    expect(reactSources.some((id) => id.endsWith("/src/lib/client-config-read.ts"))).toBe(true);
    // Pure refused-save copy shared by the projection; no React graph.
    expect(reactSources.some((id) => id.endsWith("/src/timeline/learning-refusal-copy.ts"))).toBe(
      true,
    );
    // Retained conversation views for a reopen, on the shared-query store.
    expect(reactSources.some((id) => id.endsWith("/src/hooks/session-view-cache.ts"))).toBe(true);
    // Custom layouts mark an open conversation read through the shared hook and its pure model.
    expect(
      reactSources.some((id) => id.endsWith("/src/hooks/use-session-read-acknowledgement.ts")),
    ).toBe(true);
    expect(reactSources.some((id) => id.endsWith("/src/session-attention-model.ts"))).toBe(true);
    // Dependency-free turnless-output gap signal the live history shares with the terminal.
    expect(reactSources.some((id) => id.endsWith("/src/hooks/turnless-output-gaps.ts"))).toBe(true);
    // Exact reads of tool outputs a turn's step page delivered as previews.
    expect(reactSources.some((id) => id.endsWith("/src/hooks/tool-output-reads.ts"))).toBe(true);
    // The live stream's head read joins the conversation's fresh detail read.
    expect(reactSources.some((id) => id.endsWith("/src/lib/session-detail-read.ts"))).toBe(true);
    // Dependency-free wake detection: the live stream rejoins after a sleep.
    expect(reactSources.some((id) => id.endsWith("/src/hooks/page-wake.ts"))).toBe(true);
    // Why a message can't start: the pure admission model, its headless hook and the
    // provider-neutral machine read it uses to offer allowed machines.
    expect(reactSources.some((id) => id.endsWith("/src/session-admission-model.ts"))).toBe(true);
    expect(reactSources.some((id) => id.endsWith("/src/hooks/use-session-start.ts"))).toBe(true);
    expect(reactSources.some((id) => id.endsWith("/src/hooks/use-machines.ts"))).toBe(true);
    expect(reactSources.some((id) => id.endsWith("/src/hooks/shared-machines-list.ts"))).toBe(true);
    // Dependency-free unsent-answer store the pending-question read prunes.
    expect(reactSources.some((id) => id.endsWith("/src/human-input-draft-store.ts"))).toBe(true);
    // The startup row projection shared by the web app and embedded conversations.
    expect(reactSources.some((id) => id.endsWith("/src/lib/session-startup-timeline.tsx"))).toBe(
      true,
    );
    // The projection shows a `tool_invoke` call as the tool it ran, reading its
    // arguments with the pure tool-argument parser (tree-shaken to that read).
    expect(reactSources.some((id) => id.endsWith("/src/timeline/invoked-tool.ts"))).toBe(true);
    expect(reactSources.some((id) => id.endsWith("/src/timeline/parsers.ts"))).toBe(true);
    // The renderer-free transient-failure rules the composer uses to hold a
    // send calmly while Opengeni is updating.
    expect(reactSources.some((id) => id.endsWith("/src/lib/transient-retry.ts"))).toBe(true);
    // Pure rule for questions another agent answered: the projection folds them into work.
    expect(reactSources.some((id) => id.endsWith("/src/timeline/agent-work-human-input.ts"))).toBe(
      true,
    );
    // Up-arrow recall of the person's latest waiting prompt.
    expect(reactSources.some((id) => id.endsWith("/src/hooks/use-queued-prompt-recall.ts"))).toBe(
      true,
    );
    // The draft store asks the pure human-input rules which questions offer Other.
    expect(reactSources.some((id) => id.endsWith("/src/human-input-model.ts"))).toBe(true);
    // Pure startup-step titles: an unclassified turn failure is named by the
    // step it failed at ("Sandbox didn't start") instead of its recorded text.
    expect(
      reactSources.some((id) => id.endsWith("/src/timeline/platform-activity-presentation.ts")),
    ).toBe(true);
    // Pure region-restriction reason helper the model policy reads; types only.
    expect(reactSources.some((id) => id.endsWith("/src/inference-region.ts"))).toBe(true);
    // Pure parser for a question the person handed to the agent to decide.
    expect(reactSources.some((id) => id.endsWith("/src/human-input-delegation.ts"))).toBe(true);
    // Pure send-destination and run-control rules shared with the console and
    // native screens (a turn parked on a usage limit does not hold a Send).
    expect(reactSources.some((id) => id.endsWith("/src/session-status-model.ts"))).toBe(true);
    // Pause spans for a custom timeline, from its events and live control:
    // paused time is not work and a paused turn reads "Paused".
    expect(reactSources.some((id) => id.endsWith("/src/timeline/use-timeline-pauses.ts"))).toBe(
      true,
    );
    // The one way every surface shows an attached image from its stored file
    // (a restored draft, a queued message, another device).
    expect(reactSources.some((id) => id.endsWith("/src/stored-file-preview.ts"))).toBe(true);
    // Pure host wording for tool actions: history names a decided action the host's way.
    expect(reactSources.some((id) => id.endsWith("/src/tool-action-wording.ts"))).toBe(true);
    // Plain copy for a refused machine move, shared with the native machine card.
    expect(reactSources.some((id) => id.endsWith("/src/machine-swap-copy.ts"))).toBe(true);
    // The new-chat controller resolves its model-level fallback without a renderer.
    expect(reactSources.some((id) => id.endsWith("/src/model-levels.ts"))).toBe(true);
    // The event projection reads the host's flag from a leaf React context, not the workbench.
    expect(reactSources.some((id) => id.endsWith("/src/lib/purchase-presentation.tsx"))).toBe(true);
    expect(reactSources.some((id) => id.includes("/src/app/"))).toBe(false);
    // One reuse window for reads mounting moments apart (a constant, no imports).
    expect(reactSources.some((id) => id.endsWith("/src/lib/mount-read-reuse.ts"))).toBe(true);
    // The one relative-time rule the compact timeline stamps share (pure, no React).
    expect(reactSources.some((id) => id.endsWith("/src/ui/time-format.ts"))).toBe(true);
    // Pure host wording for subscription and capacity failures, from their codes.
    expect(reactSources.some((id) => id.endsWith("/src/lib/subscription-failure-text.ts"))).toBe(
      true,
    );
    // Pasted texts still uploading when their chat closes, kept for its return.
    expect(reactSources.some((id) => id.endsWith("/src/hooks/pastes-left-uploading.ts"))).toBe(
      true,
    );
    // Stop shows "stopping" until the run is seen to end (React only, no imports).
    expect(reactSources.some((id) => id.endsWith("/src/hooks/use-settling-stop.ts"))).toBe(true);
    // The headless Steer action and its queue membership rules, without the views.
    expect(reactSources.some((id) => id.endsWith("/src/hooks/use-steer-all-queued.ts"))).toBe(true);
    expect(reactSources.some((id) => id.endsWith("/src/queued-turns.ts"))).toBe(true);
    expect(reactSources.some((id) => id.endsWith("/src/queue-presentation-model.ts"))).toBe(false);
    // Pure reader for a tool refused for a missing verified card (no imports).
    expect(reactSources.some((id) => id.endsWith("/src/timeline/card-required.ts"))).toBe(true);
    // The send host components in a conversation call (a context, no other imports).
    expect(reactSources.some((id) => id.endsWith("/src/lib/conversation-send.ts"))).toBe(true);
    // The host's error formatter (a context, no other imports) and the generic
    // error copy read from the message catalog (the SDK's description, no React).
    expect(reactSources.some((id) => id.endsWith("/src/lib/error-message-context.ts"))).toBe(true);
    expect(reactSources.some((id) => id.endsWith("/src/lib/error-message-text.ts"))).toBe(true);
    // Images that failed while their server was unreachable load again (React only).
    expect(reactSources.some((id) => id.endsWith("/src/lib/image-load-recovery.ts"))).toBe(true);
    // The ids of rows drawn for a message just sent here (a type-only import).
    expect(reactSources.some((id) => id.endsWith("/src/timeline/own-send.ts"))).toBe(true);
    // Pure wording for an update the chat could not take in, shared with native (types only).
    expect(reactSources.some((id) => id.endsWith("/src/timeline/refused-update-copy.ts"))).toBe(
      true,
    );
    // Clock times in notices and failure texts (a formatter, a type-only import).
    expect(reactSources.some((id) => id.endsWith("/src/lib/clock-time.ts"))).toBe(true);
    // The message catalog's texts for decision cards (no imports).
    expect(reactSources.some((id) => id.endsWith("/src/messages/en/decision-cards.ts"))).toBe(true);
    // A posted card is a line in the chat: its pure projection, and the link the
    // host gives it to the person's inbox (React only, no other imports).
    expect(
      reactSources.some((id) => id.endsWith("/src/timeline/projection/decision-cards.ts")),
    ).toBe(true);
    expect(reactSources.some((id) => id.endsWith("/src/timeline/decision-card-link.ts"))).toBe(
      true,
    );
    // The rule and words for an answer that came too late.
    expect(reactSources.some((id) => id.endsWith("/src/answer-not-used.ts"))).toBe(true);
    // Saving a draft edit as the page goes away (an event listener).
    expect(reactSources.some((id) => id.endsWith("/src/lib/page-leave.ts"))).toBe(true);
    // Page listeners that detach after a native host removed its document (no imports).
    expect(reactSources.some((id) => id.endsWith("/src/lib/page-listener.ts"))).toBe(true);
    // A chat's subscription accounts, read and chosen through the session's
    // endpoints, for the phone's model sheet (SDK types and shared hook plumbing).
    expect(reactSources.some((id) => id.endsWith("/src/hooks/use-codex-accounts.ts"))).toBe(true);
    expect(reactSources.some((id) => id.endsWith("/src/hooks/use-session-model-account.ts"))).toBe(
      true,
    );
    // An approval's times in the device's own time zone (a formatter, type-only imports).
    expect(reactSources.some((id) => id.endsWith("/src/tool-review-local-times.ts"))).toBe(true);
    expect(reactSources.length).toBe(157);

    const chunks = result.output.filter((item) => item.type === "chunk");
    expect(chunks).toHaveLength(1);
    expect(chunks[0]?.code.length ?? Number.POSITIVE_INFINITY).toBeLessThan(100_000);
    const text = chunks.map((chunk) => chunk.code).join("\n");

    expect(text).not.toContain("@uiw/react-codemirror");
    expect(text).not.toContain("@xterm/");
    expect(text).not.toContain("@novnc/novnc");
    expect(text).not.toContain("@pierre/diffs");
  });
});
