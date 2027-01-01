import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import tailwindcss from "@tailwindcss/vite";
import { tanstackRouter } from "@tanstack/router-plugin/vite";
import viteReact from "@vitejs/plugin-react";
import { defineConfig } from "vite";
import { compactProtectedIndexHtml } from "./vite-index-html";
import { bootRecoveryPlugin } from "./vite-boot-recovery";
import { chunkEvaluationOrderPlugin } from "./vite-chunk-evaluation-order";
import { eagerGraphPlugin } from "./vite-eager-graph";
import { preloadLinkLookupPlugin } from "./vite-preload-link-lookup";
import { reactNativeTextPlugin } from "./vite-react-native-text";
import { safeReactHmrPlugin } from "./vite-safe-react-hmr";

const dirname = path.dirname(fileURLToPath(import.meta.url));
const canonicalIndexFilename = path.resolve(dirname, "index.html");
const browserExtensionArchive = path.resolve(
  dirname,
  "../browser-extension/dist/opengeni-browser-extension.tar",
);
const allowedHosts = process.env.OPENGENI_WEB_ALLOWED_HOSTS?.split(",")
  .map((host) => host.trim())
  .filter(Boolean);
const lucideIconFile = /lucide-react[\\/]dist[\\/]esm[\\/]icons[\\/]/;
// Icons the sign-in page draws that a chat group also names: in that group
// they would make sign-in load the chat's code, so they stay in the icon leaf.
const signInIconFile =
  /lucide-react[\\/]dist[\\/]esm[\\/]icons[\\/](?:message-square-text|gauge)\.mjs$/;
