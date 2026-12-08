// The production billing notices and organization usage page. Only API
// responses and the surrounding routes are fixtures.
import { createRoot } from "react-dom/client";
import {
  createHashHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
  useNavigate,
  useParams,
  useSearch,
} from "@tanstack/react-router";
import { OpenGeniBrowserClient } from "@opengeni/sdk/browser";
import type { BillingCreditNotification } from "@opengeni/sdk";
import { AppContext, type AppContextValue } from "@opengeni/react/app/app-context";
import { SectionVariantProvider } from "@opengeni/react/ui/section";
import { TooltipProvider } from "@opengeni/react/ui/tooltip";
import { groupBillingNotices } from "@opengeni/react/app/lib/inbox-billing";
import { BillingInboxSection } from "../src/components/billing-inbox";
import { OrganizationInsightsPage } from "../src/components/organization/insights-page";
import {
  emptyMeasures,
  type UsageGroup,
  type UsageMeasures,
} from "../src/components/insights/usage-contract";
import "../src/styles.css";

const params = new URLSearchParams(location.search);
const theme = params.get("theme") === "light" ? "light" : "dark";
document.documentElement.dataset.ogTheme = theme;
document.documentElement.classList.toggle("dark", theme === "dark");

const accountId = "11111111-1111-4111-8111-111111111111";
const workspaceId = "22222222-2222-4222-8222-222222222222";
const productWorkspaceId = "33333333-3333-4333-8333-333333333333";
const spikeChat = "44444444-4444-4444-8444-444444444444";
const reviewChat = "55555555-5555-4555-8555-555555555555";
const DAY = 86_400_000;
const now = Date.now();
const today = new Date(now).toISOString().slice(0, 10);
const notices: BillingCreditNotification[] = (["unusual_spend", "topup_failed"] as const).map(
  (kind, index) => ({
    id: `66666666-6666-4666-8666-00000000000${index + 1}`,
    accountId,
    kind,
    eventType: `billing.credits.${kind}`,
    read: false,
    details: {
      availableBalanceMicros: 384_300_000,
      lastHourSpendMicros: 26_100_000,
      baselineHourlySpendMicros: 310_000,
    },
    createdAt: new Date(now - (index + 1) * 600_000).toISOString(),
    action: {
      label: "Manage billing",
      path: `/workspaces/${workspaceId}/organization?section=billing`,
    },
  }),
);

const credits = (micros: number, calls = 1): UsageMeasures => ({
  ...emptyMeasures(),
  calls,
  pricedCalls: calls,
  chargedMicros: micros,
  listMicros: micros,
  byPayer: { opengeni_credits: { calls, chargedMicros: micros, listMicros: micros } },
});
/** A usual day is about $2–3; today a translation run spent $31, $26.10 of it in the noticed hour. */
const HOUR_MICROS = 26_100_000;
const HOUR_MEDIA_MICROS = 1_200_000;
const dailyMicros = (day: string) =>
  day === today ? 31_200_000 : 2_000_000 + ((Date.parse(day) / DAY) % 5) * 200_000;
