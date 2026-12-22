import { describe, expect, test } from "bun:test";
import {
  AGENT_BUILT_IN_GITHUB_CONNECTOR,
  BundledSkillId,
  GITHUB_REST_TOOL_NAMES,
  ReadyMadeSetup,
} from "@opengeni/contracts";
import { agentTemplateByKey, agentTemplates } from "../src/index";
import sharedCatalog from "../../../data/catalog/integrations-snapshot.json";

describe("ready-made agents", () => {
  test("every content file is valid and in gallery order", () => {
    expect(agentTemplates().map((template) => template.key)).toEqual([
      "triage",
      "bug-fixer",
      "pr-reviewer",
      "cve-scanner",
      "incident-responder",
      "dependency-updater",
      "product-analyst",
      "optimizer",
      "knowledge-curator",
    ]);
  });

  test("names and keys are unique, and every agent named for a handoff is one of them", () => {
    const names = agentTemplates().map((template) => template.name);
    expect(new Set(names).size).toBe(names.length);
    expect(new Set(agentTemplates().map((template) => template.key)).size).toBe(names.length);
    for (const template of agentTemplates()) {
      for (const [, named] of template.instructions.matchAll(/"([^"]+)" agent/gu)) {
        expect(names).toContain(named);
      }
    }
  });

  // What each ready-made agent suggests turning on fits its job: only agents
  // that work on pull requests start from one (their page adds no common
  // triggers on top, see agentTriggerOffers).
  const SUGGESTED: Record<string, { names: string[]; pullRequests: boolean }> = {
    triage: {
      names: [
        "When a GitHub issue opens",
        "When someone posts in a Slack channel",
        "When a Linear issue is created",
      ],
      pullRequests: false,
    },
    "bug-fixer": { names: ["When an issue is labelled bug"], pullRequests: false },
    "pr-reviewer": {
      names: ["When a pull request opens", "Review when mentioned on a PR"],
      pullRequests: true,
    },
    "cve-scanner": {
      names: ["Every Monday morning", "When a pull request opens"],
      pullRequests: true,
    },
    "incident-responder": {
      names: [
        "When an alert arrives",
        "When someone posts in a Slack channel",
        "Check the logs every morning",
      ],
      pullRequests: false,
    },
    "dependency-updater": { names: ["Every Monday morning"], pullRequests: false },
    "knowledge-curator": { names: ["Weekly Library review"], pullRequests: false },
    "product-analyst": { names: ["Every Monday morning"], pullRequests: false },
    optimizer: { names: ["Every Monday morning"], pullRequests: false },
  };
  const PULL_REQUEST_EVENTS = /^pull_request|^issue_comment\.created$/u;
  for (const [key, expected] of Object.entries(SUGGESTED)) {
    test(`${key} suggests triggers that fit its job`, () => {
      const template = agentTemplateByKey(key);
      expect(template?.suggestedTriggers.map((suggestion) => suggestion.name)).toEqual(
        expected.names,
      );
      const events = (template?.suggestedTriggers ?? []).flatMap((suggestion) =>
        suggestion.triggers.flatMap((trigger) => trigger.eventTypes),
      );
      expect(events.some((event) => PULL_REQUEST_EVENTS.test(event))).toBe(expected.pullRequests);
    });
  }

  test("every ready-made agent has a suggested-trigger check above", () => {
    expect(
      agentTemplates()
        .map((template) => template.key)
        .sort(),
    ).toEqual(Object.keys(SUGGESTED).sort());
  });

  test("each has instructions, a merge Block and at least one suggested trigger", () => {
    for (const template of agentTemplates()) {
      expect(template.instructions.length).toBeGreaterThan(200);
      expect(template.suggestedTriggers.length).toBeGreaterThan(0);
      // Both an outside GitHub connection's merge tool and Opengeni's own.
      for (const tool of ["merge_pull_request", "pull_request_merge"]) {
        expect(
          template.toolPermissions.some(
            (rule) =>
              rule.connector === "github.com" && rule.tool === tool && rule.permission === "block",
          ),
        ).toBe(true);
      }
    }
  });

  test("PR reviewer adds, in one click, a review when someone on the team mentions it on a PR", () => {
    const reviewer = agentTemplateByKey("pr-reviewer");
    const mentioned = reviewer?.suggestedTriggers.find(
      (suggestion) => suggestion.name === "Review when mentioned on a PR",
    );
    expect(mentioned?.oneClick).toBe(true);
    expect(mentioned?.schedule).toBeNull();
    const team = {
      field: "data.comment.author_association",
      op: "in",
      value: ["OWNER", "MEMBER", "COLLABORATOR"],
    };
    const mention = { field: "data.comment.mentions_app", op: "equals", value: true };
    expect(mentioned?.triggers.map((trigger) => [trigger.source, trigger.eventTypes])).toEqual([
      [{ kind: "github" }, ["issue_comment.created"]],
      [{ kind: "github" }, ["pull_request_review_comment.created"]],
    ]);
    // Issue comments only on pull requests; review comments always are.
    expect(mentioned?.triggers[0]?.conditions).toEqual([
      { field: "data.issue.pull_request", op: "equals", value: true },
      mention,
      team,
    ]);
    expect(mentioned?.triggers[1]?.conditions).toEqual([mention, team]);
    // Its own comments never start it.
    expect(mentioned?.triggers.every((trigger) => !trigger.includeOwnEvents)).toBe(true);
    // The others still open the form.
    expect(reviewer?.suggestedTriggers[0]?.oneClick).toBeUndefined();
  });

  test("PR reviewer labels findings Critical, Bug or Nit", () => {
    const instructions = agentTemplateByKey("pr-reviewer")?.instructions ?? "";
    expect(instructions).toContain(
      "- Critical: security, data loss, outage, or a broken migration or public API.",
    );
    expect(instructions).toContain("- Bug: wrong behaviour in a realistic case.");
    expect(instructions).toContain("- Nit: style or an optional improvement.");
    expect(instructions).toContain(
      "Comment on conventions only where the repo has written rules (AGENTS.md, lint config).",
    );
    // The rubric replaces the old labels and review levels.
    expect(instructions).not.toContain("Blocker:");
    expect(instructions).not.toContain("Review level");
  });

  test("PR reviewer's verdict, table and counts cover only what it posts, first review and re-review alike", () => {
    const template = agentTemplateByKey("pr-reviewer");
    const instructions = template?.instructions ?? "";
    expect(template?.setup?.posts).toBe("bugs");
    // Filtered by What to post, nothing open reads as neutral, never an all-clear.
    expect(instructions).toContain(
      'When What to post limits what you post, write "✅ No findings at this level" instead of "✅ Looks good".',
    );
    expect(instructions).toContain(
      "a table with one row per posted Critical and Bug finding still open",
    );
    expect(instructions).toContain(
      "Base the verdict and counts on every posted finding still open.",
    );
    expect(instructions).not.toContain("Base the verdict and counts on every finding still open.");
    // It still reviews everything and never merges.
    expect(instructions).toContain("keep going after the first finding");
    expect(instructions).toContain("Never merge");
  });

  test("PR reviewer posts one scannable review: verdict heading, spaced summary, inline findings with fixes, folded evidence and nits", () => {
    const instructions = agentTemplateByKey("pr-reviewer")?.instructions ?? "";
    const step = (n: number) => {
      const start = instructions.indexOf(`\n${n}. `);
      const next = instructions.indexOf(`\n${n + 1}. `, start + 1);
      const end = next === -1 ? instructions.indexOf("\n\n", start + 1) : next;
      expect(start).toBeGreaterThan(-1);
      expect(end).toBeGreaterThan(start);
      return instructions.slice(start, end);
    };
    const post = step(6);
    // One review whose summary is separate short parts, not a block of prose.
    expect(post).toContain("Post one review");
    expect(post).toContain("with a blank line between them");
    expect(post).toContain("Leave out a part that has nothing to say");
    expect(post).not.toContain("at most three lines");
    // The verdict is a heading with the counts that are above zero.
    expect(post).toContain("### 🔴 Changes needed · 1 Critical, 2 Bug");
    for (const verdict of [
      '"✅ Looks good"',
      '"🟡 Looks good after small fixes"',
      '"🟡 Needs a decision"',
      '"🔴 Changes needed"',
    ]) {
      expect(post).toContain(verdict);
    }
    // A clean diff that waits on a person is not "changes needed".
    expect(post).toContain(
      '"🟡 Needs a decision" when no Critical or Bug finding is open but a person must confirm or decide something before merge',
    );
    expect(post).toContain("at most two sentences on what the change does and its main risk");
    expect(post).toContain("No praise");
    // What only a person can do is a checklist, and the evidence is folded away.
    expect(post).toContain("**Before merge**: a task list (- [ ])");
    expect(post).toContain("a table with one row per posted Critical and Bug finding still open");
    expect(post).toContain("<details><summary>What I checked</summary>");
    expect(post).toContain("what you did not run");
    expect(instructions).toContain("say what you need from them in the Before merge list.");
    // Critical and Bug findings sit on the exact line, labelled, with a concrete fix.
    expect(post).toContain(
      "inline comment on the exact lines, in three parts with a blank line between them",
    );
    expect(post).toContain("**Bug: retries never stop**");
    // A suggestion replaces the lines its comment covers, so it must match them.
    expect(post).toContain("```suggestion block that replaces exactly the commented lines");
    // Nits never get inline comments: left out or folded away.
    expect(post).toContain("<details><summary>Nits</summary>");
    expect(post).toContain("Give each finding in full once; the table only points to it.");
    // A re-review builds on the earlier one instead of duplicating it.
    const rereview = step(7);
    expect(rereview).toContain("On a re-review");
    expect(rereview).toContain("post only new findings");
    // Earlier open findings it posted still count, so a re-review never reads cleaner than the PR is.
    expect(rereview).toContain("Base the verdict and counts on every posted finding still open.");
    // A question gets an answer in its thread, not another review.
    expect(instructions).toContain(
      "in the same thread for an inline comment, instead of posting a new review",
    );
  });

  test("PR reviewer says when a review starts and how it ended, and never waits on an empty chat", () => {
    const instructions = agentTemplateByKey("pr-reviewer")?.instructions ?? "";
    const numbered = instructions.indexOf("\nFor each pull request:");
    const started = instructions.indexOf("Show that you started.");
    // The first thing it does, before the review steps.
    expect(started).toBeGreaterThan(-1);
    expect(started).toBeLessThan(numbered);
    const status = instructions.slice(started, numbered);
    expect(status).toContain("`🔍 Reviewing abc1234…`");
    // A new comment per review, so it shows under the newest commits.
    expect(status).toContain("Post a new one for every review");
    expect(status).toContain("react to it with 👀");
    // The same comment ends as the result, never as a stale "Reviewing".
    expect(status).toContain(
      "`✅ Reviewed abc1234 in 4 min · 🔴 Changes needed · 1 Bug → [review](link)`",
    );
    expect(status).toContain("If you cannot finish, say why in that comment.");
    expect(status).toContain('Never leave it at "Reviewing…".');
    // A partial review never reads as a clean one.
    expect(instructions).toContain(
      'If you could not fetch the head commit or read part of the change, the verdict is "⚪ Review incomplete" instead',
    );
    // What a maintainer decided stays decided, and a requested fix is made.
    expect(instructions).toContain(
      "do not raise again a finding they called known, accepted or a false positive unless later code changes the risk",
    );
    expect(instructions).toContain(
      "When a maintainer asks you to fix something, make the change on the pull request's branch",
    );
    // Nobody answers a question in a triggered run's chat.
    expect(instructions).toContain("never stop to ask a question or wait for an approval there");
    expect(instructions).toContain("End your answer in this chat with the same summary");
  });

  test("they stay general: no Opengeni-internal skills or names", () => {
    for (const template of agentTemplates()) {
      const text = JSON.stringify(template).toLowerCase();
      expect(text).not.toContain("cloudgeni");
      // Only Skills every chat has: the bundled ones.
      for (const skill of template.skills) {
        expect(BundledSkillId.options).toContain(`builtin:${skill.name}` as BundledSkillId);
      }
    }
  });

  test("PR reviewer reviews each pull request again after new commits, once per burst", () => {
    const reviewer = agentTemplateByKey("pr-reviewer");
    expect(reviewer?.skills).toEqual([{ name: "code-review" }]);
    expect(reviewer?.instructions).toContain("Read the code-review Skill and follow it");
    const opens = reviewer?.suggestedTriggers.find(
      (suggestion) => suggestion.name === "When a pull request opens",
    );
    expect(opens?.triggers.flatMap((trigger) => trigger.eventTypes)).toEqual([
      "pull_request.opened",
      "pull_request.ready_for_review",
      "pull_request.reopened",
      "pull_request.synchronize",
    ]);
    // One run per pull request, soon after a push; drafts still wait. Pushes
    // during a review wait for it and become the next run.
    expect(opens?.runPerSubject).toBe(true);
    expect(opens?.quietSeconds).toBe(30);
    // A run that starts late has nothing to review twice.
    expect(opens?.instructions).toContain(
      "If it is closed, merged or a draft by now, or you already posted a finished review of its current head, stop without posting",
    );
    // A review that could not read the change is retried, not counted as done.
    expect(opens?.instructions).toContain(
      'a "Review incomplete" one is not finished, so review that commit again.',
    );
    // Only a recent start comment means a review is under way: one left behind
    // by a run that ended early must not keep the commit unreviewed.
    expect(opens?.instructions).toContain(
      'a "Reviewing" comment of yours for it that is less than 30 minutes old',
    );
    expect(opens?.instructions).toContain(
      "An older one was left behind by a run that ended early, so review the commit",
    );
    expect(opens?.triggers[0]?.conditions).toEqual([
      { field: "data.pull_request.draft", op: "equals", value: false },
    ]);
    const mentioned = reviewer?.suggestedTriggers.find(
      (suggestion) => suggestion.name === "Review when mentioned on a PR",
    );
    expect(mentioned?.runPerSubject).toBe(true);
    expect(mentioned?.quietSeconds).toBeUndefined();
  });

  test("CVE scanner runs weekly and on pull requests, skips ones without dependency changes, and hands fixes to PR reviewer", () => {
    const scanner = agentTemplateByKey("cve-scanner");
    expect(scanner?.suggestedTriggers.map((suggestion) => suggestion.schedule)).toEqual([
      { type: "calendar", hour: 8, minute: 0, daysOfWeek: ["MONDAY"] },
      null,
    ]);
    // GitHub events carry no changed paths, so the run itself skips other pull requests.
    const pullRequests = scanner?.suggestedTriggers[1];
    expect(pullRequests?.triggers[0]?.eventTypes).toEqual([
      "pull_request.opened",
      "pull_request.ready_for_review",
    ]);
    expect(pullRequests?.instructions).toContain("Otherwise, do nothing.");
    expect(scanner?.instructions).toContain("lockfile");
    expect(scanner?.instructions).toContain('"PR reviewer" agent');
  });

  test("Incident responder listens for alerts and Slack reports and opens the fix itself, never merging", () => {
    const responder = agentTemplateByKey("incident-responder");
    const triggers = responder?.suggestedTriggers.flatMap((suggestion) => suggestion.triggers);
    expect(triggers?.map((trigger) => trigger.source)).toEqual([
      { kind: "webhook", adapter: "standard" },
      { kind: "slack" },
    ]);
    expect(triggers?.[0]?.eventTypes).toEqual(["*"]);
    expect(triggers?.[1]?.conditions).toEqual([
      { field: "data.in_thread", op: "equals", value: false },
    ]);
    expect(responder?.instructions).not.toContain('"Bug fixer" agent');
    expect(responder?.instructions).toContain("open a pull request");
    expect(responder?.instructions).toContain(
      "on a new branch of your own, never the default branch",
    );
    expect(responder?.instructions).toContain("Never merge or deploy it.");
    expect(responder?.instructions).toContain("don't call it fixed before a person merges it");
    // Can use blocks merging only. Its own branch and PR come from its
    // Instructions; other writes are limited by the repository's branch protection.
    expect(responder?.toolPermissions).toEqual([
      { connector: "github.com", tool: "merge_pull_request", permission: "block" },
      { connector: "github.com", tool: "pull_request_merge", permission: "block" },
    ]);
    expect(
      responder?.setup?.connections.find((connection) => connection.provider === "github.com")?.why,
    ).toBe("Finds the cause and opens a PR with the fix.");
  });

  test("Dependency updater opens one pull request a week for PR reviewer", () => {
    const updater = agentTemplateByKey("dependency-updater");
    expect(updater?.suggestedTriggers).toHaveLength(1);
    expect(updater?.suggestedTriggers[0]?.schedule).toEqual({
      type: "calendar",
      hour: 9,
      minute: 0,
      daysOfWeek: ["MONDAY"],
    });
    expect(updater?.suggestedTriggers[0]?.triggers).toEqual([]);
    expect(updater?.instructions).toContain('"PR reviewer" agent');
  });

  test("lookup by key", () => {
    expect(agentTemplateByKey("bug-fixer")?.name).toBe("Bug fixer");
    expect(agentTemplateByKey("missing")).toBeUndefined();
  });

  test("keep setup simple: no template requires another agent or setup", () => {
    const keys = agentTemplates().map((template) => template.key);
    const names = agentTemplates().map((template) => template.name);
    for (const file of agentTemplates()) {
      // A strict schema: a template can't declare a required hand-off under another field.
      expect(ReadyMadeSetup.safeParse({ ...file.setup, requires: ["pr-reviewer"] }).success).toBe(
        false,
      );
      const setup = file.setup;
      // Required steps are only its own connections, never another agent.
      for (const connection of setup?.connections ?? []) {
        expect(keys).not.toContain(connection.provider);
        expect(names).not.toContain(connection.name);
      }
      // At most one other agent, display only, and a real one.
      if (setup?.worksWellWith) {
        expect(keys).toContain(setup.worksWellWith);
        expect(setup.worksWellWith).not.toBe(file.key);
      }
      // Every hand-off works without the other agent: it says what to do if it isn't there.
      for (const line of file.instructions.split("\n")) {
        if (!/"[^"]+" agent/u.test(line)) continue;
        expect(line).toMatch(/(If there is|and there is|when one exists)/u);
        expect(line).toMatch(/(If there isn't|Otherwise)/u);
      }
      // Descriptions and trigger messages don't promise a hand-off.
      for (const other of names.filter((name) => name !== file.name)) {
        expect(file.description).not.toContain(other);
        for (const suggestion of file.suggestedTriggers) {
          expect(suggestion.instructions).not.toContain(other);
        }
      }
    }
  });

  test("each declares what it needs and a first job", () => {
    for (const template of agentTemplates()) {
      expect(template.setup).not.toBeNull();
      expect(template.setup?.firstMessage).toBeTruthy();
      expect(template.setup?.firstJob).toBeTruthy();
    }
    // A hard requirement only where it truly can't work without one.
    const required = Object.fromEntries(
      agentTemplates().map((template) => [
        template.key,
        (template.setup?.connections ?? [])
          .filter((connection) => connection.required)
          .map((connection) => connection.provider),
      ]),
    );
    expect(required).toEqual({
      triage: [],
      "bug-fixer": ["github.com"],
      "pr-reviewer": ["github.com"],
      "cve-scanner": ["github.com"],
      "incident-responder": [],
      "dependency-updater": ["github.com"],
      "product-analyst": ["posthog.com"],
      optimizer: [],
      "knowledge-curator": [],
    });
  });

  test("job sources name real catalog connections people sign in to, and the clouds they read", () => {
    const signIn = new Set(
      (sharedCatalog.importRows as { domain: string; authKind: string }[])
        .filter((row) => row.authKind !== "none")
        .map((row) => row.domain),
    );
    for (const template of agentTemplates()) {
      for (const source of template.setup?.sources ?? []) {
        for (const provider of source.providers) {
          expect({ template: template.key, source: source.label, provider, real: true }).toEqual({
            template: template.key,
            source: source.label,
            provider,
            real: signIn.has(provider),
          });
        }
        expect(source.providers.length + source.clouds.length).toBeGreaterThan(0);
      }
    }
    // The jobs that read cost, logs, traces, queries and alerts offer them up front.
    const labels = (key: string) =>
      agentTemplateByKey(key)?.setup?.sources.map((source) => source.label);
    expect(labels("optimizer")).toEqual(["Cloud costs", "Logs and traces", "Query analytics"]);
    expect(labels("incident-responder")).toEqual(["Alerts", "Logs and traces"]);
    // Unknown fields stay out: a source is display data, not a rule.
    expect(
      ReadyMadeSetup.safeParse({
        sources: [{ label: "Logs", why: "Reads logs.", providers: [], required: true }],
      }).success,
    ).toBe(false);
  });

  test("every line of what it won't do without asking is one of its own Can use rules", () => {
    for (const template of agentTemplates()) {
      for (const line of template.setup?.wontDoWithoutAsking ?? []) {
        for (const tool of line.tools) {
          const rule = template.toolPermissions.find(
            (entry) => entry.connector === line.connector && entry.tool === tool,
          );
          expect({ template: template.key, line: line.text, tool, rule: rule?.permission }).toEqual(
            { template: template.key, line: line.text, tool, rule: line.permission },
          );
        }
      }
    }
    // The GitHub ones say it can't merge.
    expect(
      agentTemplateByKey("bug-fixer")?.setup?.wontDoWithoutAsking.map((line) => line.text),
    ).toContain("Merge a pull request");
  });

  test("every line of what it won't do names a tool the agent really has", () => {
    // A rule on a tool the agent never gets (for example a GitHub MCP tool
    // with no built-in twin, or a git push from the sandbox) promises nothing.
    const builtIn = new Set<string>(GITHUB_REST_TOOL_NAMES);
    for (const template of agentTemplates()) {
      for (const line of template.setup?.wontDoWithoutAsking ?? []) {
        expect({ template: template.key, line: line.text, connector: line.connector }).toEqual({
          template: template.key,
          line: line.text,
          connector: AGENT_BUILT_IN_GITHUB_CONNECTOR,
        });
        expect({
          template: template.key,
          line: line.text,
          builtIn: line.tools.some((tool) => builtIn.has(tool)),
        }).toEqual({ template: template.key, line: line.text, builtIn: true });
      }
    }
  });

  test("Triage listens where reports arrive and hands bugs to Bug fixer by name", () => {
    const triage = agentTemplateByKey("triage");
    const kinds = triage?.suggestedTriggers.flatMap((suggestion) =>
      suggestion.triggers.map((trigger) => trigger.source.kind),
    );
    expect(kinds).toEqual(expect.arrayContaining(["github", "slack", "webhook"]));
    const slack = triage?.suggestedTriggers.find((suggestion) =>
      suggestion.triggers.some((trigger) => trigger.source.kind === "slack"),
    );
    // New messages only, not every thread reply.
    expect(slack?.triggers[0]?.eventTypes).toEqual(["message.posted"]);
    expect(slack?.triggers[0]?.conditions).toEqual([
      { field: "data.in_thread", op: "equals", value: false },
    ]);
    expect(triage?.instructions).toContain('"Bug fixer" agent');
  });
});

describe("Can use enforcement", () => {
  test("a rule with a permission this release can't read asks first", async () => {
    const { agentToolPermissionSetsForEnforcement } = await import("../src/index");
    expect(
      agentToolPermissionSetsForEnforcement({
        toolPermissions: [
          { connector: "gmail.com", tool: "send_email", permission: "later-value" },
          { connector: "linear.app", tool: "*", permission: "block" },
          { connector: "slack.com", tool: ["a", "b"], permission: "block" },
          { nonsense: true },
        ],
      }),
    ).toEqual([
      [{ connector: "linear.app", tool: "*", permission: "block" }],
      [
        { connector: "gmail.com", tool: "send_email", permission: "ask" },
        { connector: "slack.com", tool: "*", permission: "ask" },
        { connector: "*", tool: "*", permission: "ask" },
      ],
    ]);
  });

  test("an unreadable rule never outranks a readable Block", async () => {
    const { agentToolPermissionSetsForEnforcement } = await import("../src/index");
    const { agentToolPermissionFor } = await import("@opengeni/contracts");
    const sets = agentToolPermissionSetsForEnforcement({
      toolPermissions: [
        { connector: "github.com", tool: "*", permission: "block" },
        { connector: "github_personal", tool: ["a"], permission: "block" },
      ],
    });
    const target = {
      serverId: "github_personal",
      providerDomain: "github.com",
      toolName: "pull_request_merge",
    };
    expect(sets.map((rules) => agentToolPermissionFor(rules, target))).toEqual(["block", "ask"]);
  });
});

test("Knowledge curator needs no connector and its optional review is report-only", () => {
  const agent = agentTemplateByKey("knowledge-curator")!;
  expect(agent.setup?.connections.map((c) => c.name)).toEqual([
    "Confluence",
    "Google Drive",
    "Notion",
    "Dropbox",
  ]);
  expect(agent.setup?.connections.every((c) => !c.required)).toBe(true);
  expect(agent.instructions).toContain("Wait for explicit confirmation");
  expect(agent.instructions).toContain("Capabilities → Connections");
  expect(agent.suggestedTriggers[0]?.oneClick).toBe(false);
  expect(agent.suggestedTriggers[0]?.instructions).toContain(
    "Do not read external sources or make changes",
  );
});
