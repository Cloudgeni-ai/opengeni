// Deterministic session scenarios for visual harnesses (web dev gallery and native lab).
// They use the same durable event shapes a live session produces, so every renderer
// replays identical input through the official projection with no model calls.
import type { SessionEvent } from "@opengeni/sdk";

export type LabScenarioId =
  | "answer"
  | "working"
  | "needs-you"
  | "history"
  | "failure"
  | "long"
  | "media"
  | "previewing"
  | "math"
  | "links"
  | "voice"
  | "options"
  | "writing-options"
  | "updates"
  | "connect"
  | "questions"
  | "cards"
  | "cards-live";

export interface LabScenario {
  id: LabScenarioId;
  title: string;
  events: SessionEvent[];
  /** Whether the session is currently running a turn. */
  running: boolean;
}

function recorder(sessionId: string) {
  const events: SessionEvent[] = [];
  let clock = Date.parse("2026-10-03T09:00:00Z");
  const push = (type: string, payload: unknown, turnId: string | null, advanceMs = 2_000) => {
    clock += advanceMs;
    events.push({
      id: `${sessionId}-evt-${events.length + 1}`,
      workspaceId: "lab-workspace",
      sessionId,
      sequence: events.length + 1,
      type,
      payload,
      turnId,
      occurredAt: new Date(clock).toISOString(),
    } as SessionEvent);
  };
  const tool = (
    turnId: string,
    id: string,
    name: string,
    args: unknown,
    output?: unknown,
    durationMs = 3_000,
  ) => {
    push("agent.toolCall.created", { id, name, arguments: args }, turnId, 800);
    if (output !== undefined) push("agent.toolCall.output", { id, output }, turnId, durationMs);
  };
  return { events, push, tool };
}

function answer(): LabScenario {
  const r = recorder("lab-answer");
  const t = "turn-answer";
  r.push(
    "user.message",
    { text: "What's the difference between a retry and a resume for a failed run?" },
    t,
  );
  r.push("turn.started", {}, t, 400);
  r.push(
    "agent.reasoning.delta",
    { text: "The user wants a crisp conceptual distinction, with an example." },
    t,
    1_500,
  );
  const text = [
    "**Retry** starts the failed step again from its last durable checkpoint. **Resume** continues the whole run from where it paused, keeping everything already done.",
    "",
    "### When to use which",
    "",
    "- **Retry** when a single step failed for a transient reason (timeout, rate limit).",
    "- **Resume** when the run was *waiting* — for an approval, an answer, or capacity.",
    "",
    "```bash",
    "opengeni sessions retry 7f3c --step build",
    "```",
    "",
    "Neither replays side effects that already succeeded.",
  ].join("\n");
  r.push("agent.message.delta", { text }, t, 2_500);
  r.push("agent.message.completed", { text }, t, 300);
  r.push("turn.completed", { output: text }, t, 200);
  return { id: "answer", title: "Quick answer", events: r.events, running: false };
}

function working(): LabScenario {
  const r = recorder("lab-working");
  const t = "turn-working";
  r.push(
    "user.message",
    {
      text: "The checkout tests started failing after the currency change. Can you find out why and fix it?",
    },
    t,
  );
  r.push("turn.started", {}, t, 400);
  r.push(
    "agent.reasoning.delta",
    { text: "Start by reproducing the failure, then narrow to the currency formatting path." },
    t,
    1_800,
  );
  r.tool(
    t,
    "c1",
    "exec_command",
    { cmd: "bun test checkout" },
    "3 failed, 41 passed\n✗ formats totals in NOK\n✗ rounds VAT per line\n✗ shows discount",
    6_000,
  );
  r.tool(
    t,
    "c2",
    "search_files",
    { query: "formatCurrency(" },
    "src/money/format.ts:12\nsrc/checkout/summary.tsx:48\nsrc/checkout/line.tsx:31",
  );
  r.push(
    "agent.message.delta",
    {
      text: "Found it: the currency change switched to minor units, but the summary still divides by 100.",
      phase: "commentary",
    },
    t,
    1_200,
  );
  r.push(
    "agent.message.completed",
    {
      text: "Found it: the currency change switched to minor units, but the summary still divides by 100.",
      phase: "commentary",
    },
    t,
    200,
  );
  r.tool(t, "c3", "apply_patch", { path: "src/checkout/summary.tsx" }, "Updated 1 file (+3 −5)");
  r.tool(t, "c4", "exec_command", { cmd: "bun test checkout" });
  return { id: "working", title: "Working", events: r.events, running: true };
}