/** How the spend came in: people chatting, automations and apps; it adds up exactly. */
const bySource = (spendMicros: number) => {
  const schedule = Math.round(spendMicros * 0.25);
  const app = Math.round(spendMicros * 0.05);
  const interactive = spendMicros - schedule - app;
  return [
    {
      source: "interactive",
      spendMicros: interactive,
      workerMicros: Math.round(interactive * 0.3),
    },
    { source: "schedule", spendMicros: schedule, workerMicros: 0 },
    { source: "app", spendMicros: app, workerMicros: 0 },
  ];
};
const people = [
  { key: "user:linus", name: "Linus", you: false },
  { key: "user:ada", name: "Ada", you: false },
  { key: "user:preview", name: "Bendik", you: true },
];
function groupsFor(groupBy: string, person: string | null, share: number): UsageGroup[] {
  const rows: Array<UsageGroup & { person: string }> =
    groupBy === "rootSession"
      ? [
          {
            key: `item:${spikeChat}`,
            kind: "item",
            label: "Translate the help center into 12 languages",
            workspaceId: productWorkspaceId,
            measures: credits(24_400_000 * share, 180),
            person: "user:linus",
          },
          {
            key: `item:${reviewChat}`,
            kind: "item",
            label: "Review open pull requests",
            workspaceId: productWorkspaceId,
            measures: credits(4_100_000 * share, 40),
            person: "user:ada",
          },
          {
            key: "private:user:ada",
            kind: "private",
            label: "Private chats",
            personKey: "user:ada",
            measures: credits(1_900_000 * share, 12),
            person: "user:ada",
          },
          {
            key: "service",
            kind: "service",
            label: "Automations",
            measures: credits(800_000 * share, 8),
            person: "",
          },
        ]
      : groupBy === "person"
        ? [
            {
              key: "item:user:linus",
              kind: "item",
              label: "Linus",
              measures: credits(24_400_000 * share),
              person: "user:linus",
            },
            {
              key: "item:user:ada",
              kind: "item",
              label: "Ada",
              measures: credits(6_000_000 * share),
              person: "user:ada",
            },
            {
              key: "item:user:preview",
              kind: "item",
              label: "Bendik",
              you: true,
              measures: credits(800_000 * share),
              person: "user:preview",
            },
          ]
        : groupBy === "model"
          ? [
              {
                key: "item:anthropic/claude-opus-4-5",
                kind: "item",
                label: "claude-opus-4-5",
                provider: "anthropic",
                model: "claude-opus-4-5",
                measures: credits(26_000_000 * share),
                person: "",
              },
              {
                key: "item:openai/gpt-5.1",
                kind: "item",
                label: "gpt-5.1",
                provider: "openai",
                model: "gpt-5.1",
                measures: credits(5_200_000 * share),
                person: "",
              },
            ]
          : [
              {
                key: "item:77777777-7777-4777-8777-777777777777",
                kind: "item",
                label: "Docs translator",
                measures: credits(24_400_000 * share),
                person: "user:linus",
              },
              {
                key: "unfiled",
                kind: "unfiled",
                label: "No agent",
                measures: credits(6_800_000 * share),
                person: "",
              },
            ];
  return rows
    .filter((row) => !person || row.person === person)
    .map(({ person: _person, ...group }) => group);
}

const calls: string[] = [];
const client = new OpenGeniBrowserClient({
  baseUrl: "https://credits-insights-fixture.invalid",
  fetch: async (input) => {
    const url = new URL(String(input));
    calls.push(url.pathname + url.search);
    if (url.pathname === "/v1/billing/credit-spend") {
      const from = url.searchParams.get("from")!;
      const to = url.searchParams.get("to")!;
      const hourEndingAt = url.searchParams.get("hourEndingAt");
      const days: Array<{
        day: string;
        spendMicros: number;
        nonModelMicros: number;
        sources: ReturnType<typeof bySource>;
      }> = [];
      for (
        let day = Date.parse(`${from}T00:00:00Z`);
        day <= Date.parse(`${to}T00:00:00Z`);
        day += DAY
      ) {
        const name = new Date(day).toISOString().slice(0, 10);
        days.push({
          day: name,
          spendMicros: dailyMicros(name),
          nonModelMicros: name === today ? HOUR_MEDIA_MICROS : 0,
          sources: bySource(dailyMicros(name)),
        });
      }
      return Response.json({
        accountId,
        from,
        to,
        days,
        hour: hourEndingAt
          ? {
              start: new Date(Date.parse(hourEndingAt) - 3_600_000).toISOString(),
              end: new Date(hourEndingAt).toISOString(),
              spendMicros: HOUR_MICROS,
              nonModelMicros: HOUR_MEDIA_MICROS,
              sources: bySource(HOUR_MICROS),
            }
          : null,
      });
    }
    if (url.pathname === `/v1/organizations/${accountId}/insights/usage`) {
      const from = url.searchParams.get("from")!;
      const to = url.searchParams.get("to")!;
      const groupBy = url.searchParams.get("groupBy")!;
      const person = url.searchParams.get("person");
      // The noticed hour arrives as UTC minutes; the 14 days as UTC days.
      const hour = from.includes("T");
      const days: string[] = [];
      if (!hour)
        for (
          let day = Date.parse(`${from}T00:00:00Z`);
          day <= Date.parse(`${to}T00:00:00Z`);
          day += DAY
        )
          days.push(new Date(day).toISOString().slice(0, 10));
      const share = person === "user:linus" ? 0.8 : person ? 0.15 : 1;
      const groups = groupsFor(
        groupBy,
        person,
        hour ? (HOUR_MICROS - HOUR_MEDIA_MICROS) / 31_200_000 : 1.6,
      );
      const total = groups.reduce((sum, group) => sum + group.measures.chargedMicros, 0);
      return Response.json({
        scope: { kind: "organization", accountId, workspaceId: null },
        range: "custom",
        windowStart: hour ? new Date(from).toISOString() : `${from}T00:00:00.000Z`,
        windowEnd: hour
          ? new Date(to).toISOString()
          : new Date(Date.parse(`${to}T00:00:00Z`) + DAY).toISOString(),
        priorWindowStart: null,
        priorWindowEnd: null,
        bucket: hour ? "hour" : "day",
        generatedAt: new Date(now).toISOString(),
        dataThrough: null,
        totals: credits(total),
        prior: null,
        groupBy,
        groups,
        groupCount: groups.length,
        groupsTruncated: false,
        series: days.map((day) => ({
          start: `${day}T00:00:00.000Z`,
          measures: credits(Math.round(dailyMicros(day) * share)),
        })),
        facets: {
          workspaces: [{ id: productWorkspaceId, name: "Product", personal: false }],
          providers: ["anthropic", "openai"],
          models: [],
          payers: ["opengeni_credits"],
          projects: [],
          people,
          schedules: [],
          agents: [{ id: "77777777-7777-4777-8777-777777777777", name: "Docs translator" }],
        },
        availableRanges: ["today", "week", "month", "30d", "90d", "ytd", "custom"],
      });
    }
    if (/^\/v1\/billing\/notifications\/[^/]+\/read$/.test(url.pathname))
      return Response.json({ ok: true });
    return Response.json({ error: "Unimplemented fixture endpoint" }, { status: 404 });
  },
});
const context = {
  client,
  accessKeyVersion: 0,
  authSession: null,
  workspaces: [
    { id: workspaceId, accountId, name: "Personal" },
    { id: productWorkspaceId, accountId, name: "Product" },
  ],
} as unknown as AppContextValue;
Object.assign(window, { creditsInsightsPreview: { calls } });

