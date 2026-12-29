import { COST_REVIEW_HTML, FLEET_SITE_HTML, ONCALL_HTML } from "./sites";

function siteHtml(title: string, body: string): string {
  return `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title><style>body{font:15px/1.5 system-ui,sans-serif;margin:32px;color:#1f2328}h1{font-size:22px}li{margin:4px 0}</style></head><body><h1>${title}</h1>${body}</body></html>`;
}

export const SITE_SEEDS: {
  title: string;
  description: string;
  versions: string[];
  archived?: boolean;
}[] = [
  {
    title: "Q3 cost review",
    description: "Cloud spend by team with the three largest savings.",
    versions: [
      siteHtml("Q3 cost review", "<p>Draft.</p>"),
      siteHtml(
        "Q3 cost review",
        "<ul><li>Compute: 41%</li><li>Storage: 23%</li><li>Network: 12%</li></ul>",
      ),
    ],
  },
  {
    title: "On-call handbook",
    description: "Escalation paths and runbooks for the platform rotation.",
    versions: [siteHtml("On-call handbook", "<ol><li>Acknowledge</li><li>Triage</li></ol>")],
  },
  {
    title: "Launch countdown",
    description: "A countdown page for the spring release.",
    versions: [siteHtml("Launch countdown", "<p>12 days to go.</p>")],
    archived: true,
  },
];

export const EDITABLE_SEEDS: {
  title: string;
  modality: "document" | "spreadsheet" | "presentation";
}[] = [
  { title: "Incident review template", modality: "document" },
  { title: "Headcount plan 2027", modality: "spreadsheet" },
  { title: "Platform roadmap", modality: "presentation" },
];

export type ArtifactPlanEntry = {
  key: string;
  /** Import the uploaded Office file as an editable artifact. */
  editable?: { modality: "document" | "spreadsheet" | "presentation"; title: string };
  /** Session that produced it: publishes files, links editable artifacts. */
  session?: string;
};

// Editable documents, spreadsheets and decks live in shared workspaces: the
// Personal workspace has no workspace membership row, and editable-artifact
// authorization currently requires one (so its owner is denied there).
export const ARTIFACT_PLAN: Record<string, ArtifactPlanEntry[]> = {
  Personal: [
    { key: "latencyChart", session: "Why is p95 latency up on /checkout?" },
    { key: "pgQueueTs", session: "Migrate billing worker to the Postgres queue" },
    { key: "contract" },
    { key: "pricing" },
  ],
  "Platform engineering": [
    {
      key: "postmortemDoc",
      editable: { modality: "document", title: "INC-2291 postmortem" },
      session: "Postmortem: INC-2291 checkout outage",
    },
    {
      key: "reliabilityDeck",
      editable: { modality: "presentation", title: "Q4 reliability sprint" },
      session: "Plan the Q4 reliability sprint",
    },
    { key: "errorRateChart", session: "Postmortem: INC-2291 checkout outage" },
    { key: "pg17Doc", editable: { modality: "document", title: "Postgres 17 upgrade plan" } },
    {
      key: "awsSheet",
      editable: { modality: "spreadsheet", title: "AWS cost by service" },
      session: "Break down September AWS spend",
    },
    // The three empty editable artifacts seeded earlier get real content.
    { key: "roadmapDeck", editable: { modality: "presentation", title: "Platform roadmap" } },
    { key: "headcountSheet", editable: { modality: "spreadsheet", title: "Headcount plan 2027" } },
    {
      key: "incidentTemplateDoc",
      editable: { modality: "document", title: "Incident review template" },
    },
    { key: "awsChart", session: "Break down September AWS spend" },
    { key: "runbookMd", session: "Triage disk pressure alert on db-2" },
  ],
  "Finance ops": [
    {
      key: "spendSheet",
      editable: { modality: "spreadsheet", title: "Q3 spend by category" },
      session: "Build the Q3 spend overview",
    },
  ],
};

export type SitePlanEntry = {
  key: string;
  title: string;
  description: string;
  html: string;
  marker: string;
};

export const SITE_PLAN: Record<string, SitePlanEntry[]> = {
  Personal: [
    {
      key: "fleetSite",
      title: "Fleet health",
      description: "Uptime, firmware spread and robots needing attention (sample data).",
      html: FLEET_SITE_HTML,
      marker: "fleet-v1",
    },
  ],
  "Platform engineering": [
    {
      key: "costSite",
      title: "Q3 cost review",
      description: "Cloud spend by team with the three largest savings.",
      html: COST_REVIEW_HTML,
      marker: "cost-v3",
    },
    {
      key: "oncallSite",
      title: "On-call handbook",
      description: "Escalation paths and runbooks for the platform rotation.",
      html: ONCALL_HTML,
      marker: "oncall-v2",
    },
  ],
};