function needsYou(): LabScenario {
  const r = recorder("lab-needs-you");
  const t = "turn-needs-you";
  r.push("user.message", { text: "Ship the fix to the preview environment and tell the team." }, t);
  r.push("turn.started", {}, t, 400);
  r.tool(t, "n1", "exec_command", { cmd: "bun run build" }, "Build completed in 41s", 8_000);
  r.tool(t, "n2", "list_channels", { query: "release" }, "#releases, #release-ops");
  r.push(
    "agent.toolCall.created",
    {
      id: "n3",
      name: "deploy_preview",
      arguments: { environment: "preview", ref: "fix/checkout-minor-units" },
    },
    t,
    900,
  );
  r.push(
    "session.requiresAction",
    {
      approvals: [
        {
          id: "n3",
          name: "deploy_preview",
          arguments: { environment: "preview", ref: "fix/checkout-minor-units" },
        },
      ],
    },
    t,
    300,
  );
  r.push(
    "session.humanInput.requested",
    {
      request: {
        id: "hi-1",
        allowSkip: true,
        questions: [
          {
            id: "channel",
            kind: "single_select",
            prompt: "Where should I announce the preview?",
            label: "Announcement",
            required: true,
            options: [
              { id: "releases", label: "#releases", description: "Team-wide release notes" },
              { id: "release-ops", label: "#release-ops", description: "Operators only" },
            ],
          },
        ],
      },
    },
    t,
    300,
  );
  return { id: "needs-you", title: "Needs you", events: r.events, running: true };
}

function history(): LabScenario {
  const r = recorder("lab-history");
  const a = "turn-h1";
  r.push("user.message", { text: "Summarise yesterday's support tickets." }, a);
  r.push("turn.started", {}, a, 400);
  r.tool(a, "h1", "search_tickets", { since: "yesterday" }, "38 tickets", 4_000);
  r.tool(a, "h2", "read_ticket", { id: "T-1182" }, "Customer cannot export invoices to PDF");
  r.tool(a, "h3", "read_ticket", { id: "T-1190" }, "Login loop on Android 15");
  const summary =
    "38 tickets yesterday. The two themes:\n\n1. **PDF export** fails for invoices with attachments (11 tickets).\n2. **Android login loop** after the last release (7 tickets).\n\nEverything else was routine.";
  r.push("agent.message.delta", { text: summary }, a, 2_000);
  r.push("agent.message.completed", { text: summary }, a, 200);
  r.push("turn.completed", { output: summary }, a, 200);
  const b = "turn-h2";
  r.push(
    "user.message",
    { text: "Open an issue for the Android one and assign it to mobile." },
    b,
    60_000,
  );
  r.push("turn.started", {}, b, 400);
  r.tool(
    b,
    "h4",
    "create_issue",
    { title: "Android login loop after release", team: "mobile" },
    "Error: tracker token expired",
    2_000,
  );
  r.push(
    "turn.failed",
    { error: "The issue tracker connection needs to be reauthorized." },
    b,
    400,
  );
  const c = "turn-h3";
  r.push("user.message", { text: "Reconnected. Try again." }, c, 30_000);
  r.push("turn.started", {}, c, 400);
  r.tool(
    c,
    "h5",
    "create_issue",
    { title: "Android login loop after release", team: "mobile" },
    "Created MOB-412",
    2_000,
  );
  const done = "Created **MOB-412** and assigned it to the mobile team.";
  r.push("agent.message.delta", { text: done }, c, 1_000);
  r.push("agent.message.completed", { text: done }, c, 200);
  r.push("turn.completed", { output: done }, c, 200);
  return { id: "history", title: "History", events: r.events, running: false };
}

