/**
 * Ready-made apps no longer offered (removed from
 * packages/core/src/app-templates). Saved links to their Enable page (an
 * older first-run sidebar linked Feedback board) still name the app and open
 * a copy already added here.
 */
export const RETIRED_READY_MADE_APPS: Readonly<
  Record<string, { name: string; packageId: string }>
> = {
  "issue-tracker": { name: "Issue tracker", packageId: "2b7e4f10-6c3d-8a52-b1e9-0d4f8a6c2e31" },
  "incident-log": { name: "Incident log", packageId: "9c0a5e3b-1f7d-8e24-a6b8-5d2c9e0f4b17" },
  "feedback-board": { name: "Feedback board", packageId: "4e8b2d6f-3a1c-8b97-8c45-7f0e1d3a9b62" },
  "decision-log": { name: "Decision log", packageId: "a1d3f5b7-9c2e-8f40-b8d6-2e4a6c8e0f13" },
};

export function retiredReadyMadeApp(key: string): { name: string; packageId: string } | null {
  return Object.hasOwn(RETIRED_READY_MADE_APPS, key) ? RETIRED_READY_MADE_APPS[key]! : null;
}