// The patterns of the other code-splitting groups, filled in below the config.
const explicitGroupTests: RegExp[] = [];
/** An icon no other group names (those stay where their group pins them), or a sign-in icon. */
function unpinnedIcon(id: string): boolean {
  if (!lucideIconFile.test(id)) return false;
  return signInIconFile.test(id) || !explicitGroupTests.some((test) => test.test(id));
}
const config = defineConfig({
  build: {
    // The canonical post-build budget below computes gzip sizes for the exact
    // initial/session graphs and every chunk. Avoid Vite recomputing compressed
    // sizes for hundreds of lazy syntax assets before that bounded gate runs.
    reportCompressedSize: false,
    // Vite's default 500 kB raw threshold misclassifies deliberately lazy
    // syntax/WASM assets. The post-build budget gate measures the recursive
    // initial graph and every chunk by gzip size; 800 kB remains a hard raw cap.
    chunkSizeWarningLimit: 800,
    manifest: true,
    rolldownOptions: {
      output: {
        codeSplitting: {
          groups: [
            {
              // Icons are tiny and nearly every page draws some. Left to the
              // entry-aware groups below, each icon follows its importers, so
              // the sign-in page's icons land in subgroups the session group
              // merges into chat-only chunks, and signing out loaded the whole
              // chat. One icon leaf keeps the other icons out of those merges
              // and removes dozens of tiny requests. It takes only icons no
              // other group names, so explicit pins keep theirs at any
              // priority (payment-identity-glyphs keeps billing glyphs off a
              // direct chat; session-shared-primitives keeps the composer's).
              name: "lucide-icons",
              test: unpinnedIcon,
              includeDependenciesRecursively: false,
              priority: 21,
            },
            {
              // Pure contract tables startup reads at module load: Site sign-in
              // parses hostnames, and the contracts index builds tool-name,
              // analytics and recording schemas from them. Keep them in one
              // leaf so they never share an entry-aware subgroup with
              // session-only code or with modules that import the index.
              name: "startup-contract-tables",
              test: /packages[\\/]contracts[\\/]src[\\/](?:site-publishing|product-analytics|recordings)\.tsx?$/,
              includeDependenciesRecursively: false,
              priority: 22,
            },
            {
              // OpenGeniProvider's session context is session-only. Startup reads
              // small helpers from the same entry-aware subgroup, so keep the
              // provider in a leaf that stays behind the session routes.
              name: "session-context",
              test: /packages[\\/]react[\\/]src[\\/]session-context\.tsx?$/,
              includeDependenciesRecursively: false,
              priority: 22,
            },
            {
              // The chat and chat-list routes remember the last open chat, and
              // the workspace shell the page Settings was opened from, with
              // these small helpers. Entry-aware grouping otherwise folds them
              // into a chunk with the settings search index, which a direct
              // chat load then downloads for nothing.
              name: "last-session-memory",
              test: /(?:apps[\\/]web[\\/]src[\\/]lib[\\/]settings-return|packages[\\/]react[\\/]src[\\/]app[\\/]lib[\\/](?:last-session-memory|reading-place))\.tsx?$/,
              includeDependenciesRecursively: false,
              priority: 22,
            },
            {
              // The shared subscription account display: the chat header's
              // account menu and the Models settings rows both draw it. Its
              // file sits beside the settings-only models pages, so without
              // this leaf it joins settings-pages and a chat load fetches the
              // whole management surface through the account menu.
              name: "subscription-account-display",
              test: /packages[\\/]react[\\/]src[\\/]app[\\/](?:components[\\/]models[\\/]subscription-usage|lib[\\/]subscription-accounts)\.tsx$/,
              includeDependenciesRecursively: false,
              priority: 22,
            },
            {
              // Startup's permission, organization and account-email helpers
              // read these small pure modules. Entry-aware grouping can fold
              // them into the app-context chunk, which imports the API chunk
              // that in turn imports startup, a load-time cycle. Keep them in
              // a leaf.
              name: "startup-access-helpers",
              test: /packages[\\/](?:contracts[\\/]src[\\/](?:personal-integration-setup|passkey-only-account)|react[\\/]src[\\/]organization-model)\.tsx?$/,
              includeDependenciesRecursively: false,
              priority: 22,
            },
            {
              // The chat route reads chat-list display helpers. The chat
              // beside a Site also reaches the command actions, so entry-aware
              // grouping folds both into one chunk and a direct chat load
              // downloads the actions for nothing. Keep the helpers in a leaf.
              name: "session-list-model",
              test: /packages[\\/]react[\\/]src[\\/]session-list-model\.tsx?$/,
              includeDependenciesRecursively: false,
              priority: 22,
            },
            {
              // Console pages read which pane has focus, but not the chat
              // actions entry-aware grouping can fold the same helper into.
              name: "pane-targets",
              test: /packages[\\/]react[\\/]src[\\/]app[\\/]lib[\\/]pane-(?:targets|scoped-store)\.tsx?$/,
              includeDependenciesRecursively: false,
              priority: 22,
            },
            {
              // The meeting recorder mounts at startup and entry-aware
              // grouping can fold the icon button in with it, so sign-in loads
              // a button it never draws. Keep the button and its tooltip apart.
              name: "icon-button",
              test: /packages[\\/]react[\\/]src[\\/]ui[\\/](?:icon-button|tooltip)\.tsx$/,
              includeDependenciesRecursively: false,
              priority: 22,
            },
            {
              // The chat route lists the workspace's machines. Settings,
              // schedules and the chat beside a Site read the same hooks, so
              // entry-aware grouping can fold them in with the meeting
              // settings, and a direct chat load then downloads the meeting
              // and management UI for nothing. Keep the hooks in a leaf.
              name: "workspace-machines-list",
              test: /packages[\\/]react[\\/]src[\\/](?:app[\\/]lib[\\/]use-workspace-machines|hooks[\\/]shared-machines-list)\.tsx?$/,
              includeDependenciesRecursively: false,
              priority: 22,
            },
            {
              // Relative times, disabled-control reasons and section variants
              // are shared by settings, sign-in methods and the session
              // retention control, never by the first page. The web host's
              // entry-aware merge otherwise folds them into a chunk startup
              // needs for the organization model, so keep them in a leaf.
              name: "row-detail-primitives",
              test: /packages[\\/]react[\\/]src[\\/]ui[\\/](?:relative-time|time-format|disabled-reason|section-variant)\.tsx?$/,
              includeDependenciesRecursively: false,
              priority: 22,
            },
            {
              // Pure hash primitives for secret generation, TOTP and editable
              // artifact digests. Keep them in a leaf chunk so entry-aware
              // merging cannot fold them into chunks the session route loads.
              name: "noble-hashes",
              test: /[\\/]@noble[\\/]hashes[\\/]/,
              includeDependenciesRecursively: false,
              priority: 22,
            },
            {
              // Markdown syntax-tree helpers build their node tests with
              // `convert` at module load (for example mdast's phrasing test).
              // The markdown renderer and its lazy math plugins share them,
              // so keep the dependency-free predicate builder in a leaf chunk
              // that never sits in a cycle with the chunks that call it.
              name: "unist-util-is",
              test: /[\\/]unist-util-is[\\/]/,
              includeDependenciesRecursively: false,
              priority: 22,
            },
            {
              // The TOTP parser the answer form uses for secret questions
              // pulls in hashing; the lazy sub-session request card would
              // otherwise fold it into a chunk the entry loads.
              name: "secret-totp",
              test: /packages[\\/]contracts[\\/]src[\\/]secret-totp\.ts$/,
              includeDependenciesRecursively: false,
              priority: 22,
            },
            {
              // Workspace configs read shared provider metadata at module load.
              // Keep this pure data outside mutually importing settings routes.
              name: "model-provider-metadata",
              test: /(?:apps[\\/]web[\\/]src|packages[\\/]react[\\/]src[\\/]app)[\\/]components[\\/]models[\\/]provider-metadata\.tsx?$/,
              includeDependenciesRecursively: false,
              priority: 22,
            },
            {
              // Session status badges read this presentation table at module
              // load. It is pure data; keep it in a leaf chunk so entry-aware
              // merging cannot place it behind a reciprocal session chunk.
              name: "session-status-model",
              test: /packages[\\/]react[\\/]src[\\/]session-status-model\.tsx?$/,
              includeDependenciesRecursively: false,
              priority: 22,
            },
            {
              // The usage meter and limit notice spread these default words
              // into their own defaults at module load. They are dependency-
              // free; keep them in a leaf chunk so the session chunks that
              // import each other cannot run those defaults first.
              name: "usage-allowance-copy",
              test: /packages[\\/]react[\\/]src[\\/]usage[\\/]allowance-copy\.tsx?$/,
              includeDependenciesRecursively: false,
              priority: 22,
            },
            {
              // The desktop app's capture chain is shared by the app shell's
              // chat handler and the meeting recorder's lazy listener. Keep it
              // in a leaf chunk so the listener, which loads only inside the
              // desktop app, doesn't list the session chunk and its graph
              // among the recorder's preloads.
              name: "desktop-app-shots",
              test: /packages[\\/]react[\\/]src[\\/]lib[\\/]desktop-app-shots\.ts$/,
              includeDependenciesRecursively: false,
              priority: 22,
            },
            {
              // Session routes register optional peers during module evaluation.
              // Their callbacks are assigned from state objects, not hoisted
              // declarations. Keep this dependency-free state in a leaf chunk
              // so entry-aware merging cannot put it behind the registering
              // route in a circular shared chunk. The terminal/editor/desktop
              // entry points re-export components and must stay outside it.
              name: "workbench-peer-state",
              test: /packages[\\/]react[\\/]src[\\/]lib[\\/]workbench-peers\.tsx?$/,
              includeDependenciesRecursively: false,
              priority: 22,
            },
            {
              // Registration runs when lazy routes evaluate. Keep the loader's
              // state and registration entry point together, outside route
              // chunks that can import one another before state initializes.
              name: "pierre-diffs-loader",
              test: /packages[\\/]react[\\/]src[\\/](?:diffs\.tsx?|lib[\\/]pierre-diffs-loader\.tsx?)$/,
              includeDependenciesRecursively: false,
              priority: 22,
            },
            {
              // Questions and command controls mount only when their session
              // surface is active. Keep their implementations behind those
              // lazy imports instead of recursively merging them into chat.
              // The question form's choice rows and secret field go with it:
              // left to grouping they land in a chunk every new chat loads.
              name: "session-conditional-panels",
              test: /(?:packages[\\/]react[\\/]src[\\/](?:components[\\/](?:human-input-(?:form|surface)|choice-row|secret-question-field|session-commands(?:-panel)?)\.tsx|hooks[\\/]use-session-background-commands\.tsx?)$|packages[\\/]react[\\/]src[\\/]app[\\/]components[\\/]session[\\/]commands\.tsx$)/,
              includeDependenciesRecursively: false,
              priority: 21,
            },
            {
              // The playground is a lazy page around the packaged embedded chat.
              // Only modules nothing else in the app imports belong here (the
              // app's rail has its own session list; the provider, the
              // workspace sessions hook and the approval surface stay with the
              // eager workspace shell). Public conversation state hooks stay
              // outside this presentation chunk so headless consumers never
              // load the embedded view and its conditional panels.
              // Left floating, these presentation modules merge into the
              // shared chunks every workspace and direct session loads.
              name: "embedded-chat",
              test: /(?:(?:apps[\\/]web[\\/]src|packages[\\/]react[\\/]src[\\/]app)[\\/](?:components[\\/]playground[\\/][\w-]+\.(?:tsx?|css)|routes[\\/]playground\.tsx)|packages[\\/]react[\\/]src[\\/](?:lib[\\/]host-theme\.tsx?|components[\\/](?:open-geni-chat|new-conversation|session-conversation|session-list|session-proxy-scope)\.tsx))$/,
              includeDependenciesRecursively: false,
              priority: 21,
            },
            {
              // Account setup is interaction-driven. Do not let shared icons
              // co-locate these forms/controllers with the eager session graph.
              name: "connect-setup",
              test: /(?:packages[\\/]react[\\/]styles[\\/]connect\.css$|packages[\\/]react[\\/]src[\\/](?:connect(?:-accounts|-chooser|-panel|-setup)|hooks[\\/]use-connect|device-authorization|identity-link-accounts|identity-link-consent)\.tsx?$|packages[\\/]connect[\\/]src[\\/](?:index|device|authorization|poll)\.tsx?$|(?:apps[\\/]web[\\/]src|packages[\\/]react[\\/]src[\\/]app)[\\/](?:components[\\/]capabilities[\\/]native-connect-setup|routes[\\/]identity-link)\.tsx$)/,
              includeDependenciesRecursively: false,
              priority: 21,
            },
            {
              // Inspector changes must not pull account-management forms into
              // the direct-session graph through entry-aware chunk merging.
              name: "model-connection-settings",
              test: /(?:components[\\/](?:codex-source-settings|model-connection-section|subscription-account-row|subscription-connect-action|subscription-device-code-panel)\.tsx$|lucide-react[\\/]dist[\\/]esm[\\/]icons[\\/](?:route|ticket-check)\.mjs$)/,
              includeDependenciesRecursively: false,
              priority: 20,
            },
            {
              // Zod, Permission, the shared contract primitives and the pure
              // Skill receipt schemas initialize before the contracts barrel and
              // organization-access read them. Keep these leaves outside shared
              // app chunks that import their consumers back; otherwise eager
              // Permission.options, SkillWriteReceipt or primitive reads can run
              // before initialization. The primitives depend only on Zod, and
              // both this group and startup-contract-tables import them, so they
              // must live here rather than in a shared app chunk.
              // Co-locating them avoids an extra initial graph request too.
              // Every schema here calls the dependency-free defineSchema leaf
              // while loading, so it lives here too; left to automatic
              // splitting it can land in a shared app chunk that imports this
              // group back, and these schemas would then read it too early.
              name: "zod-runtime",
              test: /(?:(?:node_modules|\.bun)[\\/]zod(?:@|[\\/])|packages[\\/]contracts[\\/]src[\\/](?:define-schema|permissions|primitives|skills)\.tsx?$)/,
              includeDependenciesRecursively: false,
              priority: 22,
            },
            {
              // Keep context and its virtual reader in the lazy debug inspector.
              name: "context-inspector",
              test: /(?:components[\\/]session[\\/](?:model-context-inspector|context-text-reader)\.tsx$|@tanstack[\\+/]virtual-core|@tanstack[\\+/]react-virtual)/,
              includeDependenciesRecursively: false,
              priority: 20,
            },
            {
              // Workspace forms, provider marks, and administration links are
              // shared route primitives. They must not pull the settings
              // implementation into the workspace shell or direct sessions.
              // Preserve each primitive's consumers: a session-used Dialog must
              // not carry the workspace-only administration boundary or lazy
              // feedback Textarea into every direct session. Coalesce only the
              // tiny shared form chunks, not the whole mixed-consumer group.
              name: "workspace-form-primitives",
              test: /(?:(?:apps[\\/]web[\\/]src|packages[\\/]react[\\/]src[\\/]app)[\\/]components|packages[\\/]react[\\/]src)[\\/](?:ui[\\/](?:dialog|confirm-dialog|skeleton|textarea)|brand-mark|chatgpt-mark|settings[\\/]organization-workspace-administration)\.tsx$/,
              includeDependenciesRecursively: false,
              entriesAware: true,
              entriesAwareMergeThreshold: 4 * 1024,
              priority: 20,
            },
            {
              // The searchable picker mounts this overlay only when opened.
              // Keep Popover itself lazy; shared Radix scopes stay in ui-runtime.
              name: "model-picker-popover",
              test: /@radix-ui[\\/+]react-popover(?:@|[\\/])/,
              includeDependenciesRecursively: false,
              priority: 16,
            },
            {
              // Select, Switch, and ToggleGroup back design-system controls used
              // only by lazy management pages. Keep them out of ui-runtime, which
              // is part of startup; shared Popper/scope modules stay there.
              name: "management-radix-controls",
              test: /(?:node_modules|\.bun)[\\/]@radix-ui(?:\+|[\\/])react-(?:select|switch|toggle|toggle-group)(?:@|[\\/])/,
              includeDependenciesRecursively: false,
              priority: 16,
            },
            {
              // mobile-plus calls lazyComposerPanel at module scope. Keep this
              // eager helper out of reciprocal entry-aware session chunks;
              // optional panel bodies stay behind their dynamic imports.
              name: "composer-menu-runtime",
              test: /(?:packages[\\/]react[\\/]src[\\/]app[\\/]components|packages[\\/]react[\\/]src)[\\/]ui[\\/]composer-menu\.tsx$/,
              includeDependenciesRecursively: false,
              priority: 16,
            },
            {
              // Keep Radix, Lucide's eager icon factory, and the two class-name
              // helpers (web `cn` and @opengeni/react `cn` with clsx and
              // tailwind-merge) in one UI runtime. entriesAware route merging
              // can otherwise split Popper scopes, place an icon and its
              // factory across a circular chunk, or fold a tiny universally
              // shared helper into a route-only chunk and drag that route's
              // code into the initial graph. Composer menu factories are also
              // called while lazy routes evaluate; keep their React bindings
              // and preload registry outside those mutually importing chunks.
              // Button and Input (with cva and
              // the three icons Button states use) are startup code too; the
              // lazy settings shell as one more consumer otherwise splits
              // them into an extra startup request.
              // The before-paint scrollbar probe is also startup code. Leaving
              // that shared leaf to session grouping makes its main.tsx import
              // pull the session workbench and lazy dependencies into startup.
              name: "ui-runtime",
              test: /(?:(?:node_modules|\.bun)[\\/](?:@radix-ui(?:\+|\/)|radix-ui(?:@|\/)|clsx(?:@|\/)|tailwind-merge(?:@|\/)|class-variance-authority(?:@|\/))|packages[\\/]react[\\/]src[\\/]app[\\/]lib[\\/]utils\.tsx?$|(?:packages[\\/]react[\\/]src[\\/]app[\\/]components|packages[\\/]react[\\/]src)[\\/]ui[\\/](?:button|composer-menu|input)\.tsx$|lucide-react[\\/]dist[\\/]esm[\\/]icons[\\/](?:check|chevron-right|loader-circle)\.mjs$|packages[\\/]react[\\/]src[\\/]lib[\\/](?:cn|scrollbars)\.tsx?$|[\\/]lucide-react[\\/]dist[\\/]esm[\\/](?:(?:createLucideIcon|Icon|context|defaultAttributes)\.mjs|shared[\\/]))/,
              priority: 15,
            },
            {
              // These tiny, always-loaded navigation and status primitives are
              // one app-shell unit. Keeping them together avoids an extra
              // request without pulling any route implementation into startup.
              // Lucide's legacy BarChart3 export currently resolves to the
              // chart-column module; pin both stems so the Insights glyph never
              // falls into a circular workspace-management route chunk.
              // The Personal badge and scope trigger are shared rail UI, not
              // settings-only code; keep them out of the management chunk.
              // Search intent is shared by App's eager search validator and
              // lazy rail/conversation surfaces. Keep it here so recursive
              // session grouping cannot pull the workbench into startup.
              // App parses organization settings sections and the settings,
              // models, knowledge, access, Enable, automation and API-key search params
              // at startup. Keep those parsers here instead of a separate startup
              // request.
              name: "app-shell",
              test: /(?:(?:apps[\\/]web[\\/]src|packages[\\/]react[\\/]src[\\/]app)[\\/](?:lib[\\/](?:routes|workspace-management-location|identity-link-continuation|session-search-route|organization-admin|organization-route|models-route|knowledge-route|access-route|api-keys-route|developer-route|enable-route|automation-return|return-to)\.tsx?)|packages[\\/]react[\\/]src[\\/]ui[\\/](?:empty-state|meta-chip|status-dot|scope-switcher-trigger)\.tsx|lucide-react[\\/]dist[\\/]esm[\\/]icons[\\/](?:arrow-left|bar-chart-3|bot|box|boxes|chart-column|chevron-down|chevron-left|circle-alert|database|key-round|laptop|plug|settings-2|shield-alert|shield-check|sparkles|users|x)\.mjs)$/,
              includeDependenciesRecursively: true,
              priority: 4,
            },
            {
              // The router is startup code that every route reads through a
              // few hooks. Entry-aware splitting otherwise scatters it over
              // four or five startup requests by whichever lazy routes use
              // which hook; keep it one runtime like React itself.
              name: "router-runtime",
              test: /(?:node_modules|\.bun)[\\/](?:@tanstack[\\/](?:react-router|router-core|history|store|react-store)|use-sync-external-store)[\\/]/,
              includeDependenciesRecursively: false,
              priority: 15,
            },
            {
              // The app context, its startup helpers and the shared load-error
              // state are always loaded. Entry-aware splitting otherwise cuts
              // this one startup unit into several requests along whichever
              // lazy routes happen to import part of it (a new import of the
              // error helpers or a toast was enough to add a startup file).
              // The icons are the ones the load-error state and toasts draw.
              // Session creation resolves the agent's capabilities, so their
              // helpers are startup code too. The appearance engine and its
              // settings shape apply the person's look before anything renders.
              // App sets how app links open at startup while the chats and
              // apps that read it load lazily, so that small store is startup
              // code too, not part of the session workbench. The insights search
              // keys are read by the app's routes at startup and by the lazy
              // settings rail; left to grouping they land beside the settings tabs.
              name: "startup-context",
              test: /(?:packages[\\/]react[\\/]src[\\/](?:ui[\\/](?:api-error\.tsx|error-reference\.ts|error-text\.tsx)|hooks[\\/]shared-query\.ts|appearance-theme\.ts|lib[\\/](?:stock-color-tokens|app-links)\.ts)$|packages[\\/]contracts[\\/]src[\\/](?:appearance-settings|keyboard-shortcut-settings)\.ts$|(?:apps[\\/]web[\\/]src|packages[\\/]react[\\/]src[\\/]app)[\\/](?:app-context\.tsx|components[\\/](?:common|secure-context-warning|sign-in-callback-notice|ui[\\/]sonner)\.tsx|lib[\\/](?:actions[\\/]platform|agent-capabilities|app-host|app-surfaces|console-text|navigation|analytics-consent|analytics-login|api-error|appearance|bootstrap-error|bootstrap-read|custom-shortcuts-context|github-installation-unlink|insights-search-keys|keyboard-shortcuts-account|managed-auth-form|managed-auth-transition|managed-self-context|model-access|org|organization-invitation-continuation|permissions|personal-github-authority|personal-security-context|session-context|session-create|session-creation-handoff|session-pins|shared-query|single-flight|toast|ui-events|use-capability-tool-defaults|workspace-deletion|workspace-navigation-preference|workspace-scope-context|workspace-transition|workspaces)\.tsx?)|(?:node_modules|\.bun)[\\/]sonner(?:@|[\\/]).*|lucide-react[\\/]dist[\\/]esm[\\/]icons[\\/](?:copy|info|lock|octagon-x|refresh-cw)\.mjs)$/,
              includeDependenciesRecursively: false,
              priority: 5,
            },
            {
              // Isolate list title helpers so older-server fallbacks can load
              // them without promoting the shared chat route graph to startup.
              name: "session-list-titles",
              test: /packages[\\/]contracts[\\/]src[\\/](?:session-titles|session-list-entries)\.tsx?$/,
            },
            {
              // Session creation at startup and the app state both read the
              // session tool helpers. Left to entry-aware grouping they can
              // join the app-state chunk, which the startup context then
              // imports back: a chunk cycle whose reads can run too early.
              name: "session-tool-helpers",
              test: /packages[\\/](?:react[\\/]src[\\/]app[\\/]lib[\\/]session-tools|contracts[\\/]src[\\/]github-repository)\.tsx?$/,
              includeDependenciesRecursively: false,
              priority: 5,
            },
            {
              // The SDK's error and wire-type runtime, and the attribution and
              // analytics helpers beside them, load at startup for every route.
              // Entry-aware splitting otherwise cuts this one unit in two as
              // soon as a lazy route imports only part of it (an extra startup
              // request for a few kilobytes). Vite's preload helper joins them
              // for the same reason.
              // Boot and App also read the connect-return, Secrets and composer
              // search parsers. Coalesce these small eager leaves here without
              // recursively pulling their lazy route consumers into startup.
              // The before-paint scrollbar entry is eager too; its shared probe
              // remains in the higher-priority ui-runtime group.
              name: "startup-sdk-runtime",
              test: /(?:packages[\\/]sdk[\\/]src[\\/](?:errors|types|retained-artifacts|interaction(?:[\\/][a-z-]+)?|model-display)\.tsx?|packages[\\/]contracts[\\/]src[\\/](?:browser-storage|model-display)\.tsx?|packages[\\/]react[\\/]src[\\/](?:scrollbars|lib[\\/]scrollbars)\.tsx?|(?:apps[\\/]web[\\/]src|packages[\\/]react[\\/]src[\\/]app)[\\/]lib[\\/](?:signup-attribution|analytics-observer|integration-connect-return|secrets-route|composer-launch)\.tsx?|vite[\\/]preload-helper\.js)$/,
              includeDependenciesRecursively: false,
              priority: 5,
            },
            {
              // The hierarchy rail is substantial and belongs to the lazy
              // workspace shell. Keep the component itself route-only: a
              // recursive entry-aware group can merge it into the direct
              // session graph when an unrelated lazy route becomes smaller.
              // Its shared helpers remain available for normal consumer-aware
              // splitting without pulling the full rail implementation in.
              name: "session-rail",
              test: /(?:apps[\\/]web[\\/]src|packages[\\/]react[\\/]src[\\/]app)[\\/]components[\\/]rail[\\/](?:session-list(?:[\\/][\w-]+)?|switcher-block|workspace-switcher|workspace-name-dialog)\.tsx?$/,
              includeDependenciesRecursively: false,
              priority: 3,
            },
            {
              // These artifact kind glyphs are drawn by conversation cards on a
              // direct session load and by the lazy editor. Left to entry-aware
              // grouping they land in the editor chunk, and one icon import drags
              // the whole editor into the direct session graph.
              name: "artifact-glyphs",
              test: /lucide-react[\\/]dist[\\/]esm[\\/]icons[\\/](?:file|image|panels-top-left)\.mjs$/,
              includeDependenciesRecursively: false,
              priority: 3,
            },
            {
              // The workspace rail and the appearance menu read these icons while
              // their modules load. Once the session route shared them too
              // (app-shots), entry-aware grouping put them in the large shared
              // session chunk, which sits in an import cycle with those routes.
              // A leaf chunk keeps them initialized first.
              name: "workspace-load-glyphs",
              test: /lucide-react[\\/]dist[\\/]esm[\\/]icons[\\/](?:brain-circuit|monitor|server-cog)\.mjs$/,
              includeDependenciesRecursively: false,
              priority: 3,
            },
            {
              // A direct session load shows these icons (tool icons and the
              // new-chat starters), and lazy pages use them too. Left to
              // entry-aware grouping they can share a chunk with the recordings
              // model and the meeting helpers, which pulls that lazy code into
              // every direct session load.
              name: "starter-glyphs",
              test: /lucide-react[\\/]dist[\\/]esm[\\/]icons[\\/](?:blocks|code|graduation-cap)\.mjs$/,
              includeDependenciesRecursively: false,
              priority: 3,
            },
            {
              // The session page shows these icons, and so does the default-machine
              // settings row. Left to entry-aware grouping they share a chunk with
              // that row, which pulls the settings and model pages into every
              // direct session load.
              name: "visibility-glyphs",
              test: /lucide-react[\\/]dist[\\/]esm[\\/]icons[\\/](?:eye|eye-off)\.mjs$/,
              includeDependenciesRecursively: false,
              priority: 3,
            },
            {
              // The question glyph a direct session load shows (questions and
              // MCP requests in the timeline) is also used by the command menu.
              // Left to entry-aware grouping it lands beside the lazy command
              // actions, which a direct session load then downloads for nothing.
              name: "question-glyph",
              test: /lucide-react[\\/]dist[\\/]esm[\\/]icons[\\/]message-circle-question-mark\.mjs$/,
              includeDependenciesRecursively: false,
              priority: 3,
            },
            {
              // A direct session load reads these small session helpers, and so
              // do the settings pages. Left to entry-aware grouping they can
              // share a chunk with the recordings model, the command-menu
              // actions or the meeting settings (and through them the
              // management UI primitives), which pulls that lazy code into
              // every direct session load.
              name: "session-read-helpers",
              test: /(?:packages[\\/]react[\\/]src[\\/](?:lib[\\/]client-config-read|timeline[\\/]tool-details|session-list-model|app[\\/]lib[\\/]session-capabilities|ui[\\/]tooltip)\.tsx?|lucide-react[\\/]dist[\\/]esm[\\/]icons[\\/]lock-keyhole\.mjs)$/,
              includeDependenciesRecursively: false,
              priority: 3,
            },
            {
              // A few tiny primitives are shared by the initial composer and
              // the active-session route. Pin that boundary so entry-aware
              // merging cannot use a small helper to pull the full session
              // workbench into startup. Glyphs and label helpers that the
              // Console and the settings pages use too belong in
              // barrel-shared-helpers below.
              // The dollar-input parser is shared by the chat's usage-limit
              // editor and the lazy budget pages; keep it here so the session
              // graph never loads the usage-allowances chunk.
              // The chat page sends the keyboard actions' events and focuses the
              // new-chat composer; both leaves are shared with the lazy command
              // menu, so keep them here instead of beside the action registry.
              // The keyboard action provider also requests composer focus and
              // reads the rail context, so those leaves stay here rather than
              // in the lazy action chunk.
              name: "session-shared-primitives",
              test: /(?:(?:apps[\\/]web[\\/]src|packages[\\/]react[\\/]src[\\/]app)[\\/]lib[\\/](?:use-workspace-rigs|dollars|machine-selectability|create-composer-focus|session-focus|pane-targets|conversation-find-event|session-ui-features|actions[\\/]events)\.tsx?|packages[\\/]react[\\/]src[\\/]app[\\/]components[\\/]rail[\\/]rail-context\.tsx|packages[\\/]react[\\/]src[\\/]model-policy\.ts|packages[\\/]contracts[\\/]src[\\/]model-picker-order\.ts|packages[\\/]react[\\/]src[\\/](?:hooks[\\/]use-(?:machines|rigs)|workstream-control-event|session-admission-model|machine-swap-copy)\.tsx?)$/,
              includeDependenciesRecursively: false,
              priority: 16,
            },
            {
              // Skill frontmatter parsing pulls in the YAML parser (about
              // 100 KB). Only Skill and app pages call it, but the contracts
              // index reaches it, so entry-aware grouping put it (and YAML)
              // beside always-loaded list helpers and every first load
              // downloaded the parser.
              // The Console agent file helpers (YAML export) load on demand
              // and join the parser here.
              name: "skill-frontmatter",
              test: /(?:(?:node_modules|\.bun)[\\/]yaml(?:@|[\\/])|packages[\\/]contracts[\\/]src[\\/]skill-metadata\.tsx?$|apps[\\/]web[\\/]src[\\/]lib[\\/]organization-agent-files\.ts$)/,
              includeDependenciesRecursively: false,
              priority: 23,
            },
            {
              // The app-package reader and upgrade plan (packages, saved
              // states, who data is for): only the Apps page and app menus
              // use it. Beside the Skill frontmatter parser, which a new chat
              // loads, every new chat downloaded it too.
              name: "app-package-reader",
              test: /packages[\\/]contracts[\\/]src[\\/]app-package\.tsx?$/,
              includeDependenciesRecursively: false,
              priority: 23,
            },
            {
              // The API-key status label: the Console's API keys page reads it
              // and nothing else of the settings pages. Inside settings-pages
              // it made that page download every Models and settings page.
              name: "api-key-status",
              test: /apps[\\/]web[\\/]src[\\/]lib[\\/]api-key-status\.ts$/,
              includeDependenciesRecursively: false,
              priority: 21,
            },
            {
              // Small modules Console pages share with the chat and the
              // settings pages: the Members page lays out with ModelsFormPage
              // and the agent editor names payers with payerShortLabel (both
              // in models-ui), and the Usage page listens for credit balance
              // changes. Inside settings-pages, or in the chat chunks
              // entry-aware merging put them in, each made its Console page
              // download that code (up to 3 MB).
              name: "console-shared-leaves",
              test: /packages[\\/]react[\\/]src[\\/]app[\\/]components[\\/]models[\\/](?:models-ui|model-settings-placeholder)\.tsx$/,
              includeDependenciesRecursively: false,
              priority: 21,
            },
            {
              // Page tabs: the Console's agent and usage pages and the settings
              // pages both draw them. Left to entry-aware merging they shared a
              // chunk with settings code, which those Console pages then
              // downloaded for nothing.
              name: "page-tabs",
              test: /packages[\\/]react[\\/]src[\\/]ui[\\/]line-tabs\.tsx$/,
              includeDependenciesRecursively: false,
              priority: 21,
            },
            {
              // The workspace's default machine: the new-chat page reads it, and
              // so do the settings pages. Left to entry-aware merging it shared
              // a chunk with the settings tabs, keyboard shortcuts and
              // dictation words, which a new chat then downloaded for nothing.
              name: "workspace-default-machine",
              test: /packages[\\/]react[\\/]src[\\/]app[\\/]lib[\\/]workspace-default-machine\.tsx$/,
              includeDependenciesRecursively: false,
              priority: 21,
            },
            {
              // Credit balance events: the chat and the Usage page both listen.
              // Kept apart from the models UI so the chat doesn't load it.
              name: "credit-balance-events",
              test: /packages[\\/]react[\\/]src[\\/]app[\\/]lib[\\/]credit-balance-events\.tsx$/,
              includeDependenciesRecursively: false,
              priority: 21,
            },
            {
              // Add a card: the chat's row, failed-turn banner and dialog,
              // all loaded on demand, and the Console's Billing page offer
              // it. Left to entry-aware grouping the button sat in a chat
              // chunk, and the Console pages downloaded the chat (about
              // 3 MB). A leaf of its own keeps the button, and the card glyph
              // it draws, off a chat opened directly.
              name: "add-card",
              test: /packages[\\/]react[\\/]src[\\/]app[\\/]components[\\/](?:add-card-button|card-verification-row)\.tsx$/,
              includeDependenciesRecursively: false,
              priority: 21,
            },
            {
              // Model marks: the chat's composer and timeline draw them, and so
              // does the Console's Usage page (which models credits cover).
              // Left to the session group they sat in a chat chunk, and the
              // Usage and Members pages downloaded the chat (about 1.5 MB).
              name: "model-marks",
              test: /packages[\\/]react[\\/]src[\\/](?:app[\\/]components[\\/]model-identity\.tsx|components[\\/](?:model-mark|claude-mark|cursor-mark|gemini-mark|grok-mark)\.tsx|model-mark-paths\.ts)$/,
              includeDependenciesRecursively: false,
              priority: 21,
            },
            {
              // The rail surface: the Console shell and the chat rail draw it.
              // Left to entry-aware merging it shared a chunk with the command
              // menu's keycaps, which pulled the shortcut chords and chat
              // directory onto every Console page.
              name: "rail-surface",
              test: /packages[\\/]react[\\/]src[\\/]app[\\/]components[\\/]rail[\\/]rail-surface\.tsx$/,
              includeDependenciesRecursively: false,
              priority: 21,
            },
            {
              // The embedded conversation's hooks and the new-chat model level
              // picker: new chats, embedded chats and Console tests use them,
              // a chat opened directly does not. Entry-aware merging folds
              // them into the direct chat's chunk whenever an unrelated lazy
              // import shifts its subgroups (GK round 21: the Console's
              // on-demand YAML helpers added 72 KB to every direct chat), so
              // they keep a leaf of their own.
              name: "conversation-hooks",
              test: /packages[\\/]react[\\/]src[\\/](?:hooks[\\/]use-(?:session-control|available-models|client-config-flags|session-conversation|foreground-visibility|session-read-acknowledgement|realtime-voice-models|new-conversation)\.ts|model-levels\.ts|components[\\/](?:model-level-picker\.tsx|conversation-render-boundary\.tsx|saved-tool-reviews\.ts|conversation-capability-connect\.tsx|this-computer[\\/](?:browser-device\.ts|this-computer-card\.tsx)))$/,
              includeDependenciesRecursively: false,
              priority: 21,
            },
            {
              // Small SDK and contract helpers that the package barrels reach.
              // The Console imports the barrels but none of the chat; left to
              // the session group's entry-aware merging these leaves join the
              // chat's chunks, and a Console page then downloads the whole chat
              // (3.6 MB of code it never imports).
              // The glyphs and label helpers that chats, the Console and the
              // settings pages all use belong here too: beside the chat's model
              // policy, rail context and machine hooks they made every Console
              // page download those for an icon, and chunks of their own would
              // each cost a direct chat another request.
              // CalendarClock and the mobile menu are chat glyphs that
              // management UI also draws; here, neither side's chunk can carry
              // them to the other. The usage-limit gauge is drawn by the
              // conversation's refusal row and by the lazy usage pages, the list
              // sort arrows by chats and the lazy conversation cards.
              // The composer's voice-input switch shares the SDK transcription
              // helper with the lazy settings page; here the settings merge
              // cannot fold it in beside payment and identity glyphs and make
              // that chunk a direct-session dependency.
              name: "barrel-shared-helpers",
              test: /(?:packages[\\/]sdk[\\/]src[\\/](?:terminal|desktop|message-links|connected-machine-output|prepared-mcp-setup|tool-display-metadata|mcp-output|transcription)|packages[\\/]contracts[\\/]src[\\/](?:tool-review-(?:presentation|times)|mcp-elicitation-model|session-titles|session-final-reply)|packages[\\/]react[\\/]src[\\/](?:session-agents-model|app[\\/]lib[\\/]format))\.tsx?$|(?:node_modules|\.bun)[\\/]entities(?:@|[\\/])|lucide-react[\\/]dist[\\/]esm[\\/]icons[\\/](?:archive|archive-restore|arrow-down|arrow-up|building-2|calendar-clock|chevron-up|circle-user-round|command|gauge|git-branch|git-fork|inbox|keyboard|link|mail-open|menu|message-circle-question-mark|message-square-text|mic|panel-left|panel-right|pin|pin-off|plus|rotate-ccw|rotate-ccw-clock|rotate-cw|save|server|square|text-search|zap|zap-off)\.mjs$/,
              includeDependenciesRecursively: false,
              priority: 16,
            },
            {
              // The recording client: the chat's dictation (eager on a direct
              // chat) and the lazy meeting recorder both use it, and the app's
              // Start recording action reaches it too. Left to entry-aware
              // merging it shares a chunk with the lazy action registry, which
              // a direct chat load then downloads for nothing.
              name: "recording-client",
              test: /packages[\\/]sdk[\\/]src[\\/](?:recording-live|recording-owner|recordings(?:[\\/][a-z-]+)?)\.tsx?$/,
              includeDependenciesRecursively: false,
              priority: 20,
            },
            {
              // Payment and organization-identity glyphs are lazy-only, but
              // CreditCard also appears in new-chat and credit prompts, and
              // both it and ExternalLink in a chat's payment card. Keep these
              // leaves separate from settings implementations so those
              // consumers do not load management pages. Explicit grouping also
              // prevents entry-aware merging with eager shared session glyphs.
              name: "payment-identity-glyphs",
              test: /lucide-react[\\/]dist[\\/]esm[\\/]icons[\\/](?:credit-card|external-link|fingerprint-pattern)\.mjs$/,
              includeDependenciesRecursively: false,
              priority: 20,
            },
            {
              // Keep settings-only implementations in one explicit lazy unit.
              // Recursive consumer-aware grouping can otherwise pair one
              // shared primitive with these routes and make the complete
              // management surface reachable from an active session. The shared
              // settings drawer and runtime controls belong behind this boundary too.
              // The default Sandbox environment row (workspace General only)
              // draws the settings RowSelect; left to entry-aware merging it
              // lands in a chunk the workspace route imports and pulls this
              // whole surface into a sessions load.
              // The sandbox image row (Workspace settings only) draws the
              // settings Select. Left to entry-aware merging it joined a chunk
              // shared with the session route, so every direct chat load
              // fetched the management UI primitives chunk through it.
              name: "workspace-management-surfaces",
              test: /(?:apps[\\/]web[\\/]src|packages[\\/]react[\\/]src[\\/]app)[\\/](?:components[\\/](?:ai-gateway-connection(?:[\\/][\w-]+)?|codex-connection|default-session-model|model-access-policy|supergrok-connection|supergrok-device-poll|transcription-settings|video-generation-settings|workspace-capability-defaults|workspace-developer-settings|workspace-sandbox-image-row)\.(?:ts|tsx)|components[\\/]settings[\\/](?:(?:workspace-settings-shell|settings-sidebar|settings-rail|default-sandbox-environment-row|default-machine-row)\.tsx|organization-settings-pages\.tsx?)|routes[\\/](?:workspace-members-section\.tsx|workspace-settings\.tsx))$/,
              includeDependenciesRecursively: false,
              priority: 20,
            },
            {
              // The workspace paused banner (rail and settings) and the React
              // provider (workspace routes). Pinned so the settings-only pages
              // pinned above can't reshuffle them into a direct session load.
              name: "workspace-chrome",
              test: /(?:(?:apps[\\/]web[\\/]src|packages[\\/]react[\\/]src[\\/]app)[\\/](?:components[\\/]rail[\\/]workspace-paused-banner\.tsx|lib[\\/]workspace-timer\.tsx?)|packages[\\/]react[\\/]src[\\/]provider\.tsx)$/,
              includeDependenciesRecursively: false,
              priority: 20,
            },
            {
              // The composer's "+" menu primitives are called at module scope
              // (lazyComposerPanel) by pickers on the composer and session
              // graphs. Keep them in a leaf chunk (React, icons and class
              // helpers only) so no chunk cycle can evaluate a caller first.
              name: "composer-menu-primitives",
              test: /(?:packages[\\/]react[\\/]src[\\/]app[\\/]components|packages[\\/]react[\\/]src)[\\/]ui[\\/](?:composer-menu\.tsx|menu-styles\.tsx?)$/,
              includeDependenciesRecursively: false,
              priority: 21,
            },
            {
              // The dropdown menu is used by many lazy pages and the session
              // header, but not by startup. Left to entry-aware merging it can
              // share a chunk with a startup helper (model display), so every
              // page would load it and, through it, the menu primitives.
              name: "dropdown-menu",
              test: /packages[\\/]react[\\/]src[\\/]ui[\\/]dropdown-menu\.tsx$/,
              includeDependenciesRecursively: false,
              priority: 21,
            },
            {
              // The shortcut key caps read the chord table, which shares a
              // chunk with the command actions. Left to entry-aware merging
              // they can join a chunk every settings page loads, and Members
              // or Usage then downloads those actions for nothing.
              name: "keycaps",
              test: /packages[\\/]react[\\/]src[\\/]app[\\/]components[\\/]command-menu[\\/]keycaps\.tsx$/,
              includeDependenciesRecursively: false,
              priority: 21,
            },
            {
              // Meeting defaults are a Workspace settings section. Their theme
              // wrapper reaches the embedded chat chunk, so if entry-aware
              // merging folds them into a chunk a direct session loads (the
              // sidebar row cache), the session waits on the optional
              // conversation panels.
              name: "meeting-settings",
              test: /(?:apps[\\/]web[\\/]src[\\/]components[\\/]meetings[\\/]meeting-defaults-section|packages[\\/]react[\\/]src[\\/]meetings[\\/]meeting-settings)\.tsx$/,
              includeDependenciesRecursively: false,
              priority: 21,
            },
            {
              // The meetings theme wrapper reads the host theme, which lives
              // in the embedded chat chunk. Left to entry-aware merging it can
              // join the shared Switch chunk a direct session loads, and the
              // session then downloads the embedded chat for nothing.
              name: "meetings-overlay-scope",
              test: /packages[\\/]react[\\/]src[\\/]meetings[\\/]overlay-scope\.tsx$/,
              includeDependenciesRecursively: false,
              priority: 21,
            },
            {
              // The window bar (with the actions provider behind it) serves
              // settings and full pages, not a direct session. Left to
              // entry-aware merging it can join the small chunk a direct
              // session loads for the rig hooks, together with the settings
              // search, so the session would download the command actions
              // graph unused.
              name: "window-bar",
              test: /packages[\\/]react[\\/]src[\\/]app[\\/](?:components[\\/]window-bar|lib[\\/]window-bar-row)\.tsx$/,
              includeDependenciesRecursively: false,
              priority: 21,
            },
            {
              // Budget pages, Workspace settings > Usage and the member slider
              // (with its Radix primitive, used nowhere else; it must not join
              // the shared UI runtime). Only reached from lazy settings routes.
              name: "usage-allowances",
              test: /(?:(?:apps[\\/]web[\\/]src|packages[\\/]react[\\/]src[\\/]app)[\\/](?:components[\\/]usage[\\/](?!usage-entry\.)[\w-]+\.tsx?|lib[\\/]usage-allowances\.tsx?)|packages[\\/]react[\\/]src[\\/]components[\\/]usage-member-list\.tsx|@radix-ui(?:\+|[\\/])react-slider(?:@|[\\/]).*)$/,
              includeDependenciesRecursively: false,
              priority: 20,
            },
            {
              // Model, API-key, and managed-access settings pages plus the shared
              // settings frame are reached only from lazy settings routes. Pin
              // them so entry-aware merging cannot co-locate one of them with a
              // session-used helper and make the management surface reachable
              // from a direct session load. The default sandbox environment row is
              // settings-only too; left to entry-aware grouping it can share a
              // chunk with the workspace paused banner and pull this chunk (via
              // its RowSelect) into a direct workspace load. Connection access renders a Models
              // form page, so it lives here, not in model-connection-settings,
              // whose shared icons the eager workspace graph imports.
              // Workspace meeting defaults (the settings section and the shared
              // meeting settings view it renders) appear only on the settings
              // page, but entry-aware merging can fold them into a chunk direct
              // sessions load; the view then drags the management primitives and
              // the Meetings hooks into every chat.
              // Organization provider connections and Codex subscriptions are imported by the Models
              // pages above and by the lazy organization Models section; outside
              // this group they land in the section's chunk and form a cycle
              // (settings-pages <-> organization-models-section) that leaves
              // React undefined when the section evaluates.
              // Organization API-key setup is dynamically imported by Developer
              // settings. Pin its implementation here too so shared dependencies
              // cannot merge it into the direct-session graph.
              // The shared organization access form eagerly combines workspace
              // permission groups. Keep its helper and fields with those groups
              // so the lazy agent consent route cannot read uninitialized data
              // across a settings-pages/organization-access-fields chunk cycle.
              name: "settings-pages",
              test: /(?:(?:apps[\\/]web[\\/]src|packages[\\/]react[\\/]src[\\/]app)[\\/](?:components[\\/](?:connection-access-settings|meetings[\\/]meeting-defaults-section|organization-api-keys-section|organization-codex-subscriptions|organization-model-provider-connection|organization-access[\\/]organization-access-fields|models[\\/][\w-]+(?:[\\/][\w-]+)?|settings[\\/](?:agent-activity|default-sandbox-environment-row|row-select|settings-frame))\.tsx|routes[\\/](?:workspace-api-keys|workspace-managed-access)\.tsx|lib[\\/](?:api-key-presets|organization-access)\.tsx?)|packages[\\/]react[\\/]src[\\/]meetings[\\/]meeting-settings\.tsx)$/,
              includeDependenciesRecursively: false,
              priority: 20,
            },
            {
              // Who has access, role pickers and revision history: only
              // management pages draw them. The chat loads the primitives group
              // below for its form controls, so these stay out of it.
              name: "management-access-ui",
              test: /(?:(?:(?:apps[\\/]web[\\/]src|packages[\\/]react[\\/]src[\\/]app)[\\/]components|packages[\\/]react[\\/]src)[\\/]ui[\\/](?:access-list|revision-history|role-select)\.tsx)$/,
              includeDependenciesRecursively: false,
              priority: 19,
            },
            {
              // Settings page frames, their navigation, secret fields and
              // destructive confirmations: no chat draws these either.
              name: "management-page-ui",
              test: /(?:(?:(?:apps[\\/]web[\\/]src|packages[\\/]react[\\/]src[\\/]app)[\\/]components|packages[\\/]react[\\/]src)[\\/]ui[\\/](?:content-layout|destructive-confirm|disclosure|flush-form-page|secret-field|settings-nav)\.tsx)$/,
              includeDependenciesRecursively: false,
              priority: 19,
            },
            {
              // Design-system primitives used only by settings and other lazy
              // management routes. Keep them in one lazy unit so entry-aware
              // merging cannot fold them into chunks a direct session imports.
              // Diff/revision history imports ErrorMessage; leaving either
              // unpinned co-locates it with shared session glyphs and drags this
              // entire group plus management Radix controls into sessions.
              // Relative time, setting rows, switches and disabled reasons are
              // rendered by the session retention control, so they stay out of
              // this group; pinning them here loads the whole group with chats.
              name: "management-ui-primitives",
              test: /(?:(?:(?:apps[\\/]web[\\/]src|packages[\\/]react[\\/]src[\\/]app)[\\/]components|packages[\\/]react[\\/]src)[\\/]ui[\\/](?:choice-cards|collapsible|copy-field|detail-page|detail-sheet|diff-view|error-message|field|form-dialog|list-row|page-actions|page-header|retry-button|section|segmented-control|select|select-menu|sheet|status-badge|usage-meter)\.tsx|packages[\\/]react[\\/]src[\\/]lib[\\/]retry-state\.tsx)$/,
              includeDependenciesRecursively: false,
              priority: 19,
            },
            {
              // The Agent learning editor is reached only from lazy surfaces:
              // the schedules route, learning administration, and the mobile
              // composer's on-demand learning sheet. Entry-aware settings
              // grouping otherwise folds it into a shared chunk that a direct
              // session load imports, so pin it to its own lazy unit.
              name: "agent-learning-settings",
              test: /packages[\\/]react[\\/]src[\\/]app[\\/]components[\\/]knowledge[\\/]agent-learning-settings\.tsx$/,
              includeDependenciesRecursively: false,
              priority: 20,
            },
            {
              // The list toolbar (search and filters) is used by lazy list
              // pages only. Entry-aware merging can fold it into the small
              // in-app-click chunk that Console confirm dialogs load, so a
              // Console page opened directly downloads it for nothing.
              name: "list-toolbar",
              test: /packages[\\/]react[\\/]src[\\/]ui[\\/]toolbar\.tsx$/,
              includeDependenciesRecursively: false,
              priority: 20,
            },
            {
              // The Meetings hooks load only with the lazy recorder host and
              // the Meetings pages. Entry-aware merging otherwise folds them
              // into the shared chunk that carries the session page's media
              // icons, so a direct session downloads them. The SDK recordings
              // client stays out of this group: composer dictation uses it as
              // soon as a session opens, so it belongs to the session graph.
              name: "recordings",
              test: /packages[\\/]react[\\/]src[\\/](?:recordings|hooks[\\/]use-recordings)\.ts$/,
              includeDependenciesRecursively: false,
              priority: 20,
            },
            {
              // The meetings model and the on-screen meeting signal are read by
              // the Meetings pages, the lazy command-menu actions and dictation
              // settings, never by a direct session load. Entry-aware merging
              // otherwise folds them in beside the session's archive helpers, so
              // a direct session downloads them for nothing.
              name: "meetings-model",
              // meeting-languages too: left to grouping it can land beside
              // eager sandbox-target helpers and drag this chunk into a direct
              // session load.
              test: /packages[\\/]react[\\/]src[\\/](?:recordings-model|meetings[\\/](?:meeting-on-screen|meeting-languages))\.tsx?$/,
              includeDependenciesRecursively: false,
              priority: 20,
            },
            {
              // The session workbench is the primary interactive route. Keep
              // its static graph route-aware, but coalesce tiny shared groups
              // so a cold navigation does not fan out into dozens of requests.
              // Merging subgroups pulls the chat's code into chunks the
              // new-chat page needs, so that page downloads the chat early.
              // An 8 KiB threshold avoided that but split a direct chat into
              // ~40 requests and made it slower on slow links; at 512 KiB the
              // early chat code also makes opening a chat from the list
              // faster. The eager graph check below gates the first loads.
              name: "session",
              test: /packages[\\/]react[\\/]src[\\/]app[\\/]routes[\\/]session\.tsx$/,
              includeDependenciesRecursively: true,
              entriesAware: true,
              entriesAwareMergeThreshold: 512 * 1024,
              priority: 2,
            },
            {
              // Workspace member administration is opened only from the lazy
              // settings route. Keep its sizeable roster and permission editor
              // graph behind that second boundary so it cannot be folded into
              // startup or a direct session load through shared UI primitives.
              // At 28 KiB the developer-settings graph folds lazy Site HTTP and
              // crypto helpers into direct sessions. Keep the merge below that
              // boundary while coalescing genuinely shared member primitives.
              // The web host's root providers (src/context.tsx) join the group:
              // they share those primitives with the shared app state, and
              // without them the merge leaves eager pages loading code they
              // never import.
              name: "workspace-members",
              test: /(?:src[\\/]routes[\\/]workspace-members-section|apps[\\/]web[\\/]src[\\/]context)\.tsx$/,
              includeDependenciesRecursively: true,
              entriesAware: true,
              entriesAwareMergeThreshold: 24 * 1024,
              priority: 4,
            },
            {
              // The settings hub owns several substantial management surfaces.
              // Keep their static graph behind that route so settings-only
              // controls cannot densify an initial or direct-session load. The
              // isolated account-auth route adds another entry-aware boundary;
              // 28 KiB is the highest merge threshold that keeps settings-only
              // sources out of the direct-session graph on Bun 1.4 Linux/x64.
              name: "workspace-settings",
              test: /src[\\/]routes[\\/]workspace-settings\.tsx$/,
              includeDependenciesRecursively: true,
              entriesAware: true,
              entriesAwareMergeThreshold: 28 * 1024,
              priority: 3,
            },
            {
              // Keep the three Office editors, sync stack, Worker bootstrap,
              // and modality runtimes behind their one direct route. Like the
              // session group, entriesAware preserves genuinely shared shell
              // code without folding route-only dependencies into startup.
              // Do not merge entry-aware subgroups: any merge threshold folds
              // small modules a chat needs (artifact catalog, artifact client,
              // shared icons) into the editor subgroup, so every chat would
              // download the editors.
              name: "editable-artifact",
              test: /src[\\/]routes[\\/]editable-artifact\.tsx$/,
              includeDependenciesRecursively: true,
              entriesAware: true,
              entriesAwareMergeThreshold: 0,
              priority: 3,
            },
            {
              // Route simplification can otherwise make entry-aware merging
              // attach the large Office command/query schemas to the live
              // session graph. Keep these editor-only contracts behind the
              // editable-artifact routes that consume them.
              name: "editable-artifact-contracts",
              test: /packages[\\/]contracts[\\/]src[\\/](?:document-artifact-(?:commands|query)|presentation-artifact-(?:commands(?:[\\/][a-z-]+)?|query)|spreadsheet-artifact-(?:commands|date|query)|editable-artifact-(?:binary|causal-frontier|codec-registry|committed-transaction|live|serialized-commit|versions)|editable-artifacts)\.tsx?$/,
              includeDependenciesRecursively: false,
              priority: 5,
            },
            {
              // The provider logos and connect list are shared by the Models
              // pages and the post-signup model step. Pin them apart from
              // settings-pages so onboarding never loads the settings surface.
              name: "provider-connect-list",
              test: /(?:apps[\\/]web[\\/]src|packages[\\/]react[\\/]src[\\/]app)[\\/]components[\\/]models[\\/]provider-(?:mark|connect-list)\.tsx$/,
              includeDependenciesRecursively: false,
              priority: 21,
            },
            {
              // Keep customer model setup in its own lazy feature boundary.
              name: "customer-model-setup",
              test: /(?:apps[\\/]web[\\/]src|packages[\\/]react[\\/]src[\\/]app)[\\/]components[\\/]direct-model-provider-connection\.tsx$/,
              includeDependenciesRecursively: false,
              priority: 20,
            },
            {
              // Skills administration is lazy workspace governance. Pinning
              // its schema prevents a small Agent Knowledge route from
              // re-bucketing that schema into every direct session load.
              name: "preference-registry-contracts",
              test: /packages[\\/]contracts[\\/]src[\\/]preference-registry\.tsx?$/,
              includeDependenciesRecursively: false,
              priority: 5,
            },
            {
              // The contracts index re-exports its domain modules, whose
              // schemas read each other while loading. Keep them in one chunk:
              // split by route, they land in chunks that import each other and
              // some schemas run before the ones they read. The small
              // vocabularies beside them would otherwise be a request each.
              // Workspace settings read the recording settings that way too.
              name: "contracts-index",
              test: /packages[\\/]contracts[\\/]src[\\/](?:index|machine-access|recordings|session-activity|session-topology-primitives|workspace-busy-send|(?!(?:agent-config|presentation-artifact-commands)[\\/])[a-z-]+[\\/][a-z-]+)\.ts$/,
              includeDependenciesRecursively: false,
              priority: 5,
            },
            {
              // Site manifests, tool catalogs and key presets are small leaves
              // that several lazy routes read at module load. Merged into one
              // route's chunk, they make the other routes import that route.
              name: "site-manifest-contracts",
              test: /packages[\\/]contracts[\\/]src[\\/](?:site-data|site-sql|artifacts|tool-catalog|api-key-presets)\.ts$/,
              includeDependenciesRecursively: false,
              priority: 5,
            },
            {
              // The contracts index builds its session and scheduled-task
              // schemas from these at load time. Entry-aware merging can fold
              // them into a chunk with SDK read helpers that import the index,
              // a cycle in which the index may read them before they exist.
              name: "agent-config-contracts",
              test: /packages[\\/]contracts[\\/]src[\\/](?:agent-config[\\/][a-z-]+|reasoning-effort|vaults)\.tsx?$/,
              includeDependenciesRecursively: false,
              priority: 5,
            },
            {
              // Site HTTP paths are read only by the Site view and published
              // frames. Entry-aware merging can fold them in with the Site
              // tool consent provider the web host's root providers mount, so
              // every first load downloads them. Keep them in a leaf.
              name: "site-http-contracts",
              test: /packages[\\/]contracts[\\/]src[\\/]site-(?:session-http|operations)\.tsx?$/,
              includeDependenciesRecursively: false,
              priority: 5,
            },
            {
              // Keep schema parsing from being folded into a larger shared
              // startup chunk when a lazy route changes its import boundary.
              name: "schema-runtime",
              test: /(?:node_modules|\.bun)[\\/]zod(?:@|[\\/])/,
              includeDependenciesRecursively: false,
              priority: 4,
            },
          ],
        },
      },
    },
  },
  server: {
    // Loopback unless the local stack deliberately opts in to its network
    // (`OPENGENI_DEV_BIND_HOST=0.0.0.0`, written to .env.runtime by `bun run dev`).
    host: process.env.OPENGENI_DEV_BIND_HOST === "0.0.0.0" ? "0.0.0.0" : "127.0.0.1",
    port: 3000,
    // OAuth providers return to the public web origin. Match production's /v1
    // ingress routing so these callbacks reach the API instead of the SPA.
    proxy: {
      "/v1": {
        target:
          process.env.VITE_API_BASE_URL ||
          `http://127.0.0.1:${process.env.OPENGENI_API_PORT || 8000}`,
      },
    },
    ...(allowedHosts?.length ? { allowedHosts } : {}),
  },
  preview: {
    port: 3000,
    ...(allowedHosts?.length ? { allowedHosts } : {}),
  },
  resolve: {
    alias: {
      "@": path.resolve(dirname, "src"),
    },
    dedupe: ["react", "react-dom", "radix-ui"],
  },
  plugins: [
    tanstackRouter({ target: "react", enableRouteGeneration: false }),
    viteReact(),
    tailwindcss(),
    safeReactHmrPlugin(),
    // A page whose code fails to download reloads once, then says so.
    bootRecoveryPlugin(),
    preloadLinkLookupPlugin(),
    // Every page loads the message catalog, so leave out the mobile app's part.
    reactNativeTextPlugin(),
    chunkEvaluationOrderPlugin(),
    // Chats are opened directly from links and reloads. Allow a little
    // coalesced shell code, but fail when lazy-only code rides along.
    // The first loads people land on: a chat, the new-chat page in a
    // workspace, and the sign-in page. Measured on 1 Dec 2026 (rendered
    // bytes loaded but never imported): sign-in 36,152 (3.37 MB before the
    // icon leaf); new chat 113,728, counting the chat route it loads early on
    // purpose (see the session group) as used; a chat opened directly
    // 115,578. Both are mostly management-ui-primitives the shell loads.
    // The Console (console.* hosts open it on every path) loaded 3.6 MB of
    // chat code it never imports until the barrel-shared-helpers leaf; its
    // overview now loads about 293 KB unused, mostly the management form
    // primitives its other pages use. On 2 Dec 2026 (GK round 21) a session,
    // an agent and the Members and Usage pages opened directly loaded 1.28,
    // 2.93 and 2.63 MB unused (the chat, through small shared modules); they
    // now load about 234, 164 and 158 KB.
    // On 7 Dec 2026 the Billing page stopped rendering UsageMeter (plan credit
    // moved into the balance rows). The meter still ships in the
    // management-ui-primitives chunk those pages already load, so its ~17.5 KB
    // turned from used into unused without any new download; that allowance
    // grew by 16 KB to match.
    // On 10 Dec 2026 (#8729) the shared management primitives gained the
    // quiet icon button and the detail header's inline actions, which the
    // Members and Usage pages load but don't render: about 3.6 KB over, so
    // that allowance grew by 8 KB.
    // Main alone then measured 194,934 unused bytes for those pages, over
    // its own 176 KB; this branch measured 193,338, so it grew to 192 KB.
    // On 14 Dec 2026 (#8959) the shared access list and role select learned
    // that your own row can be yours to change (self-addressed confirm, the
    // row's lock covering Reset and Custom permissions). The API keys and
    // Members and Usage pages load those primitives but don't render them:
    // 137 and 662 bytes over, so both allowances grew by 8 KB.
    // The workbench's split panes (#8962) then reshuffled the settings
    // group's entry-aware merge so a 1.3 KB settings hook
    // (use-focus-on-navigation) shares the chunk with line-tabs, which
    // People loads; that stays within the same 200 KB.
    // On 17 Dec 2026 the package's class names became og-prefixed
    // (`rounded-og-md`, `text-og-fg-muted`), three bytes longer each, so the
    // shared primitives the Console session and agent pages load without
    // rendering grew by about 1.1 KB and 0.2 KB with no new module: both
    // allowances grew by 8 KB.
    // On 19 Dec 2026 #8916's route changes (on main aeebe5ff) reshuffled
    // entry-aware merging: the SDK's aws-event-stream and
    // recording-audio-duration (about 5.9 KB) joined the pane-targets chunk
    // the Console overview and API keys pages load, 4.6 KB and 0.1 KB over,
    // so both allowances grew by 8 KB.
    // On 22 Dec 2026 the glyphs every page draws left the chat's primitives
    // chunk, which the Console pages then no longer load: 74 KB less unused
    // code on each, so their allowances fell to what they load now plus 8 KB.
    eagerGraphPlugin({
      directRoutes: [
        {
          name: "chat opened directly",
          routes: ["src/routes/workspace.tsx", "src/routes/session-route.tsx"],
          allowanceBytes: 128 * 1024,
        },
        {
          name: "new chat in a workspace",
          routes: [
            "src/routes/workspace.tsx",
            "packages/react/src/app/routes/sessions-index.tsx",
            "src/routes/session-route.tsx",
          ],
          allowanceBytes: 128 * 1024,
        },
        {
          name: "sign-in page",
          routes: ["src/components/signed-out-page.tsx"],
          allowanceBytes: 48 * 1024,
        },
        {
          name: "Console opened directly",
          routes: ["src/routes/console/shell.tsx", "src/routes/console/overview.tsx"],
          allowanceBytes: 232 * 1024,
        },
        {
          name: "Console API keys opened directly",
          routes: ["src/routes/console/shell.tsx", "src/routes/console/api-keys.tsx"],
          allowanceBytes: 180 * 1024,
        },
        {
          name: "Console session opened directly",
          routes: ["src/routes/console/shell.tsx", "src/routes/console/session-detail.tsx"],
          allowanceBytes: 170 * 1024,
        },
        {
          name: "Console agent opened directly",
          routes: ["src/routes/console/shell.tsx", "src/routes/console/agent-detail.tsx"],
          allowanceBytes: 104 * 1024,
        },
        {
          name: "Console members or usage opened directly",
          routes: ["src/routes/console/shell.tsx", "src/routes/console/organization-pages.tsx"],
          allowanceBytes: 118 * 1024,
        },
      ],
      allowanceBytes: 32 * 1024,
    }),
    {
      name: "opengeni-browser-extension-archive",
      configureServer(server) {
        server.middlewares.use("/opengeni-browser-extension.tar", async (_request, response) => {
          try {
            const archive = await readFile(browserExtensionArchive);
            response.statusCode = 200;
            response.setHeader("content-type", "application/x-tar");
            response.setHeader(
              "content-disposition",
              'attachment; filename="opengeni-browser-extension.tar"',
            );
            response.setHeader("cache-control", "no-store");
            response.end(archive);
          } catch {
            response.statusCode = 503;
            response.end("Opengeni Browser extension is not built yet.");
          }
        });
      },
      async generateBundle() {
        this.emitFile({
          type: "asset",
          fileName: "opengeni-browser-extension.tar",
          source: await readFile(browserExtensionArchive),
        });
      },
    },
    {
      name: "compact-index-html",
      transformIndexHtml: {
        order: "post",
        // Vite and React inject dev-client scripts at head-prepend even when
        // the source bootstrap appears first. Reorder the final transformed
        // document so setup authority is scrubbed before those subrequests in
        // dev, preview, and production builds.
        handler: (html, context) =>
          compactProtectedIndexHtml(html, {
            filename: context.filename,
            canonicalFilename: canonicalIndexFilename,
          }),
      },
    },
  ],
});

type SplitGroup = { name?: unknown; test?: unknown };
const splitOutput = config.build?.rolldownOptions?.output as
  | { codeSplitting?: { groups?: SplitGroup[] } }
  | undefined;
for (const group of splitOutput?.codeSplitting?.groups ?? []) {
  if (group.name !== "lucide-icons" && group.test instanceof RegExp) {
    explicitGroupTests.push(group.test);
  }
}

export default config;