function failure(): LabScenario {
  const r = recorder("lab-failure");
  const t = "turn-failure";
  r.push("user.message", { text: "Deploy the latest build to staging." }, t);
  r.push("turn.started", {}, t, 400);
  r.tool(t, "f1", "exec_command", { cmd: "bun run build" }, "Build completed in 38s", 7_000);
  r.tool(
    t,
    "f2",
    "exec_command",
    { cmd: "deploy --env staging" },
    "error: staging cluster unreachable (connection refused after 3 attempts)",
    4_000,
  );
  r.push(
    "turn.failed",
    { error: "The staging cluster refused the connection. Nothing was deployed." },
    t,
    400,
  );
  return { id: "failure", title: "Failure", events: r.events, running: false };
}

function longContent(): LabScenario {
  const r = recorder("lab-long");
  const t = "turn-long";
  const question = [
    "Here is the incident timeline from the on-call channel. Please turn it into a short postmortem with a summary, impact, root cause, a table of the timeline and the follow-ups.",
    "",
    "09:02 alerts fire for elevated 5xx on the checkout API; 09:05 on-call acknowledges; 09:11 rollback of release 412 starts; 09:19 error rate back to baseline; 09:40 root cause identified as a missing index after the orders migration; 10:15 index added and release 412 redeployed.",
  ].join("\n");
  r.push("user.message", { text: question }, t);
  r.push("turn.started", {}, t, 400);
  r.push(
    "agent.reasoning.delta",
    { text: "Structure it as a standard postmortem with a timeline table." },
    t,
    1_500,
  );
  const text = [
    "## Postmortem: checkout 5xx after release 412",
    "",
    "**Summary.** For 17 minutes the checkout API returned elevated server errors after release 412. Rolling back restored service; the fix shipped the same morning.",
    "",
    "**Impact.** Roughly 6% of checkout attempts failed between 09:02 and 09:19. No orders were lost, but some customers had to retry.",
    "",
    "**Root cause.** The orders migration in release 412 dropped and recreated a table without its `customer_id` index, so a hot query fell back to a sequential scan and timed out under load.",
    "",
    "### Timeline",
    "",
    "| Time | Event |",
    "| --- | --- |",
    "| 09:02 | Alerts fire for elevated 5xx on checkout |",
    "| 09:05 | On-call acknowledges |",
    "| 09:11 | Rollback of release 412 starts |",
    "| 09:19 | Error rate back to baseline |",
    "| 09:40 | Missing index identified |",
    "| 10:15 | Index added, release 412 redeployed |",
    "",
    "### Follow-ups",
    "",
    "1. Add a migration check that fails when an index disappears.",
    "2. Alert on query latency, not only error rate.",
    "3. Document the rollback runbook link in the alert itself.",
    "",
    "```sql",
    "CREATE INDEX CONCURRENTLY orders_customer_id_idx ON orders (customer_id);",
    "```",
    "",
    "> Rollback was the right first move: it bought time to find the cause without pressure.",
  ].join("\n");
  r.push("agent.message.delta", { text }, t, 3_000);
  r.push("agent.message.completed", { text }, t, 300);
  r.push("turn.completed", { output: text }, t, 200);
  return { id: "long", title: "Long content", events: r.events, running: false };
}

const PREVIEW_FENCE_BODY = [
  '<div class="card" style="padding:16px">',
  '  <h2 style="margin:0 0 8px">Weekly signups</h2>',
  '  <p style="margin:0 0 12px;color:#777">Last 6 weeks, all channels</p>',
  '  <div style="display:flex;gap:8px;align-items:flex-end;height:140px">',
  ...[42, 58, 51, 73, 88, 96].map(
    (value) =>
      `    <div style="flex:1;height:${value}%;border-radius:6px;background:linear-gradient(#5fb8a3,#2f7d6d)"></div>`,
  ),
  "  </div>",
  "</div>",
].join("\n");