function Inbox() {
  const navigate = useNavigate();
  return (
    <div className="mx-auto w-full max-w-[720px] px-4 py-8">
      <h1 className="mb-6 text-xl font-semibold">Inbox</h1>
      <SectionVariantProvider variant="group">
        <BillingInboxSection
          groups={groupBillingNotices(notices)}
          workspaces={context.workspaces}
          onOpen={(path, opened) => {
            for (const notice of opened) notice.read = true;
            void navigate({ href: path });
          }}
          onDismiss={() => {}}
        />
      </SectionVariantProvider>
    </div>
  );
}

function Organization() {
  const search = useSearch({ strict: false }) as Record<string, string>;
  const navigate = useNavigate();
  if (search.section !== "insights") return <h1 className="p-8 text-xl font-semibold">Billing</h1>;
  return (
    <OrganizationInsightsPage
      organizationId={accountId}
      organizationName="Bendik Demo"
      anchorWorkspaceId={workspaceId}
      canRead
      search={search}
      onSearchChange={(next) =>
        void navigate({ to: ".", search: { section: "insights", ...next } })
      }
    />
  );
}

function Chat() {
  const { sessionId } = useParams({ strict: false }) as { sessionId: string };
  return <h1 className="p-8 text-xl font-semibold">{`Chat ${sessionId}`}</h1>;
}

const rootRoute = createRootRoute({
  component: () => (
    <AppContext.Provider value={context}>
      <TooltipProvider>
        <main data-canvas className="min-h-dvh bg-canvas text-fg">
          <Outlet />
        </main>
      </TooltipProvider>
    </AppContext.Provider>
  ),
});
const routeTree = rootRoute.addChildren([
  createRoute({ getParentRoute: () => rootRoute, path: "/", component: Inbox }),
  createRoute({
    getParentRoute: () => rootRoute,
    path: "/workspaces/$workspaceId/organization",
    component: Organization,
  }),
  createRoute({
    getParentRoute: () => rootRoute,
    path: "/workspaces/$workspaceId/sessions/$sessionId",
    component: Chat,
  }),
]);
const router = createRouter({ routeTree, history: createHashHistory() });
createRoot(document.getElementById("root")!).render(<RouterProvider router={router} />);
