// Finished conversations. `hoursAgo` is the last activity; `unread` leaves the
// owner's read marker behind the final answer. Children render nested under
// their parent in the rail.
export type Exchange = [user: string, assistant: string];
export type SessionSeed = {
  title: string;
  hoursAgo: number;
  unread?: boolean;
  exchanges: Exchange[];
  children?: { title: string; exchanges: Exchange[] }[];
};

export const CONVERSATIONS: Record<string, SessionSeed[]> = {
  "Platform engineering": [
    {
      title: "Investigate flaky integration tests",
      hoursAgo: 0.3,
      unread: true,
      exchanges: [
        [
          "The checkout integration tests fail about one run in five on CI. Can you find out why?",
          "I compared the last 40 CI runs. All failures come from `checkout.spec.ts` and every one times out waiting for the payment mock.\n\nThe mock server starts in parallel with the tests, so on slow runners the first request arrives before it is listening.\n\n**Suggested fix:** wait for the mock's `/healthz` before starting the suite. I can open a pull request for that.",
        ],
        [
          "Yes, open the pull request.",
          "Done. The pull request adds a readiness wait (max 30 s) to the test setup and removes the old `sleep 2`. 25 consecutive CI runs passed on the branch.",
        ],
      ],
      children: [
        {
          title: "Collect CI failure logs",
          exchanges: [
            [
              "Download the logs for the last 40 checkout test runs and group failures by error.",
              "40 runs checked, 8 failures. All 8 are `ECONNREFUSED 127.0.0.1:4010` in the first test of `checkout.spec.ts`.",
            ],
          ],
        },
        {
          title: "Draft readiness check PR",
          exchanges: [
            [
              "Write the readiness wait for the payment mock and open a draft pull request.",
              "Draft pull request opened with a `waitForHealthy()` helper and updated test setup.",
            ],
          ],
        },
      ],
    },
    {
      title: "Plan Postgres 17 upgrade",
      hoursAgo: 5,
      exchanges: [
        [
          "We need to move the main database from Postgres 15 to 17. Outline a plan with minimal downtime.",
          "Here is a plan with an expected write pause under 2 minutes:\n\n1. Create a Postgres 17 replica with logical replication.\n2. Run the test suite and a read-only canary against it for a week.\n3. Check extensions: `pg_stat_statements` and `pgvector` both support 17.\n4. During a quiet window, pause writes, wait for replication lag to reach zero, and switch the connection string.\n5. Keep the old primary for 48 hours as a rollback path.",
        ],
        [
          "What could go wrong?",
          "The main risks are sequences (logical replication does not copy them, so sync them before the switch), large objects, and any query that relies on the old planner behaviour. I would also re-run `ANALYZE` right after the switch.",
        ],
      ],
    },
    {
      title: "Review Terraform drift in eu-north-1",
      hoursAgo: 26,
      exchanges: [
        [
          "Check for Terraform drift in the eu-north-1 stack.",
          "`terraform plan` shows 3 drifted resources:\n\n- A security group rule added by hand (port 8443 open to the office range).\n- An S3 bucket lifecycle rule changed from 30 to 90 days.\n- A tag missing on two EC2 instances.\n\nNothing is destructive. I did not apply anything; tell me which changes to keep.",
        ],
      ],
    },
    {
      title: "Rotate staging database password",
      hoursAgo: 50,
      exchanges: [
        [
          "Rotate the staging database password and update the saved login.",
          "The password was rotated and the Staging database login in the Shared vault now holds the new value. The old password stops working in 24 hours.",
        ],
      ],
    },
    {
      title: "Why did the nightly backup job take 3 hours?",
      hoursAgo: 75,
      unread: true,
      exchanges: [
        [
          "The nightly backup took 3 hours instead of 40 minutes. Why?",
          "The backup volume grew by 60% on Tuesday because the analytics events table was not pruned. The prune job failed silently after a permission change. Re-granting `DELETE` to the job role fixes it; the next backup should be back to normal.",
        ],
      ],
    },
    {
      title: "Summarize last week's incidents",
      hoursAgo: 150,
      exchanges: [
        [
          "Summarize last week's incidents for the Monday meeting.",
          "Two incidents last week:\n\n| Date | Impact | Cause |\n| --- | --- | --- |\n| Tue | Checkout slow for 20 min | Cache node restarted |\n| Thu | Webhook delays for 1 h | Queue consumer stuck |\n\nBoth have follow-up tickets. No customer data was affected.",
        ],
      ],
    },
  ],
  "Customer success": [
    {
      title: "Draft reply for delayed shipment",
      hoursAgo: 1.5,
      unread: true,
      exchanges: [
        [
          "A customer asks why their robot kit is two weeks late. Draft a friendly reply.",
          "Hi Sam,\n\nThanks for your patience, and sorry your kit is late. A component shortage delayed this batch; your order ships this Friday and you will get tracking the same day.\n\nAs a thank you, we have added a free spare battery to your order.\n\nBest regards,\nAcme Robotics Support",
        ],
      ],
    },
    {
      title: "Summarize feedback from Q3 survey",
      hoursAgo: 30,
      exchanges: [
        [
          "Summarize the open-text answers from the Q3 customer survey.",
          "212 answers. The top themes:\n\n1. **Setup guide** (41 mentions): step 4 is confusing.\n2. **Battery life** (33): shorter than expected in cold rooms.\n3. **App pairing** (27): Bluetooth pairing fails on some Android phones.\n\nOverall sentiment is positive (72%).",
        ],
        [
          "Which of these should we fix first?",
          "The setup guide: it is the most mentioned, cheapest to fix, and the survey shows people who struggled with setup rate us 1.4 points lower.",
        ],
      ],
      children: [
        {
          title: "Tag survey answers by theme",
          exchanges: [
            [
              "Tag each survey answer with one theme.",
              "All 212 answers tagged. 18 did not fit any theme and are marked 'other'.",
            ],
          ],
        },
      ],
    },
    {
      title: "Find customers affected by the pairing bug",
      hoursAgo: 60,
      exchanges: [
        [
          "Which customers reported the Android pairing bug this month?",
          "14 tickets from 12 customers mention pairing failures on Android 14. I listed them in a table with ticket links and phone models; 9 of them use the same phone brand.",
        ],
      ],
    },
    {
      title: "Update refund macro",
      hoursAgo: 200,
      exchanges: [
        [
          "Update the refund macro to mention the 30-day window.",
          "The macro now says refunds are available within 30 days of purchase and links to the refund policy article.",
        ],
      ],
    },
  ],
  "Finance ops": [
    {
      title: "Reconcile September card transactions",
      hoursAgo: 3,
      unread: true,
      exchanges: [
        [
          "Reconcile September card transactions against receipts.",
          "312 transactions checked. 298 match a receipt. 14 are missing receipts, totalling 18 420 NOK; I listed them by cardholder so you can send reminders.",
        ],
      ],
    },
    {
      title: "Explain the travel cost increase",
      hoursAgo: 48,
      exchanges: [
        [
          "Travel costs are up 35% this quarter. Why?",
          "Most of the increase (80%) comes from the robotics trade fair in Hamburg: flights and hotels for 9 people. Without it, travel costs are up 6%.",
        ],
      ],
    },
    {
      title: "Prepare VAT report draft",
      hoursAgo: 120,
      exchanges: [
        [
          "Prepare a draft of the VAT report for the last period.",
          "Draft ready. Output VAT 412 300 NOK, input VAT 188 950 NOK, payable 223 350 NOK. Two invoices have unusual VAT codes; please review them before submitting.",
        ],
      ],
    },
  ],
  "Design preview": [
    {
      title: "Audit settings page spacing",
      hoursAgo: 0.8,
      unread: true,
      exchanges: [
        [
          "Check the settings pages for inconsistent spacing.",
          "I found 11 places that do not follow the 4px scale:\n\n- Section headers use 18px instead of 16px below them (6 pages).\n- API key rows have 14px vertical padding instead of 12px.\n- The danger zone uses 40px top margin instead of 48px.\n\nScreenshots are attached to each finding.",
        ],
        [
          "Fix the section headers first.",
          "Done: section headers now use the shared `Section` component, so all six pages get 16px automatically.",
        ],
      ],
      children: [
        {
          title: "Measure spacing on API keys page",
          exchanges: [
            [
              "Measure the spacing on the API keys page.",
              "Row padding is 14px top and bottom; the design says 12px. Everything else matches.",
            ],
          ],
        },
      ],
    },
    {
      title: "Compare dark mode palettes",
      hoursAgo: 8,
      exchanges: [
        [
          "Compare our dark mode palette with the light one for contrast issues.",
          "Two tokens fail WCAG AA in dark mode: `text-muted` on `surface-raised` (3.9:1) and the link colour on the selected row (4.1:1). Raising `text-muted` lightness by 6% fixes both.",
        ],
      ],
    },
    {
      title: "Write empty state copy",
      hoursAgo: 28,
      exchanges: [
        [
          "Write empty state copy for Schedules, Secrets and API keys.",
          "**Schedules:** Nothing scheduled yet. Schedules run agent work on a timer.\n\n**Secrets:** No secrets yet. Save a login or key once and agents can use it in any session.\n\n**API keys:** No API keys. Create one to start work from your own tools.",
        ],
      ],
    },
    {
      title: "Review onboarding flow",
      hoursAgo: 72,
      unread: true,
      exchanges: [
        [
          "Walk through the onboarding flow and list friction points.",
          "Five friction points, in order of impact:\n\n1. The workspace name step comes before the user knows what a workspace is.\n2. 'Connect a model' has no explanation of cost.\n3. The invite step can't be skipped on mobile.\n4. Two different words are used for the same thing: 'Organization' and 'Company'.\n5. The final screen has no clear next action.",
        ],
      ],
      children: [
        {
          title: "Record onboarding screenshots",
          exchanges: [
            [
              "Capture each onboarding step at desktop and phone width.",
              "14 screenshots captured, 7 steps at two widths.",
            ],
          ],
        },
      ],
    },
    {
      title: "Icon audit for the rail",
      hoursAgo: 170,
      exchanges: [
        [
          "Are the rail icons consistent?",
          "All rail icons use the same 16px line set except Capabilities, which uses a filled icon. Replacing it with the line version makes the set consistent.",
        ],
      ],
    },
    {
      title: "Button label review",
      hoursAgo: 340,
      exchanges: [
        [
          "Find button labels that are not sentence case.",
          "7 labels use title case, for example 'Create API Key' and 'Add New Schedule'. I listed the files and suggested replacements.",
        ],
      ],
    },
  ],
};