/** Wide table, an image and a finished interactive preview. */
function media(): LabScenario {
  const r = recorder("lab-media");
  const t = "turn-media";
  r.push("user.message", { text: "Compare the plans and show me the signup trend." }, t);
  r.push("turn.started", {}, t, 400);
  const text = [
    "Signups are up again. Here is the trend as a live chart:",
    "",
    "```opengeni-html",
    PREVIEW_FENCE_BODY,
    "```",
    "",
    "![Signup funnel](https://picsum.photos/id/1056/1200/675)",
    "",
    "And the comparison across every plan:",
    "",
    "| Plan | Monthly price | Seats included | Storage | Support | Uptime SLA | Overage per seat |",
    "| --- | --- | --- | --- | --- | --- | --- |",
    "| Starter | $0 | 3 | 5 GB | Community forum | None | Not available |",
    "| Team | $49 | 10 | 100 GB | Email, next business day | 99.5% | $6 |",
    "| Business | $199 | 50 | 1 TB | Chat and email, 4 hours | 99.9% | $5 |",
    "| Enterprise | Custom | Unlimited | Custom | Dedicated manager | 99.99% | Negotiated |",
    "",
    "Signups grew every week except week 3.",
  ].join("\n");
  r.push("agent.message.delta", { text }, t, 2_500);
  r.push("agent.message.completed", { text }, t, 300);
  r.push("turn.completed", { output: text }, t, 200);
  return { id: "media", title: "Tables & media", events: r.events, running: false };
}

/** The assistant is still writing an interactive preview. */
function previewing(): LabScenario {
  const r = recorder("lab-previewing");
  const t = "turn-previewing";
  r.push("user.message", { text: "Make me a quick chart of weekly signups." }, t);
  r.push("turn.started", {}, t, 400);
  const partial = PREVIEW_FENCE_BODY.split("\n").slice(0, 5).join("\n");
  r.push(
    "agent.message.delta",
    { text: ["Here is the chart:", "", "```opengeni-html", partial].join("\n") },
    t,
    2_000,
  );
  return { id: "previewing", title: "Writing a preview", events: r.events, running: true };
}

/** Math in every delimiter an agent uses, next to prices and code that must stay text. */
function math(): LabScenario {
  const r = recorder("lab-math");
  const t = "turn-math";
  r.push("user.message", { text: "What is the impedance of the RC circuit at 1 kHz?" }, t);
  r.push("turn.started", {}, t, 400);
  const text = [
    "For a resistor \\(R\\) in series with a capacitor \\(C\\), the impedance is",
    "",
    "\\[",
    "Z = R - \\frac{j}{\\omega C}, \\qquad |Z| = \\sqrt{R^2 + \\left(\\frac{1}{\\omega C}\\right)^2}",
    "\\]",
    "",
    "With $R = 1\\,\\mathrm{k}\\Omega$, $C = 100\\,\\mathrm{nF}$ and $\\omega = 2\\pi f$:",
    "",
    "$$",
    "\\boxed{|Z| \\approx 1.88\\,\\mathrm{k}\\Omega}",
    "$$",
    "",
    "The parts cost $5 and $10, and `echo $HOME` stays code.",
  ].join("\n");
  r.push("agent.message.delta", { text }, t, 2_500);
  r.push("agent.message.completed", { text }, t, 300);
  r.push("turn.completed", { output: text }, t, 200);
  return { id: "math", title: "Math", events: r.events, running: false };
}

/** Every kind of link a reply carries, inline, on its own line, in a list and in a table. */
function links(): LabScenario {
  const r = recorder("lab-links");
  const t = "turn-links";
  r.push(
    "user.message",
    { text: "Build a small dashboard for the Q3 revenue numbers and share it." },
    t,
  );
  r.push("turn.started", {}, t, 400);
  const text = [
    "I published the dashboard and kept the data and script behind it.",
    "",
    "[Open Q3 revenue dashboard](artifact:5b0f3c1e-8a7d-4e2b-9c41-2f6d8e1a7b30)",
    "",
    "- Data: [q3-revenue.csv](artifact:9d2e4f60-1b3c-4a5d-8e7f-0a1b2c3d4e5f)",
    "- Script: [build_dashboard.py](sandbox:/workspace/build_dashboard.py:12)",
    "- Earlier review: [Q2 revenue review](session:3c4d5e6f-7a8b-4c9d-8e0f-1a2b3c4d5e6f)",
    "",
    "The totals match the [finance export notes](https://example.com/finance/q3) and the published rates at https://example.com/rates.",
    "",
    "| Region | Revenue | Source |",
    "| --- | --- | --- |",
    "| North | 1.2M | [ledger](https://example.com/north) |",
    "| South | 0.9M | [ledger](https://example.com/south) |",
  ].join("\n");
  r.push("agent.message.delta", { text }, t, 2_500);
  r.push("agent.message.completed", { text }, t, 300);
  r.push("turn.completed", { output: text }, t, 200);
  return { id: "links", title: "Links", events: r.events, running: false };
}

/**
 * Example display blocks for the lab's example host components: a weather
 * card, an order list the person can filter and pick from, and a forecast map
 * no host registers (drawn as its fallback link).
 */
const LAB_TOOL_DISPLAYS = {
  weather: {
    component: "weather-card",
    props: {
      city: "Oslo",
      summary: "Cloudy, light wind",
      celsius: 4,
      hourly: [
        { hour: "12", celsius: 4 },
        { hour: "13", celsius: 5 },
        { hour: "14", celsius: 5 },
        { hour: "15", celsius: 3 },
      ],
    },
    fallback: { label: "Weather in Oslo", url: "https://example.com/weather/oslo" },
  },
  orders: {
    component: "order-list",
    props: {
      orders: [
        { id: "A-1042", item: "Desk lamp", status: "open", total: 49 },
        { id: "A-1043", item: "Monitor arm", status: "shipped", total: 89 },
        { id: "A-1051", item: "USB-C hub", status: "open", total: 35 },
        { id: "A-1058", item: "Keyboard", status: "open", total: 120 },
      ],
    },
  },
  map: {
    component: "forecast-map",
    props: { region: "Oslo" },
    fallback: { label: "Open the forecast map", url: "https://example.com/weather/oslo/map" },
  },
} as const;

function cardsRecorder(sessionId: string, live: boolean): LabScenario {
  const r = recorder(sessionId);
  const t = `turn-${sessionId}`;
  r.push(
    "user.message",
    { text: "What's the weather in Oslo, and which of my orders are still open?" },
    t,
  );
  r.push("turn.started", {}, t, 400);
  const shown = (id: string, name: string, args: unknown, text: string, display: unknown) => {
    r.tool(t, id, name, args, {
      content: [{ type: "text", text }],
      _meta: { "opengeni/display": display },
    });
    r.push("agent.toolCall.display", { id, display }, t, 10);
  };
  shown(
    "call-weather",
    "weather__show_weather",
    { city: "Oslo" },
    "Showed the person a weather card for Oslo: 4 °C, cloudy, light wind.",
    LAB_TOOL_DISPLAYS.weather,
  );
  if (live) {
    r.tool(t, "call-orders", "shop__list_orders", { status: "any" });
    return { id: "cards-live", title: "Cards (live)", events: r.events, running: true };
  }
  shown(
    "call-orders",
    "shop__list_orders",
    { status: "any" },
    "Showed the person their 4 recent orders; 3 are open: A-1042, A-1051, A-1058.",
    LAB_TOOL_DISPLAYS.orders,
  );
  shown(
    "call-map",
    "weather__show_map",
    { region: "Oslo" },
    "Showed the person a forecast map link for Oslo.",
    LAB_TOOL_DISPLAYS.map,
  );
  const text =
    "It's 4 °C and cloudy in Oslo. Three of your orders are still open; pick the ones you want me to chase and send them.";
  r.push("agent.message.delta", { text }, t, 2_000);
  r.push("agent.message.completed", { text }, t, 300);
  r.push("turn.completed", { output: text }, t, 200);
  return { id: "cards", title: "Cards", events: r.events, running: false };
}

/** A request spoken in a realtime voice call, then the call's handoff when it ends. */
function voice(): LabScenario {
  const r = recorder("lab-voice");
  const a = "turn-voice-1";
  const b = "turn-voice-2";
  r.push(
    "user.message",
    {
      text: "Check whether the nightly export finished and tell me how many rows it wrote.",
      presentation: {
        kind: "realtime_voice",
        context: [
          "<realtime_delegation>",
          "  <input>Check whether the nightly export finished and tell me how many rows it wrote.</input>",
          "  <transcript_delta>user: did the export run last night?</transcript_delta>",
          "</realtime_delegation>",
        ].join("\n"),
      },
    },
    a,
  );
  r.push("turn.started", {}, a, 400);
  const text = "The nightly export finished at 02:14 and wrote 48 210 rows.";
  r.push("agent.message.delta", { text }, a, 2_500);
  r.push("agent.message.completed", { text }, a, 300);
  r.push("turn.completed", { output: text }, a, 200);
  r.push(
    "user.message",
    {
      text: "Voice session ended. Remaining conversation context was sent to the agent.",
      presentation: {
        kind: "realtime_voice_handoff",
        context: [
          "<realtime_delegation>",
          "  <transcript_delta>user: thanks, and send the row count to the team channel</transcript_delta>",
          "</realtime_delegation>",
        ].join("\n"),
      },
    },
    b,
    20_000,
  );
  r.push("turn.started", {}, b, 400);
  const handoffText = "Posted the row count to the team channel.";
  r.push("agent.message.delta", { text: handoffText }, b, 2_000);
  r.push("agent.message.completed", { text: handoffText }, b, 300);
  r.push("turn.completed", { output: handoffText }, b, 200);
  return { id: "voice", title: "Voice call", events: r.events, running: false };
}

const OPTIONS_BODY = JSON.stringify(
  {
    title: "Light laptops for travel",
    fields: [
      { key: "price", label: "Price", unit: "kr", better: "lower" },
      { key: "weight", label: "Weight", unit: "kg", better: "lower" },
      { key: "battery", label: "Battery", unit: "h", better: "higher" },
      { key: "os", label: "System", filter: true },
    ],
    chart: "price",
    select: { max: 2, action: "Compare these two" },
    items: [
      {
        id: "air",
        title: "MacBook Air 13 (M4)",
        subtitle: "16 GB · 512 GB",
        badge: "Recommended",
        description: "The best balance of weight, battery and price.",
        values: { price: 13990, weight: 1.24, battery: 18, os: "macOS" },
      },
      {
        id: "x1",
        title: "ThinkPad X1 Carbon",
        subtitle: "32 GB · 1 TB",
        badge: "Lightest",
        description: "Under a kilo, but the priciest here.",
        values: { price: 19990, weight: 0.99, battery: 15, os: "Windows" },
      },
      {
        id: "zenbook",
        title: "ASUS Zenbook S 14",
        subtitle: "32 GB · 1 TB",
        description: "OLED screen and long battery life for the price.",
        values: { price: 14990, weight: 1.2, battery: 16, os: "Windows" },
      },
      {
        id: "framework",
        title: "Framework Laptop 13",
        subtitle: "32 GB · 1 TB",
        description: "Repairable and the cheapest of these.",
        values: { price: 12490, weight: 1.3, battery: 10, os: "Linux" },
      },
    ],
  },
  null,
  2,
);

/** The agent answers with options the person can compare and pick from. */
function options(): LabScenario {
  const r = recorder("lab-options");
  const t = "turn-options";
  r.push("user.message", { text: "Find me a light laptop for travel under 20 000 kr." }, t);
  r.push("turn.started", {}, t, 400);
  const text = [
    "Four laptops fit. The MacBook Air is the best all-rounder; the ThinkPad is the lightest.",
    "",
    "```opengeni-ui",
    OPTIONS_BODY,
    "```",
  ].join("\n");
  r.push("agent.message.delta", { text }, t, 2_500);
  r.push("agent.message.completed", { text }, t, 300);
  r.push("turn.completed", { output: text }, t, 200);
  return { id: "options", title: "Options to pick", events: r.events, running: false };
}

/** The same answer while the agent is still writing it: options appear as they arrive. */
function writingOptions(): LabScenario {
  const r = recorder("lab-writing-options");
  const t = "turn-writing-options";
  r.push("user.message", { text: "Find me a light laptop for travel under 20 000 kr." }, t);
  r.push("turn.started", {}, t, 400);
  const partial = OPTIONS_BODY.slice(0, OPTIONS_BODY.indexOf('"id": "zenbook"') + 60);
  r.push(
    "agent.message.delta",
    { text: ["Four laptops fit.", "", "```opengeni-ui", partial].join("\n") },
    t,
    2_000,
  );
  return { id: "writing-options", title: "Writing options", events: r.events, running: true };
}

export function labScenarios(): LabScenario[] {
  return [
    answer(),
    working(),
    needsYou(),
    history(),
    failure(),
    longContent(),
    media(),
    previewing(),
    math(),
    links(),
    voice(),
    options(),
    writingOptions(),
    updates(),
    connect(),
    questions(),
    cardsRecorder("lab-cards", false),
    cardsRecorder("lab-cards-live", true),
  ];
}

const LAB_WORKER_A = "6f1c2a9e-3b7d-4e21-9a55-0c8d1e2f3a41";
const LAB_WORKER_B = "9d0e7b64-12aa-4c3f-8e19-5b6a7c8d9e02";

/**
 * The landmarks and updates a long agent chat collects: goals, compaction,
 * waits, worker reports and other agents' updates, as recorded events.
 */
function updates(): LabScenario {
  const r = recorder("lab-updates");
  const a = "turn-updates-1";
  r.push("user.message", { text: "Research the three vendors and keep going until it's done." }, a);
  r.push(
    "goal.set",
    {
      actor: "user",
      text: "Compare the three payroll vendors on price, EU data location and API quality.",
    },
    a,
    300,
  );
  r.push("turn.started", {}, a, 400);
  r.push(
    "session.context.compaction.started",
    { trigger: "auto", estimatedTokensBefore: 182_400 },
    a,
    1_000,
  );
  r.push(
    "session.context.compacted",
    { trigger: "auto", estimatedTokensBefore: 182_400, estimatedTokensAfter: 21_300 },
    a,
    6_000,
  );
  r.push(
    "agent.message.completed",
    { text: "I've asked two workers to research the vendors in parallel." },
    a,
    1_500,
  );
  r.push(
    "session.wait.started",
    {
      actor: "agent",
      reason: "Waiting for the two research workers to report back.",
      deadlineAt: "2026-10-03T10:00:00Z",
    },
    a,
    300,
  );
  r.push("turn.completed", { output: "" }, a, 200);
  const b = "turn-updates-2";
  r.push(
    "system.update.delivered",
    {
      count: 3,
      members: [
        {
          id: "upd-1",
          kind: "child_terminal_result",
          classification: "success",
          sourceId: LAB_WORKER_A,
          summary: "A worker session you spawned has finished its work and gone idle.",
        },
        {
          id: "upd-2",
          kind: "agent_message",
          classification: "info",
          sourceId: LAB_WORKER_B,
          summary:
            "Halfway through: Vendor C's API docs are behind a sales call, so I'm using their public SDK instead.",
        },
        {
          id: "upd-3",
          kind: "session_wait_timeout",
          classification: "info",
          sourceId: "wait-1",
          summary: "Your wait reached its deadline.",
        },
      ],
    },
    b,
    60_000,
  );
  r.push("turn.started", {}, b, 300);
  r.push(
    "user.message",
    {
      text: "Vendor A and B are both EU-hosted; A is cheaper per seat, B has the better API.",
      childCompletion: {
        childSessionId: LAB_WORKER_A,
        status: "idle",
        goal: {
          status: "complete",
          text: "Research Vendor A and Vendor B: pricing per seat, where data is stored, and API quality.",
          evidence: "Read both pricing pages and DPAs on 3 Oct; called both sandbox APIs.",
        },
      },
    },
    b,
    500,
  );
  r.push(
    "session.context.compaction.skipped",
    {
      trigger: "auto",
      reason: "summarization_failed",
      estimatedTokensBefore: 190_100,
      providerStatus: 400,
      providerErrorType: "invalid_request_error",
    },
    b,
    2_000,
  );
  r.push(
    "session.context.compaction.started",
    { trigger: "operator", implementation: "portable_model_switch" },
    b,
    2_000,
  );
  r.push(
    "session.context.compacted",
    { trigger: "operator", implementation: "portable_model_switch" },
    b,
    4_000,
  );
  r.push("goal.paused", { actor: "user", text: "Compare the three payroll vendors." }, b, 1_000);
  r.push("goal.resumed", { actor: "user", text: "Compare the three payroll vendors." }, b, 30_000);
  const text = "All three are compared below. **Vendor B** is the best fit for the API work.";
  r.push("agent.message.completed", { text }, b, 2_000);
  r.push("goal.completed", { actor: "user", text: "Compare the three payroll vendors." }, b, 300);
  r.push("turn.completed", { output: text }, b, 200);
  return { id: "updates", title: "Updates", events: r.events, running: false };
}

/** Agents' requests to connect something: a computer, a Chrome, an account. */
function connect(): LabScenario {
  const r = recorder("lab-connect");
  const t = "turn-connect";
  r.push("user.message", { text: "Grab the meeting recording from my server and file it." }, t);
  r.push("turn.started", {}, t, 400);
  const machine = {
    id: "api:connected-machine",
    kind: "api",
    name: "Connected Machine",
    action: "connect",
    source: "built_in",
    rationale: "Let your agents use your computer in this workspace.",
    requiredVariables: [],
  };
  r.push(
    "tool.auth_needed",
    {
      reason: "missing_connection",
      serverId: "opengeni",
      toolName: "run_on",
      capability: machine,
      providerDomain: "opengeni.ai",
      requestedSandboxId: "lab-machine-server",
    },
    t,
    1_500,
  );
  r.push(
    "agent.message.completed",
    { text: "I need to use your server for this. Allow it above and I'll continue." },
    t,
    500,
  );
  r.push(
    "tool.auth_needed",
    {
      reason: "missing_connection",
      serverId: "opengeni",
      toolName: "capability_authorization_request",
      capability: { ...machine, rationale: "Lets the agent work on files on your computer." },
      providerDomain: "opengeni.ai",
    },
    t,
    1_500,
  );
  r.push(
    "tool.auth_needed",
    {
      reason: "missing_connection",
      serverId: "opengeni",
      toolName: "capability_authorization_request",
      capability: { ...machine, rationale: "Lets the agent use your signed-in Chrome." },
      providerDomain: "opengeni.ai",
      purpose: "chrome",
    },
    t,
    1_500,
  );
  r.push(
    "tool.auth_needed",
    {
      reason: "missing_connection",
      serverId: "opengeni",
      toolName: "capability_authorization_request",
      capability: {
        id: "plugin:marketplace/example/calendar",
        kind: "plugin",
        name: "Example Calendar",
        action: "enable",
        source: "public_registry",
        rationale: "Lets the agent add the meeting to your calendar.",
        requiredVariables: [],
      },
      providerDomain: "calendar.example.com",
    },
    t,
    1_500,
  );
  r.push(
    "tool.auth_needed",
    {
      reason: "refresh_failed",
      serverId: "mcp_tracker",
      toolName: "list_issues",
      providerDomain: "tracker.example.com",
      connectionId: "lab-connection-1",
    },
    t,
    1_500,
  );
  const text = "Waiting for access to your server.";
  r.push("agent.message.completed", { text }, t, 500);
  r.push("turn.completed", { output: text }, t, 200);
  return { id: "connect", title: "Connect requests", events: r.events, running: false };
}

/** Every kind of question an agent can ask, waiting for the answers. */
function questions(): LabScenario {
  const r = recorder("lab-questions");
  const t = "turn-questions";
  r.push("user.message", { text: "Set up the staging deploy for me." }, t);
  r.push("turn.started", {}, t, 400);
  r.push(
    "session.humanInput.requested",
    {
      request: {
        id: "hi-questions",
        allowSkip: false,
        questions: [
          {
            id: "go",
            kind: "single_select",
            prompt: "Deploy the current main to staging now?",
            required: true,
            confirm: true,
            allowOther: false,
            options: [
              { id: "deploy", label: "Deploy" },
              { id: "wait", label: "Not now" },
            ],
          },
          {
            id: "checks",
            kind: "multi_select",
            prompt: "Which checks should run after it's up?",
            required: true,
            allowOther: true,
            options: [
              { id: "smoke", label: "Smoke tests", description: "About 2 minutes" },
              { id: "e2e", label: "End-to-end", description: "About 15 minutes" },
              { id: "load", label: "Load test" },
            ],
          },
          {
            id: "note",
            kind: "text",
            prompt: "Anything the release note should mention?",
            required: false,
            allowOther: false,
            options: [],
          },
          {
            id: "token",
            kind: "secret",
            prompt: "Paste the staging deploy token.",
            required: true,
            allowOther: false,
            options: [],
            secret: {
              item: "Staging deploy token",
              field: "credential",
              fieldKind: "concealed",
              itemType: "api_key",
              saveTo: "workspace",
            },
          },
        ],
      },
    },
    t,
    1_200,
  );
  return { id: "questions", title: "Questions", events: r.events, running: true };
}
